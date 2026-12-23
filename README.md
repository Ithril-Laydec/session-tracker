# Session Tracker

One place for your **Claude Code**, **Codex** and **OpenCode** conversations.
See which ones are working, stopped or waiting for an answer, organize them,
and resume any of them from the same terminal picker.

> **This is a personal tool, built for my own Linux desktop.** The `st` picker
> runs in a terminal; the desktop integration expects i3, X11, kitty and Polybar.

## What it does

- **`st`, a shared picker**: lists the conversations of the three clients for the
  current directory (or all of them), with search, and resumes the selected one
  in its own client and project.
- **Live activity**: `▶` working, `■` stopped, `?` waiting for an answer or an
  approval.
- **Organization**: mark conversations as `open`, `archived` or `stashed`, and
  give directories a priority shared by the three clients.
- **Recovery**: remembers which terminals you meant to keep open, so they can be
  restored after a crash or a power cut.
- **Desktop**: publishes activity per workspace for Polybar and can jump to the
  next conversation that needs you.

It runs no permanent tracking daemon. Subagents are not listed as conversations.

## How it works

Each client has a small adapter over a common core:

| Client | Observes through | Stores tracker state in |
| --- | --- | --- |
| OpenCode | TUI plugin and its API | OpenCode's own database |
| Codex | Lifecycle hooks | Codex's own database |
| Claude Code | Lifecycle hooks | A local SQLite file with metadata only |

Prompts and answers are not copied into the tracker.

## Read this before installing

- **`st` resumes Codex in YOLO mode**, without sandbox or approvals.
- `bin/claude-tracked` sets `CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1`
  unless you define it yourself.
- `scripts/install-claude.py` adds hooks to your Claude Code `settings.json`,
  keeping the existing ones and a backup of the file.
- It reads the clients' internal databases, so a client update can break it.
  The OpenCode integration is tested with version 1.18.32.
- Some launchers and shortcuts (`op`, `ws-restore`, the i3 bindings) live in my
  dotfiles and are not part of this repository.

## Install

Requires Linux, [Bun](https://bun.sh) 1.3.14 or later and Python 3.9 or later.

```sh
git clone https://github.com/Ithril-Laydec/opencode-session-tracker.git session-tracker
cd session-tracker
bun install --frozen-lockfile
```

Then enable the clients you use:

- **Claude Code**: `python3 scripts/install-claude.py` ([details](docs/claude.md))
- **Codex** and **OpenCode**: see the [reference](docs/reference.md#instalación-y-pruebas)
  (in Spanish)

```sh
bin/st              # current directory and below
bin/st --all        # every project
bin/st --list --all # plain table
```

## Development

```sh
bun run test
bun run typecheck
```

- [Shared core and adapters](docs/architecture.md)
- [Full reference](docs/reference.md) (in Spanish)
- [Contributing](CONTRIBUTING.md) (in Spanish)

## License

[MIT](LICENSE)
