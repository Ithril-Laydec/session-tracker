use std::{
    fs,
    io::{Read, Write},
    net::Shutdown,
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    sync::atomic::{AtomicUsize, Ordering},
    time::Duration,
};

use rusqlite::{Connection, OpenFlags, OptionalExtension};

use session_reconciler::{
    actor::{Actor, ActorError, Command, RuntimeMetrics, Timestamp},
    collectors::CollectorOutcome,
    config::{Config, Schedule},
    domain::{BindingId, Location, ProcessIdentity},
    ipc::{ProcessDto, PublisherEnvelope, PublisherIdentity, PublisherKind},
    rpc::{ReplyEnvelope, RpcOperation},
    service::{
        command_channel, dispatch_publisher, reconcile_liveness, run_daemon_until_shutdown,
        run_daemon_until_shutdown_with_liveness, run_until_shutdown, Clock, LivenessSource,
        QueueResult, ReconciliationSchedule, ServiceError, SnapshotPublishOutcome,
        SnapshotPublisher, SnapshotRetryState, SnapshotWriter, ACTOR_QUEUE_CAPACITY,
    },
    snapshot::{write_atomic, Snapshot},
    store::Store,
};

static NEXT_TEMP_DIR: AtomicUsize = AtomicUsize::new(0);

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new() -> Self {
        let number = NEXT_TEMP_DIR.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "session-reconciler-service-{}-{number}",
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

fn create_v3_parent_database(path: &Path) {
    let db = Connection::open(path).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode=WAL;
         CREATE TABLE schema_migration(version INTEGER PRIMARY KEY, applied_unix_ms INTEGER NOT NULL);
         INSERT INTO schema_migration VALUES (3,1);
         CREATE TABLE intent_session(
           session_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'open', priority INTEGER NOT NULL DEFAULT 0,
           profile TEXT NOT NULL DEFAULT 'personal', cwd TEXT, title TEXT NOT NULL DEFAULT '', project TEXT NOT NULL DEFAULT '',
           branch TEXT, cost REAL NOT NULL DEFAULT 0, preferred_restore_workspace INTEGER,
           preferred_restore_monitor TEXT, restore_eligible INTEGER NOT NULL DEFAULT 0,
           created_unix_ms INTEGER NOT NULL, updated_unix_ms INTEGER NOT NULL,
           parent_session_id TEXT, source_created_unix_ms INTEGER, source_updated_unix_ms INTEGER);
         CREATE TABLE opencode_incarnation(boot_id TEXT NOT NULL,pid INTEGER NOT NULL,starttime_ticks INTEGER NOT NULL,executable TEXT NOT NULL,PRIMARY KEY(boot_id,pid,starttime_ticks));
         CREATE TABLE kitty_incarnation(boot_id TEXT NOT NULL,pid INTEGER NOT NULL,starttime_ticks INTEGER NOT NULL,comm TEXT NOT NULL,PRIMARY KEY(boot_id,pid,starttime_ticks));
         CREATE TABLE publisher_source(publisher_id TEXT NOT NULL,publisher_generation TEXT NOT NULL,max_accepted_seq INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(publisher_id,publisher_generation));
         CREATE TABLE binding(binding_id INTEGER PRIMARY KEY,session_id TEXT NOT NULL,op_boot_id TEXT NOT NULL,op_pid INTEGER NOT NULL,op_starttime_ticks INTEGER NOT NULL,kitty_boot_id TEXT NOT NULL,kitty_pid INTEGER NOT NULL,kitty_starttime_ticks INTEGER NOT NULL,publisher_id TEXT NOT NULL,publisher_generation TEXT NOT NULL,association_generation INTEGER NOT NULL,state TEXT NOT NULL,restore_eligible INTEGER NOT NULL,event_seq INTEGER NOT NULL DEFAULT 0,x11_window INTEGER,i3_mark TEXT,workspace INTEGER,monitor TEXT);
         CREATE TABLE materialized_session(publisher_id TEXT NOT NULL,publisher_generation TEXT NOT NULL,session_id TEXT NOT NULL,parent_session_id TEXT,status TEXT NOT NULL,pending_permission INTEGER NOT NULL,pending_question INTEGER NOT NULL,event_seq INTEGER NOT NULL,PRIMARY KEY(publisher_id,publisher_generation,session_id));
         CREATE TABLE semantic_request(publisher_id TEXT NOT NULL,publisher_generation TEXT NOT NULL,session_id TEXT NOT NULL,request_kind TEXT NOT NULL,request_id TEXT NOT NULL,accepted_seq INTEGER NOT NULL,PRIMARY KEY(publisher_id,publisher_generation,session_id,request_kind,request_id));
         CREATE TABLE event_source(publisher_id TEXT NOT NULL,publisher_generation TEXT NOT NULL,PRIMARY KEY(publisher_id,publisher_generation));
         CREATE TABLE projection_meta(id INTEGER PRIMARY KEY,revision INTEGER NOT NULL,material_hash TEXT NOT NULL);
         CREATE TABLE import_marker(name TEXT PRIMARY KEY,source_path TEXT NOT NULL,source_sha256 TEXT,completed_unix_ms INTEGER NOT NULL);
         CREATE TABLE import_source(marker_name TEXT NOT NULL,role TEXT NOT NULL,path TEXT NOT NULL,fingerprint TEXT,PRIMARY KEY(marker_name,role));
          INSERT INTO intent_session(session_id,status,priority,profile,cwd,title,project,restore_eligible,created_unix_ms,updated_unix_ms) VALUES ('root','open',4,'personal','/root','Root','/root',0,1,2);
          INSERT INTO intent_session(session_id,status,priority,profile,cwd,title,project,restore_eligible,created_unix_ms,updated_unix_ms) VALUES ('child','reopen',7,'work','/child','Child','/child',1,3,4);
          INSERT INTO publisher_source VALUES ('publisher','generation',9);
          INSERT INTO opencode_incarnation VALUES ('boot',10,100,'opencode');
          INSERT INTO kitty_incarnation VALUES ('boot',20,200,'kitty');
          INSERT INTO binding(binding_id,session_id,op_boot_id,op_pid,op_starttime_ticks,kitty_boot_id,kitty_pid,kitty_starttime_ticks,publisher_id,publisher_generation,association_generation,state,restore_eligible,event_seq,x11_window,i3_mark,workspace,monitor) VALUES (1,'child','boot',10,100,'boot',20,200,'publisher','generation',3,'active',1,9,42,'mark-child',3,'HDMI-1');
          INSERT INTO materialized_session VALUES ('publisher','generation','child',NULL,'idle',1,0,9);
          INSERT INTO semantic_request VALUES ('publisher','generation','child','permission','request-1',9);
          INSERT INTO event_source VALUES ('publisher','generation');
          INSERT INTO projection_meta VALUES (1,12,'projection-hash');",
     )
    .unwrap();
}

fn create_parent_source(path: &Path) -> Connection {
    let db = Connection::open(path).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA wal_autocheckpoint=0;
         CREATE TABLE migration(id TEXT PRIMARY KEY,time_completed INTEGER NOT NULL);
         INSERT INTO migration VALUES ('20260510033149_session_usage',1);
         CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT NOT NULL,title TEXT NOT NULL,cost REAL NOT NULL,time_created INTEGER NOT NULL,time_updated INTEGER NOT NULL);
         INSERT INTO session VALUES ('root',NULL,'/root','',0,1,2),('child','root','/child','Child',0,3,4);",
    )
    .unwrap();
    db
}

