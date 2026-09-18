use std::{collections::HashMap, path::Path};

use rusqlite::{
    params, Connection, OpenFlags, OptionalExtension, Row, Transaction, TransactionBehavior,
};
use sha2::{Digest, Sha256};

use crate::{
    domain::{
        BindingId, BindingState, Color, DeadReason, Location, PublisherSource, DETACH_GRACE_MS,
    },
    ipc::{DetachReason, EventPayload},
    migration::{migrate, migrate_v3_to_v4},
    paging::PagingError,
    rpc::{
        ActiveKittyTarget, EffectiveState, IntentStatus, JumpCandidate, PrepareLaunchData,
        PriorityExpectation, RepairRootBackfillTimestampsData, RestoreCandidate, SessionRow,
        ROOT_BACKFILL_REPAIR_MANIFEST_SHA256,
    },
};

pub type StoreResult<T> = Result<T, StoreError>;

#[derive(Debug)]
pub enum StoreError {
    Sql(rusqlite::Error),
    InvalidDisplayCost,
    SessionNotFound,
    PriorityConflict,
    InvalidArgument,
    Paging(PagingError),
    TitleSourceUnavailable,
    AdministrativeRepair(String),
}

impl From<rusqlite::Error> for StoreError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Sql(error)
    }
}

pub struct Store {
    connection: Connection,
    projection_trace: Vec<String>,
    fail_next_event: bool,
    fail_next_handoff: bool,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct DisplayMetadata<'a> {
    pub title: Option<&'a str>,
    pub project: Option<&'a str>,
    pub branch: Option<&'a str>,
    pub cost: Option<f64>,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProjectionState {
    pub revision: u64,
    pub material_hash: String,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct RecoverableLivenessAssociation {
    pub binding: BindingId,
    pub source: PublisherSource,
    pub profile: String,
    pub cwd: String,
    pub state: BindingState,
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct EventReduction {
    pub accepted: bool,
    pub affected_roots: Vec<String>,
}

const ROOT_BACKFILL_REPAIR_MARKER: &str = "repair-root-backfill-timestamps-v1";
const ROOT_BACKFILL_REPAIR_SOURCE: &str = "administrative:repair_root_backfill_timestamps_v1;canonical=session_id<TAB>source_created<TAB>source_updated<LF>;order=bytewise";
const ROOT_BACKFILL_CLUSTER_START: i64 = 1_786_102_392_603;
const ROOT_BACKFILL_CLUSTER_END: i64 = 1_786_102_394_213;
const ROOT_BACKFILL_EXPECTED_COUNT: i64 = 107;
const ROOT_BACKFILL_MANIFEST_BYTES: &[u8] = include_bytes!("root_backfill_manifest_v1.tsv");
const ROOT_BACKFILL_MANIFEST: &str = include_str!("root_backfill_manifest_v1.tsv");

impl Store {
    pub fn open(path: impl AsRef<Path>, now_unix_ms: i64) -> StoreResult<Self> {
        let mut connection = Connection::open(path)?;
        migrate(&mut connection, now_unix_ms)?;
        Ok(Self::from_connection(connection))
    }

    pub fn requires_parent_repair(path: impl AsRef<Path>) -> StoreResult<bool> {
        let connection = match Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY) {
            Ok(connection) => connection,
            Err(rusqlite::Error::SqliteFailure(error, _))
                if error.code == rusqlite::ErrorCode::CannotOpen =>
            {
                return Ok(false)
            }
            Err(error) => return Err(error.into()),
        };
        let version = connection
            .query_row("SELECT MAX(version) FROM schema_migration", [], |row| {
                row.get::<_, Option<i64>>(0)
            })
            .optional()?
            .flatten();
        if version != Some(3) {
            return Ok(false);
        }
        Ok(
            connection.query_row("SELECT EXISTS(SELECT 1 FROM intent_session)", [], |row| {
                row.get(0)
            })?,
        )
    }

    pub fn open_with_parent_snapshot(
        path: impl AsRef<Path>,
        now_unix_ms: i64,
        parent_snapshot: &[(String, Option<String>)],
    ) -> StoreResult<Self> {
        let mut connection = Connection::open(path)?;
        connection.execute_batch(
            "PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;",
        )?;
        migrate_v3_to_v4(&mut connection, now_unix_ms, parent_snapshot)?;
        migrate(&mut connection, now_unix_ms)?;
        Ok(Self::from_connection(connection))
    }

    pub fn in_memory(now_unix_ms: i64) -> StoreResult<Self> {
        let mut connection = Connection::open_in_memory()?;
        migrate(&mut connection, now_unix_ms)?;
        Ok(Self::from_connection(connection))
    }

    fn from_connection(connection: Connection) -> Self {
        Self {
            connection,
            projection_trace: Vec::new(),
            fail_next_event: false,
            fail_next_handoff: false,
        }
    }

    pub fn ensure_session(&mut self, session_id: &str, now_unix_ms: i64) -> StoreResult<()> {
        self.connection.execute(
            "INSERT INTO intent_session(session_id, created_unix_ms, updated_unix_ms) VALUES (?1, ?2, ?2) ON CONFLICT(session_id) DO NOTHING",
            params![session_id, now_unix_ms],
        )?;
        Ok(())
    }

    pub fn set_session_context(
        &mut self,
        session_id: &str,
        profile: &str,
        cwd: &str,
        now_unix_ms: i64,
    ) -> StoreResult<()> {
        self.connection.execute(
            "UPDATE intent_session SET profile = ?1, cwd = ?2, updated_unix_ms = ?3 WHERE session_id = ?4",
            params![profile, cwd, now_unix_ms, session_id],
        )?;
        Ok(())
    }

    pub fn refresh_display_metadata(
        &mut self,
        session_id: &str,
        metadata: DisplayMetadata<'_>,
        now_unix_ms: i64,
    ) -> StoreResult<()> {
        if metadata
            .cost
            .is_some_and(|cost| !cost.is_finite() || cost < 0.0)
        {
            return Err(StoreError::InvalidDisplayCost);
        }
        self.connection.execute(
            "UPDATE intent_session SET
                title = CASE WHEN ?1 THEN ?2 ELSE title END,
                project = CASE WHEN ?3 THEN ?4 ELSE project END,
                branch = CASE WHEN ?5 THEN ?6 ELSE branch END,
                cost = CASE WHEN ?7 THEN ?8 ELSE cost END,
                updated_unix_ms = ?9
             WHERE session_id = ?10",
            params![
                metadata.title.is_some(),
                metadata.title,
                metadata.project.is_some(),
                metadata.project,
                metadata.branch.is_some(),
                metadata.branch,
                metadata.cost.is_some(),
                metadata.cost,
                now_unix_ms,
                session_id,
            ],
        )?;
        Ok(())
    }

    pub fn set_preferred_restore_location(
        &mut self,
        session_id: &str,
        location: &Location,
        now_unix_ms: i64,
    ) -> StoreResult<()> {
        let updated = self.connection.execute(
            "UPDATE intent_session
             SET preferred_restore_workspace = ?1,
                 preferred_restore_monitor = ?2,
                 updated_unix_ms = ?3
             WHERE session_id = ?4",
            params![
                location.workspace,
                location.monitor,
                now_unix_ms,
                session_id
            ],
        )?;
        if updated == 0 {
            return Err(StoreError::SessionNotFound);
        }
        Ok(())
    }

    pub fn preferred_restore_location(&self, session_id: &str) -> StoreResult<Option<Location>> {
        self.connection
            .query_row(
                "SELECT preferred_restore_workspace, preferred_restore_monitor
                 FROM intent_session WHERE session_id = ?1",
                [session_id],
                |row| {
                    Ok((
                        row.get::<_, Option<u32>>(0)?,
                        row.get::<_, Option<String>>(1)?,
                    ))
                },
            )
            .optional()
            .map(|location| {
                location.and_then(|(workspace, monitor)| {
                    workspace
                        .zip(monitor)
                        .map(|(workspace, monitor)| Location::new(workspace, monitor))
                })
            })
            .map_err(Into::into)
    }

    pub fn publisher_candidate_is_revoked(
        &self,
        binding: &BindingId,
        source: &PublisherSource,
    ) -> StoreResult<bool> {
        self.connection
            .query_row(
                "SELECT
                   (EXISTS(SELECT 1 FROM binding WHERE session_id=?1
                     AND op_boot_id=?2 AND op_pid=?3 AND op_starttime_ticks=?4
                     AND kitty_boot_id=?5 AND kitty_pid=?6 AND kitty_starttime_ticks=?7
                     AND state IN ('superseded','dead'))
                   AND NOT EXISTS(SELECT 1 FROM binding WHERE session_id=?1
                     AND op_boot_id=?2 AND op_pid=?3 AND op_starttime_ticks=?4
                     AND kitty_boot_id=?5 AND kitty_pid=?6 AND kitty_starttime_ticks=?7
                     AND state IN ('active','detached')))
                   OR
                   (EXISTS(SELECT 1 FROM binding WHERE session_id=?1
                     AND op_boot_id=?2 AND op_pid=?3 AND op_starttime_ticks=?4
                     AND kitty_boot_id=?5 AND kitty_pid=?6 AND kitty_starttime_ticks=?7
                     AND publisher_id=?8 AND publisher_generation=?9
                     AND state IN ('superseded','dead'))
                   AND NOT EXISTS(SELECT 1 FROM binding WHERE session_id=?1
                     AND op_boot_id=?2 AND op_pid=?3 AND op_starttime_ticks=?4
                     AND kitty_boot_id=?5 AND kitty_pid=?6 AND kitty_starttime_ticks=?7
                     AND publisher_id=?8 AND publisher_generation=?9
                     AND state IN ('active','detached')))",
                params![
                    binding.session_id,
                    binding.opencode.boot_id,
                    binding.opencode.pid,
                    binding.opencode.starttime_ticks,
                    binding.kitty.boot_id,
                    binding.kitty.pid,
                    binding.kitty.starttime_ticks,
                    source.id,
                    source.generation,
                ],
                |row| row.get(0),
            )
            .map_err(Into::into)
    }

    pub fn activate_validated_binding(
        &mut self,
        binding: &BindingId,
        source: &PublisherSource,
        profile: &str,
        cwd: &str,
        pending_event: Option<(&EventPayload, u64, i64)>,
        now_unix_ms: i64,
    ) -> StoreResult<EventReduction> {
        let fail_after_copy = self.fail_next_handoff;
        self.fail_next_handoff = false;
        let fail_after_event = pending_event.is_some() && self.fail_next_event;
        if pending_event.is_some() {
            self.fail_next_event = false;
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        transaction.execute(
            "INSERT OR IGNORE INTO opencode_incarnation VALUES (?1, ?2, ?3, 'opencode')",
            params![
                binding.opencode.boot_id,
                binding.opencode.pid,
                binding.opencode.starttime_ticks
            ],
        )?;
        transaction.execute(
            "INSERT OR IGNORE INTO kitty_incarnation VALUES (?1, ?2, ?3, 'kitty')",
            params![
                binding.kitty.boot_id,
                binding.kitty.pid,
                binding.kitty.starttime_ticks
            ],
        )?;
        transaction.execute(
            "INSERT OR IGNORE INTO publisher_source(publisher_id, publisher_generation) VALUES (?1, ?2)",
            params![source.id, source.generation],
        )?;
        transaction.execute(
            "INSERT INTO intent_session(session_id, created_unix_ms, updated_unix_ms)
             VALUES (?1, ?2, ?2) ON CONFLICT(session_id) DO NOTHING",
            params![binding.session_id, now_unix_ms],
        )?;
        transaction.execute(
            "UPDATE intent_session SET profile=?1,cwd=?2,updated_unix_ms=?3 WHERE session_id=?4",
            params![profile, cwd, now_unix_ms, binding.session_id],
        )?;
        let retained = transaction.execute(
            "UPDATE binding SET restore_eligible = restore_eligible
             WHERE state IN ('active','detached') AND session_id = ?1
               AND op_boot_id = ?2 AND op_pid = ?3 AND op_starttime_ticks = ?4
               AND kitty_boot_id = ?5 AND kitty_pid = ?6 AND kitty_starttime_ticks = ?7
               AND publisher_id = ?8 AND publisher_generation = ?9",
            params![
                binding.session_id,
                binding.opencode.boot_id,
                binding.opencode.pid,
                binding.opencode.starttime_ticks,
                binding.kitty.boot_id,
                binding.kitty.pid,
                binding.kitty.starttime_ticks,
                source.id,
                source.generation,
            ],
        )?;
        let mut affected_roots = Vec::new();
        if retained != 0 {
            if let Some((event, sequence, received_unix_ms)) = pending_event {
                let Some(roots) = apply_event_in_transaction(
                    &transaction,
                    source,
                    event,
                    sequence,
                    received_unix_ms,
                    fail_after_event,
                )?
                else {
                    return Ok(EventReduction {
                        accepted: false,
                        affected_roots,
                    });
                };
                affected_roots = roots;
            }
        } else if let Some(roots) = handoff_validated_binding(
            &transaction,
            binding,
            source,
            now_unix_ms,
            fail_after_copy,
            pending_event,
            fail_after_event,
        )? {
            affected_roots = roots;
        } else {
            if let Some((event, sequence, received_unix_ms)) = pending_event {
                let Some(roots) = apply_event_in_transaction(
                    &transaction,
                    source,
                    event,
                    sequence,
                    received_unix_ms,
                    fail_after_event,
                )?
                else {
                    return Ok(EventReduction {
                        accepted: false,
                        affected_roots,
                    });
                };
                affected_roots = roots;
            }
            supersede_conflicts_and_insert(&transaction, binding, source, now_unix_ms)?;
        }
        transaction.commit()?;
        Ok(EventReduction {
            accepted: true,
            affected_roots,
        })
    }

    pub fn recoverable_liveness_associations(
        &self,
    ) -> StoreResult<Vec<RecoverableLivenessAssociation>> {
        let mut statement = self.connection.prepare(
            "SELECT binding.session_id, binding.op_boot_id, binding.op_pid,
                    binding.op_starttime_ticks, binding.kitty_boot_id, binding.kitty_pid,
                    binding.kitty_starttime_ticks, binding.publisher_id,
                    binding.publisher_generation, intent.profile, COALESCE(intent.cwd, ''),
                    binding.state
             FROM binding JOIN intent_session AS intent ON intent.session_id = binding.session_id
             WHERE binding.state IN ('active','detached')",
        )?;
        let associations = statement
            .query_map([], |row| {
                Ok(RecoverableLivenessAssociation {
                    binding: BindingId::new(
                        row.get::<_, String>(0)?,
                        crate::domain::ProcessIdentity::new(
                            row.get::<_, String>(1)?,
                            row.get(2)?,
                            row.get(3)?,
                        ),
                        crate::domain::ProcessIdentity::new(
                            row.get::<_, String>(4)?,
                            row.get(5)?,
                            row.get(6)?,
                        ),
                    ),
                    source: PublisherSource::new(
                        row.get::<_, String>(7)?,
                        row.get::<_, String>(8)?,
                    ),
                    profile: row.get(9)?,
                    cwd: row.get(10)?,
                    state: match row.get::<_, String>(11)?.as_str() {
                        "active" => BindingState::Active,
                        "detached" => BindingState::Detached,
                        _ => unreachable!("active association query bounds lifecycle states"),
                    },
                })
            })?
            .collect::<Result<Vec<_>, _>>()
            .map_err(Into::into);
        associations
    }

    /// Reduce an event from a physically validated publisher authority. Fresh
    /// publishers remain actor-memory-only until validation.
    pub fn reduce_event(
        &mut self,
        binding: &BindingId,
        source: &PublisherSource,
        event: &EventPayload,
        sequence: u64,
        now_unix_ms: i64,
    ) -> StoreResult<EventReduction> {
        let fail_after_mutation = self.fail_next_event;
        self.fail_next_event = false;
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let source_has_binding: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM binding
             WHERE publisher_id = ?1 AND publisher_generation = ?2)",
            params![source.id, source.generation],
            |row| row.get(0),
        )?;
        if !source_has_binding || !owns_active_authority(&transaction, binding, source)? {
            return Ok(EventReduction {
                accepted: false,
                affected_roots: Vec::new(),
            });
        }
        let Some(affected_roots) = apply_event_in_transaction(
            &transaction,
            source,
            event,
            sequence,
            now_unix_ms,
            fail_after_mutation,
        )?
        else {
            return Ok(EventReduction {
                accepted: false,
                affected_roots: Vec::new(),
            });
        };
        transaction.commit()?;
        Ok(EventReduction {
            accepted: true,
            affected_roots,
        })
    }

    pub fn is_event_source(&self, source: &PublisherSource) -> StoreResult<bool> {
        self.connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM event_source WHERE publisher_id=?1 AND publisher_generation=?2)",
                params![source.id, source.generation],
                |row| row.get(0),
            )
            .map_err(Into::into)
    }

    pub fn detach_event_binding(
        &mut self,
        binding: &BindingId,
        source: &PublisherSource,
        sequence: u64,
        now_unix_ms: i64,
        reason: DetachReason,
    ) -> StoreResult<bool> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let greatest: u64 = transaction.query_row(
            "SELECT max_accepted_seq FROM publisher_source WHERE publisher_id=?1 AND publisher_generation=?2",
            params![source.id, source.generation],
            |row| row.get(0),
        )?;
        let active: bool = transaction.query_row(
            "SELECT EXISTS(SELECT 1 FROM binding WHERE state='active' AND session_id=?1
             AND op_boot_id=?2 AND op_pid=?3 AND op_starttime_ticks=?4
             AND kitty_boot_id=?5 AND kitty_pid=?6 AND kitty_starttime_ticks=?7
             AND publisher_id=?8 AND publisher_generation=?9)",
            params![
                binding.session_id,
                binding.opencode.boot_id,
                binding.opencode.pid,
                binding.opencode.starttime_ticks,
                binding.kitty.boot_id,
                binding.kitty.pid,
                binding.kitty.starttime_ticks,
                source.id,
                source.generation
            ],
            |row| row.get(0),
        )?;
        if !active || sequence <= greatest {
            return Ok(false);
        }
        transaction.execute(
            "UPDATE binding SET state='detached', detached_at_unix_ms=?4,
                    detach_deadline_unix_ms=?5, detach_reason=?6
             WHERE state='active' AND session_id=?1
             AND publisher_id=?2 AND publisher_generation=?3",
            params![
                binding.session_id,
                source.id,
                source.generation,
                now_unix_ms,
                now_unix_ms.saturating_add(DETACH_GRACE_MS),
                reason.as_str()
            ],
        )?;
        transaction.execute(
            "UPDATE publisher_source SET max_accepted_seq=?1 WHERE publisher_id=?2 AND publisher_generation=?3",
            params![sequence, source.id, source.generation],
        )?;
        transaction.commit()?;
        Ok(true)
    }

    pub fn binding_is_projectable(
        &self,
        binding: &BindingId,
        now_unix_ms: i64,
    ) -> StoreResult<bool> {
        self.connection
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM binding WHERE session_id=?1
                 AND op_boot_id=?2 AND op_pid=?3 AND op_starttime_ticks=?4
                 AND kitty_boot_id=?5 AND kitty_pid=?6 AND kitty_starttime_ticks=?7
                 AND (state='active' OR (state='detached' AND ?8 < detach_deadline_unix_ms)))",
                params![
                    binding.session_id,
                    binding.opencode.boot_id,
                    binding.opencode.pid,
                    binding.opencode.starttime_ticks,
                    binding.kitty.boot_id,
                    binding.kitty.pid,
                    binding.kitty.starttime_ticks,
                    now_unix_ms,
                ],
                |row| row.get(0),
            )
            .map_err(Into::into)
    }

    pub fn expired_detached_roots(&self, now_unix_ms: i64) -> StoreResult<Vec<String>> {
        let mut statement = self.connection.prepare(
            "SELECT session_id FROM binding
             WHERE state='detached' AND detach_deadline_unix_ms <= ?1",
        )?;
        let roots = statement
            .query_map([now_unix_ms], |row| row.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(Into::into);
        roots
    }

    pub fn event_color(
        &mut self,
        source: &PublisherSource,
        root_id: &str,
    ) -> StoreResult<Option<Color>> {
        self.projection_trace.push(root_id.to_owned());
        let is_event_source: bool = self.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM event_source WHERE publisher_id=?1 AND publisher_generation=?2)",
            params![source.id, source.generation],
            |row| row.get(0),
        )?;
        if !is_event_source {
            return Ok(None);
        }
        let mut statement = self.connection.prepare(
            "SELECT session_id, parent_session_id, status FROM materialized_session
             WHERE publisher_id = ?1 AND publisher_generation = ?2",
        )?;
        let items = statement
            .query_map(params![source.id, source.generation], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, Option<String>>(1)?,
                    row.get::<_, String>(2)?,
                ))
            })?
            .collect::<Result<Vec<_>, _>>()?;
        if items.is_empty() {
            return Ok(None);
        }
        let all_items = items.clone();
        let mut colors = Vec::new();
        for (id, parent, status) in items {
            if id == root_id || reaches_root(&id, parent.as_deref(), root_id, &all_items) {
                let pending: bool = self.connection.query_row(
                    "SELECT EXISTS(SELECT 1 FROM semantic_request WHERE publisher_id=?1 AND publisher_generation=?2 AND session_id=?3)",
                    params![source.id, source.generation, id], |row| row.get(0))?;
                colors.push(if pending {
                    Color::Permission
                } else {
                    match status.as_str() {
                        "idle" => Color::Idle,
                        "busy" | "retry" => Color::Busy,
                        _ => Color::Unknown,
                    }
                });
            }
        }
        Ok(colors
            .into_iter()
            .max_by_key(|color| match color {
                Color::Permission => 3,
                Color::Idle => 2,
                Color::Busy => 1,
                Color::Unknown => 0,
            })
            .or(Some(Color::Unknown)))
    }

    pub fn take_projection_trace(&mut self) -> Vec<String> {
        std::mem::take(&mut self.projection_trace)
    }

    pub fn fail_next_event_reduction(&mut self) {
        self.fail_next_event = true;
    }

    pub fn fail_next_handoff(&mut self) {
        self.fail_next_handoff = true;
    }

    pub fn set_binding_location(
        &mut self,
        binding: &BindingId,
        location: &Location,
    ) -> StoreResult<()> {
        self.connection.execute(
            "UPDATE binding SET workspace = ?1, monitor = ?2,
                x11_window = COALESCE(?3, x11_window),
                i3_mark = COALESCE(?4, i3_mark)
             WHERE state IN ('active','detached') AND session_id = ?5 AND op_boot_id = ?6 AND op_pid = ?7
               AND op_starttime_ticks = ?8 AND kitty_boot_id = ?9 AND kitty_pid = ?10
               AND kitty_starttime_ticks = ?11",
            params![
                location.workspace,
                location.monitor,
                location.x11_window,
                location.i3_mark,
                binding.session_id,
                binding.opencode.boot_id,
                binding.opencode.pid,
                binding.opencode.starttime_ticks,
                binding.kitty.boot_id,
                binding.kitty.pid,
                binding.kitty.starttime_ticks,
            ],
        )?;
        Ok(())
    }

    pub fn set_binding_dead(
        &mut self,
        binding: &BindingId,
        now_unix_ms: i64,
        reason: DeadReason,
    ) -> StoreResult<()> {
        self.connection.execute(
            "UPDATE binding SET state='dead', dead_at_unix_ms=?1, dead_reason=?2
             WHERE session_id=?3 AND op_boot_id=?4 AND op_pid=?5
               AND op_starttime_ticks=?6 AND kitty_boot_id=?7 AND kitty_pid=?8
               AND kitty_starttime_ticks=?9 AND state IN ('active','detached')",
            params![
                now_unix_ms,
                reason.as_str(),
                binding.session_id,
                binding.opencode.boot_id,
                binding.opencode.pid,
                binding.opencode.starttime_ticks,
                binding.kitty.boot_id,
                binding.kitty.pid,
                binding.kitty.starttime_ticks,
            ],
        )?;
        Ok(())
    }

    pub fn set_restore_eligible(&mut self, binding: &BindingId, eligible: bool) -> StoreResult<()> {
        self.connection.execute(
            "UPDATE binding SET restore_eligible = ?1 WHERE state = 'active' AND session_id = ?2
             AND op_boot_id = ?3 AND op_pid = ?4 AND op_starttime_ticks = ?5
             AND kitty_boot_id = ?6 AND kitty_pid = ?7 AND kitty_starttime_ticks = ?8",
            params![
                eligible,
                binding.session_id,
                binding.opencode.boot_id,
                binding.opencode.pid,
                binding.opencode.starttime_ticks,
                binding.kitty.boot_id,
                binding.kitty.pid,
                binding.kitty.starttime_ticks,
            ],
        )?;
        self.connection.execute(
            "UPDATE intent_session SET restore_eligible = ?1 WHERE session_id = ?2",
            params![eligible, binding.session_id],
        )?;
        Ok(())
    }

    pub fn commit_projection(&mut self, revision: u64, material_hash: &str) -> StoreResult<()> {
        self.connection.execute(
            "INSERT INTO projection_meta(id, revision, material_hash) VALUES (1, ?1, ?2)
             ON CONFLICT(id) DO UPDATE SET revision = excluded.revision,
                material_hash = excluded.material_hash",
            params![revision, material_hash],
        )?;
        Ok(())
    }

    pub fn projection_state(&self) -> StoreResult<ProjectionState> {
        self.connection
            .query_row(
                "SELECT revision, material_hash FROM projection_meta WHERE id = 1",
                [],
                |row| {
                    Ok(ProjectionState {
                        revision: row.get(0)?,
                        material_hash: row.get(1)?,
                    })
                },
            )
            .optional()
            .map(|state| {
                state.unwrap_or(ProjectionState {
                    revision: 0,
                    material_hash: String::new(),
                })
            })
            .map_err(Into::into)
    }

    pub fn restore_candidates(&self) -> StoreResult<Vec<RestoreCandidate>> {
        let mut statement = self.connection.prepare(
            "SELECT intent.session_id, COALESCE(intent.cwd, ''), intent.profile, intent.title,
                    intent.preferred_restore_workspace, intent.preferred_restore_monitor
             FROM intent_session AS intent
             JOIN binding ON binding.session_id = intent.session_id
             WHERE binding.state = 'dead'
                AND binding.restore_eligible = 1
                AND intent.restore_eligible = 1
                AND intent.parent_session_id IS NULL
                AND intent.status IN ('open', 'reopen')
               AND binding.binding_id = (
                   SELECT MAX(candidate.binding_id) FROM binding AS candidate
                   WHERE candidate.session_id = intent.session_id AND candidate.state = 'dead'
               )
               AND NOT EXISTS (
                   SELECT 1 FROM binding AS active
                   WHERE active.session_id = intent.session_id AND active.state = 'active'
               )
             ORDER BY intent.session_id ASC",
        )?;
        let candidates = statement
            .query_map([], |row| {
                Ok(RestoreCandidate {
                    session_id: row.get(0)?,
                    cwd: row.get(1)?,
                    profile: row.get(2)?,
                    title: row.get(3)?,
                    preferred_restore_workspace: row.get(4)?,
                    preferred_restore_monitor: row.get(5)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()
            .map_err(Into::into);
        candidates
    }

    pub fn list_priority(
        &self,
        project: Option<&str>,
        cwd: Option<&str>,
    ) -> StoreResult<Vec<SessionRow>> {
        let mut statement = self.connection.prepare(
            "SELECT intent.session_id, intent.project, intent.cwd, intent.title, intent.branch,
                    intent.cost, intent.status, intent.priority, intent.profile,
                    intent.created_unix_ms, intent.updated_unix_ms, binding.workspace,
                     semantic.status,
                     (semantic.pending_permission OR EXISTS(
                       SELECT 1 FROM semantic_request request WHERE request.publisher_id = semantic.publisher_id
                         AND request.publisher_generation = semantic.publisher_generation
                         AND request.session_id = semantic.session_id AND request.request_kind = 'permission'
                     )),
                     (semantic.pending_question OR EXISTS(
                       SELECT 1 FROM semantic_request request WHERE request.publisher_id = semantic.publisher_id
                         AND request.publisher_generation = semantic.publisher_generation
                         AND request.session_id = semantic.session_id AND request.request_kind = 'question'
                     ))
             FROM intent_session AS intent
             JOIN binding ON binding.session_id = intent.session_id AND binding.state = 'active'
             JOIN materialized_session AS semantic ON semantic.publisher_id = binding.publisher_id
                 AND semantic.publisher_generation = binding.publisher_generation
                 AND semantic.session_id = intent.session_id
                  AND semantic.event_seq = binding.event_seq
             WHERE intent.status IN ('open', 'reopen')
                AND intent.parent_session_id IS NULL
               AND (?1 IS NULL OR intent.project = ?1)
               AND (?2 IS NULL OR intent.cwd = ?2)
             ORDER BY intent.priority DESC, intent.session_id ASC",
        )?;
        let rows = statement
            .query_map(params![project, cwd], |row| {
                let status = match row.get::<_, String>(6)?.as_str() {
                    "open" => IntentStatus::Open,
                    "reopen" => IntentStatus::Reopen,
                    _ => return Err(rusqlite::Error::InvalidQuery),
                };
                let effective_state = match (
                    row.get::<_, String>(12)?.as_str(),
                    row.get::<_, bool>(13)?,
                    row.get::<_, bool>(14)?,
                ) {
                    (_, true, _) => EffectiveState::Permission,
                    (_, false, true) => EffectiveState::Question,
                    ("idle", false, false) => EffectiveState::Idle,
                    ("busy" | "retry", false, false) => EffectiveState::Busy,
                    _ => EffectiveState::Unknown,
                };
                Ok(SessionRow {
                    session_id: row.get(0)?,
                    project: row.get(1)?,
                    cwd: row.get(2)?,
                    title: row.get(3)?,
                    branch: row.get(4)?,
                    cost: row.get(5)?,
                    status,
                    priority: row.get(7)?,
                    profile: row.get(8)?,
                    created_at_unix_ms: row.get(9)?,
                    updated_at_unix_ms: row.get(10)?,
                    last_activity_at_unix_ms: None,
                    effective_state: Some(effective_state),
                    workspace: row.get(11)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()
            .map_err(Into::into);
        rows
    }

    pub fn list(&self, project: Option<&str>) -> StoreResult<Vec<SessionRow>> {
        let project = project.map(|path| match path.trim_end_matches('/') {
            "" if path.starts_with('/') => "/",
            trimmed => trimmed,
        });
        // A literal, slash-delimited prefix preserves case and treats SQL wildcards as path text.
        let descendant_prefix = project
            .filter(|path| !path.is_empty())
            .map(|path| format!("{}/", path.trim_end_matches('/')));
        let mut statement = self.connection.prepare(
            "SELECT intent.session_id, intent.project, COALESCE(intent.cwd, ''), intent.title,
                    intent.branch, intent.cost, intent.status, intent.priority, intent.profile,
                    intent.created_unix_ms, intent.updated_unix_ms, binding.workspace,
                     semantic.status,
                     (semantic.pending_permission OR EXISTS(
                       SELECT 1 FROM semantic_request request WHERE request.publisher_id = semantic.publisher_id
                         AND request.publisher_generation = semantic.publisher_generation
                         AND request.session_id = semantic.session_id AND request.request_kind = 'permission'
                     )),
                     (semantic.pending_question OR EXISTS(
                       SELECT 1 FROM semantic_request request WHERE request.publisher_id = semantic.publisher_id
                         AND request.publisher_generation = semantic.publisher_generation
                         AND request.session_id = semantic.session_id AND request.request_kind = 'question'
                     ))
             FROM intent_session AS intent
             LEFT JOIN binding ON binding.session_id = intent.session_id AND binding.state = 'active'
             LEFT JOIN materialized_session AS semantic ON semantic.publisher_id = binding.publisher_id
                 AND semantic.publisher_generation = binding.publisher_generation
                 AND semantic.session_id = intent.session_id
                  AND semantic.event_seq = binding.event_seq
             WHERE intent.parent_session_id IS NULL
               AND (?1 IS NULL OR intent.project = ?1
                    OR instr(intent.project, ?2) = 1)
             ORDER BY intent.updated_unix_ms DESC, intent.session_id ASC",
        )?;
        let rows = statement
            .query_map(params![project, descendant_prefix], session_row_from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(Into::into);
        rows
    }

    pub fn match_prefix(&self, prefix: &str) -> StoreResult<Vec<SessionRow>> {
        let mut statement = self.connection.prepare(
            "SELECT intent.session_id, intent.project, COALESCE(intent.cwd, ''), intent.title,
                    intent.branch, intent.cost, intent.status, intent.priority, intent.profile,
                    intent.created_unix_ms, intent.updated_unix_ms, binding.workspace,
                     semantic.status,
                     (semantic.pending_permission OR EXISTS(
                       SELECT 1 FROM semantic_request request WHERE request.publisher_id = semantic.publisher_id
                         AND request.publisher_generation = semantic.publisher_generation
                         AND request.session_id = semantic.session_id AND request.request_kind = 'permission'
                     )),
                     (semantic.pending_question OR EXISTS(
                       SELECT 1 FROM semantic_request request WHERE request.publisher_id = semantic.publisher_id
                         AND request.publisher_generation = semantic.publisher_generation
                         AND request.session_id = semantic.session_id AND request.request_kind = 'question'
                     ))
             FROM intent_session AS intent
             LEFT JOIN binding ON binding.session_id = intent.session_id AND binding.state = 'active'
             LEFT JOIN materialized_session AS semantic ON semantic.publisher_id = binding.publisher_id
                 AND semantic.publisher_generation = binding.publisher_generation
                 AND semantic.session_id = intent.session_id
                  AND semantic.event_seq = binding.event_seq
             WHERE intent.parent_session_id IS NULL AND intent.session_id LIKE ?1
             ORDER BY intent.updated_unix_ms DESC, intent.session_id ASC",
        )?;
        let rows = statement
            .query_map([format!("{prefix}%")], session_row_from)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(Into::into);
        rows
    }

    pub fn session_detail(&self, session_id: &str) -> StoreResult<SessionRow> {
        self.session_row(session_id)
    }

    pub fn set_status(
        &mut self,
        session_id: &str,
        status: &IntentStatus,
        now_unix_ms: i64,
    ) -> StoreResult<SessionRow> {
        let changed = self.connection.execute(
            "UPDATE intent_session SET status = ?1, updated_unix_ms = ?2 WHERE session_id = ?3",
            params![intent_status_name(status), now_unix_ms, session_id],
        )?;
        if changed == 0 {
            return Err(StoreError::SessionNotFound);
        }
        self.session_row(session_id)
    }

    pub fn set_priority(
        &mut self,
        session_id: &str,
        priority: u64,
        now_unix_ms: i64,
    ) -> StoreResult<SessionRow> {
        let priority = i64::try_from(priority).map_err(|_| StoreError::InvalidArgument)?;
        let changed = self.connection.execute(
            "UPDATE intent_session SET priority = ?1, updated_unix_ms = ?2 WHERE session_id = ?3",
            params![priority, now_unix_ms, session_id],
        )?;
        if changed == 0 {
            return Err(StoreError::SessionNotFound);
        }
        self.session_row(session_id)
    }

    pub fn swap_priority(
        &mut self,
        first: &PriorityExpectation,
        second: &PriorityExpectation,
        now_unix_ms: i64,
    ) -> StoreResult<Vec<SessionRow>> {
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let actual_priority = |session_id: &str| {
            transaction
                .query_row(
                    "SELECT priority FROM intent_session WHERE session_id = ?1",
                    [session_id],
                    |row| row.get::<_, u64>(0),
                )
                .optional()
        };
        let first_actual =
            actual_priority(&first.session_id)?.ok_or(StoreError::SessionNotFound)?;
        let second_actual =
            actual_priority(&second.session_id)?.ok_or(StoreError::SessionNotFound)?;
        if first_actual != first.expected_priority || second_actual != second.expected_priority {
            return Err(StoreError::PriorityConflict);
        }
        transaction.execute(
            "UPDATE intent_session SET priority = ?1, updated_unix_ms = ?2 WHERE session_id = ?3",
            params![second_actual, now_unix_ms, first.session_id],
        )?;
        transaction.execute(
            "UPDATE intent_session SET priority = ?1, updated_unix_ms = ?2 WHERE session_id = ?3",
            params![first_actual, now_unix_ms, second.session_id],
        )?;
        transaction.commit()?;
        Ok(vec![
            self.session_row(&first.session_id)?,
            self.session_row(&second.session_id)?,
        ])
    }

    pub fn prepare_launch(
        &mut self,
        session_id: &str,
        cwd: &str,
        now_unix_ms: i64,
    ) -> StoreResult<PrepareLaunchData> {
        self.ensure_session(session_id, now_unix_ms)?;
        self.connection.execute(
            "UPDATE intent_session SET cwd = ?1, project = ?1, branch = NULL,
                updated_unix_ms = ?2 WHERE session_id = ?3",
            params![cwd, now_unix_ms, session_id],
        )?;
        self.connection
            .query_row(
                "SELECT session_id, COALESCE(cwd, ''), profile FROM intent_session WHERE session_id = ?1",
                [session_id],
                |row| {
                    Ok(PrepareLaunchData {
                        session_id: row.get(0)?,
                        cwd: row.get(1)?,
                        profile: row.get(2)?,
                    })
                },
            )
            .map_err(Into::into)
    }

    pub fn repair_root_backfill_timestamps_v1(
        &mut self,
        completed_unix_ms: i64,
    ) -> StoreResult<RepairRootBackfillTimestampsData> {
        let embedded_hash = format!("{:x}", Sha256::digest(ROOT_BACKFILL_MANIFEST_BYTES));
        if embedded_hash != ROOT_BACKFILL_REPAIR_MANIFEST_SHA256 {
            return Err(StoreError::AdministrativeRepair(
                "embedded repair manifest fingerprint does not match the compiled expectation"
                    .into(),
            ));
        }
        let transaction = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        install_root_backfill_manifest(&transaction)?;
        let marker = transaction
            .query_row(
                "SELECT source_path, source_sha256 FROM import_marker WHERE name = ?1",
                [ROOT_BACKFILL_REPAIR_MARKER],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?)),
            )
            .optional()?;

        if let Some((source_path, expected_hash)) = marker {
            let (count, actual_hash) = repaired_root_backfill_fingerprint(&transaction)?;
            if source_path != ROOT_BACKFILL_REPAIR_SOURCE
                || expected_hash.as_deref() != Some(ROOT_BACKFILL_REPAIR_MANIFEST_SHA256)
                || actual_hash != ROOT_BACKFILL_REPAIR_MANIFEST_SHA256
                || count != ROOT_BACKFILL_EXPECTED_COUNT
            {
                return Err(StoreError::AdministrativeRepair(
                    "repair marker exists but repaired rows do not match its durable state".into(),
                ));
            }
            transaction.execute_batch("DROP TABLE admin_root_backfill_manifest")?;
            transaction.commit()?;
            return Ok(RepairRootBackfillTimestampsData {
                outcome: "already_applied".into(),
                repaired_count: 0,
            });
        }

        let (count, target_hash) = guarded_root_backfill_fingerprint(&transaction)?;
        if count != ROOT_BACKFILL_EXPECTED_COUNT
            || target_hash != ROOT_BACKFILL_REPAIR_MANIFEST_SHA256
        {
            return Err(StoreError::AdministrativeRepair(format!(
                "expected exact manifest of {ROOT_BACKFILL_EXPECTED_COUNT} guarded rows, found {count} with fingerprint {target_hash}"
            )));
        }
        let protected_before = protected_state_snapshot(&transaction)?;
        let updated = transaction.execute(
            "UPDATE intent_session
             SET created_unix_ms = source_created_unix_ms,
                 updated_unix_ms = source_updated_unix_ms
             WHERE session_id IN (SELECT session_id FROM admin_root_backfill_manifest)
               AND parent_session_id IS NULL
               AND typeof(source_created_unix_ms) = 'integer'
               AND typeof(source_updated_unix_ms) = 'integer'
               AND typeof(created_unix_ms) = 'integer'
               AND typeof(updated_unix_ms) = 'integer'
               AND source_created_unix_ms >= 0
               AND source_updated_unix_ms >= source_created_unix_ms
               AND created_unix_ms = updated_unix_ms
               AND created_unix_ms BETWEEN ?1 AND ?2
               AND EXISTS (SELECT 1 FROM admin_root_backfill_manifest AS manifest
                           WHERE manifest.session_id = intent_session.session_id
                             AND manifest.source_created_unix_ms = intent_session.source_created_unix_ms
                             AND manifest.source_updated_unix_ms = intent_session.source_updated_unix_ms)
               AND NOT EXISTS (SELECT 1 FROM binding WHERE binding.session_id = intent_session.session_id)",
            [ROOT_BACKFILL_CLUSTER_START, ROOT_BACKFILL_CLUSTER_END],
        )?;
        if updated != ROOT_BACKFILL_EXPECTED_COUNT as usize {
            return Err(StoreError::AdministrativeRepair(format!(
                "expected exactly {ROOT_BACKFILL_EXPECTED_COUNT} timestamp updates, applied {updated}"
            )));
        }
        let (destination_count, destination_hash) =
            destination_root_backfill_fingerprint(&transaction)?;
        if destination_count != ROOT_BACKFILL_EXPECTED_COUNT
            || destination_hash != ROOT_BACKFILL_REPAIR_MANIFEST_SHA256
        {
            return Err(StoreError::AdministrativeRepair(
                "timestamp destination fingerprint does not match the repair manifest".into(),
            ));
        }
        if protected_state_snapshot(&transaction)? != protected_before {
            return Err(StoreError::AdministrativeRepair(
                "protected durable state changed during timestamp repair".into(),
            ));
        }
        let marker_inserted = transaction.execute(
            "INSERT INTO import_marker(name, source_path, source_sha256, completed_unix_ms)
             VALUES (?1, ?2, ?3, ?4)",
            rusqlite::params![
                ROOT_BACKFILL_REPAIR_MARKER,
                ROOT_BACKFILL_REPAIR_SOURCE,
                target_hash,
                completed_unix_ms,
            ],
        )?;
        if marker_inserted != 1 {
            return Err(StoreError::AdministrativeRepair(
                "repair marker insert did not affect exactly one row".into(),
            ));
        }
        let marker = transaction
            .query_row(
                "SELECT source_path, source_sha256, completed_unix_ms
                 FROM import_marker WHERE name = ?1",
                [ROOT_BACKFILL_REPAIR_MARKER],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, Option<String>>(1)?,
                        row.get::<_, i64>(2)?,
                    ))
                },
            )
            .optional()?;
        if marker
            != Some((
                ROOT_BACKFILL_REPAIR_SOURCE.to_owned(),
                Some(ROOT_BACKFILL_REPAIR_MANIFEST_SHA256.to_owned()),
                completed_unix_ms,
            ))
        {
            return Err(StoreError::AdministrativeRepair(
                "repair marker contents do not match the completed transaction".into(),
            ));
        }
        transaction.execute_batch("DROP TABLE admin_root_backfill_manifest")?;
        transaction.commit()?;
        Ok(RepairRootBackfillTimestampsData {
            outcome: "applied".into(),
            repaired_count: ROOT_BACKFILL_EXPECTED_COUNT as u64,
        })
    }

    pub fn continue_for_cwd(&self, cwd: &str) -> StoreResult<String> {
        self.connection
            .query_row(
                "SELECT intent.session_id FROM intent_session AS intent
                 WHERE intent.cwd = ?1 AND intent.status IN ('open', 'reopen')
                  AND intent.parent_session_id IS NULL
                  ORDER BY intent.updated_unix_ms DESC, intent.session_id ASC LIMIT 1",
                [cwd],
                |row| row.get(0),
            )
            .optional()?
            .ok_or(StoreError::SessionNotFound)
    }

    pub fn jump_candidate(&self, focused_mark: Option<&str>) -> StoreResult<JumpCandidate> {
        self.connection
            .query_row(
                "SELECT binding.workspace, binding.monitor, binding.x11_window, binding.i3_mark
                 FROM intent_session AS intent
                 JOIN binding ON binding.session_id = intent.session_id AND binding.state = 'active'
                  JOIN materialized_session AS semantic ON semantic.publisher_id = binding.publisher_id
                   AND semantic.publisher_generation = binding.publisher_generation
                   AND semantic.session_id = intent.session_id
                    AND semantic.event_seq = binding.event_seq
                  WHERE intent.parent_session_id IS NULL
                   AND binding.workspace IS NOT NULL AND binding.monitor IS NOT NULL
                   AND binding.x11_window IS NOT NULL AND binding.i3_mark IS NOT NULL
                   AND (?1 IS NULL OR binding.i3_mark != ?1)
                 ORDER BY CASE
                   WHEN semantic.pending_permission = 1 OR semantic.pending_question = 1 THEN 3
                   WHEN semantic.status = 'idle' THEN 2
                   WHEN semantic.status IN ('busy', 'retry') THEN 1
                   ELSE 0 END DESC,
                   intent.priority DESC,
                   CASE WHEN semantic.status = 'idle' THEN intent.updated_unix_ms END ASC,
                   intent.session_id ASC
                 LIMIT 1",
                params![focused_mark],
                |row| {
                    Ok(JumpCandidate {
                        workspace: row.get(0)?,
                        monitor: row.get(1)?,
                        x11_window: row.get(2)?,
                        i3_mark: row.get(3)?,
                    })
                },
            )
            .optional()?
            .ok_or(StoreError::SessionNotFound)
    }

    pub fn active_kitty_targets(&self) -> StoreResult<Vec<ActiveKittyTarget>> {
        let mut statement = self.connection.prepare(
            "SELECT DISTINCT kitty_boot_id, kitty_pid, kitty_starttime_ticks
             FROM binding WHERE state = 'active'
             ORDER BY kitty_boot_id, kitty_pid, kitty_starttime_ticks",
        )?;
        let targets = statement
            .query_map([], |row| {
                Ok(ActiveKittyTarget {
                    boot_id: row.get(0)?,
                    pid: row.get(1)?,
                    starttime_ticks: row.get(2)?,
                })
            })?
            .collect::<Result<Vec<_>, _>>()
            .map_err(Into::into);
        targets
    }

    fn session_row(&self, session_id: &str) -> StoreResult<SessionRow> {
        self.connection
            .query_row(
                "SELECT intent.session_id, intent.project, COALESCE(intent.cwd, ''), intent.title,
                        intent.branch, intent.cost, intent.status, intent.priority, intent.profile,
                        intent.created_unix_ms, intent.updated_unix_ms, binding.workspace,
                        semantic.status, semantic.pending_permission, semantic.pending_question
                 FROM intent_session AS intent
                 LEFT JOIN binding ON binding.session_id = intent.session_id AND binding.state = 'active'
                  LEFT JOIN materialized_session AS semantic ON semantic.publisher_id = binding.publisher_id
                     AND semantic.publisher_generation = binding.publisher_generation
                     AND semantic.session_id = intent.session_id
                    AND semantic.event_seq = binding.event_seq
                 WHERE intent.session_id = ?1",
                [session_id],
                session_row_from,
            )
            .optional()?
            .ok_or(StoreError::SessionNotFound)
    }

    pub(crate) fn import_marker_exists(&self, name: &str) -> StoreResult<bool> {
        self.connection
            .query_row(
                "SELECT 1 FROM import_marker WHERE name = ?1",
                [name],
                |_| Ok(()),
            )
            .optional()
            .map(|marker| marker.is_some())
            .map_err(Into::into)
    }

    pub(crate) fn connection_mut(&mut self) -> &mut Connection {
        &mut self.connection
    }

    #[cfg(test)]
    pub(crate) fn test_connection(&self) -> &Connection {
        &self.connection
    }
}

fn owns_active_authority(
    transaction: &Transaction<'_>,
    binding: &BindingId,
    source: &PublisherSource,
) -> StoreResult<bool> {
    transaction
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM binding
             WHERE state = 'active' AND session_id = ?1
               AND op_boot_id = ?2 AND op_pid = ?3 AND op_starttime_ticks = ?4
               AND kitty_boot_id = ?5 AND kitty_pid = ?6 AND kitty_starttime_ticks = ?7
               AND publisher_id = ?8 AND publisher_generation = ?9)",
            params![
                binding.session_id,
                binding.opencode.boot_id,
                binding.opencode.pid,
                binding.opencode.starttime_ticks,
                binding.kitty.boot_id,
                binding.kitty.pid,
                binding.kitty.starttime_ticks,
                source.id,
                source.generation,
            ],
            |row| row.get(0),
        )
        .map_err(Into::into)
}

fn guarded_root_backfill_fingerprint(transaction: &Transaction<'_>) -> StoreResult<(i64, String)> {
    fingerprint_rows(
        transaction,
        "intent_session.parent_session_id IS NULL
         AND typeof(intent_session.source_created_unix_ms) = 'integer'
         AND typeof(intent_session.source_updated_unix_ms) = 'integer'
         AND typeof(intent_session.created_unix_ms) = 'integer'
         AND typeof(intent_session.updated_unix_ms) = 'integer'
         AND intent_session.source_created_unix_ms >= 0
         AND intent_session.source_updated_unix_ms >= intent_session.source_created_unix_ms
         AND intent_session.created_unix_ms = intent_session.updated_unix_ms
         AND intent_session.created_unix_ms BETWEEN ?1 AND ?2
         AND NOT EXISTS (SELECT 1 FROM binding WHERE binding.session_id = intent_session.session_id)",
         true,
         false,
    )
}

fn repaired_root_backfill_fingerprint(transaction: &Transaction<'_>) -> StoreResult<(i64, String)> {
    fingerprint_rows(
        transaction,
        "typeof(intent_session.source_created_unix_ms) = 'integer'
         AND typeof(intent_session.source_updated_unix_ms) = 'integer'
         AND typeof(intent_session.created_unix_ms) = 'integer'
         AND typeof(intent_session.updated_unix_ms) = 'integer'
         AND intent_session.source_created_unix_ms = manifest.source_created_unix_ms
         AND intent_session.source_updated_unix_ms = manifest.source_updated_unix_ms
         AND intent_session.created_unix_ms = manifest.source_created_unix_ms
         AND intent_session.updated_unix_ms = manifest.source_updated_unix_ms",
        false,
        true,
    )
}

fn destination_root_backfill_fingerprint(
    transaction: &Transaction<'_>,
) -> StoreResult<(i64, String)> {
    let mut statement = transaction.prepare(
        "SELECT intent_session.session_id, intent_session.created_unix_ms,
                intent_session.updated_unix_ms
         FROM intent_session
         JOIN admin_root_backfill_manifest AS manifest
           ON manifest.session_id = intent_session.session_id
         WHERE typeof(intent_session.created_unix_ms) = 'integer'
           AND typeof(intent_session.updated_unix_ms) = 'integer'
           AND intent_session.created_unix_ms = manifest.source_created_unix_ms
           AND intent_session.updated_unix_ms = manifest.source_updated_unix_ms
         ORDER BY intent_session.session_id",
    )?;
    let rows = statement
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(canonical_timestamp_fingerprint(&rows))
}

fn fingerprint_rows(
    transaction: &Transaction<'_>,
    predicate: &str,
    cluster_bound: bool,
    manifest_bound: bool,
) -> StoreResult<(i64, String)> {
    let join = if manifest_bound {
        "JOIN admin_root_backfill_manifest AS manifest ON manifest.session_id = intent_session.session_id"
    } else {
        ""
    };
    let sql = format!(
        "SELECT intent_session.session_id, intent_session.source_created_unix_ms,
                intent_session.source_updated_unix_ms
         FROM intent_session {join}
         WHERE {predicate} ORDER BY intent_session.session_id"
    );
    let mut statement = transaction.prepare(&sql)?;
    let args: &[&dyn rusqlite::ToSql] = if cluster_bound {
        &[&ROOT_BACKFILL_CLUSTER_START, &ROOT_BACKFILL_CLUSTER_END]
    } else {
        &[]
    };
    let rows = statement
        .query_map(args, |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, i64>(1)?,
                row.get::<_, i64>(2)?,
            ))
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok(canonical_timestamp_fingerprint(&rows))
}

