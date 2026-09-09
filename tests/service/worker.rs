use std::{
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc as std_mpsc, Arc,
    },
    time::Duration,
};

use crate::{
    actor::{Actor, Command, SessionTitleResolver, Timestamp, TitleResolutionError},
    rpc::{ReplyEnvelope, RpcOperation},
    service::{
        command_channel, run_until_shutdown_with_source_reader, Clock, CommandSender, QueueResult,
        ServiceError,
    },
    source::{CachedSourceReader, SourceError, SourceProjection, SourceReader, SourceValues},
    store::Store,
};
use serde_json::{json, Value};
use tokio::sync::{mpsc, oneshot};

use super::{spawn_source_worker, ACTOR_QUEUE_CAPACITY};

struct FakeClock(Arc<AtomicU64>);
impl Clock for FakeClock {
    fn now(&self) -> Timestamp {
        let seconds = self.0.load(Ordering::Acquire);
        Timestamp {
            monotonic_seconds: seconds,
            unix_ms: seconds as i64 * 1000,
        }
    }
}

struct LegacyTitles;
impl SessionTitleResolver for LegacyTitles {
    fn resolve(
        &self,
        ids: &BTreeSet<String>,
    ) -> Result<BTreeMap<String, String>, TitleResolutionError> {
        Ok(ids
            .iter()
            .map(|id| (id.clone(), format!("legacy:{id}")))
            .collect())
    }
}

struct ReadCall {
    ids: BTreeSet<String>,
    cancelled: Arc<AtomicBool>,
    release: std_mpsc::Sender<(u64, Result<SourceProjection, SourceError>)>,
}

struct FakeSourceReader {
    calls: mpsc::UnboundedSender<ReadCall>,
    generation: u64,
    dropped: Arc<AtomicBool>,
}

impl SourceReader for FakeSourceReader {
    fn resolve(
        &mut self,
        ids: &BTreeSet<String>,
        cancelled: Arc<AtomicBool>,
    ) -> Result<SourceProjection, SourceError> {
        let (release, receive) = std_mpsc::channel();
        if self
            .calls
            .send(ReadCall {
                ids: ids.clone(),
                cancelled: Arc::clone(&cancelled),
                release,
            })
            .is_err()
        {
            return Err(SourceError::Cancelled);
        }
        loop {
            if cancelled.load(Ordering::Acquire) {
                return Err(SourceError::Cancelled);
            }
            match receive.recv_timeout(Duration::from_millis(5)) {
                Ok((generation, result)) => {
                    self.generation = generation;
                    return result;
                }
                Err(std_mpsc::RecvTimeoutError::Timeout) => {}
                Err(std_mpsc::RecvTimeoutError::Disconnected) => {
                    return Err(SourceError::Cancelled)
                }
            }
        }
    }
    fn generation(&self) -> u64 {
        self.generation
    }
}
impl Drop for FakeSourceReader {
    fn drop(&mut self) {
        self.dropped.store(true, Ordering::Release);
    }
}

struct Fixture {
    path: PathBuf,
    now: Arc<AtomicU64>,
    dropped: Arc<AtomicBool>,
    calls: mpsc::UnboundedReceiver<ReadCall>,
}
impl Fixture {
    fn new() -> (Self, Box<dyn SourceReader>) {
        let path = std::env::temp_dir().join(format!("service-worker-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&path).unwrap();
        let (calls, receive) = mpsc::unbounded_channel();
        let dropped = Arc::new(AtomicBool::new(false));
        let reader = Box::new(FakeSourceReader {
            calls,
            generation: 0,
            dropped: Arc::clone(&dropped),
        });
        (
            Self {
                path,
                now: Arc::new(AtomicU64::new(10)),
                dropped,
                calls: receive,
            },
            reader,
        )
    }

    fn start(
        &self,
        reader: Box<dyn SourceReader>,
    ) -> (
        CommandSender,
        oneshot::Sender<()>,
        tokio::task::JoinHandle<Result<(), ServiceError>>,
    ) {
        let mut store = Store::in_memory(0).unwrap();
        store.ensure_session("a", 1).unwrap();
        let actor = Actor::new_with_title_resolver(store, "worker-test", LegacyTitles);
        let (sender, receiver) = command_channel();
        let worker_sender = sender.clone();
        let (shutdown, stopped) = oneshot::channel();
        let clock = FakeClock(Arc::clone(&self.now));
        let path = self.path.join("snapshot.json");
        let task = tokio::spawn(async move {
            run_until_shutdown_with_source_reader(
                actor,
                worker_sender,
                receiver,
                &clock,
                &path,
                reader,
                async {
                    let _ = stopped.await;
                },
            )
            .await
        });
        (sender, shutdown, task)
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        std::fs::remove_dir_all(&self.path).unwrap();
    }
}

fn operation(name: &str, args: Value) -> RpcOperation {
    serde_json::from_value(json!({"op":name,"args":args})).unwrap()
}

fn direct_rpc(actor: &mut Actor, operation: RpcOperation, now: Timestamp) -> ReplyEnvelope {
    let (reply, receive) = std_mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                request_id: uuid::Uuid::new_v4().to_string(),
                operation,
                allow_source_pending: Some(true),
                allow_stale_activity: None,
                reply,
            },
            now,
        )
        .unwrap();
    receive.try_recv().unwrap()
}

