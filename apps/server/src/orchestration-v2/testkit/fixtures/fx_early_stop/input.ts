import { SIMPLE_PROMPT, TURN_INTERRUPT_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

/**
 * Stop right after the prompt, then a follow-up. fx 0.0.13 answers the
 * prompt with stopReason cancelled. The follow-up runs in a fresh fx session,
 * spliced from the live recording's second turn.
 */
export function fxEarlyStopInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: TURN_INTERRUPT_PROMPT },
      { type: "interrupt", targetRunIndex: 1 },
      { type: "message", text: SIMPLE_PROMPT },
    ],
  };
}