fn canonical_timestamp_fingerprint(rows: &[(String, i64, i64)]) -> (i64, String) {
    let mut hasher = Sha256::new();
    for (id, created, updated) in rows {
        hasher.update(id.as_bytes());
        hasher.update(b"\t");
        hasher.update(created.to_string().as_bytes());
        hasher.update(b"\t");
        hasher.update(updated.to_string().as_bytes());
        hasher.update(b"\n");
    }
    (rows.len() as i64, format!("{:x}", hasher.finalize()))
}

#[derive(Clone, Debug, Eq, PartialEq)]
struct ProtectedStateSnapshot {
    target_intents: String,
    non_target_intents: String,
    bindings: String,
}

fn protected_state_snapshot(transaction: &Transaction<'_>) -> StoreResult<ProtectedStateSnapshot> {
    let target_columns = [
        "session_id",
        "status",
        "priority",
        "profile",
        "cwd",
        "title",
        "project",
        "branch",
        "cost",
        "preferred_restore_workspace",
        "preferred_restore_monitor",
        "restore_eligible",
        "parent_session_id",
        "source_created_unix_ms",
        "source_updated_unix_ms",
    ];
    let all_intent_columns = [
        "session_id",
        "status",
        "priority",
        "profile",
        "cwd",
        "title",
        "project",
        "branch",
        "cost",
        "preferred_restore_workspace",
        "preferred_restore_monitor",
        "restore_eligible",
        "created_unix_ms",
        "updated_unix_ms",
        "parent_session_id",
        "source_created_unix_ms",
        "source_updated_unix_ms",
    ];
    let binding_columns = [
        "binding_id",
        "session_id",
        "op_boot_id",
        "op_pid",
        "op_starttime_ticks",
        "kitty_boot_id",
        "kitty_pid",
        "kitty_starttime_ticks",
        "publisher_id",
        "publisher_generation",
        "association_generation",
        "state",
        "restore_eligible",
        "event_seq",
        "x11_window",
        "i3_mark",
        "workspace",
        "monitor",
        "detached_at_unix_ms",
        "detach_deadline_unix_ms",
        "detach_reason",
        "replaced_at_unix_ms",
        "replacement_reason",
        "dead_at_unix_ms",
        "dead_reason",
    ];
    let target_query = typed_snapshot_query(
        &target_columns,
        "FROM intent_session
         JOIN admin_root_backfill_manifest AS manifest
           ON manifest.session_id = intent_session.session_id
         ORDER BY intent_session.session_id",
    );
    let non_target_query = typed_snapshot_query(
        &all_intent_columns,
        "FROM intent_session
         WHERE NOT EXISTS (SELECT 1 FROM admin_root_backfill_manifest AS manifest
                           WHERE manifest.session_id = intent_session.session_id)
         ORDER BY intent_session.session_id",
    );
    let binding_query = typed_snapshot_query(&binding_columns, "FROM binding ORDER BY binding_id");
    Ok(ProtectedStateSnapshot {
        target_intents: hash_typed_rows(transaction, &target_query, target_columns.len())?,
        non_target_intents: hash_typed_rows(
            transaction,
            &non_target_query,
            all_intent_columns.len(),
        )?,
        bindings: hash_typed_rows(transaction, &binding_query, binding_columns.len())?,
    })
}

