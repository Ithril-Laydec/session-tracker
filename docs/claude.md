# Claude Code

Claude Code shares the tracker selector, directory priorities, activity colors,
window navigation and recovery with OpenCode and Codex. Install hooks with:

```sh
python3 scripts/install-claude.py
```

The installer merges its own hooks into `${CLAUDE_CONFIG_DIR:-~/.claude}/settings.json`,
preserves unrelated settings and hooks, and keeps the first settings backup beside
that file. Run it again after moving the checkout. The current hook registration
includes `StopFailure`, `PostToolBatch`, MCP elicitation and
`SubagentStart`/`SubagentStop` events and `CwdChanged`; use a current
Claude Code version supporting those events. Start a new terminal client after
installation. `bin/claude-tracked --dangerously-skip-permissions` launches the
installed Claude binary with tracker commands in PATH and the same terminal
supervisor used by Codex; it does not start a daemon. The launcher also sets
`CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS=1` unless already defined.

The installer deliberately registers no `PermissionRequest` hook and removes the
one older versions installed: Claude Code voids that variable whenever any
`PermissionRequest` hook is configured. Pending approvals are observed through the
`Notification` hook's `permission_prompt` instead.

Claude offers no native attachment metadata API equivalent to Codex. Tracker
organization, terminal intent, priorities and recovery placement therefore live
in a private local SQLite sidecar:

```text
${CLAUDE_TRACKER_STORE:-${CLAUDE_CONFIG_DIR:-~/.claude}/session-tracker.sqlite}
```

This database stores tracker metadata only. Conversations remain in Claude's
native storage; prompts, responses, tool arguments and audio are not copied.
The selector lists Claude sessions after their first tracked hook; it does not
import older native history automatically.

Titles follow Claude's native ones, in this order: the hook `session_title`
(`/rename`), then the last `custom-title` and then the last `ai-title` marker in
the principal transcript, then the previously stored title, and finally
`Claude · <directory>`. Only the last 256 KiB of the transcript are scanned,
and only those title markers are parsed. Claude appends them again every turn,
so the tail is enough. Claude generates the AI title shortly after the first
prompt, and the next hook picks it up. A custom title is never replaced by an
AI one, even after a large turn pushes the custom marker out of the tail. Older
sessions update on their next hook, for example after a resume.

## Trusted folders

Claude Code asks "Trust this folder?" once per Git repository, even below a
folder already trusted. To answer beforehand, list the folders whose
repositories you trust, one per line, in
`${XDG_CONFIG_HOME:-~/.config}/session-tracker/claude-trusted-roots`. The launcher
then sets the documented `projects[path].hasTrustDialogAccepted` mark in
`.claude.json` for the repository being opened (the main checkout for a
worktree), under Claude's own file lock. Without that file nothing changes.
`/` and the home directory are ignored. Any repository cloned there can run its
hooks and settings as soon as Claude opens it.

## State and commands

- `SessionStart` records an open terminal while preserving organization.
- Ordinary user input reopens organization. Tracker slash commands preserve it
  until their local action runs, so `/keep` retains an archived/stashed state.
- A normal quit (`SessionEnd` reason `prompt_input_exit`) closes terminal intent.
  `/resume`, `/clear` and logout also close the departing conversation. A new
  root in the same process retires the previous root even if its end hook was
  lost; late tool/Stop events cannot resurrect it or remove the new snapshot.
- An explicit end can complete an earlier ambiguous end. The wrapper confirms
  closure after a clean exit with Ctrl+D, `/exit`, or the Ctrl+C that actually
  ends the client, even if its hook failed. Interrupting a response keeps the
  terminal open. Another verified live instance of the same conversation
  preserves its open intent until that instance also leaves.
- Ambiguous ends, external signals and crashes preserve recovery intent.
  Runtime snapshots stop appearing once their verified process exits.
- `archive` and `stash` save organization and close terminal intent before
  signaling the verified principal Claude process. `keep` preserves organization
  and leaves terminal intent open before the same exit.

The shared `archive`, `stash` and `keep` executables use one dispatcher to select
the nearest real ancestor client. They never trust an environment PID or native session ID alone to kill a
process. The common exit helper pins that process with `pidfd` before signaling. Saving failures prevent the exit. The lock is released before signaling
so an exit hook can finish. Slash-command files can execute these binaries through
Claude's local Bash expansion; no model request is needed.

