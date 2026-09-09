use std::{
    fs,
    path::PathBuf,
    sync::atomic::{AtomicUsize, Ordering},
    sync::mpsc,
};

use rusqlite::Connection;
use serde_json::json;
use session_reconciler::{
    actor::{Actor, Command, Timestamp},
    migration::migrate,
    rpc::{
        ReplyEnvelope, RpcOperation, ROOT_BACKFILL_REPAIR_CONFIRMATION,
        ROOT_BACKFILL_REPAIR_MANIFEST_SHA256,
    },
    store::{Store, StoreError},
};
use sha2::{Digest, Sha256};

const CLUSTER_START: i64 = 1_786_102_392_603;
const FIRST_ID: &str = "ses_029639ec9ffeusk5QdEim0HfAi";
static NEXT_DB: AtomicUsize = AtomicUsize::new(0);

fn db_path() -> PathBuf {
    std::env::temp_dir().join(format!(
        "session-reconciler-admin-repair-{}-{}.db",
        std::process::id(),
        NEXT_DB.fetch_add(1, Ordering::Relaxed)
    ))
}

fn seed(path: &PathBuf, count: usize) {
    let mut db = Connection::open(path).unwrap();
    migrate(&mut db, 1).unwrap();
    let manifest = include_str!("../src/root_backfill_manifest_v1.tsv")
        .lines()
        .collect::<Vec<_>>();
    for index in 0..count {
        let (id, source_created, source_updated) = if index < manifest.len() {
            let fields = manifest[index].split('\t').collect::<Vec<_>>();
            (
                fields[0].to_owned(),
                fields[1].parse::<i64>().unwrap(),
                fields[2].parse::<i64>().unwrap(),
            )
        } else {
            (
                format!("ses-impostor-{index:03}"),
                20_000 + index as i64,
                20_050 + index as i64,
            )
        };
        db.execute(
            "INSERT INTO intent_session(
                session_id, status, priority, profile, cwd, title, project, branch, cost,
                restore_eligible, created_unix_ms, updated_unix_ms,
                source_created_unix_ms, source_updated_unix_ms
             ) VALUES (?1, 'closed', 7, 'profile-x', '/cwd', 'title-x', '/project', 'branch-x', 2.5,
                       1, ?2, ?2, ?3, ?4)",
            rusqlite::params![
                id,
                CLUSTER_START + index as i64,
                source_created,
                source_updated
            ],
        )
        .unwrap();
    }
}

fn repair(
    store: &mut Store,
) -> Result<session_reconciler::rpc::RepairRootBackfillTimestampsData, StoreError> {
    store.repair_root_backfill_timestamps_v1(123)
}

fn actor_rpc(actor: &mut Actor, request_id: &str, confirmation: &str) -> ReplyEnvelope {
    let (reply_tx, reply_rx) = mpsc::channel::<ReplyEnvelope>();
    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: request_id.into(),
                operation: RpcOperation::RepairRootBackfillTimestampsV1 {
                    confirmation: confirmation.into(),
                },
                reply: reply_tx,
            },
            Timestamp {
                monotonic_seconds: 0,
                unix_ms: 4,
            },
        )
        .unwrap();
    reply_rx.recv().unwrap()
}

fn assert_unrepaired(path: &PathBuf) {
    let db = Connection::open(path).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT created_unix_ms, updated_unix_ms FROM intent_session WHERE session_id=?1",
            [FIRST_ID],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )
        .unwrap(),
        (CLUSTER_START, CLUSTER_START)
    );
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM import_marker WHERE name='repair-root-backfill-timestamps-v1'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap(),
        0
    );
}

#[test]
fn compile_time_manifest_hash_matches_the_explicit_canonical_format() {
    let manifest = include_str!("../src/root_backfill_manifest_v1.tsv");
    assert_eq!(manifest.lines().count(), 107);
    assert_eq!(
        format!("{:x}", Sha256::digest(manifest.as_bytes())),
        ROOT_BACKFILL_REPAIR_MANIFEST_SHA256
    );
}