fn create_title_source(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let database = create_parent_source(path);
    database
        .execute_batch(include_str!("fixtures/activity-schema.sql"))
        .unwrap();
    database
        .execute(
            "INSERT INTO session VALUES ('ses-root',NULL,'/project','Source title',0,5,6)",
            [],
        )
        .unwrap();
}

fn create_locked_parent_source(path: &Path) -> Connection {
    let db = Connection::open(path).unwrap();
    db.execute_batch(
        "PRAGMA journal_mode=DELETE;
         CREATE TABLE migration(id TEXT PRIMARY KEY,time_completed INTEGER NOT NULL);
         INSERT INTO migration VALUES ('20260510033149_session_usage',1);
         CREATE TABLE session(id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT NOT NULL,title TEXT NOT NULL,cost REAL NOT NULL,time_created INTEGER NOT NULL,time_updated INTEGER NOT NULL);
         INSERT INTO session VALUES ('root',NULL,'/root','',0,1,2),('child','root','/child','Child',0,3,4);
         BEGIN EXCLUSIVE;",
    )
    .unwrap();
    db
}

type MaterializedFingerprintRow = (
    String,
    String,
    String,
    Option<String>,
    String,
    i64,
    i64,
    i64,
);

#[derive(Debug, Clone, PartialEq, Eq)]
struct V3Fingerprint {
    migrations: Vec<(i64, i64)>,
    schema: Vec<String>,
    representative_intent: (
        String,
        i64,
        String,
        String,
        String,
        i64,
        i64,
        i64,
        Option<String>,
    ),
    representative_binding: (String, i64, i64, Option<i64>, String, Option<i64>, String),
    materialized_rows: Vec<MaterializedFingerprintRow>,
    semantic_requests: Vec<(String, String, String, String, String, i64)>,
    table_counts: Vec<(String, i64)>,
    marker_count: i64,
    max_sequence: i64,
    projection: Option<(i64, String)>,
}

