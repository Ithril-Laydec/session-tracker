use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    os::unix::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};

use crate::{
    import::{validate_opencode_source, OpenCodeSourceError, OpenCodeSqlitePageReader},
    paging::{MAX_SNAPSHOT_BYTES, MAX_TOTAL_SNAPSHOT_BYTES},
};
use rusqlite::{Connection, OpenFlags};

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SourceValues {
    pub title: String,
    pub last_activity_at_unix_ms: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SourceProjection {
    pub generation: u64,
    pub sessions: BTreeMap<String, SourceValues>,
    pub stamp: Option<SourceStamp>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SourceStamp {
    identity: Identity,
    schema: SchemaStamp,
}

impl SourceStamp {
    fn verify(&self, path: &Path, db: &Connection) -> Result<(), SourceError> {
        if schema_stamp(db)? != self.schema || Identity::read(path)? != self.identity {
            return Err(SourceError::Unavailable);
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FastSessionMetadata {
    pub title: String,
    pub has_messages: bool,
    pub latest_message_created_at_unix_ms: Option<i64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct FastSourceProjection {
    pub stamp: SourceStamp,
    pub sessions: BTreeMap<String, FastSessionMetadata>,
}

/// Current relational metadata only; never consults activity/cache revision tables.
pub fn read_fast_session_metadata(
    path: &Path,
    ids: &BTreeSet<String>,
) -> Result<FastSourceProjection, SourceError> {
    let identity = Identity::read(path)?;
    let reader = OpenCodeSqlitePageReader::open(&identity.path)?;
    #[cfg(test)]
    let mut reader = reader;
    #[cfg(test)]
    reader.connection.trace(Some(tests::trace));
    let stamp = SourceStamp {
        identity,
        schema: schema_stamp(&reader.connection)?,
    };
    let sessions = reader.read_fast_metadata(ids)?;
    reader.connection.execute_batch("ROLLBACK")?;
    stamp.verify(path, &reader.connection)?;
    Ok(FastSourceProjection { stamp, sessions })
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SourceError {
    Unavailable,
    Cancelled,
    ResourceExhausted,
}

pub trait SourceReader: Send {
    fn resolve(
        &mut self,
        ids: &BTreeSet<String>,
        cancelled: Arc<AtomicBool>,
    ) -> Result<SourceProjection, SourceError>;
    fn generation(&self) -> u64 {
        0
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct Identity {
    path: PathBuf,
    device: u64,
    inode: u64,
}

impl Identity {
    fn read(path: &Path) -> Result<Self, SourceError> {
        let path = fs::canonicalize(path).map_err(|_| SourceError::Unavailable)?;
        let metadata = fs::metadata(&path).map_err(|_| SourceError::Unavailable)?;
        if !metadata.is_file() {
            return Err(SourceError::Unavailable);
        }
        Ok(Self {
            path,
            device: metadata.dev(),
            inode: metadata.ino(),
        })
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct SchemaStamp {
    version: i64,
    markers: Vec<(String, String, Option<i64>)>,
}

fn schema_stamp(db: &Connection) -> Result<SchemaStamp, SourceError> {
    let version = db.query_row("PRAGMA schema_version", [], |row| row.get(0))?;
    let markers = db.prepare("SELECT 'migration',id,time_completed FROM migration UNION ALL SELECT 'data_migration',name,time_completed FROM data_migration ORDER BY 1,2")?
        .query_map([], |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)))?
        .collect::<Result<_, _>>()?;
    Ok(SchemaStamp { version, markers })
}

fn data_version(db: &Connection) -> Result<i64, SourceError> {
    Ok(db.query_row("PRAGMA data_version", [], |row| row.get(0))?)
}

#[derive(Eq, PartialEq)]
struct Signature {
    seq: Option<i64>,
    head: Option<String>,
    messages: i64,
    parts: i64,
}

impl Signature {
    fn headed(&self) -> bool {
        self.seq.is_some_and(|seq| seq >= 0)
            && self.head.as_ref().is_some_and(|head| !head.is_empty())
    }
}

struct Entry {
    signature: Signature,
    epoch: Option<i64>,
    activity: Option<i64>,
}

impl Entry {
    fn bytes(&self, id: &str) -> usize {
        Self::proof_bytes(id, self.signature.head.as_ref().map_or(0, String::len))
    }

    fn proof_bytes(id: &str, head_bytes: usize) -> usize {
        std::mem::size_of::<Self>() + 64 + id.len() + head_bytes
    }
}

pub struct CachedSourceReader {
    path: PathBuf,
    reader: Option<OpenCodeSqlitePageReader>,
    identity: Option<Identity>,
    schema: Option<SchemaStamp>,
    generation: u64,
    cache: BTreeMap<String, Entry>,
    bytes: usize,
    budget: usize,
}

impl CachedSourceReader {
    pub fn new(path: PathBuf) -> Self {
        Self {
            path,
            reader: None,
            identity: None,
            schema: None,
            generation: 0,
            cache: BTreeMap::new(),
            bytes: 0,
            budget: MAX_TOTAL_SNAPSHOT_BYTES,
        }
    }

    fn invalidate(&mut self) {
        self.reader = None;
        self.identity = None;
        self.schema = None;
        self.cache.clear();
        self.bytes = 0;
        self.generation = self.generation.saturating_add(1);
    }

    fn snapshot(
        &mut self,
        ids: &BTreeSet<String>,
        cancelled: &AtomicBool,
    ) -> Result<SourceProjection, SourceError> {
        let reader = self.reader.as_ref().unwrap();
        let db = &reader.connection;
        let before = data_version(db)?;
        db.execute_batch("BEGIN")?;
        // Pin a real read snapshot before considering any cache hit.
        validate_opencode_source(db)?;
        let observed = data_version(db)?;
        let schema = schema_stamp(db)?;
        if self
            .schema
            .as_ref()
            .is_some_and(|previous| previous != &schema)
        {
            return Err(SourceError::Unavailable);
        }
        reader.read_activity(&BTreeSet::new())?;
        db.prepare("SELECT e.aggregate_id,e.seq,h.id,h.aggregate_id,h.seq FROM event_sequence e, event h LIMIT 0")?;
        let mut sessions = BTreeMap::new();
        let mut staged = BTreeMap::new();
        let mut staged_bytes = 0;
        let mut result_bytes = 0;
        let ids_vec: Vec<_> = ids.iter().collect();
        for chunk in ids_vec.chunks(64) {
            if cancelled.load(Ordering::Acquire) {
                return Err(SourceError::Cancelled);
            }
            let requested = chunk.iter().map(|id| (**id).clone()).collect();
            let mut titles = reader.read_titles(&requested)?;
            let placeholders = std::iter::repeat_n("?", chunk.len())
                .collect::<Vec<_>>()
                .join(",");
            let sql = format!(
                "SELECT s.id,e.seq,h.id,
                (SELECT COUNT(*) FROM message WHERE session_id=s.id),
                (SELECT COUNT(*) FROM part WHERE session_id=s.id)
                FROM session s LEFT JOIN event_sequence e ON e.aggregate_id=s.id
                LEFT JOIN event h ON h.aggregate_id=e.aggregate_id AND h.seq=e.seq
                    AND NOT EXISTS (SELECT 1 FROM event newer
                        WHERE newer.aggregate_id=e.aggregate_id AND newer.seq>e.seq)
                WHERE s.id IN ({placeholders})"
            );
            let mut dirty = BTreeSet::new();
            let mut statement = db.prepare(&sql)?;
            let mut rows = statement.query(rusqlite::params_from_iter(chunk))?;
            while let Some(row) = rows.next()? {
                let id: String = row.get(0)?;
                let seq: Option<i64> = row.get(1)?;
                // Compare the SQLite-owned head before allocating a Rust proof string.
                let head = match row.get_ref(2)? {
                    rusqlite::types::ValueRef::Null => None,
                    rusqlite::types::ValueRef::Text(value) => Some(value),
                    _ => return Err(SourceError::Unavailable),
                };
                let messages: i64 = row.get(3)?;
                let parts: i64 = row.get(4)?;
                let title = titles.remove(&id).ok_or(SourceError::Unavailable)?;
                result_bytes += id.len() + title.len() + std::mem::size_of::<SourceValues>() + 64;
                if result_bytes > MAX_SNAPSHOT_BYTES {
                    return Err(SourceError::ResourceExhausted);
                }
                let hit = self.cache.get(&id).filter(|entry| {
                    entry.signature.seq == seq
                        && entry.signature.head.as_deref().map(str::as_bytes) == head
                        && entry.signature.messages == messages
                        && entry.signature.parts == parts
                        && (entry.signature.headed()
                            || (before == observed && entry.epoch == Some(observed)))
                });
                let activity = if let Some(entry) = hit {
                    entry.activity
                } else {
                    dirty.insert(id.clone());
                    let bytes = Entry::proof_bytes(&id, head.map_or(0, <[u8]>::len));
                    if bytes <= self.budget {
                        // Cache and staged proofs share one budget. Protect other requested hits;
                        // if no room remains, compute activity without retaining its proof.
                        while self.bytes + staged_bytes + bytes > self.budget {
                            let victim = self
                                .cache
                                .keys()
                                .find(|id| !ids.contains(*id))
                                .or_else(|| self.cache.get_key_value(&id).map(|(id, _)| id))
                                .cloned();
                            let Some(victim) = victim else {
                                break;
                            };
                            let old = self.cache.remove(&victim).unwrap();
                            self.bytes -= old.bytes(&victim);
                        }
                        if self.bytes + staged_bytes + bytes <= self.budget {
                            let head = head
                                .map(std::str::from_utf8)
                                .transpose()
                                .map_err(|_| SourceError::Unavailable)?
                                .map(str::to_owned);
                            staged.insert(
                                id.clone(),
                                Entry {
                                    signature: Signature {
                                        seq,
                                        head,
                                        messages,
                                        parts,
                                    },
                                    epoch: None,
                                    activity: None,
                                },
                            );
                            staged_bytes += bytes;
                        }
                    } else if let Some(old) = self.cache.remove(&id) {
                        self.bytes -= old.bytes(&id);
                    }
                    None
                };
                debug_assert!(self.bytes + staged_bytes <= self.budget);
                #[cfg(test)]
                tests::observe_proofs(
                    self.bytes
                        + staged
                            .iter()
                            .map(|(id, entry)| entry.bytes(id))
                            .sum::<usize>(),
                );
                sessions.insert(
                    id,
                    SourceValues {
                        title,
                        last_activity_at_unix_ms: activity,
                    },
                );
            }
            drop(rows);
            drop(statement);
            if !dirty.is_empty() {
                let activity = reader.read_activity(&dirty)?;
                for id in dirty {
                    let value = activity.get(&id).copied();
                    sessions.get_mut(&id).unwrap().last_activity_at_unix_ms = value;
                    if let Some(entry) = staged.get_mut(&id) {
                        entry.activity = value;
                    }
                }
            }
        }
        db.execute_batch("ROLLBACK")?;
        let after = data_version(db)?;
        let stamp = SourceStamp {
            identity: self.identity.as_ref().unwrap().clone(),
            schema,
        };
        stamp.verify(&self.path, db)?;
        if cancelled.load(Ordering::Acquire) {
            return Err(SourceError::Cancelled);
        }
        // A racing commit must not make old eventless values look current.
        let epoch = (before == observed && observed == after).then_some(observed);
        for (id, mut entry) in staged {
            entry.epoch = epoch;
            if let Some(old) = self.cache.remove(&id) {
                self.bytes -= old.bytes(&id);
            }
            let bytes = entry.bytes(&id);
            self.bytes += bytes;
            self.cache.insert(id, entry);
        }
        debug_assert!(self.bytes <= self.budget);
        for id in ids.iter().filter(|id| !sessions.contains_key(*id)) {
            if let Some(old) = self.cache.remove(id) {
                self.bytes -= old.bytes(id);
            }
        }
        self.schema = Some(stamp.schema.clone());
        Ok(SourceProjection {
            generation: self.generation,
            sessions,
            stamp: Some(stamp),
        })
    }
}

impl SourceReader for CachedSourceReader {
    fn resolve(
        &mut self,
        ids: &BTreeSet<String>,
        cancelled: Arc<AtomicBool>,
    ) -> Result<SourceProjection, SourceError> {
        if cancelled.load(Ordering::Acquire) {
            return Err(SourceError::Cancelled);
        }
        let result = (|| {
            let identity = Identity::read(&self.path)?;
            if self.identity.as_ref() != Some(&identity) {
                self.invalidate();
                let connection =
                    Connection::open_with_flags(&identity.path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
                connection.busy_timeout(Duration::from_millis(250))?;
                #[cfg(test)]
                let mut connection = connection;
                #[cfg(test)]
                connection.trace(Some(tests::trace));
                self.reader = Some(OpenCodeSqlitePageReader { connection });
                self.identity = Some(identity);
            }
            let flag = Arc::clone(&cancelled);
            self.reader
                .as_ref()
                .unwrap()
                .connection
                .progress_handler(1000, Some(move || flag.load(Ordering::Acquire)));
            self.snapshot(ids, &cancelled)
        })();
        let mut cleanup = Ok(());
        if let Some(reader) = &self.reader {
            reader.connection.progress_handler(0, None::<fn() -> bool>);
            if !reader.connection.is_autocommit() {
                cleanup = reader.connection.execute_batch("ROLLBACK");
            }
        }
        if cleanup.is_err() || matches!(result, Err(SourceError::Unavailable)) {
            self.invalidate();
        }
        if cancelled.load(Ordering::Acquire) {
            Err(SourceError::Cancelled)
        } else if cleanup.is_err() {
            Err(SourceError::Unavailable)
        } else {
            result
        }
    }

    fn generation(&self) -> u64 {
        self.generation
    }
}

impl From<rusqlite::Error> for SourceError {
    fn from(error: rusqlite::Error) -> Self {
        if error.sqlite_error_code() == Some(rusqlite::ErrorCode::OperationInterrupted) {
            Self::Cancelled
        } else {
            Self::Unavailable
        }
    }
}
impl From<OpenCodeSourceError> for SourceError {
    fn from(error: OpenCodeSourceError) -> Self {
        match error {
            OpenCodeSourceError::Sqlite(error) => error.into(),
            _ => Self::Unavailable,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use rusqlite::Connection;
    use std::{
        cell::{Cell, RefCell},
        fs,
    };

    type Hook = Box<dyn FnMut(&str)>;
    thread_local! {
        static QUERIES: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
        static HOOK: RefCell<Option<Hook>> = const { RefCell::new(None) };
        static PROOF_PEAK: Cell<usize> = const { Cell::new(0) };
    }
    pub(super) fn observe_proofs(bytes: usize) {
        PROOF_PEAK.with(|peak| peak.set(peak.get().max(bytes)));
    }
    pub(super) fn trace(sql: &str) {
        QUERIES.with(|queries| queries.borrow_mut().push(sql.into()));
        HOOK.with(|hook| {
            if let Some(hook) = hook.borrow_mut().as_mut() {
                hook(sql);
            }
        });
    }
    fn extractions() -> Vec<String> {
        QUERIES.with(|queries| {
            queries
                .borrow_mut()
                .drain(..)
                .filter(|query| query.starts_with("WITH messages AS MATERIALIZED"))
                .collect()
        })
    }
    struct Fixture {
        path: PathBuf,
        writer: Connection,
    }
    impl Fixture {
        fn new() -> Self {
            QUERIES.with(|queries| queries.borrow_mut().clear());
            HOOK.with(|hook| *hook.borrow_mut() = None);
            PROOF_PEAK.with(|peak| peak.set(0));
            let dir = std::env::temp_dir().join(format!("source-cache-{}", uuid::Uuid::new_v4()));
            fs::create_dir(&dir).unwrap();
            let path = dir.join("source.db");
            let writer = Connection::open(&path).unwrap();
            writer
                .execute_batch(include_str!("../tests/fixtures/activity-schema.sql"))
                .unwrap();
            writer
                .execute_batch(include_str!("../tests/fixtures/source-cache.sql"))
                .unwrap();
            Self { path, writer }
        }
        fn reader(&self) -> CachedSourceReader {
            CachedSourceReader::new(self.path.clone())
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            HOOK.with(|hook| *hook.borrow_mut() = None);
            fs::remove_dir_all(self.path.parent().unwrap()).unwrap();
        }
    }
    fn read(reader: &mut CachedSourceReader, ids: &[&str]) -> SourceProjection {
        reader
            .resolve(
                &ids.iter().map(|id| id.to_string()).collect(),
                Arc::new(AtomicBool::new(false)),
            )
            .unwrap()
    }
    fn complete(db: &Connection, id: &str, time: i64) {
        db.execute_batch("BEGIN").unwrap();
        db.execute("UPDATE message SET data=json_object('role','assistant','time',json_object('completed',?2)) WHERE session_id=?1", rusqlite::params![id,time]).unwrap();
        db.execute(
            "UPDATE event_sequence SET seq=seq+1 WHERE aggregate_id=?1",
            [id],
        )
        .unwrap();
        db.execute("INSERT INTO event SELECT aggregate_id||'-'||seq,aggregate_id,seq,'message.updated','{}' FROM event_sequence WHERE aggregate_id=?1", [id]).unwrap();
        db.execute_batch("COMMIT").unwrap();
    }
    fn reimport(db: &Connection) {
        db.execute_batch("BEGIN; DELETE FROM message WHERE id='e'; INSERT INTO message(id,session_id,time_created,data) VALUES('e','e',400,'{\"role\":\"user\"}'); UPDATE session SET title='New' WHERE id='e'; COMMIT").unwrap();
    }
    #[test]
    fn warm_source_does_not_extract_historical_json_again() {
        let fixture = Fixture::new();
        let mut reader = fixture.reader();
        let first = read(&mut reader, &["a", "b", "e"]);
        assert_eq!(first.sessions["a"].last_activity_at_unix_ms, Some(100));
        assert_eq!(extractions().len(), 1);
        assert_eq!(read(&mut reader, &["a", "b", "e"]), first);
        assert!(
            extractions().is_empty(),
            "warm source must not rescan historical JSON"
        );
        assert!(reader
            .reader
            .as_ref()
            .unwrap()
            .connection
            .execute("DELETE FROM message", [])
            .is_err());
        let checkpoint = fixture
            .writer
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
                row.get::<_, i64>(0)
            })
            .unwrap();
        assert_eq!(
            checkpoint, 0,
            "no source read transaction may remain pinned"
        );
    }

    #[test]
    fn headed_cache_tracks_revisions_counts_and_decreasing_milestones() {
        let fixture = Fixture::new();
        let mut reader = fixture.reader();
        read(&mut reader, &["a", "b"]);
        extractions();
        fixture
            .writer
            .execute_batch("UPDATE session SET title='Renamed' WHERE id='b'")
            .unwrap();
        assert_eq!(
            read(&mut reader, &["a", "b"]).sessions["b"].title,
            "Renamed"
        );
        assert!(extractions().is_empty());
        for value in [450, 350] {
            complete(&fixture.writer, "a", value);
            assert_eq!(
                read(&mut reader, &["a", "b"]).sessions["a"].last_activity_at_unix_ms,
                Some(value)
            );
            let queries = extractions();
            assert_eq!(queries.len(), 1);
            assert!(queries[0].contains("'a'") && !queries[0].contains("'b'"));
        }
        fixture.writer.execute_batch("INSERT INTO message(id,session_id,time_created,data) VALUES('imported','b',900,'{\"role\":\"user\"}')").unwrap();
        assert_eq!(
            read(&mut reader, &["b"]).sessions["b"].last_activity_at_unix_ms,
            Some(900)
        );
        fixture
            .writer
            .execute_batch("DELETE FROM message WHERE id='imported'")
            .unwrap();
        assert_eq!(
            read(&mut reader, &["b"]).sessions["b"].last_activity_at_unix_ms,
            Some(200)
        );
    }

    #[test]
    fn eventless_and_inconsistent_heads_refresh_after_equal_count_reimports() {
        for state in ["eventless", "missing-head", "ahead-of-sequence"] {
            let fixture = Fixture::new();
            if state != "eventless" {
                fixture
                    .writer
                    .execute_batch("INSERT INTO event_sequence VALUES('e',1,NULL)")
                    .unwrap();
            }
            if state == "ahead-of-sequence" {
                fixture.writer.execute_batch("INSERT INTO event VALUES ('e1','e',1,'message.updated','{}'),('e2','e',2,'message.updated','{}')").unwrap();
            }
            let mut reader = fixture.reader();
            assert_eq!(
                read(&mut reader, &["e"]).sessions["e"].last_activity_at_unix_ms,
                Some(300)
            );
            extractions();
            reimport(&fixture.writer);
            assert_eq!(
                read(&mut reader, &["e"]).sessions["e"].last_activity_at_unix_ms,
                Some(400)
            );
            assert_eq!(extractions().len(), 1);
        }
    }

    #[test]
    fn construction_absence_and_unavailability_are_distinct() {
        let fixture = Fixture::new();
        let mut reader = fixture.reader();
        assert!(reader.reader.is_none());
        assert_eq!(reader.generation(), 0);
        fixture
            .writer
            .execute_batch("DELETE FROM message WHERE id='e'")
            .unwrap();
        let empty = read(&mut reader, &["e", "missing"]);
        assert_eq!(empty.sessions["e"].last_activity_at_unix_ms, None);
        assert!(!empty.sessions.contains_key("missing"));
        extractions();
        read(&mut reader, &["e"]);
        assert!(extractions().is_empty());
        fixture
            .writer
            .execute_batch("DELETE FROM session WHERE id='e'")
            .unwrap();
        assert!(read(&mut reader, &["e"]).sessions.is_empty());
        let generation = reader.generation();
        fs::rename(&fixture.path, fixture.path.with_extension("removed")).unwrap();
        assert_eq!(
            reader.resolve(&BTreeSet::new(), Arc::new(AtomicBool::new(false))),
            Err(SourceError::Unavailable)
        );
        assert!(reader.generation() > generation);
    }

    #[test]
    fn schema_and_migration_changes_invalidate_the_generation() {
        let fixture = Fixture::new();
        let mut reader = fixture.reader();
        for change in [
            "CREATE TABLE extra(x)",
            "INSERT INTO data_migration VALUES('changed',1)",
            "UPDATE migration SET time_completed=2",
        ] {
            read(&mut reader, &["a"]);
            let generation = reader.generation();
            fixture.writer.execute_batch(change).unwrap();
            assert_eq!(
                reader.resolve(&BTreeSet::new(), Arc::new(AtomicBool::new(false))),
                Err(SourceError::Unavailable)
            );
            assert!(reader.generation() > generation);
            assert_eq!(
                read(&mut reader, &["a"]).sessions["a"].last_activity_at_unix_ms,
                Some(100)
            );
        }
    }

    #[test]
    fn source_replacement_during_a_job_is_rejected_then_reopened() {
        let fixture = Fixture::new();
        let replacement = Fixture::new();
        fixture
            .writer
            .execute_batch("PRAGMA journal_mode=DELETE")
            .unwrap();
        replacement
            .writer
            .execute_batch(
                "UPDATE message SET time_created=900 WHERE id='a'; PRAGMA journal_mode=DELETE",
            )
            .unwrap();
        let mut reader = fixture.reader();
        let (from, to) = (replacement.path.clone(), fixture.path.clone());
        let mut fired = false;
        HOOK.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move |sql| {
                if !fired && sql.starts_with("WITH messages") {
                    fs::rename(&from, &to).unwrap();
                    fired = true;
                }
            }))
        });
        assert_eq!(
            reader.resolve(
                &BTreeSet::from(["a".into()]),
                Arc::new(AtomicBool::new(false))
            ),
            Err(SourceError::Unavailable)
        );
        let generation = reader.generation();
        HOOK.with(|hook| *hook.borrow_mut() = None);
        assert_eq!(
            read(&mut reader, &["a"]).sessions["a"].last_activity_at_unix_ms,
            Some(900)
        );
        assert!(reader.generation() > generation);
    }

    #[test]
    fn snapshot_races_never_relabel_old_eventless_values_as_new() {
        for during_backfill in [false, true] {
            let fixture = Fixture::new();
            let mut reader = fixture.reader();
            if !during_backfill {
                read(&mut reader, &["e"]);
            }
            let writer = Connection::open(&fixture.path).unwrap();
            let mut fired = false;
            HOOK.with(|hook| {
                *hook.borrow_mut() = Some(Box::new(move |sql| {
                    let target = if during_backfill {
                        sql.starts_with("WITH messages")
                    } else {
                        sql == "BEGIN"
                    };
                    if target && !fired {
                        reimport(&writer);
                        fired = true;
                    }
                }))
            });
            let first = read(&mut reader, &["e"]);
            assert_eq!(
                first.sessions["e"].last_activity_at_unix_ms,
                Some(if during_backfill { 300 } else { 400 })
            );
            assert_eq!(
                first.sessions["e"].title,
                if during_backfill { "E" } else { "New" }
            );
            assert_eq!(reader.cache["e"].epoch, None);
            HOOK.with(|hook| *hook.borrow_mut() = None);
            assert_eq!(
                read(&mut reader, &["e"]).sessions["e"].last_activity_at_unix_ms,
                Some(400)
            );
        }
    }

    #[test]
    fn cancellation_interrupts_sql_and_does_not_poison_the_next_job() {
        let fixture = Fixture::new();
        let mut reader = fixture.reader();
        let ids = BTreeSet::from(["a".into()]);
        assert_eq!(
            reader.resolve(&ids, Arc::new(AtomicBool::new(true))),
            Err(SourceError::Cancelled)
        );
        assert!(reader.reader.is_none());
        read(&mut reader, &["a"]);
        fixture.writer.execute_batch("UPDATE message SET data='{\"role\":\"assistant\"}' WHERE id='a'; WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<512) INSERT INTO part(id,session_id,message_id,data) SELECT 'p'||x,'a','a','{\"type\":\"text\",\"time\":{\"end\":999}}' FROM n").unwrap();
        let cancelled = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&cancelled);
        HOOK.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move |sql| {
                if sql.starts_with("WITH messages") {
                    flag.store(true, Ordering::Release);
                }
            }))
        });
        assert_eq!(reader.resolve(&ids, cancelled), Err(SourceError::Cancelled));
        HOOK.with(|hook| *hook.borrow_mut() = None);
        assert_eq!(reader.cache["a"].activity, Some(100));
        let db = &reader.reader.as_ref().unwrap().connection;
        assert!(db.is_autocommit());
        assert_eq!(db.query_row("WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x<1000) SELECT sum(x) FROM n",[],|row| row.get::<_,i64>(0)).unwrap(),500500);
        assert_eq!(
            read(&mut reader, &["a"]).sessions["a"].last_activity_at_unix_ms,
            Some(999)
        );
    }

    #[test]
    fn budget_eviction_and_oversized_entries_recompute_without_false_absence() {
        let fixture = Fixture::new();
        let mut reader = fixture.reader();
        reader.budget = 256;
        read(&mut reader, &["a"]);
        read(&mut reader, &["b"]);
        assert_eq!(reader.cache.len(), 1);
        assert!(reader.bytes <= reader.budget);
        extractions();
        assert_eq!(
            read(&mut reader, &["a"]).sessions["a"].last_activity_at_unix_ms,
            Some(100)
        );
        assert_eq!(extractions().len(), 1);
        let mut reader = fixture.reader();
        reader.budget = 1;
        for _ in 0..2 {
            assert_eq!(
                read(&mut reader, &["a"]).sessions["a"].last_activity_at_unix_ms,
                Some(100)
            );
            assert!(reader.cache.is_empty());
        }
    }

    #[test]
    fn eviction_keeps_a_fitting_requested_working_set() {
        let fixture = Fixture::new();
        fixture.writer.execute_batch("INSERT INTO session VALUES ('z',NULL,'/p','Z',0,1,1); INSERT INTO message(id,session_id,time_created,data) VALUES ('z','z',900,'{\"role\":\"user\"}')").unwrap();
        let mut reader = fixture.reader();
        read(&mut reader, &["b", "z"]);
        reader.budget = reader.cache["b"].bytes("b") * 2;
        extractions();
        let first = read(&mut reader, &["a", "b"]);
        assert_eq!(extractions().len(), 1);
        assert_eq!(read(&mut reader, &["a", "b"]), first);
        assert!(
            extractions().is_empty(),
            "unrequested z must not evict requested b"
        );
        assert!(!reader.cache.contains_key("z"));
        assert!(reader.bytes <= reader.budget);
    }

    #[test]
    fn proof_memory_is_bounded_while_decoding_and_staging_multiple_batches() {
        let fixture = Fixture::new();
        let mut ids = BTreeSet::from(["b".to_string(), "big".to_string()]);
        fixture.writer.execute_batch("BEGIN").unwrap();
        for index in 0..130 {
            let id = if index == 129 {
                "big".into()
            } else {
                format!("p{index:03}")
            };
            let head = format!("{id}{}", "h".repeat(if index == 129 { 4096 } else { 256 }));
            fixture
                .writer
                .execute("INSERT INTO session VALUES (?1,NULL,'/p',?1,0,1,1)", [&id])
                .unwrap();
            fixture.writer.execute("INSERT INTO message(id,session_id,time_created,data) VALUES (?1,?1,?2,'{\"role\":\"user\"}')", rusqlite::params![id,1000+index]).unwrap();
            fixture
                .writer
                .execute("INSERT INTO event_sequence VALUES (?1,1,NULL)", [&id])
                .unwrap();
            fixture
                .writer
                .execute(
                    "INSERT INTO event VALUES (?1,?2,1,'message.updated','{}')",
                    rusqlite::params![head, id],
                )
                .unwrap();
            ids.insert(id);
        }
        fixture.writer.execute_batch("COMMIT").unwrap();
        let mut reader = fixture.reader();
        reader.budget = 1024;
        read(&mut reader, &["b"]);
        let result = reader
            .resolve(&ids, Arc::new(AtomicBool::new(false)))
            .unwrap();
        assert_eq!(result.sessions.len(), 131);
        for index in 0..129 {
            assert_eq!(
                result.sessions[&format!("p{index:03}")].last_activity_at_unix_ms,
                Some(1000 + index)
            );
        }
        assert_eq!(result.sessions["big"].last_activity_at_unix_ms, Some(1129));
        assert!(!reader.cache.contains_key("big"));
        let peak = PROOF_PEAK.with(Cell::get);
        assert!(
            peak > 0 && peak <= reader.budget,
            "owned cache + decoded/staged proofs peaked at {peak} bytes for a {} byte budget",
            reader.budget
        );
        assert!(reader.bytes <= reader.budget);
        extractions();
        assert_eq!(
            read(&mut reader, &["big"]).sessions["big"].last_activity_at_unix_ms,
            Some(1129)
        );
        assert_eq!(
            extractions().len(),
            1,
            "skipped proof admission must cause recomputation, not false absence"
        );
    }

    #[test]
    fn fast_metadata_distinguishes_latest_invalid_zero_empty_and_missing_without_history_tables() {
        let fixture = Fixture::new();
        fixture.writer.execute_batch("INSERT INTO message(id,session_id,time_created,data) VALUES ('newest','a',9223372036854775807,'{}'); UPDATE message SET time_created=0 WHERE id='b'; DELETE FROM message WHERE id='e'; DROP TABLE part; DROP TABLE event; DROP TABLE event_sequence; ALTER TABLE message DROP COLUMN data;").unwrap();
        let ids = BTreeSet::from(["a".into(), "b".into(), "e".into(), "missing".into()]);
        let view = read_fast_session_metadata(&fixture.path, &ids).unwrap();
        assert_eq!(view.sessions.len(), 3);
        assert_eq!(view.sessions["a"].title, "A");
        assert!(view.sessions["a"].has_messages);
        assert_eq!(view.sessions["a"].latest_message_created_at_unix_ms, None);
        assert_eq!(
            view.sessions["b"].latest_message_created_at_unix_ms,
            Some(0)
        );
        assert!(!view.sessions["e"].has_messages);
        assert_eq!(view.sessions["e"].latest_message_created_at_unix_ms, None);
        assert!(!view.sessions.contains_key("missing"));
    }

    #[test]
    fn fast_metadata_batches_covering_index_seeks_without_sort_or_history_scan() {
        let fixture = Fixture::new();
        let mut ids = BTreeSet::new();
        fixture.writer.execute_batch("BEGIN").unwrap();
        for index in 0..129 {
            let id = format!("q{index:03}");
            fixture
                .writer
                .execute("INSERT INTO session VALUES (?1,NULL,'/p',?1,0,1,1)", [&id])
                .unwrap();
            fixture.writer.execute("INSERT INTO message(id,session_id,time_created,data) VALUES (?1,?1,?2,'not JSON')", rusqlite::params![id,index]).unwrap();
            ids.insert(id);
        }
        fixture.writer.execute_batch("COMMIT").unwrap();
        let view = read_fast_session_metadata(&fixture.path, &ids).unwrap();
        assert_eq!(view.sessions.len(), 129);
        assert_eq!(
            view.sessions["q128"].latest_message_created_at_unix_ms,
            Some(128)
        );
        let queries = QUERIES.with(|queries| {
            queries
                .borrow()
                .iter()
                .filter(|query| query.starts_with("SELECT s.id, s.title,"))
                .cloned()
                .collect::<Vec<_>>()
        });
        assert_eq!(queries.len(), 3);
        for query in queries {
            let plan = fixture
                .writer
                .prepare(&format!("EXPLAIN QUERY PLAN {query}"))
                .unwrap()
                .query_map([], |row| row.get::<_, String>(3))
                .unwrap()
                .collect::<Result<Vec<_>, _>>()
                .unwrap();
            assert!(plan.iter().any(|step| step.contains("SEARCH m USING COVERING INDEX message_session_time_created_id_idx (session_id=?)")), "{plan:?}");
            assert!(plan.iter().any(|step| step.contains("SEARCH presence USING COVERING INDEX message_session_time_created_id_idx (session_id=?)")), "{plan:?}");
            assert!(
                !plan
                    .iter()
                    .any(|step| step.starts_with("SCAN ") || step.contains("TEMP B-TREE")),
                "{plan:?}"
            );
        }
    }

    #[test]
    fn fast_metadata_validates_stored_timestamps_without_coercion() {
        let fixture = Fixture::new();
        let ids = BTreeSet::from(["a".into()]);
        for (literal, expected) in [
            ("0", Some(0)),
            ("8640000000000000", Some(8_640_000_000_000_000)),
            ("8640000000000001", None),
            ("9223372036854775807", None),
            ("-1", None),
            ("100.5", None),
            ("'invalid'", None),
        ] {
            fixture
                .writer
                .execute_batch(&format!(
                    "UPDATE message SET time_created={literal} WHERE id='a'"
                ))
                .unwrap();
            let view = read_fast_session_metadata(&fixture.path, &ids).unwrap();
            assert!(view.sessions["a"].has_messages);
            assert_eq!(
                view.sessions["a"].latest_message_created_at_unix_ms, expected,
                "{literal}"
            );
        }
        fixture.writer.execute_batch("DROP TABLE message; CREATE TABLE message(id TEXT PRIMARY KEY,session_id TEXT,time_created INTEGER); CREATE INDEX message_session_time_created_id_idx ON message(session_id,time_created,id); INSERT INTO message VALUES ('a','a',NULL)").unwrap();
        let view = read_fast_session_metadata(&fixture.path, &ids).unwrap();
        assert!(view.sessions["a"].has_messages);
        assert_eq!(view.sessions["a"].latest_message_created_at_unix_ms, None);
    }

    #[test]
    fn fast_and_precise_stamps_match_and_ignore_ordinary_writes_but_track_schema_markers() {
        let fixture = Fixture::new();
        let ids = BTreeSet::from(["a".into()]);
        let first = read_fast_session_metadata(&fixture.path, &ids).unwrap();
        let mut reader = fixture.reader();
        assert_eq!(read(&mut reader, &["a"]).stamp.as_ref(), Some(&first.stamp));
        fixture.writer.execute_batch("UPDATE session SET title='New',time_updated=99999 WHERE id='a'; UPDATE message SET time_created=123,time_updated=99999 WHERE id='a'").unwrap();
        let next = read_fast_session_metadata(&fixture.path, &ids).unwrap();
        assert_eq!(next.stamp, first.stamp);
        assert_eq!(next.sessions["a"].title, "New");
        assert_eq!(
            next.sessions["a"].latest_message_created_at_unix_ms,
            Some(123)
        );
        let mut stamp = next.stamp;
        for change in [
            "CREATE TABLE new_schema(x)",
            "INSERT INTO data_migration VALUES('new',1)",
            "UPDATE migration SET time_completed=2",
        ] {
            fixture.writer.execute_batch(change).unwrap();
            let changed = read_fast_session_metadata(&fixture.path, &ids)
                .unwrap()
                .stamp;
            assert_ne!(changed, stamp);
            stamp = changed;
        }
    }

    #[test]
    fn fast_metadata_is_readonly_and_keeps_title_and_creation_in_one_wal_snapshot() {
        let fixture = Fixture::new();
        let ids = BTreeSet::from(["a".into()]);
        let before = (
            fs::read(&fixture.path).unwrap(),
            fs::read(fixture.path.with_extension("db-wal")).unwrap(),
        );
        let original = read_fast_session_metadata(&fixture.path, &ids).unwrap();
        assert_eq!(
            (
                fs::read(&fixture.path).unwrap(),
                fs::read(fixture.path.with_extension("db-wal")).unwrap()
            ),
            before
        );
        let writer = Connection::open(&fixture.path).unwrap();
        let mut fired = false;
        HOOK.with(|hook| *hook.borrow_mut() = Some(Box::new(move |sql| {
            if !fired && sql.starts_with("SELECT s.id, s.title,") {
                writer.execute_batch("BEGIN; UPDATE session SET title='Later' WHERE id='a'; UPDATE message SET time_created=999 WHERE id='a'; COMMIT").unwrap();
                fired=true;
            }
        })));
        assert_eq!(
            read_fast_session_metadata(&fixture.path, &ids).unwrap(),
            original
        );
        HOOK.with(|hook| *hook.borrow_mut() = None);
        let later = read_fast_session_metadata(&fixture.path, &ids).unwrap();
        assert_eq!(later.stamp, original.stamp);
        assert_eq!(later.sessions["a"].title, "Later");
        assert_eq!(
            later.sessions["a"].latest_message_created_at_unix_ms,
            Some(999)
        );
        assert_eq!(
            fixture
                .writer
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn fast_stamp_rejects_replacement_during_lookup_and_precise_stamp_comes_from_actual_read() {
        let fixture = Fixture::new();
        let replacement = Fixture::new();
        fixture
            .writer
            .execute_batch("PRAGMA journal_mode=DELETE")
            .unwrap();
        replacement
            .writer
            .execute_batch("PRAGMA journal_mode=DELETE")
            .unwrap();
        let ids = BTreeSet::from(["a".into()]);
        let original = read_fast_session_metadata(&fixture.path, &ids)
            .unwrap()
            .stamp;
        let mut queued_reader = fixture.reader();
        let (from, to) = (replacement.path.clone(), fixture.path.clone());
        let mut fired = false;
        HOOK.with(|hook| {
            *hook.borrow_mut() = Some(Box::new(move |sql| {
                if !fired && sql.starts_with("SELECT s.id, s.title,") {
                    fs::rename(&from, &to).unwrap();
                    fired = true;
                }
            }))
        });
        assert_eq!(
            read_fast_session_metadata(&fixture.path, &ids),
            Err(SourceError::Unavailable)
        );
        HOOK.with(|hook| *hook.borrow_mut() = None);
        let actual = read_fast_session_metadata(&fixture.path, &ids)
            .unwrap()
            .stamp;
        assert_ne!(original, actual);
        assert_eq!(read(&mut queued_reader, &["a"]).stamp, Some(actual));
    }

    #[test]
    fn fast_metadata_fails_closed_for_source_title_and_schema_errors() {
        let fixture = Fixture::new();
        let ids = BTreeSet::from(["a".into()]);
        assert_eq!(
            read_fast_session_metadata(&fixture.path.with_extension("missing"), &ids),
            Err(SourceError::Unavailable)
        );
        fixture
            .writer
            .execute_batch("UPDATE session SET title=CAST('bad' AS BLOB) WHERE id='a'")
            .unwrap();
        assert_eq!(
            read_fast_session_metadata(&fixture.path, &ids),
            Err(SourceError::Unavailable)
        );
        fixture
            .writer
            .execute_batch("UPDATE session SET title='A' WHERE id='a'; DROP TABLE message")
            .unwrap();
        assert_eq!(
            read_fast_session_metadata(&fixture.path, &ids),
            Err(SourceError::Unavailable)
        );
        // Existing title-only lookup still does not require activity/message tables.
        assert_eq!(
            crate::import::read_session_titles(&fixture.path, &ids).unwrap()["a"],
            "A"
        );
    }
}