#[test]
fn repairs_exact_set_preserves_other_columns_and_is_idempotent() {
    let path = db_path();
    seed(&path, 107);
    let mut store = Store::open(&path, 2).unwrap();

    assert_eq!(repair(&mut store).unwrap().outcome, "applied");
    drop(store);
    let db = Connection::open(&path).unwrap();
    db.execute(
        "INSERT INTO intent_session(session_id, created_unix_ms, updated_unix_ms,
             source_created_unix_ms, source_updated_unix_ms)
         VALUES ('ses-unrelated-correct', 20000, 20050, 20000, 20050)",
        [],
    )
    .unwrap();
    let unrelated_before: String = db
        .query_row(
            "SELECT quote(session_id)||'|'||quote(status)||'|'||quote(priority)||'|'||quote(profile)||'|'||quote(cwd)||'|'||quote(title)||'|'||quote(project)||'|'||quote(branch)||'|'||quote(cost)||'|'||quote(preferred_restore_workspace)||'|'||quote(preferred_restore_monitor)||'|'||quote(restore_eligible)||'|'||quote(created_unix_ms)||'|'||quote(updated_unix_ms)||'|'||quote(parent_session_id)||'|'||quote(source_created_unix_ms)||'|'||quote(source_updated_unix_ms) FROM intent_session WHERE session_id='ses-unrelated-correct'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    drop(db);
    let mut store = Store::open(&path, 2).unwrap();
    assert_eq!(repair(&mut store).unwrap().outcome, "already_applied");

    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT created_unix_ms, updated_unix_ms, status, priority, profile, cwd, title, project, branch, cost, restore_eligible
             FROM intent_session WHERE session_id=?1",
            [FIRST_ID],
            |row| Ok((
                row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, String>(2)?,
                row.get::<_, i64>(3)?, row.get::<_, String>(4)?, row.get::<_, String>(5)?,
                row.get::<_, String>(6)?, row.get::<_, String>(7)?, row.get::<_, String>(8)?,
                row.get::<_, f64>(9)?, row.get::<_, i64>(10)?,
            )),
        ).unwrap(),
        (1_786_012_000_566, 1_786_017_846_244, "closed".into(), 7, "profile-x".into(), "/cwd".into(),
         "title-x".into(), "/project".into(), "branch-x".into(), 2.5, 1)
    );
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM import_marker WHERE name='repair-root-backfill-timestamps-v1'",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        1
    );
    let unrelated_after: String = db
        .query_row(
            "SELECT quote(session_id)||'|'||quote(status)||'|'||quote(priority)||'|'||quote(profile)||'|'||quote(cwd)||'|'||quote(title)||'|'||quote(project)||'|'||quote(branch)||'|'||quote(cost)||'|'||quote(preferred_restore_workspace)||'|'||quote(preferred_restore_monitor)||'|'||quote(restore_eligible)||'|'||quote(created_unix_ms)||'|'||quote(updated_unix_ms)||'|'||quote(parent_session_id)||'|'||quote(source_created_unix_ms)||'|'||quote(source_updated_unix_ms) FROM intent_session WHERE session_id='ses-unrelated-correct'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(unrelated_after, unrelated_before);
    drop(db);
    fs::remove_file(path).unwrap();
}