fn typed_snapshot_query(columns: &[&str], from_where: &str) -> String {
    let selections = columns
        .iter()
        .flat_map(|column| {
            [
                format!("typeof(intent_session.{column})"),
                format!("quote(intent_session.{column})"),
            ]
        })
        .collect::<Vec<_>>()
        .join(", ");
    let selections = if from_where.contains("FROM binding") {
        columns
            .iter()
            .flat_map(|column| {
                [
                    format!("typeof(binding.{column})"),
                    format!("quote(binding.{column})"),
                ]
            })
            .collect::<Vec<_>>()
            .join(", ")
    } else {
        selections
    };
    format!("SELECT {selections} {from_where}")
}

fn hash_typed_rows(
    transaction: &Transaction<'_>,
    query: &str,
    field_count: usize,
) -> StoreResult<String> {
    let mut statement = transaction.prepare(query)?;
    let mut rows = statement.query([])?;
    let mut hasher = Sha256::new();
    while let Some(row) = rows.next()? {
        for index in 0..field_count {
            for offset in [0, 1] {
                let value = row.get::<_, String>(index * 2 + offset)?;
                hasher.update(value.len().to_string().as_bytes());
                hasher.update(b":");
                hasher.update(value.as_bytes());
                hasher.update(b"|");
            }
        }
        hasher.update(b"\n");
    }
    Ok(format!("{:x}", hasher.finalize()))
}

