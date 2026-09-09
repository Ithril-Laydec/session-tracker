use std::{
    collections::{BTreeMap, BTreeSet},
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};

use rusqlite::{
    types::ValueRef, Connection, ErrorCode, OpenFlags, OptionalExtension, TransactionBehavior,
};
use sha2::{Digest, Sha256};

use crate::source::{FastSessionMetadata, SourceError};
use crate::store::{Store, StoreError};

#[cfg(test)]
thread_local! {
    static TITLE_QUERY_TRACE: std::cell::RefCell<Option<Vec<String>>> = const { std::cell::RefCell::new(None) };
}

#[cfg(test)]
fn start_title_query_trace() {
    TITLE_QUERY_TRACE.with(|trace| {
        assert!(
            trace.borrow().is_none(),
            "title query tracing is already enabled"
        );
        *trace.borrow_mut() = Some(Vec::new());
    });
}

#[cfg(test)]
fn take_title_query_trace() -> Vec<String> {
    TITLE_QUERY_TRACE.with(|trace| {
        trace
            .borrow_mut()
            .take()
            .expect("title query tracing must be enabled")
    })
}

#[cfg(test)]
fn record_title_query(sql: &str) {
    TITLE_QUERY_TRACE.with(|trace| {
        if let Some(queries) = trace.borrow_mut().as_mut() {
            queries.push(sql.to_owned());
        }
    });
}

pub const LEGACY_IMPORT_MARKER: &str = "legacy-session-tracker-v1";
pub const CUTOVER_BACKFILL_MARKER: &str = "cutover-backfill-v2";
#[cfg(test)]
pub const PARENT_REPAIR_MARKER: &str = "parent-relationships-v4";
pub const OPENCODE_SESSION_USAGE_MIGRATION: &str = "20260510033149_session_usage";
pub const OPENCODE_PAGE_SIZE: usize = 500;
pub const CUTOVER_RETRY_DELAYS_MS: [u64; 3] = [100, 250, 500];
const OPENCODE_PAGE_LIMIT: i64 = OPENCODE_PAGE_SIZE as i64;

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct OpenCodePageCursor {
    pub time_created: Option<i64>,
    pub id: String,
}

#[derive(Clone, Debug, PartialEq)]
pub struct OpenCodeSession {
    pub id: String,
    pub parent_id: Option<String>,
    pub directory: Option<String>,
    pub title: String,
    pub cost: f64,
    pub time_created: Option<i64>,
    pub time_updated: Option<i64>,
}

#[derive(Clone, Debug, PartialEq)]
pub struct OpenCodeSessionPage {
    pub sessions: Vec<OpenCodeSession>,
    pub next_cursor: Option<OpenCodePageCursor>,
}

#[derive(Debug)]
pub enum OpenCodeSourceError {
    MissingDataHome,
    Io(std::io::Error),
    Sqlite(rusqlite::Error),
    IncompatibleSchema {
        table: &'static str,
        column: Option<&'static str>,
        violation: OpenCodeSchemaViolation,
    },
    InvalidField {
        field: &'static str,
        violation: OpenCodeFieldViolation,
    },
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OpenCodeSchemaViolation {
    MissingTable,
    MissingColumn,
    WrongColumnContract,
    MissingMigration,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum OpenCodeFieldViolation {
    ExpectedText,
    ExpectedInteger,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TitleSourceFailure {
    Missing,
    Busy,
    InvalidRow,
    IncompatibleSchema,
    Unavailable,
}

impl OpenCodeSourceError {
    pub fn title_source_failure(&self) -> TitleSourceFailure {
        match self {
            Self::MissingDataHome => TitleSourceFailure::Unavailable,
            Self::Io(error) if error.kind() == std::io::ErrorKind::NotFound => {
                TitleSourceFailure::Missing
            }
            Self::Sqlite(error) => match error.sqlite_error().map(|error| error.code) {
                Some(ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked) => {
                    TitleSourceFailure::Busy
                }
                _ => TitleSourceFailure::Unavailable,
            },
            Self::IncompatibleSchema { .. } => TitleSourceFailure::IncompatibleSchema,
            Self::InvalidField { .. } => TitleSourceFailure::InvalidRow,
            Self::Io(_) => TitleSourceFailure::Unavailable,
        }
    }
}

impl From<rusqlite::Error> for OpenCodeSourceError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sqlite(error)
    }
}

pub trait OpenCodePageReader {
    fn read_page(
        &mut self,
        after: Option<&OpenCodePageCursor>,
    ) -> Result<OpenCodeSessionPage, OpenCodeSourceError>;
}

impl<R: OpenCodePageReader + ?Sized> OpenCodePageReader for &mut R {
    fn read_page(
        &mut self,
        after: Option<&OpenCodePageCursor>,
    ) -> Result<OpenCodeSessionPage, OpenCodeSourceError> {
        (**self).read_page(after)
    }
}

pub trait CutoverOpenCodeSource {
    type Reader: OpenCodePageReader;

    fn open(&mut self) -> Result<Self::Reader, OpenCodeSourceError>;
    fn path(&self) -> &Path;
    fn fingerprint(&self) -> Result<Option<String>, OpenCodeSourceError>;
}

pub trait BackoffSleeper {
    fn sleep_ms(&mut self, delay_ms: u64);
}

pub struct SystemBackoffSleeper;

impl BackoffSleeper for SystemBackoffSleeper {
    fn sleep_ms(&mut self, delay_ms: u64) {
        std::thread::sleep(std::time::Duration::from_millis(delay_ms));
    }
}

struct InjectedCutoverOpenCodeSource<'a, R> {
    reader: Option<&'a mut R>,
}

impl<'a, R: OpenCodePageReader> CutoverOpenCodeSource for InjectedCutoverOpenCodeSource<'a, R> {
    type Reader = &'a mut R;

    fn open(&mut self) -> Result<Self::Reader, OpenCodeSourceError> {
        Ok(self
            .reader
            .take()
            .expect("injected cutover source may be opened once"))
    }

    fn path(&self) -> &Path {
        Path::new("<injected-opencode-source>")
    }

    fn fingerprint(&self) -> Result<Option<String>, OpenCodeSourceError> {
        Ok(None)
    }
}

#[derive(Debug)]
pub struct OpenCodeSqlitePageReader {
    pub(crate) connection: Connection,
}

impl OpenCodeSqlitePageReader {
    pub fn open(path: &Path) -> Result<Self, OpenCodeSourceError> {
        // Deliberately omit immutable=1: OpenCode writes WAL, which normal
        // read-only connections must see.
        let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        #[cfg(test)]
        let mut connection = connection;
        connection.busy_timeout(Duration::from_millis(250))?;
        connection.execute_batch("BEGIN")?;
        validate_opencode_source(&connection)?;
        #[cfg(test)]
        if TITLE_QUERY_TRACE.with(|trace| trace.borrow().is_some()) {
            connection.trace(Some(record_title_query));
        }
        Ok(Self { connection })
    }
}

/// Reads the authoritative parent graph before any reconciler v3→v4 write.
/// The ordinary read-only connection intentionally sees the source WAL.
pub fn read_parent_snapshot(
    path: &Path,
) -> Result<Vec<(String, Option<String>)>, OpenCodeSourceError> {
    let mut reader = OpenCodeSqlitePageReader::open(path)?;
    let mut cursor = None;
    let mut snapshot = Vec::new();
    loop {
        let page = reader.read_page(cursor.as_ref())?;
        snapshot.extend(
            page.sessions
                .into_iter()
                .map(|session| (session.id, session.parent_id)),
        );
        let Some(next_cursor) = page.next_cursor else {
            break;
        };
        cursor = Some(next_cursor);
    }
    Ok(snapshot)
}

/// Resolves titles from the authoritative OpenCode source in one read-only
/// transaction. A BTreeSet keeps both bindings and returned associations stable.
pub fn read_session_titles(
    path: &Path,
    session_ids: &BTreeSet<String>,
) -> Result<BTreeMap<String, String>, OpenCodeSourceError> {
    if let Err(error) = std::fs::metadata(path) {
        if error.kind() == std::io::ErrorKind::NotFound {
            return Err(OpenCodeSourceError::Io(error));
        }
    }
    let reader = OpenCodeSqlitePageReader::open(path)?;
    reader.read_titles(session_ids)
}

/// Projects display-only source data in one WAL-visible snapshot. Restore and
/// historical import keep their title/session-only source requirements.
pub fn read_session_rows(
    path: &Path,
    rows: &mut [crate::rpc::SessionRow],
) -> Result<(), OpenCodeSourceError> {
    let reader = OpenCodeSqlitePageReader::open(path)?;
    let ids = rows.iter().map(|row| row.session_id.clone()).collect();
    let titles = reader.read_titles(&ids)?;
    let activity = reader.read_activity(&ids)?;
    for row in rows {
        row.title = titles.get(&row.session_id).cloned().unwrap_or_default();
        row.last_activity_at_unix_ms = titles
            .contains_key(&row.session_id)
            .then(|| activity.get(&row.session_id).copied())
            .flatten();
    }
    Ok(())
}

impl OpenCodeSqlitePageReader {
    pub(crate) fn read_fast_metadata(
        &self,
        ids: &BTreeSet<String>,
    ) -> Result<BTreeMap<String, FastSessionMetadata>, SourceError> {
        validate_source_columns(
            &self.connection,
            "message",
            &[
                ("id", "TEXT"),
                ("session_id", "TEXT"),
                ("time_created", "INTEGER"),
            ],
        )?;
        let mut result = BTreeMap::new();
        let mut bytes = 0;
        let ids: Vec<_> = ids.iter().collect();
        for chunk in ids.chunks(64) {
            let placeholders = std::iter::repeat_n("?", chunk.len())
                .collect::<Vec<_>>()
                .join(",");
            let sql = format!(
                "SELECT s.id, s.title,
                    (SELECT m.time_created FROM message m WHERE m.session_id=s.id
                     ORDER BY m.time_created DESC, m.id DESC LIMIT 1),
                    EXISTS(SELECT 1 FROM message presence WHERE presence.session_id=s.id)
                 FROM session s WHERE s.id IN ({placeholders})"
            );
            let mut statement = self.connection.prepare(&sql)?;
            let mut rows = statement.query(rusqlite::params_from_iter(chunk))?;
            while let Some(row) = rows.next()? {
                let id = decode_required_text(row, 0, "id")?;
                let title = decode_required_text(row, 1, "title")?;
                // Validate only the indexed newest candidate, without walking older history.
                let latest = match row.get_ref(2)? {
                    ValueRef::Integer(value) if (0..=8_640_000_000_000_000).contains(&value) => {
                        Some(value)
                    }
                    _ => None,
                };
                bytes += id.len() + title.len() + std::mem::size_of::<FastSessionMetadata>() + 64;
                if bytes > crate::paging::MAX_SNAPSHOT_BYTES {
                    return Err(SourceError::ResourceExhausted);
                }
                result.insert(
                    id,
                    FastSessionMetadata {
                        title,
                        has_messages: row.get(3)?,
                        latest_message_created_at_unix_ms: latest,
                    },
                );
            }
        }
        Ok(result)
    }

    pub(crate) fn read_activity(
        &self,
        session_ids: &BTreeSet<String>,
    ) -> Result<BTreeMap<String, i64>, OpenCodeSourceError> {
        for (table, required) in [
            (
                "message",
                &[
                    ("id", "TEXT"),
                    ("session_id", "TEXT"),
                    ("time_created", "INTEGER"),
                    ("data", "TEXT"),
                ][..],
            ),
            (
                "part",
                &[
                    ("session_id", "TEXT"),
                    ("message_id", "TEXT"),
                    ("data", "TEXT"),
                ][..],
            ),
        ] {
            validate_source_columns(&self.connection, table, required)?;
        }
        if session_ids.is_empty() {
            return Ok(BTreeMap::new());
        }
        let placeholders = std::iter::repeat_n("?", session_ids.len())
            .collect::<Vec<_>>()
            .join(",");
        // SQLite can label oversized JSON integers as integer but return REAL.
        // Check both types before MAX; the Date limit is stricter than JS's safe integer limit.
        // Materialize only [role, completion] and [type, status, text start/end, tool start/end],
        // not the potentially large message metadata or part output/text.
        let query = format!(
            "WITH messages AS MATERIALIZED (
                 SELECT id, session_id, time_created,
                     CASE WHEN typeof(data) = 'text' AND json_valid(data)
                       THEN json_extract(data, '$.role', '$.time.completed') ELSE '[]' END AS meta
                 FROM message WHERE session_id IN ({placeholders})
             ), parts AS MATERIALIZED (
                 SELECT p.session_id,
                     CASE WHEN typeof(p.data) = 'text' AND json_valid(p.data)
                       THEN json_extract(p.data, '$.type', '$.state.status', '$.time.start', '$.time.end',
                                         '$.state.time.start', '$.state.time.end') ELSE '[]' END AS meta
                 FROM part p JOIN messages m ON p.message_id = m.id AND p.session_id = m.session_id
                 WHERE p.session_id IN (SELECT session_id FROM messages)
                   AND json_extract(m.meta, '$[0]') = 'assistant'
             ), candidates(session_id, value, kind) AS (
                 SELECT session_id, time_created, typeof(time_created) FROM messages
                 WHERE json_extract(meta, '$[0]') IN ('user','assistant')
                 UNION ALL
                 SELECT m.session_id, t.value, t.type FROM messages m, json_each(m.meta) t
                 WHERE json_extract(m.meta, '$[0]') = 'assistant' AND t.key = 1
                 UNION ALL
                 SELECT p.session_id, t.value, t.type FROM parts p, json_each(p.meta) t
                 WHERE (json_extract(p.meta, '$[0]') IN ('text','reasoning') AND t.key IN (2,3))
                    OR (json_extract(p.meta, '$[0]') = 'tool'
                        AND ((t.key = 4 AND json_extract(p.meta, '$[1]') IN ('running','completed','error'))
                          OR (t.key = 5 AND json_extract(p.meta, '$[1]') IN ('completed','error'))))
             )
             SELECT session_id, MAX(value) FROM candidates
             WHERE kind = 'integer' AND typeof(value) = 'integer'
               AND value BETWEEN 0 AND 8640000000000000
             GROUP BY session_id"
        );
        let mut statement = self.connection.prepare(&query)?;
        let activity = statement
            .query_map(rusqlite::params_from_iter(session_ids), |row| {
                Ok((row.get(0)?, row.get(1)?))
            })?
            .collect::<Result<_, _>>()?;
        Ok(activity)
    }

    pub(crate) fn read_titles(
        &self,
        session_ids: &BTreeSet<String>,
    ) -> Result<BTreeMap<String, String>, OpenCodeSourceError> {
        if session_ids.is_empty() {
            return Ok(BTreeMap::new());
        }
        let placeholders = std::iter::repeat_n("?", session_ids.len())
            .collect::<Vec<_>>()
            .join(",");
        let query = format!("SELECT id, title FROM session WHERE id IN ({placeholders})");
        let mut statement = self.connection.prepare(&query)?;
        let mut rows = statement.query(rusqlite::params_from_iter(session_ids))?;
        let mut titles = BTreeMap::new();
        while let Some(row) = rows.next()? {
            titles.insert(
                decode_required_text(row, 0, "id")?,
                decode_required_text(row, 1, "title")?,
            );
        }
        Ok(titles)
    }
}

