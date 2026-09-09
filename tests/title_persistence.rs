use std::{
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
};

use rusqlite::Connection;
use serde_json::json;
use session_reconciler::{
    actor::{Actor, Command, OpenCodeSessionTitleResolver, Timestamp},
    collectors::CollectorOutcome,
    domain::{BindingId, Location, ProcessIdentity},
    import::{
        import_cutover_backfill_from_paths, import_legacy_intent, ImportOutcome,
        SystemBackoffSleeper,
    },
    ipc::{ProcessDto, PublisherEnvelope, PublisherIdentity, PublisherKind},
    rpc::{IntentStatus, RpcOperation},
    store::Store,
};

static NEXT_TEMP_DIR: AtomicUsize = AtomicUsize::new(0);

const BOOT_ID: &str = "title-persistence-boot";
const PUBLISHER_ID: &str = "title-persistence-publisher";
const PUBLISHER_GENERATION: &str = "title-persistence-generation";
const SESSION_ID: &str = "ses-title";

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new() -> Self {
        let number = NEXT_TEMP_DIR.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "session-reconciler-title-persistence-{}-{number}",
            std::process::id()
        ));
        fs::create_dir_all(&path).unwrap();
        Self { path }
    }

    fn path(&self) -> &Path {
        &self.path
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.path).unwrap();
    }
}

fn timestamp(seconds: u64) -> Timestamp {
    Timestamp {
        monotonic_seconds: seconds,
        unix_ms: seconds as i64 * 1_000,
    }
}

fn binding() -> BindingId {
    BindingId::new(
        SESSION_ID,
        ProcessIdentity::new(BOOT_ID, 10, 100),
        ProcessIdentity::new(BOOT_ID, 20, 200),
    )
}

fn session_event(sequence: u64, name: &str, title: &str) -> PublisherEnvelope {
    PublisherEnvelope {
        version: 1,
        kind: PublisherKind::Event,
        request_id: "title-persistence-request".into(),
        publisher: PublisherIdentity {
            id: PUBLISHER_ID.into(),
            generation: PUBLISHER_GENERATION.into(),
            seq: sequence,
        },
        opencode: ProcessDto {
            boot_id: BOOT_ID.into(),
            pid: 10,
            starttime_ticks: 100,
        },
        kitty: Some(ProcessDto {
            boot_id: BOOT_ID.into(),
            pid: 20,
            starttime_ticks: 200,
        }),
        session_id: SESSION_ID.into(),
        profile: "personal".into(),
        cwd: "/project".into(),
        payload: json!({
            "name": name,
            "session_id": SESSION_ID,
            "payload": {
                "info": {
                    "id": SESSION_ID,
                    "projectID": "project-1",
                    "directory": "/project",
                    "parentID": null,
                    "title": title,
                    "version": "1.18.1",
                    "time": {"created": 1, "updated": 2}
                }
            }
        }),
    }
}

fn create_opencode_source(path: &Path, sessions: &[(&str, &str, i64)]) {
    let database = Connection::open(path).unwrap();
    database
        .execute_batch(
            "CREATE TABLE migration(id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL);
             INSERT INTO migration VALUES ('20260510033149_session_usage', 1);
             CREATE TABLE session(
                 id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL,
                 title TEXT NOT NULL, cost REAL NOT NULL DEFAULT 0,
                 time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
             );",
        )
        .unwrap();
    database
        .execute_batch(include_str!("fixtures/activity-schema.sql"))
        .unwrap();
    for (id, title, created_at) in sessions {
        database
            .execute(
                "INSERT INTO session VALUES (?1, NULL, '/project', ?2, 0, ?3, ?3)",
                rusqlite::params![id, title, created_at],
            )
            .unwrap();
    }
}

fn schema_versions(path: &Path) -> Vec<i64> {
    let database = Connection::open(path).unwrap();
    let versions = database
        .prepare("SELECT version FROM schema_migration ORDER BY version")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    versions
}

#[derive(Debug, Eq, PartialEq)]
struct ProtectedState {
    intent: Vec<String>,
    bindings: Vec<String>,
    materialized: Vec<String>,
    requests: Vec<String>,
    publisher_high_water: Vec<String>,
}

