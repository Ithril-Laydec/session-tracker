use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    io::{Read, Write},
    net::Shutdown,
    os::unix::net::UnixStream,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc, Mutex, OnceLock,
    },
    thread,
    time::Duration,
};

use rusqlite::{params, Connection};
use session_reconciler::{
    actor::{Actor, Command, RuntimeMetrics, SessionTitleResolver, Timestamp},
    ipc::{IpcConfig, IpcServer},
    migration::migrate,
    paging::{PageFilters, PageOperation, PageRegistry, PageRows, PagingError, MAX_SNAPSHOT_BYTES},
    rpc::{
        IntentStatus, PriorityExpectation, ReplyEnvelope, RpcOperation, RpcRequest, SessionRow,
        DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT, MAX_REPLY_BYTES,
    },
    store::{DisplayMetadata, Store},
};

static NEXT_TEMP_DIR: AtomicUsize = AtomicUsize::new(0);
static SOCKET_TEST_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

struct MutableTitleResolver {
    titles: Arc<Mutex<BTreeMap<String, String>>>,
    calls: Arc<AtomicUsize>,
    unavailable: Arc<AtomicBool>,
}

impl SessionTitleResolver for MutableTitleResolver {
    fn resolve(
        &self,
        session_ids: &BTreeSet<String>,
    ) -> Result<BTreeMap<String, String>, session_reconciler::actor::TitleResolutionError> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        if self.unavailable.load(Ordering::Relaxed) {
            return Err(session_reconciler::actor::TitleResolutionError::Unavailable);
        }
        let titles = self.titles.lock().unwrap();
        Ok(session_ids
            .iter()
            .filter_map(|session_id| {
                titles
                    .get(session_id)
                    .map(|title| (session_id.clone(), title.clone()))
            })
            .collect())
    }
}

fn assert_title_source_unavailable(reply: ReplyEnvelope) {
    assert!(!reply.ok);
    assert_eq!(reply.data, serde_json::json!({}));
    let error = reply.error.unwrap();
    assert_eq!(error.code, "TITLE_SOURCE_UNAVAILABLE");
    assert_eq!(error.message, "OpenCode title source is unavailable");
}

fn socket_test_lock() -> &'static Mutex<()> {
    SOCKET_TEST_LOCK.get_or_init(|| Mutex::new(()))
}

struct TempDir {
    path: PathBuf,
}

impl TempDir {
    fn new() -> Self {
        let sequence = NEXT_TEMP_DIR.fetch_add(1, Ordering::Relaxed);
        let path = std::env::temp_dir().join(format!(
            "session-reconciler-paging-{}-{sequence}",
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

fn row(id: &str, title: &str) -> SessionRow {
    SessionRow {
        session_id: id.into(),
        project: "/project".into(),
        cwd: "/project".into(),
        title: title.into(),
        branch: None,
        cost: 0.0,
        status: IntentStatus::Open,
        priority: 0,
        profile: "personal".into(),
        created_at_unix_ms: 1,
        updated_at_unix_ms: 1,
        last_activity_at_unix_ms: None,
        effective_state: None,
        workspace: None,
    }
}

#[test]
fn list_page_cursor_stays_frozen_while_a_new_snapshot_observes_a_fresh_source_title() {
    let mut store = Store::in_memory(0).unwrap();
    for (session_id, title) in [
        ("ses-root", "Local root title"),
        ("ses-missing", "Local missing title"),
    ] {
        store.ensure_session(session_id, 0).unwrap();
        store
            .refresh_display_metadata(
                session_id,
                session_reconciler::store::DisplayMetadata {
                    title: Some(title),
                    ..Default::default()
                },
                0,
            )
            .unwrap();
    }
    let titles = Arc::new(Mutex::new(BTreeMap::from([(
        "ses-root".to_owned(),
        "Authoritative source title".to_owned(),
    )])));
    let calls = Arc::new(AtomicUsize::new(0));
    let unavailable = Arc::new(AtomicBool::new(false));
    let mut actor = Actor::new_with_title_resolver(
        store,
        "paging-generation",
        MutableTitleResolver {
            titles: Arc::clone(&titles),
            calls: Arc::clone(&calls),
            unavailable,
        },
    );
    let (first_sender, first_receiver) = std::sync::mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: "first".into(),
                operation: RpcOperation::ListPage {
                    project: None,
                    cursor: None,
                    limit: Some(1),
                },
                reply: first_sender,
            },
            Timestamp {
                monotonic_seconds: 0,
                unix_ms: 0,
            },
        )
        .unwrap();
    let first = first_receiver.recv().unwrap();
    assert_eq!(first.data["items"][0]["session_id"], "ses-missing");
    assert_eq!(first.data["items"][0]["title"], "");
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    let cursor = first.data["next_cursor"].as_str().unwrap().to_owned();

    *titles.lock().unwrap() = BTreeMap::from([
        ("ses-root".to_owned(), "Changed source title".to_owned()),
        ("ses-missing".to_owned(), "Now sourced title".to_owned()),
    ]);
    let (next_sender, next_receiver) = std::sync::mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: "next".into(),
                operation: RpcOperation::ListPage {
                    project: None,
                    cursor: Some(cursor),
                    limit: Some(1),
                },
                reply: next_sender,
            },
            Timestamp {
                monotonic_seconds: 1,
                unix_ms: 1_000,
            },
        )
        .unwrap();
    let next = next_receiver.recv().unwrap();
    assert_eq!(next.data["items"][0]["session_id"], "ses-root");
    assert_eq!(next.data["items"][0]["title"], "Authoritative source title");
    assert_eq!(calls.load(Ordering::Relaxed), 1);

    let (fresh_sender, fresh_receiver) = std::sync::mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: "fresh".into(),
                operation: RpcOperation::ListPage {
                    project: None,
                    cursor: None,
                    limit: Some(1),
                },
                reply: fresh_sender,
            },
            Timestamp {
                monotonic_seconds: 2,
                unix_ms: 2_000,
            },
        )
        .unwrap();
    let fresh = fresh_receiver.recv().unwrap();
    assert_eq!(fresh.data["items"][0]["session_id"], "ses-missing");
    assert_eq!(fresh.data["items"][0]["title"], "Now sourced title");
    assert_eq!(calls.load(Ordering::Relaxed), 2);
}

#[test]
fn match_prefix_page_resolves_before_snapshot_and_cursor_pages_keep_frozen_titles() {
    let mut store = Store::in_memory(0).unwrap();
    for (session_id, title) in [
        ("ses-root", "Local root title"),
        ("ses-missing", "Local missing title"),
    ] {
        store.ensure_session(session_id, 0).unwrap();
        store
            .refresh_display_metadata(
                session_id,
                session_reconciler::store::DisplayMetadata {
                    title: Some(title),
                    ..Default::default()
                },
                0,
            )
            .unwrap();
    }
    let titles = Arc::new(Mutex::new(BTreeMap::from([(
        "ses-root".to_owned(),
        "Authoritative source title".to_owned(),
    )])));
    let calls = Arc::new(AtomicUsize::new(0));
    let unavailable = Arc::new(AtomicBool::new(false));
    let mut actor = Actor::new_with_title_resolver(
        store,
        "paging-generation",
        MutableTitleResolver {
            titles: Arc::clone(&titles),
            calls: Arc::clone(&calls),
            unavailable,
        },
    );
    let (first_sender, first_receiver) = std::sync::mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: "first".into(),
                operation: RpcOperation::MatchPrefixPage {
                    prefix: "ses-".into(),
                    cursor: None,
                    limit: Some(1),
                },
                reply: first_sender,
            },
            Timestamp {
                monotonic_seconds: 0,
                unix_ms: 0,
            },
        )
        .unwrap();
    let first = first_receiver.recv().unwrap();
    assert_eq!(first.data["items"][0]["title"], "");
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    let cursor = first.data["next_cursor"].as_str().unwrap().to_owned();

    *titles.lock().unwrap() =
        BTreeMap::from([("ses-root".to_owned(), "Changed source title".to_owned())]);
    let (next_sender, next_receiver) = std::sync::mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: "next".into(),
                operation: RpcOperation::MatchPrefixPage {
                    prefix: "ses-".into(),
                    cursor: Some(cursor),
                    limit: Some(1),
                },
                reply: next_sender,
            },
            Timestamp {
                monotonic_seconds: 1,
                unix_ms: 1_000,
            },
        )
        .unwrap();
    assert_eq!(
        next_receiver.recv().unwrap().data["items"][0]["title"],
        "Authoritative source title"
    );
    assert_eq!(calls.load(Ordering::Relaxed), 1);
}

