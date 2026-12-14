import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { selectLatestSubagentsByChildThread } from "@t3tools/client-runtime/state/thread-relationships";
import {
  normalizeSubagentStatus,
  reconcileProjectedSubagentWithShell,
} from "@t3tools/client-runtime/state/thread-subagents";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  isOrchestrationV2WorkActive,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { deriveSubagentElapsedMs } from "@t3tools/shared/orchestrationTiming";
import { T, useGT, useMessages } from "gt-react";
import { ArrowLeftIcon, ArrowUpRightIcon, SquareIcon, XIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { ComposerHandleContext } from "../../composerHandleContext";
import type { SideThreadParentPanel } from "../../lib/sideThreadPane";
import { hostRightPanel, rightPanelHostRef, type ThreadSurface } from "../../rightPanelStore";
import { useQuietThreadProjection, useQuietThreadShell } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { orchestrationEnvironment } from "../../state/orchestration";
import { useEnvironmentScope } from "../../state/session";
import { useEnvironmentShellStatus } from "../../state/shell";
import { threadEnvironment, useEnvironmentThread } from "../../state/threads";
import {
  isThreadRouteSnapshotAuthoritative,
  resolveThreadRouteRenderState,
} from "../../threadRoutes";
import { useOpenThreadFamily, useThreadLoadFailure } from "../ThreadRouteView";
import { useAtomCommand } from "../../state/use-atom-command";
import { useThreadPopout } from "../../threadPopoutStore";
import { textDirection } from "../../textDirection";
import ChatView from "../ChatView";
import { PoppedOutThreadState } from "../ThreadPopoutHost";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { AgentElapsed } from "./AgentElapsed";
import { BackgroundThreadContext } from "./backgroundThread";
import { ThreadRelationshipIcon, threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { closeThreadFindIn } from "./threadFindStore";
import {
  projectionToTimingSource,
  resolvePanelSubagentStopTarget,
  toSubagentElapsedInput,
} from "./threadSubagentsPanel.logic";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

export function SubagentPaneHeader(props: {
  readonly title: string;
  readonly leading?: ReactNode;
  readonly trailing?: ReactNode;
  readonly onBackToSubagents?: (() => void) | undefined;
  readonly onOpenInMainView?: (() => void) | undefined;
  readonly onClose?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <div className="flex h-9 shrink-0 items-center gap-1.5 border-b border-border/60 pr-1.5 pl-2">
      {props.onBackToSubagents ? (
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Back to subagents`}
              onClick={props.onBackToSubagents}
            >
              <ArrowLeftIcon />
            </Button>
          }
          label={gt`Back to subagents`}
          side="bottom"
        />
      ) : null}
      {props.leading}
      <h2
        className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
        dir={textDirection(props.title)}
      >
        {props.title}
      </h2>
      {props.trailing}
      {props.onOpenInMainView ? (
        <SharedTooltipTrigger
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Open in main view`}
              onClick={props.onOpenInMainView}
            >
              <ArrowUpRightIcon />
            </Button>
          }
          label={gt`Open in main view`}
          side="bottom"
        />
      ) : null}
      {props.onClose ? (
        <Button variant="ghost-muted" size="icon-xs" aria-label={gt`Close`} onClick={props.onClose}>
          <XIcon />
        </Button>
      ) : null}
    </div>
  );
}

/**
 * A subagent or linked thread as a tab: the thread's own chat, which decides its bottom, the
 * composer or the read-only bar, as it does on the main screen.
 */