fn protected_state(path: &Path) -> ProtectedState {
    let database = Connection::open(path).unwrap();
    let rows = |query: &str| {
        database
            .prepare(query)
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<Result<Vec<String>, _>>()
            .unwrap()
    };
    ProtectedState {
        intent: rows(
            "SELECT quote(session_id)||'|'||quote(status)||'|'||quote(priority)||'|'||
                    quote(profile)||'|'||quote(cwd)||'|'||quote(title)||'|'||
                    quote(preferred_restore_workspace)||'|'||quote(preferred_restore_monitor)||'|'||
                    quote(restore_eligible)
             FROM intent_session ORDER BY session_id",
        ),
        bindings: rows(
            "SELECT quote(session_id)||'|'||quote(op_boot_id)||'|'||quote(op_pid)||'|'||
                    quote(op_starttime_ticks)||'|'||quote(kitty_boot_id)||'|'||quote(kitty_pid)||'|'||
                    quote(kitty_starttime_ticks)||'|'||quote(publisher_id)||'|'||
                    quote(publisher_generation)||'|'||quote(association_generation)||'|'||
                    quote(state)||'|'||quote(restore_eligible)||'|'||quote(event_seq)||'|'||
                    quote(x11_window)||'|'||quote(i3_mark)||'|'||quote(workspace)||'|'||
                    quote(monitor)||'|'||quote(dead_at_unix_ms)||'|'||quote(dead_reason)
             FROM binding ORDER BY binding_id",
        ),
        materialized: rows(
            "SELECT quote(publisher_id)||'|'||quote(publisher_generation)||'|'||quote(session_id)||'|'||
                    quote(parent_session_id)||'|'||quote(status)||'|'||quote(pending_permission)||'|'||
                    quote(pending_question)||'|'||quote(event_seq)
             FROM materialized_session ORDER BY publisher_id, publisher_generation, session_id",
        ),
        requests: rows(
            "SELECT quote(publisher_id)||'|'||quote(publisher_generation)||'|'||quote(session_id)||'|'||
                    quote(request_kind)||'|'||quote(request_id)||'|'||quote(accepted_seq)
             FROM semantic_request
             ORDER BY publisher_id, publisher_generation, session_id, request_kind, request_id",
        ),
        publisher_high_water: rows(
            "SELECT quote(publisher_id)||'|'||quote(publisher_generation)||'|'||quote(max_accepted_seq)
             FROM publisher_source ORDER BY publisher_id, publisher_generation",
        ),
    }
}

fn rpc_reply(
    actor: &mut Actor,
    request_id: &str,
    operation: RpcOperation,
    now: Timestamp,
) -> serde_json::Value {
    let (sender, receiver) = std::sync::mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: request_id.into(),
                operation,
                reply: sender,
            },
            now,
        )
        .unwrap();
    let reply = receiver.recv().unwrap();
    assert!(reply.ok, "{reply:?}");
    reply.data
}

#[test]
fn accepted_session_events_keep_local_titles_while_production_responses_use_the_source() {
    let temporary = TempDir::new();
    let data_path = temporary.path().join("reconciler.db");
    let source_path = temporary.path().join("opencode.db");
    create_opencode_source(
        &source_path,
        &[(SESSION_ID, "Authoritative source title", 1)],
    );
    let mut actor = Actor::new_with_title_resolver(
        Store::open(&data_path, 0).unwrap(),
        "title-persistence",
        OpenCodeSessionTitleResolver::new(&source_path),
    );

    actor
        .handle(
            Command::Publisher(session_event(1, "session.created", "Created local title")),
            timestamp(1),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            timestamp(2),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(session_event(2, "session.updated", "Updated local title")),
            timestamp(3),
        )
        .unwrap();

    let (reply_sender, reply_receiver) = std::sync::mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: "title-response".into(),
                operation: RpcOperation::SessionDetail {
                    session_id: SESSION_ID.into(),
                },
                reply: reply_sender,
            },
            timestamp(4),
        )
        .unwrap();
    assert_eq!(
        reply_receiver.recv().unwrap().data["title"],
        "Authoritative source title"
    );

    drop(actor);
    assert_eq!(
        Store::open(&data_path, 5_000)
            .unwrap()
            .session_detail(SESSION_ID)
            .unwrap()
            .title,
        "Updated local title"
    );
}