#[test]
fn wrong_count_and_guard_failures_write_nothing() {
    let path = db_path();
    seed(&path, 106);
    let mut store = Store::open(&path, 2).unwrap();
    assert!(matches!(
        repair(&mut store),
        Err(StoreError::AdministrativeRepair(_))
    ));
    drop(store);
    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM import_marker", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM intent_session WHERE created_unix_ms BETWEEN ?1 AND ?2",
            [CLUSTER_START, CLUSTER_START + 106],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        106
    );
    drop(db);
    fs::remove_file(path).unwrap();

    for (name, mutation) in [
        ("child", "UPDATE intent_session SET parent_session_id='ses-parent' WHERE session_id='ses_029639ec9ffeusk5QdEim0HfAi'"),
        ("null-source", "UPDATE intent_session SET source_updated_unix_ms=NULL WHERE session_id='ses_029639ec9ffeusk5QdEim0HfAi'"),
        ("invalid-source", "UPDATE intent_session SET source_updated_unix_ms=1 WHERE session_id='ses_029639ec9ffeusk5QdEim0HfAi'"),
        ("malformed-text", "UPDATE intent_session SET source_updated_unix_ms='not-a-timestamp' WHERE session_id='ses_029639ec9ffeusk5QdEim0HfAi'"),
        ("malformed-source-created-text", "UPDATE intent_session SET source_created_unix_ms='not-a-timestamp' WHERE session_id='ses_029639ec9ffeusk5QdEim0HfAi'"),
        ("malformed-created-text", "UPDATE intent_session SET created_unix_ms='not-a-timestamp' WHERE session_id='ses_029639ec9ffeusk5QdEim0HfAi'"),
        ("malformed-updated-text", "UPDATE intent_session SET updated_unix_ms='not-a-timestamp' WHERE session_id='ses_029639ec9ffeusk5QdEim0HfAi'"),
    ] {
        let path = db_path();
        seed(&path, 107);
        let db = Connection::open(&path).unwrap();
        db.execute(mutation, []).unwrap();
        drop(db);
        let mut store = Store::open(&path, 2).unwrap();
        assert!(matches!(repair(&mut store), Err(StoreError::AdministrativeRepair(_))), "{name}");
        drop(store);
        fs::remove_file(path).unwrap();
    }

    let path = db_path();
    seed(&path, 107);
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "INSERT INTO opencode_incarnation VALUES ('boot', 1, 1, 'opencode');
         INSERT INTO kitty_incarnation VALUES ('boot', 2, 2, 'kitty');
         INSERT INTO publisher_source VALUES ('publisher', 'generation', 0);
         INSERT INTO binding(
             session_id, op_boot_id, op_pid, op_starttime_ticks,
             kitty_boot_id, kitty_pid, kitty_starttime_ticks,
             publisher_id, publisher_generation, association_generation,
             state, restore_eligible, event_seq
         ) VALUES ('ses_029639ec9ffeusk5QdEim0HfAi', 'boot', 1, 1, 'boot', 2, 2,
                   'publisher', 'generation', 1, 'superseded', 0, 0);",
    )
    .unwrap();
    drop(db);
    let mut store = Store::open(&path, 2).unwrap();
    assert!(
        matches!(repair(&mut store), Err(StoreError::AdministrativeRepair(_))),
        "binding"
    );
    drop(store);
    fs::remove_file(path).unwrap();
}

#[test]
fn more_than_107_or_an_impostor_cannot_replace_the_manifest() {
    for (count, mutation) in [(108, None), (107, Some("UPDATE intent_session SET source_created_unix_ms=20000 WHERE session_id='ses_029639ec9ffeusk5QdEim0HfAi'"))] {
        let path = db_path();
        seed(&path, count);
        if let Some(mutation) = mutation {
            let db = Connection::open(&path).unwrap();
            db.execute(mutation, []).unwrap();
        }
        let mut store = Store::open(&path, 2).unwrap();
        assert!(matches!(repair(&mut store), Err(StoreError::AdministrativeRepair(_))));
        drop(store);
        fs::remove_file(path).unwrap();
    }
}

#[test]
fn marker_failure_rolls_back_the_timestamp_update() {
    let path = db_path();
    seed(&path, 107);
    let db = Connection::open(&path).unwrap();
    db.execute_batch(
        "CREATE TRIGGER fail_root_backfill_marker
         BEFORE INSERT ON import_marker
         WHEN NEW.name = 'repair-root-backfill-timestamps-v1'
         BEGIN SELECT RAISE(ABORT, 'forced marker failure'); END;",
    )
    .unwrap();
    drop(db);
    let mut store = Store::open(&path, 2).unwrap();
    assert!(matches!(repair(&mut store), Err(StoreError::Sql(_))));
    drop(store);
    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT created_unix_ms, updated_unix_ms FROM intent_session WHERE session_id=?1",
            [FIRST_ID],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?))
        )
        .unwrap(),
        (CLUSTER_START, CLUSTER_START)
    );
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM import_marker WHERE name='repair-root-backfill-timestamps-v1'",
            [],
            |row| row.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    drop(db);
    fs::remove_file(path).unwrap();
}

#[test]
fn update_triggers_cannot_commit_partial_or_rewritten_timestamps() {
    for trigger in [
        "CREATE TRIGGER ignore_root_backfill_update
         BEFORE UPDATE OF created_unix_ms ON intent_session
         WHEN NEW.session_id = 'ses_029639ec9ffeusk5QdEim0HfAi'
         BEGIN SELECT RAISE(IGNORE); END;",
        "CREATE TRIGGER rewrite_root_backfill_update
         AFTER UPDATE OF created_unix_ms ON intent_session
         WHEN NEW.session_id = 'ses_029639ec9ffeusk5QdEim0HfAi'
         BEGIN UPDATE intent_session SET updated_unix_ms=NEW.updated_unix_ms+1
         WHERE session_id=NEW.session_id; END;",
    ] {
        let path = db_path();
        seed(&path, 107);
        let db = Connection::open(&path).unwrap();
        db.execute_batch(trigger).unwrap();
        drop(db);
        let mut store = Store::open(&path, 2).unwrap();
        assert!(matches!(
            repair(&mut store),
            Err(StoreError::AdministrativeRepair(_))
        ));
        drop(store);
        assert_unrepaired(&path);
        fs::remove_file(path).unwrap();
    }
}

