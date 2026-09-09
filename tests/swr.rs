use rusqlite::Connection;
use serde_json::{json, Value};
use session_reconciler::{
    actor::{Actor, Command, LeasedSourceJob, OpenCodeSessionTitleResolver, Timestamp},
    rpc::{ReplyEnvelope, RpcOperation},
    source::{read_fast_session_metadata, SourceProjection, SourceValues},
    store::Store,
};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::PathBuf,
    sync::{atomic::AtomicU64, Arc},
};
use tokio::sync::mpsc;

struct Fixture {
    path: PathBuf,
    db: Connection,
}
impl Fixture {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("swr-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("source.db");
        let db = Connection::open(&path).unwrap();
        db.execute_batch(include_str!("fixtures/activity-schema.sql"))
            .unwrap();
        db.execute_batch(include_str!("fixtures/source-cache.sql"))
            .unwrap();
        Self { path, db }
    }
    fn actor(&self) -> (Actor, mpsc::Receiver<LeasedSourceJob>) {
        let mut store = Store::in_memory(0).unwrap();
        store.ensure_session("a", 10).unwrap();
        store.ensure_session("b", 20).unwrap();
        let (sender, jobs) = mpsc::channel(4);
        (
            Actor::new_with_title_resolver(
                store,
                "swr",
                OpenCodeSessionTitleResolver::new(self.path.clone()),
            )
            .with_source_projection_worker(sender, Arc::new(AtomicU64::new(1))),
            jobs,
        )
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(self.path.parent().unwrap()).unwrap();
    }
}
fn time(s: u64) -> Timestamp {
    Timestamp {
        monotonic_seconds: s,
        unix_ms: s as i64 * 1000,
    }
}
fn rpc(
    actor: &mut Actor,
    name: &str,
    args: Value,
    stale: Option<bool>,
    pending: Option<bool>,
    s: u64,
) -> ReplyEnvelope {
    let operation: RpcOperation = serde_json::from_value(json!({"op":name,"args":args})).unwrap();
    let (reply, receiver) = std::sync::mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                request_id: uuid::Uuid::new_v4().to_string(),
                operation,
                allow_source_pending: pending,
                allow_stale_activity: stale,
                reply,
            },
            time(s),
        )
        .unwrap();
    receiver
        .try_recv()
        .expect("foreground must not wait for the worker")
}
fn listing(actor: &mut Actor, s: u64) -> ReplyEnvelope {
    rpc(actor, "list", json!({"project":null}), Some(true), None, s)
}
fn finish(
    actor: &mut Actor,
    fixture: &Fixture,
    (job, lease): LeasedSourceJob,
    ages: &[(&str, Option<i64>)],
    s: u64,
) {
    let stamp = read_fast_session_metadata(&fixture.path, &job.session_ids)
        .unwrap()
        .stamp;
    let sessions = ages
        .iter()
        .map(|(id, age)| {
            (
                (*id).into(),
                SourceValues {
                    title: "ignored background title".into(),
                    last_activity_at_unix_ms: *age,
                },
            )
        })
        .collect::<BTreeMap<_, _>>();
    actor
        .handle(
            Command::SourceProjectionFinished {
                ticket: job.ticket,
                result: Ok(SourceProjection {
                    generation: 1,
                    stamp: Some(stamp),
                    sessions,
                }),
                lease,
                cancelled: job.cancelled,
            },
            time(s),
        )
        .unwrap();
}

