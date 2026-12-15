// The stage whose deploy owns the database's tunnel, hostname and Access application.
export const RELAY_DATABASE_OWNER_STAGE = "prod";

// The cluster's read-write Service for the relay's CloudNativePG cluster (gab-cloud-infra/platform,
// clusters/production/gabcode/data). The tunnel's connector runs in the same namespace.
export const RELAY_DATABASE_ORIGIN = "tcp://gabcode-relay-db-rw.gabcode.svc.cluster.local:5432";

export interface RelayDatabaseNames {
  readonly database: string;
  /** Reads and writes rows; Hyperdrive connects as this role. */
  readonly runtimeUser: string;
  /** Owns the schema; only the deploy's migration step connects as this role. */
  readonly migratorUser: string;
}

/**
 * Production gets its own database with separate runtime and migration roles. Every other stage
 * shares one development database whose single owner role does both, so a preview's code can
 * never touch production rows.
 */
export function relayDatabaseNames(stage: string): RelayDatabaseNames {
  return stage === RELAY_DATABASE_OWNER_STAGE
    ? { database: "relay", runtimeUser: "relay_service", migratorUser: "relay_migrator" }
    : { database: "relay_dev", runtimeUser: "relay_dev", migratorUser: "relay_dev" };
}

export const relayDatabaseHostname = (relayApiZoneName: string): string =>
  `relay-db.${relayApiZoneName}`;
