# Architecture

## Authority boundary

`session-reconciler` is the sole writer of durable session intent, validated
live bindings, semantic state, its SQLite database, and the Polybar snapshot.
The TypeScript package is deliberately outside that authority boundary.

```text
plugin.ts -- bounded publisher + command RPC --> Rust reducer --> reconciler SQLite/snapshot
sessions-track, st -- bounded RPC ------> Rust reducer
```

The plugin observes OpenCode hooks, sends versioned messages through a bounded
publisher transport, and maps `/archive-session` and `/stash-session` to
short-lived daemon RPC mutations. It asks OpenCode to exit only after the daemon
confirms the new durable intent. The CLI renders daemon RPC rows and submits RPC
commands. Neither path reads or writes tracker SQLite state, creates a trigger
file, derives a legacy wait state, or owns terminal-open state.

For `list` and `list_page`, a non-null `project` selects that directory and its
descendants; null disables the directory filter. The store applies this scope
before source projection and pagination so nested worktrees are not lost across
pages. This does not change the exact filters of `list_priority` or
`continue_for_cwd`.

Precise deferred collection source SQL runs on a worker; SWR foreground reads
only current titles and indexed message creation, without waiting for that worker.
The actor retains tracker-state and snapshot authority.

## Title and activity projection boundary

For title-bearing daemon queries, the production resolver is mandatory: it
projects titles and, for session views, saved activity at query time from the
configured OpenCode database via read-only, batched lookups of unique session
IDs, never N+1 per-row reads. The precise path binds titles, activity, and revision
signatures to one source read snapshot; SWR relaxes only activity freshness.
Restore remains title-only; historical import is unchanged.

Paged session queries freeze both before creating their immutable snapshot;
cursor continuations return that snapshot. `intent_session.title` remains
populated for rollback compatibility only, never as a title fallback.

RPC exposes `last_activity_at_unix_ms` (`integer|null`) separately from
`updated_at_unix_ms` (UI: `updated_at`); ordering/navigation are unchanged.
Activity uses saved message and assistant text/reasoning/tool milestones,
including SQL `message.time_created`, which preserves source message creation.
It excludes all SQL `time_updated`, `part.time_created`, and all generic session
timestamps.
There is no tracker schema migration, persisted activity column, or publisher
protocol change.

For precise activity, the on-demand `SourceReader` worker owns a persistent
read-only connection and an in-memory scalar cache; no historical JSON payloads
are retained. Unchanged
warm requests extract no historical JSON; cached event-backed histories need
recomputation only when dirty. Signatures cover source generation, existence,
event sequence/current head, and message/part counts. Generation includes
path/file and schema/migration identity. Eventless or inconsistent-head histories
revalidate on same-connection `PRAGMA data_version` changes, so source commits
can force legacy rescans. SQL `time_updated` is not an invalidation heuristic.
Bind proofs to the actual snapshot, never a later `data_version`; return the
coherent snapshot without waiting for commits to stop, then revalidate next time.
External SQL edits preserving every supported revision marker are not covered.
Proof-cache entries plus staging have a 32 MiB accounted budget, not a total
SQLite RSS cap. Eviction means recomputation, not `null`; `null` means verified
absence of history or valid milestones, never pending work or errors. Source
unavailability still fails closed rather than serving cached values.

Default CLI collections prefer strict `capabilities.source_activity_swr_v1: true`
and send only `allow_stale_activity` on `list`/`list_priority`/`match_prefix` starts
and their paged forms with absent/null cursors. They never combine it with
`allow_source_pending`. Foreground results retain current status, location, order,
and titles; approximate activity is the maximum of a last-known hint and indexed
latest-message creation. Missing/no-message sessions return null. No historical
JSON extraction, worker wait, public ticket, polling, or loading callback is used.

Bounded in-memory hints are namespaced by source-file/schema generation. Coalesced
background batches of up to 64 IDs replace hints, including lower values, without
blocking foreground reads on capacity. Restart clears hints; indexed creation
provides the initial fallback with no additional database or persisted file.

Clients falling back from SWR, or requesting precise activity explicitly,
negotiate optional `capabilities.source_projection_v1` via `status`
and set `allow_source_pending` only at `list`/`list_priority`/`match_prefix` starts,
including paged starts without a cursor. Admission returns
`SOURCE_PROJECTION_PENDING` with a ticket; `projection_result` returns pending
or the original completed payload. Poll every 250 ms within one 30-second
preparation budget; each exchange retains its two-second deadline. Pending or
expiry never replays the original request. Legacy collections keep their existing
path and timeouts; details, mutations, restores/imports, and cursor continuations
are unchanged. Already-loaded plugin commands never opt in or handle pending.

Admission reserves one of four ticket/in-flight slots before capturing rows,
bounded to 8 MiB per job and 32 MiB total. Tickets expire 60 seconds after
admission; polls do not extend TTL. Completed replies are capped at 64 KiB.
The actor finalizes each result once in captured row order; polls cannot reread
history or recreate page snapshots. Client cancellation stops waiting, not a
rollback or guaranteed server-job cancellation; server work remains TTL-bounded.
Source failures retain `TITLE_SOURCE_UNAVAILABLE`; unknown/expired tickets use
`SOURCE_PROJECTION_EXPIRED`, never a missing activity timestamp.

