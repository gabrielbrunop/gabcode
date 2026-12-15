import { assert, describe, it } from "@effect/vitest";

import {
  chatgptExport,
  claudeCodeTranscript,
  claudeExport,
  gabcodeLines,
  gabmemItems,
  gabmemMemory,
  type ImportItem,
} from "./Converters.ts";
import { applyRedactions, findSecrets, placeAnswers, placeTask } from "./Import.ts";
import { conversationHash } from "./Sources.ts";

const kinds = (item: { readonly entries: ReadonlyArray<{ kind: string; text: string }> }) =>
  item.entries.map((entry) => [entry.kind, entry.text]);

describe("import converters (DESIGN 3.11)", () => {
  it("keeps a Claude Code transcript's messages and tools, and drops reasoning and side chats", () => {
    const lines = [
      '{"type":"custom-title","sessionId":"s1"}',
      '{"type":"user","sessionId":"s1","timestamp":"2026-01-02T03:04:05Z","message":{"role":"user","content":"fix the build"}}',
      '{"type":"assistant","sessionId":"s1","timestamp":"2026-01-02T03:04:06Z","message":{"content":[{"type":"thinking","thinking":"hmm"},{"type":"text","text":"Looking."},{"type":"tool_use","name":"Bash","input":{"command":"cargo build"}}]}}',
      '{"type":"user","sessionId":"s1","timestamp":"2026-01-02T03:04:07Z","message":{"content":[{"type":"tool_result","content":"ok"}]}}',
      '{"type":"user","isSidechain":true,"sessionId":"s1","timestamp":"2026-01-02T03:04:08Z","message":{"content":"subagent"}}',
      "not json",
    ].join("\n");
    const conversation = claudeCodeTranscript(lines, "file-stem");
    assert.strictEqual(conversation.source, "claude-code:s1");
    assert.deepStrictEqual(kinds(conversation), [
      ["user", "fix the build"],
      ["talk", "Looking."],
      ["tool", 'Bash {"command":"cargo build"}'],
      ["echo", "ok"],
    ]);
    assert.strictEqual(conversation.entries[0]!.time, Date.parse("2026-01-02T03:04:05Z"));
    // The same transcript hashes the same, so a second import skips it.
    assert.strictEqual(
      conversationHash(conversation),
      conversationHash(claudeCodeTranscript(lines, "file-stem")),
    );
  });

  it("follows a Claude export's messages", () => {
    const [conversation] = claudeExport(`[{"uuid":"c1","name":"Trip","chat_messages":[
      {"sender":"human","text":"where to stay?","content":[],"created_at":"2025-05-01T10:00:00Z"},
      {"sender":"assistant","content":[{"type":"text","text":"Near the station."}],"created_at":"2025-05-01T10:00:05Z"}]}]`);
    assert.strictEqual(conversation!.source, "claude:c1");
    assert.strictEqual(conversation!.title, "Trip");
    assert.deepStrictEqual(kinds(conversation!), [
      ["user", "where to stay?"],
      ["talk", "Near the station."],
    ]);
  });

  it("follows a ChatGPT conversation's current branch, without its thoughts or old branches", () => {
    const [conversation] =
      chatgptExport(`[{"id":"g1","title":"t","create_time":1700000000.0,"current_node":"c","mapping":{
      "r":{"id":"r","message":null,"parent":null},
      "a":{"id":"a","parent":"r","message":{"author":{"role":"user"},"create_time":1700000001.0,"content":{"content_type":"text","parts":["hi"]}}},
      "x":{"id":"x","parent":"a","message":{"author":{"role":"assistant"},"content":{"content_type":"text","parts":["an old branch"]}}},
      "t":{"id":"t","parent":"a","message":{"author":{"role":"assistant"},"content":{"content_type":"thoughts","parts":["thinking"]}}},
      "c":{"id":"c","parent":"t","message":{"author":{"role":"assistant"},"create_time":1700000002.0,"content":{"content_type":"text","parts":["hello"]}}}}}]`);
    assert.deepStrictEqual(kinds(conversation!), [
      ["user", "hi"],
      ["talk", "hello"],
    ]);
    assert.strictEqual(conversation!.entries[1]!.time, 1_700_000_002_000);
  });

  it("reads the GabCode format and refuses a line that is not a conversation", () => {
    const [conversation] = gabcodeLines(
      '{"source":"notes:42","title":"Trip","entries":[{"kind":"user","text":"Where?","time":5},{"kind":"thinking","text":"x","time":6}]}\n',
    );
    assert.deepStrictEqual(kinds(conversation!), [["user", "Where?"]]);
    assert.throws(() => gabcodeLines('{"entries":[]}'));
  });

  it("maps gabmem's memories by scope and pin, so no project receives another's", () => {
    const memory = (id: string, scope: string, pinned: boolean, text: string) =>
      gabmemMemory(
        `---\nformat: 2\nid: ${id}\nrecorded_at: 2026-11-28 12:00:00.001000+00:00\nscope: ${scope}\nmachine_label: devbox\n${pinned ? "pinned: true\n" : ""}observed_at: 2026-11-28\n---\n\n${text}\n`,
      )!;
    const items = gabmemItems(
      [
        memory("A", "general", true, "Ask one at a time\n\nBody"),
        memory("B", "project:disko", false, "Batch releases"),
        memory("C", "general", false, "Reads Durant"),
        memory("D", "machine", false, "Small disk"),
        memory("E", "project:gabread", true, "Comments explain decisions"),
      ],
      (m) => `h-${m.id}`,
    );
    const byHash = new Map<string, ImportItem>(items.map((item) => [item.hash, item]));
    const a = byHash.get("h-A")!;
    assert.isTrue(a.type === "pin" && a.project === null && a.title === "Ask one at a time");
    const b = byHash.get("h-B")!;
    assert.isTrue(
      b.type === "conversation" && b.project.kind === "name" && b.project.name === "disko",
    );
    const c = byHash.get("h-C")!;
    assert.isTrue(c.type === "unplaced" && c.machine === null && c.note.time > 0);
    const d = byHash.get("h-D")!;
    assert.isTrue(d.type === "unplaced" && d.machine === "devbox");
    const e = byHash.get("h-E")!;
    assert.isTrue(e.type === "pin" && e.project?.kind === "name" && e.project.name === "gabread");
    assert.strictEqual(
      memory("A", "general", true, "x").time,
      Date.parse("2026-11-28T12:00:00.001+00:00"),
    );
  });
});

