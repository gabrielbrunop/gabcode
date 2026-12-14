import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertMultiTurnOutput } from "./codex_output.ts";
import { projectionFor } from "../shared.ts";

function isReplayFrameWithType(
  frame: unknown,
  type: string,
): frame is { readonly type: string; readonly options?: Record<string, unknown> } {
  return (
    typeof frame === "object" &&
    frame !== null &&
    "type" in frame &&
    (frame as { readonly type?: unknown }).type === type
  );
}

export function assertMultiTurnClaudeOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertMultiTurnOutput(result, transcript);

  const projection = projectionFor(result, transcript.scenario);
  // Every run opens its own provider session.
  assert.lengthOf(projection.providerThreads, projection.runs.length);
  assert.isTrue(
    projection.providerThreads.every((providerThread) => providerThread.nativeThreadRef !== null),
  );
  assert.sameMembers(
    projection.runs.map((run) => run.providerThreadId),
    projection.providerThreads.map((providerThread) => providerThread.id),
  );

  const outboundFrames = transcript.entries.flatMap((entry) =>
    entry.type === "expect_outbound" ? [entry.frame] : [],
  );
  const queryOpenFrames = outboundFrames.filter((frame) =>
    isReplayFrameWithType(frame, "query.open"),
  );
  const promptOfferFrames = outboundFrames.filter((frame) =>
    isReplayFrameWithType(frame, "prompt.offer"),
  );

  assert.lengthOf(promptOfferFrames, 2);
  assert.lengthOf(queryOpenFrames, 2);
  assert.isTrue(queryOpenFrames.every((frame) => frame.options?.resume === undefined));
}
