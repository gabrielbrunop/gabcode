import { useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type CodexFeedbackSubmission,
  submitCodexFeedback,
} from "@t3tools/client-runtime/state/threads";
import { MessageId, type ScopedThreadRef } from "@t3tools/contracts";
import { hasProviderUsageLimits } from "@t3tools/shared/usageLimits";
import { Atom } from "effect/reactivity";

import { useThreadPicks } from "../modelPicker/ModelPicker.tsx";
import { randomUUID } from "../../platform/native.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentThreadShells, threadEnvironment } from "../../state/threads.ts";

const NO_SHELL = Atom.make(null);

/** The composer's own commands for a thread, as apps/mobile's composer state offers them: `/usage` and Codex's `/feedback`. */
export function useComposerLocalCommands(threadRef: ScopedThreadRef, hasThread: boolean) {
  const picks = useThreadPicks(threadRef);
  const shell = useAtomValue(
    hasThread ? environmentThreadShells.threadShellAtom(threadRef) : NO_SHELL,
  );
  const config = picks.config;
  const provider =
    config?.providers.find((candidate) => candidate.instanceId === picks.selection?.instanceId) ??
    null;
  return {
    provider,
    modelSelection: picks.selection,
    runtimeMode: picks.runtimeMode,
    offersUsageLimits:
      provider !== null &&
      hasProviderUsageLimits(
        provider.driver,
        config?.providers ?? [],
        config?.usageLimitSources ?? [],
      ),
    codexFeedback: hasThread && provider?.driver === "codex",
    activeProviderThreadId: shell?.activeProviderThreadId ?? null,
  };
}

const feedbackFamily = Atom.family((_key: string) =>
  Atom.make<ReadonlyArray<CodexFeedbackSubmission>>([]).pipe(Atom.keepAlive),
);

/** The thread's Codex `/feedback` uploads, each shown above its composer until dismissed. */
export function useCodexFeedbackSubmissions(key: string) {
  return {
    submissions: useAtomValue(feedbackFamily(key)),
    dismiss: (id: MessageId) =>
      appAtomRegistry.update(feedbackFamily(key), (current) =>
        current.filter((entry) => entry.id !== id),
      ),
  };
}

/** apps/mobile's Codex `/feedback`: uploads the session's logs to OpenAI with the reason. */
export function sendCodexFeedback(input: {
  readonly threadRef: ScopedThreadRef;
  readonly key: string;
  readonly command: string;
  readonly reason: { readonly reason?: string };
  readonly clearDraft: () => void;
}) {
  return submitCodexFeedback({
    submission: {
      id: MessageId.make(randomUUID()),
      command: input.command,
      createdAt: new Date().toISOString(),
    },
    clearDraft: input.clearDraft,
    onUpdate: (submission) =>
      appAtomRegistry.update(feedbackFamily(input.key), (current) =>
        current.some((entry) => entry.id === submission.id)
          ? current.map((entry) => (entry.id === submission.id ? submission : entry))
          : [...current, submission],
      ),
    upload: () =>
      runAtomCommand(
        appAtomRegistry,
        threadEnvironment.uploadFeedback,
        {
          environmentId: input.threadRef.environmentId,
          input: { threadId: input.threadRef.threadId, ...input.reason },
        },
        { reportFailure: false },
      ),
  });
}