Activity combines principal work with its active subagents. User/tool work or
any running/pending subagent is `working`; a principal pending approval,
`AskUserQuestion` or MCP elicitation takes precedence as `asking`. A principal
`Stop`/`StopFailure` is `stopped` only when no child is working. Pending questions
survive unrelated parallel tool events. Permission events without a call ID use
the previous call ID for that tool name; when unavailable, the conservative generic
permission state clears on subsequent tool progress or stop. This is an observation
of client events, not an independent native activity query.

`SubagentStart` and `SubagentStop` update only an already registered principal
with the same native session, process binding and principal `transcript_path`.
Child tool hooks and `agent_transcript_path` cannot create a separate tracker row
or change the parent's directory. The runtime retains child IDs and principal
activity and owned background task IDs, without child prompts, descriptions or
tool arguments. A known child's Bash `PostToolUse` may register its native
`backgroundTaskId`, using either the principal transcript or that exact child's
verified transcript. Native principal `Stop.background_tasks` reconciles in-flight
subagents and their owned Bash tasks; unrelated shell tasks and future crons do
not count. A child pausing while its Bash task runs remains working even if the
native registry temporarily stops listing the subagent itself. Child completion
keeps the principal working through its
notification handoff until a subsequent principal Stop reports no active child.
Completed IDs prevent an older asynchronous Stop from resurrecting a finished
child or introducing a stopped flash during that handoff. Re-run the installer
and restart Claude after updating to register both child lifecycle hooks.

Snapshots use `client=claude` and qualified selector keys `claude:<native ID>`.
They include `claudeHome` and `claudeStorePath` so `ws-restore` can restore the
same native client configuration. Recovery and desktop code share these snapshots;
there is no persistent watcher or heartbeat daemon. Snapshot process IDs are checked
against boot ID and `/proc` start ticks before use.

`ws-restore` excludes tracked sessions confirmed to be empty, including old
startup-only entries without a native transcript. It leaves those metadata rows
untouched. Recorded activity is sufficient for recovery even if a crash prevented
the transcript from flushing. A resumed conversation with no new activity can
instead qualify through its native principal transcript. This check reads a
bounded prefix for message envelopes only; uncertain or unreadable transcripts
remain eligible rather than losing a potentially real conversation.

`st --claude-store PATH` reads an alternate sidecar. Opening its conversations is
allowed only when it matches the configured `CLAUDE_TRACKER_STORE`/`CLAUDE_CONFIG_DIR`,
to avoid resuming a same-named conversation in another home. `st --db PATH` stays
isolated from Claude unless `--claude-store` is also supplied.

Hook failures remain silent in the TUI. A timestamp and error class, without the
hook payload or transcript contents, are appended to
`$XDG_RUNTIME_DIR/opencode-session-tracker-v2/claude-errors.log`.

Tests use temporary databases, fake process readers, mocked desktop ports and
short-lived fixture processes. They never invoke i3/kitty against the desktop.

## Background sessions and forks

`/fork` and `claude --bg` run a conversation under Claude's daemon instead of a
terminal. Their hooks carry `CLAUDE_CODE_SESSION_KIND=bg` and `CLAUDE_JOB_DIR`;
the tracker trusts that job record only when it lies under the configured
Claude home and names the hook's conversation. It reads the job's name and fork
lineage, never its intent, detail or prompt text.

- The job name (`… ⑂` for a fork) titles the row from its first hook, before
  Claude has written a transcript. Native transcript titles still take
  precedence once they exist.
- Claude starts a background fork of a linked worktree in the repository's main
  checkout. A new fork whose source conversation is tracked is listed under the
  source's directory while Claude keeps reporting that first placement
  (`forkStartDirectory`). The first different directory Claude reports, through
  `CwdChanged` (`/cd`) or any later hook, becomes the row's directory and ends
  that hold. The tracker cannot move the session itself: until `/cd`, its tools
  still run where Claude placed it.
- `backgroundJob` records the job id while hooks come from a background
  process, and is dropped by the first hook of an ordinary terminal client.
  `st` opens such a row with `claude attach <job>` while Claude still keeps the
  job record, because `--resume` only works for a stopped session; without the
  record it resumes as usual. `claude-tracked attach` passes straight to the
  native binary: an attached terminal is a viewer of the daemon's process, not
  a tracked root.