export default function SideThreadPane(props: {
  /** The thread whose panel shows the tab. */
  readonly parentRef: ScopedThreadRef;
  readonly surface: ThreadSurface;
  readonly parentPanel: SideThreadParentPanel;
  readonly onClose: () => void;
  readonly onBackToSubagents?: (() => void) | undefined;
  readonly onOpenInMainView?: (() => void) | undefined;
}) {
  const { parentRef, surface } = props;
  const { threadId } = surface;
  const gt = useGT();
  const m = useMessages();
  const threadRef = scopeThreadRef(parentRef.environmentId, threadId);
  const poppedOut = useThreadPopout(threadRef) !== undefined;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the parent panel as host in the panel store, and closes this side thread's find with its pane
  useEffect(() => {
    // A popped-out thread is not shown here, so its panel actions stay its own.
    if (poppedOut) return;
    const ref = scopeThreadRef(parentRef.environmentId, threadId);
    const unhost = hostRightPanel(ref, parentRef);
    return () => {
      unhost();
      // Crossing the sheet breakpoint remounts the pane in the same commit, which re-hosts it.
      queueMicrotask(() => {
        if (rightPanelHostRef(ref) === ref) closeThreadFindIn(scopedThreadKey(ref));
      });
    };
  }, [parentRef, poppedOut, threadId]);
  const shell = useQuietThreadShell(threadRef);
  const bootstrapComplete = isThreadRouteSnapshotAuthoritative(
    useEnvironmentShellStatus(parentRef.environmentId),
  );
  // The shell can leave an idle subagent out, so its own detail says whether it still exists.
  const unlistedDetail = useEnvironmentThread(
    shell === null ? parentRef.environmentId : null,
    shell === null ? threadId : null,
  );
  useOpenThreadFamily(threadRef, bootstrapComplete && shell === null);
  const renderState = resolveThreadRouteRenderState({
    bootstrapComplete,
    serverThreadExists: shell !== null,
    serverThreadDeleted: shell?.deletedAt != null,
    unlistedThreadDetail: unlistedDetail,
    draftThreadExists: false,
  });
  const loadFailure = useThreadLoadFailure(
    shell === null ? threadRef : null,
    renderState,
    unlistedDetail.error,
  );
  const projection = useQuietThreadProjection(threadRef)?.projection;
  const providers = useEnvironmentProviders().get(parentRef.environmentId);
  const thread = shell ?? projection?.thread ?? null;
  // `EnvironmentThreadShell` omits `creationSource`; read the underlying wire shell or projection thread.
  const threadMeta = shell?.source ?? projection?.thread ?? null;
  const ownerParentId = thread?.lineage.parentThreadId ?? null;
  const ownerParentRef =
    ownerParentId !== null && ownerParentId !== threadId
      ? scopeThreadRef(parentRef.environmentId, ownerParentId)
      : parentRef;
  const ownerParentProjection = useQuietThreadProjection(ownerParentRef)?.projection;
  const canOperate = useEnvironmentScope(parentRef.environmentId, AuthOrchestrationOperateScope);
  const canOperateWorkflow = useAtomValue(
    orchestrationEnvironment.stopWorkflow.permissionAtom(parentRef.environmentId),
  );
  const interruptTurn = useAtomCommand(threadEnvironment.interruptTurn, { reportFailure: false });
  const stopWorkflowCommand = useAtomCommand(orchestrationEnvironment.stopWorkflow, {
    reportFailure: false,
  });
  const [stopping, setStopping] = useState(false);

  const matchedSubagent = selectLatestSubagentsByChildThread(
    ownerParentProjection?.subagents ?? [],
  ).get(threadId);
  const timingSource = shell?.source ?? projectionToTimingSource(projection);
  const reconciledSubagent =
    matchedSubagent === undefined
      ? null
      : reconcileProjectedSubagentWithShell(matchedSubagent, timingSource);
  const subagentStatus =
    reconciledSubagent !== null
      ? normalizeSubagentStatus(reconciledSubagent.status)
      : timingSource !== null
        ? normalizeSubagentStatus(
            timingSource.activityRunStatus ??
              (timingSource.status === "queued" ? "pending" : timingSource.status),
          )
        : null;
  const subagentRunning = subagentStatus !== null && isOrchestrationV2WorkActive(subagentStatus);
  const subagentProviderInstanceId =
    thread?.modelSelection.instanceId ?? matchedSubagent?.providerInstanceId;
  const subagentProvider = providers?.find(
    (entry) => entry.instanceId === subagentProviderInstanceId,
  );
  const subagentDriver = subagentProvider?.driver ?? matchedSubagent?.driver;
  const stopTarget = resolvePanelSubagentStopTarget({
    subagent: matchedSubagent,
    childThreadId: threadId,
    childThread: threadMeta,
    active: subagentRunning,
    canOperate,
    canOperateWorkflow,
  });

  const stopSubagent = async () => {
    if (stopTarget === null || stopping) return;
    setStopping(true);
    const result =
      stopTarget.kind === "workflow"
        ? await stopWorkflowCommand({
            environmentId: parentRef.environmentId,
            input: stopTarget.input,
          })
        : await interruptTurn({ environmentId: parentRef.environmentId, input: stopTarget.input });
    setStopping(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add({
        type: "error",
        title:
          stopTarget.kind === "workflow"
            ? gt`Could not stop workflow`
            : gt`Could not stop subagent`,
      });
    }
  };

  const subagentTiming =
    subagentStatus === null
      ? null
      : toSubagentElapsedInput({
          status: subagentStatus,
          startedAt:
            reconciledSubagent !== null
              ? reconciledSubagent.startedAt
              : (timingSource?.activityRunStartedAt ?? timingSource?.latestRunStartedAt ?? null),
          completedAt: subagentRunning
            ? null
            : reconciledSubagent !== null
              ? reconciledSubagent.completedAt
              : (timingSource?.latestRunCompletedAt ?? null),
        });
  const showSubagentElapsed =
    subagentTiming !== null && deriveSubagentElapsedMs(subagentTiming, 0) !== null;

  const title = thread === null ? gt`Subagent` : formatSubagentDisplayTitle(thread.title);

  return (
    <div
      data-side-thread-pane={threadId}
      data-testid="side-thread-pane"
      className="flex h-full min-h-0 flex-col"
    >
      <SubagentPaneHeader
        title={title}
        onBackToSubagents={props.onBackToSubagents}
        onOpenInMainView={thread !== null ? props.onOpenInMainView : undefined}
        onClose={props.onClose}
        leading={
          <ThreadRelationshipIcon
            driver={subagentDriver}
            provider={subagentProvider}
            status={subagentStatus}
          />
        }
        trailing={
          <>
            {subagentStatus !== null ? (
              <span className="flex shrink-0 items-center gap-1 text-2xs tabular-nums text-muted-foreground">
                <span
                  className={
                    subagentRunning
                      ? "text-info"
                      : subagentStatus === "failed"
                        ? "text-destructive"
                        : undefined
                  }
                >
                  {threadRelationshipStatusLabel(subagentStatus, m)}
                </span>
                {showSubagentElapsed && subagentTiming !== null ? (
                  <>
                    <span aria-hidden>·</span>
                    <AgentElapsed agent={subagentTiming} compact />
                  </>
                ) : null}
              </span>
            ) : null}
            {stopTarget !== null ? (
              <SharedTooltipTrigger
                render={
                  <Button
                    variant="ghost-muted"
                    size="icon-xs"
                    aria-label={
                      stopTarget.kind === "workflow" ? gt`Stop entire workflow` : gt`Stop subagent`
                    }
                    disabled={stopping}
                    onClick={() => void stopSubagent()}
                  >
                    {stopping ? (
                      <Spinner size="xs" />
                    ) : (
                      <SquareIcon className="size-3 fill-current text-destructive" />
                    )}
                  </Button>
                }
                label={
                  stopTarget.kind === "workflow" ? (
                    <T>Stop entire workflow</T>
                  ) : (
                    <T>Stop subagent</T>
                  )
                }
                side="bottom"
              />
            ) : null}
          </>
        }
      />
      {renderState === "missing" ? (
        <p className="p-3 text-xs text-muted-foreground">
          <T>This thread is no longer available.</T>
        </p>
      ) : loadFailure !== null && thread === null ? (
        <p className="p-3 text-xs text-muted-foreground">
          <T>Could not load this thread</T>
        </p>
      ) : (renderState === "loading" || renderState === "failed") &&
        thread === null ? null : poppedOut ? (
        <PoppedOutThreadState threadRef={threadRef} />
      ) : (
        <BackgroundThreadContext value>
          <ComposerHandleContext value={null}>
            <ChatView
              environmentId={parentRef.environmentId}
              threadId={threadId}
              routeKind="server"
              embedded={props.parentPanel}
            />
          </ComposerHandleContext>
        </BackgroundThreadContext>
      )}
    </div>
  );
}
