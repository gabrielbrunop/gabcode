import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import { EventId, ProjectId } from "@t3tools/contracts";

import * as ServerConfig from "../../config.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as Memory from "../memory/Memory.ts";
import * as MemoryStore from "../memory/Store.ts";
import * as Import from "./Import.ts";
import * as Sources from "./Sources.ts";

const at = "2026-12-14T12:00:00.000Z";
let sequence = 0;
const createProject = (id: string, title: string) =>
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    sequence += 1;
    yield* projects.apply({
      sequence,
      eventId: EventId.make(`event-import-${id}`),
      aggregateKind: "project",
      aggregateId: ProjectId.make(id),
      occurredAt: at,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: ProjectId.make(id),
        title,
        workspaceRoot: `/tmp/import-${id}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: at,
        updatedAt: at,
      },
    });
    return ProjectId.make(id);
  });

/** Projects created by name get an id from their name, as a real managed folder would. */
const layerNewProjects = Layer.effect(
  Import.NewProjects,
  Effect.gen(function* () {
    const projects = yield* ProjectStore.ProjectStoreV2;
    return Import.NewProjects.of({
      create: (name) =>
        createProject(`named-${name.toLowerCase()}`, name).pipe(
          Effect.provideService(ProjectStore.ProjectStoreV2, projects),
          Effect.orDie,
        ),
    });
  }),
);

/** A model that places every memory in disko and answers batches line by line. */
const prompts: Array<string> = [];
const layerFakeTextGeneration = Layer.succeed(TextGeneration.TextGeneration, {
  generateTranscriptionPostProcessing: () => Effect.die("unused"),
  generateCommitMessage: () => Effect.die("unused"),
  generatePrContent: () => Effect.die("unused"),
  generateReviewGuide: () => Effect.die("unused"),
  generateThreadTitle: () => Effect.die("unused"),
  generateBranchName: () => Effect.die("unused"),
  generateMemoryLine: ({ prompt }) =>
    Effect.sync(() => {
      prompts.push(prompt);
      if (prompt.includes("You sort the user's old memories")) {
        const count = [...prompt.matchAll(/^\[(\d+)\]/gmu)].length;
        return {
          line: Array.from({ length: count }, (_, index) => `[${index + 1}] disko`).join("\n"),
        };
      }
      const batch = /Summarize each of these (\d+) entries/u.exec(prompt);
      if (batch !== null) {
        return {
          line: Array.from(
            { length: Number(batch[1]) },
            (_, index) => `[${index + 1}] note: imported memory ${index + 1}`,
          ).join("\n"),
        };
      }
      return { line: "summary" };
    }),
});

const layer = Import.layer.pipe(
  Layer.provideMerge(Memory.layer),
  Layer.provide(Sources.layer),
  Layer.provide(layerNewProjects),
  Layer.provideMerge(MemoryStore.layer),
  Layer.provide(layerFakeTextGeneration),
  Layer.provideMerge(
    Layer.mergeAll(ProjectionStore.layer, ProjectStore.layer).pipe(
      Layer.provide(NodeCrypto.layerDigest),
    ),
  ),
  Layer.provide(ServerSettings.layerTest()),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "gabcode-import-test-" }).pipe(
      Layer.provide(NodeServices.layer),
    ),
  ),
  Layer.provideMerge(SqlitePersistence.layerMemory),
  Layer.provideMerge(NodeServices.layer),
);

const memoryFile = (id: string, scope: string, pinned: boolean, text: string) =>
  `---\nformat: 2\nid: ${id}\nrecorded_at: 2026-11-0${id.length} 12:00:00+00:00\nscope: ${scope}\nmachine_label: mac\n${pinned ? "pinned: true\n" : ""}---\n\n${text}\n`;

const LONG = "Batch several features into one release. ".repeat(20);

/** Settles when the background placement and summaries are done; start it before the commit. */
const settled = (imports: Import.Import["Service"]) =>
  imports.changes.pipe(
    Stream.mapEffect(() => imports.progress),
    Stream.filter((progress) => progress.toPlace === 0 && progress.toSummarize === 0),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
    Effect.forkChild({ startImmediately: true }),
  );

describe("Import (DESIGN 3.11)", () => {
  it.effect("brings gabmem's memories in by scope, places the rest, and adds nothing twice", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const imports = yield* Import.Import;
      const memory = yield* Memory.Memory;
      const store = yield* MemoryStore.MemoryStore;
      const disko = yield* createProject("disko", "disko");

      const repo = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(repo, "gabmem.yaml"), "llm: x\n");
      yield* fs.makeDirectory(path.join(repo, "memories", "2026", "11"), { recursive: true });
      const files = {
        A: memoryFile("A", "general", true, "Ask one question at a time"),
        BB: memoryFile("BB", "project:disko", false, LONG),
        CCC: memoryFile("CCC", "general", false, "Reads Durant's Story of Civilization"),
        DDDD: memoryFile("DDDD", "project:gabread", false, "gabread keeps its memory tree"),
        EEEEE: memoryFile(
          "EEEEE",
          "project:disko",
          false,
          "deploy key sk-ant-api03-abcdefghijklmnopqrstuvwxyz012345 for CI",
        ),
      };
      for (const [id, text] of Object.entries(files))
        yield* fs.writeFileString(path.join(repo, "memories", "2026", "11", `${id}.md`), text);

      const preview = yield* imports.prepare({ path: repo, format: "auto", projectId: null });
      assert.deepInclude(preview, {
        conversations: 3,
        entries: 3,
        pins: 1,
        toPlace: 1,
        skipped: 0,
      });
      assert.strictEqual(preview.secrets.length, 1);
      assert.include(preview.secrets[0]!.context, "deploy key [secret] for CI");

      const secret = preview.secrets[0]!;
      const done = yield* settled(imports);
      yield* imports.commit({
        importId: preview.importId,
        redactions: [{ item: secret.item, entry: secret.entry, span: [secret.start, secret.end] }],
      });
      const progress = yield* Fiber.join(done);
      assert.deepStrictEqual(progress, { entries: 4, toSummarize: 0, toPlace: 0 });

      // The pinned general memory is a shared pin; nothing else became one.
      const pins = yield* memory.pins;
      assert.deepStrictEqual(
        pins.pins.map((pin) => [pin.text, pin.scope]),
        [["Ask one question at a time", "shared"]],
      );
      // disko holds its own memories and the one the model placed there, in original date order,
      // with the secret masked; gabread's memory went to a project created for it.
      const diskoEntries = yield* store.timelineEntries(Memory.projectTimelineId(disko));
      assert.strictEqual(diskoEntries.length, 3);
      assert.strictEqual(diskoEntries[0]!.text, LONG.trim());
      assert.isTrue(diskoEntries[1]!.text.startsWith("deploy key "));
      assert.isTrue(diskoEntries[1]!.text.endsWith(" for CI"));
      assert.notInclude(diskoEntries[1]!.text, "sk-ant");
      assert.strictEqual(diskoEntries[2]!.text, "Reads Durant's Story of Civilization");
      assert.isTrue(diskoEntries.every((entry) => entry.originalAt !== null));
      assert.strictEqual(diskoEntries[0]!.originalAt, "2026-11-02T12:00:00.000Z");
      const gabread = yield* store.timelineEntries(
        Memory.projectTimelineId(ProjectId.make("named-gabread")),
      );
      assert.deepStrictEqual(
        gabread.map((entry) => entry.text),
        ["gabread keeps its memory tree"],
      );
      // The long memory was summarized in a batch, without a turn.
      assert.isTrue(prompts.some((prompt) => prompt.includes("Summarize each of these 1 entries")));

      // A second run adds nothing.
      const again = yield* imports.prepare({ path: repo, format: "auto", projectId: null });
      assert.deepInclude(again, { conversations: 0, pins: 0, toPlace: 0, skipped: 5 });
    }).pipe(Effect.scoped, Effect.provide(layer)),
  );
});
