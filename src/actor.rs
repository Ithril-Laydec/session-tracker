use std::{
    collections::{BTreeMap, BTreeSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc::Sender,
        Arc,
    },
};

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::sync::{mpsc, OwnedSemaphorePermit, Semaphore};

use crate::{
    activity_hints::ActivityHints,
    collectors::{apply_liveness, CollectorOutcome},
    domain::{
        ActivationResult, BindingId, BindingState, Color, DeadReason, DomainReducer, Location,
        ObservationResult, ProcessIdentity, PublisherSource,
    },
    import::{read_session_rows, read_session_titles},
    ipc::{DetachPayload, DetachReason, GoodbyePayload, PublisherEnvelope, PublisherKind},
    paging::{
        PageFilters, PageOperation, PageRegistry, PageRows, PageSnapshot, PagingError,
        MAX_SNAPSHOTS,
    },
    projection::{ProjectionPage, ProjectionPoll, ProjectionRegistry, SourceJob},
    rpc::{
        paging_v1_capabilities, ReplyEnvelope, RpcOperation, StatusCapabilities, StatusData,
        DEFAULT_PAGE_LIMIT, MAX_PAGE_LIMIT, MAX_REPLY_BYTES, ROOT_BACKFILL_REPAIR_CONFIRMATION,
    },
    snapshot::{Slot, Snapshot},
    source::{read_fast_session_metadata, FastSourceProjection, SourceError, SourceProjection},
    store::{Store, StoreError},
};

const MAX_PENDING_PUBLISHERS: usize = 1_024;

pub type LeasedSourceJob = (SourceJob, OwnedSemaphorePermit);

pub trait SessionTitleResolver: Send {
    fn supports_fast_metadata(&self) -> bool {
        false
    }
    fn resolve_fast_metadata(
        &self,
        _ids: &BTreeSet<String>,
    ) -> Result<FastSourceProjection, TitleResolutionError> {
        Err(TitleResolutionError::Unavailable)
    }
    fn resolve(
        &self,
        session_ids: &BTreeSet<String>,
    ) -> Result<BTreeMap<String, String>, TitleResolutionError>;

    fn resolve_rows(
        &self,
        rows: Vec<crate::rpc::SessionRow>,
    ) -> Result<Vec<crate::rpc::SessionRow>, TitleResolutionError> {
        let ids = rows.iter().map(|row| row.session_id.clone()).collect();
        let titles = self.resolve(&ids)?;
        Ok(rows
            .into_iter()
            .map(|row| row.with_resolved_title(&titles))
            .collect())
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TitleResolutionError {
    Unavailable,
}

/// Production title source backed by OpenCode's authoritative SQLite database.
pub struct OpenCodeSessionTitleResolver {
    path: PathBuf,
}

impl OpenCodeSessionTitleResolver {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }
}

impl SessionTitleResolver for OpenCodeSessionTitleResolver {
    fn supports_fast_metadata(&self) -> bool {
        true
    }
    fn resolve_fast_metadata(
        &self,
        ids: &BTreeSet<String>,
    ) -> Result<FastSourceProjection, TitleResolutionError> {
        read_fast_session_metadata(&self.path, ids).map_err(|_| TitleResolutionError::Unavailable)
    }
    fn resolve(
        &self,
        session_ids: &BTreeSet<String>,
    ) -> Result<BTreeMap<String, String>, TitleResolutionError> {
        read_session_titles(&self.path, session_ids).map_err(|_| TitleResolutionError::Unavailable)
    }