impl OpenCodePageReader for OpenCodeSqlitePageReader {
    fn read_page(
        &mut self,
        after: Option<&OpenCodePageCursor>,
    ) -> Result<OpenCodeSessionPage, OpenCodeSourceError> {
        let mut statement = match after {
            Some(OpenCodePageCursor {
                time_created: Some(_),
                ..
            }) => self.connection.prepare(
                "SELECT id, parent_id, directory, title, cost, time_created, time_updated
                 FROM session
                 WHERE time_created > ?1 OR (time_created = ?1 AND id > ?2)
                 ORDER BY time_created ASC, id ASC
                 LIMIT ?3",
            )?,
            Some(OpenCodePageCursor {
                time_created: None, ..
            }) => self.connection.prepare(
                "SELECT id, parent_id, directory, title, cost, time_created, time_updated
                 FROM session
                 WHERE time_created IS NOT NULL OR (time_created IS NULL AND id > ?1)
                 ORDER BY time_created ASC, id ASC
                 LIMIT ?2",
            )?,
            None => self.connection.prepare(
                "SELECT id, parent_id, directory, title, cost, time_created, time_updated
                 FROM session
                 ORDER BY time_created ASC, id ASC
                 LIMIT ?1",
            )?,
        };
        let mut rows = match after {
            Some(OpenCodePageCursor {
                time_created: Some(time_created),
                id,
            }) => statement.query(rusqlite::params![time_created, id, OPENCODE_PAGE_LIMIT])?,
            Some(OpenCodePageCursor {
                time_created: None,
                id,
            }) => statement.query(rusqlite::params![id, OPENCODE_PAGE_LIMIT])?,
            None => statement.query([OPENCODE_PAGE_LIMIT])?,
        };
        let mut sessions = Vec::new();
        while let Some(row) = rows.next()? {
            sessions.push(decode_opencode_session(row)?);
        }
        let next_cursor = (sessions.len() == OPENCODE_PAGE_SIZE).then(|| {
            let session = sessions.last().expect("a full page has a final session");
            OpenCodePageCursor {
                time_created: session.time_created,
                id: session.id.clone(),
            }
        });
        Ok(OpenCodeSessionPage {
            sessions,
            next_cursor,
        })
    }
}

impl Drop for OpenCodeSqlitePageReader {
    fn drop(&mut self) {
        let _ = self.connection.execute_batch("ROLLBACK");
    }
}

pub struct SqliteCutoverOpenCodeSource {
    path: PathBuf,
}

impl SqliteCutoverOpenCodeSource {
    pub fn new(path: impl Into<PathBuf>) -> Self {
        Self { path: path.into() }
    }
}

impl CutoverOpenCodeSource for SqliteCutoverOpenCodeSource {
    type Reader = OpenCodeSqlitePageReader;

    fn open(&mut self) -> Result<Self::Reader, OpenCodeSourceError> {
        OpenCodeSqlitePageReader::open(&self.path)
    }

    fn path(&self) -> &Path {
        &self.path
    }

    fn fingerprint(&self) -> Result<Option<String>, OpenCodeSourceError> {
        file_sha256(&self.path)
            .map(Some)
            .map_err(OpenCodeSourceError::Io)
    }
}

pub fn opencode_database_path(
    xdg_data_home: Option<&Path>,
    home: Option<&Path>,
) -> Result<PathBuf, OpenCodeSourceError> {
    let data_home = xdg_data_home
        .map(Path::to_path_buf)
        .or_else(|| home.map(|home| home.join(".local/share")))
        .ok_or(OpenCodeSourceError::MissingDataHome)?;
    Ok(data_home.join("opencode/opencode.db"))
}

pub(crate) fn validate_opencode_source(connection: &Connection) -> Result<(), OpenCodeSourceError> {
    let migration_columns = table_columns(connection, "migration")?;
    validate_column(&migration_columns, "migration", "id", "TEXT", false, true)?;
    validate_column(
        &migration_columns,
        "migration",
        "time_completed",
        "INTEGER",
        true,
        false,
    )?;
    let has_usage_migration = connection
        .query_row(
            "SELECT 1 FROM migration WHERE id = ?1",
            [OPENCODE_SESSION_USAGE_MIGRATION],
            |_| Ok(()),
        )
        .optional()?
        .is_some();
    if !has_usage_migration {
        return Err(OpenCodeSourceError::IncompatibleSchema {
            table: "migration",
            column: None,
            violation: OpenCodeSchemaViolation::MissingMigration,
        });
    }

    let session_columns = table_columns(connection, "session")?;
    validate_column(&session_columns, "session", "id", "TEXT", false, true)?;
    validate_column(
        &session_columns,
        "session",
        "parent_id",
        "TEXT",
        false,
        false,
    )?;
    validate_column(
        &session_columns,
        "session",
        "directory",
        "TEXT",
        true,
        false,
    )?;
    validate_column(&session_columns, "session", "title", "TEXT", true, false)?;
    validate_column(&session_columns, "session", "cost", "REAL", true, false)?;
    validate_column(
        &session_columns,
        "session",
        "time_created",
        "INTEGER",
        true,
        false,
    )?;
    validate_column(
        &session_columns,
        "session",
        "time_updated",
        "INTEGER",
        true,
        false,
    )
}

#[derive(Debug)]
struct SourceColumn {
    name: String,
    declared_type: String,
    not_null: bool,
    primary_key: bool,
}

