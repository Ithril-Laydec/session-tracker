use std::{
    fs,
    io::{Read, Write},
    net::Shutdown,
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

use rusqlite::{Connection, OpenFlags};
use session_reconciler::{
    collectors::CollectorOutcome,
    config::{Config, Schedule},
    domain::{BindingId, Location},
    ipc::{ProcessDto, PublisherEnvelope, PublisherIdentity, PublisherKind},
    migration::migrate,
    rpc::ReplyEnvelope,
    service::{run_daemon_until_shutdown_with_liveness, LivenessSource},
    store::{DisplayMetadata, Store},
};

static NEXT_TEMP_DIR: AtomicUsize = AtomicUsize::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new() -> Self {
        let number = NEXT_TEMP_DIR.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "session-reconciler-rpc-dispatch-{}-{number}",
            std::process::id()
        ));
        fs::create_dir_all(&path).unwrap();
        Self { path }
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.path).unwrap();
    }
}

#[derive(Clone)]
struct LiveLiveness;

impl LivenessSource for LiveLiveness {
    fn collect(&self, _binding: &BindingId) -> CollectorOutcome<Location> {
        CollectorOutcome::Live(Location::with_target(13, "DP-1", 42, "oc_ses-root"))
    }
}

#[derive(Clone)]
struct PhasedLiveness {
    live: Arc<AtomicBool>,
}

impl LivenessSource for PhasedLiveness {
    fn collect(&self, _binding: &BindingId) -> CollectorOutcome<Location> {
        if self.live.load(Ordering::Acquire) {
            CollectorOutcome::Live(Location::with_target(13, "DP-1", 42, "oc_ses-root"))
        } else {
            CollectorOutcome::TransientError
        }
    }
}

fn config(temporary: &TempDir) -> Config {
    Config {
        runtime_dir: temporary.path.join("runtime"),
        snapshot_path: temporary.path.join("runtime/polybar-snapshot.json"),
        data_path: temporary.path.join("data/session-reconciler.db"),
        schedule: Schedule {
            liveness_seconds: 1,
            removal_seconds: 30,
        },
    }
}

fn seed_restore_candidate(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut database = Connection::open(path).unwrap();
    migrate(&mut database, 0).unwrap();
    database
        .execute(
            "INSERT INTO intent_session(
                session_id, status, priority, profile, cwd, title, project,
                restore_eligible, created_unix_ms, updated_unix_ms
             ) VALUES ('ses-restore', 'open', 1, 'personal', '/restore', 'Restore',
                '/restore', 1, 1, 1)",
            [],
        )
        .unwrap();
    database
        .execute_batch(
            "INSERT INTO opencode_incarnation VALUES ('restore-boot', 1, 1, 'opencode');
             INSERT INTO kitty_incarnation VALUES ('restore-boot', 2, 2, 'kitty');
             INSERT INTO publisher_source VALUES ('restore-publisher', 'restore-generation', 1);",
        )
        .unwrap();
    database
        .execute(
            "INSERT INTO binding(
                session_id, op_boot_id, op_pid, op_starttime_ticks,
                kitty_boot_id, kitty_pid, kitty_starttime_ticks,
                publisher_id, publisher_generation, association_generation,
                 state, restore_eligible, workspace, monitor, dead_at_unix_ms, dead_reason
             ) VALUES (
                'ses-restore', 'restore-boot', 1, 1, 'restore-boot', 2, 2,
                'restore-publisher', 'restore-generation', 1,
                 'dead', 1, 7, 'DP-2', 1, 'collector_absent'
             )",
            [],
        )
        .unwrap();
}

fn create_opencode_source(path: &Path, titles: &[(&str, &str)]) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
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
    for (id, title) in titles {
        database
            .execute(
                "INSERT INTO session VALUES (?1, NULL, '/project', ?2, 0, 1, 1)",
                [id, title],
            )
            .unwrap();
    }
}

