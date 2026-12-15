import { OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as Memory from "../../../gabcode/memory/Memory.ts";
import * as Workers from "../../../gabcode/workers/Workers.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { WorkerToolkit } from "./tools.ts";

const callerThread = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Worker tools work only from an agent's session.",
    });
  }
  return scope.thread.threadId;
});

const toFailure = (error: { readonly _tag: string; readonly message?: string }) =>
  error._tag === "WorkerError" || error._tag === "MemoryError"
    ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.message ?? "" })
    : unavailable();

const requireMain = Effect.gen(function* () {
  const memory = yield* Memory.Memory;
  const threadId = yield* callerThread;
  if ((yield* memory.roleOf(threadId)) !== "main") {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Only the project's main session manages its workers.",
    });
  }
  return threadId;
});

export const layer = McpToolAccess.toLayer(WorkerToolkit, {
  worker_worktree_remove: McpToolAccess.actsAsCaller(({ threadId, discard }) =>
    Effect.gen(function* () {
      const workers = yield* Workers.Workers;
      yield* requireMain;
      const text = yield* workers.removeWorktree({
        threadId: ThreadId.make(threadId),
        discard: discard === true,
      });
      return { text };
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "OrchestratorMcpFailure" ? error : toFailure(error),
      ),
    ),
  ),
  worker_report: McpToolAccess.actsAsCaller(({ text }) =>
    Effect.gen(function* () {
      const workers = yield* Workers.Workers;
      yield* workers.report({ threadId: yield* callerThread, text });
      return { text: "Reported. Your task is done: end your turn." };
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "OrchestratorMcpFailure" ? error : toFailure(error),
      ),
    ),
  ),
  worker_ask: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const workers = yield* Workers.Workers;
      const questionId = yield* workers.ask({ threadId: yield* callerThread, ...input });
      return {
        text: `Asked as ${questionId}. Go on with the rest of your task; the answer arrives as a message.`,
      };
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "OrchestratorMcpFailure" ? error : toFailure(error),
      ),
    ),
  ),
  worker_answer: McpToolAccess.actsAsCaller(({ questionId, text }) =>
    Effect.gen(function* () {
      const workers = yield* Workers.Workers;
      const memory = yield* Memory.Memory;
      const threadId = yield* callerThread;
      if ((yield* memory.roleOf(threadId)) !== "main") {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Only the project's main session answers workers' questions.",
        });
      }
      yield* workers.answer({ questionId, text, fromThreadId: threadId });
      return { text: `Answered ${questionId}; the worker was told.` };
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "OrchestratorMcpFailure" ? error : toFailure(error),
      ),
    ),
  ),
});
