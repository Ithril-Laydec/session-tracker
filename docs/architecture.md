# One tracker, native client adapters

Session Tracker is one package and one shared desktop/selector implementation.
OpenCode loads its TUI entrypoint, while Codex and Claude invoke small local hook
entrypoints from the same package source. Codex may execute an installed plugin
cache; that is a generated release copy, not another implementation to maintain.
Refresh that native installation when deploying source changes to its hooks.
The entrypoints adapt native client events;
they are not independent trackers with copies of the common rules.

## Shared behavior

| Module | Responsibility |
| --- | --- |
| `lib/model.ts`, `lib/lifecycle.ts` | Organization, durable terminal intent, lifecycle cycle, open/close and archive/stash/keep patches |
| `lib/activity.ts`, `lib/question-state.ts` | Pending input precedence, question identities and completion, with no question/answer contents |
| `lib/priority-updates.ts` | Batch validation, expected-state checks and idempotent replay patches for every store |
| `lib/process-binding.ts` | Actual process ancestry, boot/start-time identity, client selection, liveness and PID-pinned exit |
| `lib/runtime.ts`, `lib/snapshot.ts` | Private runtime paths, atomic JSON writes and shared desktop observations |
| `lib/auto-archive.ts` | Shared auto-archive eligibility, final marker, cancellation decision and durable completion protocol |
| `lib/exit-command.ts`, `bin/tracker-command.ts` | One command validation/dispatch/error boundary for external archive/stash/keep commands |
| `bin/tracked_terminal.py` and native Python adapters | One terminal supervisor, restored shell and process-verified resume/archive summary for both CLIs |
| `lib/client.ts`, `lib/client-colors.ts`, `lib/thread-color.ts` | Qualified identities, client labels/colors and stable conversation accents |
| Listing, priorities, desktop, jump and recovery consumers | Shared organization and presentation across clients |

Opening establishes terminal recovery intent. It does not by itself reactivate
an archived or stashed conversation. Explicit native interactions may reactivate
organization; client adapters decide which events prove such an interaction.
Archive and stash close terminal intent; keep preserves organization and leaves
terminal intent open. Crashes and lost presence do not count as an intentional
close. Native adapters keep their stronger source/identity checks around these
common state patches.

A pending question or approval wins over ordinary working/stopped activity for
all clients. Question IDs are added/completed through the same pure primitives.
The meaning of completion remains native: Codex's async selector acknowledgement
is not a user answer, whereas Claude has separate tool and MCP elicitation events.
OpenCode supplies authoritative pending requests directly through its live API.
These differences stay in the adapters rather than being flattened into one
inaccurate hook reducer.

The external command dispatcher selects the nearest verified registered client
in one ancestry walk. An inner noninteractive client cannot borrow an enclosing
TUI. The native adapter then verifies its principal conversation, saves intent
under its lock and releases that lock before exit. Both CLI adapters use the
same `pidfd` exit implementation, which checks boot ID and process start ticks
after pinning the target. OpenCode's TUI exits through its native API instead;
it does not need an external process signal.

## Native boundaries

- **OpenCode:** `lib/source.ts` and the TUI controller obtain authoritative live
  state and write metadata through OpenCode's API. Offline catalog reads and
  selector mutations use its native schema.
- **Codex:** `lib/codex/` owns native hook parsing, root/rollout validation,
  attachments/RPC persistence, async question and autoarchive semantics, and CLI
  mode recognition.
- **Claude:** `lib/claude/` owns native CLI recognition, hook adaptation,
  permission/elicitation correlation and its private metadata sidecar.
  `hook-state.ts` is pure; `hooks.ts` orchestrates native storage and shared effects.

No client uses another client's authentication or storage implementation. Hook
payloads, native metadata layouts and registration settings remain client-specific.
The shared modules do not read prompts, responses or credentials.

## Compatibility and validation

The refactor preserves native metadata and runtime paths. Existing exports from
`lib/codex/runtime.ts` and `lib/codex/commands.ts` forward to the common primitives,
so current hooks, wrappers and consumers retain their import contracts. Claude's
previous disposable `pending` ID arrays are accepted by its runtime adapter and
converted to the shared question representation; conversation storage is untouched.

Cross-client contract tests cover pending-input precedence, priority validation
and replay, nearest-client command routing and process identity. Existing native
adapter suites retain coverage for keep, explicit quit, crashes, subagents,
compaction, persistence failures and recovery. Process-exit tests signal only
short-lived fixture children; desktop tests use mocks rather than the real i3,
Kitty or personal conversation databases.

Auto-archive uses the same core for Codex and Claude. Codex supplies its native
turn ID; Claude supplies a disposable turn token backed by native principal
transcript user/assistant UUID evidence. Their adapters retain only the identity
checks the native APIs require. `bin/auto-archive.ts` selects the nearest native
client; creating or editing the skill never calls that helper automatically.