#[test]
fn marker_insert_triggers_cannot_commit_a_success() {
    for trigger in [
        "CREATE TRIGGER ignore_root_backfill_marker
         BEFORE INSERT ON import_marker
         WHEN NEW.name = 'repair-root-backfill-timestamps-v1'
         BEGIN SELECT RAISE(IGNORE); END;",
        "CREATE TRIGGER rewrite_root_backfill_marker
         AFTER INSERT ON import_marker
         WHEN NEW.name = 'repair-root-backfill-timestamps-v1'
         BEGIN UPDATE import_marker SET source_sha256='rewritten'
         WHERE name=NEW.name; END;",
    ] {
        let path = db_path();
        seed(&path, 107);
        let db = Connection::open(&path).unwrap();
        db.execute_batch(trigger).unwrap();
        drop(db);
        let mut store = Store::open(&path, 2).unwrap();
        assert!(matches!(
            repair(&mut store),
            Err(StoreError::AdministrativeRepair(_))
        ));
        drop(store);
        assert_unrepaired(&path);
        fs::remove_file(path).unwrap();
    }
}

#[test]
fn protected_state_trigger_side_effects_roll_back_the_whole_repair() {
    let cases = [
        (
            "target-protected-field",
            "CREATE TRIGGER alter_target_protected AFTER UPDATE OF created_unix_ms ON intent_session
             WHEN NEW.session_id='ses_029639ec9ffeusk5QdEim0HfAi'
             BEGIN UPDATE intent_session SET status='open' WHERE session_id=NEW.session_id; END;",
            false,
        ),
        (
            "unrelated-intent",
            "CREATE TRIGGER alter_unrelated_intent AFTER UPDATE OF created_unix_ms ON intent_session
             WHEN NEW.session_id='ses_029639ec9ffeusk5QdEim0HfAi'
             BEGIN UPDATE intent_session SET title='changed' WHERE session_id='ses-unrelated'; END;",
            true,
        ),
        (
            "binding",
            "CREATE TRIGGER alter_unrelated_binding AFTER UPDATE OF created_unix_ms ON intent_session
             WHEN NEW.session_id='ses_029639ec9ffeusk5QdEim0HfAi'
             BEGIN UPDATE binding SET restore_eligible=1 WHERE session_id='ses-bound'; END;",
            true,
        ),
    ];
    for (name, trigger, needs_binding) in cases {
        let path = db_path();
        seed(&path, 107);
        let db = Connection::open(&path).unwrap();
        db.execute(
            "INSERT INTO intent_session(session_id, created_unix_ms, updated_unix_ms,
                 source_created_unix_ms, source_updated_unix_ms)
             VALUES ('ses-unrelated', 20000, 20050, 20000, 20050)",
            [],
        )
        .unwrap();
        if needs_binding {
            db.execute_batch(
                "INSERT INTO opencode_incarnation VALUES ('boot-bound', 3, 3, 'opencode');
                 INSERT INTO kitty_incarnation VALUES ('boot-bound', 4, 4, 'kitty');
                 INSERT INTO publisher_source VALUES ('publisher-bound', 'generation-bound', 0);
                 INSERT INTO intent_session(session_id, created_unix_ms, updated_unix_ms)
                   VALUES ('ses-bound', 20001, 20051);
                 INSERT INTO binding(
                   session_id, op_boot_id, op_pid, op_starttime_ticks,
                   kitty_boot_id, kitty_pid, kitty_starttime_ticks,
                   publisher_id, publisher_generation, association_generation,
                   state, restore_eligible, event_seq
                 ) VALUES ('ses-bound', 'boot-bound', 3, 3, 'boot-bound', 4, 4,
                   'publisher-bound', 'generation-bound', 1, 'superseded', 0, 0);",
            )
            .unwrap();
        }
        db.execute_batch(trigger).unwrap();
        drop(db);
        let mut store = Store::open(&path, 2).unwrap();
        assert!(
            matches!(repair(&mut store), Err(StoreError::AdministrativeRepair(_))),
            "{name}"
        );
        drop(store);
        assert_unrepaired(&path);
        fs::remove_file(path).unwrap();
    }
}

