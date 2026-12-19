// A project keeps one memory, on the machine of its project chat (its home). A worker that the
// project chat delegates to a linked machine runs there but reads and writes the memory at home,
// through this one tool, which home offers only to linked machines. The calling worker is the
// link's sender thread, so a machine reaches only memory of the workers it runs.
import * as Schema from "effect/Schema";

export const HOME_TOOL = "gabcode_memory_home";

export const HomeEntry = Schema.Struct({
  sourceId: Schema.String,
  kind: Schema.Literals(["user", "talk", "tool", "echo", "note", "file"]),
  text: Schema.String,
  loggedAt: Schema.String,
});
export type HomeEntry = typeof HomeEntry.Type;

export const HomeOp = Schema.Union([
  /** Entries logged there that the next turn would not carry, such as the last turn's. */
  Schema.Struct({ type: Schema.Literal("log"), entries: Schema.Array(HomeEntry) }),
  /** Entries logged there since the last turn; returns the context for the worker's next turn. */
  Schema.Struct({
    type: Schema.Literal("turn"),
    entries: Schema.Array(HomeEntry),
    /** The entry of the message the turn answers, which the recent window stops before. */
    newSourceId: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("zoom"),
    id: Schema.String,
    page: Schema.optional(Schema.Number),
    project: Schema.optional(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("search"),
    query: Schema.String,
    project: Schema.optional(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("rebuild"), id: Schema.String, reason: Schema.String }),
  Schema.Struct({ type: Schema.Literal("date"), seq: Schema.Number }),
  /** A report or question for the project chat. */
  Schema.Struct({ type: Schema.Literal("note"), sourceId: Schema.String, text: Schema.String }),
  Schema.Struct({ type: Schema.Literal("pins_used"), ids: Schema.Array(Schema.String) }),
]);
export type HomeOp = typeof HomeOp.Type;

export const HomeInput = Schema.Struct({
  /** The thread at home that delegated the worker: the project chat. */
  parentThreadId: Schema.String,
  op: HomeOp,
});
export type HomeInput = typeof HomeInput.Type;

export const HomeResult = Schema.Struct({
  text: Schema.String,
  viewBytes: Schema.optional(Schema.Number),
  recentBytes: Schema.optional(Schema.Number),
});
export type HomeResult = typeof HomeResult.Type;
