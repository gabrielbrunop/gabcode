/** Finds and reads an import's files on the server's machine, then converts them (DESIGN 3.11). */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- content hashes of imported items.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import {
  chatgptExport,
  claudeCodeTranscript,
  claudeExport,
  gabcodeLines,
  gabmemItems,
  gabmemMemory,
  type GabmemMemory,
  type ImportConversation,
  type ImportFormat,
  type ImportItem,
} from "./Converters.ts";

export class SourceError extends Schema.TaggedError<SourceError>()("SourceError", {
  message: Schema.String,
}) {}

const sha256 = (...parts: ReadonlyArray<string>) => {
  const hash = NodeCrypto.createHash("sha256");
  for (const part of parts) hash.update(part).update("\0");
  return hash.digest("hex");
};

/** A conversation's content hash: the same source and entries hash the same. */
export const conversationHash = (conversation: ImportConversation) =>
  sha256("conversation", conversation.source, JSON.stringify(conversation.entries));

/** A gabmem memory's content hash: an edited memory imports again as new. */
export const gabmemHash = (memory: GabmemMemory) => sha256("gabmem", memory.id, memory.text);

export class Sources extends Context.Service<
  Sources,
  {
    /** The format of a file or folder, from what it holds. */
    readonly detect: (path: string) => Effect.Effect<Exclude<ImportFormat, "auto">, SourceError>;
    readonly read: (input: {
      readonly path: string;
      readonly format: ImportFormat;
      readonly projectId: string | null;
    }) => Effect.Effect<ReadonlyArray<ImportItem>, SourceError>;
  }
>()("t3/gabcode/import/Sources") {}

export const layer = Layer.effect(
  Sources,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fail = (message: string) => new SourceError({ message });

    const isDirectory = (target: string) =>
      fs.stat(target).pipe(
        Effect.map((info) => info.type === "Directory"),
        Effect.orElseSucceed(() => false),
      );
    const isFile = (target: string) =>
      fs.stat(target).pipe(
        Effect.map((info) => info.type === "File"),
        Effect.orElseSucceed(() => false),
      );
    const readText = (target: string) =>
      fs
        .readFileString(target)
        .pipe(Effect.mapError((cause) => fail(`${target}: ${cause.message}`)));

    /** Files with an extension in a folder and its subfolders, or the file itself. */
    const filesWith = Effect.fn("Sources.filesWith")(function* (root: string, extension: string) {
      if (yield* isFile(root)) return [root];
      const names = yield* fs
        .readDirectory(root, { recursive: true })
        .pipe(Effect.mapError((cause) => fail(`${root}: ${cause.message}`)));
      return names
        .filter((name) => name.endsWith(`.${extension}`))
        .map((name) => path.join(root, name))
        .toSorted();
    });

    const exportFile = Effect.fn("Sources.exportFile")(function* (target: string) {
      const file = (yield* isDirectory(target)) ? path.join(target, "conversations.json") : target;
      if (!(yield* isFile(file)))
        return yield* fail(`There is no conversations.json in ${target}.`);
      return file;
    });

    const detect: Sources["Service"]["detect"] = Effect.fn("Sources.detect")(function* (target) {
      if (yield* isDirectory(target)) {
        if (
          (yield* isFile(path.join(target, "gabmem.yaml"))) &&
          (yield* isDirectory(path.join(target, "memories")))
        )
          return "gabmem" as const;
        if (yield* isFile(path.join(target, "conversations.json")))
          return yield* detect(path.join(target, "conversations.json"));
        if ((yield* filesWith(target, "jsonl")).length > 0) return "claude_code" as const;
        return yield* fail(`Nothing to import was found in ${target}.`);
      }
      const head = (yield* readText(target)).slice(0, 200_000);
      if (head.includes('"mapping"')) return "chatgpt_export" as const;
      if (head.includes('"chat_messages"')) return "claude_export" as const;
      if (head.includes('"entries"') && head.includes('"source"')) return "gabcode" as const;
      if (head.includes('"sessionId"')) return "claude_code" as const;
      return yield* fail(`The format of ${target} is not one GabCode reads.`);
    });

    const readConversations = Effect.fn("Sources.readConversations")(function* (
      format: "gabcode" | "claude_code" | "claude_export" | "chatgpt_export",
      target: string,
    ) {
      switch (format) {
        case "gabcode": {
          // One import file, or a folder of them.
          const out: Array<ImportConversation> = [];
          for (const file of yield* filesWith(target, "jsonl")) {
            const text = yield* readText(file);
            out.push(
              ...(yield* Effect.try({
                try: () => gabcodeLines(text),
                catch: (cause) => fail(`${file}: ${String(cause)}`),
              })),
            );
          }
          return out;
        }
        case "claude_code": {
          const out: Array<ImportConversation> = [];
          for (const file of yield* filesWith(target, "jsonl"))
            out.push(claudeCodeTranscript(yield* readText(file), path.basename(file, ".jsonl")));
          return out;
        }
        case "claude_export":
          return claudeExport(yield* readText(yield* exportFile(target)));
        case "chatgpt_export":
          return chatgptExport(yield* readText(yield* exportFile(target)));
      }
    });

    const read: Sources["Service"]["read"] = Effect.fn("Sources.read")(function* (input) {
      const format = input.format === "auto" ? yield* detect(input.path) : input.format;
      if (format === "gabmem") {
        const files = yield* filesWith(path.join(input.path, "memories"), "md");
        const memories: Array<GabmemMemory> = [];
        for (const file of files) {
          const memory = gabmemMemory(yield* readText(file));
          if (memory !== undefined) memories.push(memory);
        }
        return gabmemItems(memories, gabmemHash);
      }
      if (input.projectId === null) return yield* fail("Choose the project the import goes to.");
      const conversations = yield* readConversations(format, input.path);
      const projectId = input.projectId;
      return conversations
        .filter((conversation) => conversation.entries.length > 0)
        .map((conversation): ImportItem => ({
          type: "conversation",
          hash: conversationHash(conversation),
          source: conversation.source,
          project: { kind: "id", projectId },
          entries: conversation.entries,
        }));
    });

    return Sources.of({ detect, read });
  }),
);