#[test]
fn restoring_without_a_resolver_returns_the_retained_local_title_without_migration() {
    let temporary = TempDir::new();
    let data_path = temporary.path().join("reconciler.db");
    let source_path = temporary.path().join("opencode.db");
    create_opencode_source(
        &source_path,
        &[(SESSION_ID, "Authoritative source title", 1)],
    );
    let mut projected = Actor::new_with_title_resolver(
        Store::open(&data_path, 0).unwrap(),
        "with-source",
        OpenCodeSessionTitleResolver::new(&source_path),
    );
    projected
        .handle(
            Command::Publisher(session_event(1, "session.created", "Retained local title")),
            timestamp(1),
        )
        .unwrap();
    projected
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            timestamp(2),
        )
        .unwrap();
    let (source_reply_sender, source_reply_receiver) = std::sync::mpsc::channel();
    projected
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: "source-title".into(),
                operation: RpcOperation::SessionDetail {
                    session_id: SESSION_ID.into(),
                },
                reply: source_reply_sender,
            },
            timestamp(3),
        )
        .unwrap();
    assert_eq!(
        source_reply_receiver.recv().unwrap().data["title"],
        "Authoritative source title"
    );
    drop(projected);

    let migrations_before_restore = schema_versions(&data_path);
    let mut restored =
        Actor::restore(Store::open(&data_path, 4_000).unwrap(), "without-source").unwrap();
    assert_eq!(schema_versions(&data_path), migrations_before_restore);

    let (local_reply_sender, local_reply_receiver) = std::sync::mpsc::channel();
    restored
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: "local-title".into(),
                operation: RpcOperation::SessionDetail {
                    session_id: SESSION_ID.into(),
                },
                reply: local_reply_sender,
            },
            timestamp(4),
        )
        .unwrap();
    assert_eq!(
        local_reply_receiver.recv().unwrap().data["title"],
        "Retained local title"
    );
    drop(restored);
    assert_eq!(schema_versions(&data_path), migrations_before_restore);
}

#[test]
fn source_title_projection_does_not_mutate_protected_durable_state() {
    let temporary = TempDir::new();
    let data_path = temporary.path().join("reconciler.db");
    let source_path = temporary.path().join("opencode.db");
    create_opencode_source(
        &source_path,
        &[(SESSION_ID, "Authoritative source title", 1)],
    );
    let mut actor = Actor::new(Store::open(&data_path, 0).unwrap(), "state-setup");
    actor
        .handle(
            Command::Publisher(session_event(1, "session.created", "Local protected title")),
            timestamp(1),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            timestamp(2),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(PublisherEnvelope {
                payload: json!({
                    "name": "session.status",
                    "session_id": SESSION_ID,
                    "payload": {"status": {"type": "busy"}}
                }),
                publisher: PublisherIdentity {
                    seq: 2,
                    ..session_event(1, "session.created", "").publisher
                },
                ..session_event(1, "session.created", "")
            }),
            timestamp(3),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(PublisherEnvelope {
                payload: json!({
                    "name": "permission.asked",
                    "session_id": SESSION_ID,
                    "payload": {
                        "sessionID": SESSION_ID,
                        "id": "per-protected",
                        "permission": "file.write",
                        "patterns": ["/project/file"],
                        "metadata": {},
                        "always": []
                    }
                }),
                publisher: PublisherIdentity {
                    seq: 3,
                    ..session_event(1, "session.created", "").publisher
                },
                ..session_event(1, "session.created", "")
            }),
            timestamp(4),
        )
        .unwrap();
    rpc_reply(
        &mut actor,
        "set-status",
        RpcOperation::SetStatus {
            session_id: SESSION_ID.into(),
            status: IntentStatus::Reopen,
        },
        timestamp(5),
    );
    rpc_reply(
        &mut actor,
        "set-priority",
        RpcOperation::SetPriority {
            session_id: SESSION_ID.into(),
            priority: 7,
        },
        timestamp(6),
    );
    drop(actor);

    let mut store = Store::open(&data_path, 7_000).unwrap();
    store
        .set_session_context(SESSION_ID, "work", "/work", 7_000)
        .unwrap();
    store
        .set_preferred_restore_location(SESSION_ID, &Location::new(9, "DP-2"), 7_000)
        .unwrap();
    store.set_restore_eligible(&binding(), true).unwrap();
    drop(store);
    let before = protected_state(&data_path);

    let mut projected = Actor::restore_with_metrics_and_title_resolver(
        Store::open(&data_path, 8_000).unwrap(),
        "state-projection",
        Default::default(),
        OpenCodeSessionTitleResolver::new(&source_path),
    )
    .unwrap();
    for (request_id, operation) in [
        (
            "list",
            RpcOperation::List {
                project: Some("/project".into()),
            },
        ),
        (
            "match-prefix",
            RpcOperation::MatchPrefix {
                prefix: "ses-".into(),
            },
        ),
        (
            "detail",
            RpcOperation::SessionDetail {
                session_id: SESSION_ID.into(),
            },
        ),
        (
            "priority",
            RpcOperation::ListPriority {
                project: Some("/project".into()),
                cwd: Some("/work".into()),
            },
        ),
    ] {
        let data = rpc_reply(&mut projected, request_id, operation, timestamp(8));
        let title = data
            .get("title")
            .or_else(|| data.as_array().and_then(|rows| rows.first()?.get("title")))
            .unwrap();
        assert_eq!(title, "Authoritative source title");
    }
    drop(projected);
    assert_eq!(protected_state(&data_path), before);
}

