import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// GabCode's memory log (DESIGN section 3). Entries and records are only ever appended; redaction is
// the one writer that overwrites text in place. Everything else memory shows, from trees to views
// and pins, is a fold of these rows.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // `entry_seq` is the id the model sees (`#12`), so it is short and global. `source_id` names
  // what the entry was read from, which keeps ingestion idempotent.
  yield* sql`
    CREATE TABLE IF NOT EXISTS gabcode_memory_entries (
      entry_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id TEXT NOT NULL UNIQUE,
      session_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT NOT NULL,
      logged_at TEXT NOT NULL,
      original_at TEXT
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS gabcode_memory_timeline_entries (
      timeline_id TEXT NOT NULL,
      position INTEGER NOT NULL,
      entry_seq INTEGER NOT NULL REFERENCES gabcode_memory_entries (entry_seq),
      PRIMARY KEY (timeline_id, position),
      UNIQUE (timeline_id, entry_seq)
    )
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS gabcode_memory_records (
      record_seq INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL,
      timeline_id TEXT,
      node_key TEXT,
      payload_json TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS gabcode_memory_records_node_idx
    ON gabcode_memory_records (node_key, record_seq)
    WHERE node_key IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS gabcode_memory_records_timeline_idx
    ON gabcode_memory_records (timeline_id, kind, record_seq)
    WHERE timeline_id IS NOT NULL
  `;
  // Records of no timeline, such as pin changes, whose fold is read whole.
  yield* sql`
    CREATE INDEX IF NOT EXISTS gabcode_memory_records_global_idx
    ON gabcode_memory_records (kind, record_seq)
    WHERE timeline_id IS NULL
  `;
});
