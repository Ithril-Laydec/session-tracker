use crate::{
    paging::{MAX_SNAPSHOT_BYTES, MAX_TOTAL_SNAPSHOT_BYTES},
    projection::{SourceJob, TICKET_TTL_MS},
    source::{FastSourceProjection, SourceError, SourceProjection, SourceStamp},
};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Weak,
    },
};

struct Refresh {
    id: String,
    ids: BTreeSet<String>,
    // The job/completion owns this flag until its lease is released; no owner means disposal.
    cancelled: Weak<AtomicBool>,
    epoch: u64,
    admitted: u64,
}

pub(crate) struct ActivityHints {
    stamp: Option<SourceStamp>,
    epoch: u64,
    values: BTreeMap<String, i64>,
    bytes: usize,
    pending: VecDeque<String>,
    members: BTreeSet<String>,
    pending_bytes: usize,
    active: Option<Refresh>,
    hint_limit: usize,
    pending_limit: usize,
}

impl Default for ActivityHints {
    fn default() -> Self {
        Self {
            stamp: None,
            epoch: 0,
            values: BTreeMap::new(),
            bytes: 0,
            pending: VecDeque::new(),
            members: BTreeSet::new(),
            pending_bytes: 0,
            active: None,
            hint_limit: MAX_TOTAL_SNAPSHOT_BYTES,
            pending_limit: MAX_SNAPSHOT_BYTES,
        }
    }
}

impl ActivityHints {
    fn hint_bytes(id: &str) -> usize {
        id.len() + 64
    }
    fn queue_bytes(id: &str) -> usize {
        id.len() * 2 + 96
    }
    fn clear_pending(&mut self) {
        self.pending.clear();
        self.members.clear();
        self.pending_bytes = 0;
    }
    fn remove(&mut self, id: &str) {
        if self.values.remove(id).is_some() {
            self.bytes -= Self::hint_bytes(id);
        }
    }
    pub fn cancel_all(&mut self) {
        if let Some(flag) = self
            .active
            .as_ref()
            .and_then(|active| active.cancelled.upgrade())
        {
            flag.store(true, Ordering::Release);
        }
        self.stamp = None;
        self.epoch = self.epoch.saturating_add(1);
        self.values.clear();
        self.bytes = 0;
        self.clear_pending();
    }
    pub fn get(&self, id: &str) -> Option<i64> {
        self.values.get(id).copied()
    }

    pub fn observe(&mut self, view: &FastSourceProjection, requested: &BTreeSet<String>) {
        if self.stamp.as_ref() != Some(&view.stamp) {
            self.cancel_all();
            self.stamp = Some(view.stamp.clone());
        }
        let present = |id: &str| view.sessions.get(id).is_some_and(|row| row.has_messages);
        for id in requested.iter().filter(|id| !present(id)) {
            self.remove(id);
            if let Some(active) = &mut self.active {
                active.ids.remove(id);
            }
        }
        self.pending.retain(|id| {
            if requested.contains(id) && !present(id) {
                self.members.remove(id);
                self.pending_bytes -= Self::queue_bytes(id);
                false
            } else {
                true
            }
        });
        for id in requested.iter().filter(|id| present(id)) {
            let active = self
                .active
                .as_ref()
                .is_some_and(|active| active.epoch == self.epoch && active.ids.contains(id));
            let bytes = Self::queue_bytes(id);
            if !active
                && !self.members.contains(id)
                && self.pending_bytes + bytes <= self.pending_limit
            {
                self.members.insert(id.clone());
                self.pending.push_back(id.clone());
                self.pending_bytes += bytes;
            }
        }
    }