    fn resolve_rows(
        &self,
        mut rows: Vec<crate::rpc::SessionRow>,
    ) -> Result<Vec<crate::rpc::SessionRow>, TitleResolutionError> {
        read_session_rows(&self.path, &mut rows).map_err(|_| TitleResolutionError::Unavailable)?;
        Ok(rows)
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Timestamp {
    pub monotonic_seconds: u64,
    pub unix_ms: i64,
}

#[derive(Clone, Default)]
pub struct RuntimeMetrics {
    inner: Arc<RuntimeMetricsInner>,
}

#[derive(Default)]
struct RuntimeMetricsInner {
    publisher_accepted: AtomicU64,
    publisher_rejected: AtomicU64,
    dropped_invalid_publisher: AtomicU64,
    dropped_messages: AtomicU64,
    collector_failures: AtomicU64,
    ipc_reply_failures: AtomicU64,
    snapshot_failures: AtomicU64,
    snapshot_retry_pending: AtomicBool,
}

impl RuntimeMetrics {
    pub fn record_publisher_accepted(&self) {
        self.inner
            .publisher_accepted
            .fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_publisher_rejected(&self) {
        self.inner
            .publisher_rejected
            .fetch_add(1, Ordering::Relaxed);
    }

    pub fn record_invalid_publisher(&self, count: u64) {
        self.inner
            .dropped_invalid_publisher
            .fetch_add(count, Ordering::Relaxed);
    }

    pub fn publisher_accepted(&self) -> u64 {
        self.inner.publisher_accepted.load(Ordering::Relaxed)
    }

    pub fn publisher_rejected(&self) -> u64 {
        self.inner.publisher_rejected.load(Ordering::Relaxed)
    }

    pub fn dropped_invalid_publisher(&self) -> u64 {
        self.inner.dropped_invalid_publisher.load(Ordering::Relaxed)
    }

    pub fn record_bridge_drop(&self) {
        self.inner.dropped_messages.fetch_add(1, Ordering::Relaxed);
    }

    pub fn dropped_messages(&self) -> u64 {
        self.inner.dropped_messages.load(Ordering::Relaxed)
    }

    pub fn record_collector_failure(&self) {
        self.inner
            .collector_failures
            .fetch_add(1, Ordering::Relaxed);
    }

    pub fn collector_failures(&self) -> u64 {
        self.inner.collector_failures.load(Ordering::Relaxed)
    }

    pub fn record_ipc_reply_failures(&self, failures: u64) {
        self.inner
            .ipc_reply_failures
            .fetch_add(failures, Ordering::Relaxed);
    }

    pub fn record_snapshot_failure(&self) {
        self.inner.snapshot_failures.fetch_add(1, Ordering::Relaxed);
        self.inner
            .snapshot_retry_pending
            .store(true, Ordering::Relaxed);
    }

    pub fn record_snapshot_success(&self) {
        self.inner
            .snapshot_retry_pending
            .store(false, Ordering::Relaxed);
    }

    pub fn ipc_reply_failures(&self) -> u64 {
        self.inner.ipc_reply_failures.load(Ordering::Relaxed)
    }

    pub fn snapshot_failures(&self) -> u64 {
        self.inner.snapshot_failures.load(Ordering::Relaxed)
    }

    pub fn snapshot_retry_pending(&self) -> bool {
        self.inner.snapshot_retry_pending.load(Ordering::Relaxed)
    }
}

pub enum Command {
    Publisher(PublisherEnvelope),
    Liveness {
        binding: BindingId,
        outcome: CollectorOutcome<Location>,
    },
    Tick,
    Rpc {
        request_id: String,
        operation: RpcOperation,
        allow_source_pending: Option<bool>,
        allow_stale_activity: Option<bool>,
        reply: Sender<ReplyEnvelope>,
    },
    SourceProjectionFinished {
        ticket: String,
        result: Result<SourceProjection, SourceError>,
        lease: OwnedSemaphorePermit,
        cancelled: Arc<AtomicBool>,
    },
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct ProjectablePublisher {
    binding: BindingId,
    source: PublisherSource,
}

#[derive(Debug)]
pub enum ActorError {
    InvalidMessage(String),
    StaleSource,
    Store(StoreError),
}

impl From<StoreError> for ActorError {
    fn from(error: StoreError) -> Self {
        Self::Store(error)
    }
}

pub struct Actor {
    store: Store,
    reducer: DomainReducer,
    daemon_generation: String,
    bindings: Vec<BindingId>,
    pending: Vec<PendingAssociation>,
    projectable_publishers: Vec<ProjectablePublisher>,
    dirty_roots: Vec<String>,
    root_slots: BTreeMap<String, (String, Slot)>,
    projection_initialized: bool,
    metrics: RuntimeMetrics,
    paging: PageRegistry,
    title_resolver: Option<Box<dyn SessionTitleResolver>>,
    source_projections: ProjectionRegistry,
    source_worker: Option<(mpsc::Sender<LeasedSourceJob>, Arc<AtomicU64>)>,
    source_in_flight: Arc<Semaphore>,
    activity_hints: ActivityHints,
}

#[derive(Clone)]
struct PendingAssociation {
    binding: BindingId,
    source: PublisherSource,
    profile: String,
    cwd: String,
    durable_state: Option<BindingState>,
    event: Option<PendingEvent>,
}

#[derive(Clone)]
struct PendingEvent {
    payload: crate::ipc::EventPayload,
    sequence: u64,
    received_unix_ms: i64,
}

impl Actor {
    pub fn new(store: Store, daemon_generation: impl Into<String>) -> Self {
        Self::new_with_metrics(store, daemon_generation, RuntimeMetrics::default())
    }

    pub fn new_with_metrics(
        store: Store,
        daemon_generation: impl Into<String>,
        metrics: RuntimeMetrics,
    ) -> Self {
        Self {
            store,
            reducer: DomainReducer::default(),
            daemon_generation: daemon_generation.into(),
            bindings: Vec::new(),
            pending: Vec::new(),
            projectable_publishers: Vec::new(),
            dirty_roots: Vec::new(),
            root_slots: BTreeMap::new(),
            projection_initialized: false,
            metrics,
            paging: PageRegistry::default(),
            title_resolver: None,
            activity_hints: ActivityHints::default(),
            source_projections: ProjectionRegistry::new(),
            source_worker: None,
            source_in_flight: Arc::new(Semaphore::new(MAX_SNAPSHOTS)),
        }
    }

    pub fn new_with_title_resolver<R>(
        store: Store,
        daemon_generation: impl Into<String>,
        title_resolver: R,
    ) -> Self
    where
        R: SessionTitleResolver + 'static,
    {
        Self::new_with_metrics_and_title_resolver(
            store,
            daemon_generation,
            RuntimeMetrics::default(),
            title_resolver,
        )
    }

    pub fn new_with_metrics_and_title_resolver<R>(
        store: Store,
        daemon_generation: impl Into<String>,
        metrics: RuntimeMetrics,
        title_resolver: R,
    ) -> Self
    where
        R: SessionTitleResolver + 'static,
    {
        Self {
            store,
            reducer: DomainReducer::default(),
            daemon_generation: daemon_generation.into(),
            bindings: Vec::new(),
            pending: Vec::new(),
            projectable_publishers: Vec::new(),
            dirty_roots: Vec::new(),
            root_slots: BTreeMap::new(),
            projection_initialized: false,
            metrics,
            paging: PageRegistry::default(),
            title_resolver: Some(Box::new(title_resolver)),
            activity_hints: ActivityHints::default(),
            source_projections: ProjectionRegistry::new(),
            source_worker: None,
            source_in_flight: Arc::new(Semaphore::new(MAX_SNAPSHOTS)),
        }
    }

    pub fn restore(store: Store, daemon_generation: impl Into<String>) -> Result<Self, ActorError> {
        Self::restore_with_metrics(store, daemon_generation, RuntimeMetrics::default())
    }

    pub fn restore_with_metrics(
        store: Store,
        daemon_generation: impl Into<String>,
        metrics: RuntimeMetrics,
    ) -> Result<Self, ActorError> {
        let pending = store
            .recoverable_liveness_associations()?
            .into_iter()
            .map(|association| PendingAssociation {
                binding: association.binding,
                source: association.source,
                profile: association.profile,
                cwd: association.cwd,
                durable_state: Some(association.state),
                event: None,
            })
            .collect();
        Ok(Self {
            store,
            reducer: DomainReducer::default(),
            daemon_generation: daemon_generation.into(),
            bindings: Vec::new(),
            pending,
            projectable_publishers: Vec::new(),
            dirty_roots: Vec::new(),
            root_slots: BTreeMap::new(),
            projection_initialized: false,
            metrics,
            paging: PageRegistry::default(),
            title_resolver: None,
            activity_hints: ActivityHints::default(),
            source_projections: ProjectionRegistry::new(),
            source_worker: None,
            source_in_flight: Arc::new(Semaphore::new(MAX_SNAPSHOTS)),
        })
    }

    pub fn restore_with_metrics_and_title_resolver<R>(
        store: Store,
        daemon_generation: impl Into<String>,
        metrics: RuntimeMetrics,
        title_resolver: R,
    ) -> Result<Self, ActorError>
    where
        R: SessionTitleResolver + 'static,
    {
        let mut actor = Self::restore_with_metrics(store, daemon_generation, metrics)?;
        actor.title_resolver = Some(Box::new(title_resolver));
        Ok(actor)
    }

    pub fn handle(&mut self, command: Command, now: Timestamp) -> Result<(), ActorError> {
        match command {
            Command::Publisher(message) => self.handle_publisher(message, now),
            Command::Liveness { binding, outcome } => {
                if outcome == CollectorOutcome::TransientError {
                    self.metrics.record_collector_failure();
                }
                if let Some(index) = self
                    .pending
                    .iter()
                    .rposition(|pending| pending.binding == binding)
                {
                    return self.validate_pending(index, outcome, now);
                }
                apply_liveness(
                    &mut self.reducer,
                    &mut self.store,
                    &binding,
                    now.monotonic_seconds,
                    now.unix_ms,
                    outcome.clone(),
                )?;
                match outcome {
                    CollectorOutcome::Live(location)
                        if self.reducer.state(&binding) == Some(BindingState::Active) =>
                    {
                        self.store.set_binding_location(&binding, &location)?;
                    }
                    CollectorOutcome::Absent
                        if self.reducer.state(&binding) == Some(BindingState::Dead) =>
                    {
                        self.store.set_binding_dead(
                            &binding,
                            now.unix_ms,
                            DeadReason::CollectorAbsent,
                        )?;
                    }
                    CollectorOutcome::Live(_)
                    | CollectorOutcome::Absent
                    | CollectorOutcome::TransientError => {}
                }
                if self.reducer.state(&binding) == Some(BindingState::Dead) {
                    self.projectable_publishers
                        .retain(|active| active.binding != binding);
                }
                self.dirty_roots.push(binding.session_id.clone());
                Ok(())
            }
            Command::Tick => {
                self.pump_activity_refresh(now);
                self.source_projections
                    .expire(now.monotonic_seconds.saturating_mul(1000));
                self.paging.purge(now.monotonic_seconds);
                self.dirty_roots
                    .extend(self.store.expired_detached_roots(now.unix_ms)?);
                self.reducer.expire_liveness(now.monotonic_seconds);
                for binding in &self.bindings {
                    if self.reducer.state(binding) == Some(BindingState::Dead) {
                        self.store.set_binding_dead(
                            binding,
                            now.unix_ms,
                            DeadReason::LivenessTimeout,
                        )?;
                        self.dirty_roots.push(binding.session_id.clone());
                    }
                }
                Ok(())
            }
            Command::Rpc {
                request_id,
                operation,
                allow_source_pending,
                allow_stale_activity,
                reply,
            } => {
                let swr =
                    allow_stale_activity == Some(true) && operation.is_source_collection_start();
                let envelope =
                    if allow_stale_activity == Some(true) && allow_source_pending == Some(true) {
                        ReplyEnvelope::rejected(
                            request_id,
                            "INVALID_MESSAGE",
                            "stale activity and precise pending are mutually exclusive",
                        )
                    } else if swr {
                        bounded_source_reply(
                            match self.fast_source_collection(&request_id, operation, now) {
                                Ok(data) => ReplyEnvelope::accepted(request_id, data),
                                Err(error) => rpc_error_reply(request_id, error),
                            },
                        )
                    } else if let RpcOperation::ProjectionResult { ticket } = &operation {
                        self.poll_source_projection(request_id, ticket, now)
                    } else if allow_source_pending == Some(true)
                        && operation.is_source_collection_start()
                        && self.source_worker.is_some()
                    {
                        self.begin_source_projection(request_id, operation, now)
                    } else {
                        match self.execute_rpc(&request_id, operation, now) {
                            Ok(data) => ReplyEnvelope::accepted(request_id, data),
                            Err(error) => rpc_error_reply(request_id, error),
                        }
                    };
                let refresh = swr && envelope.ok;
                let _ = reply.send(envelope);
                if refresh {
                    self.pump_activity_refresh(now);
                }
                Ok(())
            }
            Command::SourceProjectionFinished {
                ticket,
                result,
                lease,
                cancelled,
            } => {
                let generation = self
                    .source_worker
                    .as_ref()
                    .map_or(0, |(_, generation)| generation.load(Ordering::Acquire));
                if !self.activity_hints.finish(
                    &ticket,
                    &result,
                    generation,
                    now.monotonic_seconds.saturating_mul(1000),
                ) {
                    self.complete_source_projection(&ticket, result, now);
                }
                drop(lease);
                drop(cancelled);
                self.pump_activity_refresh(now);
                Ok(())
            }
        }
    }

    pub fn with_source_projection_worker(
        mut self,
        sender: mpsc::Sender<LeasedSourceJob>,
        current_generation: Arc<AtomicU64>,
    ) -> Self {
        self.cancel_source_projections();
        self.source_worker = Some((sender, current_generation));
        self
    }

    pub fn cancel_source_projections(&mut self) {
        self.source_projections.cancel_all();
        self.activity_hints.cancel_all();
    }

    fn supports_swr(&self) -> bool {
        self.source_worker.is_some()
            && self
                .title_resolver
                .as_ref()
                .is_some_and(|resolver| resolver.supports_fast_metadata())
    }

    fn fast_source_collection(
        &mut self,
        request_id: &str,
        operation: RpcOperation,
        now: Timestamp,
    ) -> Result<Value, StoreError> {
        if !self.supports_swr() {
            return Err(StoreError::InvalidArgument);
        }
        let (mut rows, page) = self.capture_source_collection(operation)?;
        let ids = rows.iter().map(|row| row.session_id.clone()).collect();
        let view = self
            .title_resolver
            .as_ref()
            .unwrap()
            .resolve_fast_metadata(&ids)
            .map_err(|_| StoreError::TitleSourceUnavailable)?;
        self.activity_hints
            .maintain(now.monotonic_seconds.saturating_mul(1000));
        self.activity_hints.observe(&view, &ids);
        for row in &mut rows {
            let value = view.sessions.get(&row.session_id);
            row.title = value.map(|value| value.title.clone()).unwrap_or_default();
            row.last_activity_at_unix_ms =
                value.filter(|value| value.has_messages).and_then(|value| {
                    self.activity_hints
                        .get(&row.session_id)
                        .max(value.latest_message_created_at_unix_ms)
                });
        }
        self.finalize_source_rows(request_id, rows, page, now)
            .map(|(data, _)| data)
    }

    fn pump_activity_refresh(&mut self, now: Timestamp) {
        let now_ms = now.monotonic_seconds.saturating_mul(1000);
        self.activity_hints.maintain(now_ms);
        if !self.activity_hints.ready() {
            return;
        }
        let Some((sender, _)) = &self.source_worker else {
            return;
        };
        let Ok(lease) = Arc::clone(&self.source_in_flight).try_acquire_owned() else {
            return;
        };
        let Ok(permit) = sender.clone().try_reserve_owned() else {
            return;
        };
        if let Some(job) = self.activity_hints.next(now_ms) {
            permit.send((job, lease));
        }
    }

    fn finalize_source_rows(
        &mut self,
        request_id: &str,
        rows: Vec<crate::rpc::SessionRow>,
        page: Option<ProjectionPage>,
        now: Timestamp,
    ) -> Result<(Value, Option<String>), StoreError> {
        let Some(page) = page else {
            return to_json(rows).map(|data| (data, None));
        };
        let cursor = self
            .paging
            .insert(
                page.operation,
                page.filters.clone(),
                PageRows::SessionRows(rows),
                now.monotonic_seconds,
            )
            .map_err(StoreError::Paging)?;
        let data = self
            .paging
            .resolve(
                &cursor,
                page.operation,
                &page.filters,
                now.monotonic_seconds,
            )
            .map_err(StoreError::Paging)
            .and_then(|snapshot| {
                Self::page_data(request_id, &snapshot, 0, usize::from(page.limit))
            });
        match data {
            Ok(data) => Ok((data, Some(cursor))),
            Err(error) => {
                self.paging.discard_cursor(&cursor);
                Err(error)
            }
        }
    }

    fn begin_source_projection(
        &mut self,
        request_id: String,
        operation: RpcOperation,
        now: Timestamp,
    ) -> ReplyEnvelope {
        let full = || {
            ReplyEnvelope::rejected(
                request_id.clone(),
                "QUEUE_FULL",
                "source projection queue is full",
            )
        };
        // Ticket expiry cannot release memory still owned by a queued completion.
        let Ok(lease) = Arc::clone(&self.source_in_flight).try_acquire_owned() else {
            return full();
        };
        let Ok(ticket) = self
            .source_projections
            .reserve(now.monotonic_seconds.saturating_mul(1000))
        else {
            return full();
        };
        let sender = self.source_worker.as_ref().unwrap().0.clone();
        let Ok(permit) = sender.try_reserve_owned() else {
            self.source_projections.discard(&ticket);
            return full();
        };
        let captured = self.capture_source_collection(operation);
        let job = match captured {
            Ok((rows, page)) => self
                .source_projections
                .attach(&ticket, rows, page, request_id.clone())
                .map_err(|_| StoreError::Paging(PagingError::ResourceExhausted)),
            Err(error) => Err(error),
        };
        match job {
            Ok(job) => {
                if permit.send((job, lease)).is_closed() {
                    self.source_projections.discard(&ticket);
                    return full();
                }
                source_pending_reply(request_id, &ticket)
            }
            Err(error) => {
                self.source_projections.discard(&ticket);
                rpc_error_reply(request_id, error)
            }
        }
    }

    fn capture_source_collection(
        &self,
        operation: RpcOperation,
    ) -> Result<(Vec<crate::rpc::SessionRow>, Option<ProjectionPage>), StoreError> {
        let page = match &operation {
            RpcOperation::ListPage { project, limit, .. } => Some(ProjectionPage {
                operation: PageOperation::List,
                filters: PageFilters::List {
                    project: project.clone(),
                },
                limit: limit.unwrap_or(DEFAULT_PAGE_LIMIT),
            }),
            RpcOperation::MatchPrefixPage { prefix, limit, .. } => Some(ProjectionPage {
                operation: PageOperation::MatchPrefix,
                filters: PageFilters::MatchPrefix {
                    prefix: prefix.clone(),
                },
                limit: limit.unwrap_or(DEFAULT_PAGE_LIMIT),
            }),
            RpcOperation::ListPriorityPage {
                project,
                cwd,
                limit,
                ..
            } => Some(ProjectionPage {
                operation: PageOperation::ListPriority,
                filters: PageFilters::ListPriority {
                    project: project.clone(),
                    cwd: cwd.clone(),
                },
                limit: limit.unwrap_or(DEFAULT_PAGE_LIMIT),
            }),
            _ => None,
        };
        if page
            .as_ref()
            .is_some_and(|page| !(1..=MAX_PAGE_LIMIT).contains(&page.limit))
        {
            return Err(StoreError::InvalidArgument);
        }
        let rows = match operation {
            RpcOperation::List { project } | RpcOperation::ListPage { project, .. } => {
                self.store.list(project.as_deref())?
            }
            RpcOperation::MatchPrefix { prefix } | RpcOperation::MatchPrefixPage { prefix, .. } => {
                self.store.match_prefix(&prefix)?
            }
            RpcOperation::ListPriority { project, cwd }
            | RpcOperation::ListPriorityPage { project, cwd, .. } => self
                .store
                .list_priority(project.as_deref(), cwd.as_deref())?,
            _ => return Err(StoreError::InvalidArgument),
        };
        Ok((rows, page))
    }

    pub fn complete_source_projection(
        &mut self,
        ticket: &str,
        result: Result<SourceProjection, SourceError>,
        now: Timestamp,
    ) {
        let now_ms = now.monotonic_seconds.saturating_mul(1000);
        let Some(mut captured) = self.source_projections.take_for_completion(ticket, now_ms) else {
            return;
        };
        if matches!(result, Err(SourceError::Cancelled)) {
            self.source_projections.discard(ticket);
            return;
        }
        let mut installed_cursor = None;
        let projected = (|| {
            let projection = result.map_err(|error| match error {
                SourceError::ResourceExhausted => {
                    StoreError::Paging(PagingError::ResourceExhausted)
                }
                _ => StoreError::TitleSourceUnavailable,
            })?;
            if self
                .source_worker
                .as_ref()
                .map(|(_, generation)| generation.load(Ordering::Acquire))
                != Some(projection.generation)
            {
                return Err(StoreError::TitleSourceUnavailable);
            }
            for row in &mut captured.rows {
                let value = projection.sessions.get(&row.session_id);
                row.last_activity_at_unix_ms =
                    value.and_then(|value| value.last_activity_at_unix_ms);
                row.title = value.map(|value| value.title.clone()).unwrap_or_default();
            }
            let (data, cursor) =
                self.finalize_source_rows(&captured.request_id, captured.rows, captured.page, now)?;
            installed_cursor = cursor;
            Ok(data)
        })();
        let reply = bounded_source_reply(match projected {
            Ok(data) => ReplyEnvelope::accepted(captured.request_id.clone(), data),
            Err(error) => rpc_error_reply(captured.request_id.clone(), error),
        });
        let failed = !reply.ok;
        if self
            .source_projections
            .complete(ticket, reply, now_ms)
            .is_err()
            || failed
        {
            if let Some(cursor) = installed_cursor {
                self.paging.discard_cursor(&cursor);
            }
        }
    }

    fn poll_source_projection(
        &mut self,
        request_id: String,
        ticket: &str,
        now: Timestamp,
    ) -> ReplyEnvelope {
        match self
            .source_projections
            .poll(ticket, now.monotonic_seconds.saturating_mul(1000))
        {
            ProjectionPoll::Pending => source_pending_reply(request_id, ticket),
            ProjectionPoll::Expired => ReplyEnvelope::rejected(
                request_id,
                "SOURCE_PROJECTION_EXPIRED",
                "saved activity preparation expired; retry the read",
            ),
            ProjectionPoll::Complete(reply) => {
                let mut reply = reply.clone();
                reply.request_id = request_id;
                bounded_source_reply(reply)
            }
        }
    }

    pub fn projection(&mut self, now: Timestamp) -> Result<Snapshot, ActorError> {
        self.dirty_roots
            .extend(self.store.expired_detached_roots(now.unix_ms)?);
        if !self.projection_initialized {
            self.root_slots.clear();
            self.dirty_roots = self
                .projectable_publishers
                .iter()
                .map(|source| source.binding.session_id.clone())
                .collect();
            self.projection_initialized = true;
        }
        let dirty = std::mem::take(&mut self.dirty_roots);
        for root in dirty {
            self.root_slots.remove(&root);
            let Some(active_source) = self
                .projectable_publishers
                .iter()
                .find(|source| source.binding.session_id == root)
            else {
                continue;
            };
            if !matches!(
                self.reducer.state(&active_source.binding),
                Some(BindingState::Active | BindingState::Detached)
            ) || !self
                .store
                .binding_is_projectable(&active_source.binding, now.unix_ms)?
            {
                continue;
            }
            let Some(location) = self.reducer.location(&active_source.binding) else {
                continue;
            };
            let Some(color) = self.store.event_color(&active_source.source, &root)? else {
                continue;
            };
            self.root_slots.insert(
                root,
                (
                    ((location.workspace - 1) % 10 + 1).to_string(),
                    Slot {
                        color,
                        degraded: false,
                    },
                ),
            );
        }
        let mut slots = BTreeMap::new();
        for (slot, value) in self.root_slots.values() {
            slots
                .entry(slot.clone())
                .and_modify(|existing: &mut Slot| {
                    if color_rank(value.color) > color_rank(existing.color) {
                        existing.color = value.color;
                    }
                    existing.degraded |= value.degraded;
                })
                .or_insert(value.clone());
        }
        let material_hash = canonical_slot_hash(&slots);
        let state = self.store.projection_state()?;
        let revision = if state.material_hash == material_hash {
            state.revision
        } else {
            let revision = state.revision.checked_add(1).unwrap_or(state.revision);
            self.store.commit_projection(revision, &material_hash)?;
            revision
        };
        Ok(Snapshot {
            daemon_generation: self.daemon_generation.clone(),
            revision,
            generated_at_unix_ms: now.unix_ms,
            slots,
        })
    }

    pub fn list_priority(
        &self,
        project: Option<&str>,
        cwd: Option<&str>,
    ) -> Result<Vec<crate::rpc::SessionRow>, ActorError> {
        self.store.list_priority(project, cwd).map_err(Into::into)
    }

    pub fn restore_candidates(&self) -> Result<Vec<crate::rpc::RestoreCandidate>, ActorError> {
        self.store.restore_candidates().map_err(Into::into)
    }

    fn execute_rpc(
        &mut self,
        request_id: &str,
        operation: RpcOperation,
        now: Timestamp,
    ) -> Result<Value, StoreError> {
        match operation {
            RpcOperation::ProjectionResult { .. } => Err(StoreError::InvalidArgument),
            RpcOperation::List { project } => {
                let rows = self.store.list(project.as_deref())?;
                to_json(self.resolve_session_row_titles(rows)?)
            }
            RpcOperation::ListPage {
                project,
                cursor,
                limit,
            } => self.page(
                request_id,
                PageOperation::List,
                PageFilters::List {
                    project: project.clone(),
                },
                cursor,
                limit,
                now,
                move |store| store.list(project.as_deref()).map(PageRows::SessionRows),
                true,
            ),
            RpcOperation::MatchPrefix { prefix } => {
                let rows = self.store.match_prefix(&prefix)?;
                to_json(self.resolve_session_row_titles(rows)?)
            }
            RpcOperation::MatchPrefixPage {
                prefix,
                cursor,
                limit,
            } => self.page(
                request_id,
                PageOperation::MatchPrefix,
                PageFilters::MatchPrefix {
                    prefix: prefix.clone(),
                },
                cursor,
                limit,
                now,
                move |store| store.match_prefix(&prefix).map(PageRows::SessionRows),
                true,
            ),
            RpcOperation::SessionDetail { session_id } => {
                let row = self.store.session_detail(&session_id)?;
                to_json(self.resolve_one_session_row_title(row)?)
            }
            RpcOperation::SetStatus { session_id, status } => {
                let row = self.store.set_status(&session_id, &status, now.unix_ms)?;
                to_json(self.resolve_one_session_row_title(row)?)
            }
            RpcOperation::ListPriority { project, cwd } => {
                let rows = self
                    .store
                    .list_priority(project.as_deref(), cwd.as_deref())?;
                to_json(self.resolve_session_row_titles(rows)?)
            }
            RpcOperation::ListPriorityPage {
                project,
                cwd,
                cursor,
                limit,
            } => self.page(
                request_id,
                PageOperation::ListPriority,
                PageFilters::ListPriority {
                    project: project.clone(),
                    cwd: cwd.clone(),
                },
                cursor,
                limit,
                now,
                move |store| {
                    store
                        .list_priority(project.as_deref(), cwd.as_deref())
                        .map(PageRows::SessionRows)
                },
                true,
            ),
            RpcOperation::SetPriority {
                session_id,
                priority,
            } => {
                let row = self
                    .store
                    .set_priority(&session_id, priority, now.unix_ms)?;
                to_json(self.resolve_one_session_row_title(row)?)
            }
            RpcOperation::SwapPriority { first, second } => {
                let rows = self.store.swap_priority(&first, &second, now.unix_ms)?;
                to_json(self.resolve_session_row_titles(rows)?)
            }
            RpcOperation::PrepareLaunch { session_id, cwd } => {
                to_json(self.store.prepare_launch(&session_id, &cwd, now.unix_ms)?)
            }
            RpcOperation::ContinueForCwd { cwd } => to_json(self.store.continue_for_cwd(&cwd)?),
            RpcOperation::RestoreCandidates {} => {
                let candidates = self.store.restore_candidates()?;
                to_json(self.resolve_restore_candidate_titles(candidates)?)
            }
            RpcOperation::RestoreCandidatesPage { cursor, limit } => self.page(
                request_id,
                PageOperation::RestoreCandidates,
                PageFilters::RestoreCandidates,
                cursor,
                limit,
                now,
                |store| store.restore_candidates().map(PageRows::RestoreCandidates),
                true,
            ),
            RpcOperation::JumpCandidate { focused_mark } => {
                to_json(self.store.jump_candidate(focused_mark.as_deref())?)
            }
            RpcOperation::ActiveKittyTargets {} => to_json(self.store.active_kitty_targets()?),
            RpcOperation::ActiveKittyTargetsPage { cursor, limit } => self.page(
                request_id,
                PageOperation::ActiveKittyTargets,
                PageFilters::ActiveKittyTargets,
                cursor,
                limit,
                now,
                |store| {
                    store
                        .active_kitty_targets()
                        .map(PageRows::ActiveKittyTargets)
                },
                false,
            ),
            RpcOperation::RepairRootBackfillTimestampsV1 { confirmation } => {
                // Same-UID RPC callers can already read/write this database; this exact
                // confirmation is an accidental-use guard, not an authentication boundary.
                if confirmation != ROOT_BACKFILL_REPAIR_CONFIRMATION {
                    return Err(StoreError::AdministrativeRepair(
                        "invalid administrative repair confirmation".into(),
                    ));
                }
                to_json(self.store.repair_root_backfill_timestamps_v1(now.unix_ms)?)
            }
            RpcOperation::Status {} => to_json(StatusData {
                generation: self.daemon_generation.clone(),
                revision: self.store.projection_state()?.revision,
                accepted_messages: self.metrics.publisher_accepted(),
                dropped_messages: self.metrics.dropped_messages(),
                rejected_messages: self.metrics.publisher_rejected(),
                dropped_invalid_publisher: self.metrics.dropped_invalid_publisher(),
                pending_publishers: self.pending.len() as u64,
                collector_failures: self.metrics.collector_failures(),
                ipc_reply_failures: self.metrics.ipc_reply_failures(),
                snapshot_failures: self.metrics.snapshot_failures(),
                snapshot_retry_pending: self.metrics.snapshot_retry_pending(),
                capabilities: StatusCapabilities {
                    paging_v1: paging_v1_capabilities(),
                    source_projection_v1: self.source_worker.as_ref().map(|_| true),
                    source_activity_swr_v1: self.supports_swr().then_some(true),
                },
            }),
        }
    }

    fn resolve_session_row_titles(
        &self,
        rows: Vec<crate::rpc::SessionRow>,
    ) -> Result<Vec<crate::rpc::SessionRow>, StoreError> {
        let Some(resolver) = &self.title_resolver else {
            return Ok(rows);
        };
        resolver
            .resolve_rows(rows)
            .map_err(|_| StoreError::TitleSourceUnavailable)
    }

    fn resolve_one_session_row_title(
        &self,
        row: crate::rpc::SessionRow,
    ) -> Result<crate::rpc::SessionRow, StoreError> {
        let row = self
            .resolve_session_row_titles(vec![row])?
            .into_iter()
            .next()
            .expect("single session row remains present");
        Ok(row)
    }

    fn resolve_restore_candidate_titles(
        &self,
        candidates: Vec<crate::rpc::RestoreCandidate>,
    ) -> Result<Vec<crate::rpc::RestoreCandidate>, StoreError> {
        let Some(resolver) = &self.title_resolver else {
            return Ok(candidates);
        };
        let session_ids = candidates
            .iter()
            .map(|candidate| candidate.session_id.clone())
            .collect::<BTreeSet<_>>();
        let titles = resolver
            .resolve(&session_ids)
            .map_err(|_| StoreError::TitleSourceUnavailable)?;
        Ok(candidates
            .into_iter()
            .map(|candidate| candidate.with_resolved_title(&titles))
            .collect())
    }

    fn resolve_page_titles(&self, rows: PageRows) -> Result<PageRows, StoreError> {
        Ok(match rows {
            PageRows::SessionRows(rows) => {
                PageRows::SessionRows(self.resolve_session_row_titles(rows)?)
            }
            PageRows::RestoreCandidates(candidates) => {
                PageRows::RestoreCandidates(self.resolve_restore_candidate_titles(candidates)?)
            }
            PageRows::ActiveKittyTargets(targets) => PageRows::ActiveKittyTargets(targets),
        })
    }

    #[allow(clippy::too_many_arguments)]
    fn page<F>(
        &mut self,
        request_id: &str,
        operation: PageOperation,
        filters: PageFilters,
        cursor: Option<String>,
        limit: Option<u16>,
        now: Timestamp,
        rows: F,
        resolve_titles: bool,
    ) -> Result<Value, StoreError>
    where
        F: FnOnce(&Store) -> Result<PageRows, StoreError>,
    {
        let limit = usize::from(limit.unwrap_or(DEFAULT_PAGE_LIMIT));
        if !(1..=usize::from(MAX_PAGE_LIMIT)).contains(&limit) {
            return Err(StoreError::InvalidArgument);
        }
        let (snapshot, offset) = match cursor {
            Some(cursor) => {
                let offset = self
                    .paging
                    .cursor_offset(&cursor)
                    .map_err(StoreError::Paging)?;
                let snapshot = self
                    .paging
                    .resolve(&cursor, operation, &filters, now.monotonic_seconds)
                    .map_err(StoreError::Paging)?;
                (snapshot, offset)
            }
            None => {
                let rows = rows(&self.store)?;
                let rows = if resolve_titles {
                    self.resolve_page_titles(rows)?
                } else {
                    rows
                };
                let cursor = self
                    .paging
                    .insert(operation, filters.clone(), rows, now.monotonic_seconds)
                    .map_err(StoreError::Paging)?;
                let snapshot = self
                    .paging
                    .resolve(&cursor, operation, &filters, now.monotonic_seconds)
                    .map_err(StoreError::Paging)?;
                (snapshot, 0)
            }
        };
        Self::page_data(request_id, &snapshot, offset, limit)
    }

    fn page_data(
        request_id: &str,
        snapshot: &PageSnapshot,
        offset: usize,
        limit: usize,
    ) -> Result<Value, StoreError> {
        let total = snapshot.total();
        let mut items = Vec::new();
        while items.len() < limit && offset + items.len() < total {
            let candidate = snapshot
                .row_value(offset + items.len())
                .map_err(StoreError::Paging)?;
            let next_offset = offset + items.len() + 1;
            let mut candidate_items = items.clone();
            candidate_items.push(candidate.clone());
            let candidate_data = json!({
                "items": candidate_items,
                "next_cursor": (next_offset < total).then(|| snapshot.cursor(next_offset)),
                "total": total,
            });
            if encoded_reply_len(request_id, &candidate_data)? > MAX_REPLY_BYTES {
                return if items.is_empty() {
                    Err(StoreError::Paging(PagingError::RowTooLarge))
                } else {
                    break;
                };
            }
            items.push(candidate);
        }
        let next_offset = offset + items.len();
        let data = json!({
            "items": items,
            "next_cursor": (next_offset < total).then(|| snapshot.cursor(next_offset)),
            "total": total,
        });
        if encoded_reply_len(request_id, &data)? > MAX_REPLY_BYTES {
            return Err(StoreError::Paging(PagingError::ResponseTooLarge));
        }
        Ok(data)
    }

    pub fn persisted_revision(&self) -> Result<u64, ActorError> {
        self.store
            .projection_state()
            .map(|state| state.revision)
            .map_err(Into::into)
    }

    pub fn metrics(&self) -> RuntimeMetrics {
        self.metrics.clone()
    }

    pub fn take_projection_trace(&mut self) -> Vec<String> {
        self.store.take_projection_trace()
    }

    pub fn fail_next_event_reduction(&mut self) {
        self.store.fail_next_event_reduction();
    }

    pub fn fail_next_handoff(&mut self) {
        self.store.fail_next_handoff();
    }

    pub fn physically_active_bindings(&self) -> Vec<BindingId> {
        self.bindings
            .iter()
            .filter(|binding| self.reducer.state(binding) == Some(BindingState::Active))
            .cloned()
            .collect()
    }

    pub fn liveness_candidates(&self) -> Vec<BindingId> {
        let mut candidates = self
            .bindings
            .iter()
            .filter(|binding| {
                matches!(
                    self.reducer.state(binding),
                    Some(BindingState::Active | BindingState::Detached)
                )
            })
            .cloned()
            .collect::<Vec<_>>();
        for pending in &self.pending {
            if !candidates.contains(&pending.binding) {
                candidates.push(pending.binding.clone());
            }
        }
        candidates
    }

    fn handle_publisher(
        &mut self,
        message: PublisherEnvelope,
        now: Timestamp,
    ) -> Result<(), ActorError> {
        let result = self.handle_publisher_inner(message, now);
        match &result {
            Ok(()) => self.metrics.record_publisher_accepted(),
            Err(ActorError::StaleSource) => self.metrics.record_publisher_rejected(),
            Err(_) => {}
        }
        result
    }

    fn handle_publisher_inner(
        &mut self,
        message: PublisherEnvelope,
        now: Timestamp,
    ) -> Result<(), ActorError> {
        if matches!(message.kind, PublisherKind::Hello) {
            return Ok(());
        }
        let binding = binding_from(&message)?;
        let source = source_from(&message);
        match message.kind {
            PublisherKind::Hello => {
                // Obsolete one-way publisher kind: never creates authority.
            }
            PublisherKind::Event => {
                let event: crate::ipc::EventPayload =
                    decode_payload(&message.payload, "invalid event payload")?;
                validate_event(&event)?;
                if self
                    .pending
                    .iter()
                    .any(|pending| pending.source == source && pending.binding != binding)
                {
                    return Err(ActorError::StaleSource);
                }
                let owns_validated_authority = self
                    .projectable_publishers
                    .iter()
                    .any(|active| active.binding == binding && active.source == source);
                if !owns_validated_authority {
                    if self
                        .store
                        .publisher_candidate_is_revoked(&binding, &source)?
                    {
                        return Err(ActorError::StaleSource);
                    }
                    if self.pending.iter().any(|pending| {
                        pending.binding == binding
                            && pending.source == source
                            && pending.event.is_some()
                    }) {
                        return Err(ActorError::StaleSource);
                    }
                    if !self.remember_pending(PendingAssociation {
                        binding,
                        source,
                        profile: message.profile,
                        cwd: message.cwd,
                        durable_state: None,
                        event: Some(PendingEvent {
                            payload: event,
                            sequence: message.publisher.seq,
                            received_unix_ms: now.unix_ms,
                        }),
                    }) {
                        return Err(ActorError::StaleSource);
                    }
                    return Ok(());
                }
                let reduction = self.store.reduce_event(
                    &binding,
                    &source,
                    &event,
                    message.publisher.seq,
                    now.unix_ms,
                )?;
                if !reduction.accepted {
                    return Err(ActorError::StaleSource);
                }
                debug_assert_eq!(
                    self.reducer
                        .record_event_sequence(source.clone(), message.publisher.seq),
                    ObservationResult::Accepted
                );
                self.dirty_roots.extend(reduction.affected_roots);
            }
            PublisherKind::Detach | PublisherKind::Goodbye => {
                let reason = if message.kind == PublisherKind::Detach {
                    decode_payload::<DetachPayload>(&message.payload, "invalid detach payload")?
                        .reason
                } else {
                    let _: GoodbyePayload =
                        decode_payload(&message.payload, "invalid goodbye payload")?;
                    DetachReason::LegacyGoodbye
                };
                if !self.store.is_event_source(&source)?
                    || !self
                        .reducer
                        .can_accept_goodbye(&binding, &source, message.publisher.seq)
                {
                    return Err(ActorError::StaleSource);
                }
                if !self.store.detach_event_binding(
                    &binding,
                    &source,
                    message.publisher.seq,
                    now.unix_ms,
                    reason,
                )? {
                    return Err(ActorError::StaleSource);
                }
                debug_assert_eq!(
                    self.reducer
                        .goodbye(&binding, source.clone(), message.publisher.seq),
                    ObservationResult::Accepted
                );
                self.dirty_roots.push(binding.session_id);
            }
        }
        Ok(())
    }

    fn remember_pending(&mut self, mut association: PendingAssociation) -> bool {
        self.pending.retain(|pending| {
            pending.binding != association.binding
                || pending.source == association.source
                || pending.durable_state.is_some()
        });
        if let Some(existing) = self.pending.iter_mut().find(|pending| {
            pending.binding == association.binding && pending.source == association.source
        }) {
            association.durable_state = association.durable_state.or(existing.durable_state);
            *existing = association;
            true
        } else if self.pending.len() >= MAX_PENDING_PUBLISHERS {
            false
        } else {
            self.pending.push(association);
            true
        }
    }

    fn validate_pending(
        &mut self,
        index: usize,
        outcome: CollectorOutcome<Location>,
        now: Timestamp,
    ) -> Result<(), ActorError> {
        match outcome {
            CollectorOutcome::TransientError => Ok(()),
            CollectorOutcome::Absent => {
                let association = self.pending.remove(index);
                let durable_authority_exists = association.durable_state.is_some()
                    || self.pending.iter().any(|pending| {
                        pending.binding == association.binding && pending.durable_state.is_some()
                    })
                    || self.bindings.iter().any(|binding| {
                        binding == &association.binding
                            && matches!(
                                self.reducer.state(binding),
                                Some(BindingState::Active | BindingState::Detached)
                            )
                    });
                if durable_authority_exists {
                    self.store.set_binding_dead(
                        &association.binding,
                        now.unix_ms,
                        DeadReason::CollectorAbsent,
                    )?;
                    self.reducer.report_liveness(
                        &association.binding,
                        now.monotonic_seconds,
                        false,
                    );
                }
                self.pending
                    .retain(|pending| pending.binding != association.binding);
                self.projectable_publishers
                    .retain(|active| active.binding != association.binding);
                self.dirty_roots.push(association.binding.session_id);
                Ok(())
            }
            CollectorOutcome::Live(location) => {
                let association = self.pending[index].clone();
                if self
                    .store
                    .publisher_candidate_is_revoked(&association.binding, &association.source)?
                {
                    self.pending.remove(index);
                    return Err(ActorError::StaleSource);
                }
                let reduction = self.store.activate_validated_binding(
                    &association.binding,
                    &association.source,
                    &association.profile,
                    &association.cwd,
                    association
                        .event
                        .as_ref()
                        .map(|event| (&event.payload, event.sequence, event.received_unix_ms)),
                    now.unix_ms,
                )?;
                if !reduction.accepted {
                    self.pending.remove(index);
                    return Err(ActorError::StaleSource);
                }
                if self.reducer.activate(
                    association.binding.clone(),
                    association.source.clone(),
                    now.monotonic_seconds,
                ) == ActivationResult::Revoked
                {
                    self.pending.remove(index);
                    return Err(ActorError::StaleSource);
                }
                if association.durable_state == Some(BindingState::Detached) {
                    debug_assert!(self
                        .reducer
                        .restore_detached(&association.binding, &association.source));
                }
                apply_liveness(
                    &mut self.reducer,
                    &mut self.store,
                    &association.binding,
                    now.monotonic_seconds,
                    now.unix_ms,
                    CollectorOutcome::Live(location.clone()),
                )?;
                self.store
                    .set_binding_location(&association.binding, &location)?;
                if let Some(event) = &association.event {
                    debug_assert_eq!(
                        self.reducer
                            .record_event_sequence(association.source.clone(), event.sequence),
                        ObservationResult::Accepted
                    );
                    self.dirty_roots.extend(reduction.affected_roots);
                }
                let active = ProjectablePublisher {
                    binding: association.binding.clone(),
                    source: association.source.clone(),
                };
                if !self.bindings.contains(&association.binding) {
                    self.bindings.push(association.binding.clone());
                }
                if let Some(existing) = self
                    .projectable_publishers
                    .iter_mut()
                    .find(|existing| existing.binding == active.binding)
                {
                    *existing = active;
                } else {
                    self.projectable_publishers.push(active);
                }
                self.dirty_roots
                    .push(association.binding.session_id.clone());
                self.pending
                    .retain(|pending| pending.binding != association.binding);
                Ok(())
            }
        }
    }
}

fn to_json<T: serde::Serialize>(value: T) -> Result<Value, StoreError> {
    serde_json::to_value(value).map_err(|_| StoreError::InvalidArgument)
}

fn source_pending_reply(request_id: String, ticket: &str) -> ReplyEnvelope {
    let mut reply = ReplyEnvelope::rejected(
        request_id,
        "SOURCE_PROJECTION_PENDING",
        "Loading saved activity...",
    );
    reply.data = json!({"ticket":ticket});
    reply
}

fn bounded_source_reply(reply: ReplyEnvelope) -> ReplyEnvelope {
    if serde_json::to_vec(&reply).map_or(true, |encoded| encoded.len() + 1 > MAX_REPLY_BYTES) {
        paging_error_reply(reply.request_id, PagingError::ResponseTooLarge)
    } else {
        reply
    }
}

fn encoded_reply_len(request_id: &str, data: &Value) -> Result<usize, StoreError> {
    serde_json::to_vec(&ReplyEnvelope::accepted(request_id, data.clone()))
        .map(|encoded| encoded.len() + 1)
        .map_err(|_| StoreError::InvalidArgument)
}

fn rpc_error_reply(request_id: String, error: StoreError) -> ReplyEnvelope {
    match error {
        StoreError::SessionNotFound => ReplyEnvelope::rejected(
            request_id,
            "NOT_FOUND",
            "session or candidate was not found",
        ),
        StoreError::PriorityConflict => ReplyEnvelope::rejected(
            request_id,
            "CONFLICT",
            "priority changed before the requested swap",
        ),
        StoreError::InvalidArgument | StoreError::InvalidDisplayCost => {
            ReplyEnvelope::rejected(request_id, "INVALID_ARGUMENT", "invalid request argument")
        }
        StoreError::Paging(error) => paging_error_reply(request_id, error),
        StoreError::TitleSourceUnavailable => ReplyEnvelope::rejected(
            request_id,
            "TITLE_SOURCE_UNAVAILABLE",
            "OpenCode title source is unavailable",
        ),
        StoreError::Sql(_) => ReplyEnvelope::rejected(
            request_id,
            "CONFLICT",
            "durable state could not complete the request",
        ),
        StoreError::AdministrativeRepair(message) => {
            ReplyEnvelope::rejected(request_id, "CONFLICT", message)
        }
    }
}

fn paging_error_reply(request_id: String, error: PagingError) -> ReplyEnvelope {
    let (code, message) = match error {
        PagingError::InvalidCursor => (
            "invalid-cursor",
            "cursor is malformed or does not match the request",
        ),
        PagingError::SnapshotExpired => {
            ("snapshot-expired", "cursor snapshot is no longer available")
        }
        PagingError::ResourceExhausted => (
            "RESOURCE_EXHAUSTED",
            "paging snapshot capacity is exhausted",
        ),
        PagingError::RowTooLarge => ("row-too-large", "one row exceeds the reply limit"),
        PagingError::ResponseTooLarge => {
            ("response-too-large", "reply exceeds the configured limit")
        }
    };
    ReplyEnvelope::rejected(request_id, code, message)
}

fn decode_payload<T: serde::de::DeserializeOwned>(
    payload: &Value,
    message: &str,
) -> Result<T, ActorError> {
    serde_json::from_value(payload.clone()).map_err(|_| ActorError::InvalidMessage(message.into()))
}

fn validate_event(event: &crate::ipc::EventPayload) -> Result<(), ActorError> {
    let object = event
        .payload
        .as_object()
        .ok_or_else(|| ActorError::InvalidMessage("event properties must be an object".into()))?;
    if matches!(
        event.name.as_str(),
        "session.created" | "session.updated" | "session.deleted"
    ) {
        let info = object
            .get("info")
            .and_then(serde_json::Value::as_object)
            .ok_or_else(|| ActorError::InvalidMessage("session event info is required".into()))?;
        if ["id", "projectID", "directory", "title", "version"]
            .iter()
            .any(|name| info.get(*name).and_then(|value| value.as_str()).is_none())
            || info.get("id").and_then(|value| value.as_str()) != Some(event.session_id.as_str())
            || info
                .get("time")
                .and_then(|value| value.get("created"))
                .and_then(serde_json::Value::as_i64)
                .is_none()
            || info
                .get("time")
                .and_then(|value| value.get("updated"))
                .and_then(serde_json::Value::as_i64)
                .is_none()
            || info
                .get("parentID")
                .is_some_and(|value| !value.is_null() && value.as_str().is_none())
        {
            return Err(ActorError::InvalidMessage(
                "invalid OpenCode 1.18 session info".into(),
            ));
        }
    }
    if event.name == "session.status" {
        let status = object.get("status").and_then(serde_json::Value::as_object);
        let status_type = status
            .and_then(|status| status.get("type"))
            .and_then(|value| value.as_str());
        let valid = match (status, status_type) {
            (Some(_), Some("busy" | "idle")) => true,
            (Some(status), Some("retry")) => {
                status
                    .get("attempt")
                    .and_then(|value| value.as_u64())
                    .is_some()
                    && status
                        .get("message")
                        .and_then(|value| value.as_str())
                        .is_some()
                    && status
                        .get("next")
                        .and_then(|value| value.as_u64())
                        .is_some()
            }
            _ => false,
        };
        if !valid {
            return Err(ActorError::InvalidMessage(
                "invalid session status in event".into(),
            ));
        }
    }
    if event.name == "permission.asked" {
        let required_string_fields = ["id", "sessionID", "permission"];
        if required_string_fields.iter().any(|name| {
            object
                .get(*name)
                .and_then(|value| value.as_str())
                .is_none_or(str::is_empty)
        }) || object.get("sessionID").and_then(|value| value.as_str())
            != Some(event.session_id.as_str())
            || !object
                .get("patterns")
                .is_some_and(serde_json::Value::is_array)
            || !object
                .get("metadata")
                .is_some_and(serde_json::Value::is_object)
            || !object
                .get("always")
                .is_some_and(serde_json::Value::is_array)
        {
            return Err(ActorError::InvalidMessage(
                "invalid permission ask in event".into(),
            ));
        }
    }
    if event.name == "permission.replied"
        && (object.get("sessionID").and_then(|value| value.as_str())
            != Some(event.session_id.as_str())
            || object
                .get("requestID")
                .and_then(|value| value.as_str())
                .is_none_or(str::is_empty)
            || !matches!(
                object.get("reply").and_then(|value| value.as_str()),
                Some("once" | "always" | "reject")
            ))
    {
        return Err(ActorError::InvalidMessage(
            "invalid permission reply in event".into(),
        ));
    }
    if matches!(
        event.name.as_str(),
        "question.asked" | "question.replied" | "question.rejected"
    ) && object.get("sessionID").and_then(|value| value.as_str())
        != Some(event.session_id.as_str())
    {
        return Err(ActorError::InvalidMessage(
            "question session ID does not match envelope".into(),
        ));
    }
    if event.name == "question.asked"
        && (object
            .get("id")
            .and_then(|value| value.as_str())
            .is_none_or(|value| !value.starts_with("que"))
            || !object
                .get("questions")
                .is_some_and(serde_json::Value::is_array))
    {
        return Err(ActorError::InvalidMessage(
            "invalid question request in event".into(),
        ));
    }
    if matches!(
        event.name.as_str(),
        "question.replied" | "question.rejected"
    ) && (object
        .get("requestID")
        .and_then(|value| value.as_str())
        .is_none_or(|value| !value.starts_with("que"))
        || (event.name == "question.replied"
            && !object
                .get("answers")
                .is_some_and(serde_json::Value::is_array)))
    {
        return Err(ActorError::InvalidMessage(
            "invalid question reply in event".into(),
        ));
    }
    Ok(())
}

fn binding_from(message: &PublisherEnvelope) -> Result<BindingId, ActorError> {
    let kitty = message
        .kitty
        .as_ref()
        .ok_or_else(|| ActorError::InvalidMessage("publisher has no Kitty incarnation".into()))?;
    Ok(BindingId::new(
        &message.session_id,
        ProcessIdentity::new(
            &message.opencode.boot_id,
            message.opencode.pid,
            message.opencode.starttime_ticks,
        ),
        ProcessIdentity::new(&kitty.boot_id, kitty.pid, kitty.starttime_ticks),
    ))
}

fn source_from(message: &PublisherEnvelope) -> PublisherSource {
    PublisherSource::new(&message.publisher.id, &message.publisher.generation)
}

fn color_rank(color: Color) -> u8 {
    match color {
        Color::Permission => 3,
        Color::Idle => 2,
        Color::Busy => 1,
        Color::Unknown => 0,
    }
}

fn canonical_slot_hash(slots: &BTreeMap<String, Slot>) -> String {
    let mut material = String::new();
    for (slot, value) in slots {
        let color = match value.color {
            Color::Permission => "permission",
            Color::Idle => "idle",
            Color::Busy => "busy",
            Color::Unknown => "unknown",
        };
        material.push_str(slot);
        material.push(':');
        material.push_str(color);
        material.push(':');
        material.push_str(if value.degraded { "true" } else { "false" });
        material.push(';');
    }
    format!("{:x}", Sha256::digest(material.as_bytes()))
}

#[cfg(test)]
mod tests {
    use std::{
        collections::{BTreeMap, VecDeque},
        fs,
        path::PathBuf,
        sync::atomic::{AtomicUsize, Ordering},
    };

    use rusqlite::{params, Connection};
    use serde_json::json;

    use super::{Actor, Command, Timestamp};
    use crate::{
        collectors::CollectorOutcome,
        domain::{BindingId, Color, Location, ProcessIdentity, PublisherSource},
        import::{
            import_cutover_backfill, ImportOutcome, OpenCodePageReader, OpenCodeSession,
            OpenCodeSessionPage, OpenCodeSourceError,
        },
        ipc::{ProcessDto, PublisherEnvelope, PublisherIdentity, PublisherKind},
        rpc::RestoreCandidate,
        service::{reconcile_liveness, LivenessSource, ServiceError},
        snapshot::Slot,
        store::Store,
    };

    const REQUEST_ID: &str = "550e8400-e29b-41d4-a716-446655440000";
    const PUBLISHER_ID: &str = "00000000-0000-4000-8000-000000000001";
    const PUBLISHER_GENERATION: &str = "00000000-0000-4000-8000-000000000002";
    const BOOT_ID: &str = "550e8400-e29b-41d4-a716-446655440003";
    const HISTORY_PARENT: &str = "ses-history-parent";
    const HISTORY_CHILD: &str = "ses-history-child";
    const HISTORICAL_SOURCE_CREATED_MS: i64 = 9_000_000_000_000;
    const ACTOR_BEFORE_HISTORY_SECONDS: u64 = 9_999_999;

    static NEXT_LEGACY_DB: AtomicUsize = AtomicUsize::new(0);

    struct FakePageReader {
        pages: VecDeque<OpenCodeSessionPage>,
    }

    impl OpenCodePageReader for FakePageReader {
        fn read_page(
            &mut self,
            _after: Option<&crate::import::OpenCodePageCursor>,
        ) -> Result<OpenCodeSessionPage, OpenCodeSourceError> {
            Ok(self.pages.pop_front().expect("fake source has one page"))
        }
    }

    fn time(monotonic_seconds: u64) -> Timestamp {
        Timestamp {
            monotonic_seconds,
            unix_ms: monotonic_seconds as i64 * 1_000,
        }
    }

    #[derive(Clone, Copy)]
    struct LiveLiveness;

    impl LivenessSource for LiveLiveness {
        fn collect(&self, _binding: &BindingId) -> CollectorOutcome<Location> {
            CollectorOutcome::Live(Location::new(13, "DP-1"))
        }
    }

    fn binding() -> BindingId {
        BindingId::new(
            HISTORY_PARENT,
            ProcessIdentity::new(BOOT_ID, 10, 100),
            ProcessIdentity::new(BOOT_ID, 20, 200),
        )
    }

    fn publisher(
        kind: PublisherKind,
        sequence: u64,
        payload: serde_json::Value,
    ) -> PublisherEnvelope {
        PublisherEnvelope {
            version: 1,
            kind,
            request_id: REQUEST_ID.into(),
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
            session_id: HISTORY_PARENT.into(),
            profile: "personal".into(),
            cwd: "/metadata/parent".into(),
            payload,
        }
    }

    #[tokio::test]
    async fn current_pending_revoked_liveness_remains_fatal() {
        let binding = binding();
        let source = PublisherSource::new(PUBLISHER_ID, PUBLISHER_GENERATION);
        let mut store = Store::in_memory(0).unwrap();
        store.ensure_session(HISTORY_PARENT, 0).unwrap();
        store
            .activate_validated_binding(&binding, &source, "personal", "/project", None, 0)
            .unwrap();
        let mut actor = Actor::restore(store, "generation-current-revoked").unwrap();

        assert_eq!(actor.liveness_candidates(), vec![binding.clone()]);
        actor
            .store
            .test_connection()
            .execute(
                "UPDATE binding SET state='superseded', restore_eligible=0
                 WHERE session_id=?1 AND publisher_id=?2 AND publisher_generation=?3",
                params![HISTORY_PARENT, PUBLISHER_ID, PUBLISHER_GENERATION],
            )
            .unwrap();

        let result = reconcile_liveness(&mut actor, LiveLiveness, time(1)).await;
        assert!(matches!(
            result,
            Err(ServiceError::Actor(crate::actor::ActorError::StaleSource))
        ));
        assert!(actor.liveness_candidates().is_empty());
        assert_eq!(actor.metrics().publisher_rejected(), 0);
        assert!(actor.projection(time(1)).unwrap().slots.is_empty());
    }

    fn legacy_path() -> PathBuf {
        let number = NEXT_LEGACY_DB.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "session-reconciler-historical-actor-{}-{number}.db",
            std::process::id()
        ))
    }

    fn create_legacy_cutoff(path: &PathBuf) {
        let db = Connection::open(path).unwrap();
        db.execute_batch(
            "CREATE TABLE session_status(
                session_id TEXT PRIMARY KEY, project TEXT, title TEXT, status TEXT, cost,
                priority INTEGER, terminal_open INTEGER, kitty_pid INTEGER, i3_mark TEXT,
                workspace_i3 INTEGER, cwd TEXT, branch TEXT, profile TEXT, last_idle_at TEXT,
                created_at TEXT NOT NULL
            );",
        )
        .unwrap();
        db.execute(
            "INSERT INTO session_status VALUES (
                'ses-legacy', '/legacy', 'Legacy', 'open', 0, 0, 1, 10, 'old-mark',
                3, '/legacy', NULL, 'personal', 'historical-only', '2024-01-01T00:00:00Z'
            )",
            [],
        )
        .unwrap();
    }

