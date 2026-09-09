use serde_json::json;
use session_reconciler::{
    actor::{
        Actor, Command, LeasedSourceJob, SessionTitleResolver, Timestamp, TitleResolutionError,
    },
    projection::SourceJob,
    rpc::{ReplyEnvelope, RpcOperation},
    source::{SourceError, SourceProjection, SourceValues},
    store::{DisplayMetadata, Store},
};
use std::{
    collections::{BTreeMap, BTreeSet},
    sync::{
        atomic::{AtomicU64, AtomicUsize, Ordering},
        Arc,
    },
};
use tokio::sync::mpsc;

struct Resolver(Arc<AtomicUsize>);
impl SessionTitleResolver for Resolver {
    fn resolve(
        &self,
        ids: &BTreeSet<String>,
    ) -> Result<BTreeMap<String, String>, TitleResolutionError> {
        self.0.fetch_add(1, Ordering::Relaxed);
        Ok(ids
            .iter()
            .map(|id| (id.clone(), format!("legacy:{id}")))
            .collect())
    }
}
fn time(seconds: u64) -> Timestamp {
    Timestamp {
        monotonic_seconds: seconds,
        unix_ms: seconds as i64 * 1000,
    }
}
fn rpc(
    actor: &mut Actor,
    operation: RpcOperation,
    allow_source_pending: Option<bool>,
    seconds: u64,
) -> ReplyEnvelope {
    let (reply, receive) = std::sync::mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                request_id: uuid::Uuid::new_v4().to_string(),
                operation,
                allow_source_pending,
                allow_stale_activity: None,
                reply,
            },
            time(seconds),
        )
        .unwrap();
    receive
        .try_recv()
        .expect("actor must reply without waiting for source work")
}
fn actor(
    sender: mpsc::Sender<LeasedSourceJob>,
    generation: Arc<AtomicU64>,
    calls: Arc<AtomicUsize>,
) -> Actor {
    let mut store = Store::in_memory(0).unwrap();
    for (id, updated) in [("a", 10), ("b", 20)] {
        store.ensure_session(id, updated).unwrap();
        store
            .refresh_display_metadata(
                id,
                DisplayMetadata {
                    title: Some(id),
                    project: Some("/p"),
                    ..Default::default()
                },
                updated,
            )
            .unwrap();
    }
    Actor::new_with_title_resolver(store, "daemon", Resolver(calls))
        .with_source_projection_worker(sender, generation)
}
fn values() -> SourceProjection {
    SourceProjection {
        generation: 1,
        stamp: None,
        sessions: BTreeMap::from([(
            "a".into(),
            SourceValues {
                title: "source:a".into(),
                last_activity_at_unix_ms: Some(100),
            },
        )]),
    }
}
fn page(cursor: Option<String>) -> RpcOperation {
    RpcOperation::ListPage {
        project: None,
        cursor,
        limit: Some(1),
    }
}
fn ticket(reply: ReplyEnvelope) -> String {
    assert!(!reply.ok);
    assert_eq!(reply.error.unwrap().code, "SOURCE_PROJECTION_PENDING");
    reply.data["ticket"].as_str().unwrap().into()
}
fn op(name: &str, args: serde_json::Value) -> RpcOperation {
    serde_json::from_value(json!({"op":name,"args":args})).unwrap()
}
fn poll(actor: &mut Actor, id: &str, seconds: u64) -> ReplyEnvelope {
    rpc(
        actor,
        op("projection_result", json!({"ticket":id})),
        None,
        seconds,
    )
}
fn start(
    actor: &mut Actor,
    jobs: &mut mpsc::Receiver<LeasedSourceJob>,
    operation: RpcOperation,
    seconds: u64,
) -> SourceJob {
    let id = ticket(rpc(actor, operation, Some(true), seconds));
    let (job, _lease) = jobs.try_recv().unwrap();
    assert_eq!(job.ticket, id);
    job
}

