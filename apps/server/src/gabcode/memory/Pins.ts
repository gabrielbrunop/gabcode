/**
 * Pins (DESIGN §3.9): the user's lasting instructions, kept verbatim outside the tree. Every
 * change is a record; the pins and the waiting suggestions are the fold of those records.
 */

export const PIN_TITLE_MS = 30 * 24 * 60 * 60 * 1000;
export const PIN_ARCHIVE_MS = 365 * 24 * 60 * 60 * 1000;

/** `shared` reaches every project; otherwise the project's id. */
export type PinScope = "shared" | (string & {});

export type PinEvent =
  | {
      readonly type: "suggested";
      readonly suggestionId: string;
      readonly edit: "add" | "replace" | "remove";
      readonly pinId: string | null;
      readonly text: string | null;
      readonly title: string | null;
      readonly scope: PinScope;
      /** The entry whose compaction suggested it. */
      readonly sourceSeq: number;
      readonly at: number;
    }
  | {
      readonly type: "accepted";
      readonly suggestionId: string;
      /** A new pin's id, or the pin replaced or removed. */
      readonly pinId: string;
      /** What the user accepted, which may differ from the suggestion. */
      readonly text: string | null;
      readonly title: string | null;
      readonly scope: PinScope;
      readonly at: number;
    }
  | { readonly type: "dismissed"; readonly suggestionId: string; readonly at: number }
  | {
      readonly type: "pinned";
      readonly pinId: string;
      readonly text: string;
      readonly title: string;
      readonly scope: PinScope;
      readonly sourceSeq: number | null;
      readonly at: number;
    }
  | { readonly type: "removed"; readonly pinId: string; readonly at: number }
  | { readonly type: "restored"; readonly pinId: string; readonly at: number }
  | { readonly type: "used"; readonly pinId: string; readonly at: number }
  /** A live user message was read for pin edits, whether or not it suggested any. */
  | { readonly type: "checked"; readonly sourceSeq: number; readonly at: number };

export interface Pin {
  readonly id: string;
  readonly text: string;
  readonly title: string;
  readonly scope: PinScope;
  readonly sourceSeq: number | null;
  readonly createdAt: number;
  readonly lastUsedAt: number;
  readonly removed: boolean;
}

export interface PinSuggestion {
  readonly id: string;
  readonly edit: "add" | "replace" | "remove";
  readonly pinId: string | null;
  readonly text: string | null;
  readonly title: string | null;
  readonly scope: PinScope;
  readonly sourceSeq: number;
  readonly at: number;
}

export interface PinFold {
  readonly pins: ReadonlyMap<string, Pin>;
  /** Suggestions not yet answered, oldest first. */
  readonly suggestions: ReadonlyArray<PinSuggestion>;
  /** Entries already read for pin edits. */
  readonly checked: ReadonlySet<number>;
}

export type PinState = "full" | "title" | "archived";

/** Decay follows time alone: unused for PIN_TITLE a pin shows its title, then it is archived. */
export function pinState(pin: Pin, now: number): PinState {
  const idle = now - pin.lastUsedAt;
  if (idle < PIN_TITLE_MS) return "full";
  if (idle < PIN_TITLE_MS + PIN_ARCHIVE_MS) return "title";
  return "archived";
}

export function foldPins(events: ReadonlyArray<PinEvent>): PinFold {
  const pins = new Map<string, Pin>();
  const suggestions = new Map<string, PinSuggestion>();
  const checked = new Set<number>();
  const put = (pin: Pin) => pins.set(pin.id, pin);
  for (const event of events) {
    switch (event.type) {
      case "suggested":
        suggestions.set(event.suggestionId, {
          id: event.suggestionId,
          edit: event.edit,
          pinId: event.pinId,
          text: event.text,
          title: event.title,
          scope: event.scope,
          sourceSeq: event.sourceSeq,
          at: event.at,
        });
        break;
      case "accepted": {
        const suggestion = suggestions.get(event.suggestionId);
        suggestions.delete(event.suggestionId);
        if (suggestion === undefined) break;
        const old = pins.get(event.pinId);
        if (suggestion.edit === "remove") {
          if (old !== undefined) put({ ...old, removed: true });
          break;
        }
        put({
          id: event.pinId,
          text: event.text ?? old?.text ?? "",
          title: event.title ?? old?.title ?? "",
          scope: event.scope,
          sourceSeq: suggestion.sourceSeq,
          createdAt: old?.createdAt ?? event.at,
          lastUsedAt: event.at,
          removed: false,
        });
        break;
      }
      case "dismissed":
        suggestions.delete(event.suggestionId);
        break;
      case "pinned":
        put({
          id: event.pinId,
          text: event.text,
          title: event.title,
          scope: event.scope,
          sourceSeq: event.sourceSeq,
          createdAt: event.at,
          lastUsedAt: event.at,
          removed: false,
        });
        break;
      case "removed": {
        const pin = pins.get(event.pinId);
        if (pin !== undefined) put({ ...pin, removed: true });
        break;
      }
      case "restored": {
        const pin = pins.get(event.pinId);
        // A restored pin is in use again, so an archived one comes back full.
        if (pin !== undefined) put({ ...pin, removed: false, lastUsedAt: event.at });
        break;
      }
      case "checked":
        checked.add(event.sourceSeq);
        break;
      case "used": {
        const pin = pins.get(event.pinId);
        if (pin !== undefined && !pin.removed) put({ ...pin, lastUsedAt: event.at });
        break;
      }
    }
  }
  // A suggestion about a pin that is gone has nothing left to change.
  const waiting = [...suggestions.values()].filter(
    (suggestion) =>
      suggestion.edit === "add" ||
      (suggestion.pinId !== null && pins.get(suggestion.pinId)?.removed === false),
  );
  return { pins, suggestions: waiting, checked };
}