async fn rpc(sender: &CommandSender, name: &str, args: Value, flag: Option<bool>) -> ReplyEnvelope {
    let (reply, receive) = std_mpsc::channel();
    let id = uuid::Uuid::new_v4().to_string();
    assert_eq!(
        sender.submit_request(Command::Rpc {
            request_id: id.clone(),
            operation: operation(name, args),
            allow_source_pending: flag,
            allow_stale_activity: None,
            reply
        }),
        QueueResult::Accepted
    );
    let result =
        tokio::task::spawn_blocking(move || receive.recv_timeout(Duration::from_secs(10)).unwrap())
            .await
            .unwrap();
    assert_eq!(result.request_id, id);
    result
}

fn ticket(reply: ReplyEnvelope) -> String {
    assert_eq!(reply.error.unwrap().code, "SOURCE_PROJECTION_PENDING");
    reply.data["ticket"].as_str().unwrap().into()
}

async fn completed(sender: &CommandSender, id: &str) -> ReplyEnvelope {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let reply = rpc(sender, "projection_result", json!({"ticket":id}), None).await;
            if reply
                .error
                .as_ref()
                .is_none_or(|error| error.code != "SOURCE_PROJECTION_PENDING")
            {
                return reply;
            }
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("test watchdog: completion must not be dropped")
}

fn projection(generation: u64) -> SourceProjection {
    SourceProjection {
        generation,
        stamp: None,
        sessions: BTreeMap::from([(
            "a".into(),
            SourceValues {
                title: "saved:a".into(),
                last_activity_at_unix_ms: Some(1234),
            },
        )]),
    }
}

#[tokio::test]
async fn blocked_source_keeps_health_and_pending_polls_responsive_then_finalizes_once() {
    let (mut fixture, reader) = Fixture::new();
    let (sender, shutdown, task) = fixture.start(reader);
    let health = rpc(&sender, "status", json!({}), None).await;
    assert!(health.ok);
    assert_eq!(health.data["capabilities"]["source_projection_v1"], true);
    assert!(
        fixture.calls.try_recv().is_err(),
        "startup must not read history"
    );
    let id = ticket(rpc(&sender, "list_page", json!({"project":null}), Some(true)).await);
    let call = fixture.calls.recv().await.unwrap();
    assert_eq!(call.ids, BTreeSet::from(["a".into()]));
    assert!(!call.cancelled.load(Ordering::Acquire));
    assert!(rpc(&sender, "status", json!({}), None).await.ok);
    assert_eq!(
        ticket(rpc(&sender, "projection_result", json!({"ticket":id}), None).await),
        id
    );
    call.release.send((7, Ok(projection(7)))).unwrap();
    let first = completed(&sender, &id).await;
    assert!(first.ok, "{first:?}");
    assert_eq!(first.data["items"][0]["title"], "saved:a");
    assert_eq!(
        first.data["items"][0]["last_activity_at_unix_ms"].as_i64(),
        Some(1234)
    );
    let second = completed(&sender, &id).await;
    assert_eq!(first.data, second.data);
    assert!(
        fixture.calls.try_recv().is_err(),
        "polling must not replay source work"
    );
    shutdown.send(()).unwrap();
    task.await.unwrap().unwrap();
    assert!(fixture.dropped.load(Ordering::Acquire));
}

