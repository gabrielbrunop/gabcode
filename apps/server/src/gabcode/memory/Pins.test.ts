import { assert, describe, it } from "@effect/vitest";

import {
  foldPins,
  isLiveUserEntry,
  nextPinId,
  PIN_ARCHIVE_MS,
  PIN_TITLE_MS,
  pinsInSight,
  pinState,
  renderPins,
  type PinEvent,
} from "./Pins.ts";

const DAY = 24 * 60 * 60 * 1000;
const suggested = (
  suggestionId: string,
  edit: "add" | "replace" | "remove",
  extra: Partial<Extract<PinEvent, { type: "suggested" }>> = {},
): PinEvent => ({
  type: "suggested",
  suggestionId,
  edit,
  pinId: null,
  text: "Answer in Portuguese.",
  title: "Portuguese",
  scope: "shared",
  sourceSeq: 7,
  at: 0,
  ...extra,
});

describe("pins", () => {
  it("adds a pin only when the user accepts a suggestion, with the user's edits", () => {
    const waiting = foldPins([suggested("s1", "add")]);
    assert.strictEqual(waiting.pins.size, 0);
    assert.strictEqual(waiting.suggestions.length, 1);
    const accepted = foldPins([
      suggested("s1", "add"),
      {
        type: "accepted",
        suggestionId: "s1",
        pinId: "p1",
        text: "Always answer in Portuguese.",
        title: "Portuguese",
        scope: "project-a",
        at: 10,
      },
    ]);
    assert.deepStrictEqual(accepted.suggestions, []);
    assert.strictEqual(accepted.pins.get("p1")?.text, "Always answer in Portuguese.");
    assert.strictEqual(accepted.pins.get("p1")?.scope, "project-a");
  });

  it("leaves no pin for a dismissed suggestion", () => {
    const fold = foldPins([
      suggested("s1", "add"),
      { type: "dismissed", suggestionId: "s1", at: 1 },
    ]);
    assert.strictEqual(fold.pins.size, 0);
    assert.strictEqual(fold.suggestions.length, 0);
  });

  it("replaces and removes existing pins, and drops suggestions about removed ones", () => {
    const base: Array<PinEvent> = [
      {
        type: "pinned",
        pinId: "p1",
        text: "Use tabs.",
        title: "Tabs",
        scope: "shared",
        sourceSeq: null,
        at: 0,
      },
    ];
    const replaced = foldPins([
      ...base,
      suggested("s2", "replace", { pinId: "p1", text: "Use spaces." }),
      {
        type: "accepted",
        suggestionId: "s2",
        pinId: "p1",
        text: "Use spaces.",
        title: "Spaces",
        scope: "shared",
        at: 5,
      },
    ]);
    assert.strictEqual(replaced.pins.get("p1")?.text, "Use spaces.");
    const stale = foldPins([
      ...base,
      suggested("s3", "remove", { pinId: "p1" }),
      { type: "removed", pinId: "p1", at: 6 },
    ]);
    assert.strictEqual(stale.suggestions.length, 0);
    assert.isTrue(stale.pins.get("p1")?.removed);
    const restored = foldPins([
      ...base,
      { type: "removed", pinId: "p1", at: 6 },
      { type: "restored", pinId: "p1", at: 7 },
    ]);
    assert.isFalse(restored.pins.get("p1")?.removed);
  });

  it("decays from full to title to archived, and comes back full when used", () => {
    const events: Array<PinEvent> = [
      {
        type: "pinned",
        pinId: "p1",
        text: "Use tabs.",
        title: "Tabs",
        scope: "shared",
        sourceSeq: null,
        at: 0,
      },
    ];
    const pin = foldPins(events).pins.get("p1")!;
    assert.strictEqual(pinState(pin, PIN_TITLE_MS - 1), "full");
    assert.strictEqual(pinState(pin, PIN_TITLE_MS), "title");
    assert.strictEqual(pinState(pin, PIN_TITLE_MS + PIN_ARCHIVE_MS), "archived");
    const used = foldPins([...events, { type: "used", pinId: "p1", at: 40 * DAY }]).pins.get("p1")!;
    assert.strictEqual(pinState(used, 41 * DAY), "full");
  });

  it("puts every project's pins before the project's own, and hides other projects'", () => {
    const fold = foldPins([
      {
        type: "pinned",
        pinId: "p1",
        text: "Project rule.",
        title: "Rule",
        scope: "project-a",
        sourceSeq: null,
        at: 0,
      },
      {
        type: "pinned",
        pinId: "p2",
        text: "Shared rule.",
        title: "Shared",
        scope: "shared",
        sourceSeq: null,
        at: 1,
      },
      {
        type: "pinned",
        pinId: "p3",
        text: "Other rule.",
        title: "Other",
        scope: "project-b",
        sourceSeq: null,
        at: 2,
      },
    ]);
    const sight = pinsInSight(fold, "project-a", 10);
    assert.deepStrictEqual(
      sight.map(({ pin }) => pin.id),
      ["p2", "p1"],
    );
    const text = renderPins(sight);
    assert.isBelow(text.indexOf("Shared rule."), text.indexOf("Project rule."));
    assert.notInclude(text, "Other rule.");
    assert.strictEqual(nextPinId(fold), "p4");
  });

  it("reads only messages the user typed now for pins", () => {
    assert.isTrue(isLiveUserEntry({ kind: "user", text: "always use tabs", originalAt: null }));
    assert.isFalse(isLiveUserEntry({ kind: "user", text: "[schedule] daily", originalAt: null }));
    assert.isFalse(
      isLiveUserEntry({ kind: "user", text: "[session t1] report", originalAt: null }),
    );
    assert.isFalse(isLiveUserEntry({ kind: "user", text: "old", originalAt: "2025-01-01" }));
    assert.isFalse(isLiveUserEntry({ kind: "talk", text: "hi", originalAt: null }));
  });
});