fn v3_fingerprint(path: &Path) -> V3Fingerprint {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let migrations = db
        .prepare("SELECT version, applied_unix_ms FROM schema_migration ORDER BY version")
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let schema = db
        .prepare(
            "SELECT type || ':' || name || ':' || COALESCE(sql, '')
             FROM sqlite_master WHERE type IN ('table','index') ORDER BY type, name",
        )
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<Result<Vec<String>, _>>()
        .unwrap();
    let representative_intent = db
        .query_row(
            "SELECT status, priority, profile, cwd, title, restore_eligible,
                    created_unix_ms, updated_unix_ms, parent_session_id
             FROM intent_session WHERE session_id='child'",
            [],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                    row.get(7)?,
                    row.get(8)?,
                ))
            },
        )
        .unwrap();
    let table_counts = [
        "intent_session",
        "publisher_source",
        "binding",
        "event_source",
        "materialized_session",
        "semantic_request",
    ]
    .into_iter()
    .map(|table| {
        (
            table.to_owned(),
            db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
                row.get(0)
            })
            .unwrap(),
        )
    })
    .collect();
    let materialized_rows = db
        .prepare(
            "SELECT publisher_id, publisher_generation, session_id, parent_session_id,
                    status, pending_permission, pending_question, event_seq
             FROM materialized_session ORDER BY publisher_id, publisher_generation, session_id",
        )
        .unwrap()
        .query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
                row.get(6)?,
                row.get(7)?,
            ))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let semantic_requests = db
        .prepare(
            "SELECT publisher_id, publisher_generation, session_id, request_kind,
                    request_id, accepted_seq
             FROM semantic_request
             ORDER BY publisher_id, publisher_generation, session_id, request_kind, request_id",
        )
        .unwrap()
        .query_map([], |row| {
            Ok((
                row.get(0)?,
                row.get(1)?,
                row.get(2)?,
                row.get(3)?,
                row.get(4)?,
                row.get(5)?,
            ))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    let representative_binding = db
        .query_row(
            "SELECT state, restore_eligible, event_seq, x11_window, i3_mark, workspace, monitor
             FROM binding WHERE binding_id=1",
            [],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                    row.get(5)?,
                    row.get(6)?,
                ))
            },
        )
        .unwrap();
    let marker_count = db
        .query_row(
            "SELECT COUNT(*) FROM import_marker WHERE name='parent-relationships-v4'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let max_sequence = db
        .query_row(
            "SELECT COALESCE(MAX(max_accepted_seq), 0) FROM publisher_source",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let projection = db
        .query_row(
            "SELECT revision, material_hash FROM projection_meta WHERE id=1",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .unwrap();
    V3Fingerprint {
        migrations,
        schema,
        representative_intent,
        representative_binding,
        materialized_rows,
        semantic_requests,
        table_counts,
        marker_count,
        max_sequence,
        projection,
    }
}

fn assert_failed_v3_startup(
    result: &Result<(), ServiceError>,
    expected: &V3Fingerprint,
    data_path: &Path,
    runtime_dir: &Path,
) {
    assert!(matches!(result, Err(ServiceError::Import(_))));
    assert_eq!(&v3_fingerprint(data_path), expected);
    assert!(!runtime_dir.join("reconciler.sock").exists());
    assert!(expected
        .schema
        .iter()
        .all(|entry| !entry.contains("ix_intent_parent")));
}

#[tokio::test]
async fn v3_startup_fails_closed_without_source_then_retries_the_whole_migration() {
    let temp = TempDir::new();
    let data_path = temp.path().join("session-reconciler.db");
    let source_path = temp.path().join("opencode.db");
    create_v3_parent_database(&data_path);
    let config = Config {
        runtime_dir: temp.path().join("runtime"),
        snapshot_path: temp.path().join("runtime/snapshot.json"),
        data_path: data_path.clone(),
        schedule: Schedule {
            liveness_seconds: 1,
            removal_seconds: 30,
        },
    };

    let before = v3_fingerprint(&data_path);
    let missing = tokio::time::timeout(
        Duration::from_secs(3),
        run_daemon_until_shutdown_with_liveness(config.clone(), AbsentLiveness, async {}),
    )
    .await
    .expect("missing source failure must be bounded");
    assert_failed_v3_startup(&missing, &before, &data_path, &config.runtime_dir);

    let locked_source = create_locked_parent_source(&source_path);
    let started = std::time::Instant::now();
    let locked = tokio::time::timeout(
        Duration::from_secs(3),
        run_daemon_until_shutdown_with_liveness(config.clone(), AbsentLiveness, async {}),
    )
    .await
    .expect("locked source failure must be bounded");
    assert!(started.elapsed() < Duration::from_secs(2));
    assert_failed_v3_startup(&locked, &before, &data_path, &config.runtime_dir);
    drop(locked_source);
    fs::remove_file(&source_path).unwrap();

    fs::create_dir(&source_path).unwrap();
    let unreadable = tokio::time::timeout(
        Duration::from_secs(3),
        run_daemon_until_shutdown_with_liveness(config.clone(), AbsentLiveness, async {}),
    )
    .await
    .expect("directory source failure must be bounded");
    assert_failed_v3_startup(&unreadable, &before, &data_path, &config.runtime_dir);
    fs::remove_dir(&source_path).unwrap();

    let incompatible_source = Connection::open(&source_path).unwrap();
    incompatible_source
        .execute_batch(
            "CREATE TABLE migration(id TEXT PRIMARY KEY,time_completed INTEGER NOT NULL);
             INSERT INTO migration VALUES ('20260510033149_session_usage',1);
             CREATE TABLE session(id TEXT PRIMARY KEY);",
        )
        .unwrap();
    drop(incompatible_source);
    let incompatible = tokio::time::timeout(
        Duration::from_secs(3),
        run_daemon_until_shutdown_with_liveness(config.clone(), AbsentLiveness, async {}),
    )
    .await
    .expect("incompatible source failure must be bounded");
    assert_failed_v3_startup(&incompatible, &before, &data_path, &config.runtime_dir);
    fs::remove_file(&source_path).unwrap();

    let conversion_source = create_parent_source(&source_path);
    conversion_source
        .execute("UPDATE session SET parent_id = X'FF' WHERE id='child'", [])
        .unwrap();
    drop(conversion_source);
    let conversion_failing = tokio::time::timeout(
        Duration::from_secs(3),
        run_daemon_until_shutdown_with_liveness(config.clone(), AbsentLiveness, async {}),
    )
    .await
    .expect("conversion failure must be bounded");
    assert_failed_v3_startup(
        &conversion_failing,
        &before,
        &data_path,
        &config.runtime_dir,
    );
    fs::remove_file(&source_path).unwrap();

    let source = create_parent_source(&source_path);
    let recovered = tokio::time::timeout(
        Duration::from_secs(3),
        run_daemon_until_shutdown_with_liveness(config.clone(), AbsentLiveness, async {}),
    )
    .await
    .expect("successful source repair must be bounded");
    assert!(recovered.is_ok(), "recovered startup failed: {recovered:?}");
    drop(source);

    let db = Connection::open_with_flags(&data_path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    assert_eq!(
        db.query_row("SELECT MAX(version) FROM schema_migration", [], |row| row
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        6
    );
    assert_eq!(
        db.query_row(
            "SELECT parent_session_id FROM intent_session WHERE session_id='child'",
            [],
            |row| row.get::<_, Option<String>>(0),
        )
        .unwrap(),
        Some("root".into())
    );
    let repaired_intent = db
        .query_row(
            "SELECT intent.status, intent.priority, intent.profile, intent.cwd, intent.title,
                    intent.restore_eligible, binding.event_seq
             FROM intent_session AS intent JOIN binding USING(session_id) WHERE intent.session_id='child'",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?, row.get::<_, i64>(5)?, row.get::<_, i64>(6)?)),
        )
        .unwrap();
    assert_eq!(
        repaired_intent,
        (
            "reopen".into(),
            7,
            "work".into(),
            "/child".into(),
            "Child".into(),
            1,
            9
        )
    );
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM import_marker WHERE name='parent-relationships-v4'",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
    drop(db);
    fs::remove_file(&source_path).unwrap();
    create_title_source(&source_path);

    let (shutdown, daemon) = start_managed_daemon_with_liveness(config.clone(), AbsentLiveness);
    let socket_path = config.runtime_dir.join("reconciler.sock");
    wait_for_socket(&socket_path).await;
    let status = transact_request(
        &socket_path,
        "{\"v\":1,\"kind\":\"request\",\"request_id\":\"550e8400-e29b-41d4-a716-446655440000\",\"op\":\"status\",\"args\":{}}\n",
    )
    .await;
    assert!(status.ok);
    let listing = transact_request(
        &socket_path,
        "{\"v\":1,\"kind\":\"request\",\"request_id\":\"00000000-0000-4000-8000-000000000001\",\"op\":\"list\",\"args\":{\"project\":null}}\n",
    )
    .await;
    assert!(listing.ok);
    let rows = listing.data.as_array().unwrap();
    assert!(rows.iter().any(|row| row["session_id"] == "root"));
    assert!(rows.iter().all(|row| row["session_id"] != "child"));
    let db = Connection::open_with_flags(&data_path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT intent.status, intent.priority, intent.profile, intent.cwd, intent.title,
                    intent.restore_eligible, binding.event_seq
             FROM intent_session AS intent JOIN binding USING(session_id) WHERE intent.session_id='child'",
            [],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, String>(2)?, row.get::<_, String>(3)?, row.get::<_, String>(4)?, row.get::<_, i64>(5)?, row.get::<_, i64>(6)?)),
        )
        .unwrap(),
        repaired_intent
    );
    drop(db);
    shutdown.send(()).unwrap();
    daemon.await.unwrap().unwrap();
}

struct FakeClock(Timestamp);

impl Clock for FakeClock {
    fn now(&self) -> Timestamp {
        self.0
    }
}

#[derive(Clone)]
struct AbsentLiveness;

impl LivenessSource for AbsentLiveness {
    fn collect(&self, _binding: &BindingId) -> CollectorOutcome<Location> {
        CollectorOutcome::Absent
    }
}

#[derive(Clone)]
struct LiveLiveness;

impl LivenessSource for LiveLiveness {
    fn collect(&self, _binding: &BindingId) -> CollectorOutcome<Location> {
        CollectorOutcome::Live(Location::new(13, "DP-1"))
    }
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

fn binding() -> BindingId {
    BindingId::new(
        "ses-root",
        ProcessIdentity::new(
            "550e8400-e29b-41d4-a716-446655440003",
            std::process::id(),
            100,
        ),
        ProcessIdentity::new("550e8400-e29b-41d4-a716-446655440003", 20, 200),
    )
}

fn alternate_binding() -> BindingId {
    BindingId::new(
        "ses-root",
        ProcessIdentity::new(
            "550e8400-e29b-41d4-a716-446655440003",
            std::process::id(),
            101,
        ),
        ProcessIdentity::new("550e8400-e29b-41d4-a716-446655440003", 21, 201),
    )
}

fn publisher_for(
    binding: &BindingId,
    source: &PublisherIdentity,
    sequence: u64,
) -> PublisherEnvelope {
    let mut message = publisher(
        PublisherKind::Event,
        sequence,
        self_contained_event("session.status"),
    );
    message.publisher = source.clone();
    message.opencode = ProcessDto {
        boot_id: binding.opencode.boot_id.clone(),
        pid: binding.opencode.pid,
        starttime_ticks: binding.opencode.starttime_ticks,
    };
    message.kitty = Some(ProcessDto {
        boot_id: binding.kitty.boot_id.clone(),
        pid: binding.kitty.pid,
        starttime_ticks: binding.kitty.starttime_ticks,
    });
    message
}

fn transact_publisher_blocking(socket_path: &Path, message: PublisherEnvelope) -> ReplyEnvelope {
    let mut stream = UnixStream::connect(socket_path).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(1)))
        .unwrap();
    let mut encoded = serde_json::to_vec(&message).unwrap();
    encoded.push(b'\n');
    stream.write_all(&encoded).unwrap();
    stream.shutdown(Shutdown::Write).unwrap();
    ReplyEnvelope::accepted(message.request_id, serde_json::json!({}))
}

async fn transact_publisher(socket_path: &Path, message: PublisherEnvelope) -> ReplyEnvelope {
    let socket_path = socket_path.to_path_buf();
    tokio::task::spawn_blocking(move || transact_publisher_blocking(&socket_path, message))
        .await
        .expect("publisher transaction task must not panic")
}

fn send_raw_oneway(socket_path: &Path, bytes: &[u8]) {
    let mut stream = UnixStream::connect(socket_path).unwrap();
    stream.write_all(bytes).unwrap();
    stream.shutdown(Shutdown::Write).unwrap();
}

fn send_raw_without_reply(socket_path: &Path, bytes: &[u8]) {
    let mut stream = UnixStream::connect(socket_path).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(1)))
        .unwrap();
    stream.write_all(bytes).unwrap();
    stream.shutdown(Shutdown::Write).unwrap();
    let mut reply = Vec::new();
    stream.read_to_end(&mut reply).unwrap();
    assert!(reply.is_empty(), "publisher received an unexpected reply");
}