#[test]
fn page_continuation_keeps_its_snapshot_when_title_resolution_later_fails() {
    let mut store = Store::in_memory(0).unwrap();
    for session_id in ["ses-first", "ses-second"] {
        store.ensure_session(session_id, 0).unwrap();
    }
    let unavailable = Arc::new(AtomicBool::new(false));
    let calls = Arc::new(AtomicUsize::new(0));
    let mut actor = Actor::new_with_title_resolver(
        store,
        "paging-generation",
        MutableTitleResolver {
            titles: Arc::new(Mutex::new(BTreeMap::from([
                ("ses-first".to_owned(), "First source title".to_owned()),
                ("ses-second".to_owned(), "Second source title".to_owned()),
            ]))),
            calls: Arc::clone(&calls),
            unavailable: Arc::clone(&unavailable),
        },
    );
    let (first_sender, first_receiver) = std::sync::mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: "first".into(),
                operation: RpcOperation::ListPage {
                    project: None,
                    cursor: None,
                    limit: Some(1),
                },
                reply: first_sender,
            },
            Timestamp {
                monotonic_seconds: 0,
                unix_ms: 0,
            },
        )
        .unwrap();
    let first = first_receiver.recv().unwrap();
    let cursor = first.data["next_cursor"].as_str().unwrap().to_owned();
    assert_eq!(calls.load(Ordering::Relaxed), 1);

    unavailable.store(true, Ordering::Relaxed);
    let (next_sender, next_receiver) = std::sync::mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: "next".into(),
                operation: RpcOperation::ListPage {
                    project: None,
                    cursor: Some(cursor),
                    limit: Some(1),
                },
                reply: next_sender,
            },
            Timestamp {
                monotonic_seconds: 1,
                unix_ms: 1_000,
            },
        )
        .unwrap();
    assert!(next_receiver.recv().unwrap().ok);
    assert_eq!(calls.load(Ordering::Relaxed), 1);

    let (fresh_sender, fresh_receiver) = std::sync::mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: "fresh".into(),
                operation: RpcOperation::ListPage {
                    project: None,
                    cursor: None,
                    limit: Some(1),
                },
                reply: fresh_sender,
            },
            Timestamp {
                monotonic_seconds: 2,
                unix_ms: 2_000,
            },
        )
        .unwrap();
    assert_title_source_unavailable(fresh_receiver.recv().unwrap());
    assert_eq!(calls.load(Ordering::Relaxed), 2);
}

#[test]
fn registry_keeps_a_typed_immutable_snapshot_and_rejects_filter_or_operation_mismatches() {
    let mut registry = PageRegistry::default();
    let cursor = registry
        .insert(
            PageOperation::List,
            PageFilters::List {
                project: Some("/project".into()),
            },
            PageRows::SessionRows(vec![row("ses-1", "before"), row("ses-2", "stable")]),
            0,
        )
        .unwrap();

    let snapshot = registry
        .resolve(
            &cursor,
            PageOperation::List,
            &PageFilters::List {
                project: Some("/project".into()),
            },
            1,
        )
        .unwrap();
    assert_eq!(snapshot.total(), 2);
    assert_eq!(snapshot.row_value(0).unwrap()["title"], "before");

    let filter_error = registry
        .resolve(
            &cursor,
            PageOperation::List,
            &PageFilters::List {
                project: Some("/other".into()),
            },
            2,
        )
        .unwrap_err();
    assert_eq!(filter_error, PagingError::InvalidCursor);

    let operation_error = registry
        .resolve(
            &cursor,
            PageOperation::MatchPrefix,
            &PageFilters::MatchPrefix {
                prefix: "ses".into(),
            },
            2,
        )
        .unwrap_err();
    assert_eq!(operation_error, PagingError::InvalidCursor);
}

#[test]
fn registry_expires_idle_snapshots_and_evicts_the_oldest_at_capacity() {
    let mut registry = PageRegistry::default();
    let filters = PageFilters::ActiveKittyTargets;
    let rows = PageRows::ActiveKittyTargets(vec![]);
    let first = registry
        .insert(
            PageOperation::ActiveKittyTargets,
            filters.clone(),
            rows.clone(),
            0,
        )
        .unwrap();
    for second in 1..=3 {
        registry
            .insert(
                PageOperation::ActiveKittyTargets,
                filters.clone(),
                rows.clone(),
                second,
            )
            .unwrap();
    }
    registry
        .insert(
            PageOperation::ActiveKittyTargets,
            filters.clone(),
            rows.clone(),
            4,
        )
        .unwrap();

    assert_eq!(
        registry
            .resolve(&first, PageOperation::ActiveKittyTargets, &filters, 5)
            .unwrap_err(),
        PagingError::SnapshotExpired
    );

    let idle = registry
        .insert(PageOperation::ActiveKittyTargets, filters.clone(), rows, 10)
        .unwrap();
    assert_eq!(
        registry
            .resolve(&idle, PageOperation::ActiveKittyTargets, &filters, 70)
            .unwrap_err(),
        PagingError::SnapshotExpired
    );
}

#[test]
fn page_request_dtos_default_and_bound_limits_for_every_collection_operation() {
    let list: RpcRequest = serde_json::from_value(serde_json::json!({
        "v": 1,
        "kind": "request",
        "request_id": "550e8400-e29b-41d4-a716-446655440000",
        "op": "list_page",
        "args": {"project": null, "cursor": null}
    }))
    .unwrap();
    assert!(list.validate().is_ok());
    assert!(matches!(
        list.operation,
        RpcOperation::ListPage { limit: None, .. }
    ));

    for (operation, args) in [
        (
            "match_prefix_page",
            serde_json::json!({"prefix": "ses", "cursor": null, "limit": MAX_PAGE_LIMIT}),
        ),
        (
            "list_priority_page",
            serde_json::json!({"project": null, "cwd": null, "cursor": null, "limit": MAX_PAGE_LIMIT}),
        ),
        (
            "restore_candidates_page",
            serde_json::json!({"cursor": null, "limit": MAX_PAGE_LIMIT}),
        ),
        (
            "active_kitty_targets_page",
            serde_json::json!({"cursor": null, "limit": MAX_PAGE_LIMIT}),
        ),
    ] {
        let request: RpcRequest = serde_json::from_value(serde_json::json!({
            "v": 1,
            "kind": "request",
            "request_id": "550e8400-e29b-41d4-a716-446655440000",
            "op": operation,
            "args": args,
        }))
        .unwrap();
        assert!(request.validate().is_ok(), "{operation}");
    }

    assert_eq!(DEFAULT_PAGE_LIMIT, 100);
    assert_eq!(MAX_PAGE_LIMIT, 250);
    let oversized: RpcRequest = serde_json::from_value(serde_json::json!({
        "v": 1,
        "kind": "request",
        "request_id": "550e8400-e29b-41d4-a716-446655440000",
        "op": "list_page",
        "args": {"project": null, "cursor": null, "limit": MAX_PAGE_LIMIT + 1}
    }))
    .unwrap();
    assert!(oversized.validate().is_err());
}

#[test]
fn registry_enforces_absolute_lifetime_and_snapshot_memory_budget() {
    let mut registry = PageRegistry::default();
    let filters = PageFilters::List { project: None };
    let cursor = registry
        .insert(
            PageOperation::List,
            filters.clone(),
            PageRows::SessionRows(vec![row("ses-lived", "stable")]),
            0,
        )
        .unwrap();
    registry
        .resolve(&cursor, PageOperation::List, &filters, 59)
        .unwrap();
    assert_eq!(
        registry
            .resolve(&cursor, PageOperation::List, &filters, 300)
            .unwrap_err(),
        PagingError::SnapshotExpired
    );

    let oversized = row("ses-big", &"x".repeat(MAX_SNAPSHOT_BYTES));
    assert_eq!(
        registry
            .insert(
                PageOperation::List,
                filters,
                PageRows::SessionRows(vec![oversized]),
                301,
            )
            .unwrap_err(),
        PagingError::ResourceExhausted
    );
}

