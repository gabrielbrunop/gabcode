import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import {
  OrchestrationV2TurnItemJson,
  type OrchestrationV2TurnItem,
  type ThreadId,
} from "@t3tools/contracts";

import { PersistenceDecodeError, PersistenceSqlError } from "../../persistence/Errors.ts";
import type { EntryDraft, EntryKind } from "./Entries.ts";
import type { PinEvent } from "./Pins.ts";
import { mask, maskJsonText } from "./Redaction.ts";
import type { ViewStep } from "./View.ts";

export type MemoryStoreError = PersistenceSqlError | PersistenceDecodeError;

export interface MemoryEntry {
  /** The entry's global id, shown to the model as `#seq`. */
  readonly seq: number;
  readonly sessionId: string;
  readonly kind: EntryKind;
  readonly text: string;
  readonly loggedAt: string;
  /** The date an imported entry was first written elsewhere. */
  readonly originalAt: string | null;
}

export const NodeRecord = Schema.Struct({
  key: Schema.String,
  first: Schema.Int,
  n: Schema.Int,
  last: Schema.Int,
  text: Schema.String,
  /** The model that wrote the line; null for an entry short enough to be its own line. */
  model: Schema.NullOr(Schema.String),
  /** Why a rebuild replaced an earlier line for the same node. */
  reason: Schema.optional(Schema.String),
  /** Overwritten by a redaction: the node counts as unwritten until a new record replaces it. */
  redacted: Schema.optional(Schema.Boolean),
});
export type NodeRecord = typeof NodeRecord.Type;

/** Which of a timeline's folded views a batch belongs to. */
export type ViewKind = "view" | "cview";

const BatchRecord = Schema.Struct({
  count: Schema.Int,
  merges: Schema.Array(Schema.Struct({ first: Schema.Int, level: Schema.Int })),
  batchOpen: Schema.Boolean,
});

const MEMORY_TURN_ITEM_TYPES = [
  "user_message",
  "assistant_message",
  "proposed_plan",
  "command_execution",
  "file_change",
  "file_search",
  "web_search",
  "dynamic_tool",
  "subagent",
  "user_input_request",
  "error",
  "run_interrupt_result",
] as const satisfies ReadonlyArray<OrchestrationV2TurnItem["type"]>;
const MEMORY_TURN_ITEM_TYPES_LIST = `(${MEMORY_TURN_ITEM_TYPES.map((type) => `'${type}'`).join(",")})`;

// A run's own steps join the log when it ends; the user's messages join at once (DESIGN 3.1).
const ACTIVE_RUN_STATUSES_LIST = "('preparing','queued','starting','running','waiting')";

const decodeTurnItem = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2TurnItemJson),
);
const decodeNode = Schema.decodeUnknownEffect(Schema.fromJsonString(NodeRecord));
const decodeBatch = Schema.decodeUnknownEffect(Schema.fromJsonString(BatchRecord));
const encodeJson = (value: unknown) => JSON.stringify(value);