## TypeScript runtime graph

| Module | Role |
|---|---|
| `plugin.ts` | Thin OpenCode hook adapter for the publisher and daemon-backed session commands. |
| `publisher.ts` | Bounded, lossy raw-event publisher and process identity. |
| `bin/sessions-track` | TTY, signal, and launch-file adapter around the daemon CLI flow. |
| `bin/st` | Shell wrapper that preserves the terminal and starts OpenCode after a daemon-approved launch. |
| `bin/lib/rpc.ts` | Short-lived, bounded Unix NDJSON RPC client. |
| `bin/lib/cli.ts` | Command and interactive compatibility flow using RPC only. |
| `bin/lib/{core,ui,types}.ts` | Pure display, navigation, and DTO-mapping compatibility surface. |
| `bin/lib/details.ts` | Separate read-only OpenCode message-detail adapter; not tracker state. |

The npm allowlist ships exactly this runtime graph plus documentation. Package
contract tests pack an isolated archive, execute CLI help, import the plugin,
and reject removed ownership artifacts.

## Historical compatibility boundary

The Rust import module may read the retired `session-tracker.db` only as a
read-only migration source. It imports durable intent, never legacy live facts
such as `terminal_open`, timestamps, derived wait state, process IDs, windows,
rows exist, it imports only sessions at or after the inclusive earliest legacy
creation cutoff. Legacy duplicates win, backfilled rows remain inert, and a
failed source read rolls back the complete cutover import.

The TypeScript package does not participate in that import.

## Lifecycle

Publisher identity is the exact session, OpenCode process incarnation, and Kitty
process incarnation. On Linux, the daemon also requires the kernel `SO_PEERCRED`
PID from each accepted Unix connection to equal the claimed OpenCode PID before
the message can reach the actor or store; boot ID, process start time, and Kitty
liveness validation remain separate mandatory checks. A generic OpenCode plugin
`dispose` stops local publication,
drops queued events, and makes one nonblocking protocol-v1 `detach` attempt with
the closed reason `generic_dispose`. Legacy publisher `goodbye` frames remain
decode-compatible and map to `legacy_goodbye`; neither transition proves process
death or disables restoration.

An accepted detach persists a recoverable `detached` binding. Its existing color
remains projectable before `detached_at + 5,000 ms` and is hidden at the exact
deadline. Projection reads the persisted wall-clock deadline directly, while
physical liveness remains monotonic and is collected every second. Only a
definitive collector absence or the 30-second liveness timeout persists `dead`.
Backward wall-clock movement may extend grace conservatively; it must never hide
the binding early.

A fresh publisher's first event and association remain bounded in actor memory
until the collector validates the claimed physical identity; no publisher,
materialized, request, or binding row is written beforehand, and a crash may lose
that one event. Validation performs one SQLite transaction that adopts old
semantic/request state, applies the claimant's first event after adoption,
supersedes the old source, installs the new active owner, records
`publisher_handoff`, and removes obsolete copied semantic rows. Failure rolls the
whole transaction back, leaving the old authority unchanged. Old publisher
high-water and binding tombstones remain only to reject late events. Distinct
OpenCode/Kitty identities sharing one Polybar slot remain independent and are
aggregated by color rank.

The transport intentionally has no ACK, retry, lease, inventory, heartbeat, or
resynchronization. A lost one-attempt detach can therefore leave stale color while
the process remains physically alive and no replacement event arrives. This is an
accepted limitation, not a signal to send terminal Goodbye as a fallback.

Daemon installation, service enablement, and runtime cutover are not automatic
package behavior. Rollout is daemon-first because an old daemon rejects the new
`detach` kind before mutation; publishers must be upgraded only after the v6
daemon is healthy. Schema v6 is one-way: before import can open an existing v4
database, the parent installer creates and verifies a mode-0600 SQLite-backup-API
artifact. Import failure restores that v4 database before any service action;
completed rollback requires services quiesced and `--restore-v4-db` before an old
binary may start. This v6 baseline predates query-time title projection, which
added no migration. The parent installer owns build/install/enable/start actions.
No process action occurs as part of package tests or migration code.

## Verification

- Publisher tests cover raw events, detach disposal, bounded delivery, daemon
  absence, and hook delegation. A shared NDJSON golden proves that the TypeScript
  detach producer decodes at the Rust IPC boundary.
- CLI tests use a fake Unix daemon for compatible listing, fail-closed outages,
  and packed entrypoints.
- The legacy-removal contract rejects tracker writer artifacts and direct runtime
  references while preserving the publisher/RPC package graph.
- Rust tests cover the reducer, schema-v6 lifecycle migration, validated handoff,
  grace deadlines, liveness death, read-only historical backfill, atomic
  retry/rollback, inert historical records, and title/activity projection through
  injected resolvers or temporary OpenCode databases. Tests never use a real
  OpenCode database.
