# Claude Code

Claude Code shares the tracker selector, directory priorities, activity colors,
window navigation and recovery with OpenCode and Codex. Install hooks with:

```sh
python3 scripts/install-claude.py
```

The installer merges its own hooks into `${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json`,
preserves unrelated settings and hooks, and keeps the first settings backup beside
that file. Run it again after moving the checkout. The current hook registration
includes `StopFailure`, `PostToolBatch` and MCP elicitation events; use a current
Claude Code version supporting those events. Start a new terminal client after
installation. `bin/claude-tracked --dangerously-skip-permissions` launches the
installed Claude binary with tracker commands in PATH; it does not start a daemon.

Claude offers no native attachment metadata API equivalent to Codex. Tracker
organization, terminal intent, priorities and recovery placement therefore live
in a private local SQLite sidecar:

```text
${CLAUDE_TRACKER_STORE:-${CLAUDE_CONFIG_DIR:-~/.claude}/session-tracker.sqlite}
```

This database stores tracker metadata only. Conversations remain in Claude's
native storage; prompts, responses, tool arguments and audio are not copied.
The selector lists Claude sessions after their first tracked hook; it does not
import older native history automatically. A native custom `session_title`, when
provided by Claude's hooks, updates the displayed title. Until then the fallback
is `Claude · <directory>`. Renaming is picked up on the next hook that includes
the title, including a subsequent resume.

## State and commands

- `SessionStart` records an open terminal while preserving organization.
- Ordinary user input reopens organization. Tracker slash commands preserve it
  until their local action runs, so `/keep` retains an archived/stashed state.
- `/exit` (`SessionEnd` reason `prompt_input_exit`) closes terminal intent.
- Other ends, signals and crashes preserve recovery intent. Runtime snapshots
  stop appearing once their verified process exits.
- `archive` and `stash` save organization and close terminal intent before
  signaling the verified principal Claude process. `keep` preserves organization
  and leaves terminal intent open before the same exit.

The shared `archive`, `stash` and `keep` executables use one dispatcher to select
the nearest real ancestor client. They never trust an environment PID or native session ID alone to kill a
process. The common exit helper pins that process with `pidfd` before signaling. Saving failures prevent the exit. The lock is released before signaling
so an exit hook can finish. Slash-command files can execute these binaries through
Claude's local Bash expansion; no model request is needed.

Activity comes from principal-session hooks: user/tool work is `working`, a
pending approval, `AskUserQuestion` or MCP elicitation is `asking`, and `Stop` or
`StopFailure` is `stopped`. Subagent/teammate hooks are ignored. Pending questions
survive unrelated parallel tool events. Permission events without a call ID use
the previous call ID for that tool name; when unavailable, the conservative generic
permission state clears on subsequent tool progress or stop. This is an observation
of client events, not an independent native activity query.

Snapshots use `client=claude` and qualified selector keys `claude:<native ID>`.
They include `claudeHome` and `claudeStorePath` so `ws-restore` can restore the
same native client configuration. Recovery and desktop code share these snapshots;
there is no persistent watcher or heartbeat daemon. Snapshot process IDs are checked
against boot ID and `/proc` start ticks before use.

`st --claude-store PATH` reads an alternate sidecar. Opening its conversations is
allowed only when it matches the configured `CLAUDE_TRACKER_STORE`/`CLAUDE_CONFIG_DIR`,
to avoid resuming a same-named conversation in another home. `st --db PATH` stays
isolated from Claude unless `--claude-store` is also supplied.

Hook failures remain silent in the TUI. A timestamp and error class, without the
hook payload or transcript contents, are appended to
`$XDG_RUNTIME_DIR/opencode-session-tracker-v2/claude-errors.log`.

Tests use temporary databases, fake process readers, mocked desktop ports and
short-lived fixture processes. They never invoke i3/kitty against the desktop.

## Selector colors

The CLIENT column uses terracotta for Claude (`#d97757`), off-white for Codex
(`#e5e7eb`), gray for OpenCode (`#9ca3af`) and pale yellow for Local (`#f9e2af`).
Directory priority rows keep each client label's own color when several clients
share a directory.

Claude conversation titles use tracker-defined stable colors calculated from
the session ID with the same ordered accent palette and FNV-1a assignment as
Codex titles. Renaming, selecting or reopening a conversation does not change
its color. Archived titles retain that accent with dimming. These title accents
are separate from the client brand colors, and uncolored output contains no ANSI
sequences. Codex's existing UUID assignments remain unchanged.

The reusable core and native adapter boundaries are described in
[the architecture guide](architecture.md).
