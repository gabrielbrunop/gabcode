import { expect, it } from "vite-plus/test";

import { compactionBlocksSteering, composerRunsDraftLocally } from "./composerDispatch.ts";

it.each([
  [true, true, false],
  [true, false, true],
  [false, false, false],
] as const)(
  "blocks steering during a provider's own compaction (running %s, takes steers %s)",
  (compactionRunning, steersDuringCompaction, expected) => {
    expect(compactionBlocksSteering({ compactionRunning, steersDuringCompaction })).toBe(expected);
  },
);

it("treats only the commands the composer runs itself as local", () => {
  const none = { holdsOnlyText: true, usageLimits: false, codexFeedback: false };
  const all = { ...none, usageLimits: true, codexFeedback: true };
  for (const text of ["/usage-limits", "/feedback slow"]) {
    expect(composerRunsDraftLocally({ ...all, text })).toBe(true);
    expect(composerRunsDraftLocally({ ...none, text })).toBe(false);
  }
  expect(composerRunsDraftLocally({ ...all, text: "fix the bug" })).toBe(false);
  expect(composerRunsDraftLocally({ ...all, holdsOnlyText: false, text: "/usage-limits" })).toBe(
    false,
  );
});
