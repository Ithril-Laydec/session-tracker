# Contributing

## Native metadata implementation (v2)

The new implementation is isolated in [`v2/`](v2/README.md), with its own
dependencies and checks (`cd v2 && bun install && bun test && bun run typecheck`).
Its durable state belongs to namespaced OpenCode session metadata; live snapshots
are disposable. The daemon ownership, RPC and import rules below apply to the
original implementation outside `v2/`. Keep all tests isolated from real session
databases and desktop processes in both implementations.

## Development setup

```bash
git clone https://github.com/Ithril-Laydec/opencode-session-tracker
cd opencode-session-tracker
bun install
cd v2
bun install
cd ..
```

The repository has two runtime boundaries:

- TypeScript is a bounded OpenCode observation publisher and daemon-RPC CLI.
- Rust `session-reconciler` owns all tracker state, database writes, backfill, and
  snapshot projection.

Do not add a tracker SQLite wrapper, schema, writer, trigger file, derived
wait-state path, or terminal-open ownership to the TypeScript package.

## Test-first workflow

1. Write a focused failing Bun or Rust test.
2. Implement the smallest behavior that makes it pass.
3. Add a distinct edge case, then refactor with tests green.
4. Run the applicable contract and quality checks.

```bash
bun test
bun run typecheck
bun run test:contract
bun run pack:check

cargo test --locked
cargo fmt --check
cargo clippy --locked -- -D warnings
```

Use fake Unix daemons and temporary SQLite fixtures. Never start a real daemon,
OpenCode, i3, Kitty, Polybar, restore, or workspace script as part of automated
tests.

## Title and activity projection

Daemon title-bearing queries must use the mandatory production resolver to read
the configured OpenCode database read-only. Batch unique session IDs without
N+1 reads; bind precise titles and saved activity to the same source read snapshot
before freezing paged rows. Default SWR relaxes activity freshness only; tracker
status/location/order and source titles must remain current. Keep
`intent_session.title` for rollback only, never as a title fallback. Activity uses
SQL `message.time_created` because it
preserves source message creation, but excludes all SQL `time_updated`,
`part.time_created`, and all generic session timestamps. Do not extend
title-only restore or historical import with activity.

Prefer strict `source_activity_swr_v1: true` and send only `allow_stale_activity`
on eligible collection starts; never combine it with `allow_source_pending`.
Missing/false/malformed SWR capabilities retain precise/pending or legacy behavior.
SWR uses the maximum of a generation-scoped hint and indexed message creation,
with null for missing/no-message sessions. Foreground must not read historical
JSON or wait for workers; coalesced 64-ID background batches replace/lower hints.
Hints are memory-only; restart uses the indexed fallback, not another DB/file.
Preserve the precise API, two-second exchanges, and its 30-second preparation
budget. Fake-daemon tests must prove SWR never polls, shows loading, or replays
an original read after an unexpected pending reply.

Cache proofs must match the source transaction; never use SQL `time_updated`
as an invalidation shortcut. Keep the cache on-demand, in-memory, and bounded.
Cover unchanged warm reads without historical JSON, dirty event heads, eventless
delete/re-import, file/schema replacement, and commits around snapshot acquisition.
Use blocked fake workers and Unix/IO fakes to prove actor responsiveness, ticket
admission/in-flight bounds, expiry, no replay, one-time paging, and Ctrl+C cleanup.
Keep loading callbacks silent by default and out of plugins; TTY progress goes
only to stderr. Preserve queued input or fail cleanly, never silently drop it.

Tests must inject hermetic resolvers or use temporary OpenCode databases. Never
read a real OpenCode database in tests.

## TypeScript modules

| Area | Rule |
|---|---|
| `publisher.ts` / `plugin.ts` | Publish bounded observations only; hooks must not await transport. |
| `bin/lib/rpc.ts` | Keep daemon calls bounded and fail closed. |
| `bin/lib/{cli,core,ui,types}.ts` | Preserve compatible command/UI behavior; keep core/UI pure where possible. |
| `bin/lib/details.ts` | May use the OpenCode database read-only for message details only. |

## Historical import and cutover

Only the Rust importer may read the old tracker database, and only as a
read-only migration source. It must never restore legacy live facts. Parent
dotfiles own installation and manual cutover; do not automate either from this
package.

## Commit messages

Use conventional commits and keep each local review unit below 800 changed
lines. Include the relevant tests and documentation in the same unit when
practical.