    pub fn maintain(&mut self, now: u64) {
        let Some(active) = &self.active else {
            return;
        };
        if let Some(flag) = active.cancelled.upgrade() {
            if now.saturating_sub(active.admitted) >= TICKET_TTL_MS {
                flag.store(true, Ordering::Release);
            }
        } else {
            self.active = None;
        }
    }
    pub fn ready(&self) -> bool {
        self.active.is_none() && !self.pending.is_empty()
    }
    pub fn next(&mut self, now: u64) -> Option<SourceJob> {
        self.maintain(now);
        if !self.ready() {
            return None;
        }
        let mut ids = BTreeSet::new();
        for _ in 0..64 {
            let Some(id) = self.pending.pop_front() else {
                break;
            };
            self.members.remove(&id);
            self.pending_bytes -= Self::queue_bytes(&id);
            ids.insert(id);
        }
        let id = uuid::Uuid::new_v4().to_string();
        let cancelled = Arc::new(AtomicBool::new(false));
        self.active = Some(Refresh {
            id: id.clone(),
            ids: ids.clone(),
            cancelled: Arc::downgrade(&cancelled),
            epoch: self.epoch,
            admitted: now,
        });
        Some(SourceJob {
            ticket: id,
            session_ids: ids,
            cancelled,
        })
    }

    pub fn finish(
        &mut self,
        id: &str,
        result: &Result<SourceProjection, SourceError>,
        generation: u64,
        now: u64,
    ) -> bool {
        if self.active.as_ref().is_none_or(|active| active.id != id) {
            return false;
        }
        let active = self.active.take().unwrap();
        if active.epoch != self.epoch {
            return true;
        }
        let Ok(projection) = result else {
            self.clear_pending();
            return true;
        };
        if active
            .cancelled
            .upgrade()
            .is_none_or(|flag| flag.load(Ordering::Acquire))
            || now.saturating_sub(active.admitted) >= TICKET_TTL_MS
            || projection.generation != generation
            || projection.stamp.as_ref() != self.stamp.as_ref()
        {
            return true;
        }
        for id in &active.ids {
            self.remove(id);
            let Some(value) = projection
                .sessions
                .get(id)
                .and_then(|row| row.last_activity_at_unix_ms)
            else {
                continue;
            };
            let bytes = Self::hint_bytes(id);
            if bytes > self.hint_limit {
                continue;
            }
            while self.bytes + bytes > self.hint_limit {
                let victim = self
                    .values
                    .keys()
                    .find(|id| !active.ids.contains(*id))
                    .or_else(|| self.values.keys().next())
                    .unwrap()
                    .clone();
                self.remove(&victim);
            }
            self.values.insert(id.clone(), value);
            self.bytes += bytes;
        }
        true
    }
}

