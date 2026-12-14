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
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { forkParked } from "../../serverActivation.ts";
import * as Memory from "../memory/Memory.ts";
import { MemoryStore, type MemoryStoreError } from "../memory/Store.ts";
import {
  foldWorkers,
  isProgress,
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
    /** Ends a worker's task without a report: the user or the main agent stopped it. */
    readonly stop: (threadId: ThreadId) => Effect.Effect<void, Failure>;
    readonly list: (projectId: string) => Effect.Effect<ReadonlyArray<WorkerSummary>, Failure>;
    /** Emits after every change the worker panel shows. */
    readonly changes: Stream.Stream<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/gabcode/workers/Workers") {}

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

  const stop: Workers["Service"]["stop"] = (threadId) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const worker = (yield* fold).workers.get(threadId);
        if (worker !== undefined && (worker.state === "done" || worker.state === "stopped")) return;
        yield* append({ type: "stopped", threadId, at: yield* nowIso });
      }),
    );

  const list: Workers["Service"]["list"] = Effect.fn("Workers.list")(function* (projectId) {
    const current = yield* fold;
    const summaries: Array<WorkerSummary> = [];
    for (const [threadId, worker] of current.workers) {
      const thread = yield* projections
        .findThread(threadId)
        .pipe(Effect.mapError((cause) => new WorkerError({ message: cause.message })));
      if (thread === null || thread.projectId !== projectId) continue;
      summaries.push({
        threadId,
        projectId,
        title: thread.title,
        state: worker.state,
        report: worker.lastReport,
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
          if (worker?.state !== "done")
            yield* append({ type: "stopped", threadId: run.threadId, at });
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

  const handle: Workers["Service"]["handle"] = (event) =>
    (event.type === "run.updated" && TERMINAL.includes(event.payload.status)
      ? onRunEnded(event.payload)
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
    list,
    changes: Stream.fromPubSub(changes),
    start,
    handle,
  });
});

export const layer = Layer.effect(Workers, make);
