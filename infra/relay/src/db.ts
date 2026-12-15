import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  RELAY_DATABASE_ORIGIN,
  RELAY_DATABASE_OWNER_STAGE,
  relayDatabaseHostname,
  relayDatabaseNames,
} from "./dbConfig.ts";
import { RelayApiZone, RelayDeploymentConfig } from "./zone.ts";

export class RelayDb extends Context.Service<
  RelayDb,
  EffectPgDatabase & {
    readonly $client: PgClient;
  }
>()("t3code-relay/db/RelayDb") {}

export class RelayTransactions extends Context.Service<
  RelayTransactions,
  {
    readonly withTransaction: RelayDb["Service"]["$client"]["withTransaction"];
  }
>()("t3code-relay/db/RelayTransactions") {
  static readonly layer = Layer.effect(
    RelayTransactions,
    Effect.gen(function* () {
      const db = yield* RelayDb;
      return RelayTransactions.of({
        withTransaction: db.$client.withTransaction,
      });
    }),
  );
}

export class ServiceTokenSecretUnavailableError extends Schema.TaggedError<ServiceTokenSecretUnavailableError>()(
  "ServiceTokenSecretUnavailableError",
  {},
) {
  override get message(): string {
    return "Cloudflare returned no secret for the relay database's Access service token; bump its clientSecretVersion to issue a new one.";
  }
}

export const RelaySchema = Drizzle.Schema("RelaySchema", {
  schema: "./src/persistence/schema.ts",
  out: "./migrations/postgres",
  dialect: "postgres",
});

/** The prod stage's tunnel, hostname and Access application; other stages only reach them. */
const RelayDatabaseTunnel = Effect.fn("RelayDb.databaseTunnel")(function* (hostname: string) {
  const zone = yield* RelayApiZone;
  // Replacing the tunnel would change the token the cluster's connector runs with.
  const tunnel = yield* Cloudflare.Tunnel.Tunnel("RelayDatabaseTunnel", {
    ingress: [{ hostname, service: RELAY_DATABASE_ORIGIN }, { service: "http_status:404" }],
  }).pipe(RemovalPolicy.retain());
  yield* Cloudflare.DNS.Record("RelayDatabaseHostname", {
    zoneId: zone.zoneId,
    name: hostname,
    type: "CNAME",
    content: Output.map(tunnel.tunnelId, (id) => `${id}.cfargotunnel.com`),
    proxied: true,
    comment: "GabCode relay database, through Cloudflare Tunnel",
  });
  // Other stages reach the same hostname with their own tokens, admitted by this one rule.
  yield* Cloudflare.Access.Application("RelayDatabaseAccessApplication", {
    type: "self_hosted",
    domain: hostname,
    policies: [{ decision: "non_identity", include: ["anyValidServiceToken"] }],
  });
  return tunnel;
});

/**
 * Postgres runs on the operator's own cluster and has no public port. Its one way in is a
 * Cloudflare Tunnel whose hostname Access opens to service tokens only; Hyperdrive and the
 * deploy's migration step each present this stage's token.
 */
export const RelayDatabaseAccess = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const { relayApiZoneName } = yield* RelayDeploymentConfig;
  const hostname = relayDatabaseHostname(relayApiZoneName);

  const tunnel =
    stage === RELAY_DATABASE_OWNER_STAGE ? yield* RelayDatabaseTunnel(hostname) : undefined;

  const serviceToken = yield* Cloudflare.Access.ServiceToken("RelayDatabaseServiceToken", {
    // An expired token takes the relay down, so it lasts until rotated on purpose.
    duration: "forever",
  });
  const clientSecret = serviceToken.clientSecret.pipe(
    Output.mapEffect((secret) =>
      secret === undefined
        ? Effect.die(new ServiceTokenSecretUnavailableError())
        : Effect.succeed(secret),
    ),
  );

  return {
    hostname,
    tunnel,
    clientId: Output.map(serviceToken.clientId, Redacted.make),
    clientSecret,
  };
});

export const RelayHyperdrive = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const access = yield* RelayDatabaseAccess;
  const names = relayDatabaseNames(stage);
  const password = yield* Config.Redacted("RELAY_DATABASE_PASSWORD");
  return yield* Cloudflare.Hyperdrive.Connection("RelayHyperdrive", {
    // Hyperdrive pools connections itself, so a PgBouncer in front of Postgres only adds work.
    // It opens every connection the limit allows; production's Postgres allows 100 in all.
    origin: Output.map(
      Output.all(access.clientId, access.clientSecret),
      ([accessClientId, accessClientSecret]) => ({
        scheme: "postgres" as const,
        host: access.hostname,
        database: names.database,
        user: names.runtimeUser,
        password,
        accessClientId,
        accessClientSecret,
      }),
    ),
    caching: {
      disabled: true,
    },
    originConnectionLimit: stage === RELAY_DATABASE_OWNER_STAGE ? 60 : 10,
  });
});
