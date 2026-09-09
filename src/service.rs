use std::{
    future::Future,
    io,
    path::Path,
    process::Command as ProcessCommand,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc as std_mpsc, Arc,
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use tokio::{
    sync::mpsc::{self, error::TrySendError, Receiver, Sender},
    time::MissedTickBehavior,
};

use crate::{
    actor::{
        Actor, ActorError, Command, LeasedSourceJob, OpenCodeSessionTitleResolver, RuntimeMetrics,
        Timestamp,
    },
    collectors::{
        proc::{AdapterError, LinuxProc},
        CollectorOutcome, CommandOutput, CommandRunner, LivenessCollector,
    },
    config::{fresh_generation, Config},
    import::read_parent_snapshot,
    ipc::{IpcConfig, IpcServer},
    rpc::{ReplyEnvelope, RpcRequest},
    snapshot::write_atomic,
    source::{CachedSourceReader, SourceReader},
    store::{Store, StoreError},
};

pub const ACTOR_QUEUE_CAPACITY: usize = 1_024;
const SOURCE_QUEUE_CAPACITY: usize = 4;
const RPC_RESPONSE_DEADLINE: Duration = Duration::from_secs(2);
const SNAPSHOT_RETRY_SECONDS: [u64; 3] = [1, 2, 5];
const SNAPSHOT_RETRY_SUSTAINED_SECONDS: u64 = 60;

#[cfg(test)]
#[path = "../tests/service/worker.rs"]
mod worker_tests;

pub trait SnapshotWriter {
    fn write(&mut self, path: &Path, snapshot: &crate::snapshot::Snapshot) -> io::Result<()>;
}

pub struct AtomicSnapshotWriter;

impl SnapshotWriter for AtomicSnapshotWriter {
    fn write(&mut self, path: &Path, snapshot: &crate::snapshot::Snapshot) -> io::Result<()> {
        write_atomic(path, snapshot)
    }
}

#[derive(Clone, Debug, Default, Eq, PartialEq)]
pub struct SnapshotRetryState {
    consecutive_failures: u64,
    next_attempt_at: Option<u64>,
}

impl SnapshotRetryState {
    pub fn should_attempt(&self, now: u64) -> bool {
        self.next_attempt_at.is_none_or(|next| now >= next)
    }

    pub fn record_failure(&mut self, now: u64) {
        let delay = SNAPSHOT_RETRY_SECONDS
            .get(self.consecutive_failures as usize)
            .copied()
            .unwrap_or(SNAPSHOT_RETRY_SUSTAINED_SECONDS);
        self.consecutive_failures = self.consecutive_failures.saturating_add(1);
        self.next_attempt_at = Some(now.saturating_add(delay));
    }

    pub fn record_success(&mut self) {
        self.consecutive_failures = 0;
        self.next_attempt_at = None;
    }

    pub fn next_attempt_at(&self) -> Option<u64> {
        self.next_attempt_at
    }
}

pub struct SnapshotPublisher<W> {
    writer: W,
    metrics: RuntimeMetrics,
    retry: SnapshotRetryState,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SnapshotPublishOutcome {
    Published,
    Deferred,
    Failed,
}

impl<W> SnapshotPublisher<W>
where
    W: SnapshotWriter,
{
    pub fn new(writer: W, metrics: RuntimeMetrics) -> Self {
        Self {
            writer,
            metrics,
            retry: SnapshotRetryState::default(),
        }
    }

    pub fn publish(
        &mut self,
        path: &Path,
        snapshot: &crate::snapshot::Snapshot,
        now: u64,
    ) -> SnapshotPublishOutcome {
        if !self.retry.should_attempt(now) {
            return SnapshotPublishOutcome::Deferred;
        }
        match self.writer.write(path, snapshot) {
            Ok(()) => {
                self.retry.record_success();
                self.metrics.record_snapshot_success();
                SnapshotPublishOutcome::Published
            }
            Err(_) => {
                self.retry.record_failure(now);
                self.metrics.record_snapshot_failure();
                SnapshotPublishOutcome::Failed
            }
        }
    }

    pub fn retry_state(&self) -> &SnapshotRetryState {
        &self.retry
    }
}

#[derive(Clone)]
pub struct CommandSender {
    sender: Sender<Command>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum QueueResult {
    Accepted,
    Dropped,
    QueueFull,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ReconciliationRequest {
    pub full: bool,
    pub liveness: bool,
}

#[derive(Default)]
pub struct ReconciliationSchedule {
    last_tick: Option<u64>,
    last_liveness: Option<u64>,
}

impl ReconciliationSchedule {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn due(&mut self, now: u64) -> ReconciliationRequest {
        let full = self
            .last_tick
            .is_none_or(|last_tick| now.saturating_sub(last_tick) > 2);
        let liveness = full
            || self
                .last_liveness
                .is_none_or(|last_liveness| now.saturating_sub(last_liveness) >= 1);
        self.last_tick = Some(now);
        if liveness {
            self.last_liveness = Some(now);
        }
        ReconciliationRequest { full, liveness }
    }
}

pub fn command_channel() -> (CommandSender, Receiver<Command>) {
    let (sender, receiver) = mpsc::channel(ACTOR_QUEUE_CAPACITY);
    (CommandSender { sender }, receiver)
}

impl CommandSender {
    pub fn submit_publisher(&self, command: Command) -> QueueResult {
        match self.sender.try_send(command) {
            Ok(()) => QueueResult::Accepted,
            Err(TrySendError::Full(_)) | Err(TrySendError::Closed(_)) => QueueResult::Dropped,
        }
    }

    pub fn submit_publisher_observed(
        &self,
        command: Command,
        metrics: &RuntimeMetrics,
    ) -> QueueResult {
        let result = self.submit_publisher(command);
        if result == QueueResult::Dropped {
            metrics.record_bridge_drop();
        }
        result
    }

    pub fn submit_request(&self, command: Command) -> QueueResult {
        match self.sender.try_send(command) {
            Ok(()) => QueueResult::Accepted,
            Err(TrySendError::Full(_)) | Err(TrySendError::Closed(_)) => QueueResult::QueueFull,
        }
    }
}

pub trait Clock {
    fn now(&self) -> Timestamp;
}

pub trait LivenessSource: Clone + Send + 'static {
    fn collect(
        &self,
        binding: &crate::domain::BindingId,
    ) -> CollectorOutcome<crate::domain::Location>;
}

#[derive(Clone, Copy)]
struct NoopLivenessSource;

impl LivenessSource for NoopLivenessSource {
    fn collect(
        &self,
        _binding: &crate::domain::BindingId,
    ) -> CollectorOutcome<crate::domain::Location> {
        CollectorOutcome::TransientError
    }
}

#[derive(Clone, Copy)]
struct SystemLivenessSource;

impl LivenessSource for SystemLivenessSource {
    fn collect(
        &self,
        binding: &crate::domain::BindingId,
    ) -> CollectorOutcome<crate::domain::Location> {
        let proc = LinuxProc;
        let runner = SystemCommandRunner;
        LivenessCollector::new(&proc, &runner).collect(binding)
    }
}

struct SystemCommandRunner;

impl CommandRunner for SystemCommandRunner {
    fn run(&self, program: &str, args: &[String]) -> Result<CommandOutput, AdapterError> {
        run_with_desktop_environment(
            program,
            |name| std::env::var_os(name),
            || {
                let output = ProcessCommand::new(program)
                    .args(args)
                    .output()
                    .map_err(|error| {
                        if error.kind() == io::ErrorKind::NotFound {
                            AdapterError::Missing
                        } else {
                            AdapterError::Unavailable
                        }
                    })?;
                Ok(CommandOutput {
                    status: output.status.code(),
                    stdout: String::from_utf8(output.stdout)
                        .map_err(|_| AdapterError::Unavailable)?,
                    stderr: String::from_utf8(output.stderr)
                        .map_err(|_| AdapterError::Unavailable)?,
                })
            },
        )
    }
}

fn run_with_desktop_environment<T>(
    program: &str,
    environment: impl Fn(&str) -> Option<std::ffi::OsString>,
    command: impl FnOnce() -> Result<T, AdapterError>,
) -> Result<T, AdapterError> {
    if !has_required_desktop_environment(program, environment) {
        return Err(AdapterError::Unavailable);
    }
    command()
}

fn has_required_desktop_environment(
    program: &str,
    environment: impl Fn(&str) -> Option<std::ffi::OsString>,
) -> bool {
    let present = |name| environment(name).is_some_and(|value| !value.is_empty());
    match program {
        "xdotool" => present("DISPLAY"),
        "i3-msg" => present("I3SOCK") || present("DISPLAY"),
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::{has_required_desktop_environment, run_with_desktop_environment};
    use crate::collectors::proc::AdapterError;
    use std::cell::Cell;

    #[test]
    fn desktop_collectors_require_only_the_environment_their_command_uses() {
        assert!(has_required_desktop_environment(
            "xdotool",
            |name| match name {
                "DISPLAY" => Some(":0".into()),
                _ => None,
            }
        ));
        assert!(has_required_desktop_environment(
            "xdotool",
            |name| match name {
                "DISPLAY" => Some(":0".into()),
                "XAUTHORITY" => Some("/tmp/xauthority".into()),
                _ => None,
            }
        ));
        assert!(has_required_desktop_environment(
            "i3-msg",
            |name| match name {
                "DISPLAY" => Some(":0".into()),
                _ => None,
            }
        ));
        assert!(has_required_desktop_environment(
            "i3-msg",
            |name| match name {
                "I3SOCK" => Some("/tmp/i3.sock".into()),
                _ => None,
            }
        ));
    }

    #[test]
    fn desktop_preflight_rejects_missing_discovery_variables_without_invoking_the_command() {
        for program in ["xdotool", "i3-msg"] {
            let invoked = Cell::new(false);

            assert_eq!(
                run_with_desktop_environment(
                    program,
                    |_| None,
                    || {
                        invoked.set(true);
                        Ok(())
                    },
                ),
                Err(AdapterError::Unavailable),
            );
            assert!(!invoked.get(), "{program} must not be invoked");
        }
    }
}

pub struct SystemClock {
    started: Instant,
}

impl SystemClock {
    pub fn new() -> Self {
        Self {
            started: Instant::now(),
        }
    }
}

impl Default for SystemClock {
    fn default() -> Self {
        Self::new()
    }
}

impl Clock for SystemClock {
    fn now(&self) -> Timestamp {
        Timestamp {
            monotonic_seconds: self.started.elapsed().as_secs(),
            unix_ms: SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap_or_default()
                .as_millis()
                .try_into()
                .unwrap_or(i64::MAX),
        }
    }
}

pub async fn run_until_shutdown<C, F>(
    actor: Actor,
    receiver: Receiver<Command>,
    clock: &C,
    snapshot_path: &Path,
    shutdown: F,
) -> Result<(), ServiceError>
where
    C: Clock,
    F: Future<Output = ()>,
{
    let mut actor = run_until_shutdown_with_liveness(
        actor,
        receiver,
        clock,
        snapshot_path,
        NoopLivenessSource,
        shutdown,
    )
    .await?;
    let mut snapshots = SnapshotPublisher::new(AtomicSnapshotWriter, actor.metrics());
    write_snapshot(&mut actor, &mut snapshots, snapshot_path, clock.now())
}

pub async fn run_until_shutdown_with_source_reader<C, F>(
    actor: Actor,
    sender: CommandSender,
    receiver: Receiver<Command>,
    clock: &C,
    snapshot_path: &Path,
    reader: Box<dyn SourceReader>,
    shutdown: F,
) -> Result<(), ServiceError>
where
    C: Clock,
    F: Future<Output = ()>,
{
    let (actor, mut worker) = spawn_source_worker(actor, &sender, reader)?;
    drop(sender);
    let result = run_until_shutdown(actor, receiver, clock, snapshot_path, shutdown).await;
    worker.join()?;
    result
}

struct SourceWorker {
    thread: Option<thread::JoinHandle<()>>,
    #[cfg(test)]
    blocked: Arc<tokio::sync::Notify>,
}

impl SourceWorker {
    fn join(&mut self) -> Result<(), ServiceError> {
        if let Some(worker) = self.thread.take() {
            worker
                .join()
                .map_err(|_| ServiceError::Worker(io::Error::other("source worker panicked")))?;
        }
        Ok(())
    }
}

impl Drop for SourceWorker {
    fn drop(&mut self) {
        // The actor and its control receiver are dropped before this guard, also on cancellation.
        let _ = self.join();
    }
}

fn spawn_source_worker(
    actor: Actor,
    sender: &CommandSender,
    mut reader: Box<dyn SourceReader>,
) -> Result<(Actor, SourceWorker), ServiceError> {
    let (jobs, mut receive) = mpsc::channel::<LeasedSourceJob>(SOURCE_QUEUE_CAPACITY);
    let generation = Arc::new(AtomicU64::new(0));
    let actor = actor.with_source_projection_worker(jobs, Arc::clone(&generation));
    // An idle or busy source reader must not keep the actor's control channel alive.
    let control = sender.sender.downgrade();
    let runtime = tokio::runtime::Handle::current();
    #[cfg(test)]
    let blocked = Arc::new(tokio::sync::Notify::new());
    #[cfg(test)]
    let notify_blocked = Arc::clone(&blocked);
    let worker = thread::Builder::new()
        .name("source-projection".into())
        .spawn(move || {
            while let Some((job, lease)) = receive.blocking_recv() {
                if job.cancelled.load(Ordering::Acquire) {
                    continue;
                }
                let result = reader.resolve(&job.session_ids, Arc::clone(&job.cancelled));
                generation.store(reader.generation(), Ordering::Release);
                let Some(control) = control.upgrade() else {
                    break;
                };
                let send = control.send(Command::SourceProjectionFinished {
                    ticket: job.ticket,
                    result,
                    lease,
                    cancelled: job.cancelled,
                });
                #[cfg(test)]
                let mut send = std::pin::pin!(send);
                #[cfg(test)]
                let send = std::future::poll_fn(|cx| {
                    let result = send.as_mut().poll(cx);
                    if result.is_pending() {
                        notify_blocked.notify_one();
                    }
                    result
                });
                // Synchronously await reliable delivery on the worker, never on the actor.
                if runtime.block_on(send).is_err() {
                    break;
                }
            }
        })
        .map_err(ServiceError::Startup)?;
    Ok((
        actor,
        SourceWorker {
            thread: Some(worker),
            #[cfg(test)]
            blocked,
        },
    ))
}

async fn run_until_shutdown_with_liveness<C, L, F>(
    mut actor: Actor,
    mut receiver: Receiver<Command>,
    clock: &C,
    snapshot_path: &Path,
    liveness: L,
    shutdown: F,
) -> Result<Actor, ServiceError>
where
    C: Clock,
    L: LivenessSource,
    F: Future<Output = ()>,
{
    let mut schedule = ReconciliationSchedule::new();
    let mut snapshots = SnapshotPublisher::new(AtomicSnapshotWriter, actor.metrics());
    let initial = clock.now();
    reconcile_due(
        &mut actor,
        liveness.clone(),
        schedule.due(initial.monotonic_seconds),
        initial,
    )
    .await?;
    write_snapshot(&mut actor, &mut snapshots, snapshot_path, initial)?;

    let mut tick = tokio::time::interval(Duration::from_secs(1));
    tick.set_missed_tick_behavior(MissedTickBehavior::Skip);
    tokio::pin!(shutdown);
    loop {
        tokio::select! {
            _ = &mut shutdown => break,
            command = receiver.recv() => match command {
                Some(command) => {
                    let now = clock.now();
                    match actor.handle(command, now) {
                        Ok(()) | Err(ActorError::StaleSource) => {}
                        Err(error) => return Err(ServiceError::Actor(error)),
                    }
                    write_snapshot(&mut actor, &mut snapshots, snapshot_path, now)?;
                }
                None => break,
            },
            _ = tick.tick() => {
                let now = clock.now();
                let due = schedule.due(now.monotonic_seconds);
                reconcile_due(&mut actor, liveness.clone(), due, now).await?;
                write_snapshot(&mut actor, &mut snapshots, snapshot_path, now)?;
            },
        }
    }
    actor.cancel_source_projections();
    Ok(actor)
}

pub async fn reconcile_due<L>(
    actor: &mut Actor,
    liveness: L,
    due: ReconciliationRequest,
    now: Timestamp,
) -> Result<(), ServiceError>
where
    L: LivenessSource,
{
    if due.liveness {
        reconcile_liveness(actor, liveness, now).await?;
    }
    actor
        .handle(Command::Tick, now)
        .map_err(ServiceError::Actor)?;
    Ok(())
}

pub async fn reconcile_liveness<L>(
    actor: &mut Actor,
    source: L,
    now: Timestamp,
) -> Result<(), ServiceError>
where
    L: LivenessSource,
{
    let bindings = actor.liveness_candidates();
    let reports = tokio::task::spawn_blocking(move || {
        bindings
            .into_iter()
            .map(|binding| {
                let report = source.collect(&binding);
                (binding, report)
            })
            .collect::<Vec<_>>()
    })
    .await
    .map_err(ServiceError::Task)?;
    for (binding, outcome) in reports {
        actor
            .handle(Command::Liveness { binding, outcome }, now)
            .map_err(ServiceError::Actor)?;
    }
    Ok(())
}

pub async fn run_daemon_until_shutdown<F>(config: Config, shutdown: F) -> Result<(), ServiceError>
where
    F: Future<Output = ()>,
{
    run_daemon_until_shutdown_with_liveness(config, SystemLivenessSource, shutdown).await
}

pub async fn run_daemon_until_shutdown_with_liveness<L, F>(
    config: Config,
    liveness: L,
    shutdown: F,
) -> Result<(), ServiceError>
where
    L: LivenessSource,
    F: Future<Output = ()>,
{
    if let Some(parent) = config.data_path.parent() {
        std::fs::create_dir_all(parent).map_err(ServiceError::Startup)?;
    }
    let clock = SystemClock::new();
    let metrics = RuntimeMetrics::default();
    let opencode_path = std::env::var_os("SESSION_RECONCILER_OPENCODE_DATA_PATH")
        .map(std::path::PathBuf::from)
        .or_else(|| {
            config
                .data_path
                .parent()
                .map(|parent| parent.join("opencode.db"))
        });
    let store = if Store::requires_parent_repair(&config.data_path).map_err(ServiceError::Store)? {
        let opencode_path = opencode_path.as_ref().ok_or_else(|| {
            ServiceError::Import(crate::import::ImportError::OpenCode(
                crate::import::OpenCodeSourceError::MissingDataHome,
            ))
        })?;
        let parent_snapshot = read_parent_snapshot(opencode_path)
            .map_err(|error| ServiceError::Import(crate::import::ImportError::OpenCode(error)))?;
        Store::open_with_parent_snapshot(&config.data_path, clock.now().unix_ms, &parent_snapshot)
            .map_err(ServiceError::Store)?
    } else {
        Store::open(&config.data_path, clock.now().unix_ms).map_err(ServiceError::Store)?
    };
    let opencode_path = opencode_path.ok_or_else(|| {
        ServiceError::Import(crate::import::ImportError::OpenCode(
            crate::import::OpenCodeSourceError::MissingDataHome,
        ))
    })?;
    let actor = Actor::restore_with_metrics_and_title_resolver(
        store,
        fresh_generation(),
        metrics.clone(),
        OpenCodeSessionTitleResolver::new(opencode_path.clone()),
    )
    .map_err(ServiceError::Actor)?;
    let (sender, receiver) = command_channel();
    let ipc = IpcServer::bind(IpcConfig::for_runtime(&config.runtime_dir))
        .map_err(ServiceError::Listener)?;
    ipc.set_nonblocking(true).map_err(ServiceError::Listener)?;
    let (actor, mut worker) = spawn_source_worker(
        actor,
        &sender,
        Box::new(CachedSourceReader::new(opencode_path)),
    )?;
    let running = Arc::new(AtomicBool::new(true));
    let bridge = spawn_publisher_bridge(ipc, sender, Arc::clone(&running), metrics.clone());
    let result = run_until_shutdown_with_liveness(
        actor,
        receiver,
        &clock,
        &config.snapshot_path,
        liveness,
        shutdown,
    )
    .await;
    let result = match result {
        Ok(mut actor) => {
            finish_bridge(running, bridge)?;
            let mut snapshots = SnapshotPublisher::new(AtomicSnapshotWriter, metrics);
            write_snapshot(
                &mut actor,
                &mut snapshots,
                &config.snapshot_path,
                clock.now(),
            )
        }
        Err(error) => {
            finish_bridge(running, bridge)?;
            Err(error)
        }
    };
    worker.join()?;
    result
}

#[cfg(unix)]
pub async fn run_daemon(config: Config) -> Result<(), ServiceError> {
    let mut terminate = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        .map_err(ServiceError::Signal)?;
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())
        .map_err(ServiceError::Signal)?;
    run_daemon_until_shutdown(config, async move {
        tokio::select! {
            _ = terminate.recv() => {},
            _ = interrupt.recv() => {},
        }
    })
    .await
}

#[cfg(not(unix))]
pub async fn run_daemon(config: Config) -> Result<(), ServiceError> {
    run_daemon_until_shutdown(config, std::future::pending()).await
}

fn spawn_publisher_bridge(
    ipc: IpcServer,
    sender: CommandSender,
    running: Arc<AtomicBool>,
    metrics: RuntimeMetrics,
) -> thread::JoinHandle<io::Result<IpcServer>> {
    thread::spawn(move || {
        while running.load(Ordering::Acquire) {
            match ipc.serve_message_with_requests(
                &mut (),
                |message| dispatch_publisher(&sender, &metrics, message),
                |request| dispatch_rpc(&sender, request),
            ) {
                Ok(()) => {
                    metrics.record_ipc_reply_failures(ipc.take_recoverable_reply_failures());
                    metrics.record_invalid_publisher(ipc.take_invalid_publisher_messages());
                }
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(5));
                }
                Err(error) => return Err(error),
            }
        }
        Ok(ipc)
    })
}

pub fn dispatch_publisher(
    sender: &CommandSender,
    metrics: &RuntimeMetrics,
    message: crate::ipc::PublisherEnvelope,
) -> ReplyEnvelope {
    let request_id = message.request_id.clone();
    let _ = sender.submit_publisher_observed(Command::Publisher(message), metrics);
    // This value is never written for publisher traffic; the shared listener
    // uses it only to retain the callback's existing type.
    ReplyEnvelope::accepted(request_id, serde_json::json!({}))
}

fn dispatch_rpc(sender: &CommandSender, request: RpcRequest) -> ReplyEnvelope {
    let request_id = request.request_id.clone();
    let (reply_sender, reply_receiver) = std_mpsc::channel();
    match sender.submit_request(Command::Rpc {
        request_id: request_id.clone(),
        operation: request.operation,
        allow_source_pending: request.allow_source_pending,
        allow_stale_activity: request.allow_stale_activity,
        reply: reply_sender,
    }) {
        QueueResult::Accepted => match reply_receiver.recv_timeout(RPC_RESPONSE_DEADLINE) {
            Ok(reply) => reply,
            Err(std_mpsc::RecvTimeoutError::Timeout | std_mpsc::RecvTimeoutError::Disconnected) => {
                ReplyEnvelope::rejected(
                    request_id,
                    "DAEMON_UNAVAILABLE",
                    "reconciler daemon did not complete the request",
                )
            }
        },
        QueueResult::QueueFull | QueueResult::Dropped => {
            ReplyEnvelope::rejected(request_id, "QUEUE_FULL", "request command queue is full")
        }
    }
}

fn finish_bridge(
    running: Arc<AtomicBool>,
    bridge: thread::JoinHandle<io::Result<IpcServer>>,
) -> Result<(), ServiceError> {
    running.store(false, Ordering::Release);
    let ipc = bridge
        .join()
        .map_err(|_| ServiceError::Bridge(io::Error::other("publisher bridge panicked")))?
        .map_err(ServiceError::Bridge)?;
    ipc.remove_socket().map_err(ServiceError::Listener)?;
    Ok(())
}

fn write_snapshot<W>(
    actor: &mut Actor,
    publisher: &mut SnapshotPublisher<W>,
    snapshot_path: &Path,
    now: Timestamp,
) -> Result<(), ServiceError>
where
    W: SnapshotWriter,
{
    let snapshot = actor.projection(now).map_err(ServiceError::Projection)?;
    let _ = publisher.publish(snapshot_path, &snapshot, now.monotonic_seconds);
    Ok(())
}

#[derive(Debug)]
pub enum ServiceError {
    Startup(std::io::Error),
    Actor(ActorError),
    Projection(ActorError),
    Store(StoreError),
    Import(crate::import::ImportError),
    Listener(std::io::Error),
    Bridge(std::io::Error),
    Worker(std::io::Error),
    Signal(std::io::Error),
    Task(tokio::task::JoinError),
}

impl From<ActorError> for ServiceError {
    fn from(error: ActorError) -> Self {
        Self::Actor(error)
    }
}

impl From<StoreError> for ServiceError {
    fn from(error: StoreError) -> Self {
        Self::Store(error)
    }
}
