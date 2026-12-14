import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { readLocalApi } from "../localApi";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";

/**
 * Redacts every entry of a session from memory (DESIGN 3.8): the chat keeps its shape, but its
 * text is overwritten wherever it is stored, so this asks first.
 */
export function useForgetThreadFromMemory() {
  const gt = useGT();
  const act = useAtomCommand(serverEnvironment.actOnMemory, { label: "forget thread" });
  return async (threadRef: ScopedThreadRef, title: string) => {
    const api = readLocalApi();
    if (!api) return;
    const confirmed = await settlePromise(() =>
      api.dialogs.confirm(
        gt`Remove "${{ title }}" from memory? Its messages are overwritten in memory and in the chat. This cannot be undone.`,
      ),
    );
    if (confirmed._tag === "Failure" || !confirmed.value) return;
    const result = await act({
      environmentId: threadRef.environmentId,
      input: { action: "redact_session", threadId: threadRef.threadId },
    });
    toastManager.add(
      stackedThreadToast(
        result._tag === "Failure"
          ? {
              type: "error",
              title: gt`Could not remove the thread from memory`,
              description: String(squashAtomCommandFailure(result)),
            }
          : { type: "success", title: gt`Removed from memory.` },
      ),
    );
  };
}
