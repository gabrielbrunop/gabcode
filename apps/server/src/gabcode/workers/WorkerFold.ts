import type { OrchestrationV2TurnItem, ThreadId } from "@t3tools/contracts";

/** Turns in a row without progress after which a worker is not restarted (DESIGN 4.5). */
export const STUCK = 3;

export const RESTART_NOTE =
  "Your turn ended, but your task is not finished: continue it. When it is done, call worker_report.";

export type WorkerState = "working" | "waiting" | "limit" | "stuck" | "done" | "stopped";

/** The worker log's records; the panel and the restart rule are folds of them. */
export type WorkerEvent = { readonly threadId: ThreadId; readonly at: string } & (
  | { readonly type: "reported"; readonly text: string }
  | {
      readonly type: "asked";
      readonly questionId: string;
      readonly question: string;
      readonly options: ReadonlyArray<string>;
      readonly recommended?: string;
      readonly fallbackAt?: string;
    }
  | {
      readonly type: "answered";
      readonly questionId: string;
      readonly text: string;
      readonly by: "user" | "main" | "fallback";
    }
  | { readonly type: "stopped" }
  | { readonly type: "restarted"; readonly runId: string; readonly progress: boolean }
  | { readonly type: "limited"; readonly runId: string }
  | { readonly type: "stuck"; readonly runId: string }
);

export interface WorkerQuestion {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly question: string;
  readonly options: ReadonlyArray<string>;
  readonly recommended: string | undefined;
  readonly fallbackAt: string | undefined;
  readonly answered: boolean;
}

export interface WorkerRecord {
  readonly state: WorkerState;
  readonly reports: number;
  readonly lastReport: string | undefined;
  /** Restarts in a row whose turn made no progress. */
  readonly idleRestarts: number;
  /** Runs whose end was already acted on. */
  readonly handledRuns: ReadonlySet<string>;
}

export interface WorkerFold {
  readonly workers: ReadonlyMap<ThreadId, WorkerRecord>;
  readonly questions: ReadonlyMap<string, WorkerQuestion>;
}

const FRESH: WorkerRecord = {
  state: "working",
  reports: 0,
  lastReport: undefined,
  idleRestarts: 0,
  handledRuns: new Set(),
};

export function foldWorkers(events: ReadonlyArray<WorkerEvent>): WorkerFold {
  const workers = new Map<ThreadId, WorkerRecord>();
  const questions = new Map<string, WorkerQuestion>();
  for (const event of events) {
    const worker = workers.get(event.threadId) ?? FRESH;
    const handled = (runId: string) => new Set([...worker.handledRuns, runId]);
    switch (event.type) {
      case "reported":
        workers.set(event.threadId, {
          ...worker,
          state: "done",
          reports: worker.reports + 1,
          lastReport: event.text,
        });
        break;
      case "asked":
        questions.set(event.questionId, {
          id: event.questionId,
          threadId: event.threadId,
          question: event.question,
          options: event.options,
          recommended: event.recommended,
          fallbackAt: event.fallbackAt,
          answered: false,
        });
        workers.set(event.threadId, worker);
        break;
      case "answered": {
        const question = questions.get(event.questionId);
        if (question !== undefined)
          questions.set(event.questionId, { ...question, answered: true });
        break;
      }
      case "stopped":
        workers.set(event.threadId, { ...worker, state: "stopped" });
        break;
      case "restarted":
        workers.set(event.threadId, {
          ...worker,
          state: "working",
          idleRestarts: event.progress ? 0 : worker.idleRestarts + 1,
          handledRuns: handled(event.runId),
        });
        break;
      case "limited":
        workers.set(event.threadId, {
          ...worker,
          state: "limit",
          handledRuns: handled(event.runId),
        });
        break;
      case "stuck":
        workers.set(event.threadId, {
          ...worker,
          state: "stuck",
          handledRuns: handled(event.runId),
        });
        break;
    }
  }
  // A worker that is still at its task but has a question open waits for the answer.
  for (const [threadId, worker] of workers) {
    if (worker.state !== "working" && worker.state !== "limit") continue;
    const open = [...questions.values()].some(
      (question) => question.threadId === threadId && !question.answered,
    );
    if (open && worker.state === "working") workers.set(threadId, { ...worker, state: "waiting" });
  }
  return { workers, questions };
}

// What a tool returned, without the ids and times that differ every time it is called again.
// Only tool results count: reasoning, messages and notices are new text every turn, even in a
// loop that gets nowhere.
function signature(item: OrchestrationV2TurnItem): string | undefined {
  switch (item.type) {
    case "command_execution":
      return `shell ${item.input}\n${item.exitCode ?? ""}\n${item.output ?? ""}`;
    case "file_search":
    case "web_search":
    case "dynamic_tool": {
      const {
        id: _id,
        threadId: _threadId,
        runId: _runId,
        nodeId: _nodeId,
        providerThreadId: _providerThreadId,
        providerTurnId: _providerTurnId,
        nativeItemRef: _nativeItemRef,
        parentItemId: _parentItemId,
        ordinal: _ordinal,
        startedAt: _startedAt,
        completedAt: _completedAt,
        updatedAt: _updatedAt,
        deferredWork: _deferredWork,
        ...rest
      } = item as OrchestrationV2TurnItem & Record<string, unknown>;
      return JSON.stringify(rest);
    }
    default:
      return undefined;
  }
}

/**
 * A turn makes progress when it changes a file or receives a tool result the worker had not
 * received before (DESIGN 4.5). Repeating the same reads and failures is not progress.
 */
export function isProgress(
  before: ReadonlyArray<OrchestrationV2TurnItem>,
  during: ReadonlyArray<OrchestrationV2TurnItem>,
): boolean {
  if (during.some((item) => item.type === "file_change")) return true;
  const seen = new Set(before.flatMap((item) => signature(item) ?? []));
  return during.some((item) => {
    const own = signature(item);
    return own !== undefined && !seen.has(own);
  });
}
