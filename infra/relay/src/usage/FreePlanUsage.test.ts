import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as FreePlanUsage from "./FreePlanUsage.ts";

const SOURCE = { accountId: "account-1", apiToken: Redacted.make("token") };

// Answers each analytics dataset with fixed rows, or a GraphQL error for those listed as broken.
const fakeAnalytics = (broken: ReadonlyArray<string>) =>
  HttpClient.make((request) => {
    const body =
      request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
    const { query } = JSON.parse(body) as { query: string };
    const dataset = /rows: (\w+)/.exec(query)?.[1] ?? "";
    const rowsFor = (): ReadonlyArray<unknown> => {
      switch (dataset) {
        case "workersInvocationsAdaptive":
          if (query.includes("cpuTimeP99")) {
            return [{ quantiles: { cpuTimeP99: 4200 }, dimensions: { scriptName: "relay" } }];
          }
          if (query.includes("dimensions")) {
            return [
              { sum: { requests: 40 }, dimensions: { scriptName: "relay", status: "success" } },
              { sum: { requests: 2 }, dimensions: { scriptName: "relay", status: "exceededCpu" } },
            ];
          }
          return [{ sum: { requests: 61_000 } }, { sum: { requests: 1_000 } }];
        case "queueMessageOperationsAdaptiveGroups":
          return [{ count: 900 }];
        case "hyperdriveQueriesAdaptiveGroups":
          return [{ count: 12_000 }];
        default:
          return [{ sum: { requests: 7 } }];
      }
    };
    const payload = broken.includes(dataset)
      ? { data: null, errors: [{ message: `unknown field ${dataset}` }] }
      : { data: { viewer: { accounts: [{ rows: rowsFor() }] } } };
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
  });

const readWith = (broken: ReadonlyArray<string>) =>
  FreePlanUsage.read(SOURCE).pipe(
    Effect.provideService(HttpClient.HttpClient, fakeAnalytics(broken)),
  );

describe("FreePlanUsage", () => {
  it.effect("sums today's usage per allowance and reports CPU overruns by outcome", () =>
    Effect.gen(function* () {
      const usage = yield* readWith([]);
      expect(usage.daily).toEqual({
        workers_requests: 62_000,
        queue_operations: 900,
        hyperdrive_queries: 12_000,
        durable_object_requests: 7,
      });
      expect(usage.failedQueries).toEqual([]);

      const text = FreePlanUsage.render(usage);
      expect(text).toContain('cloudflare_free_daily_usage{resource="workers_requests"} 62000');
      expect(text).toContain('cloudflare_free_daily_limit{resource="queue_operations"} 10000');
      expect(text).toContain(
        'cloudflare_worker_requests_15m{script="relay",status="exceededCpu"} 2',
      );
      expect(text).toContain('cloudflare_worker_cpu_p99_microseconds{script="relay"} 4200');
      expect(text).toContain('cloudflare_usage_query_failed{dataset="queue_operations"} 0');
    }),
  );

  it.effect("keeps the other numbers when one dataset's query fails", () =>
    Effect.gen(function* () {
      const usage = yield* readWith(["queueMessageOperationsAdaptiveGroups"]);
      expect(usage.daily.queue_operations).toBeUndefined();
      expect(usage.daily.hyperdrive_queries).toBe(12_000);
      expect(usage.failedQueries).toEqual(["queue_operations"]);

      const text = FreePlanUsage.render(usage);
      expect(text).toContain('cloudflare_usage_query_failed{dataset="queue_operations"} 1');
      expect(text).not.toContain('cloudflare_free_daily_usage{resource="queue_operations"}');
    }),
  );
});
