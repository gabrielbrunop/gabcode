import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

export interface AnalyticsSource {
  readonly accountId: string;
  readonly apiToken: Redacted.Redacted<string>;
}

/**
 * Daily allowances of Cloudflare's Workers Free plan, which reset at 00:00 UTC
 * and are shared by every Worker in the account, previews included. Past the
 * Workers cap Cloudflare answers Error 1027 until midnight.
 */
export const FREE_PLAN_DAILY_LIMITS = {
  workers_requests: 100_000,
  queue_operations: 10_000,
  hyperdrive_queries: 100_000,
  durable_object_requests: 100_000,
} as const;

export type UsageResource = keyof typeof FREE_PLAN_DAILY_LIMITS;

export interface InvocationGroup {
  readonly script: string;
  readonly status: string;
  readonly requests: number;
}

export interface FreePlanUsage {
  /** Today's totals; a resource is absent when its query failed. */
  readonly daily: Partial<Record<UsageResource, number>>;
  /** Invocations of the last 15 minutes by script and outcome, where CPU overruns show. */
  readonly recentInvocations: ReadonlyArray<InvocationGroup> | undefined;
  /** CPU p99 per script over the last hour, as Cloudflare reports it (microseconds). */
  readonly cpuP99: ReadonlyArray<{ readonly script: string; readonly value: number }> | undefined;
  readonly failedQueries: ReadonlyArray<string>;
}

class UsageQueryError extends Schema.TaggedError<UsageQueryError>()("UsageQueryError", {
  dataset: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

const GraphqlResponse = Schema.Struct({
  data: Schema.NullOr(
    Schema.Struct({
      viewer: Schema.Struct({
        accounts: Schema.Array(Schema.Struct({ rows: Schema.Array(Schema.Unknown) })),
      }),
    }),
  ),
  errors: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({ message: Schema.String })))),
});

const CountRow = Schema.Struct({ count: Schema.Number });
const SumRequestsRow = Schema.Struct({ sum: Schema.Struct({ requests: Schema.Number }) });
const InvocationRow = Schema.Struct({
  sum: Schema.Struct({ requests: Schema.Number }),
  dimensions: Schema.Struct({ scriptName: Schema.String, status: Schema.String }),
});
const CpuRow = Schema.Struct({
  quantiles: Schema.Struct({ cpuTimeP99: Schema.Number }),
  dimensions: Schema.Struct({ scriptName: Schema.String }),
});

const isUsageQueryError = Schema.is(UsageQueryError);

const decodeCountRows = Schema.decodeUnknownEffect(Schema.Array(CountRow));
const decodeSumRequestsRows = Schema.decodeUnknownEffect(Schema.Array(SumRequestsRow));
const decodeInvocationRows = Schema.decodeUnknownEffect(Schema.Array(InvocationRow));
const decodeCpuRows = Schema.decodeUnknownEffect(Schema.Array(CpuRow));

// Each dataset is its own request: one unknown field would otherwise fail the
// whole document and hide every other number.
const datasetQuery = (dataset: string, filter: string, selection: string) =>
  `query ($accountTag: string!, $start: Time!, $end: Time!, $date: Date!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      rows: ${dataset}(limit: 10000, filter: { ${filter} }) { ${selection} }
    }
  }
}`;

const readRows = Effect.fn("FreePlanUsage.readRows")(
  function* (
    source: AnalyticsSource,
    dataset: string,
    query: string,
    variables: Record<string, string>,
  ) {
    const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
    const response = yield* HttpClientRequest.post(
      "https://api.cloudflare.com/client/v4/graphql",
    ).pipe(
      HttpClientRequest.bearerToken(Redacted.value(source.apiToken)),
      HttpClientRequest.bodyJsonUnsafe({
        query,
        variables: { accountTag: source.accountId, ...variables },
      }),
      client.execute,
      Effect.flatMap(HttpClientResponse.schemaBodyJson(GraphqlResponse)),
    );
    if (response.errors?.length || !response.data) {
      return yield* new UsageQueryError({
        dataset,
        cause: response.errors?.map((error) => error.message),
      });
    }
    return response.data.viewer.accounts[0]?.rows ?? [];
  },
  (effect, _source, dataset) =>
    effect.pipe(
      Effect.timeout("10 seconds"),
      Effect.mapError((cause) =>
        isUsageQueryError(cause) ? cause : new UsageQueryError({ dataset, cause }),
      ),
      Effect.tapError((error) =>
        Effect.logWarning("Cloudflare usage query failed", { dataset, cause: error.cause }),
      ),
    ),
);

