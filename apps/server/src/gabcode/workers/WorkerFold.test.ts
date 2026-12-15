import { ThreadId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import { foldWorkers, isProgress, scopesOverlap, type WorkerEvent } from "./WorkerFold.ts";

const worker = ThreadId.make("worker-1");
const at = "2026-12-14T10:00:00.000Z";

let items = 0;
const item = (fields: Record<string, unknown>) =>
  ({
    id: `item-${(items += 1)}`,
    threadId: worker,
    runId: "run-x",
    ordinal: 0,
    startedAt: at,
    updatedAt: at,
    ...fields,
  }) as unknown as OrchestrationV2TurnItem;

describe("foldWorkers", () => {
  it("a report ends the task, and an open question makes a working worker wait", () => {
    const asked: WorkerEvent = {
      type: "asked",
      threadId: worker,
      at,
      questionId: "q1",
      question: "Which database?",
      options: ["sqlite", "postgres"],
      recommended: "sqlite",
    };
    expect(foldWorkers([asked]).workers.get(worker)?.state).toBe("waiting");
    const answered: WorkerEvent = {
      type: "answered",
      threadId: worker,
      at,
      questionId: "q1",
      text: "sqlite",
      by: "user",
    };
    expect(foldWorkers([asked, answered]).workers.get(worker)?.state).toBe("working");
    const done = foldWorkers([
      asked,
      answered,
      { type: "reported", threadId: worker, at, text: "ok" },
    ]);
    expect(done.workers.get(worker)).toMatchObject({ state: "done", reports: 1, lastReport: "ok" });
  });

  it("counts restarts without progress and resets on progress", () => {
    const restart = (runId: string, progress: boolean): WorkerEvent => ({
      type: "restarted",
      threadId: worker,
      at,
      runId,
      progress,
    });
    const idle = foldWorkers([restart("r1", false), restart("r2", false)]);
    expect(idle.workers.get(worker)?.idleRestarts).toBe(2);
    expect([...(idle.workers.get(worker)?.handledRuns ?? [])]).toEqual(["r1", "r2"]);
    const reset = foldWorkers([restart("r1", false), restart("r2", false), restart("r3", true)]);
    expect(reset.workers.get(worker)?.idleRestarts).toBe(0);
  });

  it("stopped and stuck are final for the restart rule", () => {
    expect(
      foldWorkers([{ type: "stuck", threadId: worker, at, runId: "r3" }]).workers.get(worker)
        ?.state,
    ).toBe("stuck");
    expect(
      foldWorkers([{ type: "stopped", threadId: worker, at }]).workers.get(worker)?.state,
    ).toBe("stopped");
  });
});

describe("isProgress", () => {
  it("a file change is progress", () => {
    expect(isProgress([], [item({ type: "file_change", changes: [] })])).toBe(true);
  });

  it("repeating the same command with the same output is not progress", () => {
    const run = (id: string) =>
      item({ id, type: "command_execution", input: "pnpm test", exitCode: 1, output: "FAIL" });
    expect(isProgress([run("a")], [run("b")])).toBe(false);
    expect(
      isProgress(
        [run("a")],
        [item({ type: "command_execution", input: "pnpm test", exitCode: 0, output: "ok" })],
      ),
    ).toBe(true);
  });

  it("messages alone are not progress", () => {
    expect(isProgress([], [item({ type: "assistant_message", text: "Working on it" })])).toBe(
      false,
    );
  });
});

describe("scopesOverlap", () => {
  it("overlaps on the same path, a path inside a folder, and the whole folder", () => {
    expect(scopesOverlap(["src/parser"], ["src/parser/lexer.ts"])).toBe(true);
    expect(scopesOverlap(["./docs/"], ["docs"])).toBe(true);
    expect(scopesOverlap(["."], ["README.md"])).toBe(true);
  });

  it("does not overlap on a shared name prefix or disjoint folders", () => {
    expect(scopesOverlap(["src/parse"], ["src/parser"])).toBe(false);
    expect(scopesOverlap(["web"], ["server"])).toBe(false);
    expect(scopesOverlap([], ["src"])).toBe(false);
  });
});

describe("reopening", () => {
  it("a new message gives an ended worker its task back, with a fresh progress count", () => {
    const fold = foldWorkers([
      { type: "restarted", threadId: worker, at, runId: "r1", progress: false },
      { type: "reported", threadId: worker, at, text: "done" },
      { type: "reopened", threadId: worker, at, runId: "r2" },
    ]);
    expect(fold.workers.get(worker)).toMatchObject({
      state: "working",
      idleRestarts: 0,
      reports: 1,
    });
  });

  it("keeps a worker's scope and worktree through its states", () => {
    const fold = foldWorkers([
      { type: "scoped", threadId: worker, at, projectId: "p", paths: ["src"], worktree: true },
      { type: "reported", threadId: worker, at, text: "done" },
    ]);
    expect(fold.workers.get(worker)).toMatchObject({
      projectId: "p",
      scope: ["src"],
      worktree: true,
    });
  });
});