fn validate_source_columns(
    connection: &Connection,
    table: &'static str,
    required: &[(&'static str, &str)],
) -> Result<(), OpenCodeSourceError> {
    let columns = table_columns(connection, table)?;
    for &(name, kind) in required {
        if !columns
            .iter()
            .any(|column| column.name == name && column.declared_type.eq_ignore_ascii_case(kind))
        {
            return Err(OpenCodeSourceError::IncompatibleSchema {
                table,
                column: Some(name),
                violation: OpenCodeSchemaViolation::WrongColumnContract,
            });
        }
    }
    Ok(())
}

fn table_columns(
    connection: &Connection,
    table: &'static str,
) -> Result<Vec<SourceColumn>, OpenCodeSourceError> {
    let query = match table {
        "migration" => "PRAGMA table_info(migration)",
        "session" => "PRAGMA table_info(session)",
        "message" => "PRAGMA table_info(message)",
        "part" => "PRAGMA table_info(part)",
        _ => unreachable!("only trusted source table names are inspected"),
    };
    let mut statement = connection.prepare(query)?;
    let columns = statement
        .query_map([], |row| {
            Ok(SourceColumn {
                name: row.get(1)?,
                declared_type: row.get(2)?,
                not_null: row.get(3)?,
                primary_key: row.get::<_, i64>(5)? > 0,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    if columns.is_empty() {
        return Err(OpenCodeSourceError::IncompatibleSchema {
            table,
            column: None,
            violation: OpenCodeSchemaViolation::MissingTable,
        });
    }
    Ok(columns)
}

fn validate_column(
    columns: &[SourceColumn],
    table: &'static str,
    name: &'static str,
    declared_type: &str,
    not_null: bool,
    primary_key: bool,
) -> Result<(), OpenCodeSourceError> {
    let Some(column) = columns.iter().find(|column| column.name == name) else {
        return Err(OpenCodeSourceError::IncompatibleSchema {
            table,
            column: Some(name),
            violation: OpenCodeSchemaViolation::MissingColumn,
        });
    };
    if !column.declared_type.eq_ignore_ascii_case(declared_type)
        || column.not_null != not_null
        || column.primary_key != primary_key
    {
        return Err(OpenCodeSourceError::IncompatibleSchema {
            table,
            column: Some(name),
            violation: OpenCodeSchemaViolation::WrongColumnContract,
        });
    }
    Ok(())
}

fn decode_opencode_session(
    row: &rusqlite::Row<'_>,
) -> Result<OpenCodeSession, OpenCodeSourceError> {
    Ok(OpenCodeSession {
        id: decode_required_text(row, 0, "id")?,
        parent_id: decode_optional_text(row, 1, "parent_id")?,
        directory: decode_optional_text(row, 2, "directory")?,
        title: decode_optional_text(row, 3, "title")?.unwrap_or_default(),
        cost: decode_opencode_cost(row.get_ref(4)?),
        time_created: decode_optional_unix_ms(row, 5, "time_created")?,
        time_updated: decode_optional_unix_ms(row, 6, "time_updated")?,
    })
}

fn decode_required_text(
    row: &rusqlite::Row<'_>,
    index: usize,
    field: &'static str,
) -> Result<String, OpenCodeSourceError> {
    decode_optional_text(row, index, field)?.ok_or(OpenCodeSourceError::InvalidField {
        field,
        violation: OpenCodeFieldViolation::ExpectedText,
    })
}

fn decode_optional_text(
    row: &rusqlite::Row<'_>,
    index: usize,
    field: &'static str,
) -> Result<Option<String>, OpenCodeSourceError> {
    match row.get_ref(index)? {
        ValueRef::Null => Ok(None),
        ValueRef::Text(value) => String::from_utf8(value.to_vec()).map(Some).map_err(|_| {
            OpenCodeSourceError::InvalidField {
                field,
                violation: OpenCodeFieldViolation::ExpectedText,
            }
        }),
        _ => Err(OpenCodeSourceError::InvalidField {
            field,
            violation: OpenCodeFieldViolation::ExpectedText,
        }),
    }
}

fn decode_optional_unix_ms(
    row: &rusqlite::Row<'_>,
    index: usize,
    field: &'static str,
) -> Result<Option<i64>, OpenCodeSourceError> {
    match row.get_ref(index)? {
        ValueRef::Null => Ok(None),
        ValueRef::Integer(value) => Ok(Some(value)),
        _ => Err(OpenCodeSourceError::InvalidField {
            field,
            violation: OpenCodeFieldViolation::ExpectedInteger,
        }),
    }
}

fn decode_opencode_cost(value: ValueRef<'_>) -> f64 {
    match value {
        ValueRef::Integer(cost) if cost >= 0 => cost as f64,
        ValueRef::Real(cost) if cost.is_finite() && cost >= 0.0 => cost,
        _ => 0.0,
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ImportOutcome {
    Imported,
    AlreadyImported,
}

#[derive(Debug)]
pub enum ImportError {
    Legacy(rusqlite::Error),
    LegacyIo(std::io::Error),
    OpenCode(OpenCodeSourceError),
    Store(StoreError),
    InvalidStatus(String),
}

impl From<rusqlite::Error> for ImportError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Legacy(error)
    }
}

impl From<StoreError> for ImportError {
    fn from(error: StoreError) -> Self {
        Self::Store(error)
    }
}

impl From<OpenCodeSourceError> for ImportError {
    fn from(error: OpenCodeSourceError) -> Self {
        Self::OpenCode(error)
    }
}

impl ImportError {
    fn is_transient_sqlite_busy(&self) -> bool {
        match self {
            Self::Legacy(error) => is_sqlite_busy(error),
            Self::OpenCode(OpenCodeSourceError::Sqlite(error)) => is_sqlite_busy(error),
            Self::Store(StoreError::Sql(error)) => is_sqlite_busy(error),
            Self::LegacyIo(_)
            | Self::OpenCode(OpenCodeSourceError::MissingDataHome)
            | Self::OpenCode(OpenCodeSourceError::Io(_))
            | Self::OpenCode(OpenCodeSourceError::IncompatibleSchema { .. })
            | Self::OpenCode(OpenCodeSourceError::InvalidField { .. })
            | Self::Store(
                StoreError::InvalidDisplayCost
                | StoreError::SessionNotFound
                | StoreError::PriorityConflict
                | StoreError::InvalidArgument
                | StoreError::Paging(_)
                | StoreError::TitleSourceUnavailable
                | StoreError::AdministrativeRepair(_),
            )
            | Self::InvalidStatus(_) => false,
        }
    }
}

fn is_sqlite_busy(error: &rusqlite::Error) -> bool {
    matches!(
        error,
        rusqlite::Error::SqliteFailure(error, _)
            if matches!(error.code, ErrorCode::DatabaseBusy | ErrorCode::DatabaseLocked)
    )
}

struct LegacyIntent {
    session_id: String,
    priority: i64,
    status: String,
    profile: String,
    cwd: Option<String>,
    workspace: Option<i64>,
    title: String,
    project: String,
    branch: Option<String>,
    cost: f64,
}

pub fn import_legacy_intent(
    store: &mut Store,
    legacy_path: &Path,
    source_sha256: Option<&str>,
    now_unix_ms: i64,
) -> Result<ImportOutcome, ImportError> {
    if store.import_marker_exists(LEGACY_IMPORT_MARKER)? {
        return Ok(ImportOutcome::AlreadyImported);
    }
    let legacy = Connection::open_with_flags(legacy_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let intents = read_legacy_intents(&legacy)?;
    let transaction = store
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(StoreError::from)?;
    for intent in intents {
        transaction
            .execute(
                "INSERT INTO intent_session(
                session_id, status, priority, profile, cwd, title, project, branch, cost,
                preferred_restore_workspace, preferred_restore_monitor, restore_eligible,
                created_unix_ms, updated_unix_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, 0, ?11, ?11)
             ON CONFLICT(session_id) DO NOTHING",
                rusqlite::params![
                    intent.session_id,
                    intent.status,
                    intent.priority,
                    intent.profile,
                    intent.cwd,
                    intent.title,
                    intent.project,
                    intent.branch,
                    intent.cost,
                    intent.workspace,
                    now_unix_ms,
                ],
            )
            .map_err(StoreError::from)?;
    }
    transaction.execute(
        "INSERT INTO import_marker(name, source_path, source_sha256, completed_unix_ms) VALUES (?1, ?2, ?3, ?4)",
        rusqlite::params![LEGACY_IMPORT_MARKER, legacy_path.to_string_lossy(), source_sha256, now_unix_ms],
    ).map_err(StoreError::from)?;
    transaction.commit().map_err(StoreError::from)?;
    Ok(ImportOutcome::Imported)
}

pub fn import_cutover_backfill<R: OpenCodePageReader>(
    store: &mut Store,
    legacy_path: &Path,
    reader: &mut R,
    now_unix_ms: i64,
) -> Result<ImportOutcome, ImportError> {
    if store.import_marker_exists(CUTOVER_BACKFILL_MARKER)? {
        return Ok(ImportOutcome::AlreadyImported);
    }
    let mut source = InjectedCutoverOpenCodeSource {
        reader: Some(reader),
    };
    import_cutover_backfill_attempt(store, legacy_path, &mut source, now_unix_ms)
}

pub fn import_cutover_backfill_from_paths<S: BackoffSleeper>(
    store: &mut Store,
    legacy_path: &Path,
    opencode_path: &Path,
    sleeper: &mut S,
    now_unix_ms: i64,
) -> Result<ImportOutcome, ImportError> {
    let mut source = SqliteCutoverOpenCodeSource::new(opencode_path);
    import_cutover_backfill_with_retry(store, legacy_path, &mut source, sleeper, now_unix_ms)
}

/// Repairs the durable root/child edge from the authoritative OpenCode session
/// rows. The source is read completely before the reconciler transaction starts,
/// so a source failure cannot leave a partially repaired graph.
#[cfg(test)]
pub fn repair_parent_relationships<R: OpenCodePageReader>(
    store: &mut Store,
    reader: &mut R,
    now_unix_ms: i64,
) -> Result<ImportOutcome, ImportError> {
    if store.import_marker_exists(PARENT_REPAIR_MARKER)? {
        return Ok(ImportOutcome::AlreadyImported);
    }

    let mut cursor = None;
    let mut source_sessions = BTreeMap::new();
    loop {
        let page = reader.read_page(cursor.as_ref())?;
        for session in page.sessions {
            source_sessions.insert(session.id.clone(), session.parent_id);
        }
        let Some(next_cursor) = page.next_cursor else {
            break;
        };
        cursor = Some(next_cursor);
    }

    let transaction = store
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(StoreError::from)?;
    transaction.execute_batch(
        "CREATE TEMP TABLE parent_repair_source(
             session_id TEXT PRIMARY KEY,
             parent_session_id TEXT
         )",
    )?;
    for (session_id, parent_id) in source_sessions {
        transaction.execute(
            "INSERT INTO parent_repair_source(session_id,parent_session_id) VALUES (?1,?2)",
            rusqlite::params![session_id, parent_id],
        )?;
    }
    transaction.execute(
        "UPDATE intent_session
         SET parent_session_id = (
             SELECT parent_session_id FROM parent_repair_source
             WHERE parent_repair_source.session_id = intent_session.session_id
         )
         WHERE session_id IN (SELECT session_id FROM parent_repair_source)",
        [],
    )?;
    transaction.execute_batch("DROP TABLE parent_repair_source")?;
    transaction.execute(
        "INSERT INTO import_marker(name,source_path,source_sha256,completed_unix_ms)
         VALUES (?1, '<opencode-session-parent-edges>', NULL, ?2)",
        rusqlite::params![PARENT_REPAIR_MARKER, now_unix_ms],
    )?;
    transaction.commit().map_err(StoreError::from)?;
    Ok(ImportOutcome::Imported)
}

#[cfg(test)]
pub fn repair_parent_relationships_from_path(
    store: &mut Store,
    opencode_path: &Path,
    now_unix_ms: i64,
) -> Result<ImportOutcome, ImportError> {
    if store.import_marker_exists(PARENT_REPAIR_MARKER)? {
        return Ok(ImportOutcome::AlreadyImported);
    }
    let mut reader = OpenCodeSqlitePageReader::open(opencode_path)?;
    repair_parent_relationships(store, &mut reader, now_unix_ms)
}

pub fn import_cutover_backfill_with_retry<S, B>(
    store: &mut Store,
    legacy_path: &Path,
    source: &mut S,
    sleeper: &mut B,
    now_unix_ms: i64,
) -> Result<ImportOutcome, ImportError>
where
    S: CutoverOpenCodeSource,
    B: BackoffSleeper,
{
    if store.import_marker_exists(CUTOVER_BACKFILL_MARKER)? {
        return Ok(ImportOutcome::AlreadyImported);
    }
    for delay_ms in CUTOVER_RETRY_DELAYS_MS {
        match import_cutover_backfill_attempt(store, legacy_path, source, now_unix_ms) {
            Ok(outcome) => return Ok(outcome),
            Err(error) if error.is_transient_sqlite_busy() => sleeper.sleep_ms(delay_ms),
            Err(error) => return Err(error),
        }
    }
    import_cutover_backfill_attempt(store, legacy_path, source, now_unix_ms)
}

fn import_cutover_backfill_attempt<S: CutoverOpenCodeSource>(
    store: &mut Store,
    legacy_path: &Path,
    source: &mut S,
    now_unix_ms: i64,
) -> Result<ImportOutcome, ImportError> {
    let legacy = Connection::open_with_flags(legacy_path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let (legacy_intents, cutoff_unix_ms) = read_cutover_legacy_intents(&legacy)?;
    let legacy_fingerprint = file_sha256(legacy_path).map_err(ImportError::LegacyIo)?;

    let legacy_ids = legacy_intents
        .iter()
        .map(|intent| intent.session_id.clone())
        .collect::<BTreeSet<_>>();
    let mut source_sessions = BTreeMap::new();
    let source_fingerprint = if let Some(cutoff_unix_ms) = cutoff_unix_ms {
        let mut reader = source.open()?;
        let mut cursor = None;
        loop {
            let page = reader.read_page(cursor.as_ref())?;
            for session in page.sessions {
                if session
                    .time_created
                    .is_some_and(|time_created| time_created >= cutoff_unix_ms)
                    && !legacy_ids.contains(&session.id)
                {
                    source_sessions.entry(session.id.clone()).or_insert(session);
                }
            }
            let Some(next_cursor) = page.next_cursor else {
                break;
            };
            cursor = Some(next_cursor);
        }
        source.fingerprint()?
    } else {
        None
    };
    drop(legacy);

    let transaction = store
        .connection_mut()
        .transaction_with_behavior(TransactionBehavior::Immediate)
        .map_err(StoreError::from)?;
    for intent in legacy_intents {
        insert_legacy_intent(&transaction, &intent, now_unix_ms)?;
    }
    for session in source_sessions.into_values() {
        insert_historical_session(&transaction, &session, now_unix_ms)?;
    }
    insert_import_source(
        &transaction,
        "legacy",
        legacy_path,
        Some(legacy_fingerprint.as_str()),
    )?;
    insert_import_source(
        &transaction,
        "opencode",
        source.path(),
        source_fingerprint.as_deref(),
    )?;
    transaction
        .execute(
            "INSERT INTO import_marker(name, source_path, source_sha256, completed_unix_ms)
             VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![
                CUTOVER_BACKFILL_MARKER,
                legacy_path.to_string_lossy(),
                legacy_fingerprint,
                now_unix_ms,
            ],
        )
        .map_err(StoreError::from)?;
    transaction.commit().map_err(StoreError::from)?;
    Ok(ImportOutcome::Imported)
}

fn insert_import_source(
    transaction: &rusqlite::Transaction<'_>,
    role: &str,
    path: &Path,
    fingerprint: Option<&str>,
) -> Result<(), ImportError> {
    transaction
        .execute(
            "INSERT INTO import_source(marker_name, role, path, fingerprint)
             VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![
                CUTOVER_BACKFILL_MARKER,
                role,
                path.to_string_lossy(),
                fingerprint,
            ],
        )
        .map_err(StoreError::from)?;
    Ok(())
}

fn file_sha256(path: &Path) -> Result<String, std::io::Error> {
    let mut file = File::open(path)?;
    let mut digest = Sha256::new();
    let mut buffer = [0_u8; 8_192];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            return Ok(format!("{:x}", digest.finalize()));
        }
        digest.update(&buffer[..read]);
    }
}

fn insert_legacy_intent(
    transaction: &rusqlite::Transaction<'_>,
    intent: &LegacyIntent,
    now_unix_ms: i64,
) -> Result<(), ImportError> {
    transaction
        .execute(
            "INSERT INTO intent_session(
                session_id, status, priority, profile, cwd, title, project, branch, cost,
                preferred_restore_workspace, preferred_restore_monitor, restore_eligible,
                created_unix_ms, updated_unix_ms
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, NULL, 0, ?11, ?11)
             ON CONFLICT(session_id) DO NOTHING",
            rusqlite::params![
                intent.session_id,
                intent.status,
                intent.priority,
                intent.profile,
                intent.cwd,
                intent.title,
                intent.project,
                intent.branch,
                intent.cost,
                intent.workspace,
                now_unix_ms,
            ],
        )
        .map_err(StoreError::from)?;
    Ok(())
}

fn insert_historical_session(
    transaction: &rusqlite::Transaction<'_>,
    session: &OpenCodeSession,
    now_unix_ms: i64,
) -> Result<(), ImportError> {
    let created_unix_ms = session.time_created.unwrap_or(now_unix_ms);
    let updated_unix_ms = session.time_updated.unwrap_or(created_unix_ms);
    let cost = session
        .cost
        .is_finite()
        .then_some(session.cost)
        .filter(|cost| *cost >= 0.0)
        .unwrap_or(0.0);
    let project = session.directory.clone().unwrap_or_default();
    transaction
        .execute(
            "INSERT INTO intent_session(
                session_id, status, priority, profile, cwd, title, project, branch, cost,
                parent_session_id, source_created_unix_ms, source_updated_unix_ms,
                preferred_restore_workspace, preferred_restore_monitor, restore_eligible,
                created_unix_ms, updated_unix_ms
             ) VALUES (?1, 'open', 0, 'personal', ?2, ?3, ?4, NULL, ?5, ?6, ?7, ?8,
                       NULL, NULL, 0, ?9, ?10)
             ON CONFLICT(session_id) DO NOTHING",
            rusqlite::params![
                session.id,
                session.directory,
                session.title,
                project,
                cost,
                session.parent_id,
                session.time_created,
                session.time_updated,
                created_unix_ms,
                updated_unix_ms,
            ],
        )
        .map_err(StoreError::from)?;
    Ok(())
}

fn read_legacy_intents(legacy: &Connection) -> Result<Vec<LegacyIntent>, ImportError> {
    let mut statement = legacy.prepare(
        "SELECT session_id, priority, status, profile, cwd, workspace_i3, title, project, branch, cost FROM session_status",
    )?;
    let rows = statement.query_map([], |row| {
        Ok(LegacyIntent {
            session_id: row.get(0)?,
            priority: row.get(1)?,
            status: row
                .get::<_, Option<String>>(2)?
                .unwrap_or_else(|| "<null>".to_owned()),
            profile: row
                .get::<_, Option<String>>(3)?
                .unwrap_or_else(|| "personal".to_owned()),
            cwd: row.get(4)?,
            workspace: row.get(5)?,
            title: row.get::<_, Option<String>>(6)?.unwrap_or_default(),
            project: row.get::<_, Option<String>>(7)?.unwrap_or_default(),
            branch: row.get(8)?,
            cost: legacy_cost(row.get_ref(9)?),
        })
    })?;
    let intents = rows.collect::<Result<Vec<_>, _>>()?;
    for intent in &intents {
        if !matches!(
            intent.status.as_str(),
            "open" | "closed" | "reopen" | "stash"
        ) {
            return Err(ImportError::InvalidStatus(intent.status.clone()));
        }
    }
    Ok(intents)
}

fn read_cutover_legacy_intents(
    legacy: &Connection,
) -> Result<(Vec<LegacyIntent>, Option<i64>), ImportError> {
    let mut statement = legacy.prepare(
        "SELECT session_id, priority, status, profile, cwd, workspace_i3, title, project,
                branch, cost, CAST(unixepoch(created_at) * 1000 AS INTEGER)
         FROM session_status",
    )?;
    let rows = statement.query_map([], |row| {
        Ok((
            LegacyIntent {
                session_id: row.get(0)?,
                priority: row.get(1)?,
                status: row
                    .get::<_, Option<String>>(2)?
                    .unwrap_or_else(|| "<null>".to_owned()),
                profile: row
                    .get::<_, Option<String>>(3)?
                    .unwrap_or_else(|| "personal".to_owned()),
                cwd: row.get(4)?,
                workspace: row.get(5)?,
                title: row.get::<_, Option<String>>(6)?.unwrap_or_default(),
                project: row.get::<_, Option<String>>(7)?.unwrap_or_default(),
                branch: row.get(8)?,
                cost: legacy_cost(row.get_ref(9)?),
            },
            row.get::<_, i64>(10)?,
        ))
    })?;
    let rows = rows.collect::<Result<Vec<_>, _>>()?;
    let mut intents = Vec::with_capacity(rows.len());
    let mut cutoff_unix_ms: Option<i64> = None;
    for (intent, created_unix_ms) in rows {
        if !matches!(
            intent.status.as_str(),
            "open" | "closed" | "reopen" | "stash"
        ) {
            return Err(ImportError::InvalidStatus(intent.status));
        }
        cutoff_unix_ms =
            Some(cutoff_unix_ms.map_or(created_unix_ms, |cutoff| cutoff.min(created_unix_ms)));
        intents.push(intent);
    }
    Ok((intents, cutoff_unix_ms))
}

fn legacy_cost(value: ValueRef<'_>) -> f64 {
    match value {
        ValueRef::Integer(cost) if cost >= 0 => cost as f64,
        ValueRef::Real(cost) if cost.is_finite() && cost >= 0.0 => cost,
        ValueRef::Text(cost) => std::str::from_utf8(cost)
            .ok()
            .and_then(|cost| cost.parse::<f64>().ok())
            .filter(|cost| cost.is_finite() && *cost >= 0.0)
            .unwrap_or(0.0),
        _ => 0.0,
    }
}

#[cfg(test)]
mod tests {
    use std::{
        collections::VecDeque,
        env, fs,
        path::{Path, PathBuf},
    };

    use rusqlite::{params, Connection, OptionalExtension};

    use crate::{
        import::{
            decode_opencode_session, import_cutover_backfill, import_cutover_backfill_from_paths,
            import_cutover_backfill_with_retry, import_legacy_intent, opencode_database_path,
            read_session_titles, repair_parent_relationships, BackoffSleeper,
            CutoverOpenCodeSource, ImportError, ImportOutcome, OpenCodeFieldViolation,
            OpenCodePageCursor, OpenCodePageReader, OpenCodeSchemaViolation, OpenCodeSession,
            OpenCodeSessionPage, OpenCodeSourceError, OpenCodeSqlitePageReader,
            CUTOVER_BACKFILL_MARKER, LEGACY_IMPORT_MARKER, PARENT_REPAIR_MARKER,
        },
        store::Store,
    };

    fn legacy_path(name: &str) -> PathBuf {
        env::temp_dir().join(format!(
            "session-reconciler-{name}-{}-{}.db",
            std::process::id(),
            std::thread::current().name().unwrap_or("test")
        ))
    }

    fn create_legacy(path: &PathBuf) -> Connection {
        let db = Connection::open(path).unwrap();
        db.execute_batch(
            "CREATE TABLE session_status(session_id TEXT PRIMARY KEY, project TEXT, title TEXT, status TEXT, cost, priority INTEGER, terminal_open INTEGER, kitty_pid INTEGER, i3_mark TEXT, workspace_i3 INTEGER, cwd TEXT, branch TEXT, profile TEXT, last_idle_at TEXT);",
        )
        .unwrap();
        db
    }

    fn create_cutover_legacy(path: &PathBuf) -> Connection {
        let db = Connection::open(path).unwrap();
        db.execute_batch(
            "CREATE TABLE session_status(
                session_id TEXT PRIMARY KEY,
                project TEXT,
                title TEXT,
                status TEXT,
                cost,
                priority INTEGER,
                terminal_open INTEGER,
                kitty_pid INTEGER,
                i3_mark TEXT,
                workspace_i3 INTEGER,
                cwd TEXT,
                branch TEXT,
                profile TEXT,
                last_idle_at TEXT,
                created_at TEXT NOT NULL
            );",
        )
        .unwrap();
        db
    }

    fn opencode_path(name: &str) -> PathBuf {
        env::temp_dir().join(format!(
            "session-reconciler-opencode-{name}-{}-{}.db",
            std::process::id(),
            std::thread::current().name().unwrap_or("test")
        ))
    }

    fn remove_opencode_fixture(path: &Path) {
        for suffix in ["", "-wal", "-shm"] {
            let _ = fs::remove_file(path.with_file_name(format!(
                "{}{}",
                path.file_name().unwrap().to_string_lossy(),
                suffix
            )));
        }
    }

    const VALID_OPENCODE_SESSION_SCHEMA: &str = "
        CREATE TABLE session(
            id TEXT PRIMARY KEY,
            parent_id TEXT,
            directory TEXT NOT NULL,
            title TEXT NOT NULL,
            cost REAL NOT NULL DEFAULT 0,
            time_created INTEGER NOT NULL,
            time_updated INTEGER NOT NULL
        );";

    fn create_opencode_source_with_session(path: &Path, session_schema: &str) -> Connection {
        let db = Connection::open(path).unwrap();
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA wal_autocheckpoint=0;
             CREATE TABLE migration(id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL);
             INSERT INTO migration VALUES ('20260510033149_session_usage', 1);",
        )
        .unwrap();
        db.execute_batch(session_schema).unwrap();
        db
    }

    fn create_opencode_source(path: &Path) -> Connection {
        create_opencode_source_with_session(path, VALID_OPENCODE_SESSION_SCHEMA)
    }

    fn decode_raw_opencode_session(values: &str) -> Result<OpenCodeSession, OpenCodeSourceError> {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE raw_session(
                id, parent_id, directory, title, cost, time_created, time_updated
            );",
        )
        .unwrap();
        db.execute_batch(&format!("INSERT INTO raw_session VALUES ({values});"))
            .unwrap();
        let mut statement = db
            .prepare(
                "SELECT id, parent_id, directory, title, cost, time_created, time_updated
                 FROM raw_session",
            )
            .unwrap();
        let mut rows = statement.query([])?;
        decode_opencode_session(rows.next()?.expect("fixture has one row"))
    }

    struct FakeOpenCodePageReader {
        pages: Vec<OpenCodeSessionPage>,
        requested_after: Vec<Option<OpenCodePageCursor>>,
    }

    #[derive(Debug, PartialEq)]
    struct ImportedSession {
        session_id: String,
        status: String,
        priority: i64,
        profile: String,
        cwd: Option<String>,
        title: String,
        project: String,
        branch: Option<String>,
        cost: f64,
        parent_session_id: Option<String>,
        source_created_unix_ms: Option<i64>,
        source_updated_unix_ms: Option<i64>,
        preferred_restore_workspace: Option<i64>,
        preferred_restore_monitor: Option<String>,
        restore_eligible: i64,
        created_unix_ms: i64,
        updated_unix_ms: i64,
    }

    impl OpenCodePageReader for FakeOpenCodePageReader {
        fn read_page(
            &mut self,
            after: Option<&OpenCodePageCursor>,
        ) -> Result<OpenCodeSessionPage, OpenCodeSourceError> {
            self.requested_after.push(after.cloned());
            Ok(self.pages.remove(0))
        }
    }

    struct TestOpenCodePageReader {
        responses: VecDeque<Result<OpenCodeSessionPage, OpenCodeSourceError>>,
    }

    impl OpenCodePageReader for TestOpenCodePageReader {
        fn read_page(
            &mut self,
            _after: Option<&OpenCodePageCursor>,
        ) -> Result<OpenCodeSessionPage, OpenCodeSourceError> {
            self.responses
                .pop_front()
                .expect("test source must provide a response")
        }
    }

    struct TestCutoverOpenCodeSource {
        path: PathBuf,
        fingerprint: Option<String>,
        outcomes: VecDeque<Result<TestOpenCodePageReader, OpenCodeSourceError>>,
        open_count: usize,
    }

    impl CutoverOpenCodeSource for TestCutoverOpenCodeSource {
        type Reader = TestOpenCodePageReader;

        fn open(&mut self) -> Result<Self::Reader, OpenCodeSourceError> {
            self.open_count += 1;
            self.outcomes
                .pop_front()
                .expect("test source must provide an open outcome")
        }

        fn path(&self) -> &Path {
            &self.path
        }

        fn fingerprint(&self) -> Result<Option<String>, OpenCodeSourceError> {
            Ok(self.fingerprint.clone())
        }
    }

    #[derive(Default)]
    struct FakeBackoffSleeper {
        delays_ms: Vec<u64>,
    }

    impl BackoffSleeper for FakeBackoffSleeper {
        fn sleep_ms(&mut self, delay_ms: u64) {
            self.delays_ms.push(delay_ms);
        }
    }

    fn cutover_source_session(id: &str, created_unix_ms: i64) -> OpenCodeSession {
        OpenCodeSession {
            id: id.into(),
            parent_id: None,
            directory: Some("/source/project".into()),
            title: "Source title".into(),
            cost: 2.5,
            time_created: Some(created_unix_ms),
            time_updated: Some(created_unix_ms + 1),
        }
    }

    fn seed_cutover_legacy(path: &PathBuf, session_id: &str) -> i64 {
        let cutoff = 1_704_067_200_000;
        let db = create_cutover_legacy(path);
        db.execute(
            "INSERT INTO session_status VALUES (
                ?1, '/legacy/project', 'Legacy title', 'open', 1, 1,
                1, 99, 'old-mark', 13, '/legacy/cwd', 'legacy-branch', 'personal',
                'live-fact', '2024-01-01T00:00:00Z'
            )",
            [session_id],
        )
        .unwrap();
        drop(db);
        cutoff
    }

    fn cutover_counts(store: &Store) -> (i64, i64, i64) {
        store
            .test_connection()
            .query_row(
                "SELECT
                    (SELECT COUNT(*) FROM intent_session),
                    (SELECT COUNT(*) FROM import_source WHERE marker_name = ?1),
                    (SELECT COUNT(*) FROM import_marker WHERE name = ?1)",
                [CUTOVER_BACKFILL_MARKER],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap()
    }

    fn seed_opencode_source(path: &Path, session_id: &str, created_unix_ms: i64) -> Connection {
        let db = create_opencode_source(path);
        db.execute(
            "INSERT INTO session(id, parent_id, directory, title, cost, time_created, time_updated)
             VALUES (?1, NULL, '/source/project', 'Source title', 2.5, ?2, ?3)",
            params![session_id, created_unix_ms, created_unix_ms + 1],
        )
        .unwrap();
        db
    }

    #[test]
    fn parent_snapshot_reads_uncheckpointed_wal_edges_through_read_only_source() {
        let path = opencode_path("parent-wal");
        let db = create_opencode_source(&path);
        db.execute_batch(
            "INSERT INTO session(id,parent_id,directory,title,cost,time_created,time_updated)
             VALUES ('root',NULL,'/root','',0,1,2),
                    ('child','root','/child','Child',0,3,4),
                    ('orphan','missing','/orphan','',0,5,6);",
        )
        .unwrap();
        assert!(path
            .with_file_name(format!(
                "{}-wal",
                path.file_name().unwrap().to_string_lossy()
            ))
            .exists());

        let snapshot = super::read_parent_snapshot(&path).unwrap();

        assert_eq!(
            snapshot,
            vec![
                ("root".into(), None),
                ("child".into(), Some("root".into())),
                ("orphan".into(), Some("missing".into())),
            ]
        );
        drop(db);
        remove_opencode_fixture(&path);
    }

    #[test]
    fn parent_repair_restores_exact_source_edges_without_changing_intent() {
        let mut store = Store::in_memory(0).unwrap();
        store
            .test_connection()
            .execute_batch(
                "INSERT INTO intent_session(session_id,status,priority,profile,cwd,title,project,created_unix_ms,updated_unix_ms)
                 VALUES ('root','closed',7,'gen','/cwd','Root','/project',1,2),
                        ('child','open',3,'personal','/child','', '',3,4);",
            )
            .unwrap();
        let mut reader = FakeOpenCodePageReader {
            pages: vec![OpenCodeSessionPage {
                sessions: vec![
                    cutover_source_session("root", 10),
                    OpenCodeSession {
                        parent_id: Some("root".into()),
                        title: String::new(),
                        directory: Some("/child".into()),
                        ..cutover_source_session("child", 11)
                    },
                ],
                next_cursor: None,
            }],
            requested_after: Vec::new(),
        };

        repair_parent_relationships(&mut store, &mut reader, 20).unwrap();

        let connection = store.test_connection();
        assert_eq!(
            connection
                .query_row(
                    "SELECT parent_session_id FROM intent_session WHERE session_id='child'",
                    [],
                    |row| row.get::<_, Option<String>>(0),
                )
                .unwrap(),
            Some("root".into())
        );
        assert_eq!(
            connection
                .query_row(
                    "SELECT status,priority,profile,cwd,title,project FROM intent_session WHERE session_id='root'",
                    [],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, String>(2)?, row.get::<_, Option<String>>(3)?, row.get::<_, String>(4)?, row.get::<_, String>(5)?)),
                )
                .unwrap(),
            ("closed".into(), 7, "gen".into(), Some("/cwd".into()), "Root".into(), "/project".into())
        );
        assert!(connection
            .query_row(
                "SELECT 1 FROM import_marker WHERE name=?1",
                [PARENT_REPAIR_MARKER],
                |_| Ok(()),
            )
            .optional()
            .unwrap()
            .is_some());
    }

    #[test]
    fn parent_repair_failure_is_atomic_and_retry_is_idempotent() {
        let mut store = Store::in_memory(0).unwrap();
        store.ensure_session("child", 1).unwrap();
        let mut failing = TestOpenCodePageReader {
            responses: VecDeque::from([Err(OpenCodeSourceError::IncompatibleSchema {
                table: "session",
                column: Some("parent_id"),
                violation: OpenCodeSchemaViolation::MissingColumn,
            })]),
        };
        assert!(repair_parent_relationships(&mut store, &mut failing, 2).is_err());
        assert_eq!(
            store
                .test_connection()
                .query_row(
                    "SELECT COUNT(*) FROM import_marker WHERE name=?1",
                    [PARENT_REPAIR_MARKER],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );

        let mut retry = FakeOpenCodePageReader {
            pages: vec![OpenCodeSessionPage {
                sessions: vec![cutover_source_session("child", 10)],
                next_cursor: None,
            }],
            requested_after: Vec::new(),
        };
        repair_parent_relationships(&mut store, &mut retry, 3).unwrap();
        repair_parent_relationships(&mut store, &mut retry, 4).unwrap();
        assert_eq!(
            store
                .test_connection()
                .query_row(
                    "SELECT COUNT(*) FROM import_marker WHERE name=?1",
                    [PARENT_REPAIR_MARKER],
                    |row| row.get::<_, i64>(0)
                )
                .unwrap(),
            1
        );
    }

    fn sqlite_busy_error() -> OpenCodeSourceError {
        OpenCodeSourceError::Sqlite(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_BUSY),
            None,
        ))
    }

    fn sqlite_locked_error() -> OpenCodeSourceError {
        OpenCodeSourceError::Sqlite(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_LOCKED),
            None,
        ))
    }

    #[test]
    fn cutover_backfill_marks_complete_only_after_input_records_and_replays_as_a_no_op() {
        let legacy_path = legacy_path("cutover-marker-replay");
        let cutoff = seed_cutover_legacy(&legacy_path, "ses-legacy");
        let legacy_before = fs::read(&legacy_path).unwrap();
        let mut source = TestCutoverOpenCodeSource {
            path: PathBuf::from("/virtual/opencode.db"),
            fingerprint: Some("source-fingerprint".into()),
            outcomes: VecDeque::from([Ok(TestOpenCodePageReader {
                responses: VecDeque::from([Ok(OpenCodeSessionPage {
                    sessions: vec![cutover_source_session("ses-source", cutoff)],
                    next_cursor: None,
                })]),
            })]),
            open_count: 0,
        };
        let mut sleeper = FakeBackoffSleeper::default();
        let mut store = Store::in_memory(1).unwrap();
        store
            .test_connection()
            .execute_batch(
                "CREATE TRIGGER cutover_marker_requires_input_records
                 BEFORE INSERT ON import_marker
                 WHEN NEW.name = 'cutover-backfill-v2'
                    AND (SELECT COUNT(*) FROM import_source
                         WHERE marker_name = NEW.name) != 2
                 BEGIN SELECT RAISE(ABORT, 'completion marker was not last'); END;",
            )
            .unwrap();

        assert_eq!(
            import_cutover_backfill_with_retry(
                &mut store,
                &legacy_path,
                &mut source,
                &mut sleeper,
                9_999,
            )
            .unwrap(),
            ImportOutcome::Imported
        );
        assert_eq!(cutover_counts(&store), (2, 2, 1));
        assert_eq!(source.open_count, 1);
        assert!(sleeper.delays_ms.is_empty());
        assert_eq!(fs::read(&legacy_path).unwrap(), legacy_before);

        assert_eq!(
            import_cutover_backfill_with_retry(
                &mut store,
                &legacy_path,
                &mut source,
                &mut sleeper,
                20_000,
            )
            .unwrap(),
            ImportOutcome::AlreadyImported
        );
        assert_eq!(cutover_counts(&store), (2, 2, 1));
        assert_eq!(source.open_count, 1, "replay must not reopen the source");
        assert!(sleeper.delays_ms.is_empty());
        fs::remove_file(legacy_path).unwrap();
    }

    #[test]
    fn cutover_backfill_retries_busy_sources_exactly_three_times_with_deterministic_delays() {
        let legacy_path = legacy_path("cutover-busy-retry");
        let cutoff = seed_cutover_legacy(&legacy_path, "ses-legacy");
        let mut source = TestCutoverOpenCodeSource {
            path: PathBuf::from("/virtual/busy-opencode.db"),
            fingerprint: Some("source-fingerprint".into()),
            outcomes: VecDeque::from([
                Err(sqlite_busy_error()),
                Err(sqlite_locked_error()),
                Err(sqlite_busy_error()),
                Ok(TestOpenCodePageReader {
                    responses: VecDeque::from([Ok(OpenCodeSessionPage {
                        sessions: vec![cutover_source_session("ses-source", cutoff)],
                        next_cursor: None,
                    })]),
                }),
            ]),
            open_count: 0,
        };
        let mut sleeper = FakeBackoffSleeper::default();
        let mut store = Store::in_memory(1).unwrap();

        assert_eq!(
            import_cutover_backfill_with_retry(
                &mut store,
                &legacy_path,
                &mut source,
                &mut sleeper,
                9_999,
            )
            .unwrap(),
            ImportOutcome::Imported
        );

        assert_eq!(source.open_count, 4);
        assert_eq!(sleeper.delays_ms, vec![100, 250, 500]);
        assert_eq!(cutover_counts(&store), (2, 2, 1));
        fs::remove_file(legacy_path).unwrap();
    }

    #[test]
    fn cutover_backfill_exhausts_exactly_three_busy_retries_without_partial_destination_state() {
        let legacy_path = legacy_path("cutover-busy-exhausted");
        seed_cutover_legacy(&legacy_path, "ses-legacy");
        let mut source = TestCutoverOpenCodeSource {
            path: PathBuf::from("/virtual/busy-opencode.db"),
            fingerprint: Some("source-fingerprint".into()),
            outcomes: VecDeque::from([
                Err(sqlite_busy_error()),
                Err(sqlite_locked_error()),
                Err(sqlite_busy_error()),
                Err(sqlite_locked_error()),
            ]),
            open_count: 0,
        };
        let mut sleeper = FakeBackoffSleeper::default();
        let mut store = Store::in_memory(1).unwrap();

        assert!(import_cutover_backfill_with_retry(
            &mut store,
            &legacy_path,
            &mut source,
            &mut sleeper,
            9_999,
        )
        .is_err());

        assert_eq!(source.open_count, 4);
        assert_eq!(sleeper.delays_ms, vec![100, 250, 500]);
        assert_eq!(cutover_counts(&store), (0, 0, 0));
        fs::remove_file(legacy_path).unwrap();
    }

    #[test]
    fn cutover_backfill_fails_closed_for_missing_source_then_a_later_full_retry_succeeds() {
        let legacy_path = legacy_path("cutover-missing-source");
        let cutoff = seed_cutover_legacy(&legacy_path, "ses-legacy");
        let source_path = opencode_path("cutover-missing-source");
        remove_opencode_fixture(&source_path);
        let legacy_before = fs::read(&legacy_path).unwrap();
        let mut sleeper = FakeBackoffSleeper::default();
        let mut store = Store::in_memory(1).unwrap();

        assert!(matches!(
            import_cutover_backfill_from_paths(
                &mut store,
                &legacy_path,
                &source_path,
                &mut sleeper,
                9_999,
            ),
            Err(ImportError::OpenCode(OpenCodeSourceError::Sqlite(_)))
        ));
        assert_eq!(cutover_counts(&store), (0, 0, 0));
        assert_eq!(fs::read(&legacy_path).unwrap(), legacy_before);

        let source = seed_opencode_source(&source_path, "ses-source", cutoff);
        drop(source);
        let source_before = fs::read(&source_path).unwrap();
        assert_eq!(
            import_cutover_backfill_from_paths(
                &mut store,
                &legacy_path,
                &source_path,
                &mut sleeper,
                10_000,
            )
            .unwrap(),
            ImportOutcome::Imported
        );
        assert_eq!(cutover_counts(&store), (2, 2, 1));
        assert_eq!(fs::read(&legacy_path).unwrap(), legacy_before);
        assert_eq!(fs::read(&source_path).unwrap(), source_before);
        fs::remove_file(legacy_path).unwrap();
        remove_opencode_fixture(&source_path);
    }

    #[test]
    fn cutover_backfill_fails_closed_for_unreadable_or_incompatible_persisted_sources() {
        let unreadable_legacy = legacy_path("cutover-unreadable-source");
        seed_cutover_legacy(&unreadable_legacy, "ses-legacy");
        let unreadable_source = opencode_path("cutover-unreadable-source");
        remove_opencode_fixture(&unreadable_source);
        fs::create_dir(&unreadable_source).unwrap();
        let mut sleeper = FakeBackoffSleeper::default();
        let mut unreadable_store = Store::in_memory(1).unwrap();

        assert!(matches!(
            import_cutover_backfill_from_paths(
                &mut unreadable_store,
                &unreadable_legacy,
                &unreadable_source,
                &mut sleeper,
                9_999,
            ),
            Err(ImportError::OpenCode(OpenCodeSourceError::Sqlite(_)))
        ));
        assert_eq!(cutover_counts(&unreadable_store), (0, 0, 0));
        fs::remove_dir(&unreadable_source).unwrap();
        fs::remove_file(unreadable_legacy).unwrap();

        let incompatible_legacy = legacy_path("cutover-incompatible-source");
        seed_cutover_legacy(&incompatible_legacy, "ses-legacy");
        let incompatible_source = opencode_path("cutover-incompatible-source");
        let source = create_opencode_source_with_session(
            &incompatible_source,
            "CREATE TABLE session(
                id TEXT PRIMARY KEY,
                parent_id TEXT,
                directory TEXT NOT NULL,
                title TEXT NOT NULL,
                time_created INTEGER NOT NULL,
                time_updated INTEGER NOT NULL
            );",
        );
        drop(source);
        let legacy_before = fs::read(&incompatible_legacy).unwrap();
        let source_before = fs::read(&incompatible_source).unwrap();
        let mut incompatible_store = Store::in_memory(1).unwrap();

        assert!(matches!(
            import_cutover_backfill_from_paths(
                &mut incompatible_store,
                &incompatible_legacy,
                &incompatible_source,
                &mut sleeper,
                9_999,
            ),
            Err(ImportError::OpenCode(
                OpenCodeSourceError::IncompatibleSchema {
                    table: "session",
                    column: Some("cost"),
                    violation: OpenCodeSchemaViolation::MissingColumn,
                }
            ))
        ));
        assert_eq!(cutover_counts(&incompatible_store), (0, 0, 0));
        assert_eq!(fs::read(&incompatible_legacy).unwrap(), legacy_before);
        assert_eq!(fs::read(&incompatible_source).unwrap(), source_before);
        fs::remove_file(incompatible_legacy).unwrap();
        remove_opencode_fixture(&incompatible_source);
    }

    #[test]
    fn cutover_backfill_rolls_back_malformed_source_rows_and_destination_or_legacy_failures() {
        let malformed_legacy = legacy_path("cutover-malformed-source-row");
        let cutoff = seed_cutover_legacy(&malformed_legacy, "ses-legacy");
        let malformed_source = opencode_path("cutover-malformed-source-row");
        let source = create_opencode_source(&malformed_source);
        source
            .execute(
                "INSERT INTO session(id, parent_id, directory, title, cost, time_created, time_updated)
                 VALUES ('ses-malformed', NULL, '/source', X'00FF', 1, ?1, ?2)",
                params![cutoff, cutoff + 1],
            )
            .unwrap();
        drop(source);
        let malformed_legacy_before = fs::read(&malformed_legacy).unwrap();
        let malformed_source_before = fs::read(&malformed_source).unwrap();
        let mut sleeper = FakeBackoffSleeper::default();
        let mut malformed_store = Store::in_memory(1).unwrap();

        assert!(matches!(
            import_cutover_backfill_from_paths(
                &mut malformed_store,
                &malformed_legacy,
                &malformed_source,
                &mut sleeper,
                9_999,
            ),
            Err(ImportError::OpenCode(OpenCodeSourceError::InvalidField {
                field: "title",
                violation: OpenCodeFieldViolation::ExpectedText,
            }))
        ));
        assert_eq!(cutover_counts(&malformed_store), (0, 0, 0));
        assert_eq!(
            fs::read(&malformed_legacy).unwrap(),
            malformed_legacy_before
        );
        assert_eq!(
            fs::read(&malformed_source).unwrap(),
            malformed_source_before
        );
        fs::remove_file(malformed_legacy).unwrap();
        remove_opencode_fixture(&malformed_source);

        let destination_legacy = legacy_path("cutover-destination-failure");
        let cutoff = seed_cutover_legacy(&destination_legacy, "ses-legacy");
        let destination_source = opencode_path("cutover-destination-failure");
        let source = seed_opencode_source(&destination_source, "ses-source", cutoff);
        drop(source);
        let destination_legacy_before = fs::read(&destination_legacy).unwrap();
        let destination_source_before = fs::read(&destination_source).unwrap();
        let mut destination_store = Store::in_memory(1).unwrap();
        destination_store
            .test_connection()
            .execute_batch(
                "CREATE TRIGGER reject_cutover_destination
                 BEFORE INSERT ON intent_session
                 WHEN NEW.session_id = 'ses-source'
                 BEGIN SELECT RAISE(ABORT, 'destination write failed'); END;",
            )
            .unwrap();

        assert!(import_cutover_backfill_from_paths(
            &mut destination_store,
            &destination_legacy,
            &destination_source,
            &mut sleeper,
            9_999,
        )
        .is_err());
        assert_eq!(cutover_counts(&destination_store), (0, 0, 0));
        assert_eq!(
            fs::read(&destination_legacy).unwrap(),
            destination_legacy_before
        );
        assert_eq!(
            fs::read(&destination_source).unwrap(),
            destination_source_before
        );
        fs::remove_file(destination_legacy).unwrap();
        remove_opencode_fixture(&destination_source);

        let invalid_legacy = legacy_path("cutover-legacy-failure");
        let cutoff = seed_cutover_legacy(&invalid_legacy, "ses-legacy");
        let legacy = Connection::open(&invalid_legacy).unwrap();
        legacy
            .execute("UPDATE session_status SET status = 'invalid'", [])
            .unwrap();
        drop(legacy);
        let valid_source = opencode_path("cutover-legacy-failure");
        let source = seed_opencode_source(&valid_source, "ses-source", cutoff);
        drop(source);
        let invalid_legacy_before = fs::read(&invalid_legacy).unwrap();
        let valid_source_before = fs::read(&valid_source).unwrap();
        let mut invalid_legacy_store = Store::in_memory(1).unwrap();

        assert!(matches!(
            import_cutover_backfill_from_paths(
                &mut invalid_legacy_store,
                &invalid_legacy,
                &valid_source,
                &mut sleeper,
                9_999,
            ),
            Err(ImportError::InvalidStatus(status)) if status == "invalid"
        ));
        assert_eq!(cutover_counts(&invalid_legacy_store), (0, 0, 0));
        assert_eq!(fs::read(&invalid_legacy).unwrap(), invalid_legacy_before);
        assert_eq!(fs::read(&valid_source).unwrap(), valid_source_before);
        fs::remove_file(invalid_legacy).unwrap();
        remove_opencode_fixture(&valid_source);
    }

    #[test]
    fn cutover_backfill_merges_legacy_with_post_cutoff_opencode_history() {
        let path = legacy_path("cutover-merge");
        let db = create_cutover_legacy(&path);
        db.execute(
            "INSERT INTO session_status VALUES (
                'ses-legacy', '/legacy/project', 'Legacy title', 'reopen', 7.5, 4,
                1, 99, 'old-mark', 13, '/legacy/cwd', 'legacy-branch', 'work',
                'live-fact', '2024-01-01T00:00:00Z'
            )",
            [],
        )
        .unwrap();
        drop(db);
        let legacy_before = fs::read(&path).unwrap();
        let cutoff = 1_704_067_200_000;
        let mut reader = FakeOpenCodePageReader {
            pages: vec![
                OpenCodeSessionPage {
                    sessions: vec![
                        OpenCodeSession {
                            id: "ses-without-created-time".into(),
                            parent_id: None,
                            directory: Some("/ignored".into()),
                            title: "No created time".into(),
                            cost: 1.0,
                            time_created: None,
                            time_updated: Some(cutoff + 1_000),
                        },
                        OpenCodeSession {
                            id: "ses-before".into(),
                            parent_id: None,
                            directory: Some("/ignored".into()),
                            title: "Older".into(),
                            cost: 1.0,
                            time_created: Some(cutoff - 1),
                            time_updated: Some(cutoff),
                        },
                        OpenCodeSession {
                            id: "ses-legacy".into(),
                            parent_id: Some("ses-source-parent".into()),
                            directory: Some("/source/override".into()),
                            title: "Source must lose".into(),
                            cost: 99.0,
                            time_created: Some(cutoff),
                            time_updated: Some(cutoff + 1),
                        },
                        OpenCodeSession {
                            id: "ses-at-cutoff".into(),
                            parent_id: Some("ses-before".into()),
                            directory: Some("/source/project".into()),
                            title: "Source title".into(),
                            cost: 2.5,
                            time_created: Some(cutoff),
                            time_updated: Some(cutoff + 2_000),
                        },
                    ],
                    next_cursor: Some(OpenCodePageCursor {
                        time_created: Some(cutoff),
                        id: "ses-at-cutoff".into(),
                    }),
                },
                OpenCodeSessionPage {
                    sessions: vec![OpenCodeSession {
                        id: "ses-after".into(),
                        parent_id: None,
                        directory: None,
                        title: String::new(),
                        cost: -1.0,
                        time_created: Some(cutoff + 1_000),
                        time_updated: None,
                    }],
                    next_cursor: None,
                },
            ],
            requested_after: Vec::new(),
        };
        let mut store = Store::in_memory(1).unwrap();

        import_cutover_backfill(&mut store, &path, &mut reader, 9_999).unwrap();

        assert_eq!(
            reader.requested_after,
            vec![
                None,
                Some(OpenCodePageCursor {
                    time_created: Some(cutoff),
                    id: "ses-at-cutoff".into(),
                }),
            ]
        );
        let mut statement = store
            .test_connection()
            .prepare(
                "SELECT session_id, status, priority, profile, cwd, title, project, branch, cost,
                    parent_session_id, source_created_unix_ms, source_updated_unix_ms,
                    preferred_restore_workspace, preferred_restore_monitor, restore_eligible,
                    created_unix_ms, updated_unix_ms
             FROM intent_session ORDER BY session_id",
            )
            .unwrap();
        let actual = statement
            .query_map([], |row| {
                Ok(ImportedSession {
                    session_id: row.get(0)?,
                    status: row.get(1)?,
                    priority: row.get(2)?,
                    profile: row.get(3)?,
                    cwd: row.get(4)?,
                    title: row.get(5)?,
                    project: row.get(6)?,
                    branch: row.get(7)?,
                    cost: row.get(8)?,
                    parent_session_id: row.get(9)?,
                    source_created_unix_ms: row.get(10)?,
                    source_updated_unix_ms: row.get(11)?,
                    preferred_restore_workspace: row.get(12)?,
                    preferred_restore_monitor: row.get(13)?,
                    restore_eligible: row.get(14)?,
                    created_unix_ms: row.get(15)?,
                    updated_unix_ms: row.get(16)?,
                })
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            actual,
            vec![
                ImportedSession {
                    session_id: "ses-after".into(),
                    status: "open".into(),
                    priority: 0,
                    profile: "personal".into(),
                    cwd: None,
                    title: String::new(),
                    project: String::new(),
                    branch: None,
                    cost: 0.0,
                    parent_session_id: None,
                    source_created_unix_ms: Some(cutoff + 1_000),
                    source_updated_unix_ms: None,
                    preferred_restore_workspace: None,
                    preferred_restore_monitor: None,
                    restore_eligible: 0,
                    created_unix_ms: cutoff + 1_000,
                    updated_unix_ms: cutoff + 1_000,
                },
                ImportedSession {
                    session_id: "ses-at-cutoff".into(),
                    status: "open".into(),
                    priority: 0,
                    profile: "personal".into(),
                    cwd: Some("/source/project".into()),
                    title: "Source title".into(),
                    project: "/source/project".into(),
                    branch: None,
                    cost: 2.5,
                    parent_session_id: Some("ses-before".into()),
                    source_created_unix_ms: Some(cutoff),
                    source_updated_unix_ms: Some(cutoff + 2_000),
                    preferred_restore_workspace: None,
                    preferred_restore_monitor: None,
                    restore_eligible: 0,
                    created_unix_ms: cutoff,
                    updated_unix_ms: cutoff + 2_000,
                },
                ImportedSession {
                    session_id: "ses-legacy".into(),
                    status: "reopen".into(),
                    priority: 4,
                    profile: "work".into(),
                    cwd: Some("/legacy/cwd".into()),
                    title: "Legacy title".into(),
                    project: "/legacy/project".into(),
                    branch: Some("legacy-branch".into()),
                    cost: 7.5,
                    parent_session_id: None,
                    source_created_unix_ms: None,
                    source_updated_unix_ms: None,
                    preferred_restore_workspace: Some(13),
                    preferred_restore_monitor: None,
                    restore_eligible: 0,
                    created_unix_ms: 9_999,
                    updated_unix_ms: 9_999,
                },
            ]
        );
        assert_eq!(
            store
                .test_connection()
                .query_row("SELECT COUNT(*) FROM import_marker", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            1
        );
        assert_eq!(fs::read(&path).unwrap(), legacy_before);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn cutover_backfill_skips_the_source_when_legacy_has_no_rows() {
        let path = legacy_path("cutover-empty");
        let db = create_cutover_legacy(&path);
        drop(db);
        let legacy_before = fs::read(&path).unwrap();
        let mut reader = FakeOpenCodePageReader {
            pages: Vec::new(),
            requested_after: Vec::new(),
        };
        let mut store = Store::in_memory(1).unwrap();

        import_cutover_backfill(&mut store, &path, &mut reader, 9_999).unwrap();

        assert!(reader.requested_after.is_empty());
        assert_eq!(
            store
                .test_connection()
                .query_row("SELECT COUNT(*) FROM intent_session", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
        assert_eq!(fs::read(&path).unwrap(), legacy_before);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn opencode_page_reader_boundary_accepts_a_deterministic_fake() {
        let cursor = OpenCodePageCursor {
            time_created: Some(10),
            id: "ses-first".into(),
        };
        let expected = OpenCodeSessionPage {
            sessions: vec![OpenCodeSession {
                id: "ses-second".into(),
                parent_id: Some("ses-first".into()),
                directory: Some("/work/second".into()),
                title: "Second".into(),
                cost: 2.5,
                time_created: Some(11),
                time_updated: Some(12),
            }],
            next_cursor: None,
        };
        let mut reader = FakeOpenCodePageReader {
            pages: vec![expected.clone()],
            requested_after: Vec::new(),
        };

        assert_eq!(reader.read_page(Some(&cursor)).unwrap(), expected);
        assert_eq!(reader.requested_after, vec![Some(cursor)]);
    }

    #[test]
    fn opencode_page_reader_uses_xdg_paths_and_a_wal_visible_stable_500_row_snapshot() {
        assert_eq!(
            opencode_database_path(
                Some(Path::new("/xdg/share")),
                Some(Path::new("/home/ignored"))
            )
            .unwrap(),
            PathBuf::from("/xdg/share/opencode/opencode.db")
        );
        assert_eq!(
            opencode_database_path(None, Some(Path::new("/home/demo"))).unwrap(),
            PathBuf::from("/home/demo/.local/share/opencode/opencode.db")
        );
        assert!(matches!(
            opencode_database_path(None, None),
            Err(OpenCodeSourceError::MissingDataHome)
        ));

        let path = opencode_path("paged-wal");
        let db = create_opencode_source(&path);
        for index in 0..502 {
            db.execute(
                "INSERT INTO session(id, parent_id, directory, title, cost, time_created, time_updated)
                 VALUES (?1, ?2, ?3, ?4, ?5, 1000, 2000)",
                params![
                    format!("ses-{index:04}"),
                    (index == 1).then_some("ses-0000"),
                    format!("/work/{index}"),
                    format!("Title {index}"),
                    index as f64 / 10.0,
                ],
            )
            .unwrap();
        }

        let mut reader = OpenCodeSqlitePageReader::open(&path).unwrap();
        let first = reader.read_page(None).unwrap();
        assert_eq!(first.sessions.len(), 500);
        assert_eq!(first.sessions[0].id, "ses-0000");
        assert_eq!(first.sessions[1].parent_id.as_deref(), Some("ses-0000"));
        assert_eq!(first.sessions[1].directory.as_deref(), Some("/work/1"));
        assert_eq!(first.sessions[1].title, "Title 1");
        assert_eq!(first.sessions[1].cost, 0.1);
        assert_eq!(first.sessions[1].time_created, Some(1000));
        assert_eq!(first.sessions[1].time_updated, Some(2000));
        assert_eq!(
            first.next_cursor,
            Some(crate::import::OpenCodePageCursor {
                time_created: Some(1000),
                id: "ses-0499".into(),
            })
        );

        db.execute(
            "INSERT INTO session(id, parent_id, directory, title, cost, time_created, time_updated)
             VALUES ('ses-late', NULL, '/late', 'Late', 9, 1001, 2001)",
            [],
        )
        .unwrap();
        let second = reader.read_page(first.next_cursor.as_ref()).unwrap();
        assert_eq!(
            second
                .sessions
                .iter()
                .map(|session| session.id.as_str())
                .collect::<Vec<_>>(),
            vec!["ses-0500", "ses-0501"]
        );
        assert_eq!(second.next_cursor, None);

        drop(reader);
        drop(db);
        remove_opencode_fixture(&path);
    }

    #[test]
    fn opencode_page_reader_reports_exact_session_schema_contract_errors_after_version_validation()
    {
        for (name, session_schema, expected_column, expected_violation) in [
            (
                "missing",
                "CREATE TABLE session(
                    id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL,
                    title TEXT NOT NULL, time_created INTEGER NOT NULL,
                    time_updated INTEGER NOT NULL
                );",
                "cost",
                OpenCodeSchemaViolation::MissingColumn,
            ),
            (
                "wrong-type",
                "CREATE TABLE session(
                    id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL,
                    title INTEGER NOT NULL, cost REAL NOT NULL DEFAULT 0,
                    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
                );",
                "title",
                OpenCodeSchemaViolation::WrongColumnContract,
            ),
            (
                "wrong-nullability",
                "CREATE TABLE session(
                    id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT,
                    title TEXT NOT NULL, cost REAL NOT NULL DEFAULT 0,
                    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
                );",
                "directory",
                OpenCodeSchemaViolation::WrongColumnContract,
            ),
            (
                "wrong-primary-key",
                "CREATE TABLE session(
                    id TEXT NOT NULL, parent_id TEXT, directory TEXT NOT NULL,
                    title TEXT NOT NULL, cost REAL NOT NULL DEFAULT 0,
                    time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL
                );",
                "id",
                OpenCodeSchemaViolation::WrongColumnContract,
            ),
        ] {
            let path = opencode_path(name);
            let db = create_opencode_source_with_session(&path, session_schema);
            assert_eq!(
                db.query_row(
                    "SELECT id FROM migration WHERE id = '20260510033149_session_usage'",
                    [],
                    |row| row.get::<_, String>(0),
                )
                .unwrap(),
                "20260510033149_session_usage"
            );
            drop(db);

            let error = OpenCodeSqlitePageReader::open(&path).unwrap_err();
            assert!(matches!(
                error,
                OpenCodeSourceError::IncompatibleSchema {
                    table: "session",
                    column: Some(column),
                    violation,
                } if column == expected_column && violation == expected_violation
            ));
            remove_opencode_fixture(&path);
        }
    }

    #[test]
    fn opencode_page_reader_decodes_design_defined_nulls_and_cost_coercions() {
        assert_eq!(
            decode_raw_opencode_session("'ses-null', NULL, NULL, NULL, NULL, NULL, NULL").unwrap(),
            OpenCodeSession {
                id: "ses-null".into(),
                parent_id: None,
                directory: None,
                title: String::new(),
                cost: 0.0,
                time_created: None,
                time_updated: None,
            }
        );
        for cost in ["'not-a-number'", "X'00FF'", "-2", "1e999"] {
            let decoded = decode_raw_opencode_session(&format!(
                "'ses-cost', NULL, '/work', 'Title', {cost}, 10, 11"
            ))
            .unwrap();
            assert_eq!(decoded.cost, 0.0, "cost fixture {cost}");
        }
    }

    #[test]
    fn opencode_page_reader_rejects_malformed_required_text_and_timestamp_values() {
        for (field, values, violation) in [
            (
                "directory",
                "'ses-dir', NULL, 42, 'Title', 1, 10, 11",
                OpenCodeFieldViolation::ExpectedText,
            ),
            (
                "title",
                "'ses-title', NULL, '/work', 42, 1, 10, 11",
                OpenCodeFieldViolation::ExpectedText,
            ),
            (
                "time_created",
                "'ses-created', NULL, '/work', 'Title', 1, 'not-a-time', 11",
                OpenCodeFieldViolation::ExpectedInteger,
            ),
            (
                "time_updated",
                "'ses-updated', NULL, '/work', 'Title', 1, 10, 1.5",
                OpenCodeFieldViolation::ExpectedInteger,
            ),
        ] {
            let error = decode_raw_opencode_session(values).unwrap_err();
            assert!(matches!(
                error,
                OpenCodeSourceError::InvalidField {
                    field: actual_field,
                    violation: actual_violation,
                } if actual_field == field && actual_violation == violation
            ));
        }
    }

    #[test]
    fn opencode_page_reader_cannot_mutate_its_read_only_source_connection() {
        let path = opencode_path("read-only");
        let db = create_opencode_source(&path);
        db.execute(
            "INSERT INTO session VALUES ('ses-source', NULL, '/work', 'Title', 1, 10, 11)",
            [],
        )
        .unwrap();

        let reader = OpenCodeSqlitePageReader::open(&path).unwrap();
        let error = reader
            .connection
            .execute("DELETE FROM session WHERE id = 'ses-source'", [])
            .unwrap_err();
        assert!(error.to_string().contains("readonly"));
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM session", [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            1
        );

        drop(reader);
        drop(db);
        remove_opencode_fixture(&path);
    }

    #[test]
    fn opencode_page_reader_orders_timestamps_before_ids_and_decodes_numeric_costs() {
        let path = opencode_path("ordering");
        let db = create_opencode_source(&path);
        for (id, cost, created) in [
            ("ses-later", 4.0, 20),
            ("ses-z", 3.5, 10),
            ("ses-a", 2.0, 10),
        ] {
            db.execute(
                "INSERT INTO session(id, parent_id, directory, title, cost, time_created, time_updated)
                 VALUES (?1, NULL, '/work', ?1, ?2, ?3, ?3)",
                params![id, cost, created],
            )
            .unwrap();
        }

        let mut reader = OpenCodeSqlitePageReader::open(&path).unwrap();
        let page = reader.read_page(None).unwrap();
        assert_eq!(
            page.sessions
                .iter()
                .map(|session| (session.id.as_str(), session.cost, session.time_created))
                .collect::<Vec<_>>(),
            vec![
                ("ses-a", 2.0, Some(10)),
                ("ses-z", 3.5, Some(10)),
                ("ses-later", 4.0, Some(20))
            ]
        );
        assert_eq!(page.next_cursor, None);

        drop(reader);
        drop(db);
        remove_opencode_fixture(&path);
    }

    #[test]
    fn import_preserves_only_intent_and_historical_display_metadata_idempotently() {
        let path = legacy_path("import");
        let db = create_legacy(&path);
        db.execute(
            "INSERT INTO session_status VALUES (?1, ?2, ?3, ?4, ?5, ?6, 1, 99, 'oc_old', ?7, ?8, ?9, NULL, 'live-fact')",
            params!["ses-import", "/legacy/project", "Legacy title", "reopen", -4.0, 7, 13, "/legacy/cwd", "legacy-branch"],
        )
        .unwrap();
        drop(db);
        let before = fs::read(&path).unwrap();
        let mut store = Store::in_memory(100).unwrap();

        assert_eq!(
            import_legacy_intent(&mut store, &path, Some("source-hash"), 100).unwrap(),
            ImportOutcome::Imported
        );
        assert_eq!(
            import_legacy_intent(&mut store, &path, Some("changed-hash"), 200).unwrap(),
            ImportOutcome::AlreadyImported
        );

        let actual = store.test_connection().query_row(
            "SELECT status, priority, profile, cwd, preferred_restore_workspace, preferred_restore_monitor, title, project, branch, cost, restore_eligible FROM intent_session WHERE session_id = 'ses-import'",
            [], |row| Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?, row.get::<_, String>(2)?, row.get::<_, Option<String>>(3)?, row.get::<_, Option<i64>>(4)?, row.get::<_, Option<String>>(5)?, row.get::<_, String>(6)?, row.get::<_, String>(7)?, row.get::<_, Option<String>>(8)?, row.get::<_, f64>(9)?, row.get::<_, i64>(10)?)),
        ).unwrap();
        assert_eq!(
            actual,
            (
                "reopen".into(),
                7,
                "personal".into(),
                Some("/legacy/cwd".into()),
                Some(13),
                None,
                "Legacy title".into(),
                "/legacy/project".into(),
                Some("legacy-branch".into()),
                0.0,
                0
            )
        );
        let counts = store.test_connection().query_row(
            "SELECT (SELECT COUNT(*) FROM import_marker WHERE name = ?1), (SELECT COUNT(*) FROM binding), (SELECT COUNT(*) FROM materialized_session)",
            [LEGACY_IMPORT_MARKER], |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?, row.get::<_, i64>(2)?)),
        ).unwrap();
        assert_eq!(counts, (1, 0, 0));
        assert_eq!(fs::read(&path).unwrap(), before);
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn import_rolls_back_all_rows_and_marker_when_a_new_database_write_fails() {
        let path = legacy_path("rollback");
        let db = create_legacy(&path);
        db.execute(
            "INSERT INTO session_status VALUES ('ses-good', '/project', 'good', 'open', 1, 1, 1, 1, 'mark', 3, '/cwd', 'main', 'personal', 'fact')",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO session_status VALUES ('ses-bad', '/project', 'bad', 'open', 1, -1, 1, 1, 'mark', 3, '/cwd', 'main', 'personal', 'fact')",
            [],
        )
        .unwrap();
        drop(db);
        let before_failure = fs::read(&path).unwrap();
        let mut store = Store::in_memory(100).unwrap();
        store.ensure_session("already-here", 50).unwrap();

        assert!(import_legacy_intent(&mut store, &path, None, 100).is_err());
        let counts = store.test_connection().query_row(
            "SELECT (SELECT COUNT(*) FROM intent_session), (SELECT COUNT(*) FROM import_marker)", [],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        ).unwrap();
        assert_eq!(counts, (1, 0));
        assert_eq!(fs::read(&path).unwrap(), before_failure);

        let db = Connection::open(&path).unwrap();
        db.execute(
            "UPDATE session_status SET priority = 2 WHERE session_id = 'ses-bad'",
            [],
        )
        .unwrap();
        drop(db);
        assert_eq!(
            import_legacy_intent(&mut store, &path, None, 200).unwrap(),
            ImportOutcome::Imported
        );
        assert_eq!(
            import_legacy_intent(&mut store, &path, None, 300).unwrap(),
            ImportOutcome::AlreadyImported
        );
        let counts = store.test_connection().query_row(
            "SELECT (SELECT COUNT(*) FROM intent_session), (SELECT COUNT(*) FROM import_marker)", [],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        ).unwrap();
        assert_eq!(counts, (3, 1));
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn import_rejects_invalid_or_null_status_without_changing_source_or_destination() {
        for (name, status, expected_status) in [
            ("invalid", Some("other"), "other"),
            ("null", None, "<null>"),
        ] {
            let path = legacy_path(name);
            let db = create_legacy(&path);
            db.execute(
                "INSERT INTO session_status VALUES (?1, '/project', 'bad', ?2, 1, 1, 1, 1, 'mark', 3, '/cwd', 'main', 'personal', 'fact')",
                params![format!("ses-{name}"), status],
            )
            .unwrap();
            drop(db);
            let before = fs::read(&path).unwrap();
            let mut store = Store::in_memory(100).unwrap();

            match import_legacy_intent(&mut store, &path, None, 100) {
                Err(ImportError::InvalidStatus(status)) => assert_eq!(status, expected_status),
                outcome => panic!("expected invalid status, got {outcome:?}"),
            }
            let counts = store.test_connection().query_row(
                "SELECT (SELECT COUNT(*) FROM intent_session), (SELECT COUNT(*) FROM import_marker)", [],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
            ).unwrap();
            assert_eq!(counts, (0, 0));
            assert_eq!(fs::read(&path).unwrap(), before);
            fs::remove_file(path).unwrap();
        }
    }

    #[test]
    fn import_maps_every_durable_status_and_nullable_profile_or_cwd() {
        let path = legacy_path("statuses");
        let db = create_legacy(&path);
        for (id, status, priority, profile, cwd) in [
            ("ses-open", "open", 1, Some("work"), Some("/open")),
            ("ses-closed", "closed", 2, Some("archive"), Some("/closed")),
            ("ses-stash", "stash", 3, Some("personal"), Some("/stash")),
            ("ses-reopen", "reopen", 4, None, None),
        ] {
            db.execute(
                "INSERT INTO session_status VALUES (?1, '/project', 'title', ?2, 1, ?3, 1, 1, 'mark', 3, ?4, 'main', ?5, 'fact')",
                params![id, status, priority, cwd, profile],
            )
            .unwrap();
        }
        drop(db);
        let mut store = Store::in_memory(100).unwrap();

        assert_eq!(
            import_legacy_intent(&mut store, &path, None, 100).unwrap(),
            ImportOutcome::Imported
        );
        let mut statement = store.test_connection().prepare(
            "SELECT session_id, status, priority, profile, cwd FROM intent_session ORDER BY session_id",
        ).unwrap();
        let actual = statement
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                    row.get::<_, String>(3)?,
                    row.get::<_, Option<String>>(4)?,
                ))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            actual,
            vec![
                (
                    "ses-closed".into(),
                    "closed".into(),
                    2,
                    "archive".into(),
                    Some("/closed".into())
                ),
                (
                    "ses-open".into(),
                    "open".into(),
                    1,
                    "work".into(),
                    Some("/open".into())
                ),
                (
                    "ses-reopen".into(),
                    "reopen".into(),
                    4,
                    "personal".into(),
                    None
                ),
                (
                    "ses-stash".into(),
                    "stash".into(),
                    3,
                    "personal".into(),
                    Some("/stash".into())
                ),
            ]
        );
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn import_coerces_legacy_costs_to_finite_non_negative_display_values() {
        let path = legacy_path("costs");
        let db = create_legacy(&path);
        db.execute_batch(
            "INSERT INTO session_status(session_id, project, status, cost, priority) VALUES
                ('ses-null', '/project', 'open', NULL, 1),
                ('ses-text', '/project', 'open', '3.25', 1),
                ('ses-text-invalid', '/project', 'open', 'not-a-number', 1),
                ('ses-blob', '/project', 'open', X'00FF', 1),
                ('ses-negative', '/project', 'open', -2.0, 1),
                ('ses-infinite', '/project', 'open', 1e999, 1);",
        )
        .unwrap();
        assert!(db
            .query_row(
                "SELECT cost FROM session_status WHERE session_id = 'ses-infinite'",
                [],
                |row| row.get::<_, f64>(0),
            )
            .unwrap()
            .is_infinite());
        drop(db);
        let mut store = Store::in_memory(100).unwrap();

        import_legacy_intent(&mut store, &path, None, 100).unwrap();
        let mut statement = store
            .test_connection()
            .prepare("SELECT session_id, cost FROM intent_session ORDER BY session_id")
            .unwrap();
        let actual = statement
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, f64>(1)?))
            })
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        assert_eq!(
            actual,
            vec![
                ("ses-blob".into(), 0.0),
                ("ses-infinite".into(), 0.0),
                ("ses-negative".into(), 0.0),
                ("ses-null".into(), 0.0),
                ("ses-text".into(), 3.25),
                ("ses-text-invalid".into(), 0.0),
            ]
        );
        fs::remove_file(path).unwrap();
    }

    #[test]
    fn title_resolver_executes_one_title_select_for_multiple_ids() {
        let path = opencode_path("title-query-count");
        let source = create_opencode_source(&path);
        source
            .execute_batch(
                "INSERT INTO session VALUES
                    ('ses-first', NULL, '/first', 'First', 0, 1, 1),
                    ('ses-second', NULL, '/second', 'Second', 0, 2, 2);",
            )
            .unwrap();
        drop(source);

        super::start_title_query_trace();
        let titles = read_session_titles(
            &path,
            &std::collections::BTreeSet::from(["ses-first".to_owned(), "ses-second".to_owned()]),
        )
        .unwrap();
        let queries = super::take_title_query_trace();

        assert_eq!(titles.len(), 2);
        assert_eq!(
            queries
                .iter()
                .filter(|query| query.starts_with("SELECT id, title FROM session WHERE id IN"))
                .count(),
            1
        );
        remove_opencode_fixture(&path);
    }

    #[test]
    fn activity_projection_batches_duplicate_ids_and_keeps_title_reads_batched() {
        let path = opencode_path("activity-query-count");
        let source = create_opencode_source(&path);
        source
            .execute_batch(include_str!("../tests/fixtures/activity-schema.sql"))
            .unwrap();
        let mut store = Store::in_memory(0).unwrap();
        for (id, time) in [("ses-first", 10), ("ses-second", 20)] {
            source
                .execute(
                    "INSERT INTO session VALUES (?1,NULL,'/project',?1,0,1,1)",
                    [id],
                )
                .unwrap();
            source
                .execute(
                    "INSERT INTO message(id,session_id,time_created,data) VALUES (?1,?1,?2,?3)",
                    rusqlite::params![id, time, r#"{"role":"user"}"#],
                )
                .unwrap();
            store.ensure_session(id, 0).unwrap();
        }
        let mut rows = store.list(None).unwrap();
        rows.push(rows[0].clone());
        super::start_title_query_trace();
        super::read_session_rows(&path, &mut rows).unwrap();
        let queries = super::take_title_query_trace();
        assert_eq!(
            queries
                .iter()
                .filter(|query| query.starts_with("SELECT id, title FROM session WHERE id IN"))
                .count(),
            1
        );
        assert_eq!(
            queries
                .iter()
                .filter(|query| query.starts_with("WITH messages AS MATERIALIZED"))
                .count(),
            1
        );
        assert_eq!(
            rows.iter()
                .map(|row| row.last_activity_at_unix_ms)
                .collect::<Vec<_>>(),
            vec![Some(10), Some(20), Some(10)]
        );
        drop(source);
        remove_opencode_fixture(&path);
    }

    #[test]
    fn activity_projection_uses_session_index_with_unrelated_part_history() {
        let path = opencode_path("activity-session-index");
        let source = create_opencode_source(&path);
        source
            .execute_batch(include_str!("../tests/fixtures/activity-schema.sql"))
            .unwrap();
        source.execute_batch(
            r#"INSERT INTO session VALUES ('ses-selected',NULL,'/project','Selected',0,1,1),
                                         ('ses-unrelated',NULL,'/history','Unrelated',0,1,1);
               INSERT INTO message(id,session_id,time_created,data)
                   VALUES ('selected','ses-selected',10,'{"role":"assistant"}');
               INSERT INTO part(id,session_id,message_id,data)
                   VALUES ('selected','ses-selected','selected','{"type":"text","time":{"end":20}}');
               WITH RECURSIVE history(n) AS (
                   VALUES(1) UNION ALL SELECT n+1 FROM history WHERE n < 10000
               ) INSERT INTO message(id,session_id,time_created,data)
                   SELECT 'old-'||n,'ses-unrelated',999999,'{"role":"assistant"}' FROM history;
               INSERT INTO part(id,session_id,message_id,data)
                   SELECT id,session_id,id,'{"type":"text","time":{"end":999999}}'
                   FROM message WHERE session_id='ses-unrelated';"#,
        ).unwrap();
        let mut store = Store::in_memory(0).unwrap();
        store.ensure_session("ses-selected", 0).unwrap();
        let mut rows = store.list(None).unwrap();
        super::start_title_query_trace();
        super::read_session_rows(&path, &mut rows).unwrap();
        let queries = super::take_title_query_trace();
        assert_eq!(rows[0].last_activity_at_unix_ms, Some(20));

        let query = queries
            .iter()
            .find(|query| query.starts_with("WITH messages AS MATERIALIZED"))
            .unwrap();
        let plan = source
            .prepare(&format!("EXPLAIN QUERY PLAN {query}"))
            .unwrap()
            .query_map([], |row| row.get::<_, String>(3))
            .unwrap()
            .collect::<Result<Vec<_>, _>>()
            .unwrap();
        let version: String = source
            .query_row("SELECT sqlite_version()", [], |row| row.get(0))
            .unwrap();
        println!("SQLite {version} activity plan:\n{}", plan.join("\n"));
        assert!(
            plan.iter().any(|step| {
                step.contains("SEARCH p USING INDEX part_session_id_idx")
                    && step.contains("session_id=?")
            }),
            "base part access must use the session index, not scan unrelated history"
        );
        drop(source);
        remove_opencode_fixture(&path);
    }

    #[test]
    fn activity_projection_materializes_only_compact_milestones() {
        let path = opencode_path("activity-compact-payloads");
        let source = create_opencode_source(&path);
        source
            .execute_batch(include_str!("../tests/fixtures/activity-schema.sql"))
            .unwrap();
        source.execute_batch("BEGIN").unwrap();
        let mut store = Store::in_memory(0).unwrap();
        let mut expected = std::collections::BTreeMap::new();
        for index in 0..64 {
            let id = format!("ses-{index:02}");
            source
                .execute(
                    "INSERT INTO session VALUES (?1,NULL,'/project',?1,0,1,1)",
                    [&id],
                )
                .unwrap();
            store.ensure_session(&id, 0).unwrap();
            expected.insert(id.clone(), 1000 + index);
            for role in ["user", "assistant"] {
                let message = format!("{id}-{role}");
                let data = serde_json::json!({"role":role,"time":{"completed":300+index},"metadata":"m".repeat(1024)});
                source
                    .execute(
                        "INSERT INTO message(id,session_id,time_created,data) VALUES (?1,?2,?3,?4)",
                        rusqlite::params![message, id, 100 + index, data.to_string()],
                    )
                    .unwrap();
                for part in 0..4 {
                    let data = match part {
                        0 => {
                            serde_json::json!({"type":"text","text":"x".repeat(8192),"time":{"start":400+index,"end":500+index}})
                        }
                        1 => {
                            serde_json::json!({"type":"reasoning","text":"x".repeat(8192),"time":{"start":600+index,"end":700+index}})
                        }
                        2 => {
                            serde_json::json!({"type":"tool","state":{"status":"completed","output":"x".repeat(8192),"time":{"start":800+index,"end":900+index}}})
                        }
                        _ => {
                            serde_json::json!({"type":"tool","state":{"status":"running","output":"x".repeat(8192),"time":{"start":1000+index,"end":9999999}}})
                        }
                    };
                    source
                        .execute(
                            "INSERT INTO part(id,session_id,message_id,data) VALUES (?1,?2,?3,?4)",
                            rusqlite::params![
                                format!("{message}-{part}"),
                                id,
                                message,
                                data.to_string()
                            ],
                        )
                        .unwrap();
                }
            }
        }
        source.execute_batch("COMMIT").unwrap();
        let mut rows = store.list(None).unwrap();
        super::start_title_query_trace();
        super::read_session_rows(&path, &mut rows).unwrap();
        let queries = super::take_title_query_trace();
        let query = queries
            .iter()
            .find(|query| query.starts_with("WITH messages AS MATERIALIZED"))
            .unwrap();
        assert_eq!(
            rows.iter()
                .map(|row| (
                    row.session_id.clone(),
                    row.last_activity_at_unix_ms.unwrap()
                ))
                .collect::<std::collections::BTreeMap<_, _>>(),
            expected
        );

        let mut timings = Vec::new();
        for _ in 0..3 {
            let started = std::time::Instant::now();
            let result = source
                .prepare(query)
                .unwrap()
                .query_map([], |row| {
                    Ok((row.get::<_, String>(0)?, row.get::<_, i64>(1)?))
                })
                .unwrap()
                .collect::<Result<std::collections::BTreeMap<_, _>, _>>()
                .unwrap();
            timings.push(started.elapsed());
            assert_eq!(result, expected);
        }
        timings.sort();
        let source_bytes: i64 = source.query_row(
            "SELECT (SELECT SUM(length(data)) FROM message) + (SELECT SUM(length(data)) FROM part)", [], |row| row.get(0),
        ).unwrap();
        let version: String = source
            .query_row("SELECT sqlite_version()", [], |row| row.get(0))
            .unwrap();
        println!(
            "SQLite {version}: input_bytes={source_bytes}, equal_results=64, median_query_us={}",
            timings[1].as_micros()
        );

        // Inspect the actual CTE rows, not the query's spelling or an elapsed-time threshold.
        let prefix = query
            .rsplit_once("SELECT session_id, MAX(value) FROM candidates")
            .unwrap()
            .0;
        let mut sizes = Vec::new();
        for table in ["messages", "parts"] {
            let mut statement = source
                .prepare(&format!("{prefix} SELECT * FROM {table}"))
                .unwrap();
            let columns = statement.column_count();
            let mut cursor = statement.query([]).unwrap();
            let (mut count, mut bytes) = (0, 0);
            while let Some(row) = cursor.next().unwrap() {
                count += 1;
                for column in 0..columns {
                    if let rusqlite::types::ValueRef::Text(value)
                    | rusqlite::types::ValueRef::Blob(value) = row.get_ref(column).unwrap()
                    {
                        bytes += value.len();
                    }
                }
            }
            println!("{table}: rows={count}, intermediate_text_bytes={bytes}");
            sizes.push((count, bytes));
        }
        drop(source);
        remove_opencode_fixture(&path);
        assert!(sizes.iter().all(|(count, bytes)| *count > 0 && *bytes <= count * 256),
            "materialized rows must not retain irrelevant message metadata or tool output/text: {sizes:?}");
    }
}
