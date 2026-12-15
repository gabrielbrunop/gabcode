# FAQ

## Is GabCode a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. GabCode drives those harnesses through one fast interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, Grok Build, OpenCode, Google Antigravity, Kiro, Pi, Muse Code, fx, or any [ACP agent](./providers-acp.md). See [Provider setup](./install.md#providers). (Longer read: [What is a harness?](https://t3.gg/blog/post/what-is-a-harness))

## Why use GabCode instead of Claude Code or the Codex app?

- **Bring your own subscription**: Use Claude, Codex, and every other agent you already have installed in one place.
- **Remote-first**: Run `gabcode up` on any box and drive it from anywhere.
- **Native mobile app**: Approve steps, review PRs, and steer threads from iOS and Android.
- **Open source (MIT)**: Fork the source code under your own branding if you ever want something different.

## Can I use GabCode with my Claude Code subscription?

Yes.

## How much does GabCode cost?

Nothing. You pay your own model/agent providers. GabCode Connect is free for up to 3 connected host machines per account (phones and browsers don't count). You can also self-host or use LAN/Tailscale.

## Can I fork or redistribute GabCode?

Yes. The source code is under the [MIT License](https://github.com/gabrielbrunop/gabcode/blob/main/LICENSE).

## Can I connect more than 3 machines with GabCode Connect?

Yes. Link a paid T3 Chat account from your account menu → **T3 Chat → Link T3 Chat**: T3 Chat Pro raises the limit to 10 machines, and Premier raises it to 100. See [More machines with T3 Chat](./remote-access.md#more-machines-with-t3-chat).

## Why is my Claude 5-hour limit draining so fast?

Since v0.1.7, Claude in GabCode drains your 5-hour limit at the same rate as Claude Code directly (an earlier Anthropic Agent SDK discrepancy has been resolved). If you still see it, [update GabCode](./updating.md) on the machine running your agents.

## How do I use GabCode remotely?

Your agents run wherever the GabCode server runs (desktop, server, or VPS). Run `gabcode up` on that machine and connect via GabCode Connect, LAN, Tailscale, or [app.gabcode.dev](https://app.gabcode.dev). See [Remote access](./remote-access.md).

## How do I use GabCode on my phone?

The iPhone app is coming through TestFlight; once you have it, connect it to your computer with GabCode Connect or a pairing link. The phone is a remote control—your host computer runs the agents and must stay on. See [Mobile app](./install.md#mobile-app) and [Remote access](./remote-access.md).

## Why does GabCode Connect keep disconnecting?

Open **Settings → Environments**, select the machine, and choose **Details**—the first failed check identifies the cause. See [GabCode Connect troubleshooting](./t3-connect-troubleshooting.md). Tailscale also works great as a direct fallback.

## Will I get banned for using my subscription?

No. GabCode stays within the TOS of Claude Code, Codex, Google Antigravity, Grok Build, and official ACP bindings.

## Can I add a bunch of accounts for one provider?

GabCode intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), GabCode can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider instance in **Settings → Providers** with its own environment variables and endpoint (your subscription setup stays untouched). See [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers) and [Providers](./install.md#providers).

## Does GabCode support local models?

No. GabCode focuses on frontier coding agents.

## Does my code go to GabCode servers?

No. Code and prompts go directly from your machine to your chosen provider. With GabCode Connect, traffic travels over a Cloudflare tunnel (`cloudflared` on your machine); GabCode's relay coordinates the link without proxying your HTTP/WebSocket sessions.

GabCode sends no product usage events unless a build or host sets up an analytics backend. See [Product usage data](./telemetry.md).

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup or run **Delete now** in **Settings → Worktrees → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

Yes—on-device speech on iOS, Android, and macOS 26+ desktop, or via a paired environment on web/desktop/mobile. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

Yes, all three (desktop app and CLI). Note: there is no standalone `gabcode` binary for Intel Macs (use the desktop app there), and Windows users can also run agents inside WSL. See [Install](./install.md).

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Binary path** in **Settings → Providers** if needed.