fn install_root_backfill_manifest(transaction: &Transaction<'_>) -> StoreResult<()> {
    transaction.execute_batch(
        "CREATE TEMP TABLE admin_root_backfill_manifest(
             session_id TEXT PRIMARY KEY,
             source_created_unix_ms INTEGER NOT NULL,
             source_updated_unix_ms INTEGER NOT NULL
         )",
    )?;
    for line in ROOT_BACKFILL_MANIFEST.lines() {
        let mut fields = line.split('\t');
        let session_id = fields.next().ok_or(StoreError::InvalidArgument)?;
        let source_created = fields
            .next()
            .and_then(|value| value.parse::<i64>().ok())
            .ok_or(StoreError::InvalidArgument)?;
        let source_updated = fields
            .next()
            .and_then(|value| value.parse::<i64>().ok())
            .ok_or(StoreError::InvalidArgument)?;
        if fields.next().is_some() {
            return Err(StoreError::InvalidArgument);
        }
        transaction.execute(
            "INSERT INTO admin_root_backfill_manifest VALUES (?1, ?2, ?3)",
            params![session_id, source_created, source_updated],
        )?;
    }
    if transaction.query_row(
        "SELECT COUNT(*) FROM admin_root_backfill_manifest",
        [],
        |row| row.get::<_, i64>(0),
    )? != ROOT_BACKFILL_EXPECTED_COUNT
    {
        return Err(StoreError::InvalidArgument);
    }
    Ok(())
}