const sumOf = <A>(rows: ReadonlyArray<A>, value: (row: A) => number) =>
  rows.reduce((total, row) => total + value(row), 0);

export const read = Effect.fn("FreePlanUsage.read")(function* (source: AnalyticsSource) {
  // Analytics trail real time by a minute or two.
  const end = DateTime.subtract(yield* DateTime.now, { minutes: 1 });
  const dayStart = DateTime.startOf(end, "day");
  const variables = (start: DateTime.Utc) => ({
    start: DateTime.formatIso(start),
    end: DateTime.formatIso(end),
    date: DateTime.formatIsoDateUtc(end),
  });
  const today = variables(dayStart);
  const window = "datetime_geq: $start, datetime_leq: $end";

  const results = yield* Effect.all(
    {
      workers_requests: readRows(
        source,
        "workers_requests",
        datasetQuery("workersInvocationsAdaptive", window, "sum { requests }"),
        today,
      ).pipe(
        Effect.flatMap(decodeSumRequestsRows),
        Effect.map((rows) => sumOf(rows, (row) => row.sum.requests)),
      ),
      queue_operations: readRows(
        source,
        "queue_operations",
        datasetQuery("queueMessageOperationsAdaptiveGroups", window, "count"),
        today,
      ).pipe(
        Effect.flatMap(decodeCountRows),
        Effect.map((rows) => sumOf(rows, (row) => row.count)),
      ),
      hyperdrive_queries: readRows(
        source,
        "hyperdrive_queries",
        datasetQuery("hyperdriveQueriesAdaptiveGroups", window, "count"),
        today,
      ).pipe(
        Effect.flatMap(decodeCountRows),
        Effect.map((rows) => sumOf(rows, (row) => row.count)),
      ),
      durable_object_requests: readRows(
        source,
        "durable_object_requests",
        datasetQuery("durableObjectsInvocationsAdaptiveGroups", "date: $date", "sum { requests }"),
        today,
      ).pipe(
        Effect.flatMap(decodeSumRequestsRows),
        Effect.map((rows) => sumOf(rows, (row) => row.sum.requests)),
      ),
      recentInvocations: readRows(
        source,
        "recent_invocations",
        datasetQuery(
          "workersInvocationsAdaptive",
          window,
          "sum { requests } dimensions { scriptName status }",
        ),
        variables(DateTime.subtract(end, { minutes: 15 })),
      ).pipe(
        Effect.flatMap(decodeInvocationRows),
        Effect.map((rows) =>
          rows.map((row) => ({
            script: row.dimensions.scriptName,
            status: row.dimensions.status,
            requests: row.sum.requests,
          })),
        ),
      ),
      cpuP99: readRows(
        source,
        "cpu_p99",
        datasetQuery(
          "workersInvocationsAdaptive",
          window,
          "quantiles { cpuTimeP99 } dimensions { scriptName }",
        ),
        variables(DateTime.subtract(end, { hours: 1 })),
      ).pipe(
        Effect.flatMap(decodeCpuRows),
        Effect.map((rows) =>
          rows.map((row) => ({
            script: row.dimensions.scriptName,
            value: row.quantiles.cpuTimeP99,
          })),
        ),
      ),
    },
    { concurrency: "unbounded", mode: "result" },
  );

  const failedQueries: Array<string> = [];
  const value = <A>(name: string, result: (typeof results)[keyof typeof results]) => {
    if (result._tag === "Success") return result.success as A;
    failedQueries.push(name);
    return undefined;
  };
  const daily: Partial<Record<UsageResource, number>> = {};
  for (const resource of Object.keys(FREE_PLAN_DAILY_LIMITS) as Array<UsageResource>) {
    const total = value<number>(resource, results[resource]);
    if (total !== undefined) daily[resource] = total;
  }
  return {
    daily,
    recentInvocations: value<ReadonlyArray<InvocationGroup>>(
      "recent_invocations",
      results.recentInvocations,
    ),
    cpuP99: value<FreePlanUsage["cpuP99"]>("cpu_p99", results.cpuP99),
    failedQueries,
  } satisfies FreePlanUsage;
});

