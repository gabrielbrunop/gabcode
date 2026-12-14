import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  EventId,
  MessageId,
  OrchestrationV2TurnItemJson,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2AppThread,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";

import * as ServerConfig from "../../config.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as Memory from "./Memory.ts";
import * as MemoryStore from "./Store.ts";

const threadId = ThreadId.make("thread-memory");
const projectId = ProjectId.make("project-memory");
const instanceId = ProviderInstanceId.make("codex");
const memoryThread: OrchestrationV2AppThread = {
  createdBy: "user",
  creationSource: "web",
  id: threadId,
  projectId,
  title: "Memory thread",
  providerInstanceId: instanceId,
  modelSelection: { instanceId, model: "default" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: null,
  worktreePath: null,
  activeProviderThreadId: null,
  lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
  createdAt: DateTime.makeUnsafe("2026-12-13T12:00:00.000Z"),
  updatedAt: DateTime.makeUnsafe("2026-12-13T12:00:00.000Z"),
  archivedAt: null,
  deletedAt: null,
  settledOverride: null,
  settledAt: null,
  lastVisitedAt: null,
};
const encodeItem = Schema.encodeSync(OrchestrationV2TurnItemJson);

let ordinal = 0;
const base = (id: string) => {
  const now = DateTime.makeUnsafe("2026-12-13T12:00:00.000Z");
  ordinal += 1;
  return {
    id: TurnItemId.make(id),
    threadId,
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal,
    status: "completed" as const,
    title: null,
    startedAt: now,
    completedAt: now,
    updatedAt: now,
  };
};

const userMessage = (id: string, text: string): OrchestrationV2TurnItem => ({
  ...base(id),
  type: "user_message",
  createdBy: "user",
  creationSource: "web",
  messageId: MessageId.make(`message-${id}`),
  inputIntent: "turn_start",
  text,
  attachments: [],
});

const reply = (id: string, text: string): OrchestrationV2TurnItem => ({
  ...base(id),
  type: "assistant_message",
  messageId: MessageId.make(`message-${id}`),
  text,
  streaming: false,
});

const insertItems = (items: ReadonlyArray<OrchestrationV2TurnItem>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    if ((yield* projections.findThread(threadId)) === null) {
      yield* projections.apply({
        id: EventId.make("event-memory-thread"),
        type: "thread.created",
        threadId,
        occurredAt: memoryThread.createdAt,
        payload: memoryThread,
      });
    }
    for (const item of items) {
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${item.id}, ${threadId}, ${item.ordinal}, ${item.type}, ${item.status},
          '2026-12-13T12:00:00.000Z', ${JSON.stringify(encodeItem(item))})
      `;
    }
  });

/** A compactor that names what it summarized, so tests can see which line came from where. */
const compactorCalls: Array<string> = [];
const layerFakeTextGeneration = Layer.succeed(TextGeneration.TextGeneration, {
  generateTranscriptionPostProcessing: () => Effect.die("unused"),
  generateCommitMessage: () => Effect.die("unused"),
  generatePrContent: () => Effect.die("unused"),
  generateReviewGuide: () => Effect.die("unused"),
  generateThreadTitle: () => Effect.die("unused"),
  generateBranchName: () => Effect.die("unused"),
  generateMemoryLine: ({ prompt }) =>
    Effect.sync(() => {
      compactorCalls.push(prompt);
      const entry = /Summarize entry (#\d+)/u.exec(prompt)?.[1];
      const merged = /into the one line (#\d+\+\d+)/u.exec(prompt)?.[1];
      return { line: `summary of ${entry ?? merged ?? "?"}` };
    }),
});

const layer = Memory.layer.pipe(
  Layer.provideMerge(MemoryStore.layer),
  Layer.provide(layerFakeTextGeneration),
  Layer.provideMerge(
    Layer.mergeAll(ProjectionStore.layer, ProjectStore.layer).pipe(
      Layer.provide(NodeCrypto.layerDigest),
    ),
  ),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "gabcode-memory-test-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

describe("Memory", () => {
  it.effect("logs a session's turns and shows them in the view and the recent window", () =>
    Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      yield* insertItems([
        userMessage("u1", "Please rename the config file."),
        reply("a1", "Renamed config.json to settings.json."),
        userMessage("u2", "Now explain why."),
      ]);
      const prepared = yield* memory.prepareTurn(threadId, "message-u2");
      assert.include(prepared.text, "## Memory view");
      assert.include(prepared.text, "user: Please rename the config file.");
      // The new message is the request's own; the recent window stops before it.
      const recent = prepared.text.split("## Latest entries, word for word")[1]!;
      assert.include(recent, "Renamed config.json to settings.json.");
      assert.notInclude(recent, "Now explain why.");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("summarizes a long entry before the turn and opens it in full with zoom", () =>
    Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      const long = `Error log:\n${"line of output\n".repeat(200)}`;
      yield* insertItems([userMessage("u3", "Look at this"), reply("a3", long)]);
      const prepared = yield* memory.prepareTurn(threadId, null);
      assert.match(prepared.text, /#\d+ summary of #\d+/u);
      const id = /(#\d+) summary of/u.exec(prepared.text)![1]!;
      const opened = yield* memory.zoom({ threadId, id });
      assert.include(opened, "line of output");
      const found = yield* memory.search({ threadId, query: "output error" });
      assert.include(found, "under #");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("finds a secret, and redacts it from memory and from the session's own records", () =>
    Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      const store = yield* MemoryStore.MemoryStore;
      const sql = yield* SqlClient.SqlClient;
      yield* insertItems([
        userMessage("u6", "Deploy with password=hunter2222xyz please"),
        reply("a6", "Deployed."),
      ]);
      yield* memory.ingest(threadId);
      const [secret] = yield* memory.secrets;
      assert.strictEqual(secret?.label, "password");
      assert.notInclude(secret!.preview, "hunter2222xyz");
      yield* memory.pinText({ text: "Use password=hunter2222xyz for deploys", scope: "shared" });
      yield* memory.redactSecret(secret!.id);
      const entry = yield* store.entry(secret!.seq);
      assert.notInclude(entry!.text, "hunter2222xyz");
      assert.include(entry!.text, "Deploy with password=[redacted]");
      assert.strictEqual(entry!.text.length, "Deploy with password=hunter2222xyz please".length);
      const rows = yield* sql<{ readonly payload: string }>`
        SELECT payload_json AS payload FROM orchestration_v2_projection_turn_items
      `;
      assert.isTrue(rows.every((row) => !row.payload.includes("hunter2222xyz")));
      const records = yield* sql<{ readonly payload: string }>`
        SELECT payload_json AS payload FROM gabcode_memory_records
      `;
      assert.isTrue(records.every((row) => !row.payload.includes("hunter2222xyz")));
      const { pins } = yield* memory.pins;
      assert.strictEqual(pins[0]?.state, "removed");
      assert.deepStrictEqual(yield* memory.secrets, []);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("refuses ids that are not lines of the tree", () =>
    Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      yield* insertItems([
        userMessage("u4", "one"),
        reply("a4", "two"),
        userMessage("u5", "three"),
      ]);
      yield* memory.ingest(threadId);
      const error = yield* memory.zoom({ threadId, id: "#999+3" }).pipe(Effect.flip);
      assert.strictEqual(error._tag, "MemoryError");
    }).pipe(Effect.provide(layer)),
  );
});