Re-run `scripts/install-claude.py` after updating to register `CwdChanged`.

## Selector colors

The CLIENT column uses terracotta for Claude (`#d97757`), medium blue for Codex
(`#608dcc`), gray for OpenCode (`#9ca3af`) and pale yellow for Local (`#f9e2af`).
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

## Auto-archive after the final response

The shared `auto-archive` skill uses `bin/auto-archive.ts`, which detects the
nearest verified native client and selects the Claude or Codex adapter. Its
shared core validates the active principal turn, the exact final-line marker,
cancellation and commit-before-exit. It never archives merely because a marker
appears in a response. Explicit user authorization and the helper request are
required first.

Claude has no Codex-style hook `turn_id`. Its adapter creates a disposable turn
token at `UserPromptSubmit`; arming records only the current native user-message
UUID and assistant UUID from the principal transcript. Stop requires a new native
assistant message with the final marker and the same user anchor. When the native
hook supplies its optional `last_assistant_message`, that text must also end with
the marker; when omitted, the verified transcript supplies the final evidence.
Tool-result rows, sidechains and subagent transcripts
are excluded. Transcripts are streamed to derive IDs/booleans; no message contents
are stored in the tracker runtime.

The installed Stop hook runs asynchronously: Claude flushes its final transcript
after synchronous Stop hooks return. The adapter waits up to 1.5 seconds for fresh
evidence without holding the runtime lock, then revalidates the turn under lock.
New input or cancellation during that wait makes the old Stop a no-op.

New input, session start/end, compaction and StopFailure cancel the request.
Missing/foreign Stop identity cannot consume the principal request. Pending input
or a dead process prevents closure. The sidecar archive and closed runtime are
committed before removing presence and requesting the common PID-pinned exit.
A failed metadata write prevents exit; a failed exit leaves archived state closed.

Re-run `scripts/install-claude.py` after updating, so `PreCompact` is registered
and Stop uses background execution.
An already-open Claude conversation must receive a new prompt before arming; older
runtime without a verified active-turn token is rejected. The helper supports
standard principal transcripts under the configured Claude home's `projects/`
directory and rejects unverifiable/custom transcript paths.

## Terminal exit summary

`claude-tracked` and `codex-tracked` share `bin/tracked_terminal.py` for output
relay, process-bound summary validation and exact terminal restoration. Native
CLI mode detection, native footer recognition and client finalization stay in small
adapters; only Codex needs a bootstrap observer. Claude print/help/version and administrative subcommands pass directly
to its native binary without PTY supervision or injected Codex flags.

After a manual archive, the wrapper prints `Archived.`; auto-archive prints
`Auto-archived.`. Both precede `cl --resume <ID>` and the title, with the same
stable conversation accent used by the selector. In Kitty only the resume command
is an OSC 8 link to `claude-session:///<UUID>`; the ID is literal and retains its
color. `NO_COLOR` disables color while retaining the link. Terminal controls in
titles and state belonging to another process/boot are rejected or sanitized.
Stash/keep and a normal exit (Ctrl+D, `/exit`) retain the resume command and
title without claiming an archive.

The shared bounded EOF filter replaces Claude's exact native resume hint only
when its ID matches the verified summary, including its single leading line break.
The hint may repeat launch flags before `--resume` (e.g.
`claude --dangerously-skip-permissions --resume <ID>`); anything after the ID
keeps the hint unchanged.
Cursor cleanup is preserved, as are
stderr, unknown trailing diagnostics and hints without a verified matching owner.
Active TUI output streams unchanged.

After a normal exit, `bin/claude-exit` verifies the departed process's boot ID,
start ticks and runtime before saving closure. It preserves organization,
priority, placement and `/keep`, and stores the catalog title and color so the
wrapper replaces Claude's native footer with the unlabeled summary. When another
live process still owns the conversation, it keeps the native footer. A failed save
produces a warning after terminal cleanup. This confirmation requires a launcher
started after the update; hooks are loaded afresh on their next event.

Hooks only save summary metadata before signaling the verified native process;
they never print into the TUI. The waiting wrapper restores the terminal before
printing. Start a new `cl` invocation to get this supervision: a Claude process
started by the earlier exec-only launcher cannot acquire a parent wrapper
retroactively. Existing conversation data and resume IDs are unchanged.
