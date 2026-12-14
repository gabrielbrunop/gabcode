// DESIGN 3.4. A level-`l` line at ordinal `first` covers [first, first + 2^l); lines align like a
// binary counter, so `first` is a multiple of the line's size. Entries only append level-0 lines,
// and a batch merges sibling pairs whose parent line the compactor has already written.

export interface ViewLine {
  readonly first: number;
  readonly level: number;
}

export interface ViewState {
  /** The timeline's entry count. */
  readonly count: number;
  readonly lines: ReadonlyArray<ViewLine>;
  /** A batch started past `high` and has not reached `low` yet. */
  readonly batchOpen: boolean;
}

export interface ViewBudget {
  /** The size that starts a batch. */
  readonly high: number;
  /** The size a batch merges down to. */
  readonly low: number;
}

export interface ViewSizes {
  /** The rendered size of a line in the view, in bytes. */
  readonly size: (line: ViewLine) => number;
  /** Whether the compactor has written the line yet. */
  readonly built: (line: ViewLine) => boolean;
}

/** What one step of the fold changed: the parents merged in order and whether the batch stays open. */
export interface ViewStep {
  readonly count: number;
  readonly merges: ReadonlyArray<ViewLine>;
  readonly batchOpen: boolean;
}

export const EMPTY_VIEW: ViewState = { count: 0, lines: [], batchOpen: false };

export const lineSpan = (line: ViewLine): number => 2 ** line.level;
export const lineEnd = (line: ViewLine): number => line.first + lineSpan(line);
export const parentOf = (line: ViewLine): ViewLine => {
  const span = lineSpan(line) * 2;
  return { first: Math.floor(line.first / span) * span, level: line.level + 1 };
};
export const childrenOf = (line: ViewLine): readonly [ViewLine, ViewLine] => {
  const half = lineSpan(line) / 2;
  return [
    { first: line.first, level: line.level - 1 },
    { first: line.first + half, level: line.level - 1 },
  ];
};
export const sameLine = (left: ViewLine, right: ViewLine): boolean =>
  left.first === right.first && left.level === right.level;

export const viewSize = (lines: ReadonlyArray<ViewLine>, sizes: Pick<ViewSizes, "size">): number =>
  lines.reduce((total, line) => total + sizes.size(line), 0);

/** The index of the left line of each mergeable sibling pair: equal levels, aligned to the parent. */
function siblingPairs(lines: ReadonlyArray<ViewLine>): ReadonlyArray<number> {
  const pairs: Array<number> = [];
  for (let index = 0; index + 1 < lines.length; index += 1) {
    const left = lines[index]!;
    const right = lines[index + 1]!;
    if (
      left.level === right.level &&
      left.first % (lineSpan(left) * 2) === 0 &&
      right.first === lineEnd(left)
    ) {
      pairs.push(index);
    }
  }
  return pairs;
}

/**
 * The pair to merge next: the most due, where due is how long ago it ended in units of its own
 * size, `(count - last) / 2^l` with `last` its last entry. Equal pairs go oldest first.
 */
export function nextMerge(
  state: Pick<ViewState, "count" | "lines">,
  built: ViewSizes["built"],
): ViewLine | undefined {
  let best: { readonly parent: ViewLine; readonly due: number } | undefined;
  for (const index of siblingPairs(state.lines)) {
    const left = state.lines[index]!;
    const parent = parentOf(left);
    if (!built(parent)) continue;
    const last = lineEnd(parent) - 1;
    const due = (state.count - last) / lineSpan(left);
    if (best === undefined || due > best.due) best = { parent, due };
  }
  return best?.parent;
}

/** Replaces the two children of `parent` with it. */
export function applyMerge(state: ViewState, parent: ViewLine): ViewState {
  const [left, right] = childrenOf(parent);
  const index = state.lines.findIndex((line) => sameLine(line, left));
  if (index < 0 || !sameLine(state.lines[index + 1] ?? { first: -1, level: -1 }, right)) {
    throw new Error(`View has no sibling pair under ${parent.first}+${lineSpan(parent)}.`);
  }
  return {
    ...state,
    lines: [...state.lines.slice(0, index), parent, ...state.lines.slice(index + 2)],
  };
}

/** One new entry: its level-0 line goes at the end, and nothing else changes. */
export function appendEntry(state: ViewState): ViewState {
  return {
    ...state,
    count: state.count + 1,
    lines: [...state.lines, { first: state.count, level: 0 }],
  };
}

/**
 * Runs the batch rule at the current entry count: past `high` a batch opens, and an open batch
 * merges built pairs until the view fits `low`. A batch that cannot reach `low` yet stays open and
 * merges what it can at the next step.
 */
export function settle(
  state: ViewState,
  budget: ViewBudget,
  sizes: ViewSizes,
): { readonly state: ViewState; readonly step: ViewStep } {
  let next = state;
  let size = viewSize(next.lines, sizes);
  const merges: Array<ViewLine> = [];
  if (!next.batchOpen && size > budget.high) next = { ...next, batchOpen: true };
  while (next.batchOpen && size > budget.low) {
    const parent = nextMerge(next, sizes.built);
    if (parent === undefined) break;
    const [left, right] = childrenOf(parent);
    next = applyMerge(next, parent);
    size += sizes.size(parent) - sizes.size(left) - sizes.size(right);
    merges.push(parent);
  }
  if (next.batchOpen && size <= budget.low) next = { ...next, batchOpen: false };
  return { state: next, step: { count: next.count, merges, batchOpen: next.batchOpen } };
}

/** Whether a step changed anything a replay must know. */
export const stepMatters = (before: ViewState, step: ViewStep): boolean =>
  step.merges.length > 0 || step.batchOpen !== before.batchOpen;

/**
 * Rebuilds a view from its entry count and its recorded steps, without sizes or the compactor:
 * the view is a fold of the log. Steps apply after the entry that brought the count to theirs.
 */
export function replay(count: number, steps: ReadonlyArray<ViewStep>): ViewState {
  const byCount = new Map<number, Array<ViewStep>>();
  for (const step of steps) {
    const list = byCount.get(step.count) ?? [];
    list.push(step);
    byCount.set(step.count, list);
  }
  let state = EMPTY_VIEW;
  for (const step of byCount.get(0) ?? []) state = applyStep(state, step);
  while (state.count < count) {
    state = appendEntry(state);
    for (const step of byCount.get(state.count) ?? []) state = applyStep(state, step);
  }
  return state;
}

function applyStep(state: ViewState, step: ViewStep): ViewState {
  let next = state;
  for (const parent of step.merges) next = applyMerge(next, parent);
  return { ...next, batchOpen: step.batchOpen };
}

/** The pairs a batch could merge now but whose parent line is missing: the compactor's next work. */
export function missingParents(
  state: Pick<ViewState, "lines">,
  built: ViewSizes["built"],
): ReadonlyArray<ViewLine> {
  return siblingPairs(state.lines)
    .map((index) => parentOf(state.lines[index]!))
    .filter((parent) => !built(parent));
}