fn seed_paging_database(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut database = Connection::open(path).unwrap();
    migrate(&mut database, 0).unwrap();
    let transaction = database.transaction().unwrap();
    for index in 0..SOCKET_ROWS {
        let session_id = format!("ses-{index:04}");
        transaction
            .execute(
                "INSERT INTO intent_session(
                    session_id, status, profile, cwd, title, project, created_unix_ms, updated_unix_ms
                 ) VALUES (?1, 'open', 'personal', '/bulk', ?1, '/bulk', 1, 1)",
                [&session_id],
            )
            .unwrap();
    }
    for index in 0..250 {
        let session_id = format!("wide-{index:04}");
        transaction
            .execute(
                "INSERT INTO intent_session(
                    session_id, status, profile, cwd, title, project, created_unix_ms, updated_unix_ms
                 ) VALUES (?1, 'open', 'personal', '/wide', ?2, '/wide', 2, 2)",
                params![session_id, "w".repeat(400)],
            )
            .unwrap();
    }
    transaction
        .execute(
            "INSERT INTO intent_session(
                session_id, status, profile, cwd, title, project, created_unix_ms, updated_unix_ms
             ) VALUES ('ses-long', 'open', 'personal', '/long', ?1, '/long', 0, 0)",
            [&"x".repeat(MAX_REPLY_BYTES)],
        )
        .unwrap();
    transaction
        .execute_batch(
            "INSERT INTO intent_session(
                session_id, parent_session_id, status, profile, cwd, title, project,
                restore_eligible, created_unix_ms, updated_unix_ms
             ) VALUES ('ses-restore', NULL, 'open', 'personal', '/restore', 'Restore',
                '/restore', 1, 0, 0);
             INSERT INTO publisher_source VALUES ('publisher', 'generation', 1);
             INSERT INTO opencode_incarnation VALUES ('boot', 10, 100, 'opencode');
             INSERT INTO kitty_incarnation VALUES ('boot', 20, 200, 'kitty');
             INSERT INTO binding(
                session_id, op_boot_id, op_pid, op_starttime_ticks,
                kitty_boot_id, kitty_pid, kitty_starttime_ticks,
                publisher_id, publisher_generation, association_generation,
                state, restore_eligible, event_seq, workspace
             ) VALUES (
                'ses-0000', 'boot', 10, 100, 'boot', 20, 200,
                'publisher', 'generation', 1, 'active', 1, 1, 13
             );
             INSERT INTO materialized_session(
                publisher_id, publisher_generation, session_id, parent_session_id, status,
                pending_permission, pending_question, event_seq
             ) VALUES ('publisher', 'generation', 'ses-0000', NULL, 'idle', 0, 0, 1);
             INSERT INTO opencode_incarnation VALUES ('restore-boot', 30, 300, 'opencode');
             INSERT INTO kitty_incarnation VALUES ('restore-boot', 40, 400, 'kitty');
             INSERT INTO publisher_source VALUES ('restore-publisher', 'restore-generation', 1);
             INSERT INTO binding(
                session_id, op_boot_id, op_pid, op_starttime_ticks,
                kitty_boot_id, kitty_pid, kitty_starttime_ticks,
                publisher_id, publisher_generation, association_generation,
                 state, restore_eligible, event_seq, dead_at_unix_ms, dead_reason
             ) VALUES (
                'ses-restore', 'restore-boot', 30, 300, 'restore-boot', 40, 400,
                 'restore-publisher', 'restore-generation', 2, 'dead', 1, 0,
                 1, 'collector_absent'
             );",
        )
        .unwrap();
    transaction.commit().unwrap();
}

fn seed_title_projection_comparison_database(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut database = Connection::open(path).unwrap();
    migrate(&mut database, 0).unwrap();
    let transaction = database.transaction().unwrap();
    for (index, session_id, status, priority, cwd, updated_unix_ms, semantic_status) in [
        (
            1_i64,
            "ses-alpha",
            "open",
            2_i64,
            "/project",
            10_i64,
            "idle",
        ),
        (2, "ses-beta", "reopen", 5, "/project", 20, "busy"),
        (3, "ses-closed", "closed", 99, "/project", 30, "idle"),
        (4, "ses-other-cwd", "open", 100, "/other", 40, "idle"),
    ] {
        let publisher = format!("title-publisher-{index}");
        transaction
            .execute(
                "INSERT INTO intent_session(
                    session_id, status, priority, profile, cwd, title, project,
                    created_unix_ms, updated_unix_ms
                 ) VALUES (?1, ?2, ?3, 'personal', ?4, ?1, '/project', 1, ?5)",
                params![session_id, status, priority, cwd, updated_unix_ms],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO publisher_source VALUES (?1, 'generation', 1)",
                [&publisher],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO opencode_incarnation VALUES ('title-boot', ?1, ?1, 'opencode')",
                [index],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO kitty_incarnation VALUES ('title-boot', ?1, ?2, 'kitty')",
                params![index + 100, index],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO binding(
                    session_id, op_boot_id, op_pid, op_starttime_ticks,
                    kitty_boot_id, kitty_pid, kitty_starttime_ticks,
                    publisher_id, publisher_generation, association_generation,
                    state, restore_eligible, event_seq, workspace
                 ) VALUES (?1, 'title-boot', ?2, ?2, 'title-boot', ?3, ?2,
                    ?4, 'generation', ?2, 'active', 0, 1, ?2)",
                params![session_id, index, index + 100, publisher],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO materialized_session(
                    publisher_id, publisher_generation, session_id, parent_session_id, status,
                    pending_permission, pending_question, event_seq
                 ) VALUES (?1, 'generation', ?2, NULL, ?3, 0, 0, 1)",
                params![publisher, session_id, semantic_status],
            )
            .unwrap();
    }
    transaction.commit().unwrap();
}

fn rpc_reply(actor: &mut Actor, request_id: &str, operation: RpcOperation) -> ReplyEnvelope {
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
            Timestamp {
                monotonic_seconds: 1,
                unix_ms: 1_000,
            },
        )
        .unwrap();
    receiver.recv().unwrap()
}

fn response_rows(data: &serde_json::Value) -> Vec<(String, String)> {
    let rows = data
        .get("items")
        .and_then(serde_json::Value::as_array)
        .or_else(|| data.as_array())
        .unwrap();
    rows.iter()
        .map(|row| {
            (
                row["session_id"].as_str().unwrap().to_owned(),
                row["title"].as_str().unwrap().to_owned(),
            )
        })
        .collect()
}

#[test]
fn list_and_list_page_filter_recursive_project_subtrees() {
    let mut store = Store::in_memory(0).unwrap();
    for (id, project, updated) in [
        ("parent", "/repos", 110),
        ("sibling", "/repos/other", 105),
        ("base", "/repos/app", 100),
        ("prefix-collision", "/repos/application", 95),
        ("worktree", "/repos/app/.worktrees/feature", 90),
        ("subdirectory", "/repos/app/src", 80),
        (
            "worktree-subdirectory",
            "/repos/app/.worktrees/feature/src",
            70,
        ),
    ] {
        store.ensure_session(id, updated).unwrap();
        store
            .refresh_display_metadata(
                id,
                DisplayMetadata {
                    project: Some(project),
                    ..Default::default()
                },
                updated,
            )
            .unwrap();
    }
    let mut actor = Actor::new_with_title_resolver(
        store,
        "project-subtree",
        MutableTitleResolver {
            titles: Arc::new(Mutex::new(BTreeMap::new())),
            calls: Arc::new(AtomicUsize::new(0)),
            unavailable: Arc::new(AtomicBool::new(false)),
        },
    );

    for (project, expected) in [
        (
            Some("/repos/app/"),
            vec!["base", "worktree", "subdirectory", "worktree-subdirectory"],
        ),
        (
            Some("/repos/app/.worktrees/feature/"),
            vec!["worktree", "worktree-subdirectory"],
        ),
        (
            None,
            vec![
                "parent",
                "sibling",
                "base",
                "prefix-collision",
                "worktree",
                "subdirectory",
                "worktree-subdirectory",
            ],
        ),
    ] {
        let list = rpc_reply(
            &mut actor,
            "list",
            RpcOperation::List {
                project: project.map(str::to_owned),
            },
        );
        assert!(list.ok, "{list:?}");
        assert_eq!(
            response_rows(&list.data)
                .into_iter()
                .map(|(id, _)| id)
                .collect::<Vec<_>>(),
            expected
        );

        let mut page = rpc_reply(
            &mut actor,
            "page-first",
            RpcOperation::ListPage {
                project: project.map(str::to_owned),
                cursor: None,
                limit: Some(2),
            },
        );
        let mut paged = Vec::new();
        loop {
            assert!(page.ok, "{page:?}");
            assert_eq!(page.data["total"], expected.len());
            paged.extend(response_rows(&page.data).into_iter().map(|(id, _)| id));
            let Some(cursor) = page.data["next_cursor"].as_str() else {
                break;
            };
            page = rpc_reply(
                &mut actor,
                "page-next",
                RpcOperation::ListPage {
                    project: project.map(str::to_owned),
                    cursor: Some(cursor.to_owned()),
                    limit: Some(2),
                },
            );
        }
        assert_eq!(paged, expected);
    }
}

fn normalize_title_projection(value: &mut serde_json::Value) {
    match value {
        serde_json::Value::Array(values) => {
            for value in values {
                normalize_title_projection(value);
            }
        }
        serde_json::Value::Object(values) => {
            for (key, value) in values {
                if key == "title" {
                    *value = serde_json::Value::String("<title>".into());
                } else if key == "next_cursor" && value.is_string() {
                    *value = serde_json::Value::String("<cursor>".into());
                } else {
                    normalize_title_projection(value);
                }
            }
        }
        _ => {}
    }
}

fn assert_title_only_projection_difference(
    rollback: ReplyEnvelope,
    resolved: ReplyEnvelope,
    source_titles: &BTreeMap<String, String>,
) {
    assert!(rollback.ok, "rollback: {rollback:?}");
    assert!(resolved.ok, "resolved: {resolved:?}");
    let rollback_rows = response_rows(&rollback.data);
    let resolved_rows = response_rows(&resolved.data);
    assert_eq!(
        rollback_rows
            .iter()
            .map(|(session_id, _)| session_id)
            .collect::<Vec<_>>(),
        resolved_rows
            .iter()
            .map(|(session_id, _)| session_id)
            .collect::<Vec<_>>()
    );
    for (session_id, title) in resolved_rows {
        assert_eq!(title, source_titles[&session_id]);
    }
    let mut rollback_data = rollback.data;
    let mut resolved_data = resolved.data;
    normalize_title_projection(&mut rollback_data);
    normalize_title_projection(&mut resolved_data);
    assert_eq!(rollback_data, resolved_data);
}

