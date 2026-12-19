import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import {
  EnvironmentId,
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

const insertItems = (
  items: ReadonlyArray<OrchestrationV2TurnItem>,
  thread: OrchestrationV2AppThread = memoryThread,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const projections = yield* ProjectionStore.ProjectionStoreV2;
    if ((yield* projections.findThread(thread.id)) === null) {
      yield* projections.apply({
        id: EventId.make(`event-${thread.id}`),
        type: "thread.created",
        threadId: thread.id,
        occurredAt: thread.createdAt,
        payload: thread,
      });
    }
    for (const item of items) {
      const own = { ...item, threadId: thread.id } as OrchestrationV2TurnItem;
      yield* sql`
        INSERT INTO orchestration_v2_projection_turn_items
          (turn_item_id, thread_id, ordinal, type, status, updated_at, payload_json)
        VALUES (${own.id}, ${thread.id}, ${own.ordinal}, ${own.type}, ${own.status},
          '2026-12-13T12:00:00.000Z', ${JSON.stringify(encodeItem(own))})
      `;
    }
  });

/** Another thread of the memory thread's project. */
const otherThread = (id: string, fields: Partial<OrchestrationV2AppThread> = {}) => {
  const other = ThreadId.make(id);
  return {
    ...memoryThread,
    id: other,
    title: id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: other },
    ...fields,
  } satisfies OrchestrationV2AppThread;
};

