use std::collections::BTreeMap;

use serde_json::Value;
use uuid::Uuid;

use crate::rpc::{ActiveKittyTarget, RestoreCandidate, SessionRow};

pub const MAX_SNAPSHOTS: usize = 4;
pub const SNAPSHOT_IDLE_SECONDS: u64 = 60;
pub const SNAPSHOT_ABSOLUTE_SECONDS: u64 = 5 * 60;
pub const MAX_SNAPSHOT_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_TOTAL_SNAPSHOT_BYTES: usize = 32 * 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd)]
pub enum PageOperation {
    List,
    MatchPrefix,
    ListPriority,
    RestoreCandidates,
    ActiveKittyTargets,
}

impl PageOperation {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::List => "list_page",
            Self::MatchPrefix => "match_prefix_page",
            Self::ListPriority => "list_priority_page",
            Self::RestoreCandidates => "restore_candidates_page",
            Self::ActiveKittyTargets => "active_kitty_targets_page",
        }
    }

    fn parse(value: &str) -> Option<Self> {
        match value {
            "list_page" => Some(Self::List),
            "match_prefix_page" => Some(Self::MatchPrefix),
            "list_priority_page" => Some(Self::ListPriority),
            "restore_candidates_page" => Some(Self::RestoreCandidates),
            "active_kitty_targets_page" => Some(Self::ActiveKittyTargets),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PageFilters {
    List {
        project: Option<String>,
    },
    MatchPrefix {
        prefix: String,
    },
    ListPriority {
        project: Option<String>,
        cwd: Option<String>,
    },
    RestoreCandidates,
    ActiveKittyTargets,
}

#[derive(Clone, Debug)]
pub enum PageRows {
    SessionRows(Vec<SessionRow>),
    RestoreCandidates(Vec<RestoreCandidate>),
    ActiveKittyTargets(Vec<ActiveKittyTarget>),
}

impl PageRows {
    pub fn len(&self) -> usize {
        match self {
            Self::SessionRows(rows) => rows.len(),
            Self::RestoreCandidates(rows) => rows.len(),
            Self::ActiveKittyTargets(rows) => rows.len(),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    pub fn row_value(&self, index: usize) -> Result<Value, PagingError> {
        let row = match self {
            Self::SessionRows(rows) => rows.get(index).map(serde_json::to_value),
            Self::RestoreCandidates(rows) => rows.get(index).map(serde_json::to_value),
            Self::ActiveKittyTargets(rows) => rows.get(index).map(serde_json::to_value),
        }
        .ok_or(PagingError::InvalidCursor)?;
        row.map_err(|_| PagingError::ResponseTooLarge)
    }

    fn serialized_bytes(&self) -> Result<usize, PagingError> {
        let encoded = match self {
            Self::SessionRows(rows) => serde_json::to_vec(rows),
            Self::RestoreCandidates(rows) => serde_json::to_vec(rows),
            Self::ActiveKittyTargets(rows) => serde_json::to_vec(rows),
        }
        .map_err(|_| PagingError::ResourceExhausted)?;
        Ok(encoded.len())
    }
}

#[derive(Clone, Debug)]
pub struct PageSnapshot {
    cursor_id: String,
    operation: PageOperation,
    filters: PageFilters,
    rows: PageRows,
    created_at: u64,
    last_used_at: u64,
    serialized_bytes: usize,
}

impl PageSnapshot {
    pub fn total(&self) -> usize {
        self.rows.len()
    }

    pub fn row_value(&self, index: usize) -> Result<Value, PagingError> {
        self.rows.row_value(index)
    }

    pub fn cursor(&self, offset: usize) -> String {
        format!(
            "paging-v1:{}:{}:{offset}",
            self.operation.as_str(),
            self.cursor_id
        )
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum PagingError {
    InvalidCursor,
    SnapshotExpired,
    ResourceExhausted,
    RowTooLarge,
    ResponseTooLarge,
}

#[derive(Default)]
pub struct PageRegistry {
    snapshots: BTreeMap<String, PageSnapshot>,
    total_bytes: usize,
}

impl PageRegistry {
    pub fn insert(
        &mut self,
        operation: PageOperation,
        filters: PageFilters,
        rows: PageRows,
        now: u64,
    ) -> Result<String, PagingError> {
        self.purge(now);
        let serialized_bytes = rows.serialized_bytes()?;
        if serialized_bytes > MAX_SNAPSHOT_BYTES
            || self.total_bytes.saturating_add(serialized_bytes) > MAX_TOTAL_SNAPSHOT_BYTES
        {
            return Err(PagingError::ResourceExhausted);
        }

        if self.snapshots.len() == MAX_SNAPSHOTS {
            self.evict_oldest();
        }
        let cursor_id = Uuid::new_v4().to_string();
        let cursor = format!("paging-v1:{}:{cursor_id}:0", operation.as_str());
        self.total_bytes += serialized_bytes;
        self.snapshots.insert(
            cursor_id.clone(),
            PageSnapshot {
                cursor_id,
                operation,
                filters,
                rows,
                created_at: now,
                last_used_at: now,
                serialized_bytes,
            },
        );
        Ok(cursor)
    }

    pub fn resolve(
        &mut self,
        cursor: &str,
        operation: PageOperation,
        filters: &PageFilters,
        now: u64,
    ) -> Result<PageSnapshot, PagingError> {
        self.purge(now);
        let (cursor_operation, snapshot_id, offset) = parse_cursor(cursor)?;
        if cursor_operation != operation {
            return Err(PagingError::InvalidCursor);
        }
        let snapshot = self
            .snapshots
            .get_mut(&snapshot_id)
            .ok_or(PagingError::SnapshotExpired)?;
        if snapshot.operation != operation
            || &snapshot.filters != filters
            || offset > snapshot.total()
        {
            return Err(PagingError::InvalidCursor);
        }
        snapshot.last_used_at = now;
        Ok(snapshot.clone())
    }

    pub fn cursor_offset(&self, cursor: &str) -> Result<usize, PagingError> {
        parse_cursor(cursor).map(|(_, _, offset)| offset)
    }

    pub(crate) fn discard_cursor(&mut self, cursor: &str) {
        if let Ok((_, id, _)) = parse_cursor(cursor) {
            self.remove(&id);
        }
    }

    pub fn purge(&mut self, now: u64) {
        let expired = self
            .snapshots
            .iter()
            .filter_map(|(id, snapshot)| {
                (now.saturating_sub(snapshot.last_used_at) >= SNAPSHOT_IDLE_SECONDS
                    || now.saturating_sub(snapshot.created_at) >= SNAPSHOT_ABSOLUTE_SECONDS)
                    .then_some(id.clone())
            })
            .collect::<Vec<_>>();
        for id in expired {
            self.remove(&id);
        }
    }

    fn evict_oldest(&mut self) {
        let oldest = self
            .snapshots
            .iter()
            .min_by_key(|(id, snapshot)| (snapshot.last_used_at, snapshot.created_at, *id))
            .map(|(id, _)| id.clone());
        if let Some(id) = oldest {
            self.remove(&id);
        }
    }

    fn remove(&mut self, id: &str) {
        if let Some(snapshot) = self.snapshots.remove(id) {
            self.total_bytes = self.total_bytes.saturating_sub(snapshot.serialized_bytes);
        }
    }
}

fn parse_cursor(cursor: &str) -> Result<(PageOperation, String, usize), PagingError> {
    let parts = cursor.split(':').collect::<Vec<_>>();
    let [prefix, operation, snapshot_id, offset] = parts.as_slice() else {
        return Err(PagingError::InvalidCursor);
    };
    if *prefix != "paging-v1" || Uuid::parse_str(snapshot_id).is_err() {
        return Err(PagingError::InvalidCursor);
    }
    Ok((
        PageOperation::parse(operation).ok_or(PagingError::InvalidCursor)?,
        (*snapshot_id).to_string(),
        offset.parse().map_err(|_| PagingError::InvalidCursor)?,
    ))
}