async fn wait_for_socket(socket: &Path) {
    tokio::time::timeout(Duration::from_secs(1), async {
        while !socket.exists() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
}

fn transact_blocking(socket: &Path, value: serde_json::Value) -> ReplyEnvelope {
    let mut stream = UnixStream::connect(socket).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .unwrap();
    let mut encoded = serde_json::to_vec(&value).unwrap();
    encoded.push(b'\n');
    stream.write_all(&encoded).unwrap();
    stream.shutdown(Shutdown::Write).unwrap();
    if value.get("kind").and_then(serde_json::Value::as_str) != Some("request") {
        return ReplyEnvelope::accepted(
            value["request_id"].as_str().unwrap_or(""),
            serde_json::json!({}),
        );
    }
    let mut reply = String::new();
    stream.read_to_string(&mut reply).unwrap();
    serde_json::from_str(&reply).unwrap()
}

async fn transact(socket: &Path, value: serde_json::Value) -> ReplyEnvelope {
    let socket = socket.to_path_buf();
    tokio::task::spawn_blocking(move || transact_blocking(&socket, value))
        .await
        .expect("socket transaction task must not panic")
}

fn publisher(kind: PublisherKind, sequence: u64, payload: serde_json::Value) -> PublisherEnvelope {
    let session_id = payload
        .get("session_id")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("ses-root")
        .to_owned();
    PublisherEnvelope {
        version: 1,
        kind,
        request_id: "550e8400-e29b-41d4-a716-446655440000".into(),
        publisher: PublisherIdentity {
            id: "00000000-0000-4000-8000-000000000001".into(),
            generation: "00000000-0000-4000-8000-000000000002".into(),
            seq: sequence,
        },
        opencode: ProcessDto {
            boot_id: "550e8400-e29b-41d4-a716-446655440003".into(),
            pid: std::process::id(),
            starttime_ticks: 100,
        },
        kitty: Some(ProcessDto {
            boot_id: "550e8400-e29b-41d4-a716-446655440003".into(),
            pid: 20,
            starttime_ticks: 200,
        }),
        session_id,
        profile: "personal".into(),
        cwd: "/project".into(),
        payload,
    }
}

async fn rpc(socket: &Path, operation: &str, args: serde_json::Value) -> ReplyEnvelope {
    transact(
        socket,
        serde_json::json!({
            "v": 1,
            "kind": "request",
            "request_id": "550e8400-e29b-41d4-a716-446655440010",
            "op": operation,
            "args": args,
        }),
    )
    .await
}

async fn wait_for_session_detail(socket: &Path) -> ReplyEnvelope {
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let detail = rpc(
                socket,
                "session_detail",
                serde_json::json!({"session_id": "ses-root"}),
            )
            .await;
            if detail.ok {
                return detail;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("actor must validate the pending event association")
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn managed_daemon_dispatches_every_rpc_dto_through_the_actor_and_socket() {
    let temporary = TempDir::new();
    let config = config(&temporary);
    seed_restore_candidate(&config.data_path);
    create_opencode_source(
        &temporary.path.join("data/opencode.db"),
        &[
            ("ses-root", "Source root"),
            ("ses-restore", "Source restore"),
        ],
    );
    let socket = config.runtime_dir.join("reconciler.sock");
    let (shutdown, stopped) = tokio::sync::oneshot::channel();
    let daemon = tokio::spawn(run_daemon_until_shutdown_with_liveness(
        config,
        LiveLiveness,
        async move {
            let _ = stopped.await;
        },
    ));
    wait_for_socket(&socket).await;

    let first_event = transact(
        &socket,
        serde_json::to_value(publisher(PublisherKind::Event, 1, serde_json::json!({"name":"session.created","session_id":"ses-root","payload":{"info":{"id":"ses-root","projectID":"project-1","directory":"/project","parentID":null,"title":"Root","version":"1.18.1","time":{"created":1,"updated":1}}}}))).unwrap(),
    )
    .await;
    let status_after_event = rpc(&socket, "status", serde_json::json!({})).await;
    let detail_after_validation = wait_for_session_detail(&socket).await;
    let event_created = transact(
        &socket,
        serde_json::to_value(publisher(
            PublisherKind::Event,
            2,
             serde_json::json!({"name":"session.created","session_id":"ses-root","payload":{"info":{"id":"ses-root","projectID":"project-1","directory":"/project","parentID":null,"title":"Root","version":"1.18.1","time":{"created":1,"updated":1}}}}),
        ))
        .unwrap(),
    )
    .await;
    let event_status = transact(
        &socket,
        serde_json::to_value(publisher(
            PublisherKind::Event,
            3,
             serde_json::json!({"name":"session.status","session_id":"ses-root","payload":{"sessionID":"ses-root","status":{"type":"idle"}}}),
        ))
        .unwrap(),
    )
    .await;

    let replies = vec![
        (
            "list",
            rpc(&socket, "list", serde_json::json!({"project": "/project"})).await,
        ),
        (
            "match_prefix",
            rpc(
                &socket,
                "match_prefix",
                serde_json::json!({"prefix": "ses-root"}),
            )
            .await,
        ),
        (
            "session_detail",
            rpc(
                &socket,
                "session_detail",
                serde_json::json!({"session_id": "ses-root"}),
            )
            .await,
        ),
        (
            "set_status_closed",
            rpc(
                &socket,
                "set_status",
                serde_json::json!({"session_id": "ses-root", "status": "closed"}),
            )
            .await,
        ),
        (
            "set_status_stash",
            rpc(
                &socket,
                "set_status",
                serde_json::json!({"session_id": "ses-root", "status": "stash"}),
            )
            .await,
        ),
        (
            "set_status_reopen",
            rpc(
                &socket,
                "set_status",
                serde_json::json!({"session_id": "ses-root", "status": "reopen"}),
            )
            .await,
        ),
        (
            "list_priority",
            rpc(
                &socket,
                "list_priority",
                serde_json::json!({"project": null, "cwd": null}),
            )
            .await,
        ),
        (
            "set_priority",
            rpc(
                &socket,
                "set_priority",
                serde_json::json!({"session_id": "ses-root", "priority": 5}),
            )
            .await,
        ),
        (
            "swap_priority",
            rpc(
                &socket,
                "swap_priority",
                serde_json::json!({"first": {"session_id": "ses-root", "expected_priority": 5}, "second": {"session_id": "ses-restore", "expected_priority": 1}}),
            )
            .await,
        ),
        (
            "prepare_launch",
            rpc(
                &socket,
                "prepare_launch",
                serde_json::json!({"session_id": "ses-root", "cwd": "/prepared"}),
            )
            .await,
        ),
        (
            "continue_for_cwd",
            rpc(
                &socket,
                "continue_for_cwd",
                serde_json::json!({"cwd": "/prepared"}),
            )
            .await,
        ),
        (
            "restore_candidates",
            rpc(&socket, "restore_candidates", serde_json::json!({})).await,
        ),
        (
            "jump_candidate",
            rpc(
                &socket,
                "jump_candidate",
                serde_json::json!({"focused_mark": null}),
            )
            .await,
        ),
        (
            "active_kitty_targets",
            rpc(&socket, "active_kitty_targets", serde_json::json!({})).await,
        ),
        ("status", rpc(&socket, "status", serde_json::json!({})).await),
    ];

    shutdown.send(()).unwrap();
    let daemon_result = daemon.await.expect("daemon task must join");
    if let Err(error) = daemon_result {
        panic!("daemon shutdown failed: {error:?}");
    }

    assert!(first_event.ok);
    assert!(status_after_event.ok);
    assert_eq!(status_after_event.data["accepted_messages"], 1);
    assert_eq!(status_after_event.data["rejected_messages"], 0);
    assert_eq!(status_after_event.data["pending_publishers"], 1);
    assert_eq!(detail_after_validation.data["session_id"], "ses-root");
    assert!(event_created.ok);
    assert!(event_status.ok);
    for (operation, reply) in &replies {
        assert!(reply.ok, "{operation}: {reply:?}");
    }
    assert_eq!(replies[0].1.data[0]["session_id"], "ses-root");
    assert_eq!(replies[0].1.data[0]["title"], "Source root");
    assert_eq!(replies[3].1.data["status"], "closed");
    assert_eq!(replies[4].1.data["status"], "stash");
    assert_eq!(replies[5].1.data["status"], "reopen");
    assert_eq!(replies[8].1.data[0]["priority"], 1);
    assert_eq!(replies[8].1.data[1]["priority"], 5);
    assert_eq!(replies[9].1.data["cwd"], "/prepared");
    assert_eq!(replies[10].1.data, "ses-root");
    assert_eq!(replies[11].1.data[0]["session_id"], "ses-restore");
    assert_eq!(replies[12].1.data["workspace"], 13);
    assert_eq!(replies[13].1.data[0]["pid"], 20);
    assert!(replies[14].1.data["generation"].is_string());
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_uses_configured_opencode_titles_for_fresh_and_restored_list_requests() {
    let temporary = TempDir::new();
    let config = config(&temporary);
    seed_restore_candidate(&config.data_path);
    create_opencode_source(
        &temporary.path.join("data/opencode.db"),
        &[
            ("ses-root", "Fresh source title"),
            ("ses-restore", "Fresh restore source title"),
        ],
    );
    let socket = config.runtime_dir.join("reconciler.sock");

    let (shutdown, stopped) = tokio::sync::oneshot::channel();
    let daemon = tokio::spawn(run_daemon_until_shutdown_with_liveness(
        config.clone(),
        LiveLiveness,
        async move {
            let _ = stopped.await;
        },
    ));
    wait_for_socket(&socket).await;
    assert!(transact(
        &socket,
        serde_json::to_value(publisher(
            PublisherKind::Event,
            1,
            serde_json::json!({"name":"session.created","session_id":"ses-root","payload":{"info":{"id":"ses-root","projectID":"project-1","directory":"/project","parentID":null,"title":"Local title","version":"1.18.1","time":{"created":1,"updated":1}}}}),
        ))
        .unwrap(),
    )
    .await
    .ok);
    let fresh = wait_for_session_detail(&socket).await;
    assert_eq!(fresh.data["title"], "Fresh source title");
    let list_page = rpc(
        &socket,
        "list_page",
        serde_json::json!({"project": "/project", "cursor": null, "limit": 1}),
    )
    .await;
    let match_prefix_page = rpc(
        &socket,
        "match_prefix_page",
        serde_json::json!({"prefix": "ses-root", "cursor": null, "limit": 1}),
    )
    .await;
    let list_priority_page = rpc(
        &socket,
        "list_priority_page",
        serde_json::json!({"project": null, "cwd": null, "cursor": null, "limit": 10}),
    )
    .await;
    let restore_candidates_page = rpc(
        &socket,
        "restore_candidates_page",
        serde_json::json!({"cursor": null, "limit": 1}),
    )
    .await;
    for (operation, reply) in [
        ("list_page", &list_page),
        ("match_prefix_page", &match_prefix_page),
        ("list_priority_page", &list_priority_page),
        ("restore_candidates_page", &restore_candidates_page),
    ] {
        assert!(reply.ok, "{operation}: {reply:?}");
    }
    assert_eq!(list_page.data["items"][0]["title"], "Fresh source title");
    assert_eq!(
        match_prefix_page.data["items"][0]["title"],
        "Fresh source title"
    );
    assert_eq!(
        list_priority_page.data["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["session_id"] == "ses-root")
            .unwrap()["title"],
        "Fresh source title"
    );
    assert_eq!(
        restore_candidates_page.data["items"][0]["title"],
        "Fresh restore source title"
    );

    let source = temporary.path.join("data/opencode.db");
    fs::remove_file(&source).unwrap();
    let unavailable = rpc(&socket, "list", serde_json::json!({"project": "/project"})).await;
    assert!(!unavailable.ok);
    assert_eq!(unavailable.error.unwrap().code, "TITLE_SOURCE_UNAVAILABLE");
    create_opencode_source(
        &source,
        &[
            ("ses-root", "Restored source title"),
            ("ses-restore", "Restored restore source title"),
        ],
    );
    shutdown.send(()).unwrap();
    daemon.await.unwrap().unwrap();

    let (shutdown, stopped) = tokio::sync::oneshot::channel();
    let daemon = tokio::spawn(run_daemon_until_shutdown_with_liveness(
        config,
        LiveLiveness,
        async move {
            let _ = stopped.await;
        },
    ));
    wait_for_socket(&socket).await;
    let restored = rpc(&socket, "list", serde_json::json!({"project": "/project"})).await;
    assert!(restored.ok, "{restored:?}");
    assert_eq!(restored.data[0]["title"], "Restored source title");
    shutdown.send(()).unwrap();
    daemon.await.unwrap().unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn daemon_projects_source_title_edges_over_unix_rpc_without_mutating_local_titles() {
    let temporary = TempDir::new();
    let config = config(&temporary);
    let source = temporary.path.join("data/opencode.db");
    create_opencode_source(&source, &[("ses-root", "Initial source title")]);
    let mut store = Store::open(&config.data_path, 0).unwrap();
    store.ensure_session("ses-missing", 0).unwrap();
    store
        .refresh_display_metadata(
            "ses-missing",
            DisplayMetadata {
                title: Some("Local missing title"),
                ..Default::default()
            },
            0,
        )
        .unwrap();
    drop(store);
    let socket = config.runtime_dir.join("reconciler.sock");
    let (shutdown, stopped) = tokio::sync::oneshot::channel();
    let daemon = tokio::spawn(run_daemon_until_shutdown_with_liveness(
        config.clone(),
        LiveLiveness,
        async move {
            let _ = stopped.await;
        },
    ));
    wait_for_socket(&socket).await;
    assert!(transact(
        &socket,
        serde_json::to_value(publisher(
            PublisherKind::Event,
            1,
            serde_json::json!({"name":"session.created","session_id":"ses-root","payload":{"info":{"id":"ses-root","projectID":"project-1","directory":"/project","parentID":null,"title":"Local root title","version":"1.18.1","time":{"created":1,"updated":1}}}}),
        ))
        .unwrap(),
    )
    .await
    .ok);
    wait_for_session_detail(&socket).await;

    let missing = rpc(
        &socket,
        "session_detail",
        serde_json::json!({"session_id": "ses-missing"}),
    )
    .await;
    assert!(missing.ok);
    assert_eq!(missing.data["title"], "");

    let database = Connection::open(&source).unwrap();
    database
        .execute(
            "UPDATE session SET title = 'Changed source title' WHERE id = 'ses-root'",
            [],
        )
        .unwrap();
    drop(database);
    let changed = rpc(
        &socket,
        "session_detail",
        serde_json::json!({"session_id": "ses-root"}),
    )
    .await;
    assert!(changed.ok);
    assert_eq!(changed.data["title"], "Changed source title");

    let database = Connection::open(&source).unwrap();
    database
        .execute("UPDATE session SET title = '' WHERE id = 'ses-root'", [])
        .unwrap();
    drop(database);
    let empty = rpc(
        &socket,
        "session_detail",
        serde_json::json!({"session_id": "ses-root"}),
    )
    .await;
    assert!(empty.ok);
    assert_eq!(empty.data["title"], "");

    let database = Connection::open(&source).unwrap();
    database
        .execute("DELETE FROM session WHERE id = 'ses-root'", [])
        .unwrap();
    drop(database);
    let deleted = rpc(
        &socket,
        "session_detail",
        serde_json::json!({"session_id": "ses-root"}),
    )
    .await;
    assert!(deleted.ok);
    assert_eq!(deleted.data["title"], "");

    let database = Connection::open(&source).unwrap();
    database
        .execute_batch(
            "DROP TABLE session;
             CREATE TABLE session(
                 id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL,
                 title TEXT NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
             );",
        )
        .unwrap();
    drop(database);
    let incompatible = rpc(
        &socket,
        "session_detail",
        serde_json::json!({"session_id": "ses-root"}),
    )
    .await;
    assert!(!incompatible.ok);
    assert_eq!(incompatible.error.unwrap().code, "TITLE_SOURCE_UNAVAILABLE");

    shutdown.send(()).unwrap();
    daemon.await.unwrap().unwrap();
    assert_eq!(
        Store::open(&config.data_path, 1_000)
            .unwrap()
            .session_detail("ses-root")
            .unwrap()
            .title,
        "Local root title"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn publisher_stays_memory_only_before_liveness_and_projects_after_validation() {
    let temporary = TempDir::new();
    let config = config(&temporary);
    create_opencode_source(
        &temporary.path.join("data/opencode.db"),
        &[("ses-root", "Source root")],
    );
    let data_path = config.data_path.clone();
    let live = Arc::new(AtomicBool::new(false));
    let socket = config.runtime_dir.join("reconciler.sock");
    let (shutdown, stopped) = tokio::sync::oneshot::channel();
    let daemon = tokio::spawn(run_daemon_until_shutdown_with_liveness(
        config,
        PhasedLiveness {
            live: Arc::clone(&live),
        },
        async move {
            let _ = stopped.await;
        },
    ));
    wait_for_socket(&socket).await;

    let event = serde_json::to_value(publisher(
        PublisherKind::Event,
        1,
        serde_json::json!({
            "name":"session.status",
            "session_id":"ses-root",
             "payload":{"sessionID":"ses-root","status":{"type":"busy"}}
        }),
    ))
    .unwrap();
    let first = transact(&socket, event.clone()).await;
    assert!(first.ok);
    let pending = rpc(&socket, "status", serde_json::json!({})).await;
    assert_eq!(pending.data["pending_publishers"], 1);
    let db = Connection::open_with_flags(&data_path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    for table in [
        "publisher_source",
        "event_source",
        "materialized_session",
        "semantic_request",
        "binding",
    ] {
        assert_eq!(
            db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0,
            "unvalidated publisher persisted {table}"
        );
    }
    drop(db);

    live.store(true, Ordering::Release);
    tokio::time::sleep(Duration::from_millis(1_100)).await;
    let later = transact(
        &socket,
        serde_json::to_value(publisher(
            PublisherKind::Event,
            2,
            serde_json::json!({
                "name":"session.status",
                "session_id":"ses-root",
                 "payload":{"sessionID":"ses-root","status":{"type":"idle"}}
            }),
        ))
        .unwrap(),
    )
    .await;
    assert!(later.ok);
    let detail = wait_for_session_detail(&socket).await;
    assert_eq!(detail.data["effective_state"], "idle");

    shutdown.send(()).unwrap();
    daemon.await.unwrap().unwrap();
}