    fn historical_session(
        id: &str,
        parent_id: Option<&str>,
        created_unix_ms: i64,
    ) -> OpenCodeSession {
        OpenCodeSession {
            id: id.into(),
            parent_id: parent_id.map(str::to_owned),
            directory: Some(format!("/metadata/{id}")),
            title: format!("Historical {id}"),
            cost: 42.0,
            time_created: Some(created_unix_ms),
            time_updated: Some(created_unix_ms + 9_999_999),
        }
    }

    #[test]
    fn historical_parent_and_child_remain_inert_until_a_new_live_event_arrives() {
        let legacy_path = legacy_path();
        create_legacy_cutoff(&legacy_path);
        let mut reader = FakePageReader {
            pages: VecDeque::from([OpenCodeSessionPage {
                sessions: vec![
                    historical_session(HISTORY_PARENT, None, HISTORICAL_SOURCE_CREATED_MS),
                    historical_session(
                        HISTORY_CHILD,
                        Some(HISTORY_PARENT),
                        HISTORICAL_SOURCE_CREATED_MS + 1,
                    ),
                ],
                next_cursor: None,
            }]),
        };
        let mut store = Store::in_memory(0).unwrap();

        assert_eq!(
            import_cutover_backfill(&mut store, &legacy_path, &mut reader, 1).unwrap(),
            ImportOutcome::Imported
        );
        assert_eq!(
            store
                .test_connection()
                .query_row(
                    "SELECT COUNT(*) FROM binding WHERE session_id IN (?1, ?2)",
                    params![HISTORY_PARENT, HISTORY_CHILD],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            0
        );
        assert_eq!(
            store
                .test_connection()
                .query_row(
                    "SELECT COUNT(*) FROM materialized_session WHERE session_id IN (?1, ?2)",
                    params![HISTORY_PARENT, HISTORY_CHILD],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            0
        );
        assert_eq!(
            store
                .test_connection()
                .query_row(
                    "SELECT parent_session_id, source_created_unix_ms, source_updated_unix_ms,
                            restore_eligible
                     FROM intent_session WHERE session_id = ?1",
                    [HISTORY_CHILD],
                    |row| {
                        Ok((
                            row.get::<_, Option<String>>(0)?,
                            row.get::<_, Option<i64>>(1)?,
                            row.get::<_, Option<i64>>(2)?,
                            row.get::<_, i64>(3)?,
                        ))
                    },
                )
                .unwrap(),
            (
                Some(HISTORY_PARENT.into()),
                Some(HISTORICAL_SOURCE_CREATED_MS + 1),
                Some(HISTORICAL_SOURCE_CREATED_MS + 10_000_000),
                0,
            )
        );

        let actor_before_history = time(ACTOR_BEFORE_HISTORY_SECONDS);
        assert!(HISTORICAL_SOURCE_CREATED_MS > actor_before_history.unix_ms);
        assert!(HISTORICAL_SOURCE_CREATED_MS as u64 > actor_before_history.monotonic_seconds);
        assert!(
            HISTORICAL_SOURCE_CREATED_MS + 10_000_000 > actor_before_history.unix_ms,
            "both persisted timestamps must be far ahead of the actor wall clock"
        );
        let mut actor = Actor::restore(store, "generation-a").unwrap();
        actor.handle(Command::Tick, actor_before_history).unwrap();

        assert!(actor.physically_active_bindings().is_empty());
        assert!(actor.liveness_candidates().is_empty());
        assert!(actor.list_priority(None, None).unwrap().is_empty());
        assert!(actor.restore_candidates().unwrap().is_empty());
        assert!(actor
            .projection(actor_before_history)
            .unwrap()
            .slots
            .is_empty());

        actor
            .handle(
                Command::Publisher(publisher(
                    PublisherKind::Event,
                    1,
                    json!({
                        "name": "session.status",
                        "session_id": HISTORY_PARENT,
                        "payload": {"status": {"type": "busy"}}
                    }),
                )),
                time(10_000_000),
            )
            .unwrap();
        actor
            .handle(
                Command::Liveness {
                    binding: binding(),
                    outcome: CollectorOutcome::Live(Location::new(14, "DP-1")),
                },
                time(10_000_001),
            )
            .unwrap();
        actor
            .handle(
                Command::Publisher(publisher(
                    PublisherKind::Event,
                    2,
                    json!({
                        "name": "session.created",
                        "session_id": HISTORY_PARENT,
                        "payload": {
                            "info": {
                                "id": HISTORY_PARENT,
                                "projectID": "project-live",
                                "directory": "/live/project",
                                "parentID": null,
                                "title": "Validated live parent",
                                "version": "1.18.1",
                                "time": {"created": 1, "updated": 1}
                            }
                        }
                    }),
                )),
                time(10_000_001),
            )
            .unwrap();
        actor
            .handle(
                Command::Publisher(publisher(
                    PublisherKind::Event,
                    3,
                    json!({
                        "name": "session.status",
                        "session_id": HISTORY_PARENT,
                        "payload": {"status": {"type": "idle"}}
                    }),
                )),
                time(10_000_001),
            )
            .unwrap();

        assert_eq!(
            actor
                .physically_active_bindings()
                .iter()
                .map(|binding| binding.session_id.as_str())
                .collect::<Vec<_>>(),
            vec![HISTORY_PARENT]
        );
        assert_eq!(
            actor
                .list_priority(None, None)
                .unwrap()
                .iter()
                .map(|row| row.session_id.as_str())
                .collect::<Vec<_>>(),
            vec![HISTORY_PARENT]
        );
        assert_eq!(
            actor.projection(time(10_000_001)).unwrap().slots,
            BTreeMap::from([(
                "4".into(),
                Slot {
                    color: Color::Idle,
                    degraded: false,
                },
            )])
        );

        actor
            .handle(
                Command::Liveness {
                    binding: binding(),
                    outcome: CollectorOutcome::Absent,
                },
                time(10_000_002),
            )
            .unwrap();
        assert_eq!(
            actor.restore_candidates().unwrap(),
            vec![RestoreCandidate {
                session_id: HISTORY_PARENT.into(),
                cwd: "/live/project".into(),
                profile: "personal".into(),
                title: "Validated live parent".into(),
                preferred_restore_workspace: Some(14),
                preferred_restore_monitor: Some("DP-1".into()),
            }]
        );

        fs::remove_file(legacy_path).unwrap();
    }
}
