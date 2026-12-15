/**
 * Import converters (DESIGN 3.11): each source becomes import items. Reasoning is dropped;
 * everything else keeps its original time. These functions read text only; Sources.ts finds and
 * reads the files.
 */
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

export type ImportKind = "user" | "talk" | "tool" | "echo" | "note";

export interface ImportEntry {
  readonly kind: ImportKind;
  readonly text: string;
  /** The original time, in milliseconds since 1970 (UTC); 0 when the source had none. */
  readonly time: number;
}

/** One line of the GabCode import format: a converter for any other source only writes this. */
export interface ImportConversation {
  /** Where it came from, such as `claude-code:<session id>`. */
  readonly source: string;
  readonly title?: string | undefined;
  readonly entries: ReadonlyArray<ImportEntry>;
}

export type ProjectRef =
  | { readonly kind: "id"; readonly projectId: string }
  /** Created when no project has the name. */
  | { readonly kind: "name"; readonly name: string };

/** One piece of an import; its hash makes running an import twice add nothing the second time. */
export type ImportItem =
  | {
      readonly type: "conversation";
      readonly hash: string;
      readonly source: string;
      readonly project: ProjectRef;
      readonly entries: ReadonlyArray<ImportEntry>;
    }
  /** A memory that already was a pin; shared when `project` is null. */
  | {
      readonly type: "pin";
      readonly hash: string;
      readonly title: string;
      readonly text: string;
      readonly project: ProjectRef | null;
    }
  /**
   * A memory of no project, which a model places. A machine's memory goes to the machine's
   * project, and the model only says whether every agent there needs it as a shared pin.
   */
  | {
      readonly type: "unplaced";
      readonly hash: string;
      readonly source: string;
      readonly note: ImportEntry;
      readonly machine: string | null;
    };

export const IMPORT_FORMATS = [
  "auto",
  "gabcode",
  "claude_code",
  "claude_export",
  "chatgpt_export",
  "gabmem",
] as const;
export type ImportFormat = (typeof IMPORT_FORMATS)[number];

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

/** A JSON text as a value, or undefined when it is not JSON. */
export function parseJson(text: string): unknown {
  return Option.getOrUndefined(decodeJson(text));
}

const field = (value: unknown, key: string): unknown =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const list = (value: unknown): ReadonlyArray<unknown> => (Array.isArray(value) ? value : []);

/** A time as an ISO string or seconds since 1970, in milliseconds. */
function timeOf(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, value * 1000);
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : Math.max(0, ms);
}

function entry(kind: ImportKind, text: string, time: number): ReadonlyArray<ImportEntry> {
  const trimmed = text.trim();
  return trimmed === "" ? [] : [{ kind, text: trimmed, time }];
}

/** A tool call as one entry's text. */
function toolText(name: string, input: unknown): string {
  return input === undefined || input === null ? name : `${name} ${JSON.stringify(input)}`;
}

/** The text of a content value: a string, or text blocks. */
function contentText(value: unknown): string {
  if (typeof value === "string") return value;
  return list(value)
    .map((block) => str(field(block, "text")) ?? str(block))
    .filter((text): text is string => text !== undefined)
    .join("\n");
}

/** The GabCode format: JSON Lines, one conversation per line. */
export function gabcodeLines(text: string): ReadonlyArray<ImportConversation> {
  const out: Array<ImportConversation> = [];
  for (const [index, line] of text.split("\n").entries()) {
    if (line.trim() === "") continue;
    const value = parseJson(line);
    const source = str(field(value, "source"));
    if (source === undefined) throw new Error(`line ${index + 1} is not an import conversation`);
    out.push({
      source,
      title: str(field(value, "title")),
      entries: list(field(value, "entries")).flatMap((raw) => {
        const kind = str(field(raw, "kind"));
        const time = field(raw, "time");
        if (
          kind === undefined ||
          !["user", "talk", "tool", "echo", "note"].includes(kind) ||
          typeof time !== "number"
        )
          return [];
        return entry(kind as ImportKind, str(field(raw, "text")) ?? "", Math.max(0, time));
      }),
    });
  }
  return out;
}

