// oxlint-disable effecttsgo/node-builtin-import -- runs cloudflared as a child process and probes its local port; Effect has no stable process API here.
import * as NodeChildProcess from "node:child_process";
import * as NodeNet from "node:net";

import * as PgClient from "@effect/sql-pg/PgClient";
import * as Alchemy from "alchemy";
import * as PgDrizzle from "drizzle-orm/effect-postgres";
import { migrate } from "drizzle-orm/effect-postgres/migrator";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

export interface RelayMigrationsInput {
  readonly hostname: string;
  readonly accessClientId: Redacted.Redacted<string>;
  readonly accessClientSecret: Redacted.Redacted<string>;
  readonly database: string;
  readonly user: string;
  readonly password: Redacted.Redacted<string>;
  /** Migration names from the Drizzle schema; a new one is what makes this Action run again. */
  readonly migrations: ReadonlyArray<string>;
}

export class DatabaseTunnelError extends Schema.TaggedError<DatabaseTunnelError>()(
  "DatabaseTunnelError",
  { reason: Schema.String },
) {
  override get message(): string {
    return `Could not open the relay database tunnel: ${this.reason}`;
  }
}

const freeLocalPort = Effect.callback<number, DatabaseTunnelError>((resume) => {
  const server = NodeNet.createServer();
  server.once("error", (cause) =>
    resume(Effect.fail(new DatabaseTunnelError({ reason: String(cause) }))),
  );
  server.listen(0, "127.0.0.1", () => {
    const address = server.address();
    const port = typeof address === "object" && address !== null ? address.port : 0;
    server.close(() => resume(Effect.succeed(port)));
  });
});

const acceptsConnections = (port: number) =>
  Effect.callback<void, DatabaseTunnelError>((resume) => {
    const socket = NodeNet.connect(port, "127.0.0.1");
    socket.once("connect", () => {
      socket.destroy();
      resume(Effect.void);
    });
    socket.once("error", () =>
      resume(Effect.fail(new DatabaseTunnelError({ reason: "cloudflared is not listening yet" }))),
    );
  });

/**
 * `cloudflared access tcp` presents the service token to Access and exposes the database on a
 * local port for as long as the scope lives. The token goes through its environment, never argv.
 */
const openTunnel = Effect.fn("RelayMigrations.openTunnel")(function* (input: RelayMigrationsInput) {
  const port = yield* freeLocalPort;
  yield* Effect.acquireRelease(
    Effect.sync(() =>
      NodeChildProcess.spawn(
        "cloudflared",
        ["access", "tcp", "--hostname", input.hostname, "--url", `127.0.0.1:${port}`],
        {
          env: {
            ...process.env,
            TUNNEL_SERVICE_TOKEN_ID: Redacted.value(input.accessClientId),
            TUNNEL_SERVICE_TOKEN_SECRET: Redacted.value(input.accessClientSecret),
          },
          stdio: ["ignore", "ignore", "inherit"],
        },
      ),
    ),
    (child) => Effect.sync(() => child.kill()),
  );
  yield* acceptsConnections(port).pipe(
    // Up to 30 s for cloudflared to start listening.
    Effect.retry({ schedule: Schedule.spaced("250 millis"), times: 120 }),
  );
  return port;
});

/**
 * Applies the relay's Drizzle migrations to its Postgres database at deploy time, as the role
 * that owns the schema. Hyperdrive only ever connects as the runtime role.
 */
export const RelayMigrations = Alchemy.Action(
  "RelayMigrations",
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const migrationsFolder = yield* path.fromFileUrl(
      new URL("../migrations/postgres", import.meta.url),
    );
    return Effect.fn(function* (input: RelayMigrationsInput) {
      const port = yield* openTunnel(input);
      const pg = yield* Layer.build(
        PgClient.layer({
          host: "127.0.0.1",
          port,
          database: input.database,
          username: input.user,
          password: input.password,
          // Cloudflare already authenticates and encrypts the hop; the cluster's certificate is self-signed.
          ssl: { rejectUnauthorized: false },
        }),
      );
      const db = yield* PgDrizzle.makeWithDefaults().pipe(Effect.provideContext(pg));
      yield* migrate(db, { migrationsFolder, migrationsTable: "relay_migrations" });
      yield* Console.log(
        `Applied relay migrations to ${input.database} (${input.migrations.length} known)`,
      );
      return { database: input.database, migrations: input.migrations.length };
    }, Effect.scoped);
  }),
);