#[tokio::test]
async fn legacy_reads_mutations_and_publisher_events_keep_their_old_path_while_source_is_blocked() {
    let (mut fixture, reader) = Fixture::new();
    let (sender, shutdown, task) = fixture.start(reader);
    ticket(rpc(&sender, "list", json!({"project":null}), Some(true)).await);
    let _blocked = fixture.calls.recv().await.unwrap();
    for (name, args) in [
        ("list", json!({"project":null})),
        ("list_page", json!({"project":null})),
        ("match_prefix", json!({"prefix":"a"})),
        ("match_prefix_page", json!({"prefix":"a"})),
        ("list_priority", json!({"project":null,"cwd":null})),
        ("list_priority_page", json!({"project":null,"cwd":null})),
    ] {
        for flag in [None, Some(false)] {
            assert!(rpc(&sender, name, args.clone(), flag).await.ok);
        }
    }
    for (name, args) in [
        ("session_detail", json!({"session_id":"a"})),
        ("set_status", json!({"session_id":"a","status":"reopen"})),
        ("set_priority", json!({"session_id":"a","priority":3})),
        ("prepare_launch", json!({"session_id":"a","cwd":"/p"})),
        ("continue_for_cwd", json!({"cwd":"/p"})),
    ] {
        let reply = rpc(&sender, name, args, Some(true)).await;
        assert!(reply.ok, "{name}: {reply:?}");
    }
    let publisher = serde_json::from_value(json!({
        "v":1,"kind":"event","request_id":uuid::Uuid::new_v4().to_string(),
        "publisher":{"id":"p","generation":"g","seq":1},
        "opencode":{"boot_id":"boot","pid":10,"starttime_ticks":100},
        "kitty":{"boot_id":"boot","pid":20,"starttime_ticks":200},
        "session_id":"a","profile":"personal","cwd":"/p",
        "payload":{"name":"session.status","session_id":"a","payload":{"sessionID":"a","status":{"type":"busy"}}}
    })).unwrap();
    assert_eq!(
        sender.submit_publisher(Command::Publisher(publisher)),
        QueueResult::Accepted
    );
    let health = rpc(&sender, "status", json!({}), None).await;
    assert_eq!(health.data["accepted_messages"], 1);
    assert_eq!(
        rpc(&sender, "session_detail", json!({"session_id":"a"}), None)
            .await
            .data["priority"],
        3
    );
    assert!(fixture.calls.try_recv().is_err());
    shutdown.send(()).unwrap();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn expiry_cancels_the_active_job_skips_queued_jobs_and_releases_admission() {
    let (mut fixture, reader) = Fixture::new();
    let (sender, shutdown, task) = fixture.start(reader);
    let first = ticket(rpc(&sender, "list", json!({}), Some(true)).await);
    let active = fixture.calls.recv().await.unwrap();
    for _ in 0..3 {
        ticket(rpc(&sender, "list", json!({}), Some(true)).await);
    }
    assert_eq!(
        rpc(&sender, "list", json!({}), Some(true))
            .await
            .error
            .unwrap()
            .code,
        "QUEUE_FULL"
    );
    fixture.now.store(70, Ordering::Release);
    assert_eq!(sender.submit_request(Command::Tick), QueueResult::Accepted);
    assert_eq!(
        rpc(&sender, "projection_result", json!({"ticket":first}), None)
            .await
            .error
            .unwrap()
            .code,
        "SOURCE_PROJECTION_EXPIRED"
    );
    assert!(active.cancelled.load(Ordering::Acquire));
    let fresh = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let reply = rpc(&sender, "list", json!({}), Some(true)).await;
            if reply
                .error
                .as_ref()
                .is_some_and(|error| error.code == "QUEUE_FULL")
            {
                tokio::task::yield_now().await;
                continue;
            }
            break ticket(reply);
        }
    })
    .await
    .unwrap();
    let call = fixture.calls.recv().await.unwrap();
    assert!(
        !call.cancelled.load(Ordering::Acquire),
        "expired queued jobs must never enter the reader"
    );
    call.release.send((1, Ok(projection(1)))).unwrap();
    assert!(completed(&sender, &fresh).await.ok);
    assert!(fixture.calls.try_recv().is_err());
    shutdown.send(()).unwrap();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn shutdown_cancels_blocked_work_and_joins_even_with_a_full_control_queue() {
    let (mut fixture, reader) = Fixture::new();
    let (sender, shutdown, task) = fixture.start(reader);
    ticket(rpc(&sender, "list", json!({}), Some(true)).await);
    let call = fixture.calls.recv().await.unwrap();
    for _ in 0..3 {
        ticket(rpc(&sender, "list", json!({}), Some(true)).await);
    }
    for _ in 0..ACTOR_QUEUE_CAPACITY {
        assert_eq!(sender.submit_request(Command::Tick), QueueResult::Accepted);
    }
    assert_eq!(sender.submit_request(Command::Tick), QueueResult::QueueFull);
    shutdown.send(()).unwrap();
    task.await.unwrap().unwrap();
    assert!(call.cancelled.load(Ordering::Acquire));
    assert!(
        fixture.dropped.load(Ordering::Acquire),
        "shutdown must join, not detach"
    );
    assert!(fixture.calls.try_recv().is_err());
}