const label = (value: string) =>
  value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");

/** Prometheus text exposition, scraped by the cluster that alerts the owner. */
export const render = (usage: FreePlanUsage): string => {
  const lines: Array<string> = [
    "# HELP cloudflare_free_daily_usage Usage since 00:00 UTC of a Workers Free plan daily allowance.",
    "# TYPE cloudflare_free_daily_usage gauge",
  ];
  for (const [resource, total] of Object.entries(usage.daily)) {
    lines.push(`cloudflare_free_daily_usage{resource="${resource}"} ${total}`);
  }
  lines.push(
    "# HELP cloudflare_free_daily_limit The Workers Free plan's daily allowance.",
    "# TYPE cloudflare_free_daily_limit gauge",
  );
  for (const [resource, limit] of Object.entries(FREE_PLAN_DAILY_LIMITS)) {
    lines.push(`cloudflare_free_daily_limit{resource="${resource}"} ${limit}`);
  }
  lines.push(
    "# HELP cloudflare_worker_requests_15m Requests in the last 15 minutes by script and outcome.",
    "# TYPE cloudflare_worker_requests_15m gauge",
  );
  for (const group of usage.recentInvocations ?? []) {
    lines.push(
      `cloudflare_worker_requests_15m{script="${label(group.script)}",status="${label(group.status)}"} ${group.requests}`,
    );
  }
  lines.push(
    "# HELP cloudflare_worker_cpu_p99_microseconds CPU time p99 over the last hour (Free plan allows 10000).",
    "# TYPE cloudflare_worker_cpu_p99_microseconds gauge",
  );
  for (const sample of usage.cpuP99 ?? []) {
    lines.push(
      `cloudflare_worker_cpu_p99_microseconds{script="${label(sample.script)}"} ${sample.value}`,
    );
  }
  lines.push(
    "# HELP cloudflare_usage_query_failed 1 when a Cloudflare analytics query failed this scrape.",
    "# TYPE cloudflare_usage_query_failed gauge",
  );
  for (const dataset of [...Object.keys(FREE_PLAN_DAILY_LIMITS), "recent_invocations", "cpu_p99"]) {
    lines.push(
      `cloudflare_usage_query_failed{dataset="${dataset}"} ${usage.failedQueries.includes(dataset) ? 1 : 0}`,
    );
  }
  return `${lines.join("\n")}\n`;
};

const digest = (value: string) =>
  Effect.promise(() =>
    globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  ).pipe(Effect.map((bytes) => new Uint8Array(bytes)));

// Comparing digests keeps the check's timing independent of where the bearer differs.
const sameSecret = Effect.fn("FreePlanUsage.sameSecret")(function* (a: string, b: string) {
  const [left, right] = yield* Effect.all([digest(a), digest(b)]);
  let difference = 0;
  for (let index = 0; index < left.length; index++) difference |= left[index]! ^ right[index]!;
  return difference === 0;
});

/**
 * `GET /internal/usage`, scraped by the cluster's Prometheus with a bearer
 * token. A deploy without the token answers 404, as if the route did not exist.
 */
export const layerRoute = (options: {
  readonly token: Redacted.Redacted<string> | undefined;
  readonly source: Effect.Effect<AnalyticsSource>;
}) =>
  HttpRouter.add(
    "GET",
    "/internal/usage",
    Effect.gen(function* () {
      if (!options.token) return HttpServerResponse.empty({ status: 404 });
      const request = yield* HttpServerRequest.HttpServerRequest;
      const presented = (request.headers["authorization"] ?? "").replace(/^Bearer /, "");
      if (!(yield* sameSecret(presented, Redacted.value(options.token)))) {
        return HttpServerResponse.empty({ status: 401 });
      }
      const usage = yield* options.source.pipe(
        Effect.flatMap(read),
        Effect.provide(FetchHttpClient.layer),
      );
      return HttpServerResponse.text(render(usage), {
        contentType: "text/plain; version=0.0.4",
        headers: { "cache-control": "no-store" },
      });
    }),
  );