fn read_snapshot(path: &Path) -> serde_json::Value {
    serde_json::from_slice(&fs::read(path).unwrap()).unwrap()
}

#[derive(Debug, Eq, PartialEq)]
struct StateFingerprint {
    table_counts: [u64; 6],
    max_sequence: u64,
    projection_revision: u64,
    restore_eligible: u64,
    location_fields: u64,
}

fn materialized_counts(path: &Path) -> StateFingerprint {
    let db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let count = |table: &str| {
        db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| {
            row.get(0)
        })
        .unwrap()
    };
    let max_sequence = db
        .query_row(
            "SELECT COALESCE(MAX(max_accepted_seq), 0) FROM publisher_source",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let projection_revision = db
        .query_row(
            "SELECT revision FROM projection_meta WHERE id = 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    let (restore_eligible, location_fields) = db
        .query_row(
            "SELECT COALESCE(SUM(restore_eligible), 0),\
                    COUNT(x11_window) + COUNT(i3_mark) + COUNT(workspace) + COUNT(monitor)\
               FROM binding",
            [],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .unwrap();
    StateFingerprint {
        table_counts: [
            count("intent_session"),
            count("publisher_source"),
            count("binding"),
            count("event_source"),
            count("materialized_session"),
            count("semantic_request"),
        ],
        max_sequence,
        projection_revision,
        restore_eligible,
        location_fields,
    }
}

fn self_contained_event(name: &str) -> serde_json::Value {
    let session_id = "ses-root";
    let payload = match name {
        "session.created" | "session.updated" | "session.deleted" => {
            serde_json::json!({"info": {"id": session_id}})
        }
        "session.status" => {
            serde_json::json!({"sessionID": session_id, "status": {"type": "busy"}})
        }
        "session.idle" => serde_json::json!({"sessionID": session_id}),
        "permission.asked" => serde_json::json!({
            "sessionID": session_id,
            "id": "per-request",
            "permission": "read",
            "patterns": [],
            "metadata": {},
            "always": []
        }),
        "permission.replied" => serde_json::json!({
            "sessionID": session_id,
            "requestID": "per-request",
            "reply": "once"
        }),
        "question.asked" => serde_json::json!({
            "sessionID": session_id,
            "id": "que-request",
            "questions": [{"question": "Choose", "header": "Choice", "options": []}]
        }),
        "question.replied" => serde_json::json!({
            "sessionID": session_id,
            "requestID": "que-request",
            "answers": []
        }),
        "question.rejected" => serde_json::json!({
            "sessionID": session_id,
            "requestID": "que-request"
        }),
        _ => panic!("unsupported test event"),
    };
    serde_json::json!({
        "name": name,
        "session_id": session_id,
        "payload": payload
    })
}

async fn wait_for_status<F>(socket_path: &Path, predicate: F) -> ReplyEnvelope
where
    F: Fn(&ReplyEnvelope) -> bool,
{
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let status = transact_request(
                socket_path,
                "{\"v\":1,\"kind\":\"request\",\"request_id\":\"550e8400-e29b-41d4-a716-446655440000\",\"op\":\"status\",\"args\":{}}\n",
            )
            .await;
            if predicate(&status) {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("status predicate must complete within the bounded poll")
}

fn transact_request_blocking(socket_path: &Path, request: &str) -> ReplyEnvelope {
    let mut stream = UnixStream::connect(socket_path).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(1)))
        .unwrap();
    stream.write_all(request.as_bytes()).unwrap();
    stream.shutdown(Shutdown::Write).unwrap();
    let mut reply = String::new();
    stream.read_to_string(&mut reply).unwrap();
    serde_json::from_str(&reply).unwrap()
}

fn try_transact_request_blocking(socket_path: &Path, request: &str) -> Option<ReplyEnvelope> {
    let mut stream = UnixStream::connect(socket_path).ok()?;
    stream
        .set_read_timeout(Some(Duration::from_secs(1)))
        .unwrap();
    stream.write_all(request.as_bytes()).unwrap();
    stream.shutdown(Shutdown::Write).unwrap();
    let mut reply = String::new();
    stream.read_to_string(&mut reply).unwrap();
    Some(serde_json::from_str(&reply).unwrap())
}

async fn transact_request(socket_path: &Path, request: &str) -> ReplyEnvelope {
    let socket_path = socket_path.to_path_buf();
    let request = request.to_owned();
    tokio::task::spawn_blocking(move || transact_request_blocking(&socket_path, &request))
        .await
        .expect("request transaction task must not panic")
}

async fn wait_for_daemon_status(socket_path: &Path, request: &str) -> ReplyEnvelope {
    let socket_path = socket_path.to_path_buf();
    let request = request.to_owned();
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let path = socket_path.clone();
            let request = request.clone();
            if let Some(status) =
                tokio::task::spawn_blocking(move || try_transact_request_blocking(&path, &request))
                    .await
                    .expect("status transaction task must not panic")
            {
                return status;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("daemon status must become available within the bounded poll")
}

async fn wait_for_fingerprint(path: &Path, predicate: impl Fn(&StateFingerprint) -> bool) {
    let path = path.to_path_buf();
    tokio::time::timeout(Duration::from_secs(3), async move {
        loop {
            if path.exists() {
                let fingerprint = materialized_counts(&path);
                if predicate(&fingerprint) {
                    return;
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("fingerprint predicate must complete within the bounded poll");
}

async fn wait_for_rejected_count(socket_path: &Path, expected: u64) -> ReplyEnvelope {
    let socket_path = socket_path.to_path_buf();
    tokio::time::timeout(Duration::from_secs(3), async move {
        loop {
            let request =
                "{\"v\":1,\"kind\":\"request\",\"request_id\":\"550e8400-e29b-41d4-a716-446655440000\",\"op\":\"status\",\"args\":{}}\n";
            let path = socket_path.clone();
            if let Some(reply) = tokio::task::spawn_blocking(move || {
                try_transact_request_blocking(&path, request)
            })
            .await
            .expect("status transaction task must not panic")
            {
                if reply.data["rejected_messages"] == expected {
                    return reply;
                }
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("rejected publisher count must complete within the bounded poll")
}

fn managed_config(runtime: &TempDir) -> Config {
    create_title_source(&runtime.path().join("data/opencode.db"));
    Config {
        runtime_dir: runtime.path().join("runtime"),
        snapshot_path: runtime.path().join("runtime/polybar-snapshot.json"),
        data_path: runtime.path().join("data/session-reconciler.db"),
        schedule: Schedule {
            liveness_seconds: 1,
            removal_seconds: 30,
        },
    }
}

fn start_managed_daemon(
    config: Config,
) -> (
    tokio::sync::oneshot::Sender<()>,
    tokio::task::JoinHandle<Result<(), session_reconciler::service::ServiceError>>,
) {
    start_managed_daemon_with_liveness(config, LiveLiveness)
}

fn start_managed_daemon_with_liveness<L: LivenessSource>(
    config: Config,
    liveness: L,
) -> (
    tokio::sync::oneshot::Sender<()>,
    tokio::task::JoinHandle<Result<(), session_reconciler::service::ServiceError>>,
) {
    let (shutdown, stopped) = tokio::sync::oneshot::channel();
    let daemon = tokio::spawn(run_daemon_until_shutdown_with_liveness(
        config,
        liveness,
        async move {
            let _ = stopped.await;
        },
    ));
    (shutdown, daemon)
}

async fn wait_for_socket(socket_path: &Path) {
    tokio::time::timeout(Duration::from_secs(1), async {
        while !socket_path.exists() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .unwrap();
}

#[test]
fn status_sees_accepted_rejected_and_dropped_counters_from_the_publisher_bridge() {
    let (sender, _receiver) = command_channel();
    let metrics = RuntimeMetrics::default();

    for _ in 0..ACTOR_QUEUE_CAPACITY {
        assert_eq!(
            sender.submit_publisher(Command::Tick),
            QueueResult::Accepted
        );
    }

    let reply = dispatch_publisher(
        &sender,
        &metrics,
        publisher(
            PublisherKind::Event,
            1,
            self_contained_event("session.status"),
        ),
    );
    assert!(reply.ok);
    let mut actor =
        Actor::new_with_metrics(Store::in_memory(0).unwrap(), "generation", metrics.clone());
    let (reply_sender, reply_receiver) = std::sync::mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: "status".into(),
                operation: RpcOperation::Status {},
                reply: reply_sender,
            },
            Timestamp {
                monotonic_seconds: 0,
                unix_ms: 0,
            },
        )
        .unwrap();
    assert_eq!(reply_receiver.recv().unwrap().data["dropped_messages"], 1);
    assert_eq!(sender.submit_request(Command::Tick), QueueResult::QueueFull);

    let (sender, mut receiver) = command_channel();
    let accepted = publisher(
        PublisherKind::Event,
        1,
        self_contained_event("session.status"),
    );
    assert!(dispatch_publisher(&sender, &metrics, accepted).ok);
    actor
        .handle(
            receiver.try_recv().unwrap(),
            Timestamp {
                monotonic_seconds: 1,
                unix_ms: 1,
            },
        )
        .unwrap();
    let mut rejected = publisher(
        PublisherKind::Goodbye,
        2,
        serde_json::json!({"disable_restore": true}),
    );
    rejected.publisher.id = "550e8400-e29b-41d4-a716-446655440010".into();
    rejected.publisher.generation = "550e8400-e29b-41d4-a716-446655440011".into();
    assert!(dispatch_publisher(&sender, &metrics, rejected).ok);
    assert!(matches!(
        actor.handle(
            receiver.try_recv().unwrap(),
            Timestamp {
                monotonic_seconds: 2,
                unix_ms: 2,
            },
        ),
        Err(ActorError::StaleSource)
    ));
    let (reply_sender, reply_receiver) = std::sync::mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: "status-after-bridge".into(),
                operation: RpcOperation::Status {},
                reply: reply_sender,
            },
            Timestamp {
                monotonic_seconds: 2,
                unix_ms: 2,
            },
        )
        .unwrap();
    let status = reply_receiver.recv().unwrap();
    assert_eq!(status.data["accepted_messages"], 1);
    assert_eq!(status.data["rejected_messages"], 1);
    assert_eq!(status.data["dropped_messages"], 1);
}

#[test]
fn reconciliation_schedule_runs_full_on_start_and_after_an_overdue_resume() {
    let mut schedule = ReconciliationSchedule::new();

    assert!(schedule.due(0).full);
    let at_one = schedule.due(1);
    assert!(at_one.liveness);
    let at_two = schedule.due(2);
    assert!(at_two.liveness);
    assert!(schedule.due(5).full);

    let mut uninterrupted = ReconciliationSchedule::new();
    assert_eq!(
        uninterrupted.due(0),
        session_reconciler::service::ReconciliationRequest {
            full: true,
            liveness: true,
        }
    );
    assert_eq!(
        uninterrupted.due(1),
        session_reconciler::service::ReconciliationRequest {
            full: false,
            liveness: true,
        }
    );
    assert_eq!(
        uninterrupted.due(2),
        session_reconciler::service::ReconciliationRequest {
            full: false,
            liveness: true,
        }
    );
    assert_eq!(
        uninterrupted.due(3),
        session_reconciler::service::ReconciliationRequest {
            full: false,
            liveness: true,
        }
    );
    assert_eq!(
        uninterrupted.due(4),
        session_reconciler::service::ReconciliationRequest {
            full: false,
            liveness: true,
        }
    );
}

#[tokio::test]
async fn service_publishes_a_fresh_complete_generation_before_graceful_shutdown() {
    let runtime = TempDir::new();
    let snapshot_path = runtime.path().join("polybar-snapshot.json");
    let actor = Actor::new(Store::in_memory(0).unwrap(), "generation-restarted");
    let (_sender, receiver) = command_channel();
    let clock = FakeClock(Timestamp {
        monotonic_seconds: 0,
        unix_ms: 1_000,
    });

    run_until_shutdown(actor, receiver, &clock, &snapshot_path, async {})
        .await
        .unwrap();

    let document: serde_json::Value =
        serde_json::from_slice(&fs::read(&snapshot_path).unwrap()).unwrap();
    assert_eq!(document["schema_version"], 1);
    assert_eq!(document["daemon_generation"], "generation-restarted");
    assert_eq!(document["revision"], 1);
    assert_eq!(document["generated_at_unix_ms"], 1_000);
    assert_eq!(document["slots"], serde_json::json!({}));
}

#[tokio::test]
async fn service_flushes_the_latest_complete_snapshot_when_all_command_senders_close() {
    let runtime = TempDir::new();
    let snapshot_path = runtime.path().join("polybar-snapshot.json");
    let actor = Actor::new(Store::in_memory(0).unwrap(), "generation-closed-channel");
    let (sender, receiver) = command_channel();
    drop(sender);
    let clock = FakeClock(Timestamp {
        monotonic_seconds: 3,
        unix_ms: 3_000,
    });

    run_until_shutdown(
        actor,
        receiver,
        &clock,
        &snapshot_path,
        std::future::pending(),
    )
    .await
    .unwrap();

    let document: serde_json::Value =
        serde_json::from_slice(&fs::read(&snapshot_path).unwrap()).unwrap();
    assert_eq!(document["daemon_generation"], "generation-closed-channel");
    assert_eq!(document["generated_at_unix_ms"], 3_000);
    assert_eq!(document["slots"], serde_json::json!({}));
}

#[tokio::test]
async fn managed_daemon_drops_late_event_from_superseded_binding_before_reduction() {
    let runtime = TempDir::new();
    let config = managed_config(&runtime);
    let socket_path = config.runtime_dir.join("reconciler.sock");
    let snapshot_path = config.snapshot_path.clone();
    let data_path = config.data_path.clone();
    let (shutdown, daemon) = start_managed_daemon(config);
    wait_for_socket(&socket_path).await;

    let source_a = PublisherIdentity {
        id: "550e8400-e29b-41d4-a716-446655440010".into(),
        generation: "550e8400-e29b-41d4-a716-446655440011".into(),
        seq: 1,
    };
    let source_b = PublisherIdentity {
        id: "550e8400-e29b-41d4-a716-446655440012".into(),
        generation: "550e8400-e29b-41d4-a716-446655440013".into(),
        seq: 1,
    };

    transact_publisher(&socket_path, publisher_for(&binding(), &source_a, 1)).await;
    wait_for_fingerprint(&data_path, |state| {
        state.table_counts[2] == 1
            && state.max_sequence == 1
            && state.table_counts[4] == 1
            && state.restore_eligible == 1
    })
    .await;

    transact_publisher(
        &socket_path,
        publisher_for(&alternate_binding(), &source_b, 1),
    )
    .await;
    wait_for_fingerprint(&data_path, |state| {
        state.table_counts[2] == 2
            && state.max_sequence == 1
            && state.table_counts[4] == 2
            && state.restore_eligible == 1
    })
    .await;

    let before_late_a = materialized_counts(&data_path);
    let mut before_snapshot = read_snapshot(&snapshot_path);
    before_snapshot["generated_at_unix_ms"] = serde_json::Value::Null;
    transact_publisher(
        &socket_path,
        publisher_for(
            &binding(),
            &PublisherIdentity {
                seq: 2,
                ..source_a.clone()
            },
            2,
        ),
    )
    .await;
    let status = wait_for_rejected_count(&socket_path, 1).await;
    assert!(status.ok);
    assert_eq!(materialized_counts(&data_path), before_late_a);
    let mut after_snapshot = read_snapshot(&snapshot_path);
    after_snapshot["generated_at_unix_ms"] = serde_json::Value::Null;
    assert_eq!(after_snapshot, before_snapshot);

    let healthy = wait_for_daemon_status(
        &socket_path,
        "{\"v\":1,\"kind\":\"request\",\"request_id\":\"550e8400-e29b-41d4-a716-446655440000\",\"op\":\"status\",\"args\":{}}\n",
    )
    .await;
    assert!(healthy.ok);
    assert_eq!(healthy.data["collector_failures"], 0);
    assert_eq!(healthy.data["snapshot_failures"], 0);

    transact_publisher(
        &socket_path,
        publisher_for(
            &alternate_binding(),
            &PublisherIdentity {
                seq: 2,
                ..source_b.clone()
            },
            2,
        ),
    )
    .await;
    wait_for_fingerprint(&data_path, |state| state.max_sequence == 2).await;
    let final_status = wait_for_daemon_status(
        &socket_path,
        "{\"v\":1,\"kind\":\"request\",\"request_id\":\"550e8400-e29b-41d4-a716-446655440000\",\"op\":\"status\",\"args\":{}}\n",
    )
    .await;
    assert!(final_status.ok);
    let page = wait_for_daemon_status(
        &socket_path,
        "{\"v\":1,\"kind\":\"request\",\"request_id\":\"550e8400-e29b-41d4-a716-446655440000\",\"op\":\"list_page\",\"args\":{\"project\":null,\"cursor\":null}}\n",
    )
    .await;
    assert!(page.ok);
    assert_eq!(read_snapshot(&snapshot_path)["schema_version"], 1);

    let _ = shutdown.send(());
    daemon.await.unwrap().unwrap();
}

#[tokio::test]
async fn managed_daemon_drops_invalid_publishers_and_keeps_valid_events_fatal_separate() {
    let runtime = TempDir::new();
    let config = managed_config(&runtime);
    let socket_path = config.runtime_dir.join("reconciler.sock");
    let snapshot_path = config.snapshot_path.clone();
    let data_path = config.data_path.clone();
    let (shutdown, daemon) = start_managed_daemon(config);

    wait_for_socket(&socket_path).await;
    let initial = wait_for_daemon_status(
        &socket_path,
        "{\"v\":1,\"kind\":\"request\",\"request_id\":\"550e8400-e29b-41d4-a716-446655440000\",\"op\":\"status\",\"args\":{}}\n",
    )
    .await;
    assert!(initial.ok);
    assert_eq!(initial.data["dropped_invalid_publisher"], 0);
    let initial_snapshot = read_snapshot(&snapshot_path);
    let initial_state = materialized_counts(&data_path);

    let event_names = [
        "session.created",
        "session.updated",
        "session.deleted",
        "session.status",
        "session.idle",
        "permission.asked",
        "permission.replied",
        "question.asked",
        "question.replied",
        "question.rejected",
    ];
    for (index, name) in event_names.into_iter().enumerate() {
        let mut invalid = serde_json::to_value(publisher(
            PublisherKind::Event,
            index as u64 + 1,
            self_contained_event(name),
        ))
        .unwrap();
        match index % 5 {
            0 => invalid["kitty"] = serde_json::Value::Null,
            1 => invalid["kitty"]["pid"] = serde_json::json!(0),
            2 => invalid["kitty"]["starttime_ticks"] = serde_json::json!(0),
            3 => invalid["kitty"]["boot_id"] = serde_json::json!(""),
            4 => {
                invalid["kitty"] = serde_json::json!({
                    "boot_id": "550e8400-e29b-41d4-a716-446655440003",
                    "pid": 20
                })
            }
            _ => unreachable!(),
        }
        let mut encoded = serde_json::to_vec(&invalid).unwrap();
        encoded.push(b'\n');
        send_raw_without_reply(&socket_path, &encoded);
    }

    let invalid_status = wait_for_status(&socket_path, |status| {
        status.ok && status.data["dropped_invalid_publisher"] == 10
    })
    .await;
    assert_eq!(invalid_status.data["accepted_messages"], 0);
    assert_eq!(materialized_counts(&data_path), initial_state);
    let invalid_snapshot = read_snapshot(&snapshot_path);
    assert_eq!(
        invalid_snapshot["daemon_generation"],
        initial_snapshot["daemon_generation"]
    );
    assert_eq!(invalid_snapshot["revision"], initial_snapshot["revision"]);
    assert_eq!(invalid_snapshot["slots"], initial_snapshot["slots"]);
    assert!(
        invalid_snapshot["generated_at_unix_ms"].as_i64().unwrap()
            >= initial_snapshot["generated_at_unix_ms"].as_i64().unwrap()
    );

    let mut unknown_goodbye = serde_json::to_value(publisher(
        PublisherKind::Goodbye,
        1,
        serde_json::json!({"disable_restore": true}),
    ))
    .unwrap();
    unknown_goodbye["publisher"]["id"] = serde_json::json!("550e8400-e29b-41d4-a716-446655440010");
    unknown_goodbye["publisher"]["generation"] =
        serde_json::json!("550e8400-e29b-41d4-a716-446655440011");
    send_raw_oneway(
        &socket_path,
        &(serde_json::to_vec(&unknown_goodbye)
            .unwrap()
            .into_iter()
            .chain([b'\n'])
            .collect::<Vec<_>>()),
    );
    let stale_status = wait_for_status(&socket_path, |status| {
        status.ok
            && status.data["rejected_messages"]
                .as_u64()
                .is_some_and(|count| count >= 1)
    })
    .await;
    assert_eq!(stale_status.data["dropped_invalid_publisher"], 10);
    assert_eq!(materialized_counts(&data_path), initial_state);

    let valid = publisher(
        PublisherKind::Event,
        1,
        serde_json::json!({
            "name": "session.status",
            "session_id": "ses-root",
            "payload": {"sessionID": "ses-root", "status": {"type": "busy"}}
        }),
    );
    send_raw_oneway(
        &socket_path,
        &(serde_json::to_vec(&valid)
            .unwrap()
            .into_iter()
            .chain([b'\n'])
            .collect::<Vec<_>>()),
    );

    let live_status = wait_for_status(&socket_path, |status| {
        status.ok && status.data["accepted_messages"] == 1 && status.data["pending_publishers"] == 0
    })
    .await;
    assert_eq!(live_status.data["dropped_invalid_publisher"], 10);
    let snapshot = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let snapshot = read_snapshot(&snapshot_path);
            if !snapshot["slots"].as_object().unwrap().is_empty() {
                break snapshot;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("valid event projection must appear within the bounded poll");
    assert!(!snapshot["slots"].as_object().unwrap().is_empty());
    let counts = materialized_counts(&data_path);
    assert_eq!(counts.table_counts[0], 1);
    assert_eq!(counts.table_counts[1], 1);
    assert_eq!(counts.table_counts[2], 1);
    assert_eq!(counts.table_counts[3], 1);
    assert_eq!(counts.table_counts[4], 1);
    assert_eq!(counts.table_counts[5], 0);
    assert_eq!(counts.max_sequence, 1);
    assert_eq!(counts.restore_eligible, 1);
    assert!(counts.location_fields > 0);

    for (operation, args) in [
        (
            "list_page",
            "{\"project\":null,\"cursor\":null,\"limit\":1}",
        ),
        (
            "match_prefix_page",
            "{\"prefix\":\"ses\",\"cursor\":null,\"limit\":1}",
        ),
        (
            "list_priority_page",
            "{\"project\":null,\"cwd\":null,\"cursor\":null,\"limit\":1}",
        ),
        ("restore_candidates_page", "{\"cursor\":null,\"limit\":1}"),
        ("active_kitty_targets_page", "{\"cursor\":null,\"limit\":1}"),
    ] {
        let request = format!(
            "{{\"v\":1,\"kind\":\"request\",\"request_id\":\"550e8400-e29b-41d4-a716-446655440000\",\"op\":\"{operation}\",\"args\":{args}}}\n"
        );
        assert!(
            transact_request(&socket_path, &request).await.ok,
            "{operation}"
        );
    }

    let goodbye = publisher(
        PublisherKind::Goodbye,
        2,
        serde_json::json!({"disable_restore": true}),
    );
    send_raw_oneway(
        &socket_path,
        &(serde_json::to_vec(&goodbye)
            .unwrap()
            .into_iter()
            .chain([b'\n'])
            .collect::<Vec<_>>()),
    );
    wait_for_status(&socket_path, |status| {
        status.ok && status.data["accepted_messages"] == 2
    })
    .await;
    assert!(read_snapshot(&snapshot_path)["slots"]
        .as_object()
        .unwrap()
        .contains_key("3"));

    shutdown.send(()).unwrap();
    daemon.await.unwrap().unwrap();
}

#[tokio::test]
async fn unix_peer_pid_rejects_forged_publisher_before_state_and_matching_peer_proceeds() {
    let runtime = TempDir::new();
    let config = managed_config(&runtime);
    let socket_path = config.runtime_dir.join("reconciler.sock");
    let data_path = config.data_path.clone();
    let (shutdown, daemon) = start_managed_daemon(config);
    wait_for_socket(&socket_path).await;
    let initial = wait_for_daemon_status(
        &socket_path,
        "{\"v\":1,\"kind\":\"request\",\"request_id\":\"550e8400-e29b-41d4-a716-446655440000\",\"op\":\"status\",\"args\":{}}\n",
    )
    .await;
    let initial_state = materialized_counts(&data_path);

    let mut forged = publisher(
        PublisherKind::Event,
        1,
        self_contained_event("permission.asked"),
    );
    forged.publisher.id = "550e8400-e29b-41d4-a716-446655440020".into();
    forged.publisher.generation = "550e8400-e29b-41d4-a716-446655440021".into();
    forged.opencode.pid = std::process::id() + 1;
    transact_publisher(&socket_path, forged).await;
    let rejected = wait_for_status(&socket_path, |status| {
        status.data["dropped_invalid_publisher"] == 1
    })
    .await;
    assert_eq!(
        rejected.data["accepted_messages"],
        initial.data["accepted_messages"]
    );
    assert_eq!(materialized_counts(&data_path), initial_state);

    transact_publisher(
        &socket_path,
        publisher(
            PublisherKind::Event,
            1,
            self_contained_event("permission.asked"),
        ),
    )
    .await;
    wait_for_fingerprint(&data_path, |state| {
        state.table_counts[2] == 1 && state.table_counts[4] == 1 && state.table_counts[5] == 1
    })
    .await;
    let accepted =
        wait_for_status(&socket_path, |status| status.data["accepted_messages"] == 1).await;
    assert_eq!(accepted.data["dropped_invalid_publisher"], 1);

    let _ = shutdown.send(());
    daemon.await.unwrap().unwrap();
}

#[tokio::test]
async fn service_ignores_a_stale_publisher_observation_without_stopping() {
    let runtime = TempDir::new();
    let snapshot_path = runtime.path().join("polybar-snapshot.json");
    let actor = Actor::new(Store::in_memory(0).unwrap(), "generation-stale-publisher");
    let (sender, receiver) = command_channel();
    assert_eq!(
        sender.submit_publisher(Command::Publisher(publisher(
                PublisherKind::Event,
                1,
                serde_json::json!({"name":"session.status","session_id":"ses-root","payload":{"sessionID":"ses-root","status":{"type":"idle"}}}),
        ))),
        QueueResult::Accepted
    );
    drop(sender);
    let clock = FakeClock(Timestamp {
        monotonic_seconds: 3,
        unix_ms: 3_000,
    });

    run_until_shutdown(
        actor,
        receiver,
        &clock,
        &snapshot_path,
        std::future::pending(),
    )
    .await
    .unwrap();

    assert!(snapshot_path.is_file());
}

#[tokio::test]
async fn service_still_reports_unexpected_publisher_actor_failures() {
    let runtime = TempDir::new();
    let snapshot_path = runtime.path().join("polybar-snapshot.json");
    let mut actor = Actor::new(Store::in_memory(0).unwrap(), "generation-invalid-publisher");
    let (sender, receiver) = command_channel();
    actor
        .handle(
            Command::Publisher(publisher(
                PublisherKind::Event,
                1,
                self_contained_event("session.status"),
            )),
            Timestamp {
                monotonic_seconds: 0,
                unix_ms: 0,
            },
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            Timestamp {
                monotonic_seconds: 1,
                unix_ms: 1_000,
            },
        )
        .unwrap();
    actor.fail_next_event_reduction();
    assert_eq!(
        sender.submit_publisher(Command::Publisher(publisher(
            PublisherKind::Event,
            2,
            serde_json::json!({
                "name": "session.status",
                "session_id": "ses-root",
                "payload": {"sessionID": "ses-root", "status": {"type": "busy"}}
            }),
        ))),
        QueueResult::Accepted
    );
    drop(sender);
    let clock = FakeClock(Timestamp {
        monotonic_seconds: 3,
        unix_ms: 3_000,
    });

    let result = run_until_shutdown(
        actor,
        receiver,
        &clock,
        &snapshot_path,
        std::future::pending(),
    )
    .await;

    assert!(matches!(
        result,
        Err(ServiceError::Actor(ActorError::Store(_)))
    ));
}

#[tokio::test]
async fn daemon_owns_the_runtime_socket_and_removes_it_after_a_graceful_shutdown() {
    let runtime = TempDir::new();
    let config = Config {
        runtime_dir: runtime.path().join("runtime"),
        snapshot_path: runtime.path().join("runtime/polybar-snapshot.json"),
        data_path: runtime.path().join("data/session-reconciler.db"),
        schedule: Schedule {
            liveness_seconds: 1,
            removal_seconds: 30,
        },
    };
    let socket_path = config.runtime_dir.join("reconciler.sock");

    run_daemon_until_shutdown(config, async {}).await.unwrap();

    assert!(runtime
        .path()
        .join("runtime/polybar-snapshot.json")
        .is_file());
    assert!(!socket_path.exists());
}

#[tokio::test]
async fn managed_daemon_ignores_publisher_disconnect_without_reply_noise() {
    let runtime = TempDir::new();
    let config = managed_config(&runtime);
    let socket_path = config.runtime_dir.join("reconciler.sock");
    let (shutdown, daemon) = start_managed_daemon(config);

    wait_for_socket(&socket_path).await;
    let mut disconnected = UnixStream::connect(&socket_path).unwrap();
    let mut abandoned =
        serde_json::to_vec(&publisher(PublisherKind::Hello, 1, serde_json::json!({}))).unwrap();
    abandoned.push(b'\n');
    disconnected.write_all(&abandoned).unwrap();
    disconnected.shutdown(Shutdown::Both).unwrap();
    drop(disconnected);

    let later = transact_publisher(
        &socket_path,
        publisher(PublisherKind::Hello, 2, serde_json::json!({})),
    )
    .await;
    let status = transact_request(
        &socket_path,
        "{\"v\":1,\"kind\":\"request\",\"request_id\":\"550e8400-e29b-41d4-a716-446655440000\",\"op\":\"status\",\"args\":{}}\n",
    )
    .await;

    assert!(later.ok);
    assert!(status.ok);
    assert_eq!(status.data["capabilities"]["source_projection_v1"], true);
    assert_eq!(status.data["ipc_reply_failures"], 0);

    shutdown.send(()).unwrap();
    daemon.await.unwrap().unwrap();
}

#[tokio::test]
async fn scheduled_liveness_reconciliation_removes_a_definitively_missing_binding() {
    let mut actor = Actor::new(Store::in_memory(0).unwrap(), "generation-a");
    let at_zero = Timestamp {
        monotonic_seconds: 0,
        unix_ms: 0,
    };
    actor
        .handle(
            Command::Publisher(publisher(PublisherKind::Event, 1, serde_json::json!({"name":"session.status","session_id":"ses-root","payload":{"sessionID":"ses-root","status":{"type":"busy"}}}))),
            at_zero,
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            Timestamp {
                monotonic_seconds: 1,
                unix_ms: 1_000,
            },
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(publisher(
                PublisherKind::Event,
                2,
                serde_json::json!({"name":"session.status","session_id":"ses-root","payload":{"sessionID":"ses-root","status":{"type":"idle"}}}),
            )),
            Timestamp {
                monotonic_seconds: 1,
                unix_ms: 1_000,
            },
        )
        .unwrap();
    assert_eq!(actor.list_priority(None, None).unwrap().len(), 1);

    reconcile_liveness(
        &mut actor,
        AbsentLiveness,
        Timestamp {
            monotonic_seconds: 2,
            unix_ms: 2_000,
        },
    )
    .await
    .unwrap();

    assert!(actor.list_priority(None, None).unwrap().is_empty());
}

#[tokio::test]
async fn scheduled_liveness_promotes_a_pending_event_only_after_a_live_collector_result() {
    let mut actor = Actor::new(Store::in_memory(0).unwrap(), "generation-a");
    actor
        .handle(
            Command::Publisher(publisher(PublisherKind::Event, 1, serde_json::json!({"name":"session.status","session_id":"ses-root","payload":{"sessionID":"ses-root","status":{"type":"busy"}}}))),
            Timestamp {
                monotonic_seconds: 0,
                unix_ms: 0,
            },
        )
        .unwrap();

    reconcile_liveness(
        &mut actor,
        LiveLiveness,
        Timestamp {
            monotonic_seconds: 1,
            unix_ms: 1_000,
        },
    )
    .await
    .unwrap();

    assert_eq!(actor.physically_active_bindings(), vec![binding()]);
    actor
        .handle(
            Command::Publisher(publisher(
                PublisherKind::Event,
                2,
                serde_json::json!({"name":"session.status","session_id":"ses-root","payload":{"sessionID":"ses-root","status":{"type":"idle"}}}),
            )),
            Timestamp {
                monotonic_seconds: 1,
                unix_ms: 1_000,
            },
        )
        .unwrap();
    assert_eq!(
        actor
            .projection(Timestamp {
                monotonic_seconds: 1,
                unix_ms: 1_000
            })
            .unwrap()
            .slots
            .len(),
        1
    );
}

struct FailThenWrite {
    failures: Vec<bool>,
}

impl SnapshotWriter for FailThenWrite {
    fn write(&mut self, path: &Path, snapshot: &Snapshot) -> std::io::Result<()> {
        if self.failures.remove(0) {
            return Err(std::io::Error::other("simulated snapshot write failure"));
        }
        write_atomic(path, snapshot)
    }
}

fn snapshot(revision: u64, generated_at_unix_ms: i64) -> Snapshot {
    Snapshot {
        daemon_generation: "generation-retry".into(),
        revision,
        generated_at_unix_ms,
        slots: Default::default(),
    }
}

#[test]
fn snapshot_failure_keeps_the_prior_file_and_retries_without_ending_service_work() {
    let runtime = TempDir::new();
    let path = runtime.path().join("polybar-snapshot.json");
    let metrics = RuntimeMetrics::default();
    let mut publisher = SnapshotPublisher::new(
        FailThenWrite {
            failures: vec![false, true, false],
        },
        metrics.clone(),
    );

    assert_eq!(
        publisher.publish(&path, &snapshot(1, 1_000), 0),
        SnapshotPublishOutcome::Published
    );
    let prior = fs::read(&path).unwrap();

    assert_eq!(
        publisher.publish(&path, &snapshot(2, 2_000), 1),
        SnapshotPublishOutcome::Failed
    );

    assert_eq!(fs::read(&path).unwrap(), prior);
    assert_eq!(metrics.snapshot_failures(), 1);
    assert!(metrics.snapshot_retry_pending());
    assert_eq!(publisher.retry_state().next_attempt_at(), Some(2));

    assert_eq!(
        publisher.publish(&path, &snapshot(2, 2_000), 2),
        SnapshotPublishOutcome::Published
    );

    let retried: serde_json::Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
    assert_eq!(retried["revision"], 2);
    assert!(!metrics.snapshot_retry_pending());
}

#[test]
fn snapshot_retry_state_uses_the_required_one_two_five_then_sixty_second_backoff() {
    let mut retry = SnapshotRetryState::default();

    retry.record_failure(0);
    assert_eq!(retry.next_attempt_at(), Some(1));
    retry.record_failure(1);
    assert_eq!(retry.next_attempt_at(), Some(3));
    retry.record_failure(3);
    assert_eq!(retry.next_attempt_at(), Some(8));
    retry.record_failure(8);
    assert_eq!(retry.next_attempt_at(), Some(68));
}

#[test]
fn status_surfaces_measured_snapshot_bridge_drop_and_collector_failure_metrics() {
    let metrics = RuntimeMetrics::default();
    metrics.record_snapshot_failure();
    metrics.record_bridge_drop();
    let mut actor = Actor::new_with_metrics(Store::in_memory(0).unwrap(), "generation", metrics);
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::TransientError,
            },
            Timestamp {
                monotonic_seconds: 0,
                unix_ms: 0,
            },
        )
        .unwrap();
    let (sender, receiver) = std::sync::mpsc::channel();

    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: "request".into(),
                operation: RpcOperation::Status {},
                reply: sender,
            },
            Timestamp {
                monotonic_seconds: 0,
                unix_ms: 0,
            },
        )
        .unwrap();

    let reply = receiver.recv().unwrap();
    assert_eq!(reply.data["snapshot_failures"], 1);
    assert_eq!(reply.data["snapshot_retry_pending"], true);
    assert_eq!(reply.data["dropped_messages"], 1);
    assert_eq!(reply.data["collector_failures"], 1);
}

#[test]
fn fatal_service_errors_keep_listener_and_bridge_failures_distinct() {
    assert!(matches!(
        ServiceError::Listener(std::io::Error::other("listener")),
        ServiceError::Listener(_)
    ));
    assert!(matches!(
        ServiceError::Bridge(std::io::Error::other("bridge")),
        ServiceError::Bridge(_)
    ));
}
