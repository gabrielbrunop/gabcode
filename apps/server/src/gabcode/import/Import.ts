/**
 * Import (DESIGN 3.11). Nothing is logged before the user commits a reviewed prepare, so secrets
 * they chose are never stored. Each source item is imported once, keyed by its content hash.
 * Summaries run in the background in batches: turns never wait for imported entries.
 */
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import type { ProjectId } from "@t3tools/contracts";
import { resolveMemoryModelSelection } from "@t3tools/shared/serverSettings";

import * as ServerConfig from "../../config.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ManagedProjectFolders from "../../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import * as Memory from "../memory/Memory.ts";
import { mask, scanSecrets } from "../memory/Redaction.ts";
import * as MemoryStore from "../memory/Store.ts";
import {
  itemTexts,
  withTexts,
  type ImportEntry,
  type ImportFormat,
  type ImportItem,
  type ProjectRef,
} from "./Converters.ts";
import * as Sources from "./Sources.ts";

/** Memories placed in one model call. */
export const PLACE_BATCH = 40;
/** Times a memory is offered to the model before it goes to Personal. */
const PLACE_TRIES = 3;
/** The project of memories about the owner's life. */
export const PERSONAL = "Personal";
/** How long the background work waits after a failed model call. */
const RETRY_AFTER = Duration.minutes(1);

export class ImportError extends Schema.TaggedError<ImportError>()("ImportError", {
  message: Schema.String,
}) {}

/** A likely secret in an import, for the user to review. */
export interface ImportSecret {
  readonly item: number;
  readonly entry: number;
  readonly start: number;
  readonly end: number;
  readonly label: string;
  /** The text around it, the secret itself shown as `[secret]`. */
  readonly context: string;
}

/** What an import would add; nothing is logged until it is committed. */
export interface ImportPreview {
  readonly importId: string;
  readonly conversations: number;
  readonly entries: number;
  readonly pins: number;
  readonly toPlace: number;
  /** Conversations and memories imported before, which are left out. */
  readonly skipped: number;
  readonly secrets: ReadonlyArray<ImportSecret>;
}

/** A span of an entry to redact before committing; the whole entry when `span` is missing. */
export interface ImportRedaction {
  readonly item: number;
  readonly entry: number;
  readonly span?: readonly [number, number] | undefined;
}

export interface ImportProgress {
  /** Entries imported so far. */
  readonly entries: number;
  /** Imported entries whose summaries are still to be written. */
  readonly toSummarize: number;
  /** Memories waiting for a model to choose their project. */
  readonly toPlace: number;
}

interface Unplaced {
  readonly hash: string;
  readonly source: string;
  readonly note: ImportEntry;
  readonly machine: string | null;
}

export class Import extends Context.Service<
  Import,
  {
    readonly prepare: (input: {
      readonly path: string;
      readonly format: ImportFormat;
      /** The project conversations go to; gabmem chooses projects itself. */
      readonly projectId: string | null;
    }) => Effect.Effect<ImportPreview, ImportError>;
    readonly commit: (input: {
      readonly importId: string;
      readonly redactions: ReadonlyArray<ImportRedaction>;
    }) => Effect.Effect<void, ImportError>;
    readonly progress: Effect.Effect<ImportProgress, ImportError>;
    /** Emits when progress may have changed. */
    readonly changes: Stream.Stream<void>;
  }
>()("t3/gabcode/import/Import") {}

/** Likely secrets in items, with a little text around each. */
export function findSecrets(items: ReadonlyArray<ImportItem>): ReadonlyArray<ImportSecret> {
  const out: Array<ImportSecret> = [];
  for (const [itemIndex, item] of items.entries()) {
    for (const [entryIndex, text] of itemTexts(item).entries()) {
      for (const found of scanSecrets(text)) {
        for (let from = text.indexOf(found.text); from >= 0;) {
          const end = from + found.text.length;
          out.push({
            item: itemIndex,
            entry: entryIndex,
            start: from,
            end,
            label: found.label,
            context:
              `${text.slice(Math.max(0, from - 40), from)}[secret]${text.slice(end, end + 40)}`.replace(
                /\n/gu,
                " ",
              ),
          });
          from = text.indexOf(found.text, end);
        }
      }
    }
  }
  return out;
}

