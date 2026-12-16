# Relay observability

Axiom is optional: a deploy without `AXIOM_ORG_ID` creates none of what follows, keeps only Cloudflare's Worker logs, acknowledges and drops mobile crash reports, and gives clients no tracing settings. With it, the relay Alchemy stack (`infra/relay`) provisions stage-scoped Axiom datasets (`t3-code-relay-traces-<stage>`, `t3-code-mobile-logs-<stage>`, `t3-code-mobile-metrics-<stage>`), scoped write-only ingest tokens and health dashboards (`t3-code-relay-health`, `t3-code-mobile-health`). The `t3-code-mobile-sourcemaps-<stage>` R2 bucket, which symbolicates mobile crash reports, comes with Axiom too, so an account without Axiom needs no R2.

Prefer Axiom dashboards and APL queries over tailing the Cloudflare Worker. Scripted queries use account-level `AXIOM_TOKEN` + `AXIOM_ORG_ID` (runtime ingest tokens are write-only). Effect HTTP attributes live under `attributes.http.*`, and relay custom annotations live under `attributes.custom`.

## Alerts

Threshold monitors in [`infra/relay/src/monitoring.ts`](../../infra/relay/src/monitoring.ts) activate when `RELAY_ALERT_NOTIFIER_ID` is set (optional warnings go to `RELAY_WARNING_NOTIFIER_ID`). Monitors count HTTP status codes, not span errors—a 9 s relay timeout returns 504 even without a span error flag, and `/connect` 502s are normal for offline hosts.

- **Links / tunnel recovery failing / Cloudflare 429s:** Check "Link failures by reason" and Cloudflare API status on `t3-code-relay-health`. Sustained 429s indicate Cloudflare API rate limiting or a recovery loop; slow Postgres points at DB/Hyperdrive.
- **Environments unreachable:** Check Cloudflare Tunnel status and recent relay deploys before blaming hosts.
- **Push delivery failing:** Inspect `relay.apns_deliveries.process_signed_job` or `relay.fcm.process` errors—an expired APNs key or FCM service account fails every job.
- **Traffic dropped:** Check `https://relay.gabcode.dev/health` first.
- **Tunnel cleanup stopped / deletions failing:** Check `relay.managed_endpoint_reaper.sweep` spans and Cloudflare API errors. To pause cleanup during an incident, set `RELAY_TUNNEL_CLEANUP_MODE=off` and redeploy the relay (see [Managed tunnel cleanup rollout](./03_release.md#managed-tunnel-cleanup-rollout)).
- **Database queries waiting / Hyperdrive clients waiting:** The 5-minute cron records Hyperdrive pool peaks (from Cloudflare GraphQL Analytics) on `relay.database_health.sample`. Brief bursts of waiting clients are normal, so the Hyperdrive alert pages only when every reading in 15 min shows queueing. Check Postgres CPU on the Gab Cloud cluster's Grafana: waiting clients with CPU well below 100% means Hyperdrive's origin connection limit in [`db.ts`](../../infra/relay/src/db.ts) is too low; CPU pinned near 100% means the queries are the problem, and raising the limit only adds load. Hyperdrive goes directly to Postgres, with no PgBouncer in between.
- **Database metrics missing:** No Hyperdrive pool reading arrived in 30 min. Either the cron stopped or the relay's analytics token lost access; `relay.database_health.hyperdrive_failed` on the sample span, with a matching warning log, says which.
- **Account deletions failing:** A Clerk account deletion keeps failing. `select * from relay_account_deletions where completed_at is null order by attempts desc` shows which, and the failed `relay.account_deletion.delete_account` span under each `relay.account_deletion.process_pending` sweep names the stage (usually Cloudflare tunnel teardown). The row stays and retries every 5 minutes until it succeeds.

## Cloudflare Free plan usage

The relay's Cloudflare account is on the Workers Free plan. `GET /internal/usage` (bearer `RELAY_USAGE_METRICS_TOKEN`, production only; [`FreePlanUsage.ts`](../../infra/relay/src/usage/FreePlanUsage.ts)) reports, from Cloudflare GraphQL Analytics, today's account-wide use of each daily allowance (Worker requests, queue operations, Hyperdrive queries, Durable Object requests), the last 15 minutes of Worker outcomes and the last hour's CPU p99. The Gab Cloud cluster scrapes it every 5 minutes and e-mails the owner at 70% and 90% of an allowance, on any `exceededCpu`/`exceededMemory` request, and when the relay stops answering; the rules live in the platform repository at `clusters/production/gabcode/services/usage-alerts.yaml`. Allowances reset at 00:00 UTC. Upgrading to Workers Paid lifts them, and the endpoint's limits in `FREE_PLAN_DAILY_LIMITS` then no longer apply.

On Free, Cloudflare Email Sending delivers only to addresses verified in the account, so account deletion notices to users fail; deletions still complete, and each notice is retried for a day, then dropped.

## Mobile crashes and errors

The mobile app sends `expo-observe` telemetry to the relay (`/v1/mobile/observe`), which forwards logs, metrics, and spans to Axiom and symbolicates release Hermes JS stacks using source maps from R2 (`relay.symbolication.status` records the outcome).

- **Counting real native crashes:** Fatal JS errors also trigger a native abort; filter out `relay.crash.js_fatal` (and Android OS `SIGKILL`s, which indicate memory pressure/swiping) when counting native crashes:

  ```apl
  ['t3-code-mobile-logs-prod']
  | where ['attributes.expo.error.source'] == 'nativeCrash'
  | where isnull(['attributes.relay.crash.js_fatal'])
  | summarize count() by ['attributes.exception.type'], ['attributes.exception.message']
  ```

- **Symbolicating iOS native crashes:** Download the build's dSYM archive from R2 at `ios/dsym/<easBuildId>.zip` and resolve offsets (`T3Code + <offset>`):

  ```sh
  unzip <easBuildId>.zip
  atos -arch arm64 -o T3Code.app.dSYM/Contents/Resources/DWARF/T3Code -l 0x100000000 \
    $(printf '0x%x' $((0x100000000 + <offset>)))
  ```

- **Source map upload secret:** `MOBILE_SOURCEMAPS_R2` comes from Alchemy output `mobileSourceMapsUploadCredentials` (`cd infra/relay && vp exec alchemy state read T3CodeRelay/prod/output`). Store it as a GitHub Actions secret (for OTA updates) and as an EAS `production`-only secret (never `preview`, which runs PR code).
- **Mobile alerts ([`infra/relay/src/mobileTelemetry/monitoring.ts`](../../infra/relay/src/mobileTelemetry/monitoring.ts)):** Crash spikes right after a release usually indicate a bad OTA—roll back in EAS. Android OS-kill spikes lag releases and point to memory leaks or main-thread freezes.
