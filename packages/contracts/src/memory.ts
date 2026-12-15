import * as Schema from "effect/Schema";

import { MessageId, ThreadId } from "./baseSchemas.ts";

/** `shared` reaches every project; any other value is a project's id. */
export const MemoryPinScope = Schema.String;
export type MemoryPinScope = typeof MemoryPinScope.Type;

export const MemoryPinState = Schema.Literals(["full", "title", "archived", "removed"]);
export type MemoryPinState = typeof MemoryPinState.Type;

export const MemoryPin = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  title: Schema.String,
  scope: MemoryPinScope,
  sourceSeq: Schema.NullOr(Schema.Number),
  createdAt: Schema.Number,
  lastUsedAt: Schema.Number,
  state: MemoryPinState,
});
export type MemoryPin = typeof MemoryPin.Type;

export const MemoryPinSuggestion = Schema.Struct({
  id: Schema.String,
  edit: Schema.Literals(["add", "replace", "remove"]),
  pinId: Schema.NullOr(Schema.String),
  text: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  scope: MemoryPinScope,
  sourceSeq: Schema.Number,
  at: Schema.Number,
});
export type MemoryPinSuggestion = typeof MemoryPinSuggestion.Type;

/** A likely secret found in an entry; the preview shows its start, never all of it. */
export const MemorySuspectedSecret = Schema.Struct({
  id: Schema.String,
  seq: Schema.Number,
  sessionId: Schema.String,
  label: Schema.String,
  preview: Schema.String,
});
export type MemorySuspectedSecret = typeof MemorySuspectedSecret.Type;

export const MemoryWorkerState = Schema.Literals([
  "working",
  "waiting",
  "limit",
  "stuck",
  "done",
  "stopped",
]);
export type MemoryWorkerState = typeof MemoryWorkerState.Type;

/** A worker of a project's main session (DESIGN 4.4), as its worker panel shows it. */
export const MemoryWorker = Schema.Struct({
  threadId: ThreadId,
  projectId: Schema.String,
  title: Schema.String,
  state: MemoryWorkerState,
  report: Schema.NullOr(Schema.String),
  limitResetAt: Schema.NullOr(Schema.String),
  questions: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      question: Schema.String,
      options: Schema.Array(Schema.String),
      recommended: Schema.NullOr(Schema.String),
      fallbackAt: Schema.NullOr(Schema.String),
    }),
  ),
});
export type MemoryWorker = typeof MemoryWorker.Type;

/** Where imports stand: what was imported, and the background work left (DESIGN 3.11). */
export const MemoryImportProgress = Schema.Struct({
  entries: Schema.Number,
  toSummarize: Schema.Number,
  toPlace: Schema.Number,
});
export type MemoryImportProgress = typeof MemoryImportProgress.Type;

export const MemorySnapshot = Schema.Struct({
  pins: Schema.Array(MemoryPin),
  suggestions: Schema.Array(MemoryPinSuggestion),
  secrets: Schema.Array(MemorySuspectedSecret),
  workers: Schema.Array(MemoryWorker),
  import: MemoryImportProgress,
});
export type MemorySnapshot = typeof MemorySnapshot.Type;

export const MemorySubscribeInput = Schema.Struct({});
export type MemorySubscribeInput = typeof MemorySubscribeInput.Type;

/** Pin changes and redactions are the user's alone (DESIGN 3.8, 3.9), so only frontends send these. */
export const MemoryActInput = Schema.Union([
  Schema.Struct({
    action: Schema.Literal("answer"),
    suggestionId: Schema.String,
    accept: Schema.Boolean,
    text: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
    scope: Schema.optional(MemoryPinScope),
  }),
  Schema.Struct({
    action: Schema.Literal("pin_message"),
    threadId: ThreadId,
    messageId: MessageId,
    scope: Schema.Literals(["shared", "project"]),
    text: Schema.optional(Schema.String),
    title: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    action: Schema.Literal("pin"),
    text: Schema.String,
    title: Schema.optional(Schema.String),
    scope: MemoryPinScope,
  }),
  Schema.Struct({ action: Schema.Literal("remove"), pinId: Schema.String }),
  Schema.Struct({ action: Schema.Literal("restore"), pinId: Schema.String }),
  Schema.Struct({ action: Schema.Literal("redact_secret"), secretId: Schema.String }),
  Schema.Struct({ action: Schema.Literal("keep_secret"), secretId: Schema.String }),
  Schema.Struct({
    action: Schema.Literal("redact_message"),
    threadId: ThreadId,
    messageId: MessageId,
  }),
  Schema.Struct({ action: Schema.Literal("redact_session"), threadId: ThreadId }),
  Schema.Struct({
    action: Schema.Literal("answer_worker"),
    questionId: Schema.String,
    text: Schema.String,
  }),
  Schema.Struct({ action: Schema.Literal("stop_worker"), threadId: ThreadId }),
]);
export type MemoryActInput = typeof MemoryActInput.Type;

export const MemoryImportFormat = Schema.Literals([
  "auto",
  "gabcode",
  "claude_code",
  "claude_export",
  "chatgpt_export",
  "gabmem",
]);
export type MemoryImportFormat = typeof MemoryImportFormat.Type;

export const MemoryImportPrepareInput = Schema.Struct({
  /** A file or folder on the server's machine. */
  path: Schema.String,
  format: MemoryImportFormat,
  /** The project conversations go to; gabmem chooses projects itself. */
  projectId: Schema.NullOr(Schema.String),
});
export type MemoryImportPrepareInput = typeof MemoryImportPrepareInput.Type;

export const MemoryImportSecret = Schema.Struct({
  item: Schema.Number,
  entry: Schema.Number,
  start: Schema.Number,
  end: Schema.Number,
  label: Schema.String,
  /** The text around it, the secret itself shown as `[secret]`. */
  context: Schema.String,
});
export type MemoryImportSecret = typeof MemoryImportSecret.Type;

/** What an import would add; nothing enters memory until it is committed. */
export const MemoryImportPreview = Schema.Struct({
  importId: Schema.String,
  conversations: Schema.Number,
  entries: Schema.Number,
  pins: Schema.Number,
  toPlace: Schema.Number,
  skipped: Schema.Number,
  secrets: Schema.Array(MemoryImportSecret),
});
export type MemoryImportPreview = typeof MemoryImportPreview.Type;

export const MemoryImportCommitInput = Schema.Struct({
  importId: Schema.String,
  /** Spans to mask before anything is logged; a missing span masks the whole entry. */
  redactions: Schema.Array(
    Schema.Struct({
      item: Schema.Number,
      entry: Schema.Number,
      span: Schema.optional(Schema.Tuple([Schema.Number, Schema.Number])),
    }),
  ),
});
export type MemoryImportCommitInput = typeof MemoryImportCommitInput.Type;

export class MemoryRequestError extends Schema.TaggedError<MemoryRequestError>()(
  "MemoryRequestError",
  { message: Schema.String },
) {}
