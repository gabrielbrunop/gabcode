/**
 * Redaction (DESIGN 3.8): text leaves memory in place, overwritten by a marker of the same byte
 * length, so offsets and tree shapes stay valid. These are the pure parts: the marker, the
 * secret scan, and the rewrite of stored JSON.
 */

import { byteLength } from "./Lines.ts";

const MARK = "[redacted]";

/** A marker with the same UTF-8 length as `text`: `[redacted]` padded with `*`, or cut. */
export function mask(text: string): string {
  const size = byteLength(text);
  return size <= MARK.length ? MARK.slice(0, size) : MARK.padEnd(size, "*");
}

/** Replaces every occurrence of every secret in `text` with its marker. */
export function maskIn(text: string, secrets: ReadonlyArray<string>): string {
  let out = text;
  // Longer secrets first, so a secret inside another is not masked before the whole is.
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    if (secret === "") continue;
    out = out.split(secret).join(mask(secret));
  }
  return out;
}

/** Masks the secrets in every string of a JSON value, keys included. */
export function maskJson(value: unknown, secrets: ReadonlyArray<string>): unknown {
  if (typeof value === "string") return maskIn(value, secrets);
  if (Array.isArray(value)) return value.map((item) => maskJson(item, secrets));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [maskIn(key, secrets), maskJson(item, secrets)]),
    );
  }
  return value;
}

/** Masks secrets inside stored JSON text; the result is still valid JSON. */
export function maskJsonText(json: string, secrets: ReadonlyArray<string>): string {
  if (!secrets.some((secret) => secret !== "" && containsEscaped(json, secret))) return json;
  return JSON.stringify(maskJson(JSON.parse(json), secrets));
}

function containsEscaped(json: string, secret: string): boolean {
  return json.includes(secret) || json.includes(JSON.stringify(secret).slice(1, -1));
}

/**
 * The secrets a whole-entry redaction removes from the stores it was read from. Entry text is
 * built from a turn item (tags, exit codes), so the item's own strings carry it line by line.
 */
export function entrySecrets(text: string): ReadonlyArray<string> {
  return [
    ...new Set(
      text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length >= 6),
    ),
  ];
}

export interface SuspectedSecret {
  /** What kind of secret it looks like, for the user. */
  readonly label: string;
  /** The exact text that would be redacted. */
  readonly text: string;
}

const PATTERNS: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
  {
    label: "private key",
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu,
  },
  { label: "AWS access key", pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/gu },
  {
    label: "GitHub token",
    pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/gu,
  },
  { label: "API key", pattern: /\b(?:sk|pk|rk)-(?:live-|test-|proj-|ant-)?[A-Za-z0-9_-]{20,}\b/gu },
  { label: "Slack token", pattern: /\bxox[abposr]-[A-Za-z0-9-]{10,}\b/gu },
  { label: "Google API key", pattern: /\bAIza[0-9A-Za-z_-]{35}\b/gu },
  {
    label: "JSON web token",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/gu,
  },
  {
    label: "password",
    pattern: /\b(?:password|passwd|pwd|secret|token|api[_-]?key)\s*[:=]\s*["']?([^\s"']{8,})/giu,
  },
  { label: "credentials in a URL", pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:([^\s/@]{4,})@/giu },
];

/** Likely secrets in a text, each once, for the user to redact or keep. */
export function scanSecrets(text: string): ReadonlyArray<SuspectedSecret> {
  const found = new Map<string, SuspectedSecret>();
  for (const { label, pattern } of PATTERNS) {
    for (const match of text.matchAll(pattern)) {
      // A pattern with a group names only the value, not the `password=` before it.
      const secret = match[1] ?? match[0];
      if (!found.has(secret)) found.set(secret, { label, text: secret });
    }
  }
  return [...found.values()];
}