fn apply_event_in_transaction(
    transaction: &Transaction<'_>,
    source: &PublisherSource,
    event: &EventPayload,
    sequence: u64,
    now_unix_ms: i64,
    fail_after_mutation: bool,
) -> StoreResult<Option<Vec<String>>> {
    transaction.execute(
        "INSERT OR IGNORE INTO publisher_source(publisher_id, publisher_generation) VALUES (?1,?2)",
        params![source.id, source.generation],
    )?;
    let greatest: u64 = transaction.query_row(
        "SELECT max_accepted_seq FROM publisher_source WHERE publisher_id = ?1 AND publisher_generation = ?2",
        params![source.id, source.generation],
        |row| row.get(0),
    )?;
    if sequence <= greatest {
        return Ok(None);
    }
    transaction.execute(
        "INSERT OR IGNORE INTO event_source(publisher_id,publisher_generation) VALUES (?1,?2)",
        params![source.id, source.generation],
    )?;
    let old_root = root_for_db(transaction, source, &event.session_id)?;
    let payload = &event.payload;
    let session_id = &event.session_id;
    transaction.execute(
        "INSERT INTO intent_session(session_id, created_unix_ms, updated_unix_ms)
         VALUES (?1, ?2, ?2) ON CONFLICT(session_id) DO UPDATE SET updated_unix_ms = ?2",
        params![session_id, now_unix_ms],
    )?;
    let session_info = if matches!(
        event.name.as_str(),
        "session.created" | "session.updated" | "session.deleted"
    ) {
        payload.get("info").unwrap_or(payload)
    } else {
        payload
    };
    let parent_value = ["parentID"].iter().find_map(|name| session_info.get(*name));
    let parent_present = parent_value.is_some();
    let parent = parent_value.and_then(|value| value.as_str().map(str::to_owned));
    let title = string_field(session_info, &["title"]);
    let project = string_field(session_info, &["directory"]);
    let branch: Option<&str> = None;
    if matches!(event.name.as_str(), "session.created" | "session.updated") {
        transaction.execute(
            "UPDATE intent_session SET parent_session_id = CASE WHEN ?1 THEN ?2 ELSE parent_session_id END,
               title = COALESCE(?3, title), project = COALESCE(?4, project),
               branch = COALESCE(?5, branch), cwd = COALESCE(?4, cwd), updated_unix_ms = ?6
             WHERE session_id = ?7",
            params![parent_present, parent, title, project, branch, now_unix_ms, session_id],
        )?;
    }

    if event.name == "session.deleted" {
        transaction.execute(
            "WITH RECURSIVE descendants(id) AS (
               SELECT ?1 UNION SELECT materialized_session.session_id FROM materialized_session
               JOIN descendants ON materialized_session.parent_session_id = descendants.id
               WHERE materialized_session.publisher_id = ?2 AND materialized_session.publisher_generation = ?3
             ) DELETE FROM semantic_request WHERE publisher_id = ?2 AND publisher_generation = ?3
               AND session_id IN descendants",
            params![session_id, source.id, source.generation],
        )?;
        transaction.execute(
            "WITH RECURSIVE descendants(id) AS (
               SELECT ?3 UNION SELECT materialized_session.session_id FROM materialized_session
               JOIN descendants ON materialized_session.parent_session_id = descendants.id
               WHERE materialized_session.publisher_id = ?1 AND materialized_session.publisher_generation = ?2
             ) DELETE FROM materialized_session WHERE publisher_id = ?1 AND publisher_generation = ?2
               AND session_id IN descendants",
            params![source.id, source.generation, session_id],
        )?;
    } else {
        let status = event_status(event).unwrap_or_else(|| {
            transaction
                .query_row(
                    "SELECT status FROM materialized_session WHERE publisher_id = ?1 AND publisher_generation = ?2 AND session_id = ?3",
                    params![source.id, source.generation, session_id],
                    |row| row.get::<_, String>(0),
                )
                .unwrap_or_else(|_| "other".into())
        });
        transaction.execute(
            "INSERT INTO materialized_session(publisher_id,publisher_generation,session_id,parent_session_id,status,pending_permission,pending_question,event_seq)
             VALUES (?1,?2,?3,?4,?5,0,0,?6)
             ON CONFLICT(publisher_id,publisher_generation,session_id) DO UPDATE SET
               parent_session_id = CASE WHEN ?7 THEN excluded.parent_session_id ELSE materialized_session.parent_session_id END,
               status = excluded.status, event_seq = excluded.event_seq",
            params![source.id, source.generation, session_id, parent, status, sequence, parent_present],
        )?;
        if let Some((kind, request_id)) = request_change(event) {
            if kind.1 {
                transaction.execute(
                    "INSERT OR IGNORE INTO semantic_request VALUES (?1,?2,?3,?4,?5,?6)",
                    params![
                        source.id,
                        source.generation,
                        session_id,
                        kind.0,
                        request_id,
                        sequence
                    ],
                )?;
            } else {
                transaction.execute(
                    "DELETE FROM semantic_request WHERE publisher_id = ?1 AND publisher_generation = ?2
                     AND session_id = ?3 AND request_kind = ?4 AND request_id = ?5",
                    params![source.id, source.generation, session_id, kind.0, request_id],
                )?;
            }
        }
    }
    transaction.execute(
        "UPDATE publisher_source SET max_accepted_seq = ?1 WHERE publisher_id = ?2 AND publisher_generation = ?3",
        params![sequence, source.id, source.generation],
    )?;
    transaction.execute(
        "UPDATE binding SET event_seq = ?1 WHERE publisher_id = ?2 AND publisher_generation = ?3",
        params![sequence, source.id, source.generation],
    )?;
    if fail_after_mutation {
        return Err(StoreError::Sql(rusqlite::Error::InvalidQuery));
    }
    let new_root = root_for_db(transaction, source, &event.session_id)?;
    let mut affected_roots = Vec::new();
    for root in [old_root, new_root] {
        if let Some(root) = root.or_else(|| Some(event.session_id.clone())) {
            if !affected_roots.contains(&root) {
                affected_roots.push(root);
            }
        }
    }
    Ok(Some(affected_roots))
}