impl Drop for ActivityHints {
    fn drop(&mut self) {
        self.cancel_all();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::source::{read_fast_session_metadata, FastSessionMetadata, SourceValues};
    fn view(count: usize) -> FastSourceProjection {
        let dir = std::env::temp_dir().join(format!("hints-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir(&dir).unwrap();
        let path = dir.join("source.db");
        let db = rusqlite::Connection::open(&path).unwrap();
        db.execute_batch(include_str!("../tests/fixtures/activity-schema.sql"))
            .unwrap();
        db.execute_batch(include_str!("../tests/fixtures/source-cache.sql"))
            .unwrap();
        let mut result = read_fast_session_metadata(&path, &BTreeSet::new()).unwrap();
        drop(db);
        std::fs::remove_dir_all(dir).unwrap();
        result.sessions = (0..count)
            .map(|n| {
                (
                    format!("{n:03}"),
                    FastSessionMetadata {
                        title: String::new(),
                        has_messages: true,
                        latest_message_created_at_unix_ms: Some(1),
                    },
                )
            })
            .collect();
        result
    }
    fn result(
        view: &FastSourceProjection,
        ids: &BTreeSet<String>,
    ) -> Result<SourceProjection, SourceError> {
        Ok(SourceProjection {
            generation: 1,
            stamp: Some(view.stamp.clone()),
            sessions: ids
                .iter()
                .map(|id| {
                    (
                        id.clone(),
                        SourceValues {
                            title: String::new(),
                            last_activity_at_unix_ms: Some(9),
                        },
                    )
                })
                .collect(),
        })
    }
    #[test]
    fn overlap_is_fifo_and_expiry_keeps_occupancy_until_completion_or_disposal() {
        let view = view(200);
        let ids = view.sessions.keys().cloned().collect();
        let mut hints = ActivityHints::default();
        hints.observe(&view, &ids);
        let first = hints.next(0).unwrap();
        assert_eq!(first.session_ids.len(), 64);
        hints.observe(&view, &ids);
        assert_eq!(hints.pending.len(), 136);
        assert!(hints.next(1).is_none());
        assert!(hints.finish(&first.ticket, &result(&view, &first.session_ids), 1, 1));
        hints.observe(&view, &BTreeSet::from(["000".into()]));
        let second = hints.next(2).unwrap();
        assert_eq!(second.session_ids.first().unwrap(), "064");
        assert_eq!(second.session_ids.last().unwrap(), "127");
        let completion = Arc::clone(&second.cancelled);
        hints.maintain(60_002);
        assert!(completion.load(Ordering::Acquire));
        drop(second);
        assert!(hints.next(60_003).is_none());
        drop(completion);
        let last = hints.next(60_004).unwrap();
        assert_eq!(
            last.session_ids,
            (128..192).map(|id| format!("{id:03}")).collect()
        );
        assert!(hints.finish(&last.ticket, &Err(SourceError::Unavailable), 1, 60_005));
        assert!(hints.next(60_006).is_none());
        assert_eq!(hints.get("000"), Some(9));
        assert!(!hints.finish(&first.ticket, &result(&view, &first.session_ids), 1, 60_006));
    }
    #[test]
    fn budgets_and_namespace_fences_never_make_refresh_required_for_a_result() {
        let view = view(4);
        let ids = view.sessions.keys().cloned().collect();
        let mut hints = ActivityHints::default();
        hints.hint_limit = ActivityHints::hint_bytes("000");
        hints.pending_limit = 2 * ActivityHints::queue_bytes("000");
        hints.observe(&view, &ids);
        assert_eq!(hints.pending.len(), 2);
        let first = hints.next(0).unwrap();
        assert!(hints.finish(&first.ticket, &result(&view, &first.session_ids), 1, 0));
        assert_eq!(hints.values.len(), 1);
        assert!(hints.bytes <= hints.hint_limit && hints.pending_bytes <= hints.pending_limit);
        hints.observe(&view, &ids);
        let removed = hints.next(1).unwrap();
        let mut empty = result(&view, &removed.session_ids).unwrap();
        for value in empty.sessions.values_mut() {
            value.last_activity_at_unix_ms = None;
        }
        assert!(hints.finish(&removed.ticket, &Ok(empty), 1, 1));
        assert!(
            hints.values.is_empty(),
            "a completed None must remove an older hint"
        );
        hints.observe(&view, &ids);
        let stale = hints.next(1).unwrap();
        let replacement = super::tests::view(4);
        hints.observe(&replacement, &ids);
        assert!(stale.cancelled.load(Ordering::Acquire));
        assert!(hints.next(2).is_none());
        assert!(hints.finish(&stale.ticket, &result(&view, &stale.session_ids), 1, 2));
        assert!(hints.values.is_empty());
        let next = hints.next(3).unwrap();
        assert!(hints.finish(&next.ticket, &result(&replacement, &next.session_ids), 2, 3));
        assert!(
            hints.values.is_empty(),
            "wrong worker generation must not publish hints"
        );
        for stamp in [None, Some(view.stamp.clone())] {
            hints.observe(&replacement, &ids);
            let job = hints.next(4).unwrap();
            let mut invalid = result(&replacement, &job.session_ids).unwrap();
            invalid.stamp = stamp;
            assert!(hints.finish(&job.ticket, &Ok(invalid), 1, 4));
            assert!(
                hints.values.is_empty(),
                "missing/wrong actual provenance must not publish hints"
            );
        }
    }
}
