import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const layer = it.layer(NodeSqliteClient.layer({ filename: ":memory:" }));
const at = "2026-12-13T00:00:00.000Z";

const threadPayload = (lineage: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ title: "t", lineage, ...extra });

layer("137_RemoveForkHandoffAndSideChatData", (it) => {
  it.effect(
    "turns forks into standalone threads, rollbacks into rewinds, and drops what only removed features read",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* runMigrations({ toMigrationInclusive: 136 });

        const insertThread = (id: string, payload: string) => sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, payload_json
        ) VALUES (${id}, 'project', 't', 'codex', 'full-access', 'default', ${at}, ${at}, ${payload})
      `;
        yield* insertThread(
          "fork",
          threadPayload(
            {
              parentThreadId: "root",
              relationshipToParent: "fork",
              rootThreadId: "root",
              sideChat: true,
            },
            { forkedFrom: { type: "run", threadId: "root", runId: "run" } },
          ),
        );
        const subagentLineage = {
          parentThreadId: "root",
          relationshipToParent: "subagent",
          rootThreadId: "root",
        };
        // A subagent named its task's node in `forkedFrom`.
        const taskNode = { forkedFrom: { type: "node", nodeId: "node:task" } };
        yield* insertThread("child", threadPayload(subagentLineage, taskNode));

        const insertEvent = (id: string, type: string, payload: string) => sql`
        INSERT INTO orchestration_events (
          event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          actor_kind, payload_json, metadata_json, application_event_version
        ) VALUES (${id}, 'thread', 'fork', ${Number(id.slice(1))}, ${type}, ${at}, 'server', ${payload}, '{}', 2)
      `;
        yield* insertEvent(
          "e1",
          "thread.created",
          threadPayload({
            parentThreadId: "root",
            relationshipToParent: "fork",
            rootThreadId: "root",
          }),
        );
        yield* insertEvent("e2", "context-handoff.updated", "{}");
        yield* insertEvent("e3", "context-transfer.created", JSON.stringify({ type: "fork" }));
        yield* insertEvent(
          "e4",
          "context-transfer.created",
          JSON.stringify({ type: "subagent_spawn" }),
        );
        yield* insertEvent("e5", "turn-item.updated", JSON.stringify({ type: "handoff" }));
        yield* insertEvent(
          "e6",
          "turn-item.updated",
          JSON.stringify({ type: "assistant_message" }),
        );
        yield* insertEvent("e7", "thread.created", threadPayload(subagentLineage, taskNode));

        for (const [id, type] of [
          ["transfer-merge", "merge_back"],
          ["transfer-spawn", "subagent_spawn"],
        ] as const) {
          yield* sql`
          INSERT INTO orchestration_v2_projection_context_transfers (
            context_transfer_id, source_thread_id, target_thread_id, type, status, updated_at,
            payload_json
          ) VALUES (${id}, 'root', 'fork', ${type}, 'consumed', ${at}, '{}')
        `;
        }
        for (const [id, type, ordinal] of [
          ["item-fork", "fork", 1],
          ["item-text", "assistant_message", 2],
        ] as const) {
          yield* sql`
          INSERT INTO orchestration_v2_projection_turn_items (
            turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json
          ) VALUES (${id}, 'fork', ${ordinal}, ${type}, 'completed', ${at}, '{}')
        `;
          yield* sql`
          INSERT INTO orchestration_v2_turn_item_positions (thread_id, turn_item_id, ordinal)
          VALUES ('fork', ${id}, ${ordinal})
        `;
        }

        yield* sql`
        INSERT INTO orchestration_v2_effect_outbox (
          effect_id, command_id, thread_id, effect_type, payload_json, status, attempt_count,
          available_at, created_at, updated_at
        ) VALUES (
          'effect-rewind', 'command-rewind', 'fork', 'provider-thread.rollback',
          ${JSON.stringify({
            type: "provider-thread.rollback",
            restoreFiles: false,
            providerThreadId: "provider-thread",
            checkpointId: "checkpoint",
            scopeId: "scope",
          })},
          'pending', 0, ${at}, ${at}, ${at}
        )
      `;

        yield* runMigrations({ toMigrationInclusive: 137 });

        const lineage = yield* sql<{
          readonly thread_id: string;
          readonly lineage: string;
          readonly forked_from: string | null;
        }>`
        SELECT thread_id, json_extract(payload_json, '$.lineage') AS lineage,
          json_type(payload_json, '$.forkedFrom') AS forked_from
        FROM orchestration_v2_projection_threads ORDER BY thread_id
      `;
        assert.deepStrictEqual(
          lineage.map((row) => [row.thread_id, JSON.parse(row.lineage), row.forked_from]),
          [
            ["child", { ...subagentLineage, parentNodeId: "node:task" }, null],
            [
              "fork",
              { parentThreadId: null, relationshipToParent: null, rootThreadId: "fork" },
              null,
            ],
          ],
        );
        const events = yield* sql<{ readonly event_id: string; readonly lineage: string | null }>`
        SELECT event_id, json_extract(payload_json, '$.lineage') AS lineage
        FROM orchestration_events ORDER BY event_id
      `;
        assert.deepStrictEqual(
          events.map((row) => [
            row.event_id,
            row.lineage === null ? null : JSON.parse(row.lineage),
          ]),
          [
            ["e1", { parentThreadId: null, relationshipToParent: null, rootThreadId: "fork" }],
            ["e4", null],
            ["e6", null],
            ["e7", { ...subagentLineage, parentNodeId: "node:task" }],
          ],
        );
        const transfers = yield* sql<{ readonly id: string }>`
        SELECT context_transfer_id AS id FROM orchestration_v2_projection_context_transfers
      `;
        assert.deepStrictEqual(
          transfers.map((row) => row.id),
          ["transfer-spawn"],
        );
        const items = yield* sql<{ readonly id: string }>`
        SELECT turn_item_id AS id FROM orchestration_v2_projection_turn_items
        UNION ALL SELECT turn_item_id FROM orchestration_v2_turn_item_positions
      `;
        assert.deepStrictEqual(
          items.map((row) => row.id),
          ["item-text", "item-text"],
        );
        const rewinds = yield* sql<{ readonly effect_type: string; readonly payload_json: string }>`
        SELECT effect_type, payload_json FROM orchestration_v2_effect_outbox
      `;
        assert.deepStrictEqual(
          rewinds.map((row) => [row.effect_type, JSON.parse(row.payload_json)]),
          [
            [
              "thread.rewind",
              {
                type: "thread.rewind",
                restoreFiles: false,
                checkpointId: "checkpoint",
                scopeId: "scope",
              },
            ],
          ],
        );
        const handoffTable = yield* sql`
        SELECT name FROM sqlite_master WHERE name = 'orchestration_v2_projection_context_handoffs'
      `;
        assert.deepStrictEqual(handoffTable, []);
      }),
  );
});
