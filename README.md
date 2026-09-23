# opencode-session-tracker

The native OpenCode metadata implementation lives in [`v2/`](v2/README.md),
including its TUI plugin, `st` CLI, migration tool and event-driven Polybar reader.
It is developed in this same repository. In dotfiles,
`ai/opencode-plugins/session-tracker-v2` links to this `v2/` directory so existing
configuration and launchers keep their paths. Install and check it with
`cd v2 && bun install && bun test && bun run typecheck`.

The remaining documentation on this page describes the original implementation.

The OpenCode publisher and CLI consumer for the Rust `session-reconciler`
daemon. The daemon is the sole owner of session intent, live state, SQLite
writes, and Polybar snapshots.

## Runtime model

```text
OpenCode plugin -> bounded publisher / command RPC NDJSON -> session-reconciler
sessions-track / st -> bounded RPC NDJSON -> session-reconciler
```

- `plugin.ts` publishes best-effort OpenCode observations and exposes
  `/archive-session` and `/stash-session`. Those commands submit durable intent
  through daemon RPC before asking OpenCode to exit; the plugin never writes
  session state directly.
- `sessions-track` and `st` use daemon RPC for every session query and mutation.
  A missing daemon fails closed with `sessions-track: reconciler daemon unavailable`.
- `bin/lib/{core,ui,types,cli,rpc}.ts` preserve the CLI presentation and command
  surface. `details.ts` may read the OpenCode database **read-only** to show
  message details; it is not session-tracker state.
- The package intentionally contains no tracker SQLite wrapper, writer, schema,
  trigger, `wait_state`, or `terminal_open` ownership path.

### Title and saved-activity source

Every title-bearing operation depends at runtime on the configured, read-only
OpenCode `opencode.db`. OpenCode is the sole authority for displayed titles;
the local `intent_session.title` remains only for rollback and is never a
fallback. If a source row is missing, the projected title is empty and the UI
renders `(untitled)`.

If the source is unavailable, busy, corrupt, or incompatible, the whole
operation fails with `TITLE_SOURCE_UNAVAILABLE`: `OpenCode title source is unavailable`.
There is no local-title fallback. Paged session queries freeze source titles and
returned activity values into a page snapshot; only activity may be stale in SWR
mode. Later cursor continuations return it without rereading the source, including
when it subsequently becomes unavailable.

## Requirements

- Bun >= 1.0 for the plugin and CLI.
- A running `session-reconciler` daemon with its Unix socket in
  `$SESSION_RECONCILER_RUNTIME_DIR/reconciler.sock`, or by default in
  `$XDG_RUNTIME_DIR/opencode-session-reconciler/reconciler.sock`.
- Rust/Cargo to build and test the daemon in this repository.

## Install and cutover

This package does **not** install, enable, start, or cut over the daemon.
Installation and runtime cutover remain an explicit parent-dotfiles operation.
Do not run legacy and reconciler writers concurrently.