fn assert_page_title_projection_parity(
    rollback: &mut Actor,
    resolved: &mut Actor,
    source_titles: &BTreeMap<String, String>,
    first: RpcOperation,
    continuation: impl Fn(String) -> RpcOperation,
    expected_ids: &[&str],
) {
    let rollback_first = rpc_reply(rollback, "rollback-first", first.clone());
    let resolved_first = rpc_reply(resolved, "resolved-first", first);
    assert_title_only_projection_difference(
        rollback_first.clone(),
        resolved_first.clone(),
        source_titles,
    );
    let rollback_cursor = rollback_first.data["next_cursor"]
        .as_str()
        .unwrap()
        .to_owned();
    let resolved_cursor = resolved_first.data["next_cursor"]
        .as_str()
        .unwrap()
        .to_owned();
    let rollback_second = rpc_reply(rollback, "rollback-second", continuation(rollback_cursor));
    let resolved_second = rpc_reply(resolved, "resolved-second", continuation(resolved_cursor));
    assert_title_only_projection_difference(
        rollback_second.clone(),
        resolved_second.clone(),
        source_titles,
    );
    assert_eq!(
        response_rows(&rollback_first.data)
            .into_iter()
            .chain(response_rows(&rollback_second.data))
            .map(|(session_id, _)| session_id)
            .collect::<Vec<_>>(),
        expected_ids
    );
}

#[test]
fn source_title_resolution_preserves_selection_order_filters_and_paging_against_rollback_actor() {
    let temporary = TempDir::new();
    let database_path = temporary.path.join("data/reconciler.db");
    seed_title_projection_comparison_database(&database_path);
    let source_titles = BTreeMap::from([
        ("ses-alpha".to_owned(), "Source alpha".to_owned()),
        ("ses-beta".to_owned(), "Source beta".to_owned()),
        ("ses-closed".to_owned(), "Source closed".to_owned()),
        ("ses-other-cwd".to_owned(), "Source other cwd".to_owned()),
    ]);
    let mut rollback = Actor::restore(Store::open(&database_path, 0).unwrap(), "rollback").unwrap();
    let mut resolved = Actor::restore_with_metrics_and_title_resolver(
        Store::open(&database_path, 0).unwrap(),
        "resolved",
        RuntimeMetrics::default(),
        MutableTitleResolver {
            titles: Arc::new(Mutex::new(source_titles.clone())),
            calls: Arc::new(AtomicUsize::new(0)),
            unavailable: Arc::new(AtomicBool::new(false)),
        },
    )
    .unwrap();

    for operation in [
        RpcOperation::List {
            project: Some("/project".into()),
        },
        RpcOperation::MatchPrefix {
            prefix: "ses-".into(),
        },
        RpcOperation::ListPriority {
            project: Some("/project".into()),
            cwd: Some("/project".into()),
        },
    ] {
        let rollback_reply = rpc_reply(&mut rollback, "rollback-rows", operation.clone());
        let resolved_reply = rpc_reply(&mut resolved, "resolved-rows", operation);
        assert_title_only_projection_difference(rollback_reply, resolved_reply, &source_titles);
    }

    assert_page_title_projection_parity(
        &mut rollback,
        &mut resolved,
        &source_titles,
        RpcOperation::ListPage {
            project: Some("/project".into()),
            cursor: None,
            limit: Some(2),
        },
        |cursor| RpcOperation::ListPage {
            project: Some("/project".into()),
            cursor: Some(cursor),
            limit: Some(2),
        },
        &["ses-other-cwd", "ses-closed", "ses-beta", "ses-alpha"],
    );
    assert_page_title_projection_parity(
        &mut rollback,
        &mut resolved,
        &source_titles,
        RpcOperation::MatchPrefixPage {
            prefix: "ses-".into(),
            cursor: None,
            limit: Some(2),
        },
        |cursor| RpcOperation::MatchPrefixPage {
            prefix: "ses-".into(),
            cursor: Some(cursor),
            limit: Some(2),
        },
        &["ses-other-cwd", "ses-closed", "ses-beta", "ses-alpha"],
    );
    assert_page_title_projection_parity(
        &mut rollback,
        &mut resolved,
        &source_titles,
        RpcOperation::ListPriorityPage {
            project: Some("/project".into()),
            cwd: Some("/project".into()),
            cursor: None,
            limit: Some(1),
        },
        |cursor| RpcOperation::ListPriorityPage {
            project: Some("/project".into()),
            cwd: Some("/project".into()),
            cursor: Some(cursor),
            limit: Some(1),
        },
        &["ses-beta", "ses-alpha"],
    );
}

fn seed_title_leak_detection_database(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut database = Connection::open(path).unwrap();
    migrate(&mut database, 0).unwrap();
    let transaction = database.transaction().unwrap();
    for (index, session_id, priority) in [(1_i64, "ses-source", 1_i64), (2, "ses-missing", 2)] {
        let publisher = format!("leak-publisher-{index}");
        transaction
            .execute(
                "INSERT INTO intent_session(
                    session_id, status, priority, profile, cwd, title, project,
                    created_unix_ms, updated_unix_ms
                 ) VALUES (?1, 'open', ?2, 'personal', '/project', ?3, '/project', 1, ?2)",
                params![session_id, priority, format!("LOCAL-{session_id}")],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO publisher_source VALUES (?1, 'generation', 1)",
                [&publisher],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO opencode_incarnation VALUES ('leak-boot', ?1, ?1, 'opencode')",
                [index],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO kitty_incarnation VALUES ('leak-boot', ?1, ?2, 'kitty')",
                params![index + 100, index],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO binding(
                    session_id, op_boot_id, op_pid, op_starttime_ticks,
                    kitty_boot_id, kitty_pid, kitty_starttime_ticks,
                    publisher_id, publisher_generation, association_generation,
                    state, restore_eligible, event_seq, workspace
                 ) VALUES (?1, 'leak-boot', ?2, ?2, 'leak-boot', ?3, ?2,
                    ?4, 'generation', ?2, 'active', 0, 1, ?2)",
                params![session_id, index, index + 100, publisher],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO materialized_session(
                    publisher_id, publisher_generation, session_id, parent_session_id, status,
                    pending_permission, pending_question, event_seq
                 ) VALUES (?1, 'generation', ?2, NULL, 'idle', 0, 0, 1)",
                params![publisher, session_id],
            )
            .unwrap();
    }
    transaction
        .execute_batch(
            "INSERT INTO intent_session(
                session_id, status, priority, profile, cwd, title, project, restore_eligible,
                created_unix_ms, updated_unix_ms
             ) VALUES (
                'ses-restore', 'open', 0, 'personal', '/restore', 'LOCAL-ses-restore',
                '/restore', 1, 1, 1
             );
             INSERT INTO publisher_source VALUES ('leak-restore', 'generation', 1);
             INSERT INTO opencode_incarnation VALUES ('leak-boot', 3, 3, 'opencode');
             INSERT INTO kitty_incarnation VALUES ('leak-boot', 103, 3, 'kitty');
             INSERT INTO binding(
                session_id, op_boot_id, op_pid, op_starttime_ticks,
                kitty_boot_id, kitty_pid, kitty_starttime_ticks,
                publisher_id, publisher_generation, association_generation,
                state, restore_eligible, event_seq, dead_at_unix_ms, dead_reason
             ) VALUES (
                'ses-restore', 'leak-boot', 3, 3, 'leak-boot', 103, 3,
                'leak-restore', 'generation', 3, 'dead', 1, 1, 1, 'collector_absent'
             );",
        )
        .unwrap();
    transaction.commit().unwrap();
}

fn assert_no_local_title(value: &serde_json::Value, seen_titles: &mut Vec<String>) {
    match value {
        serde_json::Value::Array(values) => {
            for value in values {
                assert_no_local_title(value, seen_titles);
            }
        }
        serde_json::Value::Object(values) => {
            for (key, value) in values {
                if key == "title" {
                    let title = value.as_str().unwrap().to_owned();
                    assert!(
                        !title.starts_with("LOCAL-"),
                        "response leaked local title {title:?}"
                    );
                    seen_titles.push(title);
                } else {
                    assert_no_local_title(value, seen_titles);
                }
            }
        }
        _ => {}
    }
}

