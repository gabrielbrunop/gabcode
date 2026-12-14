import { byteLength } from "./Lines.ts";

// The recent window (DESIGN 4.6): a session's latest entries word for word after the view. Its
// start only moves forward, and only when the window passes RECENT, back to about half, so the
// request prefix changes once every few turns rather than every turn.

/** A session's recent window, in bytes. */
export const RECENT = 20_000;

export interface RecentEntry {
  readonly seq: number;
  readonly kind: string;
  readonly text: string;
}

const render = (entry: RecentEntry) => `#${entry.seq} ${entry.kind}: ${entry.text}`;
const size = (entry: RecentEntry) => byteLength(render(entry)) + 1;

/**
 * Where the window starts, as a timeline position. `end` is the first position not in it (the new
 * messages, which the request carries on their own). The start stays put while the window fits.
 */
export function recentStart(input: {
  readonly entries: ReadonlyArray<RecentEntry>;
  readonly previousStart: number;
  readonly end: number;
  readonly budget: number;
}): number {
  const start = Math.min(input.previousStart, input.end);
  let total = 0;
  for (let index = start; index < input.end; index += 1) total += size(input.entries[index]!);
  if (total <= input.budget) return start;
  // Drop back to about half, then forward to a user message, so a turn is never cut in two.
  let next = start;
  while (next < input.end && total > input.budget / 2) {
    total -= size(input.entries[next]!);
    next += 1;
  }
  while (next < input.end && input.entries[next]!.kind !== "user") next += 1;
  return next;
}

/**
 * The window's text. When one long turn alone passes the budget, the oldest tool results give way
 * first, then tool calls, then replies; the user's words stay, and a call keeps its place even
 * when its result does not fit.
 */
export function renderRecent(
  entries: ReadonlyArray<RecentEntry>,
  start: number,
  end: number,
  budget: number,
): string {
  const window = entries.slice(start, end);
  const kept = window.map(() => true);
  let total = window.reduce((sum, entry) => sum + size(entry), 0);
  for (const kind of ["echo", "tool", "talk", "file", "note"]) {
    for (let index = 0; index < window.length && total > budget; index += 1) {
      const entry = window[index]!;
      if (entry.kind !== kind || !kept[index]) continue;
      kept[index] = false;
      total -= size(entry);
    }
  }
  return window
    .map((entry, index) =>
      kept[index] ? render(entry) : `#${entry.seq} ${entry.kind}: (in the view only)`,
    )
    .join("\n");
}