/** Items with the chosen spans, or whole entries, masked. */
export function applyRedactions(
  items: ReadonlyArray<ImportItem>,
  redactions: ReadonlyArray<ImportRedaction>,
): ReadonlyArray<ImportItem> {
  return items.map((item, itemIndex) => {
    const mine = redactions.filter((redaction) => redaction.item === itemIndex);
    if (mine.length === 0) return item;
    const texts = itemTexts(item).map((text, entryIndex) => {
      let out = text;
      for (const redaction of mine.filter((candidate) => candidate.entry === entryIndex)) {
        if (redaction.span === undefined) return mask(text);
        const [start, end] = redaction.span;
        out = out.slice(0, start) + mask(out.slice(start, end)) + out.slice(end);
      }
      return out;
    });
    return withTexts(item, texts);
  });
}

/** The placement task: one `[n] answer` row per memory. */
export function placeTask(input: {
  readonly projects: ReadonlyArray<string>;
  readonly memories: ReadonlyArray<{ readonly text: string; readonly machine: string | null }>;
}): string {
  const projects = input.projects.map((name) => `- ${name}`).join("\n");
  const memories = input.memories
    .map(
      (memory, index) =>
        `[${index + 1}]${memory.machine === null ? "" : ` (machine ${memory.machine})`} ${memory.text.replace(/\n/gu, " ")}`,
    )
    .join("\n");
  return `You sort the user's old memories into the projects of their new memory. Each project's agents see only that project's memories, so a memory placed in the wrong project is lost to the agents that need it.

Projects:
${projects || "(none yet)"}

For each memory below, answer one row in "line", in the form "[n] answer":
- the name of the project the memory is about, exactly as listed;
- "${PERSONAL}" for a fact about the user's life or preferences that belongs to no listed project;
- "pin" for a rule that the agents of every project must follow, such as how the user wants to be addressed.
For a memory marked (machine X), answer "pin" if every agent on that machine needs it, such as a memory limit for builds, and "note" otherwise.

Memories:
${memories}`;
}

