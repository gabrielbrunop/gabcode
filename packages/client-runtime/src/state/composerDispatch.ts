import { isUsageLimitsCommand } from "@t3tools/shared/usageLimits";

import { parseCodexFeedbackCommand } from "./threadFeedback.ts";

export type ComposerDispatchMode = "auto" | "queue" | "steer" | "restart";
export type ActiveTurnComposerAction = Exclude<ComposerDispatchMode, "auto">;

export function resolveComposerDispatchMode(input: {
  readonly running: boolean;
  readonly alternateModifier: boolean;
  readonly activeTurnDefault?: ActiveTurnComposerAction;
  /** False while the active turn cannot take steering input. */
  readonly canSteer?: boolean;
}): ComposerDispatchMode {
  if (!input.running) return "auto";
  if (input.canSteer === false) return "queue";
  const defaultAction = input.activeTurnDefault ?? "steer";
  if (input.alternateModifier) return defaultAction === "queue" ? "steer" : "queue";
  return defaultAction;
}

// A provider's own automatic compaction takes steers only where the provider says a steer leaves
// it running.
export function compactionBlocksSteering(input: {
  readonly compactionRunning: boolean;
  readonly steersDuringCompaction: boolean;
}): boolean {
  return input.compactionRunning && !input.steersDuringCompaction;
}

export function alternateComposerDispatchAction(
  activeTurnDefault?: ActiveTurnComposerAction,
): ActiveTurnComposerAction {
  return resolveComposerDispatchMode({
    running: true,
    alternateModifier: true,
    ...(activeTurnDefault === undefined ? {} : { activeTurnDefault }),
  }) as ActiveTurnComposerAction;
}

/** The composer runs these drafts itself, so they never queue for or steer a running turn. */
export function composerRunsDraftLocally(input: {
  readonly text: string;
  /** The text a send reads `/feedback` from, when it strips more than `text`. */
  readonly commandText?: string;
  readonly holdsOnlyText: boolean;
  readonly usageLimits: boolean;
  readonly codexFeedback: boolean;
}): boolean {
  if (!input.holdsOnlyText) return false;
  return (
    (input.usageLimits && isUsageLimitsCommand(input.text)) ||
    (input.codexFeedback && parseCodexFeedbackCommand(input.commandText ?? input.text) !== null)
  );
}