#[tokio::test]
async fn closing_control_senders_or_aborting_the_runner_also_joins_the_reader() {
    for abort in [false, true] {
        let (mut fixture, reader) = Fixture::new();
        let (sender, _shutdown, task) = fixture.start(reader);
        ticket(rpc(&sender, "list", json!({}), Some(true)).await);
        let call = fixture.calls.recv().await.unwrap();
        if abort {
            task.abort();
        } else {
            drop(sender);
        }
        let result = task.await;
        if abort {
            assert!(result.unwrap_err().is_cancelled());
        } else {
            result.unwrap().unwrap();
        }
        assert!(call.cancelled.load(Ordering::Acquire));
        assert!(fixture.dropped.load(Ordering::Acquire));
    }
}

#[tokio::test]
async fn fatal_actor_errors_cancel_and_join_instead_of_leaving_source_work_running() {
    let (mut fixture, reader) = Fixture::new();
    let (sender, _shutdown, task) = fixture.start(reader);
    ticket(rpc(&sender, "list", json!({}), Some(true)).await);
    let call = fixture.calls.recv().await.unwrap();
    let invalid = serde_json::from_value(json!({
        "v":1,"kind":"goodbye","request_id":uuid::Uuid::new_v4().to_string(),
        "publisher":{"id":"p","generation":"g","seq":1},
        "opencode":{"boot_id":"boot","pid":10,"starttime_ticks":100},
        "kitty":null,"session_id":"a","profile":"personal","cwd":"/p","payload":{}
    }))
    .unwrap();
    assert_eq!(
        sender.submit_publisher(Command::Publisher(invalid)),
        QueueResult::Accepted
    );
    assert!(matches!(task.await.unwrap(), Err(ServiceError::Actor(_))));
    assert!(call.cancelled.load(Ordering::Acquire));
    assert!(fixture.dropped.load(Ordering::Acquire));
}

#[tokio::test]
async fn missing_source_is_not_opened_at_startup_and_explicit_reads_fail_per_job() {
    let (fixture, unused) = Fixture::new();
    drop(unused);
    let source = fixture.path.join("missing-source.db");
    let (sender, shutdown, task) = fixture.start(Box::new(CachedSourceReader::new(source.clone())));
    assert!(rpc(&sender, "status", json!({}), None).await.ok);
    for _ in 0..2 {
        let id = ticket(rpc(&sender, "list", json!({}), Some(true)).await);
        assert_eq!(
            completed(&sender, &id).await.error.unwrap().code,
            "TITLE_SOURCE_UNAVAILABLE"
        );
        assert!(rpc(&sender, "status", json!({}), None).await.ok);
    }
    assert!(!source.exists());
    shutdown.send(()).unwrap();
    task.await.unwrap().unwrap();
}

