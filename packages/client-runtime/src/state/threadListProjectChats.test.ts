import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { gatherProjectWorkers, workersUnderChat } from "./threadList.ts";

const environmentId = EnvironmentId.make("home");

function row(id: string, project: string | null, group?: string) {
  return {
    environmentId,
    id: ThreadId.make(id),
    project,
    ...(group === undefined ? {} : { group: { id: group, name: group } }),
  } as never as {
    readonly environmentId: EnvironmentId;
    readonly id: ThreadId;
    readonly project: string | null;
    readonly group?: { readonly id: string; readonly name: string };
  };
}

// The chat of project "a" is thread "chat-a"; project "b" has no chat.
const chatOf = (thread: { readonly project: string | null }) =>
  thread.project === "a" ? ThreadId.make("chat-a") : null;
const ids = (threads: ReadonlyArray<{ readonly id: string }>) => threads.map((t) => t.id);

describe("gatherProjectWorkers", () => {
  it("lists the chat first, then its workers in shelf order, at the project's highest place", () => {
    const threads = [
      row("other", "b"),
      row("worker-1", "a"),
      row("loose", null),
      row("chat-a", "a"),
      row("worker-2", "a"),
    ];
    expect(ids(gatherProjectWorkers(threads, chatOf))).toEqual([
      "other",
      "chat-a",
      "worker-1",
      "worker-2",
      "loose",
    ]);
  });

  it("keeps a project's workers together when its chat is in another shelf", () => {
    const threads = [row("worker-1", "a"), row("other", "b"), row("worker-2", "a")];
    expect(ids(gatherProjectWorkers(threads, chatOf))).toEqual(["worker-1", "worker-2", "other"]);
  });

  it("leaves threads in a group where the group put them", () => {
    const threads = [row("grouped", "a", "g"), row("chat-a", "a"), row("worker", "a")];
    expect(ids(gatherProjectWorkers(threads, chatOf))).toEqual(["grouped", "chat-a", "worker"]);
  });
});

describe("workersUnderChat", () => {
  it("marks only the workers that follow their own chat", () => {
    const threads = [
      row("chat-a", "a"),
      row("worker-1", "a"),
      row("other", "b"),
      row("worker-2", "a"),
    ];
    expect([...workersUnderChat(threads, chatOf)]).toEqual(["home:worker-1"]);
  });
});
