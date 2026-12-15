import { OrchestratorMcpFailure } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as Memory from "../../../gabcode/memory/Memory.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { MemoryToolkit } from "./tools.ts";

// An agent reaches its own session's memory; other sessions and projects come with projects.
const callerThread = Effect.gen(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  if (scope.thread === undefined) {
    return yield* new OrchestratorMcpFailure({
      code: "invalid_request",
      message: "Memory tools work only from an agent's session.",
    });
  }
  return scope.thread.threadId;
});

const toFailure = (error: { readonly _tag: string; readonly message?: string }) =>
  error._tag === "MemoryError"
    ? new OrchestratorMcpFailure({ code: "invalid_request", message: error.message ?? "" })
    : unavailable();

const run = <E extends { readonly _tag: string; readonly message?: string }, R>(
  effect: Effect.Effect<string, E, R>,
) =>
  effect.pipe(
    Effect.map((text) => ({ text })),
    Effect.mapError(toFailure),
  );

export const layer = McpToolAccess.toLayer(MemoryToolkit, {
  memory_zoom: McpToolAccess.readsAsCaller(({ id, page, project }) =>
    Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      return yield* run(memory.zoom({ threadId: yield* callerThread, id, page, project }));
    }),
  ),
  memory_search: McpToolAccess.readsAsCaller(({ query, project }) =>
    Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      return yield* run(memory.search({ threadId: yield* callerThread, query, project }));
    }),
  ),
  memory_date: McpToolAccess.readsAsCaller(({ id }) =>
    Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      const parsed = Memory.parseLineId(id);
      if (parsed === undefined) {
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: `"${id}" is not an entry id such as #42.`,
        });
      }
      return yield* run(memory.date(parsed.seq));
    }),
  ),
  memory_pins_used: McpToolAccess.readsAsCaller(({ ids }) =>
    Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      const unknown = yield* memory.pinsUsed(ids).pipe(Effect.mapError(toFailure));
      return {
        text: unknown.length === 0 ? "Recorded." : `Recorded. Not pins: ${unknown.join(", ")}.`,
      };
    }),
  ),
  memory_rebuild: McpToolAccess.actsAsCaller(({ id, reason }) =>
    Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      return yield* run(memory.rebuild({ threadId: yield* callerThread, id, reason }));
    }),
  ),
});