/** The answers of a placement reply, by number. */
export function placeAnswers(reply: string): ReadonlyMap<number, string> {
  const answers = new Map<number, string>();
  for (const row of reply.split("\n")) {
    const match = /^\s*[-*]?\s*\[(\d+)\]\s*(.+)$/u.exec(row);
    if (match === null) continue;
    answers.set(Number(match[1]), match[2]!.trim().replace(/^[`"*]+|[`"*]+$/gu, ""));
  }
  return answers;
}

/** Creating a project for a name no project has yet: in the app, a managed folder of its own. */
export class NewProjects extends Context.Service<
  NewProjects,
  { readonly create: (name: string) => Effect.Effect<ProjectId, string> }
>()("t3/gabcode/import/Import/NewProjects") {}

export const layerNewProjects = Layer.effect(
  NewProjects,
  Effect.gen(function* () {
    const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
    return NewProjects.of({
      create: Effect.fn("NewProjects.create")(function* (name: string) {
        const created = yield* folders
          .createNamedProject({ name })
          .pipe(Effect.mapError((cause) => cause.message));
        return created.projectId;
      }),
    });
  }),
);

export const layer = Layer.effect(
  Import,
  Effect.gen(function* () {
    const memory = yield* Memory.Memory;
    const store = yield* MemoryStore.MemoryStore;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const newProjects = yield* NewProjects;
    const settings = yield* ServerSettings.ServerSettingsService;
    const textGeneration = yield* TextGeneration.TextGeneration;
    const serverConfig = yield* ServerConfig.ServerConfig;
    const readSources = yield* Sources.Sources;
    const changes = yield* PubSub.unbounded<void>();
    const wake = yield* Queue.sliding<void>(1);
    const prepared = new Map<string, ReadonlyArray<ImportItem>>();
    let nextImport = 1;
    // Offers of a memory to the model in this run; a restart offers each memory afresh.
    const tries = new Map<string, number>();

    const fail = (message: string) => new ImportError({ message });
    const storeError = (cause: { readonly message: string }) => fail(cause.message);

    const doneHashes = Effect.gen(function* () {
      const records = yield* store.records(["import_done"]);
      return new Set(records.map((record) => (record.payload as { hash: string }).hash));
    });

    /** Memories waiting for placement, oldest first. */
    const waiting = Effect.gen(function* () {
      const records = yield* store.records(["import_unplaced", "import_done"]);
      const done = new Set(
        records
          .filter((record) => record.kind === "import_done")
          .map((record) => (record.payload as { hash: string }).hash),
      );
      const queued = new Map<string, Unplaced>();
      for (const record of records) {
        if (record.kind !== "import_unplaced") continue;
        const unplaced = record.payload as Unplaced;
        if (!done.has(unplaced.hash)) queued.set(unplaced.hash, unplaced);
      }
      return [...queued.values()].toSorted((a, b) => a.note.time - b.note.time);
    });

    const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
    const isoOf = (time: number, fallback: string) =>
      time > 0 ? DateTime.formatIso(DateTime.makeUnsafe(time)) : fallback;

    const markDone = Effect.fn("Import.markDone")(function* (
      hash: string,
      source: string,
      entries: number,
    ) {
      yield* store.appendRecord("import_done", { hash, source, entries }, yield* nowIso);
    });

    /** A project by id, or by name, created with a folder of its own when missing. */
    const resolveProject = Effect.fn("Import.resolveProject")(function* (ref: ProjectRef) {
      const all = yield* projects.list().pipe(Effect.mapError((cause) => fail(String(cause))));
      if (ref.kind === "id") {
        const found = all.find((project) => project.projectId === ref.projectId);
        if (found === undefined) return yield* fail(`Project ${ref.projectId} does not exist.`);
        return found.projectId as string;
      }
      const wanted = ref.name.trim().toLowerCase();
      const found = all.find((project) => project.title.trim().toLowerCase() === wanted);
      if (found !== undefined) return found.projectId as string;
      const created = yield* newProjects
        .create(ref.name.trim())
        .pipe(Effect.mapError((cause) => fail(`Could not create project "${ref.name}": ${cause}`)));
      return created as string;
    });

    const importNote = (projectId: string, hash: string, note: ImportEntry, loggedAt: string) =>
      memory.importBlock({
        projectId,
        drafts: [
          {
            sourceId: `import:${hash}:0`,
            kind: note.kind,
            text: note.text,
            originalAt: isoOf(note.time, loggedAt),
          },
        ],
      });

    const prepare: Import["Service"]["prepare"] = Effect.fn("Import.prepare")(function* (input) {
      const items = yield* readSources
        .read({ path: input.path, format: input.format, projectId: input.projectId })
        .pipe(Effect.mapError((cause) => fail(cause.message)));
      const done = yield* doneHashes.pipe(Effect.mapError(storeError));
      const queued = new Set((yield* waiting.pipe(Effect.mapError(storeError))).map((u) => u.hash));
      const fresh = items.filter((item) => !done.has(item.hash) && !queued.has(item.hash));
      const importId = `import-${nextImport++}`;
      prepared.set(importId, fresh);
      return {
        importId,
        conversations: fresh.filter((item) => item.type === "conversation").length,
        entries: fresh.reduce(
          (sum, item) => sum + (item.type === "conversation" ? item.entries.length : 0),
          0,
        ),
        pins: fresh.filter((item) => item.type === "pin").length,
        toPlace: fresh.filter((item) => item.type === "unplaced").length,
        skipped: items.length - fresh.length,
        secrets: findSecrets(fresh),
      };
    });

    const commit: Import["Service"]["commit"] = Effect.fn("Import.commit")(function* (input) {
      const items = prepared.get(input.importId);
      if (items === undefined)
        return yield* fail("This import was already committed or is no longer prepared.");
      prepared.delete(input.importId);
      const ready = applyRedactions(items, input.redactions);
      const loggedAt = yield* nowIso;
      const done = yield* doneHashes.pipe(Effect.mapError(storeError));
      // Conversations: one block per project, in original date order.
      const blocks = new Map<
        string,
        Array<{
          readonly order: number;
          readonly hash: string;
          readonly entry: ImportEntry;
          readonly index: number;
        }>
      >();
      const marks: Array<{ hash: string; source: string; entries: number }> = [];
      for (const [order, item] of ready.entries()) {
        if (done.has(item.hash)) continue;
        if (item.type === "conversation") {
          const projectId = yield* resolveProject(item.project);
          const block = blocks.get(projectId) ?? [];
          for (const [index, entry] of item.entries.entries())
            block.push({ order, hash: item.hash, entry, index });
          blocks.set(projectId, block);
          marks.push({ hash: item.hash, source: item.source, entries: item.entries.length });
        } else if (item.type === "pin") {
          const scope = item.project === null ? "shared" : yield* resolveProject(item.project);
          yield* memory
            .pinText({ text: item.text, title: item.title, scope })
            .pipe(Effect.mapError((cause) => fail(cause.message)));
          yield* markDone(item.hash, "pin", 0).pipe(Effect.mapError(storeError));
        } else {
          const { type: _type, ...unplaced } = item;
          yield* store
            .appendRecord("import_unplaced", unplaced, loggedAt)
            .pipe(Effect.mapError(storeError));
        }
      }
      for (const [projectId, block] of blocks) {
        block.sort((a, b) => a.entry.time - b.entry.time || a.order - b.order || a.index - b.index);
        yield* memory
          .importBlock({
            projectId,
            drafts: block.map(({ hash, entry, index }) => ({
              sourceId: `import:${hash}:${index}`,
              kind: entry.kind,
              text: entry.text,
              originalAt: isoOf(entry.time, loggedAt),
            })),
          })
          .pipe(Effect.mapError(storeError));
      }
      for (const mark of marks)
        yield* markDone(mark.hash, mark.source, mark.entries).pipe(Effect.mapError(storeError));
      yield* PubSub.publish(changes, undefined);
      yield* Queue.offer(wake, undefined);
    });

    const progress: Import["Service"]["progress"] = Effect.gen(function* () {
      const counts = yield* memory.importedCounts;
      return {
        entries: counts.entries,
        toSummarize: counts.toSummarize,
        toPlace: (yield* waiting).length,
      };
    }).pipe(Effect.mapError(storeError));

    /** One placement call over the oldest waiting memories; false when none wait. */
    const placeBatch = Effect.gen(function* () {
      const batch = (yield* waiting).slice(0, PLACE_BATCH);
      if (batch.length === 0) return false;
      const names = (yield* projects
        .list()
        .pipe(Effect.mapError((cause) => fail(String(cause))))).map((project) => project.title);
      const { settings: current } = yield* settings.getSettings.pipe(
        Effect.map((value) => ({ settings: value })),
        Effect.mapError((cause) => fail(cause.message)),
      );
      const reply = yield* textGeneration
        .generateMemoryLine({
          cwd: serverConfig.cwd,
          modelSelection: resolveMemoryModelSelection(current),
          prompt: placeTask({
            projects: names.includes(PERSONAL) ? names : [...names, PERSONAL],
            memories: batch.map((unplaced) => ({
              text: unplaced.note.text,
              machine: unplaced.machine,
            })),
          }),
        })
        .pipe(Effect.mapError((cause) => fail(cause.message)));
      const answers = placeAnswers(reply.line);
      const loggedAt = yield* nowIso;
      for (const [index, unplaced] of batch.entries()) {
        const answer = answers.get(index + 1);
        const offered = (tries.get(unplaced.hash) ?? 0) + 1;
        tries.set(unplaced.hash, offered);
        if (answer === undefined && offered < PLACE_TRIES) continue;
        const pin = answer?.toLowerCase() === "pin";
        const target =
          unplaced.machine ??
          (answer === undefined || pin
            ? PERSONAL
            : (names.find((name) => name.toLowerCase() === answer.toLowerCase()) ?? PERSONAL));
        const projectId = yield* resolveProject({ kind: "name", name: target });
        const [seq] = yield* importNote(projectId, unplaced.hash, unplaced.note, loggedAt).pipe(
          Effect.mapError(storeError),
        );
        // Offered, not made: the user answers it like any other suggestion (DESIGN 3.9). The note
        // keeps the memory either way.
        if (pin && seq !== undefined)
          yield* memory
            .suggestImportedPin({ seq, text: unplaced.note.text })
            .pipe(Effect.mapError(storeError));
        yield* markDone(unplaced.hash, unplaced.source, 1).pipe(Effect.mapError(storeError));
      }
      return true;
    }).pipe(Effect.mapError((cause) => (cause._tag === "ImportError" ? cause : storeError(cause))));

    /** One batch of summaries for the first project with imported entries to summarize. */
    const summarizeBatch = Effect.gen(function* () {
      const counts = yield* memory.importedCounts.pipe(Effect.mapError(storeError));
      const projectId = counts.projects[0];
      if (projectId === undefined) return false;
      const written = yield* memory
        .summarizeImported(projectId)
        .pipe(Effect.mapError((cause) => fail(cause.message)));
      if (written === 0) return yield* fail("The compactor wrote none of the batch's lines.");
      return true;
    });

    // The background work: one placement batch and one summary batch at a time; a failed call
    // waits a minute, and an idle loop waits for the next commit.
    const step = (work: Effect.Effect<boolean, ImportError>, label: string) =>
      work.pipe(
        Effect.tap((did) => (did ? PubSub.publish(changes, undefined) : Effect.void)),
        Effect.catch((cause) =>
          Effect.logWarning(`Import ${label} failed; trying again in a minute.`, {
            message: cause.message,
          }).pipe(Effect.andThen(Effect.sleep(RETRY_AFTER)), Effect.as(true)),
        ),
      );
    yield* Effect.gen(function* () {
      for (;;) {
        const placed = yield* step(placeBatch, "placement");
        const summarized = yield* step(summarizeBatch, "summaries");
        if (!placed && !summarized) yield* Queue.take(wake);
      }
    }).pipe(Effect.forkScoped);

    return Import.of({
      prepare,
      commit,
      progress,
      changes: Stream.fromPubSub(changes),
    });
  }),
);
