# CLI reference (`gabcode`)

The `gabcode` command runs and manages GabCode servers, background services, remote access, threads, workflows, and diagnostics. Run `gabcode --help` or `t3 <command> --help` for full flags.

See [Install GabCode](./install.md#command-line) for installation (`curl -fsSL https://raw.githubusercontent.com/gabrielbrunop/gabcode/main/scripts/install.sh | sh`, `irm https://raw.githubusercontent.com/gabrielbrunop/gabcode/main/scripts/install.ps1 | iex`, or `npx gabcode@latest`).

## Running and connecting

| Command                       | Description                                                                                                                           |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `t3 [path]` / `gabcode start` | Start a foreground server and open the web app (optionally in a project directory).                                                   |
| `gabcode serve`               | Start the server without opening a browser (`--lan`, `--tailscale-serve`, `--host`, `--port`, `--base-dir`).                          |
| `gabcode app [path]`          | Open a directory as a project/thread in the running desktop app.                                                                      |
| `gabcode up`                  | Interactive setup for remote access (GabCode Connect and/or LAN) plus background service (`--connect`, `--lan`, `--no-lan`, `--yes`). |
| `gabcode connect`             | Manage GabCode Connect (`gabcode connect`, `--for <email>`, `request`, `status`, `login`, `logout`, `link`, `unlink`).                |
| `gabcode status`              | Show how other devices can reach this host (`--json`).                                                                                |
| `gabcode pair`                | Generate a one-time pairing URL / QR code (`--tailscale`, `--scope <scope>`).                                                         |

## Background service and updates

| Command                    | Description                                                                                                                                         |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gabcode service`          | Manage the background service (`install`, `status`, `restart`, `uninstall`, `protect [--undo]`). See [Background service](./background-service.md). |
| `gabcode update [version]` | Update `gabcode` and the service (`--channel nightly`, `--allow-downgrade`, `--yes`).                                                               |
| `gabcode install`          | Install this version as the `gabcode` command. To install the background service, run `gabcode service install`.                                    |
| `gabcode uninstall`        | Remove the launcher, background service, and downloaded versions (keeps `~/.gabcode/userdata` and `service.env`).                                   |

## Threads, projects, and workflows

| Command            | Description                                                                                                                                                                                                                |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `gabcode thread`   | Script threads on the host (`start`, `send`, `show`, `configure`, `list`; supports `--wait`, `--json`, `--worktree`, `--provider`, `--model`, `--option`). See [Host scripts](./outside-agents.md#host-scripts-t3-thread). |
| `gabcode project`  | Manage projects on the host (e.g. `gabcode project add <path> --track <folder>`).                                                                                                                                          |
| `gabcode workflow` | Start and steer durable workflows (`start`, `list`, `show`, `resume`, `cancel`, `questions`, `signal`, `withdraw`, `hooks`, `store`). See [Workflows](./workflows.md).                                                     |

## Environments, auth, themes, and policy

| Command          | Description                                                                                                                                                                           |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3 environment` | Name this environment on every device (`t3 environment name "Big Box"`, `--reset`), or link peer environments (`link <addr> --pairing-code <code> --access <mode>`, `--from <file>`). |
| `gabcode auth`   | Manage pairing codes, sessions, and GabCode Connect device approvals (`pairing create`, `session list/revoke/issue`, `connect-device list/approve/revoke`).                           |
| `gabcode theme`  | Manage server-published themes (`set <id>`, `clear`, `show`). See [Appearance](./appearance.md#environment-themes).                                                                   |
| `gabcode policy` | Validate, inspect, and generate MDM/GPO templates for [managed policies](./managed-policy.md) (`check`, `show`, `settings`, `templates`).                                             |

## Diagnostics and maintenance

| Command                 | Description                                                                                                |
| ----------------------- | ---------------------------------------------------------------------------------------------------------- |
| `gabcode doctor`        | Inspect database size and reclaim disk space (`--dry-run`, `--fix`); names a settings file it cannot read. |
| `gabcode browser setup` | One-time Linux host setup (AppArmor sandbox profile, libraries, fonts) for the headless preview browser.   |
| `gabcode trace summary` | Summarize local server trace latency and errors (`--since 30m`, `--limit 50`).                             |
| `gabcode triage`        | Launch Claude Code, Codex, or Antigravity in your terminal with the T3 triage playbook.                    |
| `gabcode feedback`      | Send or inspect agent feedback reports (`list [--json]`, `--kind`, `--subject`, `--expected`, `--actual`). |
