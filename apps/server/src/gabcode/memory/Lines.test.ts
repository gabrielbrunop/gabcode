import { assert, describe, it } from "@effect/vitest";

import { cleanLine, ruler, tooLongTask } from "./Compaction.ts";
import { capEcho } from "./Entries.ts";
import {
  byteLength,
  flatEntryText,
  lineId,
  lineTexts,
  NODE,
  nodeKey,
  NOT_SUMMARIZED,
  renderLine,
} from "./Lines.ts";

const entries = [
  { seq: 10, kind: "user", text: "fix the build" },
  { seq: 11, kind: "talk", text: "done" },
  { seq: 12, kind: "tool", text: "x".repeat(600) },
  { seq: 13, kind: "echo", text: "ok" },
];

describe("lines", () => {
  it("names lines by their first entry and size, and merges by their last entry too", () => {
    assert.strictEqual(lineId(entries, { first: 0, level: 0 }), "#10");
    assert.strictEqual(lineId(entries, { first: 2, level: 1 }), "#12+2");
    assert.strictEqual(nodeKey(entries, { first: 0, level: 0 }), "e10");
    assert.strictEqual(nodeKey(entries, { first: 0, level: 2 }), "10+4~13");
  });

  it("uses a short entry as its own line and joins short siblings without a model", () => {
    const texts = lineTexts(entries, new Map());
    assert.strictEqual(texts.text({ first: 0, level: 0 }), "user: fix the build");
    assert.strictEqual(texts.text({ first: 0, level: 1 }), "user: fix the build | talk: done");
  });

  it("shows a long entry as not summarized until its line is written", () => {
    const empty = lineTexts(entries, new Map());
    assert.strictEqual(renderLine(entries, empty, { first: 2, level: 0 }), `#12 ${NOT_SUMMARIZED}`);
    assert.isUndefined(empty.text({ first: 2, level: 1 }));
    const written = lineTexts(entries, new Map([["e12", { text: "tool: wrote x 600 times" }]]));
    assert.strictEqual(written.text({ first: 2, level: 1 }), "tool: wrote x 600 times | echo: ok");
  });

  it("keeps an entry on one line", () => {
    assert.strictEqual(flatEntryText({ kind: "talk", text: "a\n\nb\n c" }), "talk: a ⏎ b ⏎ c");
  });
});

describe("compaction text", () => {
  it("draws a ruler exactly NODE characters long", () => {
    assert.strictEqual(ruler().length, NODE);
    assert.include(ruler(), "50|");
  });

  it("marks where a long line is cut", () => {
    const line = "a".repeat(NODE + 20);
    const retry = tooLongTask("TASK", line);
    assert.include(retry, `${"a".repeat(NODE)}⟦CUT⟧${"a".repeat(20)}`);
  });

  it("cleans a model's line", () => {
    assert.strictEqual(cleanLine('"user: a\n b"\n'), "user: a b");
  });
});

describe("tool results", () => {
  it("keeps the head and tail of a long result within CAP", () => {
    const text = `${"h".repeat(50)}${"m".repeat(1_000)}${"t".repeat(50)}`;
    const capped = capEcho(text, 200);
    assert.isAtMost(capped.length, 200);
    assert.isTrue(capped.startsWith("hhhh"));
    assert.isTrue(capped.endsWith("tttt"));
    assert.include(capped, "characters cut");
    assert.strictEqual(byteLength(capEcho("short", 200)), 5);
  });
});
