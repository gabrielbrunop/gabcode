import { assert, describe, it } from "@effect/vitest";

import { attachmentLine } from "./Attachments.ts";
import { entriesOfTurnItem } from "./Entries.ts";
import { byteLength, NODE } from "./Lines.ts";

describe("attachments", () => {
  it("writes the mechanical line, quoting the start of the text within NODE", () => {
    assert.strictEqual(
      attachmentLine(
        { type: "image", name: "error.png" },
        { text: "TypeError: cannot read\n property 'id'", pages: 0 },
      ),
      `image: error.png: "TypeError: cannot read property 'id'"`,
    );
    assert.strictEqual(
      attachmentLine({ type: "file", name: "contract.pdf" }, { text: "", pages: 12 }),
      "file: contract.pdf (12 pages)",
    );
    const long = attachmentLine(
      { type: "file", name: "notes.md" },
      { text: "word ".repeat(400), pages: 0 },
    );
    assert.isAtMost(byteLength(long), NODE);
    assert.isTrue(long.endsWith(`…"`));
  });

  it("logs each attachment as an entry after its message, with its stored copy", () => {
    const item = {
      id: "t1",
      type: "user_message",
      text: "look",
      attachments: [
        { type: "image", id: "img-1", name: "shot.png", mimeType: "image/png", sizeBytes: 10 },
      ],
    } as unknown as Parameters<typeof entriesOfTurnItem>[0];
    const entries = entriesOfTurnItem(
      item,
      new Map([["img-1", { hash: "ab".repeat(32), path: "/store/abab.png", sizeBytes: 10 }]]),
    );
    assert.deepStrictEqual(
      entries.map((entry) => [entry.sourceId, entry.kind]),
      [
        ["t1", "user"],
        ["t1:file:img-1", "file"],
      ],
    );
    assert.include(
      entries[0]!.text,
      "[attachment: shot.png (image/png, 10 bytes, sha256 abababababababab)]",
    );
    assert.include(entries[1]!.text, "path: /store/abab.png");
  });
});
