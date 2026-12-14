// oxlint-disable effecttsgo/node-builtin-import -- text recognition runs in an osascript process.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import type { ChatAttachment } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { NODE } from "./Lines.ts";

/**
 * Attachments (DESIGN 3.12): copied into memory's own store under their content hash, given a
 * mechanical line, and read for text in the background.
 */

/** The largest attachment copied into the store; a larger one is kept by its path. */
export const ATTACH = 100 * 1024 * 1024;
/** The most extracted text kept per attachment, in characters, as for tool results. */
const TEXT_CAP = 30_000;
const RECOGNITION_TIMEOUT_MS = 180_000;

export class AttachmentError extends Schema.TaggedError<AttachmentError>()("AttachmentError", {
  cause: Schema.Defect(),
}) {}

export interface StoredAttachment {
  readonly hash: string;
  /** Where the agent can open it: the store's copy, or the original past ATTACH. */
  readonly path: string;
  readonly sizeBytes: number;
}

/** Copies a file into the store under its SHA-256, once per content. */
export const storeAttachment = (source: string, storeDir: string, extension: string) =>
  Effect.try({
    try: (): StoredAttachment => {
      const sizeBytes = NodeFS.statSync(source).size;
      const hash = NodeCrypto.createHash("sha256")
        .update(NodeFS.readFileSync(source))
        .digest("hex");
      if (sizeBytes > ATTACH) return { hash, path: source, sizeBytes };
      NodeFS.mkdirSync(storeDir, { recursive: true });
      const path = `${storeDir}/${hash}${extension}`;
      if (!NodeFS.existsSync(path)) NodeFS.copyFileSync(source, path);
      return { hash, path, sizeBytes };
    },
    catch: (cause) => new AttachmentError({ cause }),
  });

const TEXT_EXTENSIONS = new Set([
  "txt",
  "md",
  "markdown",
  "csv",
  "tsv",
  "json",
  "jsonl",
  "yaml",
  "yml",
  "toml",
  "xml",
  "html",
  "htm",
  "css",
  "js",
  "jsx",
  "ts",
  "tsx",
  "mjs",
  "cjs",
  "py",
  "rb",
  "rs",
  "go",
  "java",
  "kt",
  "swift",
  "c",
  "h",
  "cc",
  "cpp",
  "hpp",
  "cs",
  "php",
  "sh",
  "zsh",
  "bash",
  "sql",
  "lean",
  "bend",
  "ini",
  "cfg",
  "conf",
  "log",
  "env",
  "gitignore",
  "dockerfile",
  "makefile",
  "tex",
]);

const extensionOf = (name: string) => name.split(".").at(-1)?.toLowerCase() ?? "";

export function isTextFile(attachment: ChatAttachment): boolean {
  return (
    attachment.type === "file" &&
    ((attachment as { mimeType?: string }).mimeType?.startsWith("text/") === true ||
      TEXT_EXTENSIONS.has(extensionOf(attachment.name)))
  );
}

export function isPdf(attachment: ChatAttachment): boolean {
  return extensionOf(attachment.name) === "pdf";
}

// PDF text through PDFKit, and on-device recognition (Vision) for images and for PDF pages with
// no text layer. Prints JSON: {"text": "...", "pages": n}.
const RECOGNIZE_SCRIPT = `
ObjC.import("Foundation"); ObjC.import("AppKit"); ObjC.import("PDFKit"); ObjC.import("Vision");
function recognize(handler) {
  const request = $.VNRecognizeTextRequest.alloc.init;
  request.recognitionLevel = 0;
  handler.performRequestsError($([request]), null);
  const results = request.results, lines = [];
  for (let i = 0; i < results.count; i++) lines.push(ObjC.unwrap(results.objectAtIndex(i).topCandidates(1).firstObject.string));
  return lines.join("\\n");
}
function run(argv) {
  const path = argv[0], url = $.NSURL.fileURLWithPath(path);
  if (path.toLowerCase().endsWith(".pdf")) {
    const doc = $.PDFDocument.alloc.initWithURL(url);
    if (doc.isNil()) return JSON.stringify({ text: "", pages: 0 });
    const pages = [];
    for (let i = 0; i < doc.pageCount; i++) {
      const page = doc.pageAtIndex(i);
      let text = page.string.isNil() ? "" : ObjC.unwrap(page.string);
      if (text.trim() === "") {
        const image = page.thumbnailOfSizeForBox($.NSMakeSize(1600, 2200), 0);
        const cg = image.CGImageForProposedRectContextHints(null, null, null);
        text = recognize($.VNImageRequestHandler.alloc.initWithCGImageOptions(cg, $()));
      }
      pages.push(text);
    }
    return JSON.stringify({ text: pages.join("\\n"), pages: doc.pageCount });
  }
  return JSON.stringify({ text: recognize($.VNImageRequestHandler.alloc.initWithURLOptions(url, $())), pages: 0 });
}`;

export interface AttachmentText {
  readonly text: string;
  readonly pages: number;
}

const recognize = (path: string) =>
  Effect.callback<AttachmentText, AttachmentError>((resume) => {
    const child = NodeChildProcess.execFile(
      "osascript",
      ["-l", "JavaScript", "-e", RECOGNIZE_SCRIPT, path],
      { timeout: RECOGNITION_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => {
        if (error) return resume(Effect.fail(new AttachmentError({ cause: error })));
        try {
          resume(Effect.succeed(JSON.parse(stdout) as AttachmentText));
        } catch (cause) {
          resume(Effect.fail(new AttachmentError({ cause })));
        }
      },
    );
    return Effect.sync(() => child.kill());
  });

/**
 * The text of an attachment: read from text files, from PDFs, and recognized from images. Text
 * recognition needs macOS; elsewhere images and scanned pages give no text.
 */
export const extractText = Effect.fn("Attachments.extractText")(
  function* (
    attachment: ChatAttachment,
    path: string,
    documentText: (path: string) => Effect.Effect<string | undefined>,
  ) {
    if (isTextFile(attachment)) {
      return { text: NodeFS.readFileSync(path, "utf8"), pages: 0 };
    }
    if (attachment.type === "image" || isPdf(attachment)) {
      if ((yield* HostProcess.Platform) !== "darwin") return { text: "", pages: 0 };
      return yield* recognize(path);
    }
    const sidecar = yield* documentText(path);
    return { text: sidecar === undefined ? "" : NodeFS.readFileSync(sidecar, "utf8"), pages: 0 };
  },
  Effect.map(({ text, pages }: AttachmentText) => ({ text: text.slice(0, TEXT_CAP), pages })),
  Effect.orElseSucceed(() => ({ text: "", pages: 0 })),
);

/** `image: error.png: "TypeError: cannot read…"` or `file: contract.pdf (12 pages)`. */
export function attachmentLine(
  attachment: Pick<ChatAttachment, "type" | "name">,
  extracted: AttachmentText,
): string {
  const kind = attachment.type === "image" ? "image" : "file";
  const head = `${kind}: ${attachment.name}${extracted.pages > 0 ? ` (${extracted.pages} pages)` : ""}`;
  const flat = extracted.text.replace(/\s+/gu, " ").trim();
  if (flat === "") return head;
  // The quote takes what is left of NODE, cut on a character, never inside one.
  let quote = flat;
  while (Buffer.byteLength(`${head}: "${quote}…"`) > NODE && quote.length > 0) {
    quote = quote.slice(0, Math.floor(quote.length * 0.9));
  }
  return quote.length === flat.length ? `${head}: "${quote}"` : `${head}: "${quote}…"`;
}