fn handoff_validated_binding(
    transaction: &Transaction<'_>,
    binding: &BindingId,
    source: &PublisherSource,
    now_unix_ms: i64,
    fail_after_copy: bool,
    pending_event: Option<(&EventPayload, u64, i64)>,
    fail_after_event: bool,
) -> StoreResult<Option<Vec<String>>> {
    let previous = transaction
        .query_row(
            "SELECT publisher_id,publisher_generation,restore_eligible
             FROM binding WHERE state IN ('active','detached') AND session_id=?1
               AND op_boot_id=?2 AND op_pid=?3 AND op_starttime_ticks=?4
               AND kitty_boot_id=?5 AND kitty_pid=?6 AND kitty_starttime_ticks=?7
               AND NOT (publisher_id=?8 AND publisher_generation=?9)
             ORDER BY binding_id DESC LIMIT 1",
            params![
                binding.session_id,
                binding.opencode.boot_id,
                binding.opencode.pid,
                binding.opencode.starttime_ticks,
                binding.kitty.boot_id,
                binding.kitty.pid,
                binding.kitty.starttime_ticks,
                source.id,
                source.generation,
            ],
            |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, bool>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((old_id, old_generation, restore_eligible)) = previous else {
        return Ok(None);
    };

    transaction.execute(
        "INSERT OR IGNORE INTO materialized_session(
            publisher_id,publisher_generation,session_id,parent_session_id,status,
            pending_permission,pending_question,title,project,branch,cost,event_seq)
         SELECT ?1,?2,session_id,parent_session_id,status,pending_permission,
                pending_question,title,project,branch,cost,event_seq
         FROM materialized_session WHERE publisher_id=?3 AND publisher_generation=?4",
        params![source.id, source.generation, old_id, old_generation],
    )?;
    transaction.execute(
        "INSERT OR IGNORE INTO semantic_request(
            publisher_id,publisher_generation,session_id,request_kind,request_id,accepted_seq)
         SELECT ?1,?2,session_id,request_kind,request_id,accepted_seq
         FROM semantic_request WHERE publisher_id=?3 AND publisher_generation=?4",
        params![source.id, source.generation, old_id, old_generation],
    )?;
    let affected_roots = if let Some((event, sequence, received_unix_ms)) = pending_event {
        apply_event_in_transaction(
            transaction,
            source,
            event,
            sequence,
            received_unix_ms,
            fail_after_event,
        )?
        .unwrap_or_default()
    } else {
        Vec::new()
    };
    if fail_after_copy {
        return Err(StoreError::Sql(rusqlite::Error::InvalidQuery));
    }

    transaction.execute(
        "UPDATE binding SET state='superseded',restore_eligible=0,
            replaced_at_unix_ms=?1,replacement_reason='publisher_handoff'
         WHERE state IN ('active','detached') AND session_id=?2
           AND op_boot_id=?3 AND op_pid=?4 AND op_starttime_ticks=?5
           AND kitty_boot_id=?6 AND kitty_pid=?7 AND kitty_starttime_ticks=?8
           AND publisher_id=?9 AND publisher_generation=?10",
        params![
            now_unix_ms,
            binding.session_id,
            binding.opencode.boot_id,
            binding.opencode.pid,
            binding.opencode.starttime_ticks,
            binding.kitty.boot_id,
            binding.kitty.pid,
            binding.kitty.starttime_ticks,
            old_id,
            old_generation,
        ],
    )?;
    let generation = transaction.query_row(
        "SELECT COALESCE(MAX(association_generation),0)+1 FROM binding",
        [],
        |row| row.get::<_, i64>(0),
    )?;
    transaction.execute(
        "INSERT INTO binding(session_id,op_boot_id,op_pid,op_starttime_ticks,
            kitty_boot_id,kitty_pid,kitty_starttime_ticks,publisher_id,
            publisher_generation,association_generation,state,restore_eligible,event_seq,
            replaced_at_unix_ms,replacement_reason)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'active',?11,
            (SELECT max_accepted_seq FROM publisher_source
             WHERE publisher_id=?8 AND publisher_generation=?9),
            ?12,'publisher_handoff')",
        params![
            binding.session_id,
            binding.opencode.boot_id,
            binding.opencode.pid,
            binding.opencode.starttime_ticks,
            binding.kitty.boot_id,
            binding.kitty.pid,
            binding.kitty.starttime_ticks,
            source.id,
            source.generation,
            generation,
            restore_eligible,
            now_unix_ms,
        ],
    )?;
    transaction.execute(
        "DELETE FROM semantic_request WHERE publisher_id=?1 AND publisher_generation=?2",
        params![old_id, old_generation],
    )?;
    transaction.execute(
        "DELETE FROM materialized_session WHERE publisher_id=?1 AND publisher_generation=?2",
        params![old_id, old_generation],
    )?;
    transaction.execute(
        "DELETE FROM event_source WHERE publisher_id=?1 AND publisher_generation=?2",
        params![old_id, old_generation],
    )?;
    transaction.execute(
        "UPDATE intent_session SET restore_eligible=?1,updated_unix_ms=?2 WHERE session_id=?3",
        params![restore_eligible, now_unix_ms, binding.session_id],
    )?;
    Ok(Some(affected_roots))
}

fn supersede_conflicts_and_insert(
    transaction: &Transaction<'_>,
    binding: &BindingId,
    source: &PublisherSource,
    now_unix_ms: i64,
) -> StoreResult<()> {
    transaction.execute(
        "UPDATE binding SET state='superseded',restore_eligible=0
         WHERE state IN ('active','detached') AND (session_id=?1
           OR (op_boot_id=?2 AND op_pid=?3 AND op_starttime_ticks=?4)
           OR (kitty_boot_id=?5 AND kitty_pid=?6 AND kitty_starttime_ticks=?7))",
        params![
            binding.session_id,
            binding.opencode.boot_id,
            binding.opencode.pid,
            binding.opencode.starttime_ticks,
            binding.kitty.boot_id,
            binding.kitty.pid,
            binding.kitty.starttime_ticks,
        ],
    )?;
    transaction.execute(
        "UPDATE intent_session SET restore_eligible=0
         WHERE session_id IN (SELECT session_id FROM binding WHERE state='superseded')",
        [],
    )?;
    let generation = transaction.query_row(
        "SELECT COALESCE(MAX(association_generation),0)+1 FROM binding",
        [],
        |row| row.get::<_, i64>(0),
    )?;
    transaction.execute(
        "INSERT INTO binding(session_id,op_boot_id,op_pid,op_starttime_ticks,
            kitty_boot_id,kitty_pid,kitty_starttime_ticks,publisher_id,
            publisher_generation,association_generation,state,restore_eligible,event_seq)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,'active',1,
            (SELECT max_accepted_seq FROM publisher_source
             WHERE publisher_id=?8 AND publisher_generation=?9))",
        params![
            binding.session_id,
            binding.opencode.boot_id,
            binding.opencode.pid,
            binding.opencode.starttime_ticks,
            binding.kitty.boot_id,
            binding.kitty.pid,
            binding.kitty.starttime_ticks,
            source.id,
            source.generation,
            generation,
        ],
    )?;
    transaction.execute(
        "UPDATE intent_session SET restore_eligible=1,updated_unix_ms=?1 WHERE session_id=?2",
        params![now_unix_ms, binding.session_id],
    )?;
    Ok(())
}

fn session_row_from(row: &Row<'_>) -> rusqlite::Result<SessionRow> {
    let status = intent_status_from_database(&row.get::<_, String>(6)?)?;
    let semantic_status = row.get::<_, Option<String>>(12)?;
    let pending_permission = row.get::<_, Option<bool>>(13)?.unwrap_or(false);
    let pending_question = row.get::<_, Option<bool>>(14)?.unwrap_or(false);
    let effective_state = semantic_status.map(|semantic_status| {
        if pending_permission {
            EffectiveState::Permission
        } else if pending_question {
            EffectiveState::Question
        } else {
            match semantic_status.as_str() {
                "idle" => EffectiveState::Idle,
                "busy" | "retry" => EffectiveState::Busy,
                _ => EffectiveState::Unknown,
            }
        }
    });
    Ok(SessionRow {
        session_id: row.get(0)?,
        project: row.get(1)?,
        cwd: row.get(2)?,
        title: row.get(3)?,
        branch: row.get(4)?,
        cost: row.get(5)?,
        status,
        priority: row.get(7)?,
        profile: row.get(8)?,
        created_at_unix_ms: row.get(9)?,
        updated_at_unix_ms: row.get(10)?,
        last_activity_at_unix_ms: None,
        effective_state,
        workspace: row.get(11)?,
    })
}

fn root_for_db(
    connection: &Connection,
    source: &PublisherSource,
    session_id: &str,
) -> StoreResult<Option<String>> {
    let mut statement = connection.prepare(
        "SELECT session_id, parent_session_id FROM materialized_session
         WHERE publisher_id=?1 AND publisher_generation=?2",
    )?;
    let parents = statement
        .query_map(params![source.id, source.generation], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
        })?
        .collect::<Result<HashMap<_, _>, _>>()?;
    if !parents.contains_key(session_id) {
        return Ok(None);
    }
    let mut current = session_id.to_owned();
    let mut visited = std::collections::HashSet::new();
    while visited.insert(current.clone()) {
        match parents.get(&current).and_then(Option::as_deref) {
            Some(parent) if parents.contains_key(parent) => current = parent.to_owned(),
            Some(_) => return Ok(Some(current)),
            None => return Ok(Some(current)),
        }
    }
    // Malformed cycles are deterministic and remain local to the affected
    // session rather than making root discovery unbounded.
    Ok(Some(current))
}

fn string_field(payload: &serde_json::Value, names: &[&str]) -> Option<String> {
    names.iter().find_map(|name| {
        payload
            .get(*name)
            .and_then(|value| value.as_str())
            .map(str::to_owned)
    })
}

fn event_status(event: &EventPayload) -> Option<String> {
    match event.name.as_str() {
        "session.status" => event
            .payload
            .get("status")
            .and_then(|status| status.get("type"))
            .and_then(|value| value.as_str())
            .map(str::to_owned),
        "session.idle" => Some("idle".into()),
        _ => None,
    }
}

fn request_change(event: &EventPayload) -> Option<((&'static str, bool), String)> {
    let (kind, adding) = match event.name.as_str() {
        "permission.asked" => ("permission", true),
        "permission.replied" => ("permission", false),
        "question.asked" => ("question", true),
        "question.replied" | "question.rejected" => ("question", false),
        _ => return None,
    };
    let request_id = match event.name.as_str() {
        "permission.asked" => string_field(&event.payload, &["id"]),
        "permission.replied" => string_field(&event.payload, &["requestID"]),
        "question.asked" => string_field(&event.payload, &["id"]),
        "question.replied" | "question.rejected" => string_field(&event.payload, &["requestID"]),
        _ => None,
    }?;
    Some(((kind, adding), request_id))
}

fn reaches_root(
    _id: &str,
    parent: Option<&str>,
    root_id: &str,
    items: &[(String, Option<String>, String)],
) -> bool {
    let mut parent = parent.map(str::to_owned);
    for _ in 0..=items.len() {
        let Some(current) = parent else {
            return false;
        };
        if current == root_id {
            return true;
        }
        parent = items
            .iter()
            .find(|item| item.0 == current)
            .and_then(|item| item.1.clone());
    }
    false
}

fn intent_status_from_database(status: &str) -> rusqlite::Result<IntentStatus> {
    match status {
        "open" => Ok(IntentStatus::Open),
        "closed" => Ok(IntentStatus::Closed),
        "reopen" => Ok(IntentStatus::Reopen),
        "stash" => Ok(IntentStatus::Stash),
        _ => Err(rusqlite::Error::InvalidQuery),
    }
}

fn intent_status_name(status: &IntentStatus) -> &'static str {
    match status {
        IntentStatus::Open => "open",
        IntentStatus::Closed => "closed",
        IntentStatus::Reopen => "reopen",
        IntentStatus::Stash => "stash",
    }
}

#[cfg(test)]
mod tests {
    use super::{DisplayMetadata, Store, StoreError};
    use crate::domain::{BindingId, ProcessIdentity, PublisherSource};
    use crate::ipc::EventPayload;
    use crate::rpc::{IntentStatus, RestoreCandidate, SessionRow};
    use rusqlite::params;
    use serde_json::json;

