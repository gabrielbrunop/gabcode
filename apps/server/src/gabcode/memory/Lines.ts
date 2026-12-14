import { childrenOf, lineEnd, lineSpan, type ViewLine } from "./View.ts";

// Lines of the tree as the model sees them (DESIGN 3.3). Views fold over timeline positions; nodes
// are named by entries, so a line shared by two timelines is one node.

/** Target size of one summary line, in bytes (NODE). */
export const NODE = 512;

// 64 entries of the shortest kind tag and a separator already pass NODE.
const MAX_JOINED_LEVEL = 5;

export const NOT_SUMMARIZED = "(not summarized yet: zoom it)";

export interface LineEntry {
  readonly seq: number;
  readonly kind: string;
  readonly text: string;
}

export const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");

/** One entry as one line: its kind tag and its text with line breaks shown, not taken. */
export const flatEntryText = (entry: Pick<LineEntry, "kind" | "text">): string =>
  `${entry.kind}: ${entry.text.replace(/\s*\n\s*/gu, " ⏎ ").trim()}`;

/** Whether an entry is its own line, word for word, with no model call. */
export const fitsOneLine = (entry: Pick<LineEntry, "kind" | "text">): boolean =>
  byteLength(flatEntryText(entry)) <= NODE;

/**
 * A node's key. A level-0 node belongs to its entry. A merge also names its last entry: two
 * timelines that share a prefix share the merges inside it, and differ in any merge past it.
 */
export function nodeKey(entries: ReadonlyArray<Pick<LineEntry, "seq">>, line: ViewLine): string {
  const first = entries[line.first]!.seq;
  if (line.level === 0) return `e${first}`;
  return `${first}+${lineSpan(line)}~${entries[lineEnd(line) - 1]!.seq}`;
}

/** The id the model uses for a line: `#12` for an entry, `#12+8` for the 8 entries from #12. */
export function lineId(entries: ReadonlyArray<Pick<LineEntry, "seq">>, line: ViewLine): string {
  const first = entries[line.first]!.seq;
  return line.level === 0 ? `#${first}` : `#${first}+${lineSpan(line)}`;
}

/** Joins two short child lines into their parent with no model call, when the result fits. */
export function joinedLine(left: string, right: string): string | undefined {
  const joined = `${left} | ${right}`;
  return byteLength(joined) <= NODE ? joined : undefined;
}

export interface LineTexts {
  /** The text of a line, if it has been written. */
  readonly text: (line: ViewLine) => string | undefined;
}

/** A line as rendered in a view: its id and its text, or the placeholder when not written yet. */
export function renderLine(
  entries: ReadonlyArray<LineEntry>,
  texts: LineTexts,
  line: ViewLine,
): string {
  return `${lineId(entries, line)} ${texts.text(line) ?? NOT_SUMMARIZED}`;
}

/** The texts of a timeline's lines from its entries and the node records written for it. */
export function lineTexts(
  entries: ReadonlyArray<LineEntry>,
  nodes: ReadonlyMap<string, { readonly text: string }>,
): LineTexts {
  const memo = new Map<string, string | undefined>();
  const text = (line: ViewLine): string | undefined => {
    const id = `${line.first}/${line.level}`;
    if (memo.has(id)) return memo.get(id);
    const result = compute(line);
    memo.set(id, result);
    return result;
  };
  const compute = (line: ViewLine): string | undefined => {
    if (line.level === 0) {
      const entry = entries[line.first]!;
      // A written line wins: an attachment's mechanical line replaces its short descriptor.
      const written = nodes.get(nodeKey(entries, line))?.text;
      if (written !== undefined) return written;
      return fitsOneLine(entry) ? flatEntryText(entry) : undefined;
    }
    const written = nodes.get(nodeKey(entries, line))?.text;
    if (written !== undefined) return written;
    // Past this level the children cannot fit one line together, however short each entry is.
    if (line.level > MAX_JOINED_LEVEL) return undefined;
    // Short children merge by joining them; nothing is recorded for it, since it is a function
    // of the children.
    const [left, right] = childrenOf(line);
    const leftText = text(left);
    const rightText = text(right);
    return leftText === undefined || rightText === undefined
      ? undefined
      : joinedLine(leftText, rightText);
  };
  return { text };
}
