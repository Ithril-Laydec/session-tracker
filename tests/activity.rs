use std::{fs, path::PathBuf};

use rusqlite::{params, Connection};
use serde_json::{json, Value};
use session_reconciler::{
    actor::{Actor, Command, OpenCodeSessionTitleResolver, Timestamp},
    domain::{BindingId, ProcessIdentity, PublisherSource},
    import::{read_parent_snapshot, read_session_rows},
    ipc::EventPayload,
    rpc::{IntentStatus, PriorityExpectation, ReplyEnvelope, RpcOperation},
    store::Store,
};

struct Fixture {
    directory: PathBuf,
    source: Connection,
    actor: Actor,
}

impl Fixture {
    fn new() -> Self {
        let directory =
            std::env::temp_dir().join(format!("saved-activity-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&directory).unwrap();
        let path = directory.join("opencode.db");
        let source = Connection::open(&path).unwrap();
        source
            .execute_batch(
                "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
             CREATE TABLE migration(id TEXT PRIMARY KEY, time_completed INTEGER NOT NULL);
             INSERT INTO migration VALUES ('20260510033149_session_usage', 1);
             CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT NOT NULL,
                 title TEXT NOT NULL, cost REAL NOT NULL, time_created INTEGER NOT NULL,
                 time_updated INTEGER NOT NULL);
             INSERT INTO session VALUES ('ses-a',NULL,'/project','A',0,1,999999),
                                        ('ses-b',NULL,'/project','B',0,2,999999);",
            )
            .unwrap();
        source
            .execute_batch(include_str!("fixtures/activity-schema.sql"))
            .unwrap();
        let mut store = Store::in_memory(0).unwrap();
        store.ensure_session("ses-a", 10).unwrap();
        store.ensure_session("ses-b", 20).unwrap();
        store
            .activate_validated_binding(
                &BindingId::new(
                    "ses-a",
                    ProcessIdentity::new("boot", 10, 1),
                    ProcessIdentity::new("boot", 20, 1),
                ),
                &PublisherSource::new("publisher", "generation"),
                "personal",
                "/project",
                Some((
                    &EventPayload {
                        name: "session.status".into(),
                        session_id: "ses-a".into(),
                        payload: json!({"sessionID":"ses-a","status":{"type":"idle"}}),
                    },
                    1,
                    10,
                )),
                10,
            )
            .unwrap();
        let actor = Actor::new_with_title_resolver(
            store,
            "activity-test",
            OpenCodeSessionTitleResolver::new(path),
        );
        Self {
            directory,
            source,
            actor,
        }
    }

    fn rpc(&mut self, operation: RpcOperation) -> ReplyEnvelope {
        let (sender, receiver) = std::sync::mpsc::channel();
        self.actor
            .handle(
                Command::Rpc {
                    allow_source_pending: None,
                    allow_stale_activity: None,
                    request_id: uuid::Uuid::new_v4().to_string(),
                    operation,
                    reply: sender,
                },
                Timestamp {
                    monotonic_seconds: 1,
                    unix_ms: 999_999,
                },
            )
            .unwrap();
        receiver.recv().unwrap()
    }

    fn activity(&mut self) -> Value {
        let reply = self.rpc(RpcOperation::SessionDetail {
            session_id: "ses-a".into(),
        });
        assert!(reply.ok, "{reply:?}");
        reply.data["last_activity_at_unix_ms"].clone()
    }

    fn message(&self, id: &str, session: &str, created: i64, data: &str) {
        self.source.execute(
            "INSERT OR REPLACE INTO message(id,session_id,time_created,time_updated,data) VALUES (?1,?2,?3,9999999,?4)",
            params![id, session, created, data],
        ).unwrap();
    }

    fn part(&self, session: &str, message: &str, data: &str) {
        self.source
            .execute(
                "INSERT OR REPLACE INTO part VALUES ('part',?1,?2,9999999,9999999,?3)",
                params![session, message, data],
            )
            .unwrap();
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        fs::remove_dir_all(&self.directory).unwrap();
    }
}

#[test]
fn saved_message_activity_is_projected_without_replacing_update_order() {
    let mut fixture = Fixture::new();
    fixture
        .source
        .execute(
            "INSERT INTO message(id,session_id,time_created,data) VALUES ('user','ses-a',100,?1)",
            [json!({"role":"user"}).to_string()],
        )
        .unwrap();
    let reply = fixture.rpc(RpcOperation::List { project: None });
    assert!(reply.ok, "{reply:?}");
    assert_eq!(reply.data[0]["session_id"], "ses-b");
    assert_eq!(reply.data[1]["title"], "A");
    assert_eq!(reply.data[1]["updated_at_unix_ms"], 10);
    assert_eq!(reply.data[1]["last_activity_at_unix_ms"], 100);
    assert_eq!(reply.data[0]["last_activity_at_unix_ms"], Value::Null);
}

#[test]
fn saved_assistant_and_tool_milestones_ignore_generic_compaction_and_fork_times() {
    let mut fixture = Fixture::new();
    fixture.message(
        "assistant",
        "ses-a",
        10,
        r#"{"role":"assistant","time":{"completed":20}}"#,
    );
    assert_eq!(fixture.activity(), 20);
    for (part, expected) in [
        (json!({"type":"text","time":{"start":30,"end":40}}), 40),
        (json!({"type":"reasoning","time":{"start":50,"end":60}}), 60),
        (
            json!({"type":"tool","state":{"status":"running","time":{"start":70,"end":99999}}}),
            70,
        ),
        (
            json!({"type":"tool","state":{"status":"completed","time":{"start":80,"end":90,"compacted":99999}}}),
            90,
        ),
        (
            json!({"type":"tool","state":{"status":"error","time":{"start":100,"end":110}}}),
            110,
        ),
        (
            json!({"type":"tool","state":{"status":"pending","time":{"start":99999,"end":99999}}}),
            20,
        ),
        (
            json!({"type":"other","time":{"start":99999,"end":99999}}),
            20,
        ),
    ] {
        fixture.part("ses-a", "assistant", &part.to_string());
        assert_eq!(fixture.activity(), expected, "{part}");
    }
    fixture.source.execute("DELETE FROM part", []).unwrap();
    fixture.message(
        "compaction",
        "ses-a",
        120,
        r#"{"role":"assistant","summary":true}"#,
    );
    assert_eq!(
        fixture.activity(),
        120,
        "a saved compaction message is actual work"
    );
    fixture.part(
        "ses-a",
        "assistant",
        r#"{"type":"text","time":{"start":5,"end":6}}"#,
    );
    fixture.source.execute_batch("UPDATE session SET time_updated=99999999; UPDATE message SET time_updated=99999999; UPDATE part SET time_updated=99999999;").unwrap();
    assert_eq!(
        fixture.activity(),
        120,
        "new fork insertion and metadata/pruning times are not milestones"
    );
    fixture.message(
        "user",
        "ses-a",
        130,
        r#"{"role":"user","time":{"completed":999999}}"#,
    );
    fixture.part(
        "ses-a",
        "user",
        r#"{"type":"text","time":{"start":999999,"end":999999}}"#,
    );
    assert_eq!(fixture.activity(), 130);
}

#[test]
fn saved_tool_end_can_advance_after_its_assistant_completion() {
    let mut fixture = Fixture::new();
    fixture.message(
        "assistant",
        "ses-a",
        10,
        r#"{"role":"assistant","time":{"completed":100}}"#,
    );
    fixture.part(
        "ses-a",
        "assistant",
        r#"{"type":"tool","state":{"status":"running","time":{"start":20,"end":999999}}}"#,
    );
    assert_eq!(fixture.activity(), 100);
    for (status, end) in [("completed", 101), ("error", 102)] {
        fixture.part(
            "ses-a",
            "assistant",
            &json!({"type":"tool","state":{"status":status,"time":{"start":20,"end":end}}})
                .to_string(),
        );
        assert_eq!(fixture.activity(), end);
    }
}

#[test]
fn invalid_milestones_cannot_mask_valid_candidates_and_zero_is_valid() {
    let mut fixture = Fixture::new();
    for invalid in [
        "null",
        "true",
        "false",
        "\"999\"",
        "999.0",
        "0.0",
        "1e0",
        "-1",
        "{}",
        "[]",
        "8640000000000001",
        "8640000000000000.0",
        "9007199254740992",
        "9007199254740993",
        "9223372036854775808",
        "18446744073709551615",
        "1e999",
    ] {
        fixture.message(
            "assistant",
            "ses-a",
            0,
            &format!(r#"{{"role":"assistant","time":{{"completed":{invalid}}}}}"#),
        );
        fixture.part(
            "ses-a",
            "assistant",
            &format!(r#"{{"type":"text","time":{{"start":7,"end":{invalid}}}}}"#),
        );
        assert_eq!(fixture.activity(), 7, "{invalid}");
        fixture.part("ses-a", "assistant", &format!(r#"{{"type":"tool","state":{{"status":"completed","time":{{"start":{invalid},"end":8}}}}}}"#));
        assert_eq!(fixture.activity(), 8, "{invalid}");
    }
    for malformed in ["{", "null", "[]", r#"{"type":"reasoning","time":null}"#] {
        fixture.part("ses-a", "assistant", malformed);
        assert_eq!(fixture.activity(), 0);
    }
    fixture.part(
        "ses-a",
        "assistant",
        r#"{"type":"reasoning","time":{"end":8640000000000000}}"#,
    );
    assert_eq!(fixture.activity(), json!(8_640_000_000_000_000_i64));
    fixture.source.execute("DELETE FROM part", []).unwrap();
    for malformed in ["{", "null", "[]", r#"{"role":"system"}"#] {
        fixture.message("assistant", "ses-a", 999, malformed);
        assert_eq!(fixture.activity(), Value::Null);
    }
    fixture.message("assistant", "ses-a", -1, r#"{"role":"assistant"}"#);
    assert_eq!(fixture.activity(), Value::Null);
    for invalid in ["'999' || 'x'", "999.5", "8640000000000001"] {
        fixture
            .source
            .execute_batch(&format!("UPDATE message SET time_created={invalid}"))
            .unwrap();
        assert_eq!(fixture.activity(), Value::Null);
    }
}

#[test]
fn missing_sessions_children_and_cross_session_parts_do_not_supply_activity() {
    let mut fixture = Fixture::new();
    assert_eq!(fixture.activity(), Value::Null);
    fixture
        .source
        .execute_batch(
            "INSERT INTO session VALUES ('ses-child','ses-a','/project','Child',0,1,999999);",
        )
        .unwrap();
    fixture.message("child", "ses-child", 999999, r#"{"role":"assistant"}"#);
    fixture.message("other", "ses-b", 999999, r#"{"role":"assistant"}"#);
    fixture.message("assistant", "ses-a", 10, r#"{"role":"assistant"}"#);
    for (session, message) in [
        ("ses-a", "other"),
        ("ses-b", "assistant"),
        ("ses-a", "missing"),
    ] {
        fixture.part(session, message, r#"{"type":"text","time":{"end":999999}}"#);
        assert_eq!(fixture.activity(), 10);
    }
    fixture
        .source
        .execute("DELETE FROM session WHERE id='ses-a'", [])
        .unwrap();
    assert_eq!(fixture.activity(), Value::Null);
}

#[test]
fn reopening_and_intent_mutations_preserve_activity_on_every_row_surface() {
    let mut fixture = Fixture::new();
    fixture.message("user", "ses-a", 100, r#"{"role":"user"}"#);
    assert!(
        fixture
            .rpc(RpcOperation::PrepareLaunch {
                session_id: "ses-a".into(),
                cwd: "/project".into()
            })
            .ok
    );
    for operation in [
        RpcOperation::List { project: None },
        RpcOperation::ListPriority {
            project: None,
            cwd: None,
        },
        RpcOperation::MatchPrefix {
            prefix: "ses-a".into(),
        },
        RpcOperation::SessionDetail {
            session_id: "ses-a".into(),
        },
        RpcOperation::SetStatus {
            session_id: "ses-a".into(),
            status: IntentStatus::Reopen,
        },
        RpcOperation::SetPriority {
            session_id: "ses-a".into(),
            priority: 1,
        },
        RpcOperation::SwapPriority {
            first: PriorityExpectation {
                session_id: "ses-a".into(),
                expected_priority: 1,
            },
            second: PriorityExpectation {
                session_id: "ses-b".into(),
                expected_priority: 0,
            },
        },
        RpcOperation::ListPage {
            project: None,
            cursor: None,
            limit: None,
        },
        RpcOperation::ListPriorityPage {
            project: None,
            cwd: None,
            cursor: None,
            limit: None,
        },
        RpcOperation::MatchPrefixPage {
            prefix: "ses-a".into(),
            cursor: None,
            limit: None,
        },
    ] {
        let reply = fixture.rpc(operation.clone());
        assert!(reply.ok, "{operation:?}: {reply:?}");
        let rows = reply
            .data
            .as_array()
            .or_else(|| reply.data["items"].as_array());
        let row = rows
            .map(|rows| {
                rows.iter()
                    .find(|row| row["session_id"] == "ses-a")
                    .unwrap()
            })
            .unwrap_or(&reply.data);
        assert_eq!(row["last_activity_at_unix_ms"], 100, "{operation:?}");
    }
    let mut store = Store::in_memory(0).unwrap();
    store.ensure_session("ses-a", 0).unwrap();
    store
        .refresh_display_metadata(
            "ses-a",
            session_reconciler::store::DisplayMetadata {
                title: Some("Bookkeeping only"),
                ..Default::default()
            },
            999999,
        )
        .unwrap();
    let mut rows = store.list(None).unwrap();
    read_session_rows(&fixture.directory.join("opencode.db"), &mut rows).unwrap();
    assert_eq!(rows[0].last_activity_at_unix_ms, Some(100));
    assert_eq!(rows[0].updated_at_unix_ms, 999999);
}

#[test]
fn wal_activity_is_read_only_and_paged_activity_stays_frozen_on_source_failure() {
    let mut fixture = Fixture::new();
    fixture.message("user", "ses-a", 100, r#"{"role":"user"}"#);
    let path = fixture.directory.join("opencode.db");
    let wal = fixture.directory.join("opencode.db-wal");
    let before = (fs::read(&path).unwrap(), fs::read(&wal).unwrap());
    let first = fixture.rpc(RpcOperation::ListPage {
        project: None,
        cursor: None,
        limit: Some(1),
    });
    assert!(first.ok, "{first:?}");
    assert_eq!((fs::read(&path).unwrap(), fs::read(&wal).unwrap()), before);
    let checkpoint: (i64, i64, i64) = fixture
        .source
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| {
            Ok((row.get(0)?, row.get(1)?, row.get(2)?))
        })
        .unwrap();
    assert_eq!(checkpoint, (0, 0, 0), "source snapshot must be released");
    fixture.message("user", "ses-a", 200, r#"{"role":"user"}"#);
    assert_eq!(
        fixture.activity(),
        200,
        "a fresh query observes newly saved work"
    );
    fixture.source.execute_batch("DROP TABLE part;").unwrap();
    let next = fixture.rpc(RpcOperation::ListPage {
        project: None,
        cursor: Some(first.data["next_cursor"].as_str().unwrap().into()),
        limit: Some(1),
    });
    assert!(next.ok, "{next:?}");
    assert_eq!(next.data["items"][0]["session_id"], "ses-a");
    assert_eq!(next.data["items"][0]["last_activity_at_unix_ms"], 100);
    let failed = fixture.rpc(RpcOperation::List { project: None });
    assert_eq!(failed.error.unwrap().code, "TITLE_SOURCE_UNAVAILABLE");
    assert!(fixture.rpc(RpcOperation::RestoreCandidates {}).ok);
    assert_eq!(read_parent_snapshot(&path).unwrap().len(), 2);
    fs::rename(&path, fixture.directory.join("missing.db")).unwrap();
    let failed = fixture.rpc(RpcOperation::SessionDetail {
        session_id: "ses-a".into(),
    });
    assert_eq!(failed.error.unwrap().code, "TITLE_SOURCE_UNAVAILABLE");
}