/** The pins a project's requests carry: shared first, then the project's, oldest first. */
export function pinsInSight(
  fold: PinFold,
  projectId: string,
  now: number,
): ReadonlyArray<{ readonly pin: Pin; readonly state: Exclude<PinState, "archived"> }> {
  const inScope = [...fold.pins.values()].filter(
    (pin) => !pin.removed && (pin.scope === "shared" || pin.scope === projectId),
  );
  const ordered = [
    ...inScope.filter((pin) => pin.scope === "shared"),
    ...inScope.filter((pin) => pin.scope !== "shared"),
  ];
  return ordered.flatMap((pin) => {
    const state = pinState(pin, now);
    return state === "archived" ? [] : [{ pin, state }];
  });
}

export function renderPins(
  pins: ReadonlyArray<{ readonly pin: Pin; readonly state: Exclude<PinState, "archived"> }>,
): string {
  if (pins.length === 0) return "";
  const block = (scope: "shared" | "project") => {
    const lines = pins
      .filter(({ pin }) => (pin.scope === "shared") === (scope === "shared"))
      .map(({ pin, state }) =>
        state === "full"
          ? `[${pin.id}] ${pin.text}`
          : `[${pin.id}] ${pin.title} (unused for a while: zoom it to read it)`,
      );
    return lines;
  };
  const shared = block("shared");
  const project = block("project");
  return [
    "## Pins",
    "The user's lasting instructions, in their words. When you follow one, report it with memory_pins_used.",
    ...(shared.length > 0 ? ["### Every project", ...shared] : []),
    ...(project.length > 0 ? ["### This project", ...project] : []),
  ].join("\n");
}

/** The pins a compaction of a live user message sees, to suggest edits against. */
export function pinsForSuggestions(fold: PinFold, projectId: string): string {
  const pins = [...fold.pins.values()].filter(
    (pin) => !pin.removed && (pin.scope === "shared" || pin.scope === projectId),
  );
  if (pins.length === 0) return "Current pins: none.";
  return [
    "Current pins:",
    ...pins.map(
      (pin) => `[${pin.id}] (${pin.scope === "shared" ? "shared" : "project"}) ${pin.text}`,
    ),
  ].join("\n");
}

export const PIN_SUGGESTION_TASK = `This entry is a live message from the user. After the line, also return "pins": the pin edits it calls for, usually none.
- add: the message gives an instruction meant to last beyond this session. Give "text" in the user's own words and a short "title".
- replace: it changes an existing pin. Give "pin" and the new "text" and "title".
- remove: it cancels a pin or makes it no longer true, or a time-bound pin's period has ended. Give "pin".
- restate: it repeats what a pin already says. Give "pin".
Each edit has a "scope": "shared" when it holds for every project, such as how the user wants to be addressed, "project" when it holds for this project only.
A request for this session's task, a question or a one-off order is not a pin.`;

/** The next free pin id; ids are short because the model writes them back. */
export function nextPinId(fold: PinFold): string {
  let n = fold.pins.size + 1;
  while (fold.pins.has(`p${n}`)) n += 1;
  return `p${n}`;
}

/** A user entry typed by the user now, not a schedule, another session or an import. */
export function isLiveUserEntry(entry: {
  readonly kind: string;
  readonly text: string;
  readonly originalAt: string | null;
}): boolean {
  return (
    entry.kind === "user" &&
    entry.originalAt === null &&
    !entry.text.startsWith("[schedule]") &&
    !entry.text.startsWith("[session ") &&
    !entry.text.startsWith("[engine]")
  );
}

/** A title for a pin the user gave none: its first words. */
export function pinTitle(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length <= 60 ? flat : `${flat.slice(0, 59).trimEnd()}…`;
}