The cache update still requires rebuilding/installing the daemon and a separately
approved daemon-only restart via the
[manual parent installation procedure](#operational-rollout-and-rollback).
No import is needed. The CLI loads frontend source directly, without bundling;
OpenCode and already-loaded plugins need no restart or reload.

The Rust binary accepts exactly these foreground commands:

```text
session-reconciler daemon  # foreground daemon only
session-reconciler import  # one explicit, daemon-free cutover import
session-reconciler help    # or --help; no database or socket side effect
```

`import` reads the configured legacy `session-tracker.db` and persisted OpenCode
database **read-only**, then runs the combined v2 cutover backfill. It uses
`SESSION_RECONCILER_LEGACY_DATA_PATH` and
`SESSION_RECONCILER_OPENCODE_DATA_PATH` when set; otherwise both resolve below
the normal XDG data root. It writes only
`SESSION_RECONCILER_DATA_PATH` (or the reconciler XDG default), records both
sources and `cutover-backfill-v2` atomically, retries only transient SQLite
locks, and is idempotent after that marker. It never starts a socket or daemon.

Run the explicit import only after OpenCode and every legacy writer are stopped.
Backfilled rows remain historical and non-live until normal validation. The
legacy file is preserved for rollback.

After the daemon is installed and healthy, link the consumer entry points as
needed:

```bash
ln -s "$PWD/plugin.ts" ~/.config/opencode/plugins/session-tracker.ts
ln -s "$PWD/bin/st" ~/.local/bin/st
```

## Operational rollout and rollback

Do not run this procedure without explicit approval. It records the current
schema rather than assuming a repository-HEAD compatibility baseline. All
preflight reads of active databases use SQLite read-only URIs; the only preflight
write is a separate rollback backup.

Set the parent-dotfiles and nested-project paths explicitly, then make a
read-only audit and a timestamped backup of the reconciler database. The audit
prints only schema/integrity, counts, and a title-column digest: never titles,
session IDs, or API secrets.

```bash
DOTFILES_DIR="$HOME/.dotfiles"
TRACKER_DIR="$DOTFILES_DIR/ai/opencode-plugins/session-tracker"
INSTALLER="$DOTFILES_DIR/system/session-reconciler/scripts/install.sh"
DATA_PATH="${SESSION_RECONCILER_DATA_PATH:-${XDG_DATA_HOME:-$HOME/.local/share}/opencode/session-reconciler.db}"
SOURCE_PATH="${SESSION_RECONCILER_OPENCODE_DATA_PATH:-${XDG_DATA_HOME:-$HOME/.local/share}/opencode/opencode.db}"
ROLLBACK_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/session-reconciler"
mkdir -p "$ROLLBACK_DIR"

audit_title_state() {
  python3 - "$DATA_PATH" "$SOURCE_PATH" "$1" <<'PY'
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import sys

data_path, source_path, backup_path = sys.argv[1:]
reconciler = sqlite3.connect(f"file:{Path(data_path)}?mode=ro", uri=True)
try:
    reconciler.execute("PRAGMA query_only = ON")
    integrity = reconciler.execute("PRAGMA integrity_check").fetchone()[0]
    schema_version = reconciler.execute(
        "SELECT MAX(version) FROM schema_migration"
    ).fetchone()[0]
    reconciler.execute("ATTACH DATABASE ? AS opencode", (f"file:{Path(source_path)}?mode=ro",))
    digest = hashlib.sha256()
    for session_id, title in reconciler.execute(
        "SELECT session_id, title FROM intent_session ORDER BY session_id"
    ):
        digest.update(session_id.encode())
        digest.update(b"\0")
        digest.update((title or "").encode())
        digest.update(b"\0")
    tracked, source_rows, different_titles, missing_source_rows = reconciler.execute(
        """SELECT COUNT(*),
                     SUM(opencode.session.id IS NOT NULL),
                     SUM(opencode.session.id IS NOT NULL
                         AND COALESCE(intent_session.title, '') <> COALESCE(opencode.session.title, '')),
                     SUM(opencode.session.id IS NULL)
              FROM intent_session
              LEFT JOIN opencode.session ON opencode.session.id = intent_session.session_id"""
    ).fetchone()
    if backup_path != "-":
        backup = Path(backup_path)
        destination = sqlite3.connect(backup)
        try:
            reconciler.backup(destination)
            destination.commit()
        finally:
            destination.close()
        os.chmod(backup, 0o600)
    print(json.dumps({
        "schema_version": schema_version,
        "integrity": integrity,
        "tracked_rows": tracked,
        "source_rows": source_rows or 0,
        "title_discrepancies": different_titles or 0,
        "missing_source_rows": missing_source_rows or 0,
        "local_title_digest": digest.hexdigest(),
    }, sort_keys=True))
finally:
    reconciler.close()
PY
}

BACKUP_PATH="$ROLLBACK_DIR/session-reconciler.pre-title-source.$(date +%Y%m%d%H%M%S).db"
audit_title_state "$BACKUP_PATH" > "$ROLLBACK_DIR/title-audit.before.json"
python3 -m json.tool "$ROLLBACK_DIR/title-audit.before.json"
```

Stop here. An approver must review the backup and audit, then explicitly approve
the artifact changes. Only after that approval, build and test the nested crate,
then stage the parent-managed install without starting the daemon:

```bash
(
  cd "$TRACKER_DIR"
  bun test
  bun run typecheck
  bun run test:contract
  bun run pack:check
  cargo test --locked --all-targets --no-fail-fast
  cargo fmt --check
  cargo clippy --all-targets --locked -- -D warnings
)
SESSION_RECONCILER_TRACKER_DIR="$TRACKER_DIR" "$INSTALLER" --prepare-only
```

`--prepare-only` builds and installs the reviewed binary and units, creates the
installer rollback backup when applicable, and runs `daemon-reload`; it does not
start the daemon or import data. Do not run `import` for title/activity projection.
If it rejects the recorded schema baseline, stop and use the matching reviewed
deployment artifact; do not force compatibility from repository `HEAD`.

Stop again for a separate explicit approval immediately before this service
action. Once approved, restart only the reconciler, repeat the read-only audit,
and prove that the retained local-title column did not change:

```bash
systemctl --user restart session-reconciler.service
audit_title_state - > "$ROLLBACK_DIR/title-audit.after.json"
python3 - "$ROLLBACK_DIR/title-audit.before.json" "$ROLLBACK_DIR/title-audit.after.json" <<'PY'
import json
import sys

before, after = (json.load(open(path)) for path in sys.argv[1:])
if before["local_title_digest"] != after["local_title_digest"]:
    raise SystemExit("local intent_session.title preservation check failed")
print("local_intent_title_preservation=ok")
PY
python3 -m json.tool "$ROLLBACK_DIR/title-audit.after.json"
```

Run this RPC smoke check after the restart. It selects a source-backed session
internally, compares the returned title in memory, and prints no title or ID.

```bash
python3 - "$DATA_PATH" "$SOURCE_PATH" "${SESSION_RECONCILER_RUNTIME_DIR:-${XDG_RUNTIME_DIR}/opencode-session-reconciler}/reconciler.sock" <<'PY'
import json
import socket
import sqlite3
import sys
import uuid

data_path, source_path, socket_path = sys.argv[1:]
db = sqlite3.connect(f"file:{data_path}?mode=ro", uri=True)
try:
    db.execute("PRAGMA query_only = ON")
    db.execute("ATTACH DATABASE ? AS opencode", (f"file:{source_path}?mode=ro",))
    row = db.execute(
        """SELECT intent_session.session_id, opencode.session.title
             FROM intent_session JOIN opencode.session
               ON opencode.session.id = intent_session.session_id
             ORDER BY COALESCE(intent_session.title, '') = COALESCE(opencode.session.title, '')
             LIMIT 1"""
    ).fetchone()
finally:
    db.close()
if row is None:
    raise SystemExit("RPC title smoke requires one source-backed session")
session_id, source_title = row
request = {"v": 1, "kind": "request", "request_id": str(uuid.uuid4()),
           "op": "session_detail", "args": {"session_id": session_id}}
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
    client.settimeout(2)
    client.connect(socket_path)
    client.sendall((json.dumps(request) + "\n").encode())
    reply = json.loads(client.makefile("rb").readline())
if not reply.get("ok") or reply.get("data", {}).get("title") != source_title:
    raise SystemExit("RPC title source smoke failed")
print("rpc_title_source_match=ok")
PY
```

For rollback, obtain explicit approval, stop the daemon, restore the preceding
reviewed binary/code artifact and matching unit files, reload systemd, and start
only the reconciler. Do not run `--restore-v4-db`, a schema downgrade, or
destructive SQL: these query-time projections add no migration; the retained local
`intent_session.title` is the rollback data for the preceding code path.

```bash
# Set this to a previously reviewed, prepared artifact; do not use repository HEAD implicitly.
PREVIOUS_ARTIFACT_DIR=/absolute/path/to/previous-reviewed-session-reconciler-artifact
systemctl --user stop session-reconciler.service
install -m 0755 "$PREVIOUS_ARTIFACT_DIR/session-reconciler" "$HOME/.local/bin/session-reconciler"
install -m 0644 "$PREVIOUS_ARTIFACT_DIR/session-reconciler.service" "$HOME/.config/systemd/user/session-reconciler.service"
install -m 0644 "$PREVIOUS_ARTIFACT_DIR/oc-restore.service" "$HOME/.config/systemd/user/oc-restore.service"
systemctl --user daemon-reload
systemctl --user start session-reconciler.service
```

## Usage

```bash
st                         # current directory and descendants
st --all                   # all projects
st --list --project ~/work # ~/work and descendants, non-interactive
st close ses_abc           # RPC mutation after prefix resolution
/archive-session           # inside OpenCode: close current session and exit
/stash-session             # inside OpenCode: stash current session and exit
```

`st --help` is available without a daemon. All other data operations require a
healthy daemon; the CLI never reads tracker SQLite as a fallback.

Directory filters include the selected directory and all its descendants so a
parent folder can show sessions from its nested worktrees. From
`~/projects/irontype`, `st` includes `develop/`, `feature/`, and deeper directories;
from `~/projects/irontype/develop/`, it excludes parents and sibling worktrees.
This also applies to `--current` and `--project`; `--all` remains unfiltered.
Matching uses literal, case-sensitive directory boundaries (not Git membership),
so `irontype-other` is excluded and trailing slashes do not change the scope.

The age in normal `st`, `st --list`, and priority views is based on saved
user/assistant messages or assistant text, reasoning, or tool-action
milestones in that session's OpenCode history, rather than opening, resuming,
focusing, or changing metadata, status, or priority. Sorting and navigation are
unchanged.

When `source_activity_swr_v1` is strictly `true`, `st` prefers
`allow_stale_activity` over precise preparation. Only activity is approximate:
the daemon returns the maximum of a last-known hint and indexed latest-message
creation, alongside current tracker status/location/order and source titles.
Foreground reads do not extract historical JSON or wait for worker capacity; this
path uses no ticket polls or `Loading saved activity...` display.

Coalesced background batches of up to 64 IDs replace hints, including lowering
them after deletion/revert. Hints are source-generation-scoped and memory-only;
after restart the indexed lookup supplies the fallback without another file or
database. This is not streaming-token tracking or descendant aggregation. A dim
`-` means no usable activity value, including missing/no-message source sessions
or an old daemon omitting the field, never pending work or an error. There is no
generic timestamp fallback; source failures retain `TITLE_SOURCE_UNAVAILABLE`.

The precise API remains available. Without SWR, `st` retains negotiation of
`source_projection_v1` / `allow_source_pending`, with 250 ms ticket polls under
one 30-second preparation budget. That fallback can show
`Loading saved activity...` only on TTY stderr; noninteractive stdout stays clean.
All exchanges retain the two-second deadline and `reconciler request timed out`
diagnostic, distinct from daemon unavailability. Legacy collections are unchanged.
Ctrl+C quietly stops local client I/O, restores the terminal, and performs no
launch/handoff; it does not roll back or necessarily cancel a server job.

## Development

```bash
bun test
bun run typecheck
bun run test:contract
bun run pack:check

cargo test --locked
cargo fmt --check
cargo clippy --locked -- -D warnings
```

Tests use fake Unix daemons and temporary SQLite fixtures. They do not start a
real daemon, OpenCode, i3, Kitty, Polybar, restore, or workspace script.

After a separately approved safe rollout, measure first/reload latency and verify
SWR without loading progress, precise-fallback TTY loading, Ctrl+C restoration
without handoff, and clean redirected output. Live SWR latency is not established
by the fake-daemon tests.

## License

MIT
