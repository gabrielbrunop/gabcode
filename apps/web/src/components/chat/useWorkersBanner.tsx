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
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useClientSettings } from "../../hooks/useSettings";
import { useThreadActions } from "../../hooks/useThreadActions";
import { formatDayAwareTimestamp } from "../../timestampFormat";
import { Input } from "../ui/input";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { ComposerBanner } from "./ComposerBanner";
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

const RUNNING: ReadonlySet<MemoryWorkerState> = new Set(["working", "waiting", "limit", "stuck"]);

/**
 * The main session's worker panel (DESIGN 4.4, 4.5): its project's workers with their states and
 * reports, and the questions they wait on, which the user can answer here like the main session
 * can. An ended worker stays until its thread is archived.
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
    (worker) => worker.projectId === input.projectId,
  );
  if (!enabled || input.environmentId === null || workers.length === 0) return null;
  return {
    id: `workers:${input.projectId}`,
    variant: workers.some((worker) => worker.state === "waiting" || worker.state === "stuck")
      ? "warning"
      : "info",
    group: "attention",
    icon: <UsersIcon />,
    title: <WorkersTitle count={workers.filter((worker) => RUNNING.has(worker.state)).length} />,
    children: <WorkerList environmentId={input.environmentId} workers={workers} />,
  };
}

function WorkersTitle(props: { readonly count: number }) {
  if (props.count === 0) return <T>Workers finished</T>;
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
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const { settleThread } = useThreadActions();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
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
    <ComposerBanner.Body className="pe-2 pb-1">
      <ul className="flex flex-col gap-2">
        {props.workers.map((worker) => (
          <li key={worker.threadId} className="flex flex-col gap-1">
            <div className="flex items-center gap-2 text-sm">
              <span className="min-w-0 truncate font-medium">{worker.title}</span>
              <span className="shrink-0 text-muted-foreground">
                {messages(STATE_LABEL[worker.state])}
              </span>
              {worker.state === "limit" && worker.limitResetAt !== null ? (
                <span className="shrink-0 text-muted-foreground">
                  <T>
                    continues{" "}
                    <Var>
                      {formatDayAwareTimestamp(
                        worker.limitResetAt,
                        timestampFormat,
                        undefined,
                        undefined,
                        messages,
                      )}
                    </Var>
                  </T>
                </span>
              ) : null}
              {RUNNING.has(worker.state) ? (
                <Button
                  size="xs"
                  variant="ghost"
                  className="ms-auto"
                  disabled={busy}
                  onClick={() => void run({ action: "stop_worker", threadId: worker.threadId })}
                >
                  <T>Stop</T>
                </Button>
              ) : (
                <Button
                  size="xs"
                  variant="ghost"
                  className="ms-auto"
                  onClick={() =>
                    void settleThread(scopeThreadRef(props.environmentId, worker.threadId))
                  }
                >
                  <T>Clear</T>
                </Button>
              )}
            </div>
            {worker.report !== null && !RUNNING.has(worker.state) ? (
              <p className="line-clamp-3 ps-3 text-sm whitespace-pre-wrap text-muted-foreground">
                {worker.report}
              </p>
            ) : null}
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
                <form
                  className="flex gap-1"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const text = (drafts[question.id] ?? "").trim();
                    if (text === "") return;
                    void run({ action: "answer_worker", questionId: question.id, text }).then(() =>
                      setDrafts((current) => ({ ...current, [question.id]: "" })),
                    );
                  }}
                >
                  <Input
                    size="sm"
                    value={drafts[question.id] ?? ""}
                    placeholder={gt`Answer in your own words`}
                    onChange={(event) =>
                      setDrafts((current) => ({ ...current, [question.id]: event.target.value }))
                    }
                  />
                  <Button size="xs" type="submit" disabled={busy}>
                    <T>Answer</T>
                  </Button>
                </form>
              </div>
            ))}
          </li>
        ))}
      </ul>
    </ComposerBanner.Body>
  );
}
