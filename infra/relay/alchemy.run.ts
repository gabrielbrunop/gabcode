// oxlint-disable effecttsgo/layer-merge-all-with-dependencies -- Alchemy provider helpers expose framework-owned any requirements.
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as Axiom from "@alchemy.run/axiom";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import { PublishClientConfig, tokenDigest } from "./src/clientConfig.ts";
import * as RelayDb from "./src/db.ts";
import { relayDatabaseNames } from "./src/dbConfig.ts";
import { RelayMigrations } from "./src/migrations.ts";
import { MobileSourceMapsUploadCredentials, RelayObservability } from "./src/observability.ts";
import { isPreviewStage } from "./src/previewStages.ts";
import { PreviewTunnelSweep, PreviewTunnelSweepProvider } from "./src/previewTunnelSweep.ts";
import { ManagedEndpointZone, RelayApiZone, RelayDeploymentConfig } from "./src/zone.ts";
import * as RelayWorker from "./src/worker.ts";

export default Alchemy.Stack(
  "T3CodeRelay",
  {
    providers: Layer.mergeAll(
      Axiom.providers(),
      Cloudflare.providers(),
      Drizzle.providers(),
      PreviewTunnelSweepProvider(),
    ),
    state: Cloudflare.state(),
  },
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    const schema = yield* RelayDb.RelaySchema;
    const databaseAccess = yield* RelayDb.RelayDatabaseAccess;
    const databaseNames = relayDatabaseNames(stage);
    const migrations = yield* RelayMigrations({
      hostname: databaseAccess.hostname,
      accessClientId: databaseAccess.clientId,
      accessClientSecret: databaseAccess.clientSecret,
      database: databaseNames.database,
      user: databaseNames.migratorUser,
      password: yield* Config.Redacted("RELAY_DATABASE_MIGRATOR_PASSWORD"),
      migrations: schema.migrations,
    });
    const hyperdrive = yield* RelayDb.RelayHyperdrive;
    const managedEndpointZone = yield* ManagedEndpointZone.pipe(Effect.orDie);
    const relayApiZone = yield* RelayApiZone.pipe(Effect.orDie);
    const { axiom, mobileSourceMaps } = yield* RelayObservability;
    const mobileSourceMapsUploadCredentials = mobileSourceMaps
      ? yield* MobileSourceMapsUploadCredentials
      : undefined;
    const api = yield* RelayWorker.Api;
    if (isPreviewStage(stage)) {
      const { managedEndpointZoneName } = yield* RelayDeploymentConfig;
      yield* PreviewTunnelSweep("PreviewTunnelSweep", {
        stage,
        tunnelZoneName: managedEndpointZoneName,
        workerName: api.workerName,
      });
    }
    // Without Axiom the clients get empty tracing settings, which they read as tracing off.
    const noTracingToken = Redacted.make("");
    const tracing = axiom
      ? {
          url: axiom.traces.otelTracesEndpoint,
          dataset: axiom.traces.name,
          mobileToken: axiom.mobileIngestToken.token,
          clientToken: axiom.clientIngestToken.token,
          tokenDigest: Output.map(
            Output.all(axiom.mobileIngestToken.token, axiom.clientIngestToken.token),
            tokenDigest,
          ),
        }
      : {
          url: "",
          dataset: "",
          mobileToken: noTracingToken,
          clientToken: noTracingToken,
          tokenDigest: tokenDigest([]),
        };
    yield* PublishClientConfig({
      url: api.url,
      mobileTracingUrl: tracing.url,
      mobileTracingDataset: tracing.dataset,
      mobileTracingToken: tracing.mobileToken,
      clientTracingUrl: tracing.url,
      clientTracingDataset: tracing.dataset,
      clientTracingToken: tracing.clientToken,
      tokenDigest: tracing.tokenDigest,
    });

    return {
      databaseHostname: databaseAccess.hostname,
      databaseName: databaseNames.database,
      // The cluster's cloudflared runs with this; read it from state after the first prod deploy.
      ...(databaseAccess.tunnel ? { databaseTunnelToken: databaseAccess.tunnel.token } : {}),
      migrations,
      hyperdriveName: hyperdrive.name,
      workerName: api.workerName,
      url: api.url,
      relayApiZoneId: relayApiZone.zoneId,
      managedEndpointZoneId: managedEndpointZone.zoneId,
      ...(axiom
        ? {
            mobileTracingUrl: axiom.traces.otelTracesEndpoint,
            mobileTracingDataset: axiom.traces.name,
            mobileTracingToken: axiom.mobileIngestToken.token,
            clientTracingUrl: axiom.traces.otelTracesEndpoint,
            clientTracingDataset: axiom.traces.name,
            clientTracingToken: axiom.clientIngestToken.token,
            mobileLogsDataset: axiom.mobileLogs.name,
            mobileMetricsDataset: axiom.mobileMetrics.name,
          }
        : {}),
      ...(mobileSourceMaps && mobileSourceMapsUploadCredentials
        ? {
            mobileSourceMapsBucket: mobileSourceMaps.bucketName,
            // The MOBILE_SOURCEMAPS_R2 secret for GitHub Actions and EAS Build.
            mobileSourceMapsUploadCredentials,
          }
        : {}),
    };
  }).pipe(Effect.provide(RelayWorker.layer)),
);
