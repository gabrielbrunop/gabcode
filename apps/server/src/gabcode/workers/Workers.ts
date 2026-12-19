import {
  CommandId,
  MessageId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../../serverActivation.ts";
import * as Memory from "../memory/Memory.ts";
import { MemoryStore, type MemoryStoreError } from "../memory/Store.ts";
import {
  foldWorkers,
  isProgress,
  isRunning,
  scopesOverlap,
  RESTART_NOTE,
  STUCK,
  type WorkerEvent,
  type WorkerFold,
  type WorkerState,
} from "./WorkerFold.ts";

export class WorkerError extends Schema.TaggedError<WorkerError>()("WorkerError", {
  message: Schema.String,
}) {}

export interface WorkerSummary {
  readonly threadId: ThreadId;
  readonly projectId: string;
  readonly title: string;
  readonly state: WorkerState;
  readonly report: string | undefined;
  /** When a worker waiting for its usage limit continues. */
  readonly limitResetAt: string | undefined;
  readonly questions: ReadonlyArray<{
    readonly id: string;
    readonly question: string;
    readonly options: ReadonlyArray<string>;
    readonly recommended: string | undefined;
    readonly fallbackAt: string | undefined;
  }>;
}

type Failure = MemoryStoreError | Memory.MemoryError | WorkerError;

export class Workers extends Context.Service<
  Workers,
  {
    /** A worker's result: logged to its project, and its task is done (DESIGN 4.4). */
    readonly report: (input: {
      readonly threadId: ThreadId;
      readonly text: string;
    }) => Effect.Effect<void, Failure>;
    /** A decision the worker is blocked on; it goes on with the rest of its task. */
    readonly ask: (input: {
      readonly threadId: ThreadId;
      readonly question: string;
      readonly options?: ReadonlyArray<string> | undefined;
      readonly recommended?: string | undefined;
      readonly fallbackMinutes?: number | undefined;
    }) => Effect.Effect<string, Failure>;
    /** Answers a worker's question and tells the worker. */
    readonly answer: (input: {
      readonly questionId: string;
      readonly text: string;
      /** The main session that answered, or the user when absent. */
      readonly fromThreadId?: ThreadId | undefined;
    }) => Effect.Effect<void, Failure>;
    /**
     * Deletes an ended worker's worktree folder (DESIGN 4.3). Its branch goes too when merged, or
     * always with `discard`; an unmerged branch otherwise stays, for a pull request under review.
     */
    readonly removeWorktree: (input: {
      readonly threadId: ThreadId;
      readonly discard: boolean;
    }) => Effect.Effect<string, Failure>;
    /** Refuses a scope that overlaps a running worker's in the shared project folder. */
    readonly checkScope: (input: {
      readonly projectId: string;
      readonly paths: ReadonlyArray<string>;
    }) => Effect.Effect<void, Failure>;
    /** Records what a new worker will change, and whether it has a worktree of its own. */
    readonly recordScope: (input: {
      readonly threadId: ThreadId;
      readonly projectId: string;
      readonly paths: ReadonlyArray<string>;
      readonly worktree: boolean;
    }) => Effect.Effect<void, Failure>;
    /** Ends a worker's task without a report: the user or the main agent stopped it. */
    readonly stop: (threadId: ThreadId) => Effect.Effect<void, Failure>;
    /** One project's workers, or every project's when none is named. */
    readonly list: (projectId?: string) => Effect.Effect<ReadonlyArray<WorkerSummary>, Failure>;
    /** Emits after every change the worker panel shows. */
    readonly changes: Stream.Stream<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/gabcode/workers/Workers") {}

// Messages the engine sends a worker itself; their turns continue the task, they do not reopen it.
const ENGINE_MESSAGES = ["gabcode:worker:restart:", "gabcode:worker:fallback:"];

const TERMINAL: ReadonlyArray<OrchestrationV2Run["status"]> = [
  "completed",
  "failed",
  "interrupted",
  "cancelled",
];

const make = Effect.gen(function* () {
  const memory = yield* Memory.Memory;
  const store = yield* MemoryStore;
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const projects = yield* ProjectService.ProjectService;
  const changes = yield* PubSub.unbounded<void>();
  // Worker events are read-modify-write over the fold, so they take turns.
  const lock = yield* Semaphore.make(1);
  const fallbacks = new Map<string, Fiber.Fiber<void>>();

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const fold = store
    .records(["worker"])
    .pipe(Effect.map((rows) => foldWorkers(rows.map((row) => row.payload as WorkerEvent))));
  const append = (event: WorkerEvent) =>
    store
      .appendRecord("worker", event, event.at)
      .pipe(Effect.andThen(PubSub.publish(changes, undefined)));

  const workerThread = Effect.fn("Workers.workerThread")(function* (threadId: ThreadId) {
    if ((yield* memory.roleOf(threadId)) !== "worker") {
      return yield* new WorkerError({
        message: "Only a worker reports and asks; the main session talks to the owner directly.",
      });
    }
    const thread = yield* projections
      .findThread(threadId)
      .pipe(Effect.mapError((cause) => new WorkerError({ message: cause.message })));
    if (thread === null)
      return yield* new WorkerError({ message: `Session ${threadId} does not exist.` });
    return thread;
  });

  /** Sends a message to a worker: it starts a turn when the worker is idle, or steers its run. */
  const tell = (input: {
    readonly threadId: ThreadId;
    readonly key: string;
    readonly text: string;
    readonly createdBy: "user" | "agent" | "system";
    readonly fromThreadId?: ThreadId | undefined;
  }) =>
    engine
      .dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`gabcode:worker:${input.key}`),
        threadId: input.threadId,
        messageId: MessageId.make(`gabcode:worker:${input.key}`),
        text: input.text,
        attachments: [],
        dispatchMode: { type: "queue_after_active" },
        deliveryIntent: "auto",
        createdBy: input.createdBy,
        creationSource: "server",
        ...(input.fromThreadId === undefined ? {} : { senderThreadId: input.fromThreadId }),
      })
      .pipe(Effect.mapError((cause) => new WorkerError({ message: String(cause) })));

  const report: Workers["Service"]["report"] = (input) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const thread = yield* workerThread(input.threadId);
        const at = yield* nowIso;
        const reports = (yield* fold).workers.get(input.threadId)?.reports ?? 0;
        yield* memory.note({
          to: { kind: "project", projectId: thread.projectId },
          from: input.threadId,
          sourceId: `gabcode:report:${input.threadId}:${reports + 1}`,
          text: `report from worker "${thread.title}": ${input.text}`,
        });
        yield* append({ type: "reported", threadId: input.threadId, at, text: input.text });
        yield* dropIfUnchanged(input.threadId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("dropping an unchanged worktree failed", { cause }),
          ),
        );
      }),
    );

  const armFallback = Effect.fn("Workers.armFallback")(function* (
    questionId: string,
    threadId: ThreadId,
    fallbackAt: string,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const delay = Math.max(0, Date.parse(fallbackAt) - now);
    const fiber = yield* Effect.sleep(delay).pipe(
      Effect.andThen(
        lock.withPermits(1)(
          Effect.gen(function* () {
            const question = (yield* fold).questions.get(questionId);
            if (question === undefined || question.answered) return;
            yield* append({
              type: "answered",
              threadId,
              at: yield* nowIso,
              questionId,
              text: "",
              by: "fallback",
            });
            yield* tell({
              threadId,
              key: `fallback:${questionId}`,
              text: `No answer came to your question ${questionId}. Go on with the option you recommended.`,
              createdBy: "system",
            });
          }),
        ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("a worker question's fallback failed", { questionId, cause }),
      ),
      Effect.forkDetach,
    );
    fallbacks.set(questionId, fiber);
  });

  const ask: Workers["Service"]["ask"] = (input) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const thread = yield* workerThread(input.threadId);
        const now = yield* DateTime.now;
        const at = DateTime.formatIso(now);
        const questionId = `q${(yield* fold).questions.size + 1}`;
        const options = input.options ?? [];
        const fallbackAt =
          input.fallbackMinutes === undefined
            ? undefined
            : DateTime.formatIso(DateTime.add(now, { minutes: input.fallbackMinutes }));
        yield* memory.note({
          to: { kind: "project", projectId: thread.projectId },
          from: input.threadId,
          sourceId: `gabcode:question:${input.threadId}:${questionId}`,
          text: [
            `question ${questionId} from worker "${thread.title}": ${input.question}`,
            ...(options.length === 0 ? [] : [`options: ${options.join(" | ")}`]),
            ...(input.recommended === undefined ? [] : [`recommended: ${input.recommended}`]),
            ...(fallbackAt === undefined
              ? []
              : [`goes on with the recommendation at ${fallbackAt}`]),
          ].join("\n"),
        });
        yield* append({
          type: "asked",
          threadId: input.threadId,
          at,
          questionId,
          question: input.question,
          options,
          ...(input.recommended === undefined ? {} : { recommended: input.recommended }),
          ...(fallbackAt === undefined ? {} : { fallbackAt }),
        });
        if (fallbackAt !== undefined) yield* armFallback(questionId, input.threadId, fallbackAt);
        return questionId;
      }),
    );

  const answer: Workers["Service"]["answer"] = (input) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const question = (yield* fold).questions.get(input.questionId);
        if (question === undefined)
          return yield* new WorkerError({ message: `There is no question ${input.questionId}.` });
        if (question.answered)
          return yield* new WorkerError({
            message: `Question ${input.questionId} was already answered.`,
          });
        yield* append({
          type: "answered",
          threadId: question.threadId,
          at: yield* nowIso,
          questionId: input.questionId,
          text: input.text,
          by: input.fromThreadId === undefined ? "user" : "main",
        });
        const pending = fallbacks.get(input.questionId);
        if (pending !== undefined) {
          fallbacks.delete(input.questionId);
          yield* Fiber.interrupt(pending);
        }
        yield* tell({
          threadId: question.threadId,
          key: `answer:${input.questionId}`,
          text: `Answer to your question ${input.questionId}: ${input.text}`,
          createdBy: input.fromThreadId === undefined ? "user" : "agent",
          fromThreadId: input.fromThreadId,
        });
      }),
    );

  const worktreeOf = Effect.fn("Workers.worktreeOf")(function* (threadId: ThreadId) {
    const thread = yield* projections
      .findThread(threadId)
      .pipe(Effect.mapError((cause) => new WorkerError({ message: cause.message })));
    if (thread === null || thread.worktreePath === null) return undefined;
    const project = yield* projects
      .getById(thread.projectId, { includeDeleted: true })
      .pipe(Effect.mapError((cause) => new WorkerError({ message: String(cause) })));
    if (Option.isNone(project)) return undefined;
    return {
      path: thread.worktreePath,
      branch: thread.branch,
      root: project.value.workspaceRoot,
    };
  });

  // Callers hold the lock.
  const dropWorktree = Effect.fn("Workers.dropWorktree")(function* (
    threadId: ThreadId,
    discard: boolean,
  ) {
    const worktree = yield* worktreeOf(threadId);
    if (worktree === undefined) {
      yield* append({ type: "worktreeRemoved", threadId, at: yield* nowIso, branchKept: false });
      return "The worker has no worktree.";
    }
    const failed = (cause: unknown) => new WorkerError({ message: String(cause) });
    yield* git
      .removeWorktree({ cwd: worktree.root, path: worktree.path, force: discard })
      .pipe(Effect.mapError(failed));
    let branchKept = false;
    if (worktree.branch !== null) {
      // `git branch -d` refuses an unmerged branch, which is the rule: it stays for review.
      branchKept = yield* git
        .deleteLocalBranch({ cwd: worktree.root, refName: worktree.branch, force: discard })
        .pipe(
          Effect.as(false),
          Effect.orElseSucceed(() => true),
        );
    }
    yield* append({ type: "worktreeRemoved", threadId, at: yield* nowIso, branchKept });
    return branchKept
      ? `Removed ${worktree.path}. Branch ${worktree.branch} is not merged, so it stays.`
      : `Removed ${worktree.path}${worktree.branch === null ? "" : ` and branch ${worktree.branch}`}.`;
  });

  const removeWorktree: Workers["Service"]["removeWorktree"] = (input) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const worker = (yield* fold).workers.get(input.threadId);
        if (worker === undefined || !worker.worktree)
          return yield* new WorkerError({ message: `Worker ${input.threadId} has no worktree.` });
        if (isRunning(worker.state))
          return yield* new WorkerError({
            message: `Worker ${input.threadId} is still at its task. Stop it or wait for its report first.`,
          });
        return yield* dropWorktree(input.threadId, input.discard);
      }),
    );

  /** A worktree worker that ends having changed nothing loses its worktree and branch at once. */
  const dropIfUnchanged = Effect.fn("Workers.dropIfUnchanged")(function* (threadId: ThreadId) {
    const worker = (yield* fold).workers.get(threadId);
    if (worker === undefined || !worker.worktree || worker.baseCommit === undefined) return;
    const worktree = yield* worktreeOf(threadId);
    if (worktree === undefined) return;
    const status = yield* git.statusDetails(worktree.path).pipe(Effect.option);
    const head = yield* git
      .resolveCommit({ cwd: worktree.path, revision: "HEAD" })
      .pipe(Effect.option);
    if (Option.isNone(status) || Option.isNone(head)) return;
    if (status.value.hasWorkingTreeChanges || head.value.commitSha !== worker.baseCommit) return;
    yield* dropWorktree(threadId, true);
  });

  const checkScope: Workers["Service"]["checkScope"] = Effect.fn("Workers.checkScope")(
    function* (input) {
      if (input.paths.length === 0) return;
      for (const [threadId, worker] of (yield* fold).workers) {
        if (worker.projectId !== input.projectId || worker.worktree || !isRunning(worker.state))
          continue;
        if (!scopesOverlap(worker.scope, input.paths)) continue;
        return yield* new WorkerError({
          message: `Worker ${threadId} is changing ${worker.scope.join(", ")}, which overlaps this scope. Wait for its report, narrow the scope, or give this worker its own worktree.`,
        });
      }
    },
  );

  const recordScope: Workers["Service"]["recordScope"] = (input) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        yield* append({ type: "scoped", at: yield* nowIso, ...input });
      }),
    );

  const stop: Workers["Service"]["stop"] = (threadId) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const worker = (yield* fold).workers.get(threadId);
        if (worker !== undefined && (worker.state === "done" || worker.state === "stopped")) return;
        yield* append({ type: "stopped", threadId, at: yield* nowIso });
        yield* dropIfUnchanged(threadId).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("dropping an unchanged worktree failed", { cause }),
          ),
        );
      }),
    );

  const list: Workers["Service"]["list"] = Effect.fn("Workers.list")(function* (projectId) {
    const current = yield* fold;
    const summaries: Array<WorkerSummary> = [];
    for (const [threadId, worker] of current.workers) {
      const thread = yield* projections
        .findThread(threadId)
        .pipe(Effect.mapError((cause) => new WorkerError({ message: cause.message })));
      if (thread === null || (projectId !== undefined && thread.projectId !== projectId)) continue;
      // Clearing an ended worker settles its thread, which takes it off the panel; new work on
      // the thread un-settles it and brings it back.
      const shell = yield* projections
        .getThreadShell(threadId)
        .pipe(Effect.mapError((cause) => new WorkerError({ message: cause.message })));
      if (shell === null || shell.archivedAt != null || shell.settledOverride === "settled") {
        continue;
      }
      summaries.push({
        threadId,
        projectId: thread.projectId,
        title: thread.title,
        state: worker.state,
        report: worker.lastReport,
        limitResetAt: worker.state === "limit" ? (shell.usageLimitResetAt ?? undefined) : undefined,
        questions: [...current.questions.values()]
          .filter((question) => question.threadId === threadId && !question.answered)
          .map((question) => ({
            id: question.id,
            question: question.question,
            options: question.options,
            recommended: question.recommended,
            fallbackAt: question.fallbackAt,
          })),
      });
    }
    return summaries;
  });

  /** Whether a run did anything a stuck loop would not: new tool results or file changes. */
  const madeProgress = Effect.fn("Workers.madeProgress")(function* (
    threadId: ThreadId,
    runId: OrchestrationV2Run["id"],
  ) {
    const { turnItems } = yield* projections.getThreadRecords(threadId, ["turnItems"]);
    const before: Array<OrchestrationV2TurnItem> = [];
    const during: Array<OrchestrationV2TurnItem> = [];
    for (const item of turnItems) (item.runId === runId ? during : before).push(item);
    return isProgress(before, during);
  });

  /**
   * After a worker's run ends (DESIGN 4.5): a Stop ends its task; a report, an open question or a
   * usage limit leaves it be; anything else starts a new turn, until `STUCK` turns in a row made
   * no progress.
   */
  const onRunEnded = Effect.fn("Workers.onRunEnded")(function* (run: OrchestrationV2Run) {
    if ((yield* memory.roleOf(run.threadId)) !== "worker") return;
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* fold;
        const worker = current.workers.get(run.threadId);
        const at = yield* nowIso;
        if (worker?.handledRuns.has(run.id) === true) return;
        if (run.status === "interrupted" || run.status === "cancelled") {
          if (worker?.state !== "done") {
            yield* append({ type: "stopped", threadId: run.threadId, at });
            yield* dropIfUnchanged(run.threadId).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("dropping an unchanged worktree failed", { cause }),
              ),
            );
          }
          return;
        }
        const state = worker?.state ?? "working";
        if (state === "done" || state === "stopped" || state === "stuck") return;
        if (state === "waiting") return;
        const shell = yield* projections.getThreadShell(run.threadId);
        if (run.status === "failed" && shell?.lastErrorClass === "usage_limit") {
          yield* append({ type: "limited", threadId: run.threadId, at, runId: run.id });
          return;
        }
        const progress = yield* madeProgress(run.threadId, run.id);
        const idle = progress ? 0 : (worker?.idleRestarts ?? 0) + 1;
        if (idle >= STUCK) {
          const thread = yield* projections.findThread(run.threadId);
          yield* append({ type: "stuck", threadId: run.threadId, at, runId: run.id });
          if (thread !== null) {
            yield* memory.note({
              to: { kind: "project", projectId: thread.projectId },
              from: run.threadId,
              sourceId: `gabcode:stuck:${run.threadId}:${run.id}`,
              text: `worker "${thread.title}" is stuck: ${STUCK} turns in a row made no progress, and it was not restarted.`,
            });
          }
          return;
        }
        yield* append({ type: "restarted", threadId: run.threadId, at, runId: run.id, progress });
        yield* tell({
          threadId: run.threadId,
          key: `restart:${run.id}`,
          text: RESTART_NOTE,
          createdBy: "system",
        });
      }),
    );
  });

  /** A turn the engine did not start itself reopens a worker whose task had ended. */
  const onRunStarted = Effect.fn("Workers.onRunStarted")(function* (run: OrchestrationV2Run) {
    const role = yield* memory.roleOf(run.threadId);
    if (role === "main") {
      // The project shows its main session; memory's record decides it, this only mirrors it.
      const shell = yield* projections.getThreadShell(run.threadId);
      if (shell !== null) {
        yield* projects
          .setMainThread({ projectId: shell.projectId, threadId: run.threadId })
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("showing a project's main session failed", { cause }),
            ),
          );
      }
      return;
    }
    if (role !== "worker") return;
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const worker = (yield* fold).workers.get(run.threadId);
        if (worker?.worktree === true && worker.baseCommit === undefined) {
          const worktree = yield* worktreeOf(run.threadId);
          const head =
            worktree === undefined
              ? Option.none()
              : yield* git
                  .resolveCommit({ cwd: worktree.path, revision: "HEAD" })
                  .pipe(Effect.option);
          if (Option.isSome(head)) {
            yield* append({
              type: "based",
              threadId: run.threadId,
              at: yield* nowIso,
              commit: head.value.commitSha,
            });
          }
        }
        if (ENGINE_MESSAGES.some((prefix) => run.userMessageId.startsWith(prefix))) return;
        const state = worker?.state;
        if (state !== "done" && state !== "stopped" && state !== "stuck") return;
        yield* append({
          type: "reopened",
          threadId: run.threadId,
          at: yield* nowIso,
          runId: run.id,
        });
      }),
    );
  });

  /** DESIGN 3.1: the user's message is logged as its turn starts, the agent's steps as it ends. */
  const logTurn = (threadId: ThreadId) =>
    memory
      .ingest(threadId)
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("logging a turn to memory failed", { threadId, cause }),
        ),
      );

  const handle: Workers["Service"]["handle"] = (event) =>
    (event.type === "thread.archived" ||
    event.type === "thread.unarchived" ||
    event.type === "thread.settled" ||
    event.type === "thread.unsettled" ||
    event.type === "thread.deleted"
      ? // The list leaves out settled and archived threads, so a cleared worker leaves the panel.
        PubSub.publish(changes, undefined)
      : event.type !== "run.updated"
        ? Effect.void
        : TERMINAL.includes(event.payload.status)
          ? Effect.andThen(logTurn(event.threadId), onRunEnded(event.payload))
          : event.payload.status === "running"
            ? Effect.andThen(logTurn(event.threadId), onRunStarted(event.payload))
            : event.payload.status === "rolled_back"
              ? memory.rewound(event.threadId)
              : Effect.void
    ).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("a worker's run reaction failed", { threadId: event.threadId, cause }),
      ),
    );

  const start: Workers["Service"]["start"] = Effect.fn("Workers.start")(function* () {
    // Fallbacks still pending when the server stopped fire late, at once.
    const current = yield* fold.pipe(Effect.orElseSucceed((): WorkerFold => foldWorkers([])));
    for (const question of current.questions.values()) {
      if (!question.answered && question.fallbackAt !== undefined) {
        yield* armFallback(question.id, question.threadId, question.fallbackAt);
      }
    }
    const reactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(engine.streamDomainEvents, (event) =>
        reactions.run(event.threadId, handle(event)),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("the worker event stream failed", { cause }),
        ),
      ),
    );
  });

  return Workers.of({
    report,
    ask,
    answer,
    stop,
    removeWorktree,
    checkScope,
    recordScope,
    list,
    changes: Stream.fromPubSub(changes),
    start,
    handle,
  });
});

export const layer = Layer.effect(Workers, make);
