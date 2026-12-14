import { assert, describe, it } from "@effect/vitest";

import {
  EMPTY_VIEW,
  appendEntry,
  lineEnd,
  nextMerge,
  replay,
  sameLine,
  settle,
  stepMatters,
  viewSize,
  type ViewLine,
  type ViewSizes,
  type ViewState,
  type ViewStep,
} from "./View.ts";

// A small seeded generator: every history below is reproducible from its seed.
function random(seed: number) {
  let state = seed >>> 0 || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

const key = (line: ViewLine) => `${line.first}+${2 ** line.level}`;

interface History {
  readonly states: ReadonlyArray<ViewState>;
  readonly steps: ReadonlyArray<ViewStep>;
  readonly sizes: ViewSizes;
  /** Whether no built pair was left to merge right after each state was settled. */
  readonly stuck: ReadonlyArray<boolean>;
}

/**
 * Builds a timeline entry by entry. Line sizes are random up to `node`, and each missing parent is
 * written with probability `buildRate` after every entry, as a compactor that lags behind would.
 */
function generate(input: {
  readonly seed: number;
  readonly entries: number;
  readonly node: number;
  readonly high: number;
  readonly low: number;
  readonly buildRate: number;
}): History {
  const next = random(input.seed);
  const sizeOf = new Map<string, number>();
  const built = new Set<string>();
  const sizes: ViewSizes = {
    size: (line) => {
      const id = key(line);
      let size = sizeOf.get(id);
      if (size === undefined) {
        size = 1 + Math.floor(next() * input.node);
        sizeOf.set(id, size);
      }
      return size;
    },
    built: (line) => line.level === 0 || built.has(key(line)),
  };
  const budget = { high: input.high, low: input.low };
  let state = EMPTY_VIEW;
  const states: Array<ViewState> = [state];
  const steps: Array<ViewStep> = [];
  const stuck: Array<boolean> = [true];
  for (let entry = 0; entry < input.entries; entry += 1) {
    state = appendEntry(state);
    // The compactor may write any parent of two adjacent siblings; the view uses only what exists.
    for (let index = 0; index + 1 < state.lines.length; index += 1) {
      const left = state.lines[index]!;
      const right = state.lines[index + 1]!;
      if (left.level !== right.level || left.first % 2 ** (left.level + 1) !== 0) continue;
      if (next() < input.buildRate) built.add(key({ first: left.first, level: left.level + 1 }));
    }
    const before = state;
    const settled = settle(state, budget, sizes);
    state = settled.state;
    if (stepMatters(before, settled.step)) steps.push(settled.step);
    states.push(state);
    stuck.push(nextMerge(state, sizes.built) === undefined);
  }
  return { states, steps, sizes, stuck };
}

const CASES = Array.from({ length: 40 }, (_, index) => ({
  seed: 1 + index * 7919,
  entries: 200 + (index % 5) * 150,
  node: 64,
  high: 1_600,
  low: 800,
  buildRate: index % 4 === 0 ? 1 : 0.35 + (index % 3) * 0.2,
}));

const covered = (state: ViewState) => {
  let next = 0;
  for (const line of state.lines) {
    if (line.first !== next) return false;
    if (line.first % 2 ** line.level !== 0) return false;
    next = lineEnd(line);
  }
  return next === state.count;
};

describe("view laws", () => {
  it("covers every entry of its timeline exactly once, with aligned lines", () => {
    for (const input of CASES) {
      for (const state of generate(input).states)
        assert.isTrue(covered(state), `seed ${input.seed}`);
    }
  });

  it("never undoes a merge", () => {
    for (const input of CASES) {
      const { states } = generate(input);
      for (let index = 1; index < states.length; index += 1) {
        const after = states[index]!;
        for (const line of states[index - 1]!.lines) {
          const kept = after.lines.some(
            (candidate) =>
              candidate.level >= line.level &&
              candidate.first <= line.first &&
              lineEnd(candidate) >= lineEnd(line),
          );
          assert.isTrue(kept, `seed ${input.seed} lost ${key(line)}`);
        }
      }
    }
  });

  it("changes the view only at its end for an entry, and from the oldest merge on for a batch", () => {
    for (const input of CASES) {
      const { states } = generate(input);
      for (let index = 1; index < states.length; index += 1) {
        const before = states[index - 1]!;
        const after = states[index]!;
        const kept = after.lines.findIndex((line, at) => !sameLine(line, before.lines[at] ?? line));
        const prefix = kept < 0 ? Math.min(before.lines.length, after.lines.length) : kept;
        // Every line before the first change is untouched; the first changed line is a merge
        // result or the new entry's line.
        for (let at = 0; at < prefix; at += 1)
          assert.isTrue(sameLine(before.lines[at]!, after.lines[at]!));
        const changed = after.lines[prefix];
        if (changed !== undefined) {
          assert.isTrue(changed.level > 0 || changed.first === before.count, `seed ${input.seed}`);
        }
      }
    }
  });

  it("stays under the high budget between batches and ends each batch under the low one", () => {
    for (const input of CASES.filter((candidate) => candidate.buildRate === 1)) {
      const { states, sizes, stuck } = generate(input);
      for (let index = 1; index < states.length; index += 1) {
        const before = states[index - 1]!;
        const after = states[index]!;
        const size = viewSize(after.lines, sizes);
        if (!after.batchOpen) assert.isAtMost(size, input.high, `seed ${input.seed}`);
        if (before.batchOpen || size > input.high || after.lines.length <= before.lines.length) {
          // A batch ran at this entry: it either reached the low budget or ran out of pairs.
          if (after.batchOpen) {
            assert.isTrue(stuck[index], `seed ${input.seed}`);
          } else if (after.lines.length <= before.lines.length) {
            assert.isAtMost(size, input.low, `seed ${input.seed}`);
          }
        }
      }
    }
  });

  it("keeps line levels from rising from older to newer lines when every parent is built", () => {
    for (const input of CASES.filter((candidate) => candidate.buildRate === 1)) {
      for (const state of generate(input).states) {
        for (let index = 1; index < state.lines.length; index += 1) {
          assert.isAtLeast(
            state.lines[index - 1]!.level,
            state.lines[index]!.level,
            `seed ${input.seed} at ${state.count}`,
          );
        }
      }
    }
  });

  it("replays to the same view from its recorded steps alone", () => {
    for (const input of CASES) {
      const { states, steps } = generate(input);
      for (const state of [states[states.length - 1]!, states[Math.floor(states.length / 2)]!]) {
        const replayed = replay(
          state.count,
          steps.filter((step) => step.count <= state.count),
        );
        assert.deepStrictEqual(replayed, state, `seed ${input.seed} at ${state.count}`);
      }
    }
  });

  it("covers each entry with at most ceil(log2 N) + 1 distinct lines over its life", () => {
    for (const input of CASES) {
      const { states } = generate(input);
      const final = states[states.length - 1]!;
      const bound = Math.ceil(Math.log2(final.count)) + 1;
      const linesPerEntry = Array.from({ length: final.count }, () => new Set<string>());
      for (const state of states) {
        for (const line of state.lines) {
          for (let entry = line.first; entry < lineEnd(line); entry += 1) {
            linesPerEntry[entry]!.add(key(line));
          }
        }
      }
      for (const lines of linesPerEntry) assert.isAtMost(lines.size, bound, `seed ${input.seed}`);
    }
  });
});