#[test]
fn wrong_confirmation_is_rejected_before_store_mutation() {
    let path = db_path();
    seed(&path, 107);
    let mut actor = Actor::new(Store::open(&path, 2).unwrap(), "generation");
    let request_id = "550e8400-e29b-41d4-a716-446655440020";
    let reply = actor_rpc(&mut actor, request_id, "wrong");
    assert_eq!(reply.version, 1);
    assert_eq!(reply.kind, "reply");
    assert_eq!(reply.request_id, request_id);
    assert!(!reply.ok);
    let error = reply.error.unwrap();
    assert_eq!(error.code, "CONFLICT");
    assert_eq!(error.message, "invalid administrative repair confirmation");
    assert_eq!(reply.data, serde_json::json!({}));
    drop(actor);
    fs::remove_file(path).unwrap();
}

#[test]
fn marker_mismatch_is_rejected_and_rpc_returns_count_without_ids() {
    let path = db_path();
    seed(&path, 107);
    let mut store = Store::open(&path, 2).unwrap();
    repair(&mut store).unwrap();
    drop(store);
    let db = Connection::open(&path).unwrap();
    db.execute(
        "UPDATE intent_session SET created_unix_ms=999 WHERE session_id='ses_029639ec9ffeusk5QdEim0HfAi'",
        [],
    )
    .unwrap();
    drop(db);

    let mut store = Store::open(&path, 3).unwrap();
    assert!(
        matches!(repair(&mut store), Err(StoreError::AdministrativeRepair(message)) if message.contains("marker"))
    );

    let path2 = db_path();
    seed(&path2, 107);
    let mut actor = Actor::new(Store::open(&path2, 2).unwrap(), "generation");
    let first_id = "550e8400-e29b-41d4-a716-446655440021";
    let reply = actor_rpc(&mut actor, first_id, ROOT_BACKFILL_REPAIR_CONFIRMATION);
    assert_eq!(reply.version, 1);
    assert_eq!(reply.kind, "reply");
    assert_eq!(reply.request_id, first_id);
    assert!(reply.ok);
    assert!(reply.error.is_none());
    assert_eq!(
        reply.data,
        json!({"outcome":"applied","repaired_count":107})
    );
    assert!(reply.data.get("session_id").is_none());
    let second_id = "550e8400-e29b-41d4-a716-446655440022";
    let already = actor_rpc(&mut actor, second_id, ROOT_BACKFILL_REPAIR_CONFIRMATION);
    assert_eq!(already.version, 1);
    assert_eq!(already.kind, "reply");
    assert_eq!(already.request_id, second_id);
    assert!(already.ok);
    assert!(already.error.is_none());
    assert_eq!(
        already.data,
        json!({"outcome":"already_applied","repaired_count":0})
    );

    let conflict_path = db_path();
    seed(&conflict_path, 107);
    let mut conflict_actor = Actor::new(Store::open(&conflict_path, 2).unwrap(), "generation");
    let applied = actor_rpc(
        &mut conflict_actor,
        "550e8400-e29b-41d4-a716-446655440023",
        ROOT_BACKFILL_REPAIR_CONFIRMATION,
    );
    assert!(applied.ok);
    drop(conflict_actor);
    let db = Connection::open(&conflict_path).unwrap();
    db.execute(
        "UPDATE intent_session SET created_unix_ms=999 WHERE session_id=?1",
        [FIRST_ID],
    )
    .unwrap();
    drop(db);
    let mut conflict_actor = Actor::new(Store::open(&conflict_path, 3).unwrap(), "generation");
    let conflict = actor_rpc(
        &mut conflict_actor,
        "550e8400-e29b-41d4-a716-446655440024",
        ROOT_BACKFILL_REPAIR_CONFIRMATION,
    );
    assert_eq!(conflict.version, 1);
    assert_eq!(conflict.kind, "reply");
    assert_eq!(conflict.request_id, "550e8400-e29b-41d4-a716-446655440024");
    assert!(!conflict.ok);
    assert_eq!(conflict.data, json!({}));
    assert_eq!(conflict.error.unwrap().code, "CONFLICT");
    drop(conflict_actor);

    fs::remove_file(path).unwrap();
    fs::remove_file(path2).unwrap();
    fs::remove_file(conflict_path).unwrap();
}
