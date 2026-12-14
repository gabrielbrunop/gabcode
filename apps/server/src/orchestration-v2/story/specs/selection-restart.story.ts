import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "../Story.ts";

describe("Spec: Selection Restart & Account Switches", () => {
  const primaryId = ProviderInstanceId.make("codex_primary");
  const modelA = { instanceId: primaryId, model: "restart-model-a" };
  const modelB = { instanceId: primaryId, model: "restart-model-b" };

  it.effect("retries a failed selection restart session open before completing", () => {
    const story = Story.make({
      name: "selection-restart-retry-open",
      defaultModel: modelA,
      providers: {
        codex_primary: {
          driver: "codex",
          scriptOpenSession: true,
          planSelectionTransition: ({ current, target }) =>
            Effect.succeed(
              current.model === target.model
                ? { type: "apply_on_next_turn" }
                : { type: "restart_session" },
            ),
        },
      },
    });
    const t1 = Thread.ref("retry-open");
    return story(
      Story.when(Thread.create(t1)),
      Story.when(Thread.send(t1, "first")),
      Story.call(Provider.openSession, { threadId: t1, model: modelA.model }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(t1, "first", { model: modelA.model }),

      // Restart active turn on model B: old turn interrupts, first replacement open fails,
      // outbox retry opens the replacement session cleanly and completes the run.
      Story.when(Thread.restart(t1, "second", { modelSelection: modelB })),
      Story.turnInterrupts(t1),
      Story.call(Provider.openSession, { threadId: t1, model: modelB.model }),
      Story.fail(Provider.openSession, Provider.openSessionError("simulated open failure")),
      Story.advance("10 seconds"),
      Story.call(Provider.openSession, { threadId: t1, model: modelB.model }),
      Story.succeed(Provider.openSession),
      Story.turnStarts(t1, "second", { model: modelB.model }),
      Story.emit(Provider.turnCompleted(t1)),

      Story.runs(t1, ["completed"]),
      Story.projection(t1, (p) => {
        assert.deepEqual(
          p.attempts.map((attempt) => attempt.status),
          ["superseded", "completed"],
        );
        assert.deepEqual(
          p.providerTurns.map((turn) => turn.status),
          ["interrupted", "completed"],
        );
        assert.isFalse(
          p.turnItems.some(
            (item) => item.type === "run_interrupt_request" || item.type === "run_interrupt_result",
          ),
        );
        assert.equal(p.runs.at(-1)?.modelSelection.model, modelB.model);
        assert.deepEqual(
          p.turnItems.flatMap((item) =>
            item.type === "user_message" && item.modelSwitch !== undefined
              ? [item.modelSwitch]
              : [],
          ),
          [{ from: modelA, to: modelB }],
        );
        const replacement = p.providerSessions.find((session) => session.model === modelB.model);
        assert.isDefined(replacement);
        assert.equal(p.providerThreads[0]?.providerSessionId, replacement.id);
        assert.notEqual(p.providerSessions[0]?.id, replacement.id);
      }),
    );
  });
});