/** One Claude Code transcript, without its subagents' side conversations, meta lines and reasoning. */
export function claudeCodeTranscript(text: string, fileStem: string): ImportConversation {
  let session: string | undefined;
  const entries: Array<ImportEntry> = [];
  for (const line of text.split("\n")) {
    const value = parseJson(line);
    if (value === undefined) continue;
    const role = str(field(value, "type"));
    if (
      (role !== "user" && role !== "assistant") ||
      field(value, "isSidechain") === true ||
      field(value, "isMeta") === true
    )
      continue;
    session ??= str(field(value, "sessionId"));
    const time = timeOf(field(value, "timestamp"));
    if (time === undefined) continue;
    const content = field(field(value, "message"), "content");
    if (typeof content === "string") {
      entries.push(...entry(role === "user" ? "user" : "talk", content, time));
      continue;
    }
    for (const block of list(content)) {
      const type = str(field(block, "type"));
      if (role === "user" && type === "text")
        entries.push(...entry("user", contentText(field(block, "text")), time));
      else if (role === "user" && type === "tool_result")
        entries.push(...entry("echo", contentText(field(block, "content")), time));
      else if (role === "assistant" && type === "text")
        entries.push(...entry("talk", contentText(field(block, "text")), time));
      else if (role === "assistant" && type === "tool_use")
        entries.push(
          ...entry(
            "tool",
            toolText(str(field(block, "name")) ?? "tool", field(block, "input")),
            time,
          ),
        );
    }
  }
  return { source: `claude-code:${session ?? fileStem}`, entries };
}

/** A Claude data export's conversations.json. */
export function claudeExport(text: string): ReadonlyArray<ImportConversation> {
  return list(parseJson(text)).map((conversation) => {
    const entries: Array<ImportEntry> = [];
    for (const message of list(field(conversation, "chat_messages"))) {
      const time = timeOf(field(message, "created_at")) ?? 0;
      const human = field(message, "sender") === "human";
      const blocks = list(field(message, "content"));
      if (blocks.length === 0) {
        entries.push(...entry(human ? "user" : "talk", contentText(field(message, "text")), time));
        continue;
      }
      for (const block of blocks) {
        const type = str(field(block, "type"));
        if (type === "text")
          entries.push(...entry(human ? "user" : "talk", contentText(field(block, "text")), time));
        else if (type === "tool_use")
          entries.push(
            ...entry(
              "tool",
              toolText(str(field(block, "name")) ?? "tool", field(block, "input")),
              time,
            ),
          );
        else if (type === "tool_result")
          entries.push(...entry("echo", contentText(field(block, "content")), time));
      }
    }
    return {
      source: `claude:${str(field(conversation, "uuid")) ?? ""}`,
      title: str(field(conversation, "name")),
      entries,
    };
  });
}

/**
 * A ChatGPT data export's conversations.json: each conversation is the branch that ends at its
 * current message, followed back to the start.
 */
export function chatgptExport(text: string): ReadonlyArray<ImportConversation> {
  return list(parseJson(text)).map((conversation) => {
    const mapping = field(conversation, "mapping");
    const chain: Array<unknown> = [];
    let node = str(field(conversation, "current_node"));
    while (node !== undefined && chain.length <= 100_000) {
      const current = field(mapping, node);
      if (current === undefined || current === null) break;
      chain.push(current);
      node = str(field(current, "parent"));
    }
    chain.reverse();
    const start = timeOf(field(conversation, "create_time")) ?? 0;
    const entries: Array<ImportEntry> = [];
    for (const current of chain) {
      const message = field(current, "message");
      if (message === undefined || message === null) continue;
      const time = timeOf(field(message, "create_time")) ?? start;
      const content = field(message, "content");
      const parts = field(content, "parts");
      const body = Array.isArray(parts)
        ? parts.filter((part): part is string => typeof part === "string").join("\n")
        : (str(field(content, "text")) ?? "");
      const contentType = str(field(content, "content_type")) ?? "";
      if (contentType === "thoughts" || contentType === "reasoning_recap") continue;
      const role = str(field(field(message, "author"), "role"));
      const kind: ImportKind | undefined =
        role === "user"
          ? "user"
          : role === "assistant"
            ? contentType === "code"
              ? "tool"
              : "talk"
            : role === "tool"
              ? "echo"
              : undefined;
      if (kind !== undefined) entries.push(...entry(kind, body, time));
    }
    return {
      source: `chatgpt:${str(field(conversation, "conversation_id")) ?? str(field(conversation, "id")) ?? ""}`,
      title: str(field(conversation, "title")),
      entries,
    };
  });
}

