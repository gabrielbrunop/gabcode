import {
  ASSISTANT_CITATION_CONTEXT_LENGTH,
  ASSISTANT_CITATION_MAX_COMMENT_LENGTH,
  ASSISTANT_CITATION_MAX_ID_LENGTH,
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  EnvironmentId,
  MessageId,
  ThreadId,
  type AssistantCitation,
} from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import { describe, expect, it } from "vite-plus/test";

import {
  assistantCitationFromLocation,
  assistantCitationNavigation,
  selectAssistantCitationHref,
  selectAssistantCitationKey,
} from "./assistantCitationNavigation";

const citation: AssistantCitation = {
  version: 1,
  environmentId: EnvironmentId.make("environment-one"),
  threadId: ThreadId.make("thread-one"),
  messageId: MessageId.make("assistant-one"),
  text: "first line\n\tsecond line (with a #hash & spaces) 🚀",
  start: 12,
  end: 59,
  prefix: "Before:\n",
  suffix: "\nAfter.",
};

function createCitationRouter(initialEntry = "/environment-one/thread-one") {
  const root = createRootRoute();
  const thread = createRoute({ getParentRoute: () => root, path: "/$environmentId/$threadId" });
  return createRouter({
    routeTree: root.addChildren([thread]),
    history: createMemoryHistory({ initialEntries: [initialEntry] }),
  });
}

describe("assistant citation navigation", () => {
  it("preserves encoded quote whitespace through router navigation and reload", async () => {
    const router = createCitationRouter();
    await router.navigate(assistantCitationNavigation(citation));

    expect(assistantCitationFromLocation(router.state.location.href)).toEqual(citation);
    expect(selectAssistantCitationHref(router.state.location)).toBe(router.state.location.href);
    expect(selectAssistantCitationKey(router.state.location)).toBe(
      router.state.location.state.assistantCitationActivation,
    );
    let href = router.history.location.href;
    for (let reload = 0; reload < 3; reload++) {
      const reloaded = createCitationRouter(href);
      await reloaded.load();
      // A reload loses the activation, so the history key stands in.
      expect(selectAssistantCitationKey(reloaded.state.location)).toBe(
        reloaded.state.location.state.__TSR_key ?? null,
      );
      await reloaded.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: citation.environmentId, threadId: citation.threadId },
        hash: true,
        replace: true,
      });
      href = reloaded.history.location.href;
      expect(assistantCitationFromLocation(href)).toEqual(citation);
    }

    // Each CJK character percent-encodes to nine href characters before base64url.
    const cjk = (length: number) => "引".repeat(length);
    const longest: AssistantCitation = {
      ...citation,
      environmentId: EnvironmentId.make(cjk(ASSISTANT_CITATION_MAX_ID_LENGTH)),
      threadId: ThreadId.make(cjk(ASSISTANT_CITATION_MAX_ID_LENGTH)),
      messageId: MessageId.make(cjk(ASSISTANT_CITATION_MAX_ID_LENGTH)),
      text: cjk(ASSISTANT_CITATION_MAX_TEXT_LENGTH),
      comment: cjk(ASSISTANT_CITATION_MAX_COMMENT_LENGTH),
      end: citation.start + ASSISTANT_CITATION_MAX_TEXT_LENGTH,
      prefix: cjk(ASSISTANT_CITATION_CONTEXT_LENGTH),
      suffix: cjk(ASSISTANT_CITATION_CONTEXT_LENGTH),
    };
    await router.navigate(assistantCitationNavigation(longest));
    expect(assistantCitationFromLocation(router.state.location.href)).toEqual(longest);
  });
});