#[test]
fn every_title_bearing_rpc_operation_uses_source_titles_without_local_leaks() {
    let temporary = TempDir::new();
    let database_path = temporary.path.join("data/reconciler.db");
    seed_title_leak_detection_database(&database_path);
    let titles = Arc::new(Mutex::new(BTreeMap::from([
        ("ses-source".to_owned(), "SOURCE-ses-source".to_owned()),
        ("ses-restore".to_owned(), "SOURCE-ses-restore".to_owned()),
    ])));
    let mut actor = Actor::new_with_title_resolver(
        Store::open(&database_path, 0).unwrap(),
        "title-leak-detection",
        MutableTitleResolver {
            titles: Arc::clone(&titles),
            calls: Arc::new(AtomicUsize::new(0)),
            unavailable: Arc::new(AtomicBool::new(false)),
        },
    );
    // Normative title-bearing inventory; keep this aligned with the `RpcOperation`
    // inventory in `src/rpc.rs` and `openspec/.../specs/session-reconciler/spec.md`.
    let operations = [
        (
            "list",
            RpcOperation::List {
                project: Some("/project".into()),
            },
        ),
        (
            "list_page",
            RpcOperation::ListPage {
                project: Some("/project".into()),
                cursor: None,
                limit: Some(1),
            },
        ),
        (
            "match_prefix",
            RpcOperation::MatchPrefix {
                prefix: "ses-".into(),
            },
        ),
        (
            "match_prefix_page",
            RpcOperation::MatchPrefixPage {
                prefix: "ses-".into(),
                cursor: None,
                limit: Some(1),
            },
        ),
        (
            "session_detail",
            RpcOperation::SessionDetail {
                session_id: "ses-source".into(),
            },
        ),
        (
            "list_priority",
            RpcOperation::ListPriority {
                project: Some("/project".into()),
                cwd: Some("/project".into()),
            },
        ),
        (
            "list_priority_page",
            RpcOperation::ListPriorityPage {
                project: Some("/project".into()),
                cwd: Some("/project".into()),
                cursor: None,
                limit: Some(1),
            },
        ),
        (
            "set_status",
            RpcOperation::SetStatus {
                session_id: "ses-source".into(),
                status: IntentStatus::Reopen,
            },
        ),
        (
            "set_priority",
            RpcOperation::SetPriority {
                session_id: "ses-source".into(),
                priority: 3,
            },
        ),
        (
            "swap_priority",
            RpcOperation::SwapPriority {
                first: PriorityExpectation {
                    session_id: "ses-source".into(),
                    expected_priority: 3,
                },
                second: PriorityExpectation {
                    session_id: "ses-missing".into(),
                    expected_priority: 2,
                },
            },
        ),
        ("restore_candidates", RpcOperation::RestoreCandidates {}),
        (
            "restore_candidates_page",
            RpcOperation::RestoreCandidatesPage {
                cursor: None,
                limit: Some(10),
            },
        ),
    ];

    let mut seen_titles = Vec::new();
    for (operation_name, operation) in operations {
        let reply = rpc_reply(&mut actor, operation_name, operation);
        assert!(reply.ok, "{operation_name}: {reply:?}");
        assert_no_local_title(&reply.data, &mut seen_titles);
    }
    assert!(seen_titles.iter().any(|title| title == "SOURCE-ses-source"));
    assert!(seen_titles
        .iter()
        .any(|title| title == "SOURCE-ses-restore"));
    assert!(seen_titles.iter().any(String::is_empty));
}

fn seed_migrated_root_page_database(path: &Path) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut database = Connection::open(path).unwrap();
    migrate(&mut database, 0).unwrap();
    let transaction = database.transaction().unwrap();
    for index in 0..251 {
        let root = format!("root-{index:04}");
        // Keep this legacy/paged parity fixture below the reply byte limit.
        transaction
            .execute(
                "INSERT INTO intent_session(session_id,title,project,cwd,profile,priority,created_unix_ms,updated_unix_ms)
                 VALUES (?1,?2,'/r','/roots','p',?3,1,?4)",
                params![root, if index == 0 { "" } else { "R" }, 301 - index, index],
            )
            .unwrap();
        let publisher = format!("publisher-{index}");
        transaction
            .execute(
                "INSERT INTO opencode_incarnation VALUES ('boot',?1,?1,'opencode')",
                [index + 1],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO kitty_incarnation VALUES ('boot',?1,?2,'kitty')",
                params![index + 1000, index + 1],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO publisher_source VALUES (?1,'generation',1)",
                [&publisher],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO binding(session_id,op_boot_id,op_pid,op_starttime_ticks,kitty_boot_id,kitty_pid,kitty_starttime_ticks,publisher_id,publisher_generation,association_generation,state,restore_eligible,event_seq,workspace)
                 VALUES (?1,'boot',?2,?2,'boot',?3,?2,?4,'generation',?2,'active',1,1,3)",
                params![root, index + 1, index + 1000, publisher],
            )
            .unwrap();
        transaction
            .execute(
                "INSERT INTO materialized_session(publisher_id,publisher_generation,session_id,parent_session_id,status,pending_permission,pending_question,event_seq)
                 VALUES (?1,'generation',?2,NULL,'idle',0,0,1)",
                params![publisher, root],
            )
            .unwrap();
    }
    for index in 0..400 {
        let child = format!("child-{index:04}");
        let parent = if index == 2 {
            "missing-parent".to_owned()
        } else {
            format!("root-{:04}", index % 251)
        };
        transaction
            .execute(
                "INSERT INTO intent_session(session_id,title,project,cwd,parent_session_id,created_unix_ms,updated_unix_ms)
                 VALUES (?1,?2,'/roots','/roots',?3,1,1)",
                params![child, if index % 2 == 0 { "" } else { "Titled child" }, parent],
            )
            .unwrap();
    }
    transaction
        .execute(
            "INSERT INTO intent_session(session_id,title,project,cwd,restore_eligible,preferred_restore_workspace,preferred_restore_monitor,created_unix_ms,updated_unix_ms)
             VALUES ('restore-root','Restore','/restore','/restore',1,7,'HDMI-1',1,0)",
            [],
        )
        .unwrap();
    transaction
        .execute(
            "INSERT INTO opencode_incarnation VALUES ('boot',900,900,'opencode')",
            [],
        )
        .unwrap();
    transaction
        .execute(
            "INSERT INTO kitty_incarnation VALUES ('boot',1900,900,'kitty')",
            [],
        )
        .unwrap();
    transaction
        .execute(
            "INSERT INTO publisher_source VALUES ('restore-publisher','generation',1)",
            [],
        )
        .unwrap();
    transaction
        .execute(
            "INSERT INTO binding(session_id,op_boot_id,op_pid,op_starttime_ticks,kitty_boot_id,kitty_pid,kitty_starttime_ticks,publisher_id,publisher_generation,association_generation,state,restore_eligible,event_seq,dead_at_unix_ms,dead_reason)
             VALUES ('restore-root','boot',900,900,'boot',1900,900,'restore-publisher','generation',900,'dead',1,1,1,'collector_absent')",
            [],
        )
        .unwrap();
    transaction
        .execute(
            "UPDATE materialized_session SET parent_session_id='materialized-only-parent' WHERE session_id='root-0000'",
            [],
        )
        .unwrap();
    transaction
        .execute(
            "UPDATE binding SET workspace=11,monitor='HDMI-1',x11_window=1100,i3_mark='root-0000' WHERE session_id='root-0000'",
            [],
        )
        .unwrap();
    transaction
        .execute(
            "INSERT INTO materialized_session(publisher_id,publisher_generation,session_id,parent_session_id,status,pending_permission,pending_question,event_seq)
             VALUES ('publisher-0','generation','child-0003',NULL,'idle',0,0,1)",
            [],
        )
        .unwrap();
    transaction.commit().unwrap();
}

fn request(socket: &Path, operation: &str, args: serde_json::Value) -> (ReplyEnvelope, Vec<u8>) {
    let mut stream = UnixStream::connect(socket).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(60)))
        .unwrap();
    let mut encoded = serde_json::to_vec(&serde_json::json!({
        "v": 1,
        "kind": "request",
        "request_id": "550e8400-e29b-41d4-a716-446655440000",
        "op": operation,
        "args": args,
    }))
    .unwrap();
    encoded.push(b'\n');
    stream.write_all(&encoded).unwrap();
    stream.shutdown(Shutdown::Write).unwrap();
    let mut reply = Vec::new();
    stream.read_to_end(&mut reply).unwrap();
    let decoded = serde_json::from_slice(&reply).unwrap();
    (decoded, reply)
}

