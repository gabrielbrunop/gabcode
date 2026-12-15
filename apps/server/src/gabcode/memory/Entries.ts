import type { OrchestrationV2TurnItem } from "@t3tools/contracts";

// The memory log's entries (DESIGN 3.1), read from a session's settled turn items. Reasoning is
// never logged, and neither is anything the app shows about the run itself (notices, checkpoints,
// approvals): those are records of the app, not the conversation.

export type EntryKind = "user" | "talk" | "tool" | "echo" | "note" | "file";

/** An attachment as memory keeps it: its copy in the store, by content (DESIGN 3.12). */
export interface StoredAttachmentInfo {
  readonly hash: string;
  readonly path: string;
  readonly sizeBytes: number;
}

export interface EntryDraft {
  /** What the entry was read from; one turn item gives a tool entry and its echo. */
  readonly sourceId: string;
  readonly kind: EntryKind;
  readonly text: string;
  /** When an imported entry was first written elsewhere (DESIGN 3.11). */
  readonly originalAt?: string | undefined;
}

/** The longest tool result kept, in characters (CAP). */
export const CAP = 30_000;

const CUT_MARK = (dropped: number) => `\n[… ${dropped} characters cut …]\n`;

/** Keeps the head and tail of a long tool result, where commands print what matters. */
export function capEcho(text: string, cap = CAP): string {
  if (text.length <= cap) return text;
  const mark = CUT_MARK(text.length - cap);
  const keep = cap - mark.length;
  const head = Math.ceil(keep / 2);
  return `${text.slice(0, head)}${mark}${text.slice(text.length - (keep - head))}`;
}

const json = (value: unknown): string => {
  if (value === undefined) return "";
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
};

const tool = (item: OrchestrationV2TurnItem, name: string, input: string): EntryDraft => ({
  sourceId: item.id,
  kind: "tool",
  text: input === "" ? name : `${name} ${input}`,
});

const echo = (item: OrchestrationV2TurnItem, output: string): EntryDraft => ({
  sourceId: `${item.id}:result`,
  kind: "echo",
  text: capEcho(output),
});

/** Who a user-role message came from, when it was not typed by the user. */
function userSender(item: Extract<OrchestrationV2TurnItem, { type: "user_message" }>): string {
  if (item.scheduledTaskId !== undefined) return "schedule";
  if (item.senderThreadId !== undefined) return `session ${item.senderThreadId}`;
  // Restarts, answers by fallback and other notes the engine itself sends.
  if (item.createdBy !== "user") return "engine";
  return "";
}

/**
 * The entries a settled turn item adds to the log, in order. A tool call and its result are two
 * entries so that the result can be capped and summarized apart from the call.
 */
export function entriesOfTurnItem(
  item: OrchestrationV2TurnItem,
  stored: ReadonlyMap<string, StoredAttachmentInfo> = new Map(),
): ReadonlyArray<EntryDraft> {
  switch (item.type) {
    case "user_message": {
      const sender = userSender(item);
      const describe = (attachment: (typeof item.attachments)[number]) => {
        const copy = stored.get(attachment.id);
        const mimeType = (attachment as { mimeType?: string }).mimeType ?? attachment.type;
        const size = copy?.sizeBytes ?? (attachment as { sizeBytes?: number }).sizeBytes;
        return `${attachment.name} (${mimeType}${size === undefined ? "" : `, ${size} bytes`}${copy === undefined ? "" : `, sha256 ${copy.hash.slice(0, 16)}`})`;
      };
      const attachments = item.attachments.map(
        (attachment) => `[attachment: ${describe(attachment)}]`,
      );
      const text = [item.text, ...attachments].filter((part) => part !== "").join("\n");
      // Each attachment follows its message as an entry of its own, with a mechanical line.
      const files = item.attachments.map((attachment): EntryDraft => {
        const copy = stored.get(attachment.id);
        return {
          sourceId: `${item.id}:file:${attachment.id}`,
          kind: "file",
          text: `${attachment.type === "image" ? "image" : "file"}: ${describe(attachment)}${copy === undefined ? "" : `\npath: ${copy.path}`}`,
        };
      });
      return [
        { sourceId: item.id, kind: "user", text: sender === "" ? text : `[${sender}] ${text}` },
        ...files,
      ];
    }
    case "assistant_message":
      return item.text.trim() === "" ? [] : [{ sourceId: item.id, kind: "talk", text: item.text }];
    case "proposed_plan":
      return [{ sourceId: item.id, kind: "talk", text: item.markdown }];
    case "command_execution": {
      const status =
        item.exitCode === undefined ? "" : `[exit ${item.exitCode}]${item.output ? "\n" : ""}`;
      return [tool(item, "shell", item.input), echo(item, `${status}${item.output ?? ""}`)];
    }
    case "file_change": {
      const counts =
        item.additions === undefined && item.deletions === undefined
          ? ""
          : ` (+${item.additions ?? 0} -${item.deletions ?? 0})`;
      const diff = item.diffStr ?? (item.newStr === undefined ? "" : item.newStr);
      return [
        tool(item, "edit", `${item.fileName}${counts}`),
        ...(diff === "" ? [] : [echo(item, diff)]),
      ];
    }
    case "file_search":
      return [
        tool(item, "file_search", item.pattern ?? ""),
        echo(
          item,
          (item.results ?? [])
            .map((result) =>
              [result.fileName, result.line, result.preview]
                .filter((part) => part !== undefined)
                .join(":"),
            )
            .join("\n"),
        ),
      ];
    case "web_search":
      return [
        tool(item, "web_search", (item.patterns ?? []).join(" | ")),
        echo(
          item,
          (item.results ?? [])
            .map((result) => [result.title, result.url, result.snippet].filter(Boolean).join(": "))
            .join("\n"),
        ),
      ];
    case "dynamic_tool":
      return [
        tool(item, item.toolName ?? "tool", json(item.input)),
        ...(item.output === undefined ? [] : [echo(item, json(item.output))]),
      ];
    case "subagent":
      return [
        tool(item, "subagent", item.prompt),
        ...(item.result === null ? [] : [echo(item, item.result)]),
      ];
    case "user_input_request":
      return [
        tool(item, "ask_user", json(item.questions.map((question) => question.question))),
        ...(item.questionAnswer === undefined ? [] : [echo(item, json(item.questionAnswer))]),
      ];
    case "error":
      return [{ sourceId: item.id, kind: "echo", text: `error: ${item.failure.message}` }];
    case "run_interrupt_result":
      return [{ sourceId: item.id, kind: "echo", text: `stopped: ${item.message}` }];
    default:
      return [];
  }
}

/** Whether a turn item can still change: its entries are logged only once it cannot. */
export function isSettledTurnItem(item: OrchestrationV2TurnItem): boolean {
  if ("streaming" in item && item.streaming) return false;
  return item.status !== "pending" && item.status !== "running" && item.status !== "waiting";
}
