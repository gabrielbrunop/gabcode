<p align="center">
  <img src="./assets/prod/web-icon-192x192.png" width="80" height="80" alt="GabCode icon" />
</p>

<h1 align="center">GabCode</h1>

<p align="center">Coding agents that remember the whole project.</p>

GabCode runs the coding agents already on your machine (Claude Code, Codex, OpenCode and the others T3 Code supports) and gives each project one memory that never resets. You talk to one main session per project. It keeps every message, hands work to workers, and reads their reports.

Its memory follows the tree-of-memories model of Unii Chat, the agent harness by [Victor Taelin](https://github.com/VictorTaelin).

GabCode is a fork of [T3 Code](https://github.com/pingdotgg/t3code). It keeps T3 Code's clients, agents, git tools and remote access, and changes how conversations and memory work. It is an unofficial project, not affiliated with or endorsed by T3 Tools, Inc.

## How it differs from T3 Code

- **It never forgets.** Each project has one memory that keeps every message you've ever sent. Weeks later, your agent still knows what you decided and why.
- **No more starting over.** No clearing, no compacting, no "new chat" that loses the thread. Switch between Claude, Codex or any other agent mid-project and pick up exactly where you left off.
- **One place to talk, a team to do the work.** You talk to one main session per project. It splits big jobs into tasks, hands them to worker agents, and follows up on their results, so you don't have to juggle tabs.
- **Keep what matters in view.** Pin the decisions and rules your agents should never lose sight of. They can suggest pins too.
- **Bring your history with you.** Import past Claude Code sessions and your Claude or ChatGPT chats, with their original dates. You see what's coming in, and any secrets it spots, before anything is saved.
- **Projects that work together.** One project can look up what another knows, or ask it for help.

Everything else (the desktop, web and phone apps, remote access, worktrees, the diff view, pull requests, MCP) works as it does in T3 Code.

## Status

GabCode has no release yet. Run it from source (below). These are in progress:

- **GabCode Connect**, the relay that lets the phone app and other computers reach your machine without Tailscale, at `relay.gabcode.dev`.
- **The iPhone app**, first through TestFlight.
- **Signed desktop builds** for macOS, Windows and Linux on [Releases](https://github.com/gabrielbrunop/gabcode/releases).

GabCode installs next to T3 Code without sharing anything with it: its data lives in `~/.gabcode`, its links use `gabcode://`, its command is `gabcode`, and its apps have their own ids (`dev.gabcode.desktop`, `dev.gabcode.phone`).

## Run from source

Install [Vite+](https://viteplus.dev/guide/). It provides the Node version the repository pins.

```bash
curl -fsSL https://vite.plus | bash
```

Then, in a clone of this repository:

```bash
vp i
```

```bash
vp run dev
```

Open the pairing URL the dev runner prints. `vp run dev:desktop` starts the desktop app instead. The [development runbook](./docs/operations/00_development.md) has the details.

You need at least one agent installed and signed in, for example [Claude Code](https://claude.com/product/claude-code) with `claude auth login`, or [Codex CLI](https://developers.openai.com/codex/cli) with `codex login`. [Provider setup](./docs/user/install.md#providers) covers each agent.

## Documentation

- [Remote access from a phone or another machine](./docs/user/remote-access.md)
- [Permission modes](./docs/user/permission-modes.md)
- [Source control](./docs/user/source-control.md)
- [Connect outside agents over MCP](./docs/user/outside-agents.md)
- [Architecture](./docs/internals/01_architecture.md)

[All docs](./docs/README.md) has the full list. Most pages come from T3 Code and describe the features GabCode keeps.

## Following T3 Code

GabCode merges T3 Code's `main` from time to time. Its own code lives mostly in `apps/server/src/gabcode/` and in the memory and worker screens, so upstream changes apply with few conflicts.

## License

The source code is licensed under the [MIT License](./LICENSE).
