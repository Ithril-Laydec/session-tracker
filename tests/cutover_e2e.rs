use std::{
    fs,
    io::{Read, Write},
    net::Shutdown,
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    process::{Child, Command},
    sync::atomic::{AtomicUsize, Ordering},
    thread,
    time::{Duration, Instant},
};

use rusqlite::{params, Connection, OpenFlags};
use session_reconciler::migration::migrate;

static NEXT_TEMP_DIR: AtomicUsize = AtomicUsize::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new() -> Self {
        let number = NEXT_TEMP_DIR.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "session-reconciler-cutover-e2e-{}-{number}",
            std::process::id()
        ));
        fs::create_dir_all(&path).unwrap();
        Self { path }
    }

    fn child(&self, name: &str) -> PathBuf {
        self.path.join(name)
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.path).unwrap();
    }
}

fn binary() -> Command {
    Command::new(env!("CARGO_BIN_EXE_session-reconciler"))
}

struct DaemonChild(Child);

impl Drop for DaemonChild {
    fn drop(&mut self) {
        if self.0.try_wait().ok().flatten().is_none() {
            let _ = Command::new("kill")
                .args(["-TERM", &self.0.id().to_string()])
                .status();
            let _ = self.0.wait();
        }
    }
}

fn create_legacy(path: &Path) {
    let database = Connection::open(path).unwrap();
    database
        .execute_batch(
            "CREATE TABLE session_status(
                session_id TEXT PRIMARY KEY, project TEXT, title TEXT, status TEXT, cost,
                priority INTEGER, terminal_open INTEGER, kitty_pid INTEGER, i3_mark TEXT,
                workspace_i3 INTEGER, cwd TEXT, branch TEXT, profile TEXT, last_idle_at TEXT,
                created_at TEXT NOT NULL
            );",
        )
        .unwrap();
    for (session_id, priority) in [("ses-legacy", 4_i64), ("ses-swap", 2_i64)] {
        database
            .execute(
                "INSERT INTO session_status VALUES (
                    ?1, '/legacy', ?1, 'open', 1.5, ?2, 1, 10, 'old-mark', 13,
                    '/legacy', 'main', 'personal', 'legacy-live-fact', '2024-01-01T00:00:00Z'
                )",
                params![session_id, priority],
            )
            .unwrap();
    }
}

fn create_opencode(path: &Path) {
    let database = Connection::open(path).unwrap();
    database
        .execute_batch(
            "CREATE TABLE migration(id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL);
             INSERT INTO migration VALUES ('20260510033149_session_usage', 1);
             CREATE TABLE session(
               id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL,
               title TEXT NOT NULL, cost REAL NOT NULL DEFAULT 0,
               time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
             );
              INSERT INTO session VALUES (
                'ses-history', NULL, '/history', 'History', 2.5,
                1704067200000, 1704067201000
              );
              INSERT INTO session VALUES (
                'ses-legacy', NULL, '/legacy', 'Source Legacy', 0,
                1704067200000, 1704067201000
              );",
        )
        .unwrap();
    database
        .execute_batch(include_str!("fixtures/activity-schema.sql"))
        .unwrap();
}

fn schema_version(path: &Path) -> i64 {
    let database = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    database
        .query_row("SELECT MAX(version) FROM schema_migration", [], |row| {
            row.get(0)
        })
        .unwrap()
}

fn seed_dead_restore_candidate(path: &Path) {
    let mut database = Connection::open(path).unwrap();
    migrate(&mut database, 0).unwrap();
    database
        .execute(
            "UPDATE intent_session SET restore_eligible = 1 WHERE session_id = 'ses-legacy'",
            [],
        )
        .unwrap();
    database
        .execute_batch(
            "INSERT INTO opencode_incarnation VALUES ('restore-boot', 1, 1, 'opencode');
             INSERT INTO kitty_incarnation VALUES ('restore-boot', 2, 2, 'kitty');
             INSERT INTO publisher_source VALUES ('restore-publisher', 'restore-generation', 1);
             INSERT INTO binding(
                session_id, op_boot_id, op_pid, op_starttime_ticks,
                kitty_boot_id, kitty_pid, kitty_starttime_ticks,
                publisher_id, publisher_generation, association_generation,
                state, restore_eligible, workspace, monitor, dead_at_unix_ms, dead_reason
             ) VALUES (
                'ses-legacy', 'restore-boot', 1, 1, 'restore-boot', 2, 2,
                'restore-publisher', 'restore-generation', 1,
                'dead', 1, 13, 'DP-1', 1, 'collector_absent'
             );",
        )
        .unwrap();
}