#[test]
fn unix_socket_pages_all_collections_with_stable_rows_and_bounded_replies() {
    let started = std::time::Instant::now();
    let _serial = socket_test_lock()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let temporary = TempDir::new();
    let database_path = temporary.path.join("data/reconciler.db");
    seed_paging_database(&database_path);
    let runtime_dir = temporary.path.join("runtime");
    let socket = runtime_dir.join("reconciler.sock");
    let server = IpcServer::bind(IpcConfig::for_runtime(&runtime_dir)).unwrap();
    let now = Arc::new(AtomicU64::new(0));
    let server_now = Arc::clone(&now);
    let server = thread::spawn(move || {
        let mut actor = Actor::new(Store::open(database_path, 0).unwrap(), "paging-generation");
        for _ in 0..32 {
            server
                .serve_message_with_requests(
                    &mut (),
                    |message| ReplyEnvelope::accepted(message.request_id, serde_json::json!({})),
                    |request| {
                        let (sender, receiver) = std::sync::mpsc::channel();
                        let value = server_now.load(Ordering::Relaxed);
                        actor
                            .handle(
                                Command::Rpc {
                                    allow_source_pending: None,
                                    allow_stale_activity: None,
                                    request_id: request.request_id,
                                    operation: request.operation,
                                    reply: sender,
                                },
                                Timestamp {
                                    monotonic_seconds: value,
                                    unix_ms: value as i64 * 1_000,
                                },
                            )
                            .unwrap();
                        receiver.recv().unwrap()
                    },
                )
                .unwrap();
        }
    });

    let (status, _) = request(&socket, "status", serde_json::json!({}));
    assert_eq!(
        status.data["capabilities"]["paging_v1"],
        serde_json::json!({
            "operations": [
                "list_page",
                "match_prefix_page",
                "list_priority_page",
                "restore_candidates_page",
                "active_kitty_targets_page"
            ],
            "default_limit": 100,
            "max_limit": 250,
            "max_reply_bytes": 65_536
        })
    );

    let (first, first_bytes) = request(
        &socket,
        "list_page",
        serde_json::json!({"project": "/bulk", "cursor": null}),
    );
    assert!(first.ok, "{first:?}");
    assert!(first_bytes.len() <= MAX_REPLY_BYTES);
    assert_eq!(first.data["total"], SOCKET_ROWS as u64);
    assert_eq!(
        first.data["items"].as_array().unwrap().len(),
        DEFAULT_PAGE_LIMIT as usize
    );
    let first_cursor = first.data["next_cursor"].as_str().unwrap().to_string();
    let (mutated, _) = request(
        &socket,
        "set_status",
        serde_json::json!({"session_id": "ses-0400", "status": "stash"}),
    );
    assert!(mutated.ok);

    let mut mutated_status = first.data["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["session_id"] == "ses-0400")
        .and_then(|row| row["status"].as_str().map(str::to_string));
    let mut ids = first.data["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["session_id"].as_str().unwrap().to_string())
        .collect::<Vec<_>>();
    let mut next = Some(first_cursor.clone());
    while let Some(cursor) = next {
        let (page, bytes) = request(
            &socket,
            "list_page",
            serde_json::json!({"project": "/bulk", "cursor": cursor, "limit": 100}),
        );
        assert!(page.ok, "{page:?}");
        assert!(bytes.len() <= MAX_REPLY_BYTES);
        if mutated_status.is_none() {
            mutated_status = page.data["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["session_id"] == "ses-0400")
                .and_then(|row| row["status"].as_str().map(str::to_string));
        }
        ids.extend(
            page.data["items"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["session_id"].as_str().unwrap().to_string()),
        );
        next = page.data["next_cursor"].as_str().map(str::to_string);
    }
    assert_eq!(ids.len(), SOCKET_ROWS);
    assert_eq!(ids.iter().collect::<BTreeSet<_>>().len(), SOCKET_ROWS);
    assert!(ids.iter().any(|id| id == "ses-0400"));
    assert_eq!(mutated_status.as_deref(), Some("open"));

    let (malformed, _) = request(
        &socket,
        "list_page",
        serde_json::json!({"project": "/bulk", "cursor": "not-a-cursor", "limit": 100}),
    );
    assert_eq!(malformed.error.unwrap().code, "invalid-cursor");
    let (empty_cursor, _) = request(
        &socket,
        "list_page",
        serde_json::json!({"project": "/bulk", "cursor": "", "limit": 100}),
    );
    assert_eq!(empty_cursor.error.unwrap().code, "invalid-cursor");
    let (wrong_operation, _) = request(
        &socket,
        "match_prefix_page",
        serde_json::json!({"prefix": "ses", "cursor": first_cursor, "limit": 100}),
    );
    assert_eq!(wrong_operation.error.unwrap().code, "invalid-cursor");
    let (wrong_filter, _) = request(
        &socket,
        "list_page",
        serde_json::json!({"project": "/other", "cursor": first_cursor, "limit": 100}),
    );
    assert_eq!(wrong_filter.error.unwrap().code, "invalid-cursor");

    let (legacy_fit, _) = request(
        &socket,
        "match_prefix",
        serde_json::json!({"prefix": "ses-0000"}),
    );
    assert!(legacy_fit.ok);
    let (legacy_large, legacy_bytes) =
        request(&socket, "list", serde_json::json!({"project": "/bulk"}));
    assert_eq!(legacy_large.error.unwrap().code, "response-too-large");
    assert!(legacy_bytes.len() <= MAX_REPLY_BYTES);

    let (shrunk, shrunk_bytes) = request(
        &socket,
        "match_prefix_page",
        serde_json::json!({"prefix": "wide-", "cursor": null, "limit": 250}),
    );
    assert!(shrunk.ok, "{shrunk:?}");
    assert!(shrunk_bytes.len() <= MAX_REPLY_BYTES);
    assert!(shrunk.data["items"].as_array().unwrap().len() < 250);
    assert!(shrunk.data["next_cursor"].is_string());

    now.store(1, Ordering::Relaxed);
    let (matching, _) = request(
        &socket,
        "match_prefix_page",
        serde_json::json!({"prefix": "ses-0000", "cursor": null, "limit": 250}),
    );
    assert_eq!(matching.data["items"][0]["session_id"], "ses-0000");
    now.store(2, Ordering::Relaxed);
    let (priority, _) = request(
        &socket,
        "list_priority_page",
        serde_json::json!({"project": null, "cwd": null, "cursor": null, "limit": 250}),
    );
    assert_eq!(priority.data["items"][0]["session_id"], "ses-0000");
    now.store(3, Ordering::Relaxed);
    let (restore, _) = request(
        &socket,
        "restore_candidates_page",
        serde_json::json!({"cursor": null, "limit": 250}),
    );
    assert_eq!(restore.data["items"][0]["session_id"], "ses-restore");
    now.store(4, Ordering::Relaxed);
    let (targets, _) = request(
        &socket,
        "active_kitty_targets_page",
        serde_json::json!({"cursor": null, "limit": 250}),
    );
    assert_eq!(targets.data["items"][0]["pid"], 20);

    let (long_row, _) = request(
        &socket,
        "match_prefix_page",
        serde_json::json!({"prefix": "ses-long", "cursor": null, "limit": 1}),
    );
    assert_eq!(long_row.error.unwrap().code, "row-too-large");

    now.store(20, Ordering::Relaxed);
    let (expiring, _) = request(
        &socket,
        "list_page",
        serde_json::json!({"project": "/bulk", "cursor": null, "limit": 1}),
    );
    let expiring_cursor = expiring.data["next_cursor"].as_str().unwrap().to_string();
    now.store(80, Ordering::Relaxed);
    let (expired, _) = request(
        &socket,
        "list_page",
        serde_json::json!({"project": "/bulk", "cursor": expiring_cursor, "limit": 1}),
    );
    assert_eq!(expired.error.unwrap().code, "snapshot-expired");

    now.store(100, Ordering::Relaxed);
    let (evicted, _) = request(
        &socket,
        "match_prefix_page",
        serde_json::json!({"prefix": "ses", "cursor": null, "limit": 1}),
    );
    let evicted_cursor = evicted.data["next_cursor"].as_str().unwrap().to_string();
    for value in 101..=104 {
        now.store(value, Ordering::Relaxed);
        let (page, _) = request(
            &socket,
            "match_prefix_page",
            serde_json::json!({"prefix": "ses", "cursor": null, "limit": 1}),
        );
        assert!(page.ok);
    }
    now.store(105, Ordering::Relaxed);
    let (eviction, _) = request(
        &socket,
        "match_prefix_page",
        serde_json::json!({"prefix": "ses", "cursor": evicted_cursor, "limit": 1}),
    );
    assert_eq!(eviction.error.unwrap().code, "snapshot-expired");

    server.join().unwrap();
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(30),
        "all-collection paging must complete within the bounded test budget: {elapsed:?}"
    );
}

#[derive(Clone, Copy)]
enum LargeCollection {
    List,
    MatchPrefix,
    ListPriority,
    RestoreCandidates,
    ActiveKittyTargets,
}

const SNAPSHOT_ROWS: usize = 1_000;
const SOCKET_ROWS: usize = 1_000;

impl LargeCollection {
    fn operation(self) -> &'static str {
        match self {
            Self::List => "list_page",
            Self::MatchPrefix => "match_prefix_page",
            Self::ListPriority => "list_priority_page",
            Self::RestoreCandidates => "restore_candidates_page",
            Self::ActiveKittyTargets => "active_kitty_targets_page",
        }
    }

    fn session_id(self, index: usize) -> String {
        let prefix = match self {
            Self::List => "list",
            Self::MatchPrefix => "match",
            Self::ListPriority => "priority",
            Self::RestoreCandidates => "restore",
            Self::ActiveKittyTargets => "target",
        };
        format!("{prefix}-{index:05}")
    }

    fn args(self, cursor: Option<String>) -> serde_json::Value {
        match self {
            Self::List => serde_json::json!({"project": "/list", "cursor": cursor, "limit": 250}),
            Self::MatchPrefix => {
                serde_json::json!({"prefix": "match-", "cursor": cursor, "limit": 250})
            }
            Self::ListPriority => {
                serde_json::json!({"project": "/priority", "cwd": "/priority", "cursor": cursor, "limit": 250})
            }
            Self::RestoreCandidates => serde_json::json!({"cursor": cursor, "limit": 250}),
            Self::ActiveKittyTargets => serde_json::json!({"cursor": cursor, "limit": 250}),
        }
    }
}

fn seed_large_collection(path: &Path, collection: LargeCollection) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    let mut database = Connection::open(path).unwrap();
    migrate(&mut database, 0).unwrap();
    let transaction = database.transaction().unwrap();
    if matches!(
        collection,
        LargeCollection::ListPriority
            | LargeCollection::RestoreCandidates
            | LargeCollection::ActiveKittyTargets
    ) {
        transaction
            .execute(
                "INSERT INTO publisher_source VALUES ('large-publisher', 'large-generation', 1)",
                [],
            )
            .unwrap();
    }

    for index in 0..SNAPSHOT_ROWS {
        let session_id = collection.session_id(index);
        let (project, cwd, restore_eligible) = match collection {
            LargeCollection::List => ("/list", "/list", false),
            LargeCollection::MatchPrefix => ("/match", "/match", false),
            LargeCollection::ListPriority => ("/priority", "/priority", false),
            LargeCollection::RestoreCandidates => ("/restore", "/restore", true),
            LargeCollection::ActiveKittyTargets => ("/target", "/target", false),
        };
        transaction
            .execute(
                "INSERT INTO intent_session(
                    session_id, status, priority, profile, cwd, title, project, restore_eligible,
                    created_unix_ms, updated_unix_ms
                 ) VALUES (?1, 'open', ?2, 'personal', ?3, ?1, ?4, ?5, ?2, ?2)",
                params![session_id, index as i64, cwd, project, restore_eligible],
            )
            .unwrap();

        if !matches!(
            collection,
            LargeCollection::List | LargeCollection::MatchPrefix
        ) {
            let process = index as i64 + 1;
            let kitty = process + 100_000;
            transaction
                .execute(
                    "INSERT INTO opencode_incarnation VALUES ('large-boot', ?1, ?1, 'opencode')",
                    [process],
                )
                .unwrap();
            transaction
                .execute(
                    "INSERT INTO kitty_incarnation VALUES ('large-boot', ?1, ?2, 'kitty')",
                    params![kitty, process],
                )
                .unwrap();
            let (state, binding_restore) =
                if matches!(collection, LargeCollection::RestoreCandidates) {
                    ("dead", true)
                } else {
                    ("active", false)
                };
            transaction
                .execute(
                    "INSERT INTO binding(
                        session_id, op_boot_id, op_pid, op_starttime_ticks,
                        kitty_boot_id, kitty_pid, kitty_starttime_ticks,
                        publisher_id, publisher_generation, association_generation,
                        state, restore_eligible, event_seq, dead_at_unix_ms, dead_reason
                     ) VALUES (
                        ?1, 'large-boot', ?2, ?2, 'large-boot', ?3, ?2,
                        'large-publisher', 'large-generation', ?2, ?4, ?5, 1,
                        CASE WHEN ?4='dead' THEN 1 END,
                        CASE WHEN ?4='dead' THEN 'collector_absent' END
                     )",
                    params![session_id, process, kitty, state, binding_restore],
                )
                .unwrap();
            if matches!(collection, LargeCollection::ListPriority) {
                transaction
                    .execute(
                        "INSERT INTO materialized_session(
                            publisher_id, publisher_generation, session_id, parent_session_id, status,
                            pending_permission, pending_question, event_seq
                         ) VALUES ('large-publisher', 'large-generation', ?1, NULL, 'idle', 0, 0, 1)",
                        [&session_id],
                    )
                    .unwrap();
            }
        }
    }
    transaction.commit().unwrap();
}