#[test]
fn opted_collection_is_pending_while_health_responds_and_completion_freezes_once() {
    let (sender, mut jobs) = mpsc::channel(4);
    let calls = Arc::new(AtomicUsize::new(0));
    let mut actor = actor(sender, Arc::new(AtomicU64::new(1)), Arc::clone(&calls));
    let id = ticket(rpc(&mut actor, page(None), Some(true), 0));
    let (job, _lease) = jobs.try_recv().unwrap();
    assert_eq!(job.ticket, id);
    assert_eq!(job.session_ids, BTreeSet::from(["a".into(), "b".into()]));
    assert_eq!(calls.load(Ordering::Relaxed), 0);
    let health = rpc(&mut actor, RpcOperation::Status {}, None, 1);
    assert!(health.ok);
    assert_eq!(health.data["capabilities"]["source_projection_v1"], true);
    assert_eq!(ticket(poll(&mut actor, &id, 1)), id);
    assert!(
        rpc(
            &mut actor,
            op("set_status", json!({"session_id":"b","status":"closed"})),
            Some(true),
            1
        )
        .ok
    );
    actor.complete_source_projection(&id, Ok(values()), time(2));
    let first = poll(&mut actor, &id, 2);
    assert!(first.ok, "{first:?}");
    assert_eq!(first.data["items"][0]["session_id"], "b");
    assert_eq!(first.data["items"][0]["status"], "open");
    assert_eq!(first.data["items"][0]["updated_at_unix_ms"], 20);
    assert_eq!(first.data["items"][0]["title"], "");
    assert!(first.data["items"][0]["last_activity_at_unix_ms"].is_null());
    actor.complete_source_projection(&id, Ok(values()), time(3));
    let again = poll(&mut actor, &id, 3);
    assert_eq!(first.data, again.data);
    assert_ne!(first.request_id, again.request_id);
    let next = rpc(
        &mut actor,
        page(Some(first.data["next_cursor"].as_str().unwrap().into())),
        Some(true),
        3,
    );
    assert!(next.ok);
    assert_eq!(next.data["items"][0]["title"], "source:a");
    assert_eq!(next.data["items"][0]["last_activity_at_unix_ms"], 100);
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert!(jobs.try_recv().is_err());
}

#[test]
fn all_six_collection_starts_defer_but_legacy_and_mutations_do_not() {
    let (sender, mut jobs) = mpsc::channel(4);
    let calls = Arc::new(AtomicUsize::new(0));
    let mut actor = actor(sender, Arc::new(AtomicU64::new(1)), Arc::clone(&calls));
    for (name, args) in [
        ("list", json!({"project":"/p"})),
        ("match_prefix", json!({"prefix":"a"})),
        ("list_priority", json!({"project":null,"cwd":null})),
        ("list_page", json!({"project":null})),
        ("match_prefix_page", json!({"prefix":"a"})),
        ("list_priority_page", json!({"project":null,"cwd":null})),
    ] {
        let job = start(&mut actor, &mut jobs, op(name, args.clone()), 0);
        let expected = if name.starts_with("list_priority") {
            BTreeSet::new()
        } else if name.starts_with("match_prefix") {
            BTreeSet::from(["a".into()])
        } else {
            BTreeSet::from(["a".into(), "b".into()])
        };
        assert_eq!(job.session_ids, expected);
        actor.complete_source_projection(&job.ticket, Ok(values()), time(0));
        assert!(poll(&mut actor, &job.ticket, 0).ok);
        for flag in [None, Some(false)] {
            assert!(rpc(&mut actor, op(name, args.clone()), flag, 0).ok);
        }
    }
    let before = calls.load(Ordering::Relaxed);
    for (name, args) in [
        ("session_detail", json!({"session_id":"a"})),
        ("set_status", json!({"session_id":"a","status":"reopen"})),
        ("set_priority", json!({"session_id":"a","priority":1})),
        (
            "swap_priority",
            json!({"first":{"session_id":"a","expected_priority":1},"second":{"session_id":"b","expected_priority":0}}),
        ),
    ] {
        assert!(rpc(&mut actor, op(name, args), Some(true), 0).ok);
    }
    assert_eq!(calls.load(Ordering::Relaxed), before + 4);
    assert!(jobs.try_recv().is_err());
    let mut plain = Actor::new(Store::in_memory(0).unwrap(), "no-worker");
    assert!(
        rpc(&mut plain, RpcOperation::Status {}, None, 0).data["capabilities"]
            .get("source_projection_v1")
            .is_none()
    );
}

