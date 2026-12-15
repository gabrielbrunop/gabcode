import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

export interface HyperdriveAnalyticsSource {
  readonly accountId: string;
  readonly apiToken: Redacted.Redacted<string>;
  readonly configId: string;
}

export class DatabaseHealthError extends Schema.TaggedError<DatabaseHealthError>()(
  "DatabaseHealthError",
  { reason: Schema.String },
) {
  override get message() {
    return this.reason;
  }
}

const PoolSizes = Schema.Struct({
  data: Schema.NullOr(
    Schema.Struct({
      viewer: Schema.Struct({
        accounts: Schema.Array(
          Schema.Struct({
            hyperdrivePoolSizesAdaptiveGroups: Schema.Array(
              Schema.Struct({
                max: Schema.Struct({
                  maxPoolSize: Schema.Number,
                  currentPoolSize: Schema.Number,
                  waitingClients: Schema.Number,
                }),
              }),
            ),
          }),
        ),
      }),
    }),
  ),
  errors: Schema.optional(Schema.NullOr(Schema.Array(Schema.Struct({ message: Schema.String })))),
});

const POOL_SIZES_QUERY = `query ($accountTag: string!, $configId: string!, $start: Time!, $end: Time!) {
  viewer {
    accounts(filter: { accountTag: $accountTag }) {
      hyperdrivePoolSizesAdaptiveGroups(limit: 1, filter: { configId: $configId, datetime_geq: $start, datetime_leq: $end }) {
        max { maxPoolSize currentPoolSize waitingClients }
      }
    }
  }
}`;

const readPoolSizes = Effect.fn("DatabaseHealth.readPoolSizes")(function* (
  source: HyperdriveAnalyticsSource,
) {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);
  // Analytics trail real time by a minute or two.
  const end = DateTime.subtract(yield* DateTime.now, { minutes: 1 });
  const start = DateTime.subtract(end, { minutes: 5 });
  const response = yield* HttpClientRequest.post(
    "https://api.cloudflare.com/client/v4/graphql",
  ).pipe(
    HttpClientRequest.bearerToken(Redacted.value(source.apiToken)),
    HttpClientRequest.bodyJsonUnsafe({
      query: POOL_SIZES_QUERY,
      variables: {
        accountTag: source.accountId,
        configId: source.configId,
        start: DateTime.formatIso(start),
        end: DateTime.formatIso(end),
      },
    }),
    client.execute,
    Effect.flatMap(HttpClientResponse.schemaBodyJson(PoolSizes)),
  );
  if (response.errors?.length) {
    return yield* new DatabaseHealthError({ reason: "Hyperdrive analytics returned errors" });
  }
  const group = response.data?.viewer.accounts[0]?.hyperdrivePoolSizesAdaptiveGroups[0];
  if (!group) return yield* new DatabaseHealthError({ reason: "No Hyperdrive pool samples" });
  return group.max;
});

const isDatabaseHealthError = Schema.is(DatabaseHealthError);

const reportFailure = (source: string) => (error: { readonly _tag: string }) =>
  Effect.logWarning(`Database health: could not read ${source}`, {
    error: error._tag,
    ...(isDatabaseHealthError(error) ? { reason: error.reason } : {}),
  }).pipe(
    Effect.andThen(
      Effect.annotateCurrentSpan({ [`relay.database_health.${source}_failed`]: true }),
    ),
  );

/**
 * Records Hyperdrive pool pressure on the cron span, where the relay monitors
 * read it. Postgres itself is watched by the cluster it runs in.
 */
export const sample = (source: Effect.Effect<HyperdriveAnalyticsSource>) =>
  source.pipe(
    Effect.flatMap(readPoolSizes),
    Effect.timeout("20 seconds"),
    Effect.flatMap((pool) =>
      Effect.annotateCurrentSpan({
        "relay.database_health.hyperdrive_waiting_clients_max": pool.waitingClients,
        "relay.database_health.hyperdrive_pool_size_max": pool.currentPoolSize,
        "relay.database_health.hyperdrive_pool_limit": pool.maxPoolSize,
      }),
    ),
    Effect.catch(reportFailure("hyperdrive")),
    Effect.withSpan("relay.database_health.sample"),
  );
