# Install GabCode

GabCode runs coding agents on your computer (or server) and lets you control them from the desktop app, web app, or mobile app. Install GabCode on the machine where your agents will run first.

## Requirements

You need at least one installed, authenticated coding agent (provider) before starting a thread. You can launch GabCode first and set up providers from the [Welcome page](./welcome-page.md) or **Settings → Providers**.

## Command line

Install the `gabcode` command to `~/.local/bin`:

```bash
# macOS / Linux
curl -fsSL https://raw.githubusercontent.com/gabrielbrunop/gabcode/main/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/gabrielbrunop/gabcode/main/scripts/install.ps1 | iex
```

Set `GABCODE_CHANNEL=nightly` for nightly builds or `GABCODE_VERSION=<ver>` to pin a version.

| Task                          | Command                                                                      |
| ----------------------------- | ---------------------------------------------------------------------------- |
| Start server and open web app | `gabcode` (or `gabcode ./my-project`)                                        |
| Start server without browser  | `gabcode serve`                                                              |
| Set up remote access          | `gabcode up` ([Remote access](./remote-access.md))                           |
| Run in the background         | `gabcode service install` ([Background service](./background-service.md))    |
| Update                        | `gabcode update`                                                             |
| Reclaim database space        | `gabcode doctor` ([Details](./background-service.md#reclaim-database-space)) |
| Uninstall                     | `gabcode uninstall`                                                          |

If `gabcode` reports a server is already running, connect with `gabcode pair` or pass a separate `--base-dir`. Run `gabcode --help` for all commands.

### Intel Macs

There is no standalone `gabcode` binary for Intel Macs—use the desktop app, or build a server from source with `vp` ([development runbook](https://github.com/gabrielbrunop/gabcode/blob/main/docs/operations/00_development.md#first-checkout)):

```bash
git clone https://github.com/gabrielbrunop/gabcode
cd gabcode && vp i && vp run build:desktop
node apps/server/dist/bin.mjs
```

## Desktop app

Download the installer for your platform from [GitHub Releases](https://github.com/gabrielbrunop/gabcode/releases):

- **macOS**: `GabCode-*.dmg` (Apple silicon and Intel).
- **Windows**: `GabCode-*.exe`.
- **Debian / Ubuntu**: `sudo apt install ./GabCode-*.deb`. It updates itself and asks for your password to install an update.
- **Linux AppImage**: `chmod +x ./GabCode-*.AppImage && ./GabCode-*.AppImage` (x86_64 and ARM64).

### The `gabcode` command

The desktop app bundles `gabcode` and sets it up on first launch (manage anytime under **Settings → About → gabcode command**). Use **Add to PATH** if needed, then open a new terminal.

- **Open a folder in the running desktop app**: Run `gabcode app` (or `gabcode app ../my-project`) from a terminal, or drag folders from your file manager onto the desktop sidebar.

### Windows Subsystem for Linux

Select a WSL distro in **Settings → Sharing & access** to run agents and projects inside WSL (install provider CLIs inside that distro). GabCode manages its own server runtime inside WSL automatically.

## Mobile app

The iPhone app is not in the App Store yet; it will come through TestFlight first. The mobile app connects to a server on another machine via [remote access](./remote-access.md).

- If the mobile app crashes on launch, open **Settings → Diagnostics** on the next launch to copy recent startup crash reports.

## Providers

Open **Settings → Providers** (web or desktop), select the environment, and enable the providers you use. Installation and sign-in always happen on the **environment's machine**.

| Provider         | Install and authenticate                                                                                                                | Guide                                     |
| ---------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| **Codex**        | **Set up** on the Welcome page installs [Codex CLI](https://developers.openai.com/codex/cli) and signs in, or run `codex login`.        | [Codex](./providers-codex.md)             |
| **Claude**       | **Set up** on the Welcome page installs [Claude Code](https://claude.com/product/claude-code) and signs in, or run `claude auth login`. | [Claude](./providers-claude.md)           |
| **Grok Build**   | Enable Grok Build and sign in in Settings, or set `CURSOR_API_KEY`.                                                                     | [Grok Build](./providers-grok.md)         |
| **Antigravity**  | **Set up** on the Welcome page installs Google's CLI (or the managed runtime) and signs in with Google.                                 | [Antigravity](./providers-antigravity.md) |
| **OpenCode**     | Install [OpenCode](https://opencode.ai) and run `opencode auth login`.                                                                  | [OpenCode](./providers-opencode.md)       |
| **Kiro**         | Install [Kiro CLI](https://kiro.dev/docs/cli/) and run `kiro-cli login`.                                                                | [Kiro](./providers-kiro.md)               |
| **Pi**           | Install [Pi](./providers-pi.md) (Node.js 22.19+) and run `pi` → `/login`.                                                               | [Pi](./providers-pi.md)                   |
| **Muse Code**    | Install [Muse Code](https://dev.meta.ai/docs/muse-code) and run `muse login`.                                                           | [Muse Code](./providers-muse.md)          |
| **fx**           | Install [fx](https://fx.sh) and run `fx login`.                                                                                         | [fx](./providers-fx.md)                   |
| **ACP Registry** | Add GitHub Copilot and other agents in **Settings → Providers → Add provider → Show more**.                                             | [ACP](./providers-acp.md)                 |

- **Binary path**: If a CLI isn't on the server's `PATH` (common with version managers), set **Binary path** in the provider's settings.
- **Updates**: Click **Update now** on outdated provider cards (supports Homebrew, mise `latest`, npm/pnpm/Yarn/Bun/Volta/Vite+, or the CLI's own updater; update Nix, Chocolatey, or pinned mise installs manually).
- **Multiple instances**: Add extra provider instances for separate accounts, API keys, or custom endpoints (mark secret env vars as sensitive).

### Provider check timeouts

If a working CLI times out during GabCode's readiness check, increase its probe deadline (in milliseconds) in the server's environment (or systemd override / `service.env`) and restart:

```bash
GABCODE_CODEX_PROBE_TIMEOUT_MS=60000 GABCODE_CLAUDE_PROBE_TIMEOUT_MS=60000 gabcode serve
```

| Provider     | Environment variable                    |
| ------------ | --------------------------------------- |
| Codex        | `GABCODE_CODEX_PROBE_TIMEOUT_MS`        |
| Claude       | `GABCODE_CLAUDE_PROBE_TIMEOUT_MS`       |
| Grok Build   | `GABCODE_CURSOR_PROBE_TIMEOUT_MS`       |
| Antigravity  | `GABCODE_ANTIGRAVITY_PROBE_TIMEOUT_MS`  |
| Kiro         | `GABCODE_KIRO_PROBE_TIMEOUT_MS`         |
| fx           | `GABCODE_FX_PROBE_TIMEOUT_MS`           |
| Pi           | `GABCODE_PI_PROBE_TIMEOUT_MS`           |
| Muse Code    | `GABCODE_MUSE_PROBE_TIMEOUT_MS`         |
| OpenCode     | `GABCODE_OPENCODE_PROBE_TIMEOUT_MS`     |
| ACP Registry | `GABCODE_ACP_REGISTRY_PROBE_TIMEOUT_MS` |

## Next steps

- [User guide index](./README.md): overview of how GabCode works.
- [Working with threads](./thread-sidebar.md): start tasks and organize parallel work.
- [Permission modes](./permission-modes.md): control when agents ask before acting.
- [Remote access](./remote-access.md): connect from another device.
- [Updating GabCode](./updating.md): keep apps, servers, and providers up to date.
