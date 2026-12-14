import { assert } from "@effect/vitest";
import type { ProviderReplayTranscript } from "@t3tools/contracts";

import type { OrchestratorV2ScenarioResult } from "../../OrchestratorScenario.ts";
import { assertBaseProjection, projectionFor } from "../shared.ts";

export function assertCodexModelRerouteOutput(
  result: OrchestratorV2ScenarioResult,
  transcript: ProviderReplayTranscript,
) {
  assertBaseProjection({
    result,
    transcript,
    runCount: 2,
    runStatuses: ["completed", "completed"],
  });
  // Each run has its own provider thread, so the turns are told apart by their recorded ids.
  const turns = projectionFor(result, transcript.scenario).providerTurns;
  const turn = (nativeId: string) =>
    turns.find((candidate) => candidate.nativeTurnRef?.nativeId === nativeId);
  const first = turn("01a0d5ed-1957-7a22-8399-d0172af342fd");
  const second = turn("01a0d5ed-2b29-7353-a6d5-7745731173b7");
  assert.isDefined(first);
  assert.isDefined(second);
  // The reroute names the first turn only; without new settings the second turn's model is unknown.
  assert.deepEqual(first?.turnTokenUsage?.models, ["gpt-6-astra"]);
  assert.notProperty(second?.turnTokenUsage, "models");
}
