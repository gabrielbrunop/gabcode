import { CommandId, MessageId, OrchestratorMcpFailure, ThreadId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Option from "effect/Option";
import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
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
  session_tell: McpToolAccess.actsAsCaller(({ to, text }) =>
    Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      const threads = yield* ThreadManagementService.ThreadManagementService;
      const from = yield* callerThread;
      const project = yield* memory.projectNamed(to).pipe(Effect.option);
      const key = `${from}:${yield* Clock.currentTimeMillis}`;
      if (Option.isSome(project) && project.value.mainThreadId === undefined) {
        // A project nobody has talked in yet has no main session; the message joins its memory.
        yield* memory.note({
          to: { kind: "project", projectId: project.value.projectId },
          from,
          sourceId: `gabcode:tell:${key}`,
          text,
        });
        return { text: `Added to project ${project.value.title}'s memory.` };
      }
      const threadId = ThreadId.make(
        Option.isSome(project) ? project.value.mainThreadId! : to.trim(),
      );
      yield* threads
        .dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`gabcode:tell:${key}`),
          threadId,
          messageId: MessageId.make(`gabcode:tell:${key}`),
          text,
          attachments: [],
          senderThreadId: from,
          createdBy: "agent",
          creationSource: "mcp",
          deliveryIntent: "auto",
          dispatchMode: { type: "queue_after_active" },
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({
                code: "invalid_request",
                message: `Could not send to ${to}: ${"message" in error ? String(error.message) : String(error)}`,
              }),
          ),
        );
      return {
        text: Option.isSome(project)
          ? `Sent to project ${project.value.title}'s main session.`
          : `Sent to session ${threadId}.`,
      };
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "OrchestratorMcpFailure" ? error : toFailure(error),
      ),
    ),
  ),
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
