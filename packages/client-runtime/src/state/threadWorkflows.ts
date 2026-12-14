import { type ChatAttachment, type OrchestrationV2ProviderCapabilities } from "@t3tools/contracts";
import { copySorted } from "@t3tools/shared/Array";
import { isSlashCommand } from "@t3tools/shared/composerTrigger";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { compactionBlocksSteering } from "./composerDispatch.ts";
import type { ThreadStructure } from "./models.ts";

type Projection = ThreadStructure;
type Run = Projection["runs"][number];
type Message = Projection["messages"][number];
type ProviderSession = Projection["providerSessions"][number];

const ACTIVE_RUN_STATUSES = new Set<Run["status"]>(["preparing", "starting", "running", "waiting"]);

export interface QueuedThreadRun {
  readonly run: Run;
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly messageId: Message["id"];
  readonly context?: Message["context"];
  /** After Stop the server still moves a queued command first, but rejects a steer. */
  readonly stopBlocksPromotion: boolean;
  /** A requested result needs its own turn, so it cannot steer. */
  readonly startsOwnTurn: boolean;
  /** Carries the attribution a sent message shows: automation, agent sender, or guest. */
  readonly message?: Message;
}

export interface ThreadQueueWorkflowState {
  readonly activeRun: Run | null;
  readonly queuedRuns: ReadonlyArray<QueuedThreadRun>;
  readonly isHeld: boolean;
  readonly canPromoteToSteer: boolean;
  readonly canSendNow: boolean;
}

export function resolveActiveThreadRun(projection: Pick<Projection, "runs">): Run | null {
  return projection.runs.findLast((run) => ACTIVE_RUN_STATUSES.has(run.status)) ?? null;
}

function resolveThreadProviderSession(projection: Projection): ProviderSession | null {
  const activeRun = resolveActiveThreadRun(projection);
  const providerThreadId = activeRun?.providerThreadId ?? projection.thread.activeProviderThreadId;
  const activeProviderThread =
    providerThreadId === null
      ? null
      : (projection.providerThreads.find((thread) => thread.id === providerThreadId) ?? null);
  const attachedProviderThread =
    activeProviderThread ??
    projection.providerThreads.find(
      (thread) => thread.appThreadId === projection.thread.id && thread.providerSessionId !== null,
    ) ??
    null;
  const sessionId = attachedProviderThread?.providerSessionId ?? null;
  if (sessionId !== null) {
    return projection.providerSessions.find((session) => session.id === sessionId) ?? null;
  }
  return (
    projection.providerSessions.findLast(
      (session) => session.status !== "stopped" && session.status !== "error",
    ) ?? null
  );
}

export function threadSteersDuringCompaction(projection: Projection | null | undefined): boolean {
  if (projection == null) return false;
  return (
    resolveThreadProviderSession(projection)?.capabilities.turns.activeSteeringDuringCompaction ===
    true
  );
}

function supportsSteering(turns: OrchestrationV2ProviderCapabilities["turns"]): boolean {
  return (
    turns.supportsActiveSteering ||
    (turns.supportsInterrupt && turns.supportsSteeringByInterruptRestart)
  );
}

/** The server rejects a steer into a run that Stop has reached, though the run still reads as running. */
export function runStopRequested(
  projection: Pick<Projection, "turnItems"> | null | undefined,
  runId: Run["id"] | null | undefined,
): boolean {
  if (projection == null || runId == null) return false;
  return projection.turnItems.some(
    (item) =>
      item.runId === runId && item.type === "run_interrupt_request" && item.status !== "cancelled",
  );
}

export function threadCanSteer(
  projection: Projection | null,
  input: {
    readonly compactionRunning: boolean;
    readonly activeRunId: Run["id"] | null | undefined;
  },
): boolean {
  const turns = projection && resolveThreadProviderSession(projection)?.capabilities.turns;
  // A steer submitted before the session attaches can wait for its provider turn.
  if (turns && !supportsSteering(turns)) return false;
  if (runStopRequested(projection, input.activeRunId)) return false;
  return !compactionBlocksSteering({
    compactionRunning: input.compactionRunning,
    steersDuringCompaction: turns?.activeSteeringDuringCompaction === true,
  });
}

export function getUserQueuedThreadRuns(
  projection: Pick<Projection, "runs" | "messages">,
): ReadonlyArray<Run> {
  if (!projection.runs.some((run) => run.status === "queued")) return [];

  const automaticCompletionMessageIds = new Set(
    projection.messages
      .filter(
        (message) =>
          message.delegatedCompletion !== undefined || message.notification !== undefined,
      )
      .map((message) => message.id),
  );
  return projection.runs.filter(
    (run) => run.status === "queued" && !automaticCompletionMessageIds.has(run.userMessageId),
  );
}

export function deriveThreadQueueWorkflowState(
  projection: Projection,
  resolve: M = mFallback,
): ThreadQueueWorkflowState {
  const activeRun = resolveActiveThreadRun(projection);
  const session = resolveThreadProviderSession(projection);
  const capabilities = session?.capabilities.turns;
  const canSteer = capabilities !== undefined && supportsSteering(capabilities);
  const hasSteerableProviderTurn =
    activeRun?.status === "running" &&
    activeRun.activeAttemptId !== null &&
    projection.providerTurns.some(
      (turn) => turn.runAttemptId === activeRun.activeAttemptId && turn.status === "running",
    );
  const stopRequested = runStopRequested(projection, activeRun?.id);
  const queuedRuns = copySorted(
    getUserQueuedThreadRuns(projection),
    (left, right) =>
      (left.queuePosition ?? left.ordinal) - (right.queuePosition ?? right.ordinal) ||
      left.ordinal - right.ordinal,
  ).map((run) => {
    const message = projection.messages.find((candidate) => candidate.id === run.userMessageId);
    return {
      run,
      // A queued guest message shows the guest's words; the agent still gets the attributed text.
      text: message?.context?.guest?.text ?? message?.text ?? resolve(msg("Queued message")),
      attachments: message?.attachments ?? [],
      messageId: run.userMessageId,
      stopBlocksPromotion: stopRequested && !(message !== undefined && isSlashCommand(message)),
      startsOwnTurn: run.outputSchema !== undefined,
      ...(message?.context ? { context: message.context } : {}),
      ...(message ? { message } : {}),
    };
  });

  return {
    activeRun,
    queuedRuns,
    isHeld: projection.runs.some((run) => run.status === "queued" && run.queueHeld === true),
    canSendNow:
      activeRun === null &&
      projection.thread.archivedAt == null &&
      projection.thread.deletedAt == null,
    canPromoteToSteer:
      ((activeRun?.status === "preparing" || activeRun?.status === "starting") &&
        (capabilities === undefined || canSteer)) ||
      (hasSteerableProviderTurn && canSteer),
  };
}

/** A move inserts before the destination's successor. Null appends, undefined disables. */
export function queuedRunMoves(
  queued: ReadonlyArray<{ readonly run: Pick<Run, "id"> }>,
  index: number,
  resolve: M = mFallback,
) {
  if (queued.length < 2 || !queued[index]) return [];
  return [
    { id: "moveUp", title: resolve(msg("Move up")), beforeRunId: queued[index - 1]?.run.id },
    {
      id: "moveDown",
      title: resolve(msg("Move down")),
      beforeRunId: queued[index + 1] ? (queued[index + 2]?.run.id ?? null) : undefined,
    },
  ] as const;
}

export function canDetachThreadProviderSession(projection: Projection): boolean {
  const session = resolveThreadProviderSession(projection);
  return session !== null && session.status !== "stopped" && session.status !== "error";
}