#[test]
fn queue_and_capture_failures_release_admission() {
    let (sender, mut jobs) = mpsc::channel(1);
    let permit = sender.clone().try_reserve_owned().unwrap();
    let mut actor = actor(
        sender,
        Arc::new(AtomicU64::new(1)),
        Arc::new(AtomicUsize::new(0)),
    );
    for _ in 0..6 {
        assert_eq!(
            rpc(&mut actor, page(None), Some(true), 0)
                .error
                .unwrap()
                .code,
            "QUEUE_FULL"
        );
    }
    drop(permit);
    for _ in 0..4 {
        let invalid = op("list_page", json!({"project":null,"limit":0}));
        assert_eq!(
            rpc(&mut actor, invalid, Some(true), 0).error.unwrap().code,
            "INVALID_ARGUMENT"
        );
    }
    start(&mut actor, &mut jobs, page(None), 0);
    drop(jobs);
    assert_eq!(
        rpc(&mut actor, page(None), Some(true), 0)
            .error
            .unwrap()
            .code,
        "QUEUE_FULL"
    );

    let mut store = Store::in_memory(0).unwrap();
    store.ensure_session("large", 0).unwrap();
    store
        .refresh_display_metadata(
            "large",
            DisplayMetadata {
                title: Some(&"\n".repeat(session_reconciler::paging::MAX_SNAPSHOT_BYTES / 2)),
                ..Default::default()
            },
            0,
        )
        .unwrap();
    let (sender, mut jobs) = mpsc::channel(1);
    let mut actor = Actor::new(store, "large")
        .with_source_projection_worker(sender, Arc::new(AtomicU64::new(1)));
    for _ in 0..4 {
        assert_eq!(
            rpc(&mut actor, page(None), Some(true), 0)
                .error
                .unwrap()
                .code,
            "RESOURCE_EXHAUSTED"
        );
    }
    assert!(jobs.try_recv().is_err());
    assert!(start(
        &mut actor,
        &mut jobs,
        op("list", json!({"project":"absent"})),
        0
    )
    .session_ids
    .is_empty());
}

#[test]
fn expired_cancelled_failed_and_duplicate_jobs_do_not_leave_page_snapshots() {
    let (sender, mut jobs) = mpsc::channel(4);
    let generation = Arc::new(AtomicU64::new(1));
    let mut actor = actor(
        sender,
        Arc::clone(&generation),
        Arc::new(AtomicUsize::new(0)),
    );
    let expired = start(&mut actor, &mut jobs, page(None), 0);
    actor.handle(Command::Tick, time(60)).unwrap();
    assert!(expired.cancelled.load(Ordering::Acquire));
    actor.complete_source_projection(&expired.ticket, Ok(values()), time(60));
    assert_eq!(
        poll(&mut actor, &expired.ticket, 60).error.unwrap().code,
        "SOURCE_PROJECTION_EXPIRED"
    );
    let base = start(&mut actor, &mut jobs, page(None), 60);
    actor.complete_source_projection(&base.ticket, Ok(values()), time(60));
    let cursor = poll(&mut actor, &base.ticket, 60).data["next_cursor"]
        .as_str()
        .unwrap()
        .to_string();
    for (error, code) in [
        (SourceError::Unavailable, "TITLE_SOURCE_UNAVAILABLE"),
        (SourceError::ResourceExhausted, "RESOURCE_EXHAUSTED"),
        (SourceError::Cancelled, "SOURCE_PROJECTION_EXPIRED"),
    ] {
        let job = start(&mut actor, &mut jobs, page(None), 60);
        actor.complete_source_projection(&job.ticket, Err(error), time(60));
        assert_eq!(poll(&mut actor, &job.ticket, 60).error.unwrap().code, code);
    }
    let job = start(&mut actor, &mut jobs, page(None), 60);
    generation.store(2, Ordering::Release);
    actor.complete_source_projection(&job.ticket, Ok(values()), time(60));
    assert_eq!(
        poll(&mut actor, &job.ticket, 60).error.unwrap().code,
        "TITLE_SOURCE_UNAVAILABLE"
    );
    generation.store(1, Ordering::Release);
    let job = start(&mut actor, &mut jobs, page(None), 60);
    let mut huge = values();
    huge.sessions.insert(
        "b".into(),
        SourceValues {
            title: "x".repeat(session_reconciler::rpc::MAX_REPLY_BYTES),
            last_activity_at_unix_ms: Some(1),
        },
    );
    actor.complete_source_projection(&job.ticket, Ok(huge), time(60));
    let rejected = poll(&mut actor, &job.ticket, 60);
    assert_eq!(rejected.error.unwrap().code, "row-too-large");
    let job = start(&mut actor, &mut jobs, page(None), 60);
    actor.cancel_source_projections();
    assert!(job.cancelled.load(Ordering::Acquire));
    actor.complete_source_projection(&job.ticket, Ok(values()), time(60));
    actor.complete_source_projection(&base.ticket, Ok(values()), time(60));
    for _ in 0..3 {
        let job = start(&mut actor, &mut jobs, page(None), 60);
        actor.complete_source_projection(&job.ticket, Ok(values()), time(60));
        assert!(poll(&mut actor, &job.ticket, 60).ok);
    }
    assert!(rpc(&mut actor, page(Some(cursor)), Some(true), 61).ok);
}
