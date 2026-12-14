import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// Rows of the removed forks, merge-backs, side chats, handoffs and fresh-session schedules no
// longer decode and would stop their threads from loading. Forks become standalone threads, a
// pending provider rollback becomes a thread rewind, and rows nothing reads any more are dropped.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  yield* sql`UPDATE scheduled_tasks SET thread_mode = 'continue' WHERE thread_mode = 'fresh_session'`;

  yield* sql`
    UPDATE orchestration_v2_effect_outbox
    SET effect_type = 'thread.rewind',
      payload_json = json_set(
        json_remove(payload_json, '$.providerThreadId'),
        '$.type', 'thread.rewind'
      )
    WHERE effect_type = 'provider-thread.rollback' AND json_valid(payload_json)
  `;

  // A fork keeps its conversation as a thread of its own, rooted at itself.
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_remove(
      json_set(
        payload_json,
        '$.lineage.parentThreadId', json('null'),
        '$.lineage.relationshipToParent', json('null'),
        '$.lineage.rootThreadId', thread_id
      ),
      '$.lineage.sideChat',
      '$.forkedFrom'
    )
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'fork'
  `;
  yield* sql`
    UPDATE orchestration_events
    SET payload_json = json_remove(
      json_set(
        payload_json,
        '$.lineage.parentThreadId', json('null'),
        '$.lineage.relationshipToParent', json('null'),
        '$.lineage.rootThreadId', stream_id
      ),
      '$.lineage.sideChat',
      '$.forkedFrom'
    )
    WHERE application_event_version = 2
      AND aggregate_kind = 'thread'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.lineage.relationshipToParent') = 'fork'
  `;
  // A subagent named its task's node in `forkedFrom`; the node now lives in its lineage.
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_set(
      payload_json,
      '$.lineage.parentNodeId', json_extract(payload_json, '$.forkedFrom.nodeId')
    )
    WHERE json_valid(payload_json)
      AND json_extract(payload_json, '$.forkedFrom.type') = 'node'
      AND json_type(payload_json, '$.lineage') = 'object'
  `;
  yield* sql`
    UPDATE orchestration_events
    SET payload_json = json_set(
      payload_json,
      '$.lineage.parentNodeId', json_extract(payload_json, '$.forkedFrom.nodeId')
    )
    WHERE application_event_version = 2
      AND aggregate_kind = 'thread'
      AND json_valid(payload_json)
      AND json_extract(payload_json, '$.forkedFrom.type') = 'node'
      AND json_type(payload_json, '$.lineage') = 'object'
  `;
  yield* sql`
    UPDATE orchestration_events
    SET payload_json = json_remove(payload_json, '$.lineage.sideChat', '$.forkedFrom')
    WHERE application_event_version = 2
      AND aggregate_kind = 'thread'
      AND json_valid(payload_json)
      AND (
        json_type(payload_json, '$.lineage.sideChat') IS NOT NULL
        OR json_type(payload_json, '$.forkedFrom') IS NOT NULL
      )
  `;
  // Side chats were forks too; any flag left on another thread is dropped with them.
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET payload_json = json_remove(payload_json, '$.lineage.sideChat', '$.forkedFrom')
    WHERE json_valid(payload_json)
      AND (
        json_type(payload_json, '$.lineage.sideChat') IS NOT NULL
        OR json_type(payload_json, '$.forkedFrom') IS NOT NULL
      )
  `;

  // Only subagent spawns and results remain as context transfers.
  yield* sql`
    DELETE FROM orchestration_v2_projection_context_transfers
    WHERE type NOT IN ('subagent_spawn', 'subagent_result')
  `;
  yield* sql`
    DELETE FROM orchestration_events
    WHERE application_event_version = 2
      AND aggregate_kind = 'thread'
      AND (
        event_type = 'context-handoff.updated'
        OR (
          event_type IN ('context-transfer.created', 'context-transfer.updated')
          AND json_extract(payload_json, '$.type') NOT IN ('subagent_spawn', 'subagent_result')
        )
        OR (
          event_type = 'turn-item.updated'
          AND json_extract(payload_json, '$.type') IN ('handoff', 'fork')
        )
      )
  `;
  yield* sql`
    DELETE FROM orchestration_v2_turn_item_positions
    WHERE turn_item_id IN (
      SELECT turn_item_id FROM orchestration_v2_projection_turn_items
      WHERE type IN ('handoff', 'fork')
    )
  `;
  yield* sql`DELETE FROM orchestration_v2_projection_turn_items WHERE type IN ('handoff', 'fork')`;
  yield* sql`DROP TABLE IF EXISTS orchestration_v2_projection_context_handoffs`;

  // Fork history membership and the side-chat flag have no reader left.
  yield* sql`ALTER TABLE orchestration_v2_projection_threads DROP COLUMN fork_run_ids_json`;
  yield* sql`DROP INDEX IF EXISTS orchestration_v2_projection_threads_active_shell_idx`;
  // ProjectionStore.listActiveShellIndex reads these fields from the index instead of parsing
  // every active thread's payload. Keep the expressions identical to that query's.
  yield* sql`
    CREATE INDEX orchestration_v2_projection_threads_active_shell_idx
    ON orchestration_v2_projection_threads(
      updated_at,
      thread_id,
      project_id,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.relationshipToParent') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.parentThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.lineage.rootThreadId') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledOverride') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.settledAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinnedAt') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.pinOrderKey') END,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.snoozedUntil') END,
      CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.pullRequests[0]') END
    )
    WHERE deleted_at IS NULL AND archived_at IS NULL
  `;
});
