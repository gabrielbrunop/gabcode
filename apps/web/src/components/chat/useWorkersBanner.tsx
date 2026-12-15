import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, MemoryWorker, MemoryWorkerState } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, Var, msg, useGT, useMessages } from "gt-react";
import { UsersIcon } from "lucide-react";
import { useState } from "react";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const STATE_LABEL = {
  working: msg({ context: "a worker's state" })`working`,
  waiting: msg({ context: "a worker's state, waiting for an answer" })`waiting for an answer`,
  limit: msg({ context: "a worker's state" })`at its usage limit`,
  stuck: msg({ context: "a worker's state" })`stuck`,
  done: msg({ context: "a worker's state" })`done`,
  stopped: msg({ context: "a worker's state" })`stopped`,
} satisfies Record<MemoryWorkerState, unknown>;

type MemoryLiveAtom = ReturnType<typeof serverEnvironment.memoryLive>;
type MemoryLiveResult = MemoryLiveAtom extends Atom.Atom<infer R> ? R : never;
// Stays initial, so a thread that is not a main session subscribes to nothing.
const NO_WORKERS_ATOM: Atom.Atom<MemoryLiveResult> = Atom.make(
  AsyncResult.initial() as MemoryLiveResult,
).pipe(Atom.withLabel("workers-banner:off"));

// Ended workers leave the panel; their reports are in the main session's memory.
const SHOWN: ReadonlySet<MemoryWorkerState> = new Set(["working", "waiting", "limit", "stuck"]);

/**
 * The main session's worker panel (DESIGN 4.4): its project's running workers, their states, and
 * the questions they wait on, which the user can answer here like the main session can.
 */
export function useWorkersBanner(input: {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: string | null;
  readonly isMainSession: boolean;
}): ComposerBannerStackItem | null {
  const enabled = input.isMainSession && input.environmentId !== null;
  const query = useAtomValue(
    enabled && input.environmentId !== null
      ? serverEnvironment.memoryLive({ environmentId: input.environmentId, input: {} })
      : NO_WORKERS_ATOM,
  );
  const snapshot = enabled ? AsyncResult.getOrElse(query, () => null) : null;
  const workers = (snapshot?.workers ?? []).filter(
    (worker) => worker.projectId === input.projectId && SHOWN.has(worker.state),
  );
  if (!enabled || input.environmentId === null || workers.length === 0) return null;
  return {
    id: `workers:${input.projectId}`,
    variant: workers.some((worker) => worker.state === "waiting" || worker.state === "stuck")
      ? "warning"
      : "info",
    group: "attention",
    icon: <UsersIcon />,
    title: <WorkersTitle count={workers.length} />,
    children: <WorkerList environmentId={input.environmentId} workers={workers} />,
  };
}

function WorkersTitle(props: { readonly count: number }) {
  return props.count === 1 ? (
    <T>1 worker running</T>
  ) : (
    <T>
      <Var>{props.count}</Var> workers running
    </T>
  );
}

function WorkerList(props: {
  readonly environmentId: EnvironmentId;
  readonly workers: ReadonlyArray<MemoryWorker>;
}) {
  const gt = useGT();
  const messages = useMessages();
  const act = useAtomCommand(serverEnvironment.actOnMemory, { label: "worker panel act" });
  const [busy, setBusy] = useState(false);
  const run = async (actInput: Parameters<typeof act>[0]["input"]) => {
    if (busy) return;
    setBusy(true);
    const result = await act({ environmentId: props.environmentId, input: actInput });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not reach the worker`,
          description: String(squashAtomCommandFailure(result)),
        }),
      );
    }
  };
  return (
    <ul className="flex flex-col gap-2">
      {props.workers.map((worker) => (
        <li key={worker.threadId} className="flex flex-col gap-1">
          <div className="flex items-center gap-2 text-sm">
            <span className="min-w-0 truncate font-medium">{worker.title}</span>
            <span className="shrink-0 text-muted-foreground">
              {messages(STATE_LABEL[worker.state])}
            </span>
            <Button
              size="xs"
              variant="ghost"
              className="ms-auto"
              disabled={busy}
              onClick={() => void run({ action: "stop_worker", threadId: worker.threadId })}
            >
              <T>Stop</T>
            </Button>
          </div>
          {worker.questions.map((question) => (
            <div key={question.id} className="flex flex-col gap-1 ps-3">
              <span className="text-sm">{question.question}</span>
              <div className="flex flex-wrap gap-1">
                {question.options.map((option) => (
                  <Button
                    key={option}
                    size="xs"
                    variant={option === question.recommended ? "default" : "outline"}
                    disabled={busy}
                    onClick={() =>
                      void run({ action: "answer_worker", questionId: question.id, text: option })
                    }
                  >
                    {option}
                  </Button>
                ))}
              </div>
            </div>
          ))}
        </li>
      ))}
    </ul>
  );
}