fn mutate_large_collection(path: &Path, collection: LargeCollection) {
    let database = Connection::open(path).unwrap();
    let session_id = collection.session_id(SNAPSHOT_ROWS / 2);
    let changed = match collection {
        LargeCollection::List => database.execute(
            "UPDATE intent_session SET project = '/changed' WHERE session_id = ?1",
            [&session_id],
        ),
        LargeCollection::MatchPrefix => database.execute(
            "UPDATE intent_session SET parent_session_id = 'hidden-parent' WHERE session_id = ?1",
            [&session_id],
        ),
        LargeCollection::ListPriority => database.execute(
            "UPDATE intent_session SET status = 'stash' WHERE session_id = ?1",
            [&session_id],
        ),
        LargeCollection::RestoreCandidates => database.execute(
            "UPDATE intent_session SET restore_eligible = 0 WHERE session_id = ?1",
            [&session_id],
        ),
        LargeCollection::ActiveKittyTargets => database.execute(
            "UPDATE binding SET state = 'dead',dead_at_unix_ms=1,
                    dead_reason='collector_absent' WHERE session_id = ?1",
            [&session_id],
        ),
    }
    .unwrap();
    assert_eq!(changed, 1);
}

fn start_page_server(
    database_path: PathBuf,
    runtime_dir: &Path,
    request_count: usize,
) -> (PathBuf, thread::JoinHandle<()>) {
    let socket = runtime_dir.join("reconciler.sock");
    let server = IpcServer::bind(IpcConfig::for_runtime(runtime_dir)).unwrap();
    let handle = thread::spawn(move || {
        let mut actor = Actor::new(
            Store::open(database_path, 0).unwrap(),
            "large-page-generation",
        );
        for _ in 0..request_count {
            server
                .serve_message_with_requests(
                    &mut (),
                    |message| ReplyEnvelope::accepted(message.request_id, serde_json::json!({})),
                    |request| {
                        let (sender, receiver) = std::sync::mpsc::channel();
                        actor
                            .handle(
                                Command::Rpc {
                                    allow_source_pending: None,
                                    allow_stale_activity: None,
                                    request_id: request.request_id,
                                    operation: request.operation,
                                    reply: sender,
                                },
                                Timestamp {
                                    monotonic_seconds: 0,
                                    unix_ms: 0,
                                },
                            )
                            .unwrap();
                        receiver.recv().unwrap()
                    },
                )
                .unwrap();
        }
    });
    (socket, handle)
}