describe("import review and placement", () => {
  const item: ImportItem = {
    type: "unplaced",
    hash: "h",
    source: "s",
    machine: null,
    note: {
      kind: "note",
      text: "my key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345 ok",
      time: 1,
    },
  };

  it("shows each likely secret with the text around it, and masks the chosen span only", () => {
    const secrets = findSecrets([item]);
    assert.strictEqual(secrets.length, 1);
    assert.strictEqual(secrets[0]!.context, "my key is [secret] ok");
    const [redacted] = applyRedactions(
      [item],
      [{ item: 0, entry: 0, span: [secrets[0]!.start, secrets[0]!.end] }],
    );
    const text = redacted!.type === "unplaced" ? redacted!.note.text : "";
    assert.isTrue(text.startsWith("my key is "));
    assert.isTrue(text.endsWith(" ok"));
    assert.notInclude(text, "sk-ant");
    assert.strictEqual(findSecrets([redacted!]).length, 0);
  });

  it("reads placement answers by number, in the forms models write them", () => {
    const answers = placeAnswers('[1] disko\n- [2] "Personal"\n* [3] **pin**\nnoise\n[x] y');
    assert.deepStrictEqual(
      [...answers],
      [
        [1, "disko"],
        [2, "Personal"],
        [3, "pin"],
      ],
    );
    const task = placeTask({
      projects: ["disko", "Personal"],
      memories: [
        { text: "Reads\nDurant", machine: null },
        { text: "Small disk", machine: "devbox" },
      ],
    });
    assert.include(task, "[1] Reads Durant");
    assert.include(task, "[2] (machine devbox) Small disk");
    assert.include(task, "- disko");
  });
});