fn wait_for_socket(socket: &Path) {
    let deadline = Instant::now() + Duration::from_secs(2);
    while !socket.exists() {
        assert!(Instant::now() < deadline, "daemon socket did not appear");
        thread::sleep(Duration::from_millis(10));
    }
}

fn rpc(socket: &Path, operation: &str, args: serde_json::Value) -> serde_json::Value {
    let mut stream = UnixStream::connect(socket).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .unwrap();
    let mut request = serde_json::to_vec(&serde_json::json!({
        "v": 1,
        "kind": "request",
        "request_id": "550e8400-e29b-41d4-a716-446655440010",
        "op": operation,
        "args": args,
    }))
    .unwrap();
    request.push(b'\n');
    stream.write_all(&request).unwrap();
    stream.shutdown(Shutdown::Write).unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    let response: serde_json::Value = serde_json::from_str(&response).unwrap();
    assert_eq!(response["ok"], true, "{operation}: {response}");
    response["data"].clone()
}

fn terminate(child: &mut Child) {
    let status = Command::new("kill")
        .args(["-TERM", &child.id().to_string()])
        .status()
        .unwrap();
    assert!(status.success());
    assert!(child.wait().unwrap().success());
}

#[test]
fn hermetic_cutover_imports_then_serves_stateful_rpc_from_an_actual_daemon_process() {
    let temporary = TempDir::new();
    let legacy = temporary.child("legacy.db");
    let opencode = temporary.child("opencode.db");
    let data = temporary.child("data/session-reconciler.db");
    let runtime = temporary.child("runtime");
    create_legacy(&legacy);
    create_opencode(&opencode);
    let legacy_before = fs::read(&legacy).unwrap();
    let opencode_before = fs::read(&opencode).unwrap();

    let import = binary()
        .arg("import")
        .env_clear()
        .env("SESSION_RECONCILER_DATA_PATH", &data)
        .env("SESSION_RECONCILER_LEGACY_DATA_PATH", &legacy)
        .env("SESSION_RECONCILER_OPENCODE_DATA_PATH", &opencode)
        .output()
        .unwrap();
    assert!(import.status.success());
    assert_eq!(fs::read(&legacy).unwrap(), legacy_before);
    assert_eq!(fs::read(&opencode).unwrap(), opencode_before);
    seed_dead_restore_candidate(&data);
    assert_eq!(
        schema_version(&data),
        6,
        "the deployed-format database must already be current before daemon startup"
    );

    let mut daemon = DaemonChild(
        binary()
            .arg("daemon")
            .env_clear()
            .env("SESSION_RECONCILER_RUNTIME_DIR", &runtime)
            .env("SESSION_RECONCILER_DATA_PATH", &data)
            .env("SESSION_RECONCILER_OPENCODE_DATA_PATH", &opencode)
            .spawn()
            .unwrap(),
    );
    let socket = runtime.join("reconciler.sock");
    wait_for_socket(&socket);
    assert_eq!(
        schema_version(&data),
        6,
        "daemon startup must not add a title-feature schema migration"
    );

    let status = rpc(&socket, "status", serde_json::json!({}));
    let listed = rpc(&socket, "list", serde_json::json!({"project": "/legacy"}));
    let restored = rpc(&socket, "restore_candidates", serde_json::json!({}));
    let continued = rpc(
        &socket,
        "continue_for_cwd",
        serde_json::json!({"cwd": "/legacy"}),
    );
    let priority = rpc(
        &socket,
        "set_priority",
        serde_json::json!({"session_id": "ses-legacy", "priority": 7}),
    );
    let swapped = rpc(
        &socket,
        "swap_priority",
        serde_json::json!({
            "first": {"session_id": "ses-legacy", "expected_priority": 7},
            "second": {"session_id": "ses-swap", "expected_priority": 2},
        }),
    );
    terminate(&mut daemon.0);

    assert!(status["generation"].is_string());
    assert_eq!(listed[0]["session_id"], "ses-legacy");
    assert_eq!(listed[0]["title"], "Source Legacy");
    assert_eq!(restored[0]["session_id"], "ses-legacy");
    assert_eq!(restored[0]["title"], "Source Legacy");
    assert_eq!(continued, "ses-legacy");
    assert_eq!(priority["priority"], 7);
    assert_eq!(swapped[0]["priority"], 2);
    assert_eq!(swapped[1]["priority"], 7);
}