    #[allow(clippy::too_many_arguments)]
    fn add_binding(
        store: &Store,
        binding_id: i64,
        session_id: &str,
        binding_state: &str,
        parent_id: Option<&str>,
        semantic_status: &str,
        pending_permission: bool,
        pending_question: bool,
        workspace: i64,
    ) {
        let db = store.test_connection();
        let kitty_pid = binding_id + 100;
        db.execute(
            "INSERT OR IGNORE INTO publisher_source VALUES ('publisher', 'generation', 1)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO opencode_incarnation VALUES ('boot', ?1, ?1, 'opencode')",
            [binding_id],
        )
        .unwrap();
        db.execute(
            "INSERT INTO kitty_incarnation VALUES ('boot', ?1, ?2, 'kitty')",
            params![kitty_pid, binding_id],
        )
        .unwrap();
        db.execute(
            "INSERT INTO binding(binding_id, session_id, op_boot_id, op_pid, op_starttime_ticks,
                kitty_boot_id, kitty_pid, kitty_starttime_ticks, publisher_id,
                publisher_generation, association_generation, state, restore_eligible,
                event_seq, workspace, dead_at_unix_ms, dead_reason)
             VALUES (?1, ?2, 'boot', ?1, ?1, 'boot', ?3, ?1, 'publisher',
                'generation', ?1, ?4, 1, 1, ?5,
                CASE WHEN ?4='dead' THEN 1 END,
                CASE WHEN ?4='dead' THEN 'collector_absent' END)",
            params![binding_id, session_id, kitty_pid, binding_state, workspace],
        )
        .unwrap();
        db.execute(
            "INSERT INTO materialized_session VALUES ('publisher', 'generation', ?1, ?2, ?3, ?4, ?5, NULL, NULL, NULL, NULL, 1)",
            params![session_id, parent_id, semantic_status, pending_permission, pending_question],
        )
        .unwrap();
    }

    fn add_restore_binding(
        store: &Store,
        binding_id: i64,
        session_id: &str,
        state: &str,
        restore_eligible: bool,
    ) {
        let db = store.test_connection();
        let kitty_pid = binding_id + 100;
        db.execute(
            "INSERT OR IGNORE INTO publisher_source VALUES ('restore-publisher', 'generation', 1)",
            [],
        )
        .unwrap();
        db.execute(
            "INSERT INTO opencode_incarnation VALUES ('restore-boot', ?1, ?1, 'opencode')",
            [binding_id],
        )
        .unwrap();
        db.execute(
            "INSERT INTO kitty_incarnation VALUES ('restore-boot', ?1, ?2, 'kitty')",
            params![kitty_pid, binding_id],
        )
        .unwrap();
        db.execute(
            "INSERT INTO binding(binding_id, session_id, op_boot_id, op_pid, op_starttime_ticks,
                kitty_boot_id, kitty_pid, kitty_starttime_ticks, publisher_id,
                publisher_generation, association_generation, state, restore_eligible,
                dead_at_unix_ms, dead_reason)
             VALUES (?1, ?2, 'restore-boot', ?1, ?1, 'restore-boot', ?3, ?1,
                'restore-publisher', 'generation', ?1, ?4, ?5,
                CASE WHEN ?4='dead' THEN 1 END,
                CASE WHEN ?4='dead' THEN 'collector_absent' END)",
            params![binding_id, session_id, kitty_pid, state, restore_eligible],
        )
        .unwrap();
    }

    fn add_restore_intent(
        store: &mut Store,
        session_id: &str,
        status: &str,
        restore_eligible: bool,
    ) {
        store.ensure_session(session_id, 10).unwrap();
        store
            .test_connection()
            .execute(
                "UPDATE intent_session SET status = ?1, profile = 'personal', cwd = ?2,
                    title = ?3, preferred_restore_workspace = 13,
                    preferred_restore_monitor = 'DP-1', restore_eligible = ?4
                 WHERE session_id = ?5",
                params![
                    status,
                    format!("/cwd/{session_id}"),
                    format!("Title {session_id}"),
                    restore_eligible,
                    session_id,
                ],
            )
            .unwrap();
    }

    fn restore_candidate(session_id: &str) -> RestoreCandidate {
        RestoreCandidate {
            session_id: session_id.into(),
            cwd: format!("/cwd/{session_id}"),
            profile: "personal".into(),
            title: format!("Title {session_id}"),
            preferred_restore_workspace: Some(13),
            preferred_restore_monitor: Some("DP-1".into()),
        }
    }

    #[test]
    fn display_metadata_refreshes_only_supplied_listing_fields() {
        let mut store = Store::in_memory(10).unwrap();
        store.ensure_session("ses-1", 10).unwrap();

        store
            .refresh_display_metadata(
                "ses-1",
                DisplayMetadata {
                    title: Some("New title"),
                    project: Some("/new/project"),
                    branch: Some("main"),
                    cost: Some(3.5),
                },
                20,
            )
            .unwrap();
        store
            .refresh_display_metadata(
                "ses-1",
                DisplayMetadata {
                    title: None,
                    project: Some("/newer/project"),
                    branch: None,
                    cost: None,
                },
                30,
            )
            .unwrap();

        let actual = store.test_connection().query_row(
            "SELECT title, project, branch, cost, restore_eligible, updated_unix_ms FROM intent_session WHERE session_id = 'ses-1'",
            [], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?, row.get::<_, Option<String>>(2)?, row.get::<_, f64>(3)?, row.get::<_, i64>(4)?, row.get::<_, i64>(5)?)),
        ).unwrap();
        assert_eq!(
            actual,
            (
                "New title".into(),
                "/newer/project".into(),
                Some("main".into()),
                3.5,
                0,
                30
            )
        );
    }

    #[test]
    fn display_metadata_rejects_non_finite_or_negative_cost_without_writing() {
        let mut store = Store::in_memory(10).unwrap();
        store.ensure_session("ses-1", 10).unwrap();

        for cost in [-1.0, f64::INFINITY, f64::NAN] {
            let result = store.refresh_display_metadata(
                "ses-1",
                DisplayMetadata {
                    title: None,
                    project: None,
                    branch: None,
                    cost: Some(cost),
                },
                20,
            );
            assert!(matches!(result, Err(StoreError::InvalidDisplayCost)));
        }

        let actual = store
            .test_connection()
            .query_row(
                "SELECT cost, updated_unix_ms FROM intent_session WHERE session_id = 'ses-1'",
                [],
                |row| Ok((row.get::<_, f64>(0)?, row.get::<_, i64>(1)?)),
            )
            .unwrap();
        assert_eq!(actual, (0.0, 10));
    }

    #[test]
    fn list_priority_rejects_unbound_open_or_reopen_intents() {
        let mut store = Store::in_memory(10).unwrap();
        for (session_id, status, priority, project, cwd, title, cost) in [
            (
                "ses-open-high",
                "open",
                10,
                "/alpha",
                "/alpha",
                "Open high",
                1.25,
            ),
            (
                "ses-reopen",
                "reopen",
                10,
                "/alpha",
                "/alpha",
                "Reopen",
                2.5,
            ),
            (
                "ses-open-low",
                "open",
                1,
                "/beta",
                "/other",
                "Open low",
                0.0,
            ),
            (
                "ses-closed",
                "closed",
                99,
                "/alpha",
                "/alpha",
                "Closed",
                9.0,
            ),
            ("ses-stash", "stash", 98, "/alpha", "/alpha", "Stash", 8.0),
        ] {
            store.ensure_session(session_id, 10).unwrap();
            store.test_connection().execute(
                "UPDATE intent_session SET status = ?1, priority = ?2, project = ?3, cwd = ?4, title = ?5, cost = ?6, branch = 'main', profile = 'personal', created_unix_ms = 11, updated_unix_ms = 12 WHERE session_id = ?7",
                params![status, priority, project, cwd, title, cost, session_id],
            ).unwrap();
        }

        let all = store.list_priority(None, None).unwrap();
        let alpha = store.list_priority(Some("/alpha"), Some("/alpha")).unwrap();

        assert!(all.is_empty());
        assert_eq!(
            alpha
                .iter()
                .map(|row| row.session_id.as_str())
                .collect::<Vec<_>>(),
            Vec::<&str>::new()
        );
    }

    #[test]
    fn st_all_sessions_hides_migrated_children_but_keeps_untitled_roots() {
        let store = Store::in_memory(0).unwrap();
        store
            .test_connection()
            .execute_batch(
                "INSERT INTO intent_session(session_id,title,project,parent_session_id,created_unix_ms,updated_unix_ms)
                 VALUES ('root-untitled','','/root',NULL,1,3),
                        ('child-untitled','','/root','root-untitled',1,2),
                        ('child-titled','Child','/root','missing-parent',1,1);",
            )
            .unwrap();

        for project in [None, Some("/root"), Some("/")] {
            let rows = store.list(project).unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(rows[0].session_id, "root-untitled");
        }
    }

    fn store_with_projects(projects: &[(&str, &str)]) -> Store {
        let mut store = Store::in_memory(0).unwrap();
        for (session_id, project) in projects {
            store.ensure_session(session_id, 0).unwrap();
            store
                .refresh_display_metadata(
                    session_id,
                    DisplayMetadata {
                        project: Some(project),
                        ..Default::default()
                    },
                    0,
                )
                .unwrap();
        }
        store
    }

    #[test]
    fn st_list_includes_only_the_selected_directory_and_its_descendants() {
        let store = store_with_projects(&[
            ("ses-root", "/projects/irontype"),
            ("ses-develop", "/projects/irontype/develop"),
            ("ses-nested", "/projects/irontype/develop/src/nested"),
            ("ses-feature", "/projects/irontype/feature"),
            ("ses-develop-other", "/projects/irontype/develop-other"),
            ("ses-prefix-collision", "/projects/irontype-other"),
            ("ses-parent", "/projects"),
        ]);

        for (project, expected) in [
            (
                "/projects/irontype",
                vec![
                    "ses-develop",
                    "ses-develop-other",
                    "ses-feature",
                    "ses-nested",
                    "ses-root",
                ],
            ),
            (
                "/projects/irontype/develop",
                vec!["ses-develop", "ses-nested"],
            ),
        ] {
            let rows = store.list(Some(project)).unwrap();
            assert_eq!(
                rows.iter()
                    .map(|row| row.session_id.as_str())
                    .collect::<Vec<_>>(),
                expected,
                "directory scope: {project}"
            );
        }
    }

    #[test]
    fn st_list_handles_trailing_slashes_and_root_without_broadening_empty_filters() {
        let store = store_with_projects(&[
            ("root", "/"),
            ("project", "/projects/irontype"),
            ("worktree", "/projects/irontype/develop"),
            ("nested", "/projects/irontype/develop/src"),
            ("unknown", ""),
            ("relative", "relative/project"),
        ]);

        for (project, expected) in [
            (
                Some("/projects/irontype/develop/"),
                vec!["nested", "worktree"],
            ),
            (
                Some("/projects/irontype/develop///"),
                vec!["nested", "worktree"],
            ),
            (Some("/"), vec!["nested", "project", "root", "worktree"]),
            (Some(""), vec!["unknown"]),
            (
                None,
                vec![
                    "nested", "project", "relative", "root", "unknown", "worktree",
                ],
            ),
        ] {
            let rows = store.list(project).unwrap();
            assert_eq!(
                rows.iter()
                    .map(|row| row.session_id.as_str())
                    .collect::<Vec<_>>(),
                expected,
                "directory scope: {project:?}"
            );
        }
    }

    #[test]
    fn st_list_matches_directory_names_literally_and_case_sensitively() {
        let store = store_with_projects(&[
            ("base", "/projects/Iron_type%"),
            ("nested", "/projects/Iron_type%/nested"),
            ("percent", "/projects/Iron_type-extra/nested"),
            ("underscore", "/projects/IronXtype%/nested"),
            ("case", "/projects/iron_type%/nested"),
            ("not-prefix", "/elsewhere/projects/Iron_type%/nested"),
        ]);

        let rows = store.list(Some("/projects/Iron_type%")).unwrap();
        assert_eq!(
            rows.iter()
                .map(|row| row.session_id.as_str())
                .collect::<Vec<_>>(),
            vec!["base", "nested"]
        );
    }

    #[test]
    fn list_priority_returns_validated_live_root_projection_in_priority_order() {
        let mut store = Store::in_memory(10).unwrap();
        for (session_id, status, priority, project, cwd, title, cost) in [
            ("ses-root-high", "open", 10, "/alpha", "/alpha", "High", 1.0),
            (
                "ses-root-reopen",
                "reopen",
                10,
                "/alpha",
                "/alpha",
                "Reopen",
                2.0,
            ),
            ("ses-root-busy", "open", 2, "/beta", "/other", "Busy", 2.5),
            ("ses-root-low", "open", 1, "/beta", "/other", "Low", 3.0),
            ("ses-root-idle", "open", 0, "/beta", "/other", "Idle", 3.5),
            ("ses-child", "open", 99, "/alpha", "/alpha", "Child", 4.0),
            ("ses-dead", "open", 98, "/alpha", "/alpha", "Dead", 5.0),
            (
                "ses-closed",
                "closed",
                97,
                "/alpha",
                "/alpha",
                "Closed",
                6.0,
            ),
            ("ses-stash", "stash", 96, "/alpha", "/alpha", "Stash", 7.0),
        ] {
            store.ensure_session(session_id, 10).unwrap();
            store.test_connection().execute(
                "UPDATE intent_session SET status = ?1, priority = ?2, project = ?3, cwd = ?4, title = ?5, cost = ?6, branch = 'main', profile = 'personal', created_unix_ms = 11, updated_unix_ms = 12 WHERE session_id = ?7",
                params![status, priority, project, cwd, title, cost, session_id],
            ).unwrap();
        }
        store
            .test_connection()
            .execute(
                "UPDATE intent_session SET parent_session_id = 'ses-root-high' WHERE session_id = 'ses-child'",
                [],
            )
            .unwrap();
        add_binding(
            &store,
            1,
            "ses-root-high",
            "active",
            None,
            "idle",
            true,
            false,
            13,
        );
        add_binding(
            &store,
            2,
            "ses-root-reopen",
            "active",
            None,
            "busy",
            false,
            true,
            3,
        );
        add_binding(
            &store,
            8,
            "ses-root-busy",
            "active",
            None,
            "retry",
            false,
            false,
            10,
        );
        add_binding(
            &store,
            3,
            "ses-root-low",
            "active",
            None,
            "other",
            false,
            false,
            5,
        );
        add_binding(
            &store,
            9,
            "ses-root-idle",
            "active",
            None,
            "idle",
            false,
            false,
            9,
        );
        add_binding(
            &store,
            4,
            "ses-child",
            "active",
            Some("ses-root-high"),
            "busy",
            false,
            false,
            4,
        );
        store
            .test_connection()
            .execute(
                "UPDATE materialized_session SET parent_session_id = NULL WHERE session_id = 'ses-child'",
                [],
            )
            .unwrap();
        add_binding(&store, 5, "ses-dead", "dead", None, "idle", false, false, 6);
        add_binding(
            &store,
            6,
            "ses-closed",
            "active",
            None,
            "idle",
            false,
            false,
            7,
        );
        add_binding(
            &store,
            7,
            "ses-stash",
            "active",
            None,
            "idle",
            false,
            false,
            8,
        );

        assert_eq!(
            store.list_priority(None, None).unwrap(),
            vec![
                SessionRow {
                    session_id: "ses-root-high".into(),
                    project: "/alpha".into(),
                    cwd: "/alpha".into(),
                    title: "High".into(),
                    branch: Some("main".into()),
                    cost: 1.0,
                    status: IntentStatus::Open,
                    priority: 10,
                    profile: "personal".into(),
                    created_at_unix_ms: 11,
                    updated_at_unix_ms: 12,
                    last_activity_at_unix_ms: None,
                    effective_state: Some(crate::rpc::EffectiveState::Permission),
                    workspace: Some(13)
                },
                SessionRow {
                    session_id: "ses-root-reopen".into(),
                    project: "/alpha".into(),
                    cwd: "/alpha".into(),
                    title: "Reopen".into(),
                    branch: Some("main".into()),
                    cost: 2.0,
                    status: IntentStatus::Reopen,
                    priority: 10,
                    profile: "personal".into(),
                    created_at_unix_ms: 11,
                    updated_at_unix_ms: 12,
                    last_activity_at_unix_ms: None,
                    effective_state: Some(crate::rpc::EffectiveState::Question),
                    workspace: Some(3)
                },
                SessionRow {
                    session_id: "ses-root-busy".into(),
                    project: "/beta".into(),
                    cwd: "/other".into(),
                    title: "Busy".into(),
                    branch: Some("main".into()),
                    cost: 2.5,
                    status: IntentStatus::Open,
                    priority: 2,
                    profile: "personal".into(),
                    created_at_unix_ms: 11,
                    updated_at_unix_ms: 12,
                    last_activity_at_unix_ms: None,
                    effective_state: Some(crate::rpc::EffectiveState::Busy),
                    workspace: Some(10)
                },
                SessionRow {
                    session_id: "ses-root-low".into(),
                    project: "/beta".into(),
                    cwd: "/other".into(),
                    title: "Low".into(),
                    branch: Some("main".into()),
                    cost: 3.0,
                    status: IntentStatus::Open,
                    priority: 1,
                    profile: "personal".into(),
                    created_at_unix_ms: 11,
                    updated_at_unix_ms: 12,
                    last_activity_at_unix_ms: None,
                    effective_state: Some(crate::rpc::EffectiveState::Unknown),
                    workspace: Some(5)
                },
                SessionRow {
                    session_id: "ses-root-idle".into(),
                    project: "/beta".into(),
                    cwd: "/other".into(),
                    title: "Idle".into(),
                    branch: Some("main".into()),
                    cost: 3.5,
                    status: IntentStatus::Open,
                    priority: 0,
                    profile: "personal".into(),
                    created_at_unix_ms: 11,
                    updated_at_unix_ms: 12,
                    last_activity_at_unix_ms: None,
                    effective_state: Some(crate::rpc::EffectiveState::Idle),
                    workspace: Some(9)
                },
            ]
        );
        assert_eq!(
            store
                .list_priority(Some("/alpha"), Some("/alpha"))
                .unwrap()
                .iter()
                .map(|row| row.session_id.as_str())
                .collect::<Vec<_>>(),
            vec!["ses-root-high", "ses-root-reopen"]
        );
    }

    #[test]
    fn restore_candidates_exclude_ineligible_statuses_and_live_same_session_replacements() {
        let mut store = Store::in_memory(10).unwrap();
        for (session_id, status, intent_eligible, binding_id, binding_eligible) in [
            ("ses-dead-open", "open", true, 1, true),
            ("ses-dead-reopen", "reopen", true, 2, true),
            ("ses-closed", "closed", true, 3, true),
            ("ses-stash", "stash", true, 4, true),
            ("ses-disabled-intent", "open", false, 5, true),
            ("ses-disabled-binding", "open", true, 6, false),
        ] {
            add_restore_intent(&mut store, session_id, status, intent_eligible);
            add_restore_binding(&store, binding_id, session_id, "dead", binding_eligible);
        }

        add_restore_intent(&mut store, "ses-latest-eligible", "open", true);
        add_restore_binding(&store, 7, "ses-latest-eligible", "dead", false);
        add_restore_binding(&store, 8, "ses-latest-eligible", "dead", true);

        add_restore_intent(&mut store, "ses-latest-disabled", "open", true);
        add_restore_binding(&store, 9, "ses-latest-disabled", "dead", true);
        add_restore_binding(&store, 10, "ses-latest-disabled", "dead", false);

        add_restore_intent(&mut store, "ses-active-replacement", "open", true);
        add_restore_binding(&store, 11, "ses-active-replacement", "dead", true);
        add_restore_binding(&store, 12, "ses-active-replacement", "active", true);

        assert_eq!(
            store.restore_candidates().unwrap(),
            vec![
                restore_candidate("ses-dead-open"),
                restore_candidate("ses-dead-reopen"),
                restore_candidate("ses-latest-eligible"),
            ]
        );
    }

    #[test]
    fn permission_updated_reduces_the_authoritative_permission_id_and_reply_removes_it() {
        let mut store = Store::in_memory(0).unwrap();
        store.ensure_session("ses-root", 0).unwrap();
        add_binding(
            &store, 1, "ses-root", "active", None, "idle", false, false, 3,
        );
        let source = PublisherSource::new("publisher", "generation");
        let ask = EventPayload {
            name: "permission.asked".into(),
            session_id: "ses-root".into(),
            payload: json!({
                "id": "permission-actual",
                "type": "file.write",
                "sessionID": "ses-root",
                "messageID": "message-1",
                "title": "Write file",
                "metadata": {"path": "/project/file"},
                "time": {"created": 5}
            }),
        };
        let binding = BindingId::new(
            "ses-root",
            ProcessIdentity::new("boot", 1, 1),
            ProcessIdentity::new("boot", 101, 1),
        );
        assert!(
            store
                .reduce_event(&binding, &source, &ask, 2, 2)
                .unwrap()
                .accepted
        );
        assert_eq!(
            store
                .test_connection()
                .query_row(
                    "SELECT request_kind, request_id FROM semantic_request",
                    [],
                    |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
                )
                .unwrap(),
            ("permission".into(), "permission-actual".into())
        );

        let reply = EventPayload {
            name: "permission.replied".into(),
            session_id: "ses-root".into(),
            payload: json!({
                "sessionID": "ses-root",
                "requestID": "permission-actual",
                "reply": "once"
            }),
        };
        assert!(
            store
                .reduce_event(&binding, &source, &reply, 3, 3)
                .unwrap()
                .accepted
        );
        assert_eq!(
            store
                .test_connection()
                .query_row("SELECT COUNT(*) FROM semantic_request", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn event_reduction_requires_validated_active_authority() {
        fn event() -> EventPayload {
            EventPayload {
                name: "session.status".into(),
                session_id: "ses-root".into(),
                payload: json!({
                    "sessionID": "ses-root",
                    "status": {"type": "busy"}
                }),
            }
        }
        fn binding(id: i64) -> BindingId {
            BindingId::new(
                "ses-root",
                ProcessIdentity::new("boot", id as u32, id as u64),
                ProcessIdentity::new("boot", (id + 100) as u32, id as u64),
            )
        }

        let source = PublisherSource::new("publisher", "generation");
        let mut pending = Store::in_memory(0).unwrap();
        let pending_binding = binding(1);
        assert!(
            !pending
                .reduce_event(&pending_binding, &source, &event(), 1, 0)
                .unwrap()
                .accepted
        );
        assert_eq!(
            pending
                .test_connection()
                .query_row("SELECT COUNT(*) FROM publisher_source", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );

        let mut active = Store::in_memory(0).unwrap();
        active.ensure_session("ses-root", 0).unwrap();
        add_binding(
            &active, 1, "ses-root", "active", None, "idle", false, false, 3,
        );
        assert!(
            active
                .reduce_event(&binding(1), &source, &event(), 2, 0)
                .unwrap()
                .accepted
        );

        for state in ["superseded", "dead"] {
            let mut rejected = Store::in_memory(0).unwrap();
            rejected.ensure_session("ses-root", 0).unwrap();
            add_binding(
                &rejected, 1, "ses-root", state, None, "idle", false, false, 3,
            );
            assert!(
                !rejected
                    .reduce_event(&binding(1), &source, &event(), 2, 0)
                    .unwrap()
                    .accepted
            );
            assert_eq!(
                rejected
                    .test_connection()
                    .query_row(
                        "SELECT max_accepted_seq FROM publisher_source WHERE publisher_id='publisher' AND publisher_generation='generation'",
                        [],
                        |row| row.get::<_, u64>(0),
                    )
                    .unwrap(),
                1
            );
        }

        let mut new_generation = Store::in_memory(0).unwrap();
        new_generation.ensure_session("ses-root", 0).unwrap();
        add_binding(
            &new_generation,
            1,
            "ses-root",
            "superseded",
            None,
            "idle",
            false,
            false,
            3,
        );
        let next_source = PublisherSource::new("publisher", "generation-b");
        assert!(
            !new_generation
                .reduce_event(&binding(1), &next_source, &event(), 1, 0)
                .unwrap()
                .accepted
        );
    }

    #[test]
    fn event_admission_rolls_back_all_writes_on_database_failure() {
        let mut store = Store::in_memory(0).unwrap();
        let binding = BindingId::new(
            "ses-root",
            ProcessIdentity::new("boot", 1, 1),
            ProcessIdentity::new("boot", 101, 1),
        );
        let source = PublisherSource::new("publisher", "generation");
        store.ensure_session("ses-root", 0).unwrap();
        add_binding(
            &store, 1, "ses-root", "active", None, "idle", false, false, 3,
        );
        let event = EventPayload {
            name: "session.status".into(),
            session_id: "ses-root".into(),
            payload: json!({
                "sessionID": "ses-root",
                "status": {"type": "busy"}
            }),
        };
        store.fail_next_event_reduction();
        assert!(store.reduce_event(&binding, &source, &event, 2, 0).is_err());
        let db = store.test_connection();
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM publisher_source", [], |row| row
                .get::<_, u64>(0))
                .unwrap(),
            1
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM event_source", [], |row| row
                .get::<_, u64>(0))
                .unwrap(),
            0
        );
        assert_eq!(
            db.query_row("SELECT COUNT(*) FROM materialized_session", [], |row| row
                .get::<_, u64>(
                0
            ))
            .unwrap(),
            1
        );
    }
}