#[tokio::test]
async fn reliable_completions_survive_control_pressure_and_publish_generation_even_on_failure() {
    let (mut fixture, reader) = Fixture::new();
    // Keep the join guard alive until after the actor and control receiver, including on panic.
    let mut worker;
    let (sender, mut receive) = command_channel();
    let mut actor;
    let mut store = Store::in_memory(0).unwrap();
    store.ensure_session("a", 1).unwrap();
    (actor, worker) =
        spawn_source_worker(Actor::new(store, "worker-test"), &sender, reader).unwrap();
    let now = FakeClock(Arc::clone(&fixture.now)).now();
    let direct = |actor: &mut Actor, operation| direct_rpc(actor, operation, now);
    for _ in 0..ACTOR_QUEUE_CAPACITY {
        assert_eq!(sender.submit_request(Command::Tick), QueueResult::Accepted);
    }
    let first = ticket(direct(&mut actor, operation("list", json!({}))));
    let call = fixture.calls.recv().await.unwrap();
    call.release.send((7, Ok(projection(7)))).unwrap();
    worker.blocked.notified().await;
    for _ in 0..ACTOR_QUEUE_CAPACITY {
        assert!(matches!(receive.recv().await.unwrap(), Command::Tick));
    }
    let command = tokio::time::timeout(Duration::from_secs(10), receive.recv())
        .await
        .unwrap()
        .unwrap();
    actor.handle(command, now).unwrap();
    let poll = |id: &str| operation("projection_result", json!({"ticket":id}));
    let reply = direct(&mut actor, poll(&first));
    assert!(
        reply.ok,
        "generation must be published before the successful completion: {reply:?}"
    );
    assert_eq!(reply.data[0]["last_activity_at_unix_ms"], 1234);
    assert!(receive.try_recv().is_err(), "deliver each job exactly once");

    let stale = ticket(direct(&mut actor, operation("list", json!({}))));
    let call = fixture.calls.recv().await.unwrap();
    let failed = ticket(direct(&mut actor, operation("list", json!({}))));
    call.release.send((8, Ok(projection(8)))).unwrap();
    let call = fixture.calls.recv().await.unwrap();
    call.release
        .send((9, Err(SourceError::Unavailable)))
        .unwrap();
    let stale_command = receive.recv().await.unwrap();
    let failed_command = receive.recv().await.unwrap();
    actor.handle(stale_command, now).unwrap();
    actor.handle(failed_command, now).unwrap();
    for id in [stale, failed] {
        assert_eq!(
            direct(&mut actor, poll(&id)).error.unwrap().code,
            "TITLE_SOURCE_UNAVAILABLE"
        );
    }
    let recovered = ticket(direct(&mut actor, operation("list", json!({}))));
    let call = fixture.calls.recv().await.unwrap();
    call.release.send((10, Ok(projection(10)))).unwrap();
    let command = receive.recv().await.unwrap();
    let Command::SourceProjectionFinished { ref lease, .. } = command else {
        panic!("completion required")
    };
    let leases = Arc::clone(lease.semaphore());
    actor.handle(command, now).unwrap();
    assert!(direct(&mut actor, poll(&recovered)).ok);
    assert_eq!(leases.available_permits(), 4);
    ticket(direct(&mut actor, operation("list", json!({}))));
    let call = fixture.calls.recv().await.unwrap();
    receive.close();
    call.release.send((10, Ok(projection(10)))).unwrap();
    worker.join().unwrap();
    assert_eq!(
        leases.available_permits(),
        4,
        "failed delivery must release its map and lease"
    );
    actor.cancel_source_projections();
    drop(actor);
    drop(receive);
    assert!(fixture.dropped.load(Ordering::Acquire));
}

#[test]
fn dequeued_and_cancelled_jobs_hold_leases_but_disposal_and_failed_capture_release_them() {
    let (sender, mut jobs) = mpsc::channel(4);
    let mut actor = Actor::new(Store::in_memory(0).unwrap(), "leases")
        .with_source_projection_worker(sender, Arc::new(AtomicU64::new(1)));
    let now = Timestamp {
        monotonic_seconds: 0,
        unix_ms: 0,
    };
    let mut held = Vec::new();
    for _ in 0..4 {
        ticket(direct_rpc(&mut actor, operation("list", json!({})), now));
        held.push(jobs.try_recv().unwrap());
    }
    let leases = Arc::clone(held[0].1.semaphore());
    actor.cancel_source_projections();
    assert_eq!(leases.available_permits(), 0);
    assert!(held
        .iter()
        .all(|(job, _)| job.cancelled.load(Ordering::Acquire)));
    let invalid = operation("list_page", json!({"limit":0}));
    assert_eq!(
        direct_rpc(&mut actor, invalid.clone(), now)
            .error
            .unwrap()
            .code,
        "QUEUE_FULL"
    );
    drop(held.pop());
    assert_eq!(
        direct_rpc(&mut actor, invalid, now).error.unwrap().code,
        "INVALID_ARGUMENT"
    );
    assert_eq!(leases.available_permits(), 1);
    ticket(direct_rpc(&mut actor, operation("list", json!({})), now));
    assert_eq!(leases.available_permits(), 0);
    drop(jobs);
    assert_eq!(leases.available_permits(), 1);
    drop(held);
    assert_eq!(leases.available_permits(), 4);
}

