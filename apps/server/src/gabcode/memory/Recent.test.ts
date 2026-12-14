import { assert, describe, it } from "@effect/vitest";

import { recentStart, renderRecent, type RecentEntry } from "./Recent.ts";

const turn = (seq: number, size: number): ReadonlyArray<RecentEntry> => [
  { seq, kind: "user", text: "u".repeat(size) },
  { seq: seq + 1, kind: "tool", text: "ls" },
  { seq: seq + 2, kind: "echo", text: "e".repeat(size) },
  { seq: seq + 3, kind: "talk", text: "t".repeat(size) },
];

describe("recent window", () => {
  it("keeps its start while the window fits, so the request prefix stays put", () => {
    const entries = [...turn(1, 100), ...turn(5, 100)];
    assert.strictEqual(recentStart({ entries, previousStart: 0, end: 8, budget: 10_000 }), 0);
  });

  it("drops back to about half when full, starting at a user message", () => {
    const entries = Array.from({ length: 20 }, (_, index) => turn(index * 4 + 1, 200)).flat();
    const start = recentStart({ entries, previousStart: 0, end: entries.length, budget: 4_000 });
    assert.strictEqual(entries[start]!.kind, "user");
    const text = renderRecent(entries, start, entries.length, 4_000);
    assert.isAtMost(Buffer.byteLength(text), 2_000 + 1_000);
    assert.isAbove(start, 0);
  });

  it("only moves its start forward", () => {
    const entries = Array.from({ length: 10 }, (_, index) => turn(index * 4 + 1, 300)).flat();
    let start = 0;
    for (let end = 4; end <= entries.length; end += 4) {
      const next = recentStart({ entries, previousStart: start, end, budget: 3_000 });
      assert.isAtLeast(next, start);
      start = next;
    }
  });

  it("gives up tool results before the user's words when one turn passes the budget", () => {
    const entries = turn(1, 3_000);
    const text = renderRecent(entries, 0, entries.length, 7_000);
    assert.include(text, "#1 user: " + "u".repeat(3_000));
    assert.include(text, "#3 echo: (in the view only)");
    assert.include(text, "#2 tool: ls");
  });
});