export class MemoryStore extends Context.Service<
  MemoryStore,
  {
    /** Turn items of a session that can join the log and have not yet. */
    readonly pendingTurnItems: (
      threadId: ThreadId,
    ) => Effect.Effect<ReadonlyArray<OrchestrationV2TurnItem>, MemoryStoreError>;
    /** Logs new entries and appends them to a timeline; entries already logged are skipped. */
    readonly appendEntries: (input: {
      readonly sessionId: string;
      readonly timelineId: string;
      readonly loggedAt: string;
      readonly drafts: ReadonlyArray<EntryDraft>;
    }) => Effect.Effect<void, MemoryStoreError>;
    /** A timeline's entries in order, from `from` on. */
    readonly timelineEntries: (
      timelineId: string,
      from?: number,
    ) => Effect.Effect<ReadonlyArray<MemoryEntry>, MemoryStoreError>;
    readonly timelineCount: (timelineId: string) => Effect.Effect<number, MemoryStoreError>;
    readonly entry: (seq: number) => Effect.Effect<MemoryEntry | undefined, MemoryStoreError>;
    readonly appendNode: (
      node: NodeRecord,
      recordedAt: string,
    ) => Effect.Effect<void, MemoryStoreError>;
    /** The latest line written for each key that has one. */
    readonly nodes: (
      keys: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyMap<string, NodeRecord>, MemoryStoreError>;
    readonly appendBatch: (input: {
      readonly timelineId: string;
      readonly view: ViewKind;
      readonly step: ViewStep;
      readonly recordedAt: string;
    }) => Effect.Effect<void, MemoryStoreError>;
    readonly batches: (
      timelineId: string,
      view: ViewKind,
    ) => Effect.Effect<ReadonlyArray<ViewStep>, MemoryStoreError>;
    readonly appendPinEvent: (event: PinEvent) => Effect.Effect<void, MemoryStoreError>;
    /** A record of no timeline, such as a redaction or a suspected secret. */
    readonly appendRecord: (
      kind: string,
      payload: unknown,
      recordedAt: string,
    ) => Effect.Effect<void, MemoryStoreError>;
    readonly records: (
      kinds: ReadonlyArray<string>,
    ) => Effect.Effect<
      ReadonlyArray<{ readonly kind: string; readonly payload: unknown }>,
      MemoryStoreError
    >;
    readonly overwriteEntryText: (
      seq: number,
      text: string,
    ) => Effect.Effect<void, MemoryStoreError>;
    /** Entries logged after `seq`, in log order. */
    readonly entriesAfter: (
      seq: number,
    ) => Effect.Effect<ReadonlyArray<MemoryEntry>, MemoryStoreError>;
    /** Every entry read from a turn item: the item itself, its result and its attachments. */
    readonly entriesOfItem: (
      itemId: string,
    ) => Effect.Effect<ReadonlyArray<MemoryEntry>, MemoryStoreError>;
    readonly sourceIdOf: (seq: number) => Effect.Effect<string | undefined, MemoryStoreError>;
    /** Entries read from these sources (a turn item, or its `:result`). */
    readonly entriesFromSources: (
      sourceIds: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<MemoryEntry>, MemoryStoreError>;
    readonly sessionEntrySeqs: (
      sessionId: string,
    ) => Effect.Effect<ReadonlyArray<number>, MemoryStoreError>;
    /** Every timeline that holds an entry. */
    readonly timelinesHolding: (
      seq: number,
    ) => Effect.Effect<ReadonlyArray<string>, MemoryStoreError>;
    /**
     * Overwrites, in place, the text of every node record whose entries may include one of
     * `seqs`, and marks them redacted so the compactor writes them again.
     */
    readonly redactNodes: (seqs: ReadonlyArray<number>) => Effect.Effect<void, MemoryStoreError>;
    /** Masks secrets inside every global record, such as pins and suspected secrets. */
    readonly maskRecords: (secrets: ReadonlyArray<string>) => Effect.Effect<void, MemoryStoreError>;
    /** Masks secrets in a session's turn items, messages and events, where T3 keeps its copy. */
    readonly maskSessionStores: (
      threadId: string,
      secrets: ReadonlyArray<string>,
    ) => Effect.Effect<void, MemoryStoreError>;
    readonly pinEvents: Effect.Effect<ReadonlyArray<PinEvent>, MemoryStoreError>;
    /** Where the recent window starts, as a timeline position; 0 until it first moves. */
    readonly recentStart: (timelineId: string) => Effect.Effect<number, MemoryStoreError>;
    readonly moveRecentStart: (input: {
      readonly timelineId: string;
      readonly start: number;
      readonly recordedAt: string;
    }) => Effect.Effect<void, MemoryStoreError>;
    /** The user message turn items of a session that carry an attachment. */
    readonly turnItemIdForAttachment: (
      threadId: ThreadId,
      attachmentId: string,
    ) => Effect.Effect<ReadonlyArray<string>, MemoryStoreError>;
    /** The turn item a user message was logged from. */
    readonly turnItemIdForMessage: (
      threadId: ThreadId,
      messageId: string,
    ) => Effect.Effect<string | undefined, MemoryStoreError>;
    /** A timeline's position of an entry, if the timeline holds it. */
    readonly positionOf: (
      timelineId: string,
      sourceIdOrSeq: string | number,
    ) => Effect.Effect<number | undefined, MemoryStoreError>;
    /** The thread whose turns write a project's timeline, once one is chosen. */
    readonly mainThread: (
      projectTimelineId: string,
    ) => Effect.Effect<string | undefined, MemoryStoreError>;
    readonly setMainThread: (input: {
      readonly projectTimelineId: string;
      readonly threadId: string;
      readonly recordedAt: string;
    }) => Effect.Effect<void, MemoryStoreError>;
    /**
     * Starts `target` as a copy of `source` as it is now: its entries, its views as they stood at
     * that length, and a recent window that begins after them. Does nothing once `target` has
     * started; returns where it branched off.
     */
    readonly forkTimeline: (input: {
      readonly source: string;
      readonly target: string;
      readonly recordedAt: string;
    }) => Effect.Effect<number, MemoryStoreError>;
    /** Projects whose timelines hold imported entries. */
    readonly importedProjects: Effect.Effect<ReadonlyArray<string>, MemoryStoreError>;
    /** Every timeline a project has had: its base, then each branch a rewind made, oldest first. */
    readonly projectBranches: (
      projectTimelineId: string,
    ) => Effect.Effect<ReadonlyArray<string>, MemoryStoreError>;
    /** The timeline a project's main session writes to now: its latest branch, or its base. */
    readonly currentBranch: (projectTimelineId: string) => Effect.Effect<string, MemoryStoreError>;
    /**
     * Gives a project a new branch after its main thread was rewound (DESIGN 4.8): the current
     * branch up to the first entry of a rolled-back run of `threadId`. The old branch stays as it
     * is. Returns the new branch, or undefined when nothing of the current branch was rolled back.
     */
    readonly rewindTimeline: (input: {
      readonly projectTimelineId: string;
      readonly threadId: string;
      readonly recordedAt: string;
    }) => Effect.Effect<string | undefined, MemoryStoreError>;
    /** Positions of a timeline's entries whose text holds every word, newest first. */
    readonly searchTimeline: (input: {
      readonly timelineId: string;
      readonly words: ReadonlyArray<string>;
      readonly limit: number;
    }) => Effect.Effect<ReadonlyArray<number>, MemoryStoreError>;
  }
>()("t3/gabcode/memory/Store/MemoryStore") {}

const sqlError = (operation: string) => (cause: unknown) =>
  Schema.isSchemaError(cause)
    ? PersistenceDecodeError.fromSchemaError(operation, cause)
    : new PersistenceSqlError({ operation, cause });

interface EntryRow {
  readonly seq: number;
  readonly sessionId: string;
  readonly kind: EntryKind;
  readonly text: string;
  readonly loggedAt: string;
  readonly originalAt: string | null;
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const pendingTurnItems: MemoryStore["Service"]["pendingTurnItems"] = (threadId) =>
    sql<{ readonly payload: string }>`
      SELECT item.payload_json AS payload
      FROM orchestration_v2_projection_turn_items AS item
      LEFT JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
      WHERE item.thread_id = ${threadId}
        AND item.type IN ${sql.literal(MEMORY_TURN_ITEM_TYPES_LIST)}
        AND (item.type = 'user_message'
          OR run.status IS NULL
          OR run.status NOT IN ${sql.literal(ACTIVE_RUN_STATUSES_LIST)})
        -- A rewound turn is not part of the conversation any more (DESIGN 4.8).
        AND (run.status IS NULL OR run.status <> 'rolled_back')
        AND NOT EXISTS (
          SELECT 1 FROM gabcode_memory_entries AS entry
          WHERE entry.source_id = item.turn_item_id
            OR entry.source_id = item.turn_item_id || ':result'
        )
      ORDER BY item.ordinal ASC, item.turn_item_id ASC
    `.pipe(
      Effect.flatMap((rows) => Effect.forEach(rows, (row) => decodeTurnItem(row.payload))),
      Effect.mapError(sqlError("MemoryStore.pendingTurnItems")),
    );

  const appendEntries: MemoryStore["Service"]["appendEntries"] = (input) =>
    sql
      .withTransaction(
        Effect.forEach(
          input.drafts,
          (draft) =>
            Effect.gen(function* () {
              yield* sql`
                INSERT INTO gabcode_memory_entries
                  (source_id, session_id, kind, text, logged_at, original_at)
                VALUES (${draft.sourceId}, ${input.sessionId}, ${draft.kind}, ${draft.text},
                  ${input.loggedAt}, ${draft.originalAt ?? null})
                ON CONFLICT (source_id) DO NOTHING
              `;
              yield* sql`
                INSERT INTO gabcode_memory_timeline_entries (timeline_id, position, entry_seq)
                SELECT
                  ${input.timelineId},
                  COALESCE(
                    (SELECT MAX(position) + 1 FROM gabcode_memory_timeline_entries
                     WHERE timeline_id = ${input.timelineId}),
                    0
                  ),
                  entry_seq
                FROM gabcode_memory_entries
                WHERE source_id = ${draft.sourceId}
                ON CONFLICT DO NOTHING
              `;
            }),
          { discard: true },
        ),
      )
      .pipe(Effect.mapError(sqlError("MemoryStore.appendEntries")));

  const timelineEntries: MemoryStore["Service"]["timelineEntries"] = (timelineId, from = 0) =>
    sql<EntryRow>`
      SELECT
        entry.entry_seq AS seq,
        entry.session_id AS "sessionId",
        entry.kind AS kind,
        entry.text AS text,
        entry.logged_at AS "loggedAt",
        entry.original_at AS "originalAt"
      FROM gabcode_memory_timeline_entries AS timeline
      JOIN gabcode_memory_entries AS entry ON entry.entry_seq = timeline.entry_seq
      WHERE timeline.timeline_id = ${timelineId} AND timeline.position >= ${from}
      ORDER BY timeline.position ASC
    `.pipe(Effect.mapError(sqlError("MemoryStore.timelineEntries")));

  const timelineCount: MemoryStore["Service"]["timelineCount"] = (timelineId) =>
    sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM gabcode_memory_timeline_entries WHERE timeline_id = ${timelineId}
    `.pipe(
      Effect.map((rows) => rows[0]?.count ?? 0),
      Effect.mapError(sqlError("MemoryStore.timelineCount")),
    );

  const entry: MemoryStore["Service"]["entry"] = (seq) =>
    sql<EntryRow>`
      SELECT
        entry_seq AS seq,
        session_id AS "sessionId",
        kind,
        text,
        logged_at AS "loggedAt",
        original_at AS "originalAt"
      FROM gabcode_memory_entries
      WHERE entry_seq = ${seq}
    `.pipe(
      Effect.map((rows) => rows[0]),
      Effect.mapError(sqlError("MemoryStore.entry")),
    );

  const appendNode: MemoryStore["Service"]["appendNode"] = (node, recordedAt) =>
    sql`
      INSERT INTO gabcode_memory_records (kind, node_key, payload_json, recorded_at)
      VALUES ('node', ${node.key}, ${encodeJson(node)}, ${recordedAt})
    `.pipe(Effect.asVoid, Effect.mapError(sqlError("MemoryStore.appendNode")));

  const nodes: MemoryStore["Service"]["nodes"] = (keys) =>
    keys.length === 0
      ? Effect.succeed(new Map())
      : sql<{ readonly payload: string }>`
          SELECT payload_json AS payload
          FROM gabcode_memory_records
          WHERE node_key IN (SELECT value FROM json_each(${encodeJson(keys)}))
          ORDER BY record_seq ASC
        `.pipe(
          Effect.flatMap((rows) => Effect.forEach(rows, (row) => decodeNode(row.payload))),
          // Later records replace earlier ones: a rebuild appends, never overwrites.
          Effect.map((records) => {
            const latest = new Map(records.map((record) => [record.key, record]));
            for (const [key, record] of latest) if (record.redacted === true) latest.delete(key);
            return latest;
          }),
          Effect.mapError(sqlError("MemoryStore.nodes")),
        );

  const appendBatch: MemoryStore["Service"]["appendBatch"] = (input) =>
    sql`
      INSERT INTO gabcode_memory_records (kind, timeline_id, payload_json, recorded_at)
      VALUES (${input.view}, ${input.timelineId}, ${encodeJson(input.step)}, ${input.recordedAt})
    `.pipe(Effect.asVoid, Effect.mapError(sqlError("MemoryStore.appendBatch")));

  const batches: MemoryStore["Service"]["batches"] = (timelineId, view) =>
    sql<{ readonly payload: string }>`
      SELECT payload_json AS payload
      FROM gabcode_memory_records
      WHERE timeline_id = ${timelineId} AND kind = ${view}
      ORDER BY record_seq ASC
    `.pipe(
      Effect.flatMap((rows) => Effect.forEach(rows, (row) => decodeBatch(row.payload))),
      Effect.mapError(sqlError("MemoryStore.batches")),
    );

  const appendPinEvent: MemoryStore["Service"]["appendPinEvent"] = (event) =>
    sql`
      INSERT INTO gabcode_memory_records (kind, payload_json, recorded_at)
      VALUES ('pin', ${JSON.stringify(event)}, ${DateTime.formatIso(DateTime.makeUnsafe(event.at))})
    `.pipe(Effect.asVoid, Effect.mapError(sqlError("MemoryStore.appendPinEvent")));

  const pinEvents: MemoryStore["Service"]["pinEvents"] = sql<{ readonly payload: string }>`
    SELECT payload_json AS payload
    FROM gabcode_memory_records
    WHERE timeline_id IS NULL AND kind = 'pin'
    ORDER BY record_seq ASC
  `.pipe(
    Effect.map((rows) => rows.map((row) => JSON.parse(row.payload) as PinEvent)),
    Effect.mapError(sqlError("MemoryStore.pinEvents")),
  );

  const appendRecord: MemoryStore["Service"]["appendRecord"] = (kind, payload, recordedAt) =>
    sql`
      INSERT INTO gabcode_memory_records (kind, payload_json, recorded_at)
      VALUES (${kind}, ${encodeJson(payload)}, ${recordedAt})
    `.pipe(Effect.asVoid, Effect.mapError(sqlError("MemoryStore.appendRecord")));

  const records: MemoryStore["Service"]["records"] = (kinds) =>
    sql<{ readonly kind: string; readonly payload: string }>`
      SELECT kind, payload_json AS payload
      FROM gabcode_memory_records
      WHERE timeline_id IS NULL AND kind IN (SELECT value FROM json_each(${encodeJson(kinds)}))
      ORDER BY record_seq ASC
    `.pipe(
      Effect.map((rows) =>
        rows.map((row) => ({ kind: row.kind, payload: JSON.parse(row.payload) as unknown })),
      ),
      Effect.mapError(sqlError("MemoryStore.records")),
    );

  const overwriteEntryText: MemoryStore["Service"]["overwriteEntryText"] = (seq, text) =>
    sql`UPDATE gabcode_memory_entries SET text = ${text} WHERE entry_seq = ${seq}`.pipe(
      Effect.asVoid,
      Effect.mapError(sqlError("MemoryStore.overwriteEntryText")),
    );

  const entriesAfter: MemoryStore["Service"]["entriesAfter"] = (seq) =>
    sql<EntryRow>`
      SELECT entry_seq AS seq, session_id AS "sessionId", kind, text,
        logged_at AS "loggedAt", original_at AS "originalAt"
      FROM gabcode_memory_entries WHERE entry_seq > ${seq} ORDER BY entry_seq ASC
    `.pipe(Effect.mapError(sqlError("MemoryStore.entriesAfter")));

  const entriesFromSources: MemoryStore["Service"]["entriesFromSources"] = (sourceIds) =>
    sql<EntryRow>`
      SELECT entry_seq AS seq, session_id AS "sessionId", kind, text,
        logged_at AS "loggedAt", original_at AS "originalAt"
      FROM gabcode_memory_entries
      WHERE source_id IN (SELECT value FROM json_each(${encodeJson(sourceIds)}))
      ORDER BY entry_seq ASC
    `.pipe(Effect.mapError(sqlError("MemoryStore.entriesFromSources")));

  const entriesOfItem: MemoryStore["Service"]["entriesOfItem"] = (itemId) =>
    sql<EntryRow>`
      SELECT entry_seq AS seq, session_id AS "sessionId", kind, text,
        logged_at AS "loggedAt", original_at AS "originalAt"
      FROM gabcode_memory_entries
      WHERE source_id = ${itemId} OR substr(source_id, 1, ${itemId.length + 1}) = ${`${itemId}:`}
      ORDER BY entry_seq ASC
    `.pipe(Effect.mapError(sqlError("MemoryStore.entriesOfItem")));

  const sourceIdOf: MemoryStore["Service"]["sourceIdOf"] = (seq) =>
    sql<{ readonly sourceId: string }>`
      SELECT source_id AS "sourceId" FROM gabcode_memory_entries WHERE entry_seq = ${seq}
    `.pipe(
      Effect.map((rows) => rows[0]?.sourceId),
      Effect.mapError(sqlError("MemoryStore.sourceIdOf")),
    );

  const sessionEntrySeqs: MemoryStore["Service"]["sessionEntrySeqs"] = (sessionId) =>
    sql<{ readonly seq: number }>`
      SELECT entry_seq AS seq FROM gabcode_memory_entries WHERE session_id = ${sessionId}
      ORDER BY entry_seq ASC
    `.pipe(
      Effect.map((rows) => rows.map((row) => row.seq)),
      Effect.mapError(sqlError("MemoryStore.sessionEntrySeqs")),
    );

  const timelinesHolding: MemoryStore["Service"]["timelinesHolding"] = (seq) =>
    sql<{ readonly timelineId: string }>`
      SELECT DISTINCT timeline_id AS "timelineId" FROM gabcode_memory_timeline_entries
      WHERE entry_seq = ${seq}
    `.pipe(
      Effect.map((rows) => rows.map((row) => row.timelineId)),
      Effect.mapError(sqlError("MemoryStore.timelinesHolding")),
    );

  const redactNodes: MemoryStore["Service"]["redactNodes"] = Effect.fn("MemoryStore.redactNodes")(
    function* (seqs) {
      if (seqs.length === 0) return;
      // A node's first and last entries bound the entries it covers, in every timeline.
      const rows = yield* sql<{ readonly recordSeq: number; readonly payload: string }>`
        SELECT records.record_seq AS "recordSeq", records.payload_json AS payload
        FROM gabcode_memory_records AS records
        WHERE records.kind = 'node' AND EXISTS (
          SELECT 1 FROM json_each(${encodeJson(seqs)}) AS target
          WHERE target.value BETWEEN json_extract(records.payload_json, '$.first')
            AND json_extract(records.payload_json, '$.last')
        )
      `;
      for (const row of rows) {
        const node = yield* decodeNode(row.payload);
        if (node.redacted === true) continue;
        const overwritten = { ...node, text: mask(node.text), redacted: true };
        yield* sql`
          UPDATE gabcode_memory_records SET payload_json = ${encodeJson(overwritten)}
          WHERE record_seq = ${row.recordSeq}
        `;
      }
    },
    Effect.mapError(sqlError("MemoryStore.redactNodes")),
  );

  const maskRecords: MemoryStore["Service"]["maskRecords"] = Effect.fn("MemoryStore.maskRecords")(
    function* (secrets) {
      const rows = yield* sql<{ readonly recordSeq: number; readonly payload: string }>`
        SELECT record_seq AS "recordSeq", payload_json AS payload FROM gabcode_memory_records
        WHERE timeline_id IS NULL AND kind != 'node'
      `;
      for (const row of rows) {
        const masked = maskJsonText(row.payload, secrets);
        if (masked === row.payload) continue;
        yield* sql`UPDATE gabcode_memory_records SET payload_json = ${masked} WHERE record_seq = ${row.recordSeq}`;
      }
    },
    Effect.mapError(sqlError("MemoryStore.maskRecords")),
  );

  const maskSessionStores: MemoryStore["Service"]["maskSessionStores"] = Effect.fn(
    "MemoryStore.maskSessionStores",
  )(
    function* (threadId, secrets) {
      const maskTable = Effect.fn("MemoryStore.maskTable")(function* (
        select: Effect.Effect<
          ReadonlyArray<{ readonly id: string | number; readonly payload: string }>,
          SqlError.SqlError
        >,
        update: (id: string | number, payload: string) => Effect.Effect<unknown, SqlError.SqlError>,
      ) {
        for (const row of yield* select) {
          const masked = maskJsonText(row.payload, secrets);
          if (masked !== row.payload) yield* update(row.id, masked);
        }
      });
      yield* maskTable(
        sql<{ readonly id: string; readonly payload: string }>`
          SELECT turn_item_id AS id, payload_json AS payload
          FROM orchestration_v2_projection_turn_items WHERE thread_id = ${threadId}
        `,
        (id, payload) =>
          sql`UPDATE orchestration_v2_projection_turn_items SET payload_json = ${payload} WHERE turn_item_id = ${id}`,
      );
      // The message search index follows this table through its triggers.
      yield* maskTable(
        sql<{ readonly id: string; readonly payload: string }>`
          SELECT message_id AS id, payload_json AS payload
          FROM orchestration_v2_projection_messages WHERE thread_id = ${threadId}
        `,
        (id, payload) =>
          sql`UPDATE orchestration_v2_projection_messages SET payload_json = ${payload} WHERE message_id = ${id}`,
      );
      yield* maskTable(
        sql<{ readonly id: number; readonly payload: string }>`
          SELECT sequence AS id, payload_json AS payload
          FROM orchestration_v2_events WHERE thread_id = ${threadId}
        `,
        (id, payload) =>
          sql`UPDATE orchestration_v2_events SET payload_json = ${payload} WHERE sequence = ${id}`,
      );
    },
    Effect.mapError(sqlError("MemoryStore.maskSessionStores")),
  );

  const recentStart: MemoryStore["Service"]["recentStart"] = (timelineId) =>
    sql<{ readonly payload: string }>`
      SELECT payload_json AS payload
      FROM gabcode_memory_records
      WHERE timeline_id = ${timelineId} AND kind = 'recent'
      ORDER BY record_seq DESC
      LIMIT 1
    `.pipe(
      Effect.map((rows) =>
        rows[0] === undefined ? 0 : (JSON.parse(rows[0].payload) as { start: number }).start,
      ),
      Effect.mapError(sqlError("MemoryStore.recentStart")),
    );

  const moveRecentStart: MemoryStore["Service"]["moveRecentStart"] = (input) =>
    sql`
      INSERT INTO gabcode_memory_records (kind, timeline_id, payload_json, recorded_at)
      VALUES ('recent', ${input.timelineId}, ${encodeJson({ start: input.start })}, ${input.recordedAt})
    `.pipe(Effect.asVoid, Effect.mapError(sqlError("MemoryStore.moveRecentStart")));

  const turnItemIdForMessage: MemoryStore["Service"]["turnItemIdForMessage"] = (
    threadId,
    messageId,
  ) =>
    sql<{ readonly id: string }>`
      SELECT turn_item_id AS id
      FROM orchestration_v2_projection_turn_items
      WHERE thread_id = ${threadId}
        AND type = 'user_message'
        AND json_extract(payload_json, '$.messageId') = ${messageId}
      LIMIT 1
    `.pipe(
      Effect.map((rows) => rows[0]?.id),
      Effect.mapError(sqlError("MemoryStore.turnItemIdForMessage")),
    );

  const positionOf: MemoryStore["Service"]["positionOf"] = (timelineId, sourceIdOrSeq) =>
    (typeof sourceIdOrSeq === "number"
      ? sql<{ readonly position: number }>`
          SELECT position FROM gabcode_memory_timeline_entries
          WHERE timeline_id = ${timelineId} AND entry_seq = ${sourceIdOrSeq}
        `
      : sql<{ readonly position: number }>`
          SELECT timeline.position AS position
          FROM gabcode_memory_timeline_entries AS timeline
          JOIN gabcode_memory_entries AS entry ON entry.entry_seq = timeline.entry_seq
          WHERE timeline.timeline_id = ${timelineId} AND entry.source_id = ${sourceIdOrSeq}
        `
    ).pipe(
      Effect.map((rows) => rows[0]?.position),
      Effect.mapError(sqlError("MemoryStore.positionOf")),
    );

  const turnItemIdForAttachment: MemoryStore["Service"]["turnItemIdForAttachment"] = (
    threadId,
    attachmentId,
  ) =>
    sql<{ readonly id: string }>`
      SELECT items.turn_item_id AS id
      FROM orchestration_v2_projection_turn_items AS items, json_each(items.payload_json, '$.attachments') AS attachment
      WHERE items.thread_id = ${threadId} AND items.type = 'user_message'
        AND json_extract(attachment.value, '$.id') = ${attachmentId}
    `.pipe(
      Effect.map((rows) => rows.map((row) => row.id)),
      Effect.mapError(sqlError("MemoryStore.turnItemIdForAttachment")),
    );

  const searchTimeline: MemoryStore["Service"]["searchTimeline"] = (input) => {
    const patterns = input.words.map(
      (word) => `%${word.replace(/[\\%_]/gu, (char) => `\\${char}`)}%`,
    );
    // An attachment's extracted text is searched with its entry (DESIGN 3.12).
    return sql<{ readonly position: number }>`
      SELECT timeline.position AS position
      FROM gabcode_memory_timeline_entries AS timeline
      JOIN gabcode_memory_entries AS entry ON entry.entry_seq = timeline.entry_seq
      LEFT JOIN gabcode_memory_records AS extracted
        ON extracted.kind = 'attachment_text' AND extracted.timeline_id IS NULL
        AND json_extract(extracted.payload_json, '$.seq') = entry.entry_seq
      WHERE timeline.timeline_id = ${input.timelineId}
        AND NOT EXISTS (
          SELECT 1 FROM json_each(${encodeJson(patterns)}) AS pattern
          WHERE entry.text NOT LIKE pattern.value ESCAPE '\\'
            AND COALESCE(json_extract(extracted.payload_json, '$.text'), '') NOT LIKE pattern.value ESCAPE '\\'
        )
      ORDER BY timeline.position DESC
      LIMIT ${input.limit}
    `.pipe(
      Effect.map((rows) => rows.map((row) => row.position)),
      Effect.mapError(sqlError("MemoryStore.searchTimeline")),
    );
  };

  const mainThread: MemoryStore["Service"]["mainThread"] = (projectTimelineId) =>
    sql<{ readonly payload: string }>`
      SELECT payload_json AS payload
      FROM gabcode_memory_records
      WHERE timeline_id = ${projectTimelineId} AND kind = 'main'
      ORDER BY record_seq DESC
      LIMIT 1
    `.pipe(
      Effect.map((rows) =>
        rows[0] === undefined
          ? undefined
          : (JSON.parse(rows[0].payload) as { threadId: string }).threadId,
      ),
      Effect.mapError(sqlError("MemoryStore.mainThread")),
    );

  const setMainThread: MemoryStore["Service"]["setMainThread"] = (input) =>
    sql`
      INSERT INTO gabcode_memory_records (kind, timeline_id, payload_json, recorded_at)
      VALUES ('main', ${input.projectTimelineId}, ${encodeJson({ threadId: input.threadId })}, ${input.recordedAt})
    `.pipe(Effect.asVoid, Effect.mapError(sqlError("MemoryStore.setMainThread")));

  const forkTimeline: MemoryStore["Service"]["forkTimeline"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const [started] = yield* sql<{ readonly at: number }>`
            SELECT json_extract(payload_json, '$.at') AS at
            FROM gabcode_memory_records
            WHERE timeline_id = ${input.target} AND kind = 'fork'
            LIMIT 1
          `;
          if (started !== undefined) return started.at;
          const counted = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM gabcode_memory_timeline_entries
            WHERE timeline_id = ${input.source}
          `;
          const count = counted[0]?.count ?? 0;
          yield* sql`
            INSERT INTO gabcode_memory_timeline_entries (timeline_id, position, entry_seq)
            SELECT ${input.target}, position, entry_seq
            FROM gabcode_memory_timeline_entries
            WHERE timeline_id = ${input.source}
            ORDER BY position ASC
          `;
          // A step recorded at a later length would fold entries the copy does not hold.
          yield* sql`
            INSERT INTO gabcode_memory_records (kind, timeline_id, payload_json, recorded_at)
            SELECT kind, ${input.target}, payload_json, recorded_at
            FROM gabcode_memory_records
            WHERE timeline_id = ${input.source}
              AND kind IN ('view', 'cview')
              AND json_extract(payload_json, '$.count') <= ${count}
            ORDER BY record_seq ASC
          `;
          yield* sql`
            INSERT INTO gabcode_memory_records (kind, timeline_id, payload_json, recorded_at)
            VALUES
              ('fork', ${input.target}, ${encodeJson({ source: input.source, at: count })}, ${input.recordedAt}),
              ('recent', ${input.target}, ${encodeJson({ start: count })}, ${input.recordedAt})
          `;
          return count;
        }),
      )
      .pipe(Effect.mapError(sqlError("MemoryStore.forkTimeline")));

  const currentBranchIn = (projectTimelineId: string) =>
    sql<{ readonly timelineId: string }>`
      SELECT json_extract(payload_json, '$.timelineId') AS "timelineId"
      FROM gabcode_memory_records
      WHERE timeline_id = ${projectTimelineId} AND kind = 'branch'
      ORDER BY record_seq DESC
      LIMIT 1
    `.pipe(Effect.map((rows) => rows[0]?.timelineId ?? projectTimelineId));

  const importedProjects: MemoryStore["Service"]["importedProjects"] = sql<{
    readonly timelineId: string;
  }>`
    SELECT DISTINCT timeline.timeline_id AS "timelineId"
    FROM gabcode_memory_timeline_entries AS timeline
    JOIN gabcode_memory_entries AS entry ON entry.entry_seq = timeline.entry_seq
    WHERE entry.original_at IS NOT NULL AND timeline.timeline_id LIKE 'project:%'
  `.pipe(
    Effect.map((rows) => [
      ...new Set(
        rows.map((row) => row.timelineId.replace(/^project:/u, "").replace(/:b\d+$/u, "")),
      ),
    ]),
    Effect.mapError(sqlError("MemoryStore.importedProjects")),
  );

  const projectBranches: MemoryStore["Service"]["projectBranches"] = (projectTimelineId) =>
    sql<{ readonly timelineId: string }>`
      SELECT json_extract(payload_json, '$.timelineId') AS "timelineId"
      FROM gabcode_memory_records
      WHERE timeline_id = ${projectTimelineId} AND kind = 'branch'
      ORDER BY record_seq ASC
    `.pipe(
      Effect.map((rows) => [projectTimelineId, ...rows.map((row) => row.timelineId)]),
      Effect.mapError(sqlError("MemoryStore.projectBranches")),
    );

  const currentBranch: MemoryStore["Service"]["currentBranch"] = (projectTimelineId) =>
    currentBranchIn(projectTimelineId).pipe(Effect.mapError(sqlError("MemoryStore.currentBranch")));

  const rewindTimeline: MemoryStore["Service"]["rewindTimeline"] = (input) =>
    sql
      .withTransaction(
        Effect.gen(function* () {
          const source = yield* currentBranchIn(input.projectTimelineId);
          // An entry's source is its turn item, or the item with a suffix (`:result`, `:file:…`).
          const [first] = yield* sql<{ readonly cut: number | null }>`
            SELECT MIN(line.position) AS cut
            FROM gabcode_memory_timeline_entries AS line
            JOIN gabcode_memory_entries AS entry ON entry.entry_seq = line.entry_seq
            JOIN orchestration_v2_projection_turn_items AS item
              ON entry.source_id = item.turn_item_id
              OR entry.source_id LIKE item.turn_item_id || ':%'
            JOIN orchestration_v2_projection_runs AS run ON run.run_id = item.run_id
            WHERE line.timeline_id = ${source}
              AND item.thread_id = ${input.threadId}
              AND run.status = 'rolled_back'
          `;
          const cut = first?.cut ?? null;
          if (cut === null) return undefined;
          const [branches] = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM gabcode_memory_records
            WHERE timeline_id = ${input.projectTimelineId} AND kind = 'branch'
          `;
          const target = `${input.projectTimelineId}:b${(branches?.count ?? 0) + 1}`;
          yield* sql`
            INSERT INTO gabcode_memory_timeline_entries (timeline_id, position, entry_seq)
            SELECT ${target}, position, entry_seq
            FROM gabcode_memory_timeline_entries
            WHERE timeline_id = ${source} AND position < ${cut}
          `;
          yield* sql`
            INSERT INTO gabcode_memory_records (kind, timeline_id, payload_json, recorded_at)
            SELECT kind, ${target}, payload_json, recorded_at
            FROM gabcode_memory_records
            WHERE timeline_id = ${source}
              AND kind IN ('view', 'cview')
              AND json_extract(payload_json, '$.count') <= ${cut}
            ORDER BY record_seq ASC
          `;
          const [recent] = yield* sql<{ readonly start: number }>`
            SELECT json_extract(payload_json, '$.start') AS start
            FROM gabcode_memory_records
            WHERE timeline_id = ${source} AND kind = 'recent'
            ORDER BY record_seq DESC
            LIMIT 1
          `;
          yield* sql`
            INSERT INTO gabcode_memory_records (kind, timeline_id, payload_json, recorded_at)
            VALUES
              ('fork', ${target}, ${encodeJson({ source, at: cut })}, ${input.recordedAt}),
              ('recent', ${target}, ${encodeJson({ start: Math.min(recent?.start ?? 0, cut) })}, ${input.recordedAt}),
              ('branch', ${input.projectTimelineId}, ${encodeJson({ timelineId: target, from: source, at: cut })}, ${input.recordedAt})
          `;
          return target;
        }),
      )
      .pipe(Effect.mapError(sqlError("MemoryStore.rewindTimeline")));

  return MemoryStore.of({
    importedProjects,
    projectBranches,
    currentBranch,
    rewindTimeline,
    mainThread,
    setMainThread,
    forkTimeline,
    recentStart,
    moveRecentStart,
    turnItemIdForMessage,
    turnItemIdForAttachment,
    positionOf,
    searchTimeline,
    pendingTurnItems,
    appendEntries,
    timelineEntries,
    timelineCount,
    entry,
    appendNode,
    nodes,
    appendBatch,
    batches,
    appendPinEvent,
    pinEvents,
    appendRecord,
    records,
    overwriteEntryText,
    entriesAfter,
    entriesFromSources,
    entriesOfItem,
    sourceIdOf,
    sessionEntrySeqs,
    timelinesHolding,
    redactNodes,
    maskRecords,
    maskSessionStores,
  });
});

export const layer = Layer.effect(MemoryStore, make);