const latest = (text: string) => text.split("## Latest entries, word for word")[1]!;
const viewOf = (text: string) => text.split("## Memory view")[1]!.split("## Meter")[0]!;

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
  it.effect("makes the thread the server opens for the user the main session, once", () =>
    Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      // The server creates it, so it is not the user's by its record alone.
      const opened = otherThread("thread-opened", {
        createdBy: "system",
        creationSource: "server",
      });
      yield* insertItems([userMessage("o1", "Hello.")], opened);
      yield* memory.adoptAsMain(opened.id);
      assert.strictEqual(yield* memory.roleOf(opened.id), "main");

      // A project keeps one main session: adopting another changes nothing.
      const later = otherThread("thread-later", { createdBy: "system", creationSource: "server" });
      yield* insertItems([userMessage("l1", "Hi.")], later);
      yield* memory.adoptAsMain(later.id);
      assert.strictEqual(yield* memory.roleOf(later.id), "worker");
      assert.strictEqual(yield* memory.roleOf(opened.id), "main");
    }).pipe(Effect.provide(layer)),
  );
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

  it.effect("gives a worker the project's memory up to its start, and keeps them apart after", () =>
    Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      yield* insertItems([userMessage("m1", "Plan: rewrite the parser."), reply("m2", "Agreed.")]);
      yield* memory.ingest(threadId);

      const worker = otherThread("thread-worker", {
        createdBy: "agent",
        creationSource: "mcp",
        lineage: {
          parentThreadId: threadId,
          relationshipToParent: "subagent",
          rootThreadId: threadId,
        },
      });
      yield* insertItems([userMessage("w1", "Task: rewrite the lexer.")], worker);
      const started = yield* memory.prepareTurn(worker.id, "message-w1");
      assert.include(viewOf(started.text), "Plan: rewrite the parser.");
      assert.notInclude(latest(started.text), "Plan: rewrite the parser.");
      assert.include(started.text, "You are a worker of this project");

      yield* insertItems([reply("w2", "Lexer done.")], worker);
      yield* insertItems([userMessage("m3", "Also think about errors.")]);
      const later = yield* memory.prepareTurn(worker.id, null);
      assert.include(later.text, "Lexer done.");
      assert.notInclude(later.text, "Also think about errors.");
      const main = yield* memory.prepareTurn(threadId, null);
      assert.include(main.text, "Also think about errors.");
      assert.notInclude(main.text, "Lexer done.");
      assert.include(main.text, "You are the project chat");

      // Once a project has its main thread, another thread the user starts there is a worker.
      const second = otherThread("thread-second");
      yield* insertItems([userMessage("s1", "Fix the docs.")], second);
      const secondTurn = yield* memory.prepareTurn(second.id, "message-s1");
      assert.include(secondTurn.text, "You are a worker of this project");
      assert.include(viewOf(secondTurn.text), "Also think about errors.");

      // A report joins the project's memory without a turn; the worker's own memory, forked
      // before it, does not get it.
      assert.strictEqual(yield* memory.roleOf(second.id), "worker");
      assert.strictEqual(yield* memory.roleOf(threadId), "main");
      yield* memory.note({
        to: { kind: "project", projectId: memoryThread.projectId },
        from: second.id,
        sourceId: "gabcode:report:test",
        text: 'report from worker "docs": the docs are fixed.',
      });
      const afterReport = yield* memory.prepareTurn(threadId, null);
      assert.include(afterReport.text, `[session ${second.id}] report from worker`);
      const workerAfter = yield* memory.prepareTurn(second.id, null);
      assert.notInclude(workerAfter.text, "the docs are fixed.");
    }).pipe(Effect.provide(layer)),
  );

  it.effect("serves a worker on a linked machine from the project chat's memory", () =>
    Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      yield* insertItems([userMessage("h1", "Plan: move the docs."), reply("h2", "Agreed.")]);
      yield* memory.ingest(threadId);
      assert.strictEqual(yield* memory.roleOf(threadId), "main");

      const worker = {
        environmentId: EnvironmentId.make("env-linked"),
        threadId: ThreadId.make("thread-on-linked"),
        title: "Docs",
      };
      const at = "2026-12-19T12:00:00.000Z";
      const task = {
        sourceId: "r1",
        kind: "user" as const,
        text: "Task: move docs.",
        loggedAt: at,
      };
      const first = yield* memory.serveHome({
        worker,
        parentThreadId: threadId,
        op: { type: "turn", entries: [task], newSourceId: "r1" },
      });
      assert.include(first.text, "Plan: move the docs.");
      assert.include(first.text, "You are a worker of this project");
      assert.notInclude(latest(first.text), "Task: move docs.");

      // A machine that restarted sends its entries again; home keeps one copy of each.
      const done = { sourceId: "r2", kind: "talk" as const, text: "Docs moved.", loggedAt: at };
      const second = yield* memory.serveHome({
        worker,
        parentThreadId: threadId,
        op: { type: "turn", entries: [task, done] },
      });
      assert.strictEqual(latest(second.text).split("Task: move docs.").length, 2);
      assert.include(latest(second.text), "Docs moved.");

      // Its report reaches the project chat; its own entries stay out of the project's memory.
      yield* memory.serveHome({
        worker,
        parentThreadId: threadId,
        op: { type: "note", sourceId: "report-1", text: 'report from worker "Docs": moved.' },
      });
      const main = yield* memory.prepareTurn(threadId, null);
      assert.include(main.text, 'report from worker "Docs": moved.');
      assert.notInclude(main.text, "Docs moved.");
    }).pipe(Effect.provide(layer)),
  );

  // DESIGN 4.9, over generated histories: timelines only grow and hold each entry once; the
  // project's timeline holds only its main session's entries and messages sent to it; a worker's
  // timeline is the project's up to its start, then its own entries and messages sent to it.
  it.effect("keeps the timeline laws over generated histories", () =>
    Effect.gen(function* () {
      for (let seed = 1; seed <= 12; seed += 1) {
        yield* lawHistory(seed).pipe(Effect.provide(layer));
      }
    }),
  );

  it.effect("rewinding the main session gives the project a branch without the rewound turn", () =>
    Effect.gen(function* () {
      const memory = yield* Memory.Memory;
      const store = yield* MemoryStore.MemoryStore;
      const sql = yield* SqlClient.SqlClient;
      yield* insertItems([userMessage("r1", "Plan: use plan A."), reply("r2", "Plan A noted.")]);
      yield* memory.ingest(threadId);
      yield* insertItems([
        userMessage("r3", "Try plan B instead."),
        reply("r4", "Plan B is done."),
      ]);
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs
          (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run-b', ${threadId}, 1, 'codex', 'completed', '2026-12-13T12:00:00.000Z', '{}')
      `;
      yield* sql`
        UPDATE orchestration_v2_projection_turn_items SET run_id = 'run-b'
        WHERE turn_item_id IN ('r3', 'r4')
      `;
      yield* memory.ingest(threadId);
      assert.include((yield* memory.prepareTurn(threadId, null)).text, "Plan B is done.");

      yield* sql`UPDATE orchestration_v2_projection_runs SET status = 'rolled_back' WHERE run_id = 'run-b'`;
      yield* memory.rewound(threadId);
      const after = yield* memory.prepareTurn(threadId, null);
      assert.include(after.text, "Plan A noted.");
      assert.notInclude(after.text, "Plan B is done.");
      assert.notInclude(after.text, "Try plan B instead.");

      // The old branch stays whole, and what arrives now goes to the new one.
      const project = Memory.projectTimelineId(memoryThread.projectId);
      const old = yield* store.timelineEntries(project);
      assert.isTrue(old.some((entry) => entry.text.includes("Plan B is done.")));
      yield* memory.note({
        to: { kind: "project", projectId: memoryThread.projectId },
        sourceId: "gabcode:test:after-rewind",
        text: "a report after the rewind",
      });
      assert.include((yield* memory.prepareTurn(threadId, null)).text, "a report after the rewind");
      assert.isFalse(
        (yield* store.timelineEntries(project)).some((entry) =>
          entry.text.includes("a report after the rewind"),
        ),
      );

      // The rewound turn stays searchable and readable as an earlier branch.
      const found = yield* memory.search({ threadId, query: "Plan B is done" });
      assert.include(found, "on earlier branches");
      const seq = /#(\d+) \(/u.exec(found.slice(found.indexOf("on earlier branches")))?.[1];
      assert.isDefined(seq);
      const opened = yield* memory.zoom({ threadId, id: `#${seq}` });
      assert.include(opened, "Plan B is done.");
      assert.include(opened, "on an earlier branch");

      // Rewinding again with nothing more rolled back changes nothing.
      yield* memory.rewound(threadId);
      assert.strictEqual(yield* store.currentBranch(project), `${project}:b1`);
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

/** A small deterministic generator, so a failing seed replays exactly. */
const generator = (seed: number) => {
  let state = seed >>> 0;
  return (bound: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % bound;
  };
};

const lawHistory = (seed: number) =>
  Effect.gen(function* () {
    const memory = yield* Memory.Memory;
    const store = yield* MemoryStore.MemoryStore;
    const next = generator(seed);
    const project = Memory.projectTimelineId(memoryThread.projectId);
    const workers: Array<{ readonly id: ThreadId; readonly forkedAt: number }> = [];
    const seen = new Map<string, ReadonlyArray<number>>();
    let step = 0;
    const id = (name: string) => `law-${seed}-${step}-${name}`;

    const check = Effect.gen(function* () {
      const timelines = [project, ...workers.map((worker) => `worker:${worker.id}`)];
      for (const timeline of timelines) {
        const seqs = (yield* store.timelineEntries(timeline)).map((entry) => entry.seq);
        assert.strictEqual(new Set(seqs).size, seqs.length, `seed ${seed}: ${timeline} repeats`);
        const before = seen.get(timeline) ?? [];
        assert.deepStrictEqual(
          seqs.slice(0, before.length),
          [...before],
          `seed ${seed}: ${timeline} changed what it held`,
        );
        seen.set(timeline, seqs);
      }
      const projectEntries = yield* store.timelineEntries(project);
      for (const entry of projectEntries) {
        const fromWorker = workers.some((worker) => worker.id === entry.sessionId);
        assert.isTrue(
          !fromWorker || entry.text.startsWith(`[session ${entry.sessionId}]`),
          `seed ${seed}: a worker's own entry reached the project`,
        );
      }
      const projectSeqs = projectEntries.map((entry) => entry.seq);
      for (const worker of workers) {
        const entries = yield* store.timelineEntries(`worker:${worker.id}`);
        assert.deepStrictEqual(
          entries.slice(0, worker.forkedAt).map((entry) => entry.seq),
          projectSeqs.slice(0, worker.forkedAt),
          `seed ${seed}: worker ${worker.id} does not start as the project`,
        );
        for (const entry of entries.slice(worker.forkedAt)) {
          assert.isTrue(
            entry.sessionId === worker.id || entry.text.startsWith("[session "),
            `seed ${seed}: worker ${worker.id} holds another session's entry`,
          );
          assert.notInclude(projectSeqs, entry.seq, `seed ${seed}: worker entry in the project`);
        }
      }
    });

    yield* insertItems([userMessage(id("start"), "Plan the work."), reply(id("ok"), "Planned.")]);
    yield* memory.ingest(threadId);
    yield* check;
    for (step = 1; step <= 30; step += 1) {
      const choice = next(5);
      const worker = workers.length === 0 ? undefined : workers[next(workers.length)]!;
      if (choice === 1 && workers.length < 3) {
        const thread = otherThread(id("worker"), {
          createdBy: "agent",
          creationSource: "mcp",
          lineage: {
            parentThreadId: threadId,
            relationshipToParent: "subagent",
            rootThreadId: threadId,
          },
        });
        const forkedAt = yield* store.timelineCount(project);
        yield* insertItems([userMessage(id("task"), `Task ${step}.`)], thread);
        yield* memory.prepareTurn(thread.id, null);
        workers.push({ id: thread.id, forkedAt });
      } else if (choice === 0 || worker === undefined) {
        yield* insertItems([
          userMessage(id("user"), `User message ${step}.`),
          reply(id("reply"), `Reply ${step}.`),
        ]);
        yield* memory.ingest(threadId);
      } else if (choice === 2) {
        const thread = otherThread(worker.id);
        yield* insertItems([reply(id("work"), `Worker step ${step}.`)], thread);
        yield* memory.ingest(worker.id);
      } else if (choice === 3) {
        yield* memory.note({
          to: { kind: "project", projectId: memoryThread.projectId },
          from: worker.id,
          sourceId: id("report"),
          text: `report ${step}`,
        });
      } else {
        yield* memory.note({
          to: { kind: "session", threadId: worker.id },
          from: threadId,
          sourceId: id("tell"),
          text: `instruction ${step}`,
        });
      }
      yield* check;
    }
    // Every history reaches the cases the laws are about.
    assert.isAbove(workers.length, 0, `seed ${seed} started no worker`);
  });