#[test]
fn legacy_and_opencode_imports_persist_their_titles_locally() {
    let temporary = TempDir::new();
    let legacy_path = temporary.path().join("legacy.db");
    let legacy = Connection::open(&legacy_path).unwrap();
    legacy
        .execute_batch(
            "CREATE TABLE session_status(
                 session_id TEXT PRIMARY KEY, project TEXT, title TEXT, status TEXT, cost,
                 priority INTEGER, terminal_open INTEGER, kitty_pid INTEGER, i3_mark TEXT,
                 workspace_i3 INTEGER, cwd TEXT, branch TEXT, profile TEXT, last_idle_at TEXT,
                 created_at TEXT NOT NULL
             );
             INSERT INTO session_status VALUES (
                 'ses-legacy', '/legacy', 'Legacy local title', 'reopen', 0, 1, 0, 0,
                 NULL, NULL, '/legacy', NULL, 'personal', NULL, '2024-01-01 00:00:00'
             );",
        )
        .unwrap();
    drop(legacy);

    let legacy_store_path = temporary.path().join("legacy-reconciler.db");
    let mut legacy_store = Store::open(&legacy_store_path, 0).unwrap();
    assert_eq!(
        import_legacy_intent(&mut legacy_store, &legacy_path, None, 1_000).unwrap(),
        ImportOutcome::Imported
    );
    drop(legacy_store);
    assert_eq!(
        Store::open(&legacy_store_path, 2_000)
            .unwrap()
            .session_detail("ses-legacy")
            .unwrap()
            .title,
        "Legacy local title"
    );

    let source_path = temporary.path().join("opencode.db");
    create_opencode_source(
        &source_path,
        &[("ses-opencode", "OpenCode imported title", 1_704_067_200_000)],
    );
    let cutover_store_path = temporary.path().join("cutover-reconciler.db");
    let mut cutover_store = Store::open(&cutover_store_path, 0).unwrap();
    let mut sleeper = SystemBackoffSleeper;
    assert_eq!(
        import_cutover_backfill_from_paths(
            &mut cutover_store,
            &legacy_path,
            &source_path,
            &mut sleeper,
            2_000,
        )
        .unwrap(),
        ImportOutcome::Imported
    );
    drop(cutover_store);
    let reopened = Store::open(&cutover_store_path, 3_000).unwrap();
    assert_eq!(
        reopened.session_detail("ses-legacy").unwrap().title,
        "Legacy local title"
    );
    assert_eq!(
        reopened.session_detail("ses-opencode").unwrap().title,
        "OpenCode imported title"
    );
}