#[tokio::test]
async fn expired_tickets_do_not_release_uncollected_maps_until_consumed_or_dropped() {
    let (mut fixture, reader) = Fixture::new();
    let mut worker;
    let (sender, mut receive) = command_channel();
    let mut actor;
    let mut store = Store::in_memory(0).unwrap();
    store.ensure_session("a", 1).unwrap();
    (actor, worker) =
        spawn_source_worker(Actor::new(store, "lease-test"), &sender, reader).unwrap();
    let clock = FakeClock(Arc::clone(&fixture.now));
    for _ in 0..4 {
        ticket(direct_rpc(
            &mut actor,
            operation("list", json!({})),
            clock.now(),
        ));
        let call = fixture.calls.recv().await.unwrap();
        call.release.send((1, Ok(projection(1)))).unwrap();
    }
    tokio::time::timeout(Duration::from_secs(10), async {
        while receive.len() != 4 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    fixture.now.store(70, Ordering::Release);
    actor.handle(Command::Tick, clock.now()).unwrap();
    for consume in [true, false] {
        assert_eq!(
            direct_rpc(&mut actor, operation("list", json!({})), clock.now())
                .error
                .unwrap()
                .code,
            "QUEUE_FULL"
        );
        assert_eq!(receive.len(), 4, "all four old maps remain uncollected");
        let command = receive.try_recv().unwrap();
        if consume {
            actor.handle(command, clock.now()).unwrap();
        } else {
            drop(command);
        }
        ticket(direct_rpc(
            &mut actor,
            operation("list", json!({})),
            clock.now(),
        ));
        assert_eq!(
            direct_rpc(&mut actor, operation("list", json!({})), clock.now())
                .error
                .unwrap()
                .code,
            "QUEUE_FULL"
        );
        let call = fixture.calls.recv().await.unwrap();
        call.release.send((1, Ok(projection(1)))).unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            while receive.len() != 4 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    }
    actor.cancel_source_projections();
    drop(actor);
    drop(receive);
    worker.join().unwrap();
    assert!(fixture.dropped.load(Ordering::Acquire));
}

#[tokio::test]
async fn shutdown_and_abort_join_a_worker_already_blocked_delivering_completion() {
    for abort in [false, true] {
        let (mut fixture, reader) = Fixture::new();
        let worker;
        let (sender, receive) = command_channel();
        let mut actor;
        (actor, worker) = spawn_source_worker(
            Actor::new(Store::in_memory(0).unwrap(), "blocked-send"),
            &sender,
            reader,
        )
        .unwrap();
        let clock = FakeClock(Arc::clone(&fixture.now));
        for _ in 0..4 {
            ticket(direct_rpc(
                &mut actor,
                operation("list", json!({})),
                clock.now(),
            ));
        }
        let call = fixture.calls.recv().await.unwrap();
        for _ in 0..ACTOR_QUEUE_CAPACITY {
            assert_eq!(sender.submit_request(Command::Tick), QueueResult::Accepted);
        }
        call.release.send((1, Ok(projection(1)))).unwrap();
        // This notification is emitted only after the actual send future returns Pending.
        worker.blocked.notified().await;
        assert_eq!(receive.len(), ACTOR_QUEUE_CAPACITY);
        let (start, started) = oneshot::channel();
        let (ready, armed) = oneshot::channel();
        let (shutdown, stopped) = oneshot::channel();
        let path = fixture.path.join("snapshot.json");
        let task = tokio::spawn(async move {
            let mut worker = worker;
            let result = async move {
                ready.send(()).unwrap();
                let _ = started.await;
                super::run_until_shutdown(actor, receive, &clock, &path, async {
                    let _ = stopped.await;
                })
                .await
            }
            .await;
            worker.join()?;
            result
        });
        armed.await.unwrap();
        if abort {
            task.abort();
        } else {
            shutdown.send(()).unwrap();
            start.send(()).unwrap();
        }
        let result = task.await;
        if abort {
            assert!(result.unwrap_err().is_cancelled());
        } else {
            result.unwrap().unwrap();
        }
        assert!(
            fixture.dropped.load(Ordering::Acquire),
            "join must finish despite a blocked sender"
        );
        assert!(call.cancelled.load(Ordering::Acquire));
        while let Ok(call) = fixture.calls.try_recv() {
            assert!(call.cancelled.load(Ordering::Acquire));
        }
        assert_eq!(sender.submit_request(Command::Tick), QueueResult::QueueFull);
    }
}