#[test]
fn paged_root_surfaces_hide_migrated_children_with_durable_counts_and_cursors() {
    let _serial = socket_test_lock()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let temporary = TempDir::new();
    let database_path = temporary.path.join("data/reconciler.db");
    seed_migrated_root_page_database(&database_path);
    let fixture_check =
        Connection::open_with_flags(&database_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap();
    assert_eq!(
        fixture_check
            .query_row(
                "SELECT parent_session_id FROM intent_session WHERE session_id='child-0002'",
                [],
                |row| row.get::<_, String>(0),
            )
            .unwrap(),
        "missing-parent"
    );
    assert_eq!(
        fixture_check
            .query_row(
                "SELECT COUNT(*) FROM intent_session WHERE session_id='missing-parent'",
                [],
                |row| row.get::<_, i64>(0),
            )
            .unwrap(),
        0
    );
    drop(fixture_check);
    let direct = Store::open(database_path.clone(), 0).unwrap();
    assert_eq!(direct.continue_for_cwd("/roots").unwrap(), "root-0250");
    assert_eq!(
        direct.restore_candidates().unwrap()[0].session_id,
        "restore-root"
    );
    let jump = direct.jump_candidate(None).unwrap();
    assert_eq!(jump.workspace, 11);
    assert_eq!(jump.monitor, "HDMI-1");
    assert_eq!(jump.x11_window, 1100);
    assert_eq!(jump.i3_mark, "root-0000");
    drop(direct);

    let (socket, server) =
        start_page_server(database_path.clone(), &temporary.path.join("runtime"), 9);

    let expected_list_ids = (1..251)
        .rev()
        .map(|index| format!("root-{index:04}"))
        .chain(std::iter::once("restore-root".to_owned()))
        .chain(std::iter::once("root-0000".to_owned()))
        .collect::<Vec<_>>();
    let expected_priority_ids = (0..251)
        .map(|index| format!("root-{index:04}"))
        .collect::<Vec<_>>();
    let expected_match_ids = (0..251)
        .rev()
        .map(|index| format!("root-{index:04}"))
        .collect::<Vec<_>>();

    let (list_first, _) = request(
        &socket,
        "list_page",
        serde_json::json!({"project": null, "cursor": null, "limit": 250}),
    );
    assert!(list_first.ok);
    assert_eq!(list_first.data["total"], 252);
    assert_eq!(list_first.data["items"].as_array().unwrap().len(), 250);
    assert_eq!(
        list_first.data["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["session_id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>(),
        expected_list_ids[..250].to_vec()
    );
    let list_cursor = list_first.data["next_cursor"].as_str().unwrap().to_owned();
    let database = Connection::open(&database_path).unwrap();
    database
        .execute(
            "UPDATE intent_session SET title='MUTATED' WHERE session_id='root-0000'",
            [],
        )
        .unwrap();
    drop(database);
    let (list_second, _) = request(
        &socket,
        "list_page",
        serde_json::json!({"project": null, "cursor": list_cursor, "limit": 250}),
    );
    assert!(list_second.ok);
    assert_eq!(list_second.data["total"], 252);
    assert_eq!(list_second.data["items"].as_array().unwrap().len(), 2);
    assert_eq!(
        list_second.data["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["session_id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>(),
        expected_list_ids[250..].to_vec()
    );
    assert_eq!(list_second.data["items"][0]["title"], "Restore");
    assert_eq!(list_second.data["items"][1]["title"], "");
    assert!(list_second.data["next_cursor"].is_null());

    let (priority_first, _) = request(
        &socket,
        "list_priority_page",
        serde_json::json!({"project": null, "cwd": null, "cursor": null, "limit": 250}),
    );
    assert!(priority_first.ok);
    assert_eq!(priority_first.data["total"], 251);
    assert_eq!(
        priority_first.data["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["session_id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>(),
        expected_priority_ids[..250].to_vec()
    );
    let priority_cursor = priority_first.data["next_cursor"]
        .as_str()
        .unwrap()
        .to_owned();
    let (priority_second, _) = request(
        &socket,
        "list_priority_page",
        serde_json::json!({"project": null, "cwd": null, "cursor": priority_cursor, "limit": 250}),
    );
    assert!(priority_second.ok);
    assert_eq!(priority_second.data["total"], 251);
    assert_eq!(priority_second.data["items"].as_array().unwrap().len(), 1);
    assert_eq!(
        priority_second.data["items"][0]["session_id"],
        expected_priority_ids[250]
    );

    let (matching, _) = request(
        &socket,
        "match_prefix_page",
        serde_json::json!({"prefix": "root-", "cursor": null, "limit": 250}),
    );
    assert!(matching.ok);
    assert_eq!(matching.data["total"], 251);
    assert_eq!(
        matching.data["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["session_id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>(),
        expected_match_ids[..250].to_vec()
    );
    let matching_cursor = matching.data["next_cursor"].as_str().unwrap().to_owned();
    let (matching_second, _) = request(
        &socket,
        "match_prefix_page",
        serde_json::json!({"prefix": "root-", "cursor": matching_cursor, "limit": 250}),
    );
    assert!(matching_second.ok);
    assert_eq!(matching_second.data["items"].as_array().unwrap().len(), 1);
    assert_eq!(
        matching_second.data["items"][0]["session_id"],
        expected_match_ids[250]
    );

    let (legacy, _) = request(&socket, "list", serde_json::json!({"project": null}));
    assert!(legacy.ok, "legacy list parity failed: {legacy:?}");
    let legacy_rows = legacy.data.as_array().unwrap();
    assert_eq!(legacy_rows.len(), 252);
    assert_eq!(
        legacy_rows
            .iter()
            .map(|row| row["session_id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>(),
        expected_list_ids
    );
    let (legacy_match, _) = request(
        &socket,
        "match_prefix",
        serde_json::json!({"prefix": "root-"}),
    );
    assert_eq!(
        legacy_match
            .data
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["session_id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>(),
        expected_match_ids
    );
    let (legacy_priority, _) = request(
        &socket,
        "list_priority",
        serde_json::json!({"project": null, "cwd": null}),
    );
    assert_eq!(
        legacy_priority
            .data
            .as_array()
            .unwrap()
            .iter()
            .map(|row| row["session_id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>(),
        expected_priority_ids
    );
    server.join().unwrap();
}

#[test]
fn every_page_operation_keeps_a_bounded_snapshot_across_its_own_mutation() {
    let _serial = socket_test_lock()
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let started = std::time::Instant::now();
    for collection in [
        LargeCollection::List,
        LargeCollection::MatchPrefix,
        LargeCollection::ListPriority,
        LargeCollection::RestoreCandidates,
        LargeCollection::ActiveKittyTargets,
    ] {
        let temporary = TempDir::new();
        let database_path = temporary.path.join("data/reconciler.db");
        seed_large_collection(&database_path, collection);
        let request_count = match collection {
            LargeCollection::ActiveKittyTargets | LargeCollection::RestoreCandidates => 4,
            LargeCollection::List
            | LargeCollection::MatchPrefix
            | LargeCollection::ListPriority => 5,
        };
        let (socket, server) = start_page_server(
            database_path.clone(),
            &temporary.path.join("runtime"),
            request_count,
        );

        let (first, _) = request(&socket, collection.operation(), collection.args(None));
        assert!(first.ok, "{}: {first:?}", collection.operation());
        assert_eq!(
            first.data["total"],
            SNAPSHOT_ROWS,
            "{}",
            collection.operation()
        );
        let mut total = first.data["total"].as_u64().unwrap();
        let mut next = first.data["next_cursor"].as_str().map(str::to_string);
        let mut ids = first.data["items"]
            .as_array()
            .unwrap()
            .iter()
            .map(|row| match collection {
                LargeCollection::ActiveKittyTargets => row["pid"].as_u64().unwrap().to_string(),
                _ => row["session_id"].as_str().unwrap().to_string(),
            })
            .collect::<Vec<_>>();
        mutate_large_collection(&database_path, collection);

        while let Some(cursor) = next {
            let (page, _) = request(
                &socket,
                collection.operation(),
                collection.args(Some(cursor)),
            );
            assert!(page.ok, "{}: {page:?}", collection.operation());
            total = page.data["total"].as_u64().unwrap();
            assert_eq!(total, SNAPSHOT_ROWS as u64, "{}", collection.operation());
            ids.extend(
                page.data["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|row| match collection {
                        LargeCollection::ActiveKittyTargets => {
                            row["pid"].as_u64().unwrap().to_string()
                        }
                        _ => row["session_id"].as_str().unwrap().to_string(),
                    }),
            );
            next = page.data["next_cursor"].as_str().map(str::to_string);
        }

        assert_eq!(total, SNAPSHOT_ROWS as u64, "{}", collection.operation());
        assert_eq!(ids.len(), SNAPSHOT_ROWS, "{}", collection.operation());
        assert_eq!(
            ids.iter().collect::<BTreeSet<_>>().len(),
            SNAPSHOT_ROWS,
            "{}",
            collection.operation()
        );
        let expected = match collection {
            LargeCollection::ActiveKittyTargets => 100_501_u64.to_string(),
            _ => collection.session_id(SNAPSHOT_ROWS / 2),
        };
        assert!(ids.contains(&expected), "{}", collection.operation());
        server.join().unwrap();
    }
    let elapsed = started.elapsed();
    assert!(
        elapsed < Duration::from_secs(30),
        "bounded snapshot coverage must complete within the test budget: {elapsed:?}"
    );
}

#[test]
fn registry_rejects_cumulative_budget_pressure_before_evicting_then_expires_the_oldest_cursor() {
    let mut registry = PageRegistry::default();
    let title = "x".repeat(7 * 1024 * 1024);
    let mut cursors = Vec::new();
    for index in 0..4 {
        let filters = PageFilters::List {
            project: Some(format!("/budget/{index}")),
        };
        let cursor = registry
            .insert(
                PageOperation::List,
                filters,
                PageRows::SessionRows(vec![row(&format!("budget-{index}"), &title)]),
                index,
            )
            .unwrap();
        cursors.push(cursor);
    }

    assert_eq!(
        registry
            .insert(
                PageOperation::List,
                PageFilters::List {
                    project: Some("/budget/rejected".into()),
                },
                PageRows::SessionRows(vec![row("budget-rejected", &title)]),
                5,
            )
            .unwrap_err(),
        PagingError::ResourceExhausted
    );
    for (index, cursor) in cursors.iter().enumerate() {
        assert!(registry
            .resolve(
                cursor,
                PageOperation::List,
                &PageFilters::List {
                    project: Some(format!("/budget/{index}")),
                },
                6,
            )
            .is_ok());
    }

    registry
        .insert(
            PageOperation::List,
            PageFilters::List {
                project: Some("/budget/evict".into()),
            },
            PageRows::SessionRows(vec![row("budget-evict", "small")]),
            7,
        )
        .unwrap();
    assert_eq!(
        registry
            .resolve(
                &cursors[0],
                PageOperation::List,
                &PageFilters::List {
                    project: Some("/budget/0".into()),
                },
                8,
            )
            .unwrap_err(),
        PagingError::SnapshotExpired
    );
    assert!(registry
        .resolve(
            &cursors[3],
            PageOperation::List,
            &PageFilters::List {
                project: Some("/budget/3".into()),
            },
            8,
        )
        .is_ok());
}