/** One gabmem memory: its front matter's fields and its text. */
export interface GabmemMemory {
  readonly id: string;
  readonly time: number;
  readonly scope: string;
  readonly pinned: boolean;
  readonly machine: string;
  readonly text: string;
}

/** A gabmem memory file (front matter, then the memory's Markdown). */
export function gabmemMemory(raw: string): GabmemMemory | undefined {
  if (!raw.startsWith("---\n")) return undefined;
  const end = raw.indexOf("\n---\n", 4);
  if (end < 0) return undefined;
  const front = raw.slice(4, end);
  const fieldOf = (name: string) =>
    front
      .split("\n")
      .find((line) => line.startsWith(`${name}:`))
      ?.slice(name.length + 1)
      .trim() ?? "";
  // gabmem writes `2026-11-28 12:00:00.001000+00:00`; Date.parse needs the T.
  const recorded = Date.parse(fieldOf("recorded_at").replace(" ", "T"));
  const observed = Date.parse(`${fieldOf("observed_at")}T00:00:00Z`);
  return {
    id: fieldOf("id"),
    time: Number.isNaN(recorded) ? (Number.isNaN(observed) ? 0 : observed) : recorded,
    scope: fieldOf("scope"),
    pinned: fieldOf("pinned") === "true",
    machine: fieldOf("machine_label"),
    text: raw.slice(end + 5).trim(),
  };
}

/** A memory's title: its first line, without Markdown heading marks. */
export function memoryTitle(text: string): string {
  const first = text
    .split("\n")
    .map((line) => line.trim().replace(/^#+/u, "").trim())
    .find((line) => line !== "");
  return [...(first ?? "memory")].slice(0, 120).join("");
}

/**
 * gabmem's memories (DESIGN 3.11, "From gabmem"): pinned memories become pins, shared for the
 * general scope; project memories become notes in the project of that name; the rest wait for a
 * model to place them. `hash` gives each memory's content hash.
 */
export function gabmemItems(
  memories: ReadonlyArray<GabmemMemory>,
  hash: (memory: GabmemMemory) => string,
): ReadonlyArray<ImportItem> {
  return [...memories]
    .filter((memory) => memory.text !== "")
    .sort((a, b) => a.time - b.time)
    .map((memory): ImportItem => {
      const source = `gabmem:${memory.id}`;
      const machine =
        memory.scope === "machine" || memory.scope.startsWith("machine:")
          ? memory.scope.slice("machine:".length) || memory.machine
          : null;
      const project: ProjectRef | null = memory.scope.startsWith("project:")
        ? { kind: "name", name: memory.scope.slice("project:".length) }
        : null;
      const note: ImportEntry = { kind: "note", text: memory.text, time: memory.time };
      if (memory.pinned)
        return {
          type: "pin",
          hash: hash(memory),
          title: memoryTitle(memory.text),
          text: memory.text,
          project: project ?? (machine === null ? null : { kind: "name", name: machine }),
        };
      if (project !== null)
        return { type: "conversation", hash: hash(memory), source, project, entries: [note] };
      return { type: "unplaced", hash: hash(memory), source, note, machine };
    });
}

/** The texts of an item, numbered as the preview numbers them. */
export function itemTexts(item: ImportItem): ReadonlyArray<string> {
  switch (item.type) {
    case "conversation":
      return item.entries.map((entry) => entry.text);
    case "pin":
      return [item.text];
    case "unplaced":
      return [item.note.text];
  }
}

/** The item with its texts replaced, in the order itemTexts gives them. */
export function withTexts(item: ImportItem, texts: ReadonlyArray<string>): ImportItem {
  switch (item.type) {
    case "conversation":
      return {
        ...item,
        entries: item.entries.map((entry, index) => ({ ...entry, text: texts[index]! })),
      };
    case "pin":
      return { ...item, text: texts[0]!, title: memoryTitle(texts[0]!) };
    case "unplaced":
      return { ...item, note: { ...item.note, text: texts[0]! } };
  }
}
