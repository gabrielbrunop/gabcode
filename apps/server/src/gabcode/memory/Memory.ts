import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  isProviderNativeSubagentThread,
  type ChatAttachment,
  type EnvironmentId,
  type ModelSelection,
  type OrchestrationV2LinkedSender,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import type { MemoryPinEdit } from "@t3tools/provider-core/server/textGeneration";
import * as Clock from "effect/Clock";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveMemoryModelSelection } from "@t3tools/shared/serverSettings";
import * as Option from "effect/Option";
import * as Random from "effect/Random";

// oxlint-disable-next-line effecttsgo/node-builtin-import -- deleting a redacted attachment's files.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- comparing a project folder with the scratch root.
import * as NodePath from "node:path";
import {
  attachmentRelativePath,
  resolveAttachmentPath,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import { scratchFolderRoot } from "../../project/ManagedProjectFolders.ts";
import * as ServerSettings from "../../serverSettings.ts";

import * as TextGeneration from "../../textGeneration/TextGeneration.ts";
import {
  batchLines,
  cleanLine,
  entryBatchTask,
  entryTask,
  IMPORT_BATCH,
  mergeTask,
  RULER_TRIES,
  tooLongTask,
} from "./Compaction.ts";
import {
  entriesOfTurnItem,
  isSettledTurnItem,
  type EntryDraft,
  type StoredAttachmentInfo,
} from "./Entries.ts";
import {
  agentInstructions,
  MAIN_SESSION_NOTE,
  OWN_SESSION_NOTE,
  WORKER_NOTE,
} from "./Instructions.ts";
import { foldWorkers, isRunning, type WorkerEvent } from "../workers/WorkerFold.ts";
import {
  byteLength,
  fitsOneLine,
  lineId,
  lineTexts,
  NODE,
  nodeKey,
  renderLine,
  type LineEntry,
} from "./Lines.ts";
import {
  foldPins,
  isLiveUserEntry,
  nextPinId,
  PIN_SUGGESTION_TASK,
  pinState,
  pinsForSuggestions,
  pinsInSight,
  pinTitle,
  renderPins,
  type Pin,
  type PinEvent,
  type PinFold,
  type PinScope,
  type PinState,
  type PinSuggestion,
} from "./Pins.ts";
import { recentStart, renderRecent } from "./Recent.ts";
import { HOME_TOOL, type HomeEntry, type HomeOp, HomeResult } from "./Home.ts";
import { attachmentLine, extractText, storeAttachment } from "./Attachments.ts";
import { entrySecrets, mask, scanSecrets } from "./Redaction.ts";
import {
  MemoryStore,
  type MemoryEntry,
  type MemoryStoreError,
  type NodeRecord,
  type ViewKind,
} from "./Store.ts";
import {
  childrenOf,
  lineEnd,
  lineSpan,
  missingParents,
  parentOf,
  replay,
  settle,
  stepMatters,
  type ViewBudget,
  type ViewLine,
  type ViewState,
} from "./View.ts";
/** The compaction view's budget (CVIEW, CVIEW_LOW). */
const CVIEW_BUDGET: ViewBudget = { high: 32_000, low: 16_000 };
/** Parallel compactor calls, shared by all sessions (JOBS). */
const JOBS = 8;
/** One page of a long entry returned by zoom (PAGE). */
const PAGE = 8_000;
const SEARCH_LIMIT = 40;
/** Search paths shown in full under one view line; older matches there are listed by id only. */
const SEARCH_FULL_PATHS = 3;

/**
 * What a session is to its project (DESIGN 4.2–4.3). The main thread writes the project's timeline;
 * every other thread of the project is a worker that starts from a copy of it; a scratch thread
 * or a provider's own subagent keeps a timeline of its own.
 */
export type SessionRole = "main" | "worker" | "own";

export type NoteTarget =
  | { readonly kind: "session"; readonly threadId: ThreadId }
  | { readonly kind: "project"; readonly projectId: string };

/** Who runs a session's compactions: its project, its folder and the compactor's model. */
export interface MemorySession {
  readonly threadId: ThreadId;
  readonly role: SessionRole;
  readonly timelineId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly cwd: string;
  readonly modelSelection: ModelSelection;
  /** VIEW and VIEW_LOW, from the settings. */
  readonly viewBudget: ViewBudget;
  /** The project's RECENT. */
  readonly recentBytes: number;
  /** Set for a worker whose project chat is on a linked machine, which keeps its memory. */
  readonly home?: MemoryHome | undefined;
}

export interface MemoryHome {
  readonly environmentId: EnvironmentId;
  /** The thread there that delegated the worker: its project chat. */
  readonly parentThreadId: ThreadId;
  readonly workerTitle: string;
}

export type RedactionTarget =
  | { readonly kind: "entry"; readonly seq: number }
  | { readonly kind: "span"; readonly seq: number; readonly start: number; readonly end: number }
  | { readonly kind: "session"; readonly threadId: string };

interface SecretRecord {
  readonly id: string;
  readonly seq: number;
  readonly start: number;
  readonly end: number;
  readonly label: string;
  readonly sessionId: string;
  /** Found in an attachment's extracted text rather than in the entry. */
  readonly attachment?: boolean;
}

export interface MemoryContext {
  /** Everything before the new messages: instructions, view, meter and recent window. */
  readonly text: string;
  readonly viewBytes: number;
  readonly recentBytes: number;
}

export class MemoryError extends Schema.TaggedError<MemoryError>()("MemoryError", {
  message: Schema.String,
}) {}

export class Memory extends Context.Service<
  Memory,
  {
    /** Logs the session's settled turn items. */
    readonly ingest: (threadId: ThreadId) => Effect.Effect<void, MemoryStoreError | MemoryError>;
    /**
     * Logs what is new, writes every level-0 line the view needs, settles the view, and returns
     * the context that goes before the new message. Merges go on in the background.
     */
    readonly prepareTurn: (
      threadId: ThreadId,
      newMessageId: string | null,
    ) => Effect.Effect<MemoryContext, MemoryStoreError | MemoryError>;
    /** A line of the caller's memory, or of another project's when `project` names one. */
    readonly zoom: (input: {
      readonly threadId: ThreadId;
      readonly id: string;
      readonly page?: number | undefined;
      readonly project?: string | undefined;
    }) => Effect.Effect<string, MemoryStoreError | MemoryError>;
    readonly search: (input: {
      readonly threadId: ThreadId;
      readonly query: string;
      readonly project?: string | undefined;
    }) => Effect.Effect<string, MemoryStoreError | MemoryError>;
    /** A project by its name, with its main session when it has one (DESIGN 4.7). */
    readonly projectNamed: (name: string) => Effect.Effect<
      {
        readonly projectId: string;
        readonly title: string;
        readonly mainThreadId: string | undefined;
      },
      MemoryStoreError | MemoryError
    >;
    readonly date: (input: {
      readonly threadId: ThreadId;
      readonly seq: number;
    }) => Effect.Effect<string, MemoryStoreError | MemoryError>;
    readonly rebuild: (input: {
      readonly threadId: ThreadId;
      readonly id: string;
      readonly reason: string;
    }) => Effect.Effect<string, MemoryStoreError | MemoryError>;
    /** Every pin with its state, and the suggestions waiting for the user. */
    readonly pins: Effect.Effect<
      {
        readonly pins: ReadonlyArray<Pin & { readonly state: PinState | "removed" }>;
        readonly suggestions: ReadonlyArray<PinSuggestion>;
      },
      MemoryStoreError
    >;
    /** Emits after every change the user sees: pins, suggestions, secrets, redactions. */
    readonly changes: Stream.Stream<void>;
    readonly answerSuggestion: (input: {
      readonly suggestionId: string;
      readonly accept: boolean;
      readonly text?: string | undefined;
      readonly title?: string | undefined;
      readonly scope?: PinScope | undefined;
    }) => Effect.Effect<void, MemoryStoreError | MemoryError>;
    readonly pinText: (input: {
      readonly text: string;
      readonly title?: string | undefined;
      readonly scope: PinScope;
      readonly sourceSeq?: number | undefined;
    }) => Effect.Effect<void, MemoryStoreError | MemoryError>;
    /** Pins a message of a session, in the user's words. */
    readonly pinMessage: (input: {
      readonly threadId: ThreadId;
      readonly messageId: string;
      readonly text?: string | undefined;
      readonly title?: string | undefined;
      readonly scope: "shared" | "project";
    }) => Effect.Effect<void, MemoryStoreError | MemoryError>;
    readonly setPinRemoved: (input: {
      readonly pinId: string;
      readonly removed: boolean;
    }) => Effect.Effect<void, MemoryStoreError | MemoryError>;
    /** Removes text from memory everywhere it is kept (DESIGN 3.8). Only the user calls this. */
    readonly redact: (input: {
      readonly target: RedactionTarget;
      readonly reason?: string | undefined;
    }) => Effect.Effect<void, MemoryStoreError>;
    readonly redactSecret: (
      secretId: string,
    ) => Effect.Effect<void, MemoryStoreError | MemoryError>;
    readonly keepSecret: (secretId: string) => Effect.Effect<void, MemoryStoreError>;
    /** Redacts every entry logged from a message. */
    readonly redactMessage: (input: {
      readonly threadId: ThreadId;
      readonly messageId: string;
    }) => Effect.Effect<void, MemoryStoreError | MemoryError>;
    /** Likely secrets the user has not answered. */
    readonly secrets: Effect.Effect<
      ReadonlyArray<{
        readonly id: string;
        readonly seq: number;
        readonly sessionId: string;
        readonly label: string;
        readonly preview: string;
      }>,
      MemoryStoreError
    >;
    /**
     * Adds what another session sent to a timeline, starting no turn (DESIGN 4.4, 4.7): a worker's
     * report or question to its project, or a message to a main session.
     */
    readonly note: (input: {
      readonly to: NoteTarget;
      /** The session that sent it; none for a notice of the engine's own. */
      readonly from?: ThreadId | undefined;
      readonly sourceId: string;
      readonly text: string;
    }) => Effect.Effect<void, MemoryStoreError | MemoryError>;
    /**
     * Called when runs of a thread were rolled back: a main session's project gets a new branch
     * without them, and the old branch stays readable (DESIGN 4.8).
     */
    readonly rewound: (threadId: ThreadId) => Effect.Effect<void, MemoryStoreError | MemoryError>;
    /**
     * Makes a thread its project's main session when the project has none and the thread has no
     * role yet: for the thread the server opens for the user, which it creates itself.
     */
    readonly adoptAsMain: (
      threadId: ThreadId,
    ) => Effect.Effect<void, MemoryStoreError | MemoryError>;
    /** The project chat memory has recorded for a project, if any. */
    readonly chatOf: (
      projectId: ProjectId,
    ) => Effect.Effect<ThreadId | undefined, MemoryStoreError>;
    /** What a session is to its project, deciding it on first use. */
    readonly roleOf: (
      threadId: ThreadId,
    ) => Effect.Effect<SessionRole, MemoryStoreError | MemoryError>;
    /**
     * Adds an import to a project's timeline as one block, after what is there, keeping each
     * entry's original date (DESIGN 3.11). Entries logged before are skipped. Returns the seqs of
     * the entries, in order.
     */
    readonly importBlock: (input: {
      readonly projectId: string;
      readonly drafts: ReadonlyArray<EntryDraft & { readonly originalAt: string }>;
    }) => Effect.Effect<ReadonlyArray<number>, MemoryStoreError>;
    /** Offers an imported memory as a shared pin; the user answers it like any suggestion. */
    readonly suggestImportedPin: (input: {
      readonly seq: number;
      readonly text: string;
    }) => Effect.Effect<void, MemoryStoreError>;
    /**
     * Writes the level-0 lines of up to IMPORT_BATCH imported entries of a project in one model
     * call, then merges in the background. Returns how many were written.
     */
    readonly summarizeImported: (
      projectId: string,
    ) => Effect.Effect<number, MemoryStoreError | MemoryError>;
    /** Imported entries, and those of them whose line is still to be written. */
    readonly importedCounts: Effect.Effect<
      {
        readonly entries: number;
        readonly toSummarize: number;
        readonly projects: ReadonlyArray<string>;
      },
      MemoryStoreError
    >;
    /** Records that an agent followed these pins; returns the ids that are not pins. */
    readonly pinsUsed: (input: {
      readonly threadId: ThreadId;
      readonly ids: ReadonlyArray<string>;
    }) => Effect.Effect<ReadonlyArray<string>, MemoryStoreError | MemoryError>;
    /**
     * Serves a worker that runs on a linked machine from this machine's memory, where its project
     * chat is (Home.ts). Its timeline starts as a copy of the project chat's, as a worker's here does.
     */
    readonly serveHome: (input: {
      readonly worker: OrchestrationV2LinkedSender;
      readonly parentThreadId: ThreadId;
      readonly op: HomeOp;
    }) => Effect.Effect<HomeResult, MemoryStoreError | MemoryError>;
  }
>()("t3/gabcode/memory/Memory") {}

/** The parsed form of `#12` or `#12+8`. */
export function parseLineId(id: string): { readonly seq: number; readonly n: number } | undefined {
  const match = /^#?(\d+)(?:\+(\d+))?$/u.exec(id.trim());
  if (match === null) return undefined;
  const n = match[2] === undefined ? 1 : Number(match[2]);
  if (!Number.isSafeInteger(n) || n < 1 || (n & (n - 1)) !== 0) return undefined;
  return { seq: Number(match[1]), n };
}

/** The store copy keeps the original's extension, so tools can tell what it is. */
const extensionFor = (attachment: ChatAttachment): string => {
  const relative = attachmentRelativePath(attachment) ?? "";
  const dot = relative.lastIndexOf(".");
  return dot < 0 ? "" : relative.slice(dot);
};

const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

export const projectTimelineId = (projectId: string): string => `project:${projectId}`;

const make = Effect.gen(function* () {
  const store = yield* MemoryStore;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const textGeneration = yield* TextGeneration.TextGeneration;
  // Batch records of one timeline must be written by one fiber at a time.
  const settleLock = yield* Semaphore.make(1);
  const jobs = yield* Semaphore.make(JOBS);
  // Entries and node records are only appended, and this server is their one writer, so what was
  // read once stays true: each turn reads only what is new.
  const entryCache = new Map<string, Array<MemoryEntry>>();
  const nodeCache = new Map<string, NodeRecord | null>();

  const loadEntries = Effect.fn("Memory.loadEntries")(function* (timelineId: string) {
    const cached = entryCache.get(timelineId) ?? [];
    const fresh = yield* store.timelineEntries(timelineId, cached.length);
    const all = fresh.length === 0 ? cached : [...cached, ...fresh];
    entryCache.set(timelineId, all);
    return all as ReadonlyArray<MemoryEntry>;
  });

  /** Every node of a timeline's tree that has a record, loading only keys not seen before. */
  const loadNodes = Effect.fn("Memory.loadNodes")(function* (entries: ReadonlyArray<MemoryEntry>) {
    const unseen = treeKeys(entries).filter((key) => !nodeCache.has(key));
    if (unseen.length > 0) {
      const found = yield* store.nodes(unseen);
      for (const key of unseen) nodeCache.set(key, found.get(key) ?? null);
    }
    return nodeView;
  });
  const nodeView: ReadonlyMap<string, NodeRecord> = {
    get: (key: string) => nodeCache.get(key) ?? undefined,
    has: (key: string) => (nodeCache.get(key) ?? null) !== null,
  } as ReadonlyMap<string, NodeRecord>;

  const recordNode = Effect.fn("Memory.recordNode")(function* (record: NodeRecord) {
    yield* store.appendNode(record, yield* nowIso);
    nodeCache.set(record.key, record);
  });

  // A thread's place never changes once decided, and deciding it may record the project's main
  // thread or fork a worker's timeline, so it is decided once, one thread at a time.
  const places = new Map<
    ThreadId,
    { readonly role: SessionRole; readonly timelineId: string; readonly home?: MemoryHome }
  >();
  const placeLock = yield* Semaphore.make(1);
  const environment = yield* Effect.serviceOption(ServerEnvironment.ServerEnvironment);
  const peer = yield* Effect.serviceOption(PeerMcpClient.PeerMcpClient);
  const placeOf = (
    thread: NonNullable<Effect.Success<ReturnType<typeof projectionStore.findThread>>>,
  ) => {
    const known = places.get(thread.id);
    if (known !== undefined) return Effect.succeed(known);
    return placeLock.withPermits(1)(
      Effect.gen(function* () {
        const again = places.get(thread.id);
        if (again !== undefined) return again;
        // A worker delegated from a linked machine belongs to the project there, which keeps its
        // memory; what it logs here only waits to be sent there.
        const from = thread.delegatedFrom ?? undefined;
        if (
          from !== undefined &&
          Option.isSome(environment) &&
          from.environmentId !== (yield* environment.value.getEnvironmentId)
        ) {
          const remote = {
            role: "worker" as const,
            timelineId: `remote:${thread.id}`,
            home: {
              environmentId: from.environmentId,
              parentThreadId: from.threadId,
              workerTitle: thread.title,
            },
          };
          places.set(thread.id, remote);
          return remote;
        }
        // Each scratch thread is a conversation of its own, though they share one project.
        const project = Option.getOrUndefined(
          yield* projects.get(thread.projectId, { includeDeleted: true }),
        );
        const scratch =
          project !== undefined &&
          NodePath.resolve(project.workspaceRoot) ===
            scratchFolderRoot(serverConfig.baseDir, NodePath);
        const place = yield* scratch || isProviderNativeSubagentThread(thread)
          ? Effect.succeed({ role: "own" as const, timelineId: `thread:${thread.id}` })
          : Effect.gen(function* () {
              const timeline = projectTimelineId(thread.projectId);
              const main = yield* store.mainThread(timeline);
              const userStarted =
                thread.lineage.parentThreadId === null &&
                thread.delegatedFrom == null &&
                thread.createdBy === "user";
              if (main === thread.id || (main === undefined && userStarted)) {
                if (main === undefined) {
                  yield* store.setMainThread({
                    projectTimelineId: timeline,
                    threadId: thread.id,
                    recordedAt: yield* nowIso,
                  });
                }
                return {
                  role: "main" as const,
                  timelineId: yield* store.currentBranch(timeline),
                };
              }
              const timelineId = `worker:${thread.id}`;
              yield* store.forkTimeline({
                source: yield* store.currentBranch(timeline),
                target: timelineId,
                recordedAt: yield* nowIso,
              });
              return { role: "worker" as const, timelineId };
            });
        places.set(thread.id, place);
        return place;
      }),
    );
  };

  /** Where a session's compactions run and with which model: its project's text generation model. */
  const sessionOf = Effect.fn("Memory.sessionOf")(
    function* (threadId: ThreadId) {
      const thread = yield* projectionStore.findThread(threadId);
      if (thread === null)
        return yield* new MemoryError({ message: `Session ${threadId} does not exist.` });
      const place = yield* placeOf(thread);
      const project = Option.getOrUndefined(
        yield* projects.get(thread.projectId, { includeDeleted: true }),
      );
      const { settings } = resolveProjectSettings(
        yield* serverSettings.getSettings,
        thread.projectId,
      );
      return {
        threadId,
        role: place.role,
        timelineId: place.timelineId,
        projectId: thread.projectId,
        projectName: project?.title ?? thread.title,
        cwd: thread.worktreePath ?? project?.workspaceRoot ?? serverConfig.cwd,
        modelSelection: resolveMemoryModelSelection(settings),
        viewBudget: {
          high: settings.memoryViewBytes,
          low: Math.floor(settings.memoryViewBytes / 2),
        },
        recentBytes: settings.memoryRecentBytes,
        ...("home" in place && place.home !== undefined ? { home: place.home } : {}),
      } satisfies MemorySession;
    },
    (effect, threadId) =>
      effect.pipe(
        Effect.mapError((cause) =>
          cause._tag === "MemoryError"
            ? cause
            : new MemoryError({ message: `Could not read session ${threadId}: ${cause.message}` }),
        ),
      ),
  );

  const ingest = Effect.fn("Memory.ingest")(function* (session: MemorySession) {
    const threadId = session.threadId;
    const items = yield* store.pendingTurnItems(threadId);
    const settled = items.filter(isSettledTurnItem);
    if (settled.length === 0) return;
    const stored = new Map<string, StoredAttachmentInfo>();
    const attached: Array<ChatAttachment> = [];
    for (const item of settled) {
      if (item.type !== "user_message") continue;
      for (const attachment of item.attachments) {
        const source = resolveAttachmentPath({
          attachmentsDir: serverConfig.attachmentsDir,
          attachment,
        });
        if (source === null) continue;
        const copy = yield* storeAttachment(
          source,
          attachmentStoreDir,
          extensionFor(attachment),
        ).pipe(Effect.option);
        if (Option.isSome(copy)) {
          stored.set(attachment.id, copy.value);
          attached.push(attachment);
        }
      }
    }
    yield* store.appendEntries({
      sessionId: threadId,
      timelineId: session.timelineId,
      loggedAt: yield* nowIso,
      drafts: settled.flatMap((item) => entriesOfTurnItem(item, stored)),
    });
    yield* scanNewEntries;
    if (attached.length > 0) yield* readAttachments(threadId, attached, stored);
  });

  const attachmentStoreDir = `${serverConfig.stateDir}/memory/attachments`;
  const documentText = yield* Effect.serviceOption(DocumentText.DocumentText);

  /**
   * Reads attachments for text in the background and writes their mechanical lines. Recognition
   * of an image takes seconds, so turns do not wait for it (DESIGN 3.12).
   */
  const readAttachments = (
    threadId: ThreadId,
    attachments: ReadonlyArray<ChatAttachment>,
    stored: ReadonlyMap<string, StoredAttachmentInfo>,
  ) =>
    Effect.forEach(
      attachments,
      (attachment) =>
        Effect.gen(function* () {
          const copy = stored.get(attachment.id)!;
          const items = yield* store.turnItemIdForAttachment(threadId, attachment.id);
          const [entry] = yield* store.entriesFromSources(
            items.map((id) => `${id}:file:${attachment.id}`),
          );
          if (entry === undefined) return;
          const done = yield* store.records(["attachment_text"]);
          if (done.some((row) => (row.payload as { seq: number }).seq === entry.seq)) return;
          const extracted = yield* extractText(attachment, copy.path, (path) =>
            Option.isSome(documentText) ? documentText.value.ensure(path) : Effect.undefined,
          );
          const at = yield* nowIso;
          yield* store.appendRecord(
            "attachment_text",
            { seq: entry.seq, hash: copy.hash, text: extracted.text, pages: extracted.pages },
            at,
          );
          yield* recordNode({
            key: `e${entry.seq}`,
            first: entry.seq,
            n: 1,
            last: entry.seq,
            text: attachmentLine(attachment, extracted),
            model: null,
          });
          let index = 0;
          for (const found of scanSecrets(extracted.text)) {
            index += 1;
            yield* store.appendRecord(
              "secret",
              {
                id: `x${entry.seq}-a${index}`,
                seq: entry.seq,
                start: -1,
                end: -1,
                label: `${found.label} in ${attachment.name}`,
                sessionId: entry.sessionId,
                attachment: true,
              },
              at,
            );
          }
          if (index > 0) yield* PubSub.publish(changes, undefined);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Memory could not read an attachment.", {
              name: attachment.name,
              cause,
            }),
          ),
        ),
      { concurrency: 2, discard: true },
    ).pipe(Effect.forkDetach, Effect.asVoid);

  // Secret scanning (DESIGN 3.8) reads each entry once, in log order, across all sessions.
  const scanLock = yield* Semaphore.make(1);
  const scanNewEntries = scanLock.withPermits(1)(
    Effect.gen(function* () {
      const marks = yield* store.records(["secrets_scanned"]);
      const upTo = marks.reduce(
        (max, mark) => Math.max(max, (mark.payload as { upTo: number }).upTo),
        0,
      );
      const fresh = yield* store.entriesAfter(upTo);
      if (fresh.length === 0) return;
      const at = yield* nowIso;
      for (const entry of fresh) {
        // An import's secrets were reviewed before it was logged (DESIGN 3.11).
        if (entry.originalAt !== null) continue;
        let index = 0;
        for (const found of scanSecrets(entry.text)) {
          // Offsets only: a suspicion record must not hold the secret it points at.
          let from = 0;
          for (;;) {
            const start = entry.text.indexOf(found.text, from);
            if (start < 0) break;
            index += 1;
            yield* store.appendRecord(
              "secret",
              {
                id: `x${entry.seq}-${index}`,
                seq: entry.seq,
                start,
                end: start + found.text.length,
                label: found.label,
                sessionId: entry.sessionId,
              },
              at,
            );
            from = start + found.text.length;
          }
        }
      }
      yield* store.appendRecord("secrets_scanned", { upTo: fresh.at(-1)!.seq }, at);
      yield* PubSub.publish(changes, undefined);
    }),
  );

  const viewState = (timelineId: string, kind: ViewKind, count: number) =>
    store.batches(timelineId, kind).pipe(Effect.map((steps) => replay(count, steps)));

  /** Writes one line with the compactor's model, retrying with the cut marked when it is long. */
  const writeLine = (session: MemorySession, task: string) =>
    jobs.withPermits(1)(
      Effect.gen(function* () {
        let prompt = task;
        let best: string | undefined;
        let pins: ReadonlyArray<MemoryPinEdit> = [];
        for (let attempt = 0; attempt < RULER_TRIES; attempt += 1) {
          const result = yield* textGeneration.generateMemoryLine({
            cwd: session.cwd,
            prompt,
            modelSelection: session.modelSelection,
          });
          // The first answer read the message fresh; retries only shorten the line.
          if (attempt === 0) pins = result.pins ?? [];
          const line = cleanLine(result.line);
          if (best === undefined || byteLength(line) < byteLength(best)) best = line;
          if (byteLength(line) <= NODE) return { line, pins };
          prompt = tooLongTask(task, line);
        }
        return { line: best!, pins };
      }),
    );

  // Pin changes are read-modify-write over the fold, so they take turns.
  const pinLock = yield* Semaphore.make(1);
  const changes = yield* PubSub.unbounded<void>();
  const appendPinEvents = (events: ReadonlyArray<PinEvent>) =>
    Effect.forEach(events, store.appendPinEvent, { discard: true }).pipe(
      Effect.andThen(PubSub.publish(changes, undefined)),
    );
  const nowMs = Clock.currentTimeMillis;

  /** Records what the compactor suggested for a live user message, and that it was read. */
  const recordPinSuggestions = (
    session: MemorySession,
    entry: MemoryEntry,
    edits: ReadonlyArray<MemoryPinEdit>,
  ) =>
    pinLock.withPermits(1)(
      Effect.gen(function* () {
        const fold = foldPins(yield* store.pinEvents);
        const at = yield* nowMs;
        const events: Array<PinEvent> = [];
        for (const [index, edit] of edits.entries()) {
          const known = edit.pin !== undefined && fold.pins.get(edit.pin)?.removed === false;
          if (edit.edit === "restate") {
            if (known) events.push({ type: "used", pinId: edit.pin!, at });
            continue;
          }
          if (edit.edit !== "add" && !known) continue;
          if (edit.edit !== "remove" && (edit.text ?? "").trim() === "") continue;
          events.push({
            type: "suggested",
            suggestionId: `s${entry.seq}-${index + 1}`,
            edit: edit.edit,
            pinId: edit.edit === "add" ? null : edit.pin!,
            text: edit.text?.trim() ?? null,
            title: edit.title?.trim() ?? null,
            scope: edit.scope === "shared" ? "shared" : session.projectId,
            sourceSeq: entry.seq,
            at,
          });
        }
        events.push({ type: "checked", sourceSeq: entry.seq, at });
        yield* appendPinEvents(events);
      }),
    );

  const context = Effect.fn("Memory.context")(function* (session: MemorySession) {
    const timelineId = session.timelineId;
    const entries = yield* loadEntries(timelineId);
    const view = yield* viewState(timelineId, "view", entries.length);
    const nodes = yield* loadNodes(entries);
    return { timelineId, entries, view, nodes };
  });

  /** The compaction view's lines that end before `position`: context for a compaction there. */
  const compactionContext = (
    entries: ReadonlyArray<MemoryEntry>,
    cview: ViewState,
    texts: ReturnType<typeof lineTexts>,
    position: number,
  ) =>
    cview.lines
      .filter((line) => lineEnd(line) <= position)
      .map((line) => renderLine(entries, texts, line));

  /** Writes the level-0 line of every long entry that has none. */
  const writeEntryLines = Effect.fn("Memory.writeEntryLines")(function* (
    session: MemorySession,
    entries: ReadonlyArray<MemoryEntry>,
    nodes: ReadonlyMap<string, { readonly text: string }>,
    cview: ViewState,
  ) {
    const texts = lineTexts(entries, nodes);
    // Imported entries are summarized in batches in the background; turns never wait for them.
    const missing = entries.flatMap((entry, index) =>
      entry.originalAt !== null ||
      fitsOneLine(entry) ||
      nodes.has(nodeKey(entries, { first: index, level: 0 }))
        ? []
        : [index],
    );
    const instructions = agentInstructions(session.projectName);
    const pinFold = foldPins(yield* store.pinEvents);
    yield* Effect.forEach(
      missing,
      (index) =>
        Effect.gen(function* () {
          const entry = entries[index]!;
          const line: ViewLine = { first: index, level: 0 };
          const suggestPins = isLiveUserEntry(entry) && !pinFold.checked.has(entry.seq);
          const task = entryTask({
            instructions,
            contextLines: compactionContext(entries, cview, texts, index),
            entryId: lineId(entries, line),
            kind: entry.kind,
            text: entry.text,
          });
          const { line: text, pins } = yield* writeLine(
            session,
            suggestPins
              ? `${task}\n\n${pinsForSuggestions(pinFold, session.projectId)}\n\n${PIN_SUGGESTION_TASK}`
              : task,
          );
          if (suggestPins) yield* recordPinSuggestions(session, entry, pins);
          yield* recordNode({
            key: nodeKey(entries, line),
            first: entry.seq,
            n: 1,
            last: entry.seq,
            text,
            model: session.modelSelection.model,
          });
        }).pipe(
          // A failed line stays unsummarized and is tried again at the next turn.
          Effect.catchCause((cause) =>
            Effect.logWarning("Memory could not summarize an entry.", {
              seq: entries[index]!.seq,
              cause,
            }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
  });

  /** Writes the parent of every sibling pair whose children are written and it is not. */
  const writeMerges = Effect.fn("Memory.writeMerges")(function* (
    session: MemorySession,
    entries: ReadonlyArray<MemoryEntry>,
    view: ViewState,
    nodes: ReadonlyMap<string, { readonly text: string }>,
    cview: ViewState,
  ) {
    const texts = lineTexts(entries, nodes);
    const instructions = agentInstructions(session.projectName);
    const parents = missingParents(view, (line) => texts.text(line) !== undefined).filter(
      (parent) => childrenOf(parent).every((child) => texts.text(child) !== undefined),
    );
    let written = 0;
    yield* Effect.forEach(
      parents,
      (parent) =>
        Effect.gen(function* () {
          const [left, right] = childrenOf(parent);
          const { line: text } = yield* writeLine(
            session,
            mergeTask({
              instructions,
              contextLines: compactionContext(entries, cview, texts, parent.first),
              lineId: lineId(entries, parent),
              left: renderLine(entries, texts, left),
              right: renderLine(entries, texts, right),
            }),
          );
          yield* recordNode({
            key: nodeKey(entries, parent),
            first: entries[parent.first]!.seq,
            n: lineSpan(parent),
            last: entries[lineEnd(parent) - 1]!.seq,
            text,
            model: session.modelSelection.model,
          });
          written += 1;
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Memory could not merge two lines.", { first: parent.first, cause }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
    return written;
  });

  /** Runs the batch rule of one of a timeline's views and records what it changed. */
  const settleView = (
    timelineId: string,
    kind: ViewKind,
    budget: ViewBudget,
    entries: ReadonlyArray<MemoryEntry>,
    nodes: ReadonlyMap<string, { readonly text: string }>,
  ) =>
    settleLock.withPermits(1)(
      Effect.gen(function* () {
        // Read again under the lock: another fiber may have settled since.
        let state = yield* viewState(timelineId, kind, entries.length);
        const texts = lineTexts(entries, nodes);
        const sizes = {
          size: (line: ViewLine) => byteLength(renderLine(entries, texts, line)) + 1,
          built: (line: ViewLine) => texts.text(line) !== undefined,
        };
        const settled = settle(state, budget, sizes);
        if (stepMatters(state, settled.step)) {
          yield* store.appendBatch({
            timelineId,
            view: kind,
            step: settled.step,
            recordedAt: yield* nowIso,
          });
        }
        state = settled.state;
        return state;
      }),
    );

  /**
   * Reads short live user messages for pin edits. They need no summary, so the turn does not
   * wait; an accepted pin takes effect at the next turn anyway (DESIGN 3.9).
   */
  const suggestPinsForShortMessages = Effect.fn("Memory.suggestPinsForShortMessages")(function* (
    session: MemorySession,
    entries: ReadonlyArray<MemoryEntry>,
  ) {
    const fold = foldPins(yield* store.pinEvents);
    const unread = entries.flatMap((entry, index) =>
      isLiveUserEntry(entry) && fitsOneLine(entry) && !fold.checked.has(entry.seq) ? [index] : [],
    );
    if (unread.length === 0) return;
    const nodes = yield* loadNodes(entries);
    const texts = lineTexts(entries, nodes);
    const cview = yield* viewState(session.timelineId, "cview", entries.length);
    const instructions = agentInstructions(session.projectName);
    yield* Effect.forEach(
      unread,
      (index) =>
        Effect.gen(function* () {
          const entry = entries[index]!;
          const task = entryTask({
            instructions,
            contextLines: compactionContext(entries, cview, texts, index),
            entryId: lineId(entries, { first: index, level: 0 }),
            kind: entry.kind,
            text: entry.text,
          });
          const { pins } = yield* writeLine(
            session,
            `${task}\n\nThis entry is short enough to be its own line, so return "line" as an empty string.\n\n${pinsForSuggestions(fold, session.projectId)}\n\n${PIN_SUGGESTION_TASK}`,
          );
          yield* recordPinSuggestions(session, entry, pins);
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Memory could not read a message for pins.", {
              seq: entries[index]!.seq,
              cause,
            }),
          ),
        ),
      { concurrency: "unbounded", discard: true },
    );
  });

  /** Merges in the background until no batch can go further with the lines written so far. */
  const compact = Effect.fn("Memory.compact")(
    function* (session: MemorySession) {
      yield* suggestPinsForShortMessages(session, (yield* context(session)).entries);
      for (let round = 0; round < 64; round += 1) {
        const current = yield* context(session);
        const cview = yield* settleView(
          current.timelineId,
          "cview",
          CVIEW_BUDGET,
          current.entries,
          current.nodes,
        );
        const written = yield* writeMerges(
          session,
          current.entries,
          current.view,
          current.nodes,
          cview,
        );
        const after = yield* context(session);
        yield* settleView(after.timelineId, "view", session.viewBudget, after.entries, after.nodes);
        if (written === 0) return;
      }
    },
    Effect.catchCause((cause) => Effect.logWarning("Memory compaction stopped.", { cause })),
  );
  const compactInBackground = (session: MemorySession) =>
    compact(session).pipe(Effect.forkDetach, Effect.asVoid);

  /** The context for a session's next turn; `newPosition` is the entry of the message it answers. */
  const renderTurn = Effect.fn("Memory.renderTurn")(function* (
    session: MemorySession,
    newPosition: number | undefined,
  ) {
    const first = yield* context(session);
    const cview = yield* settleView(
      first.timelineId,
      "cview",
      CVIEW_BUDGET,
      first.entries,
      first.nodes,
    );
    // A turn waits for the level-0 lines of its view (DESIGN 3.6).
    yield* writeEntryLines(session, first.entries, first.nodes, cview);
    const current = yield* context(session);
    const view = yield* settleView(
      current.timelineId,
      "view",
      session.viewBudget,
      current.entries,
      current.nodes,
    );
    yield* compactInBackground(session);

    const texts = lineTexts(current.entries, current.nodes);
    const viewText = view.lines.map((line) => renderLine(current.entries, texts, line)).join("\n");

    const end = newPosition ?? current.entries.length;
    const previousStart = yield* store.recentStart(current.timelineId);
    const start = recentStart({
      entries: current.entries,
      previousStart,
      end,
      budget: session.recentBytes,
    });
    if (start !== previousStart) {
      yield* store.moveRecentStart({
        timelineId: current.timelineId,
        start,
        recordedAt: yield* nowIso,
      });
    }
    const recentText = renderRecent(current.entries, start, end, session.recentBytes);

    const viewBytes = byteLength(viewText);
    const recentBytes = byteLength(recentText);
    const pinsText = renderPins(
      pinsInSight(foldPins(yield* store.pinEvents), session.projectId, yield* nowMs),
    );
    const pinsBytes = byteLength(pinsText);
    const workersText = yield* workersSection(session.projectId);
    const text = [
      agentInstructions(session.projectName),
      `## Memory view\n${viewText === "" ? "(empty: this is the project's first message)" : viewText}`,
      ...(pinsText === "" ? [] : [pinsText]),
      `## Meter\nview ${viewBytes} bytes, pins ${pinsBytes} bytes, recent window ${recentBytes} bytes`,
      `## Latest entries, word for word\n${recentText === "" ? "(none)" : recentText}`,
      ...(workersText === "" ? [] : [workersText]),
      session.role === "worker"
        ? WORKER_NOTE
        : session.role === "main"
          ? MAIN_SESSION_NOTE
          : OWN_SESSION_NOTE,
    ].join("\n\n");
    return { text, viewBytes, recentBytes } satisfies MemoryContext;
  });

  // A worker run for a linked machine's project sends its entries there; the highest seq sent, by
  // thread. After a restart it sends them all again, and home keeps one copy of each.
  const sentHome = new Map<ThreadId, number>();

  const callHome = Effect.fn("Memory.callHome")(function* (
    session: MemorySession,
    home: MemoryHome,
    op: HomeOp,
  ) {
    if (Option.isNone(peer) || Option.isNone(environment)) {
      return yield* new MemoryError({
        message:
          "This worker's project keeps its memory on a linked machine, which this server cannot reach.",
      });
    }
    return yield* peer.value
      .call({
        environmentId: home.environmentId,
        tool: HOME_TOOL,
        arguments: { parentThreadId: home.parentThreadId, op },
        // Memory reads and writes no files and runs nothing, so the narrowest modes do.
        limits: { runtimeMode: "approval-required", interactionMode: "plan" },
        sender: {
          environmentId: yield* environment.value.getEnvironmentId,
          threadId: session.threadId,
          title: home.workerTitle,
        },
        success: HomeResult,
      })
      .pipe(
        Effect.mapError(
          (failure) =>
            new MemoryError({
              message: `This worker's project keeps its memory on the machine of its project chat, which did not answer: ${failure.message} This machine needs a link to that one (Settings → Environments → Linked environments).`,
            }),
        ),
      );
  });

  /** What a remote worker logged here that its home has not been sent yet. */
  const unsentEntries = Effect.fn("Memory.unsentEntries")(function* (session: MemorySession) {
    const sent = sentHome.get(session.threadId) ?? 0;
    const entries = (yield* loadEntries(session.timelineId)).filter((entry) => entry.seq > sent);
    const out: Array<HomeEntry> = [];
    for (const entry of entries) {
      const sourceId = yield* store.sourceIdOf(entry.seq);
      if (sourceId === undefined) continue;
      out.push({ sourceId, kind: entry.kind, text: entry.text, loggedAt: entry.loggedAt });
    }
    return { entries: out, last: entries.at(-1)?.seq };
  });

  const markSent = (threadId: ThreadId, last: number | undefined) =>
    Effect.sync(() => {
      if (last !== undefined) sentHome.set(threadId, last);
    });

  const prepareTurn = Effect.fn("Memory.prepareTurn")(function* (
    threadId: ThreadId,
    newMessageId: string | null,
  ) {
    const session = yield* sessionOf(threadId);
    yield* ingest(session);
    const newItemId =
      newMessageId === null
        ? undefined
        : yield* store.turnItemIdForMessage(session.threadId, newMessageId);
    if (session.home !== undefined) {
      // The turn waits for home: a project's memory is never read from a copy (Home.ts).
      const unsent = yield* unsentEntries(session);
      const result = yield* callHome(session, session.home, {
        type: "turn",
        entries: unsent.entries,
        ...(newItemId === undefined ? {} : { newSourceId: newItemId }),
      });
      yield* markSent(session.threadId, unsent.last);
      return {
        text: result.text,
        viewBytes: result.viewBytes ?? 0,
        recentBytes: result.recentBytes ?? 0,
      } satisfies MemoryContext;
    }
    return yield* renderTurn(
      session,
      newItemId === undefined ? undefined : yield* store.positionOf(session.timelineId, newItemId),
    );
  });

  /**
   * The project's workers that every agent must know about (DESIGN 4.3): those still at their
   * task, with what they change, and ended ones whose worktree branch is still to land.
   */
  const workersSection = Effect.fn("Memory.workersSection")(function* (projectId: string) {
    const { workers } = foldWorkers(
      (yield* store.records(["worker"])).map((row) => row.payload as WorkerEvent),
    );
    const lines: Array<string> = [];
    for (const [threadId, worker] of workers) {
      if (worker.projectId !== projectId) continue;
      const listed = isRunning(worker.state) || worker.state === "stuck" || worker.worktree;
      if (!listed || worker.state === "stopped") continue;
      const thread = yield* projectionStore
        .findThread(threadId)
        .pipe(Effect.orElseSucceed(() => null));
      if (thread === null || thread.deletedAt !== null) continue;
      const scope = worker.scope.length === 0 ? "" : `, changing ${worker.scope.join(", ")}`;
      const branch = worker.worktree && thread.branch !== null ? `, branch ${thread.branch}` : "";
      lines.push(`- ${threadId} "${thread.title}": ${worker.state}${scope}${branch}`);
    }
    return lines.length === 0 ? "" : `## Workers of this project\n${lines.join("\n")}`;
  });

  /** A line of the caller's timeline from its id, checked against the tree's alignment. */
  const resolveLine = Effect.fn("Memory.resolveLine")(function* (
    entries: ReadonlyArray<MemoryEntry>,
    timelineId: string,
    id: string,
  ) {
    const parsed = parseLineId(id);
    if (parsed === undefined)
      return yield* new MemoryError({ message: `"${id}" is not a line id such as #42 or #42+8.` });
    const position = yield* store.positionOf(timelineId, parsed.seq);
    if (position === undefined)
      return yield* new MemoryError({ message: `#${parsed.seq} is not in this timeline.` });
    const line: ViewLine = { first: position, level: Math.log2(parsed.n) };
    if (position % parsed.n !== 0 || lineEnd(line) > entries.length) {
      return yield* new MemoryError({
        message: `#${parsed.seq}+${parsed.n} is not a line of this timeline's tree.`,
      });
    }
    return line;
  });

  const usePins = (ids: ReadonlyArray<string>) =>
    pinLock.withPermits(1)(
      Effect.gen(function* () {
        const fold = foldPins(yield* store.pinEvents);
        const at = yield* nowMs;
        const known = ids.filter((id) => fold.pins.get(id)?.removed === false);
        yield* appendPinEvents(known.map((pinId) => ({ type: "used" as const, pinId, at })));
        return ids.filter((id) => !known.includes(id));
      }),
    );

  const pins = Effect.gen(function* () {
    const fold = foldPins(yield* store.pinEvents);
    const now = yield* nowMs;
    return {
      pins: [...fold.pins.values()].map((pin) => ({
        ...pin,
        state: pin.removed ? ("removed" as const) : pinState(pin, now),
      })),
      suggestions: fold.suggestions,
    };
  });

  const changePins = (
    change: (fold: PinFold, at: number) => Effect.Effect<ReadonlyArray<PinEvent>, MemoryError>,
  ) =>
    pinLock.withPermits(1)(
      Effect.gen(function* () {
        const events = yield* change(foldPins(yield* store.pinEvents), yield* nowMs);
        yield* appendPinEvents(events);
      }),
    );

  const answerSuggestion: Memory["Service"]["answerSuggestion"] = (input) =>
    changePins((fold, at) =>
      Effect.gen(function* () {
        const suggestion = fold.suggestions.find(
          (candidate) => candidate.id === input.suggestionId,
        );
        if (suggestion === undefined) {
          return yield* new MemoryError({ message: "This suggestion was already answered." });
        }
        if (!input.accept) return [{ type: "dismissed", suggestionId: suggestion.id, at }];
        const text = input.text?.trim() ?? suggestion.text;
        if (suggestion.edit !== "remove" && (text === null || text === "")) {
          return yield* new MemoryError({ message: "A pin needs its text." });
        }
        return [
          {
            type: "accepted",
            suggestionId: suggestion.id,
            pinId: suggestion.pinId ?? nextPinId(fold),
            text,
            title: input.title?.trim() || suggestion.title || pinTitle(text ?? ""),
            scope: input.scope ?? suggestion.scope,
            at,
          },
        ];
      }),
    );

  const pinText: Memory["Service"]["pinText"] = (input) =>
    changePins((fold, at) => {
      const text = input.text.trim();
      if (text === "") return Effect.fail(new MemoryError({ message: "A pin needs its text." }));
      return Effect.succeed([
        {
          type: "pinned",
          pinId: nextPinId(fold),
          text,
          title: input.title?.trim() || pinTitle(text),
          scope: input.scope,
          sourceSeq: input.sourceSeq ?? null,
          at,
        },
      ]);
    });

  const pinMessage: Memory["Service"]["pinMessage"] = Effect.fn("Memory.pinMessage")(
    function* (input) {
      const { timelineId } = yield* sessionOf(input.threadId);
      const itemId = yield* store.turnItemIdForMessage(input.threadId, input.messageId);
      const seq = itemId === undefined ? undefined : yield* store.positionOf(timelineId, itemId);
      const entries = yield* loadEntries(timelineId);
      const entry = seq === undefined ? undefined : entries[seq];
      const thread = yield* projectionStore
        .findThread(input.threadId)
        .pipe(Effect.mapError((cause) => new MemoryError({ message: cause.message })));
      yield* pinText({
        text: input.text ?? entry?.text ?? "",
        title: input.title,
        scope: input.scope === "project" ? (thread?.projectId ?? "shared") : "shared",
        sourceSeq: entry?.seq,
      });
    },
  );

  const setPinRemoved: Memory["Service"]["setPinRemoved"] = (input) =>
    changePins((fold, at) => {
      const pin = fold.pins.get(input.pinId);
      if (pin === undefined)
        return Effect.fail(new MemoryError({ message: `There is no pin ${input.pinId}.` }));
      return Effect.succeed([
        input.removed
          ? { type: "removed" as const, pinId: pin.id, at }
          : { type: "restored" as const, pinId: pin.id, at },
      ]);
    });

  const redactionLock = yield* Semaphore.make(1);

  /** Applies a recorded redaction. Running it again finds nothing left to overwrite. */
  const applyRedaction = Effect.fn("Memory.applyRedaction")(function* (
    id: string,
    target: RedactionTarget,
  ) {
    const entries: Array<MemoryEntry> =
      target.kind === "session"
        ? [
            ...(yield* Effect.forEach(yield* store.sessionEntrySeqs(target.threadId), store.entry)),
          ].filter((entry): entry is MemoryEntry => entry !== undefined)
        : [yield* store.entry(target.seq)].filter(
            (entry): entry is MemoryEntry => entry !== undefined,
          );
    const plans = entries.map((entry) => {
      if (target.kind === "span") {
        const secret = entry.text.slice(target.start, target.end);
        return {
          entry,
          secrets: [secret] as Array<string>,
          text: entry.text.slice(0, target.start) + mask(secret) + entry.text.slice(target.end),
        };
      }
      return {
        entry,
        secrets: [entry.text, ...entrySecrets(entry.text)] as Array<string>,
        text: mask(entry.text),
      };
    });
    // An attachment's extracted text leaves with it, and so do its stored copy and the chat's file.
    const extractedRows = yield* store.records(["attachment_text"]);
    const files = plans.filter((plan) => plan.entry.kind === "file" && target.kind !== "span");
    for (const plan of files) {
      const extracted = extractedRows.find(
        (row) => (row.payload as { seq: number }).seq === plan.entry.seq,
      )?.payload as { text: string } | undefined;
      if (extracted !== undefined && extracted.text !== "") {
        plan.secrets.push(extracted.text, ...entrySecrets(extracted.text));
      }
    }
    const secrets = [...new Set(plans.flatMap((plan) => plan.secrets))].filter(
      (secret) => secret.trim() !== "" && secret !== mask(secret),
    );
    const seqs = plans.map((plan) => plan.entry.seq);
    // A pin quoting the text goes first, while its text can still be matched.
    yield* pinLock.withPermits(1)(
      Effect.gen(function* () {
        const fold = foldPins(yield* store.pinEvents);
        const at = yield* nowMs;
        const quoting = [...fold.pins.values()].filter(
          (pin) =>
            !pin.removed &&
            (secrets.some((secret) => pin.text.includes(secret)) ||
              (target.kind !== "span" && pin.sourceSeq !== null && seqs.includes(pin.sourceSeq))),
        );
        yield* appendPinEvents(
          quoting.map((pin) => ({ type: "removed" as const, pinId: pin.id, at })),
        );
      }),
    );
    if (secrets.length > 0) {
      yield* store.maskRecords(secrets);
      for (const sessionId of new Set(plans.map((plan) => plan.entry.sessionId))) {
        yield* store.maskSessionStores(sessionId, secrets);
      }
    }
    yield* store.redactNodes(seqs);
    for (const plan of files) yield* deleteAttachmentFiles(plan.entry);
    // The entry is overwritten last: until then, a resumed redaction can still read what to find.
    for (const plan of plans) yield* store.overwriteEntryText(plan.entry.seq, plan.text);
    yield* store.appendRecord("redaction_done", { id }, yield* nowIso);
    entryCache.clear();
    nodeCache.clear();
    yield* PubSub.publish(changes, undefined);
  });

  const deleteAttachmentFiles = Effect.fn("Memory.deleteAttachmentFiles")(
    function* (entry: MemoryEntry) {
      const stored = /\npath: (.+)$/u.exec(entry.text)?.[1];
      // The store copy is shared by content; another entry may still hold the same file.
      if (stored !== undefined && stored.startsWith(attachmentStoreDir)) {
        const hash = stored.slice(attachmentStoreDir.length + 1).split(".")[0] ?? "";
        const others = (yield* store.records(["attachment_text"])).filter(
          (row) =>
            (row.payload as { hash?: string; seq: number }).hash === hash &&
            (row.payload as { seq: number }).seq !== entry.seq,
        );
        if (others.length === 0) yield* Effect.sync(() => NodeFS.rmSync(stored, { force: true }));
      }
      const attachmentId = (yield* store.sourceIdOf(entry.seq))?.split(":file:")[1];
      if (attachmentId !== undefined) {
        const original = resolveAttachmentPathById({
          attachmentsDir: serverConfig.attachmentsDir,
          attachmentId,
        });
        if (original !== null) yield* Effect.sync(() => NodeFS.rmSync(original, { force: true }));
      }
    },
    Effect.catchCause((cause) =>
      Effect.logWarning("Memory could not delete an attachment.", { cause }),
    ),
  );

  const redact: Memory["Service"]["redact"] = (input) =>
    redactionLock.withPermits(1)(
      Effect.gen(function* () {
        const at = yield* nowMs;
        const id = `r${at}-${(yield* Random.nextIntBetween(0, 0xffffff)).toString(36)}`;
        // The record comes first and never holds the text (DESIGN 3.8).
        yield* store.appendRecord(
          "redaction",
          { id, target: input.target, reason: input.reason ?? null, at },
          DateTime.formatIso(DateTime.makeUnsafe(at)),
        );
        yield* applyRedaction(id, input.target);
      }),
    );

  const redactSecret: Memory["Service"]["redactSecret"] = Effect.fn("Memory.redactSecret")(
    function* (secretId) {
      const secret = (yield* openSecrets).find((candidate) => candidate.id === secretId);
      if (secret === undefined)
        return yield* new MemoryError({ message: "This secret was already handled." });
      yield* redact({
        target:
          secret.attachment === true
            ? { kind: "entry", seq: secret.seq }
            : { kind: "span", seq: secret.seq, start: secret.start, end: secret.end },
      });
      yield* store.appendRecord("secret_handled", { id: secretId }, yield* nowIso);
    },
  );

  const keepSecret: Memory["Service"]["keepSecret"] = Effect.fn("Memory.keepSecret")(
    function* (secretId) {
      yield* store.appendRecord("secret_handled", { id: secretId }, yield* nowIso);
      yield* PubSub.publish(changes, undefined);
    },
  );

  const redactMessage: Memory["Service"]["redactMessage"] = Effect.fn("Memory.redactMessage")(
    function* (input) {
      const itemId = yield* store.turnItemIdForMessage(input.threadId, input.messageId);
      if (itemId === undefined)
        return yield* new MemoryError({ message: "This message is not in memory yet." });
      // Redacting a message deletes its attachments too (DESIGN 3.12).
      for (const entry of yield* store.entriesOfItem(itemId)) {
        yield* redact({ target: { kind: "entry", seq: entry.seq } });
      }
    },
  );

  /** Suspected secrets the user has not answered, in entries not redacted since. */
  const openSecrets = Effect.gen(function* () {
    const rows = yield* store.records(["secret", "secret_handled"]);
    const handled = new Set(
      rows
        .filter((row) => row.kind === "secret_handled")
        .map((row) => (row.payload as { id: string }).id),
    );
    const open = rows
      .filter((row) => row.kind === "secret")
      .map((row) => row.payload as SecretRecord)
      .filter((secret) => !handled.has(secret.id));
    return yield* Effect.filter(open, (secret) =>
      store.entry(secret.seq).pipe(
        Effect.map((entry) => {
          // A secret in an attachment's text stays open until the attachment is redacted.
          if (secret.attachment === true)
            return entry !== undefined && entry.text !== mask(entry.text);
          const text = entry?.text.slice(secret.start, secret.end) ?? "";
          return text !== "" && text !== mask(text);
        }),
      ),
    );
  });

  const secrets: Memory["Service"]["secrets"] = Effect.gen(function* () {
    const open = yield* openSecrets;
    return yield* Effect.forEach(open, (secret) =>
      store.entry(secret.seq).pipe(
        Effect.map((entry) => {
          const text =
            secret.attachment === true ? "" : (entry?.text.slice(secret.start, secret.end) ?? "");
          return {
            id: secret.id,
            seq: secret.seq,
            sessionId: secret.sessionId,
            label: secret.label,
            // Enough to recognize it, never the whole secret.
            preview:
              secret.attachment === true
                ? "in an attachment; redacting it removes the attachment"
                : `${text.slice(0, 4)}… (${text.length} characters)`,
          };
        }),
      ),
    );
  });

  // A redaction a crash interrupted finishes at the next start (DESIGN 3.8).
  yield* Effect.gen(function* () {
    const rows = yield* store.records(["redaction", "redaction_done"]);
    const done = new Set(
      rows
        .filter((row) => row.kind === "redaction_done")
        .map((row) => (row.payload as { id: string }).id),
    );
    for (const row of rows) {
      const record = row.payload as { readonly id: string; readonly target: RedactionTarget };
      if (row.kind === "redaction" && !done.has(record.id)) {
        yield* redactionLock.withPermits(1)(applyRedaction(record.id, record.target));
      }
    }
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logError("Memory could not finish a redaction.", { cause }),
    ),
    Effect.forkDetach,
  );

  const projectNamed: Memory["Service"]["projectNamed"] = Effect.fn("Memory.projectNamed")(
    function* (name) {
      const all = yield* projects
        .list()
        .pipe(Effect.mapError((cause) => new MemoryError({ message: String(cause) })));
      const wanted = name.trim().toLowerCase();
      const project = all.find((candidate) => candidate.title.toLowerCase() === wanted);
      if (project === undefined) {
        return yield* new MemoryError({
          message: `There is no project named "${name}". Projects: ${all.map((candidate) => candidate.title).join(", ")}.`,
        });
      }
      return {
        projectId: project.projectId,
        title: project.title,
        mainThreadId: yield* store.mainThread(projectTimelineId(project.projectId)),
      };
    },
  );

  // Another project's memory is read on purpose, by name, and never copied (DESIGN 4.7).
  const timelineToRead = Effect.fn("Memory.timelineToRead")(function* (
    session: MemorySession,
    project: string | undefined,
  ) {
    if (project === undefined || project.trim() === "") return session.timelineId;
    const named = yield* projectNamed(project);
    return yield* store.currentBranch(projectTimelineId(named.projectId));
  });

  // A rewound project's earlier branches stay readable and searchable, out of the view (DESIGN 4.8).
  const earlierBranches = Effect.fn("Memory.earlierBranches")(function* (timelineId: string) {
    const base = /^(project:[^:]+(?::[^:]+)*?)(?::b\d+)?$/u.exec(timelineId)?.[1];
    if (base === undefined || !timelineId.startsWith("project:")) return [];
    return (yield* store.projectBranches(base)).filter((branch) => branch !== timelineId);
  });

  /** An entry only an earlier branch of this timeline's project holds. */
  const earlierEntry = Effect.fn("Memory.earlierEntry")(function* (
    timelineId: string,
    seq: number,
  ) {
    if ((yield* store.positionOf(timelineId, seq)) !== undefined) return undefined;
    for (const branch of yield* earlierBranches(timelineId)) {
      if ((yield* store.positionOf(branch, seq)) !== undefined) return yield* store.entry(seq);
    }
    return undefined;
  });

  const zoom = Effect.fn("Memory.zoom")(function* (input: {
    readonly threadId: ThreadId;
    readonly id: string;
    readonly page?: number | undefined;
    readonly project?: string | undefined;
  }) {
    const session = yield* sessionOf(input.threadId);
    if (session.home === undefined) return yield* zoomIn(session, input);
    const { threadId: _, ...op } = input;
    return (yield* callHome(session, session.home, { type: "zoom", ...op })).text;
  });

  const zoomIn = Effect.fn("Memory.zoomIn")(function* (
    session: MemorySession,
    input: {
      readonly id: string;
      readonly page?: number | undefined;
      readonly project?: string | undefined;
    },
  ) {
    const pinId = /^p\d+$/u.exec(input.id.trim())?.[0];
    if (pinId !== undefined) {
      const pin = foldPins(yield* store.pinEvents).pins.get(pinId);
      if (pin === undefined)
        return yield* new MemoryError({ message: `There is no pin ${pinId}.` });
      yield* usePins([pinId]);
      return `[${pin.id}] ${pin.title}${pin.removed ? " (removed by the user)" : ""}\n${pin.text}`;
    }
    const timelineId = yield* timelineToRead(session, input.project);
    const entries = yield* loadEntries(timelineId);
    const parsed = parseLineId(input.id);
    const rewound =
      parsed !== undefined && parsed.n === 1
        ? yield* earlierEntry(timelineId, parsed.seq)
        : undefined;
    const line = rewound === undefined ? yield* resolveLine(entries, timelineId, input.id) : null;
    if (line === null || line.level === 0) {
      const entry = rewound ?? entries[line!.first]!;
      const pages = Math.max(1, Math.ceil(byteLength(entry.text) / PAGE));
      const page = Math.min(Math.max(input.page ?? 1, 1), pages);
      const body = Buffer.from(entry.text, "utf8")
        .subarray((page - 1) * PAGE, page * PAGE)
        .toString("utf8");
      const header = `#${entry.seq} ${entry.kind}, ${entry.originalAt ?? entry.loggedAt}${pages > 1 ? `, page ${page} of ${pages}` : ""}${rewound === undefined ? "" : ", on an earlier branch (rewound)"}`;
      return `${header}\n${body}`;
    }
    const texts = lineTexts(entries, yield* loadNodes(entries));
    return childrenOf(line)
      .map((child) => renderLine(entries, texts, child))
      .join("\n");
  });

  const search = Effect.fn("Memory.search")(function* (input: {
    readonly threadId: ThreadId;
    readonly query: string;
    readonly project?: string | undefined;
  }) {
    const session = yield* sessionOf(input.threadId);
    if (session.home === undefined) return yield* searchIn(session, input);
    const { threadId: _, ...op } = input;
    return (yield* callHome(session, session.home, { type: "search", ...op })).text;
  });

  const searchIn = Effect.fn("Memory.searchIn")(function* (
    session: MemorySession,
    input: { readonly query: string; readonly project?: string | undefined },
  ) {
    const words = input.query.split(/\s+/u).filter((word) => word !== "");
    if (words.length === 0) return "Give at least one word to search for.";
    const timelineId = yield* timelineToRead(session, input.project);
    const positions = yield* store.searchTimeline({ timelineId, words, limit: SEARCH_LIMIT });
    const rewound: Array<MemoryEntry> = [];
    for (const branch of yield* earlierBranches(timelineId)) {
      const branchEntries = yield* loadEntries(branch);
      for (const position of yield* store.searchTimeline({
        timelineId: branch,
        words,
        limit: SEARCH_LIMIT,
      })) {
        const entry = branchEntries[position];
        if (entry === undefined || rewound.some((found) => found.seq === entry.seq)) continue;
        if ((yield* store.positionOf(timelineId, entry.seq)) === undefined) rewound.push(entry);
      }
    }
    const rewoundText =
      rewound.length === 0
        ? ""
        : `\non earlier branches (rewound; zoom #id to read):\n${rewound
            .map((entry) => `  #${entry.seq} (${entry.originalAt ?? entry.loggedAt})`)
            .join("\n")}`;
    if (positions.length === 0)
      return rewound.length === 0
        ? `No entry holds every word of "${input.query}".`
        : rewoundText.trimStart();
    const entries = yield* loadEntries(timelineId);
    const view = yield* viewState(timelineId, "view", entries.length);
    // Group matches under the view line that covers them; newest groups first.
    const groups = new Map<ViewLine, Array<number>>();
    for (const position of positions) {
      const owner = view.lines.find((line) => line.first <= position && position < lineEnd(line));
      if (owner === undefined) continue;
      const list = groups.get(owner) ?? [];
      list.push(position);
      groups.set(owner, list);
    }
    const out: Array<string> = [];
    for (const [owner, matches] of groups) {
      out.push(`under ${lineId(entries, owner)}:`);
      matches.forEach((position, index) => {
        const entry = entries[position]!;
        const date = entry.originalAt ?? entry.loggedAt;
        if (index >= SEARCH_FULL_PATHS) {
          out.push(`  #${entry.seq} (${date})`);
          return;
        }
        const path: Array<string> = [];
        let line = owner;
        while (line.level > 0) {
          path.push(lineId(entries, line));
          const [left, right] = childrenOf(line);
          line = position < lineEnd(left) ? left : right;
        }
        path.push(`#${entry.seq}`);
        out.push(`  #${entry.seq} (${date}): ${path.join(" > ")}`);
      });
    }
    return out.join("\n") + rewoundText;
  });

  const date = Effect.fn("Memory.date")(function* (input: {
    readonly threadId: ThreadId;
    readonly seq: number;
  }) {
    const session = yield* sessionOf(input.threadId);
    if (session.home !== undefined) {
      return (yield* callHome(session, session.home, { type: "date", seq: input.seq })).text;
    }
    return yield* dateOf(input.seq);
  });

  const dateOf = Effect.fn("Memory.dateOf")(function* (seq: number) {
    const entry = yield* store.entry(seq);
    if (entry === undefined) return yield* new MemoryError({ message: `#${seq} does not exist.` });
    return entry.originalAt === null
      ? `#${seq}: ${entry.loggedAt}`
      : `#${seq}: ${entry.originalAt} (imported ${entry.loggedAt})`;
  });

  const rebuild = Effect.fn("Memory.rebuild")(function* (input: {
    readonly threadId: ThreadId;
    readonly id: string;
    readonly reason: string;
  }) {
    const session = yield* sessionOf(input.threadId);
    if (session.home === undefined) return yield* rebuildIn(session, input);
    const { threadId: _, ...op } = input;
    return (yield* callHome(session, session.home, { type: "rebuild", ...op })).text;
  });

  const rebuildIn = Effect.fn("Memory.rebuildIn")(function* (
    session: MemorySession,
    input: { readonly id: string; readonly reason: string },
  ) {
    const current = yield* context(session);
    const { entries, view, nodes } = current;
    const target = yield* resolveLine(entries, current.timelineId, input.id);
    const cview = yield* viewState(current.timelineId, "cview", entries.length);
    const instructions = agentInstructions(session.projectName);
    const rebuilt: Array<string> = [];
    // The line itself, then each ancestor up to the view line that covers it (DESIGN 3.7).
    for (let line = target; ; line = parentOf(line)) {
      const texts = lineTexts(entries, nodes);
      const entry = entries[line.first]!;
      const isOwnLine = line.level === 0 && fitsOneLine(entry);
      if (!isOwnLine) {
        const [left, right] = line.level === 0 ? [line, line] : childrenOf(line);
        const contextLines = compactionContext(entries, cview, texts, line.first);
        const { line: text } = yield* writeLine(
          session,
          line.level === 0
            ? entryTask({
                instructions,
                contextLines,
                entryId: lineId(entries, line),
                kind: entry.kind,
                text: entry.text,
              })
            : mergeTask({
                instructions,
                contextLines,
                lineId: lineId(entries, line),
                left: renderLine(entries, texts, left),
                right: renderLine(entries, texts, right),
              }),
        ).pipe(Effect.mapError((error) => new MemoryError({ message: error.message })));
        yield* recordNode({
          key: nodeKey(entries, line),
          first: entry.seq,
          n: lineSpan(line),
          last: entries[lineEnd(line) - 1]!.seq,
          text,
          model: session.modelSelection.model,
          reason: input.reason,
        });
        rebuilt.push(lineId(entries, line));
      }
      const owner = view.lines.find(
        (viewLine) => viewLine.first <= line.first && lineEnd(line) <= lineEnd(viewLine),
      );
      if (owner === undefined || owner.level <= line.level) break;
    }
    return rebuilt.length === 0
      ? `${input.id} is an entry short enough to be its own line; there is nothing to rebuild.`
      : `Rebuilt ${rebuilt.join(", ")}.`;
  });

  const rewound: Memory["Service"]["rewound"] = Effect.fn("Memory.rewound")(function* (threadId) {
    const session = yield* sessionOf(threadId);
    if (session.role !== "main") return;
    yield* placeLock.withPermits(1)(
      Effect.gen(function* () {
        const branch = yield* store.rewindTimeline({
          projectTimelineId: projectTimelineId(session.projectId),
          threadId,
          recordedAt: yield* nowIso,
        });
        // The main session's place names its timeline; the next turn reads the new branch.
        if (branch !== undefined) places.delete(threadId);
      }),
    );
  });

  /** A project's memory as a session of no thread: where its imports are summarized. */
  const projectSession = Effect.fn("Memory.projectSession")(function* (projectId: string) {
    const project = Option.getOrUndefined(
      yield* projects
        .get(ProjectId.make(projectId), { includeDeleted: true })
        .pipe(Effect.mapError((cause) => new MemoryError({ message: cause.message }))),
    );
    if (project === undefined)
      return yield* new MemoryError({ message: `Project ${projectId} does not exist.` });
    const { settings } = resolveProjectSettings(
      yield* serverSettings.getSettings,
      project.projectId,
    );
    return {
      threadId: project.mainThreadId ?? ThreadId.make(`project:${projectId}`),
      role: "main",
      timelineId: yield* store.currentBranch(projectTimelineId(projectId)),
      projectId,
      projectName: project.title,
      cwd: project.workspaceRoot ?? serverConfig.cwd,
      modelSelection: resolveMemoryModelSelection(settings),
      viewBudget: { high: settings.memoryViewBytes, low: Math.floor(settings.memoryViewBytes / 2) },
      recentBytes: settings.memoryRecentBytes,
    } satisfies MemorySession;
  });

  const importBlock: Memory["Service"]["importBlock"] = Effect.fn("Memory.importBlock")(
    function* (input) {
      const timelineId = yield* store.currentBranch(projectTimelineId(input.projectId));
      yield* store.appendEntries({
        sessionId: "import",
        timelineId,
        loggedAt: yield* nowIso,
        drafts: input.drafts,
      });
      const logged = yield* store.entriesFromSources(input.drafts.map((draft) => draft.sourceId));
      yield* PubSub.publish(changes, undefined);
      return logged.map((entry) => entry.seq);
    },
  );

  const suggestImportedPin: Memory["Service"]["suggestImportedPin"] = (input) =>
    pinLock.withPermits(1)(
      Effect.gen(function* () {
        const at = yield* nowMs;
        yield* appendPinEvents([
          {
            type: "suggested",
            suggestionId: `i${input.seq}`,
            edit: "add",
            pinId: null,
            text: input.text,
            title: pinTitle(input.text),
            scope: "shared",
            sourceSeq: input.seq,
            at,
          },
        ]);
      }),
    );

  /** Imported entries of a timeline whose level-0 line a model must still write. */
  const unsummarizedImports = (
    entries: ReadonlyArray<MemoryEntry>,
    nodes: ReadonlyMap<string, unknown>,
  ) =>
    entries.flatMap((entry, index) =>
      entry.originalAt === null ||
      fitsOneLine(entry) ||
      nodes.has(nodeKey(entries, { first: index, level: 0 }))
        ? []
        : [index],
    );

  const summarizeImported: Memory["Service"]["summarizeImported"] = Effect.fn(
    "Memory.summarizeImported",
  )(
    function* (projectId) {
      const session = yield* projectSession(projectId);
      const current = yield* context(session);
      const batch = unsummarizedImports(current.entries, current.nodes).slice(0, IMPORT_BATCH);
      if (batch.length === 0) return 0;
      const cview = yield* settleView(
        current.timelineId,
        "cview",
        CVIEW_BUDGET,
        current.entries,
        current.nodes,
      );
      const texts = lineTexts(current.entries, current.nodes);
      const reply = yield* jobs.withPermits(1)(
        textGeneration.generateMemoryLine({
          cwd: session.cwd,
          modelSelection: session.modelSelection,
          prompt: entryBatchTask({
            instructions: agentInstructions(session.projectName),
            contextLines: compactionContext(current.entries, cview, texts, batch[0]!),
            entries: batch.map((index) => ({
              entryId: lineId(current.entries, { first: index, level: 0 }),
              kind: current.entries[index]!.kind,
              text: current.entries[index]!.text,
            })),
          }),
        }),
      );
      const lines = batchLines(reply.line);
      let written = 0;
      for (const [position, index] of batch.entries()) {
        const entry = current.entries[index]!;
        let text = lines.get(position + 1);
        // A line past the ruler is written again on its own, with the cut marked.
        if (text !== undefined && byteLength(text) > NODE) {
          text = (yield* writeLine(
            session,
            entryTask({
              instructions: agentInstructions(session.projectName),
              contextLines: compactionContext(current.entries, cview, texts, index),
              entryId: lineId(current.entries, { first: index, level: 0 }),
              kind: entry.kind,
              text: entry.text,
            }),
          )).line;
        }
        if (text === undefined) continue;
        yield* recordNode({
          key: nodeKey(current.entries, { first: index, level: 0 }),
          first: entry.seq,
          n: 1,
          last: entry.seq,
          text,
          model: session.modelSelection.model,
        });
        written += 1;
      }
      if (written > 0) yield* compactInBackground(session);
      return written;
    },
    Effect.mapError((cause) =>
      cause._tag === "TextGenerationError" || cause._tag === "ServerSettingsError"
        ? new MemoryError({ message: `Could not summarize imported entries: ${cause.message}` })
        : cause,
    ),
  );

  const importedCounts: Memory["Service"]["importedCounts"] = Effect.gen(function* () {
    let entries = 0;
    let toSummarize = 0;
    const pending: Array<string> = [];
    for (const projectId of yield* store.importedProjects) {
      const timelineId = yield* store.currentBranch(projectTimelineId(projectId));
      const timeline = yield* loadEntries(timelineId);
      const imported = timeline.filter((entry) => entry.originalAt !== null).length;
      const missing = unsummarizedImports(timeline, yield* loadNodes(timeline)).length;
      entries += imported;
      toSummarize += missing;
      if (missing > 0) pending.push(projectId);
    }
    return { entries, toSummarize, projects: pending };
  });

  const note: Memory["Service"]["note"] = Effect.fn("Memory.note")(function* (input) {
    // A remote worker's report or question goes to its project, at home.
    if (input.from !== undefined && input.to.kind === "project") {
      const sender = yield* sessionOf(input.from).pipe(Effect.option);
      const home = Option.getOrUndefined(sender)?.home;
      if (Option.isSome(sender) && home !== undefined) {
        yield* callHome(sender.value, home, {
          type: "note",
          sourceId: input.sourceId,
          text: input.text,
        });
        return;
      }
    }
    const timelineId =
      input.to.kind === "project"
        ? yield* store.currentBranch(projectTimelineId(input.to.projectId))
        : (yield* sessionOf(input.to.threadId)).timelineId;
    const sender = input.from === undefined ? "engine" : `session ${input.from}`;
    yield* store.appendEntries({
      sessionId: input.from ?? (input.to.kind === "session" ? input.to.threadId : "engine"),
      timelineId,
      loggedAt: yield* nowIso,
      drafts: [{ sourceId: input.sourceId, kind: "user", text: `[${sender}] ${input.text}` }],
    });
    yield* scanNewEntries;
  });

  const pinsUsed: Memory["Service"]["pinsUsed"] = Effect.fn("Memory.pinsUsed")(function* (input) {
    const session = yield* sessionOf(input.threadId);
    if (session.home === undefined) return yield* usePins(input.ids);
    const result = yield* callHome(session, session.home, { type: "pins_used", ids: input.ids });
    return result.text === "" ? [] : result.text.split(",");
  });

  const serveHome: Memory["Service"]["serveHome"] = Effect.fn("Memory.serveHome")(function* ({
    worker,
    parentThreadId,
    op,
  }) {
    const parent = yield* sessionOf(parentThreadId);
    if (parent.home !== undefined) {
      return yield* new MemoryError({
        message: "A worker's own workers are not supported: only a project chat starts workers.",
      });
    }
    const key = `remote:${worker.environmentId}:${worker.threadId}`;
    const session: MemorySession = {
      ...parent,
      threadId: ThreadId.make(key),
      role: "worker",
      timelineId: `worker:${key}`,
    };
    yield* placeLock.withPermits(1)(
      Effect.gen(function* () {
        yield* store.forkTimeline({
          source: parent.timelineId,
          target: session.timelineId,
          recordedAt: yield* nowIso,
        });
      }),
    );
    switch (op.type) {
      case "log":
      case "turn": {
        // Entries already here came in an earlier call; a tool entry and its echo share a source.
        const fresh: Array<HomeEntry> = [];
        for (const entry of op.entries) {
          if ((yield* store.positionOf(session.timelineId, entry.sourceId)) === undefined) {
            fresh.push(entry);
          }
        }
        if (fresh.length > 0) {
          yield* store.appendEntries({
            sessionId: key,
            timelineId: session.timelineId,
            loggedAt: yield* nowIso,
            drafts: fresh.map(({ sourceId, kind, text }) => ({ sourceId, kind, text })),
          });
          yield* scanNewEntries;
        }
        if (op.type === "log") return { text: "" };
        const newPosition =
          op.newSourceId === undefined
            ? undefined
            : yield* store.positionOf(session.timelineId, op.newSourceId);
        return yield* renderTurn(session, newPosition);
      }
      case "zoom":
        return { text: yield* zoomIn(session, op) };
      case "search":
        return { text: yield* searchIn(session, op) };
      case "rebuild":
        return { text: yield* rebuildIn(session, op) };
      case "date":
        return { text: yield* dateOf(op.seq) };
      case "pins_used":
        return { text: (yield* usePins(op.ids)).join(",") };
      case "note": {
        yield* note({
          to: { kind: "project", projectId: parent.projectId },
          from: session.threadId,
          sourceId: `${key}:${op.sourceId}`,
          text: op.text,
        });
        return { text: "" };
      }
    }
  });

  return Memory.of({
    serveHome,
    projectNamed,
    rewound,
    note,
    importBlock,
    suggestImportedPin,
    summarizeImported,
    importedCounts,
    adoptAsMain: Effect.fn("Memory.adoptAsMain")(function* (threadId: ThreadId) {
      yield* placeLock.withPermits(1)(
        Effect.gen(function* () {
          if (places.has(threadId)) return;
          const thread = yield* projectionStore
            .findThread(threadId)
            .pipe(Effect.mapError((cause) => new MemoryError({ message: cause.message })));
          if (thread === null) return;
          const timeline = projectTimelineId(thread.projectId);
          // A chat that was deleted leaves its project to the next one.
          const main = yield* store.mainThread(timeline);
          if (main !== undefined && main !== threadId) {
            const current = yield* projectionStore
              .findThread(ThreadId.make(main))
              .pipe(Effect.mapError((cause) => new MemoryError({ message: cause.message })));
            if (current !== null && current.deletedAt === null) return;
          }
          if (main === threadId) return;
          yield* store.setMainThread({
            projectTimelineId: timeline,
            threadId,
            recordedAt: yield* nowIso,
          });
        }),
      );
    }),
    chatOf: Effect.fn("Memory.chatOf")(function* (projectId: ProjectId) {
      const main = yield* store.mainThread(projectTimelineId(projectId));
      return main === undefined ? undefined : ThreadId.make(main);
    }),
    roleOf: Effect.fn("Memory.roleOf")(function* (threadId: ThreadId) {
      return (yield* sessionOf(threadId)).role;
    }),
    ingest: Effect.fn("Memory.ingest")(function* (threadId: ThreadId) {
      const session = yield* sessionOf(threadId);
      yield* ingest(session);
      // A remote worker's last turn has no next turn to carry its entries home, so they go now.
      if (session.home !== undefined) {
        const unsent = yield* unsentEntries(session);
        if (unsent.entries.length === 0) return;
        yield* callHome(session, session.home, { type: "log", entries: unsent.entries }).pipe(
          Effect.andThen(markSent(session.threadId, unsent.last)),
          Effect.catchCause((cause) =>
            Effect.logWarning("A remote worker's entries did not reach home yet.", { cause }),
          ),
        );
      }
    }),
    prepareTurn,
    zoom,
    search,
    date,
    rebuild,
    pins,
    changes: Stream.fromPubSub(changes),
    answerSuggestion,
    pinText,
    pinMessage,
    setPinRemoved,
    pinsUsed,
    redact,
    redactSecret,
    keepSecret,
    redactMessage,
    secrets,
  });
});

/** Keys of every node a timeline's tree can have: each aligned block of its entries. */
function treeKeys(entries: ReadonlyArray<LineEntry>): ReadonlyArray<string> {
  const keys: Array<string> = [];
  for (let level = 0; 2 ** level <= entries.length; level += 1) {
    const span = 2 ** level;
    for (let first = 0; first + span <= entries.length; first += span) {
      keys.push(nodeKey(entries, { first, level }));
    }
  }
  return keys;
}

export const layer = Layer.effect(Memory, make);
