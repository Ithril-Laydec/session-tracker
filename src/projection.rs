//! Pure state for validated, opted-in collection reads. All times are monotonic ms.
//! The caller validates operation/filter/limit/request ID and builds page snapshots.

use std::{
    collections::BTreeSet,
    io::{self, Write},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
};

use uuid::Uuid;

use crate::{
    paging::{
        PageFilters, PageOperation, MAX_SNAPSHOTS, MAX_SNAPSHOT_BYTES, MAX_TOTAL_SNAPSHOT_BYTES,
    },
    rpc::{ReplyEnvelope, SessionRow, MAX_REPLY_BYTES},
};

// Absolute admission lifetime, in injected monotonic milliseconds (not paging idle time).
pub const TICKET_TTL_MS: u64 = 60_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ProjectionError {
    ResourceExhausted,
    Expired,
    InvalidState,
    ResponseTooLarge,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProjectionPage {
    pub operation: PageOperation,
    pub filters: PageFilters,
    pub limit: u16,
}

#[derive(Debug)]
pub struct CapturedProjection {
    pub rows: Vec<SessionRow>,
    pub page: Option<ProjectionPage>,
    pub request_id: String,
}

#[derive(Debug)]
pub struct SourceJob {
    pub ticket: String,
    pub session_ids: BTreeSet<String>,
    pub cancelled: Arc<AtomicBool>,
}

#[derive(Debug, PartialEq)]
pub enum ProjectionPoll<'a> {
    Pending,
    Complete(&'a ReplyEnvelope),
    Expired,
}

enum State {
    Reserved,
    Pending(Option<CapturedProjection>),
    Complete(ReplyEnvelope, bool), // reply, delivered by a poll
}

struct Entry {
    ticket: String,
    admitted_at: u64,
    cancelled: Arc<AtomicBool>,
    bytes: usize,
    state: State,
}

impl Drop for Entry {
    fn drop(&mut self) {
        self.cancelled.store(true, Ordering::Release);
    }
}

#[derive(Default)]
pub struct ProjectionRegistry {
    entries: Vec<Entry>,
}

impl ProjectionRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn reserve(&mut self, now_ms: u64) -> Result<String, ProjectionError> {
        self.expire(now_ms);
        if self.entries.len() >= MAX_SNAPSHOTS {
            // Entries stay in admission order, including when timestamps tie.
            let oldest = self
                .entries
                .iter()
                .position(|entry| matches!(entry.state, State::Complete(_, true)))
                .ok_or(ProjectionError::ResourceExhausted)?;
            self.entries.remove(oldest);
        }
        let ticket = Uuid::new_v4().to_string();
        self.entries.push(Entry {
            ticket: ticket.clone(),
            admitted_at: now_ms,
            cancelled: Arc::new(AtomicBool::new(false)),
            bytes: 0,
            state: State::Reserved,
        });
        Ok(ticket)
    }

    /// Oversize capture discards the reservation; delayed attachment requires expire with fresh time.
    pub fn attach(
        &mut self,
        ticket: &str,
        rows: Vec<SessionRow>,
        page: Option<ProjectionPage>,
        request_id: String,
    ) -> Result<SourceJob, ProjectionError> {
        let limit = MAX_SNAPSHOT_BYTES.min(MAX_TOTAL_SNAPSHOT_BYTES - self.pending_bytes());
        let entry = self
            .entries
            .iter_mut()
            .find(|entry| entry.ticket == ticket)
            .ok_or(ProjectionError::Expired)?;
        if !matches!(entry.state, State::Reserved) {
            return Err(ProjectionError::InvalidState);
        }
        let mut budget = ByteBudget(limit);
        if serde_json::to_writer(&mut budget, &rows).is_err() {
            self.discard(ticket);
            return Err(ProjectionError::ResourceExhausted);
        }
        entry.bytes = limit - budget.0;
        let job = SourceJob {
            ticket: ticket.into(),
            session_ids: rows.iter().map(|row| row.session_id.clone()).collect(),
            cancelled: Arc::clone(&entry.cancelled),
        };
        entry.state = State::Pending(Some(CapturedProjection {
            rows,
            page,
            request_id,
        }));
        Ok(job)
    }

    pub fn take_for_completion(&mut self, ticket: &str, now_ms: u64) -> Option<CapturedProjection> {
        self.expire(now_ms);
        let entry = self
            .entries
            .iter_mut()
            .find(|entry| entry.ticket == ticket)?;
        let State::Pending(captured) = &mut entry.state else {
            return None;
        };
        entry.bytes = 0;
        captured.take()
    }

    pub fn pending_bytes(&self) -> usize {
        self.entries.iter().map(|entry| entry.bytes).sum()
    }

    /// On ResponseTooLarge, no reply is retained; retry with a small rejection or discard.
    pub fn complete(
        &mut self,
        ticket: &str,
        reply: ReplyEnvelope,
        now_ms: u64,
    ) -> Result<(), ProjectionError> {
        self.expire(now_ms);
        let entry = self
            .entries
            .iter_mut()
            .find(|entry| entry.ticket == ticket)
            .ok_or(ProjectionError::Expired)?;
        if !matches!(entry.state, State::Pending(_)) {
            return Err(ProjectionError::InvalidState);
        }
        if serde_json::to_writer(&mut ByteBudget(MAX_REPLY_BYTES), &reply).is_err() {
            return Err(ProjectionError::ResponseTooLarge);
        }
        entry.bytes = 0;
        entry.state = State::Complete(reply, false);
        Ok(())
    }

    pub fn poll(&mut self, ticket: &str, now_ms: u64) -> ProjectionPoll<'_> {
        self.expire(now_ms);
        let Some(entry) = self.entries.iter_mut().find(|entry| entry.ticket == ticket) else {
            return ProjectionPoll::Expired;
        };
        match &mut entry.state {
            State::Complete(reply, delivered) => {
                *delivered = true;
                ProjectionPoll::Complete(reply)
            }
            _ => ProjectionPoll::Pending,
        }
    }

    pub fn expire(&mut self, now_ms: u64) {
        self.entries.retain(|entry| {
            now_ms.saturating_sub(entry.admitted_at) < TICKET_TTL_MS
                && !entry.cancelled.load(Ordering::Acquire)
        });
    }

    pub fn discard(&mut self, ticket: &str) {
        self.entries.retain(|entry| entry.ticket != ticket);
    }

    pub fn cancel_all(&mut self) {
        self.entries.clear();
    }
}

// Count serialized bytes without allocating another buffer for the rows or reply.
struct ByteBudget(usize);

impl Write for ByteBudget {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(bytes.len())
            .ok_or_else(|| io::Error::other("projection byte limit exceeded"))?;
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}