#[test]
fn first_swr_read_uses_indexed_fallback_and_never_waits_or_stores_the_foreground_maximum() {
    let f = Fixture::new();
    f.db.execute_batch("DROP TABLE part; DROP TABLE event; DROP TABLE event_sequence; ALTER TABLE message DROP COLUMN data").unwrap();
    let (mut actor, mut jobs) = f.actor();
    let first = listing(&mut actor, 0);
    assert!(first.ok, "{first:?}");
    assert_eq!(first.data[0]["session_id"], "b");
    assert_eq!(first.data[1]["last_activity_at_unix_ms"], 100);
    let held = jobs.try_recv().unwrap();
    assert_eq!(held.0.session_ids, BTreeSet::from(["a".into(), "b".into()]));
    assert!(listing(&mut actor, 1).ok);
    assert!(jobs.try_recv().is_err());
    assert_eq!(
        rpc(
            &mut actor,
            "projection_result",
            json!({"ticket":held.0.ticket}),
            None,
            None,
            1
        )
        .error
        .unwrap()
        .code,
        "SOURCE_PROJECTION_EXPIRED"
    );
    finish(
        &mut actor,
        &f,
        held,
        &[("a", Some(500)), ("b", Some(600))],
        2,
    );
    assert_eq!(
        listing(&mut actor, 2).data[1]["last_activity_at_unix_ms"],
        500
    );
    let held = jobs.try_recv().unwrap();
    f.db.execute_batch("INSERT INTO message(id,session_id,time_created) VALUES('new','a',800); UPDATE session SET title='Current' WHERE id='a'").unwrap();
    let current = listing(&mut actor, 3);
    assert_eq!(current.data[1]["title"], "Current");
    assert_eq!(current.data[1]["last_activity_at_unix_ms"], 800);
    f.db.execute_batch("DELETE FROM message WHERE id='new'")
        .unwrap();
    assert_eq!(
        listing(&mut actor, 4).data[1]["last_activity_at_unix_ms"],
        500
    );
    finish(
        &mut actor,
        &f,
        held,
        &[("a", Some(400)), ("b", Some(450))],
        5,
    );
    assert_eq!(
        listing(&mut actor, 5).data[1]["last_activity_at_unix_ms"],
        400
    );
    f.db.execute_batch("DELETE FROM message WHERE session_id='a'")
        .unwrap();
    assert!(listing(&mut actor, 6).data[1]["last_activity_at_unix_ms"].is_null());
    f.db.execute_batch("DELETE FROM session WHERE id='a'")
        .unwrap();
    assert_eq!(listing(&mut actor, 7).data[1]["title"], "");
    f.db.execute_batch("DROP TABLE message").unwrap();
    assert_eq!(
        listing(&mut actor, 8).error.unwrap().code,
        "TITLE_SOURCE_UNAVAILABLE"
    );
}

#[test]
fn full_leases_do_not_block_swr_and_completion_releases_capacity_before_refresh_dispatch() {
    let f = Fixture::new();
    let (mut actor, mut jobs) = f.actor();
    let mut held = Vec::new();
    for _ in 0..4 {
        let reply = rpc(
            &mut actor,
            "list",
            json!({"project":null}),
            None,
            Some(true),
            0,
        );
        assert_eq!(reply.error.unwrap().code, "SOURCE_PROJECTION_PENDING");
        held.push(jobs.try_recv().unwrap());
    }
    let first = rpc(
        &mut actor,
        "list_page",
        json!({"project":null,"limit":1}),
        Some(true),
        None,
        0,
    );
    assert!(first.ok);
    let cursor = first.data["next_cursor"].as_str().unwrap().to_string();
    assert!(jobs.try_recv().is_err());
    assert!(
        rpc(
            &mut actor,
            "set_status",
            json!({"session_id":"b","status":"closed"}),
            Some(true),
            None,
            1
        )
        .ok
    );
    assert_eq!(listing(&mut actor, 1).data[0]["status"], "closed");
    assert!(
        rpc(
            &mut actor,
            "set_priority",
            json!({"session_id":"a","priority":1}),
            Some(true),
            None,
            2
        )
        .ok
    );
    assert_eq!(
        listing(&mut actor, 2).data[0]["session_id"],
        "a",
        "ordering must use current tracker rows"
    );
    assert_eq!(
        rpc(&mut actor, "status", json!({}), None, None, 1).data["capabilities"]
            ["source_activity_swr_v1"],
        true
    );
    finish(
        &mut actor,
        &f,
        held.pop().unwrap(),
        &[("a", Some(500)), ("b", Some(600))],
        2,
    );
    let background = jobs
        .try_recv()
        .expect("released completion lease must immediately admit waiting refresh");
    let id = background.0.ticket.clone();
    finish(
        &mut actor,
        &f,
        background,
        &[("a", Some(700)), ("b", Some(800))],
        3,
    );
    assert_eq!(
        rpc(
            &mut actor,
            "projection_result",
            json!({"ticket":id}),
            None,
            None,
            3
        )
        .error
        .unwrap()
        .code,
        "SOURCE_PROJECTION_EXPIRED"
    );
    for _ in 0..3 {
        assert!(
            rpc(
                &mut actor,
                "list_page",
                json!({"project":null,"limit":1}),
                Some(true),
                None,
                3
            )
            .ok
        );
    }
    let background = jobs.try_recv().unwrap();
    finish(&mut actor, &f, background, &[("a", Some(900))], 4);
    let old = rpc(
        &mut actor,
        "list_page",
        json!({"project":null,"cursor":cursor,"limit":1}),
        Some(true),
        None,
        4,
    );
    assert!(
        old.ok,
        "background completions must not create orphan snapshots: {old:?}"
    );
    assert_eq!(old.data["items"][0]["last_activity_at_unix_ms"], 100);
    actor.cancel_source_projections();
}
