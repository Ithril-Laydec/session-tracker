use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Arc,
    },
};

use rusqlite::Connection;
use serde_json::json;
use session_reconciler::{
    actor::{Actor, Command, SessionTitleResolver, Timestamp},
    collectors::CollectorOutcome,
    domain::{BindingId, Color, Location, ProcessIdentity, DETACH_GRACE_MS},
    ipc::{ProcessDto, PublisherEnvelope, PublisherIdentity, PublisherKind},
    rpc::{EffectiveState, IntentStatus, PriorityExpectation, ReplyEnvelope, RpcOperation},
    snapshot::Slot,
    store::Store,
};

const REQUEST_ID: &str = "550e8400-e29b-41d4-a716-446655440000";
const PUBLISHER_ID: &str = "00000000-0000-4000-8000-000000000001";
const PUBLISHER_GENERATION: &str = "00000000-0000-4000-8000-000000000002";
const BOOT_ID: &str = "550e8400-e29b-41d4-a716-446655440003";

static NEXT_DB: AtomicUsize = AtomicUsize::new(0);

fn time(monotonic_seconds: u64) -> Timestamp {
    Timestamp {
        monotonic_seconds,
        unix_ms: monotonic_seconds as i64 * 1_000,
    }
}

fn binding() -> BindingId {
    BindingId::new(
        "ses-root",
        ProcessIdentity::new(BOOT_ID, 10, 100),
        ProcessIdentity::new(BOOT_ID, 20, 200),
    )
}

fn database_path(name: &str) -> PathBuf {
    let number = NEXT_DB.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "session-reconciler-actor-{name}-{}-{number}.db",
        std::process::id()
    ))
}

fn persist_active_binding(path: &PathBuf) {
    let mut actor = Actor::new(Store::open(path, 0).unwrap(), "generation-a");
    actor
        .handle(
            Command::Publisher(event(
                1,
                "session.status",
                "ses-root",
                json!({"status":"busy"}),
            )),
            time(0),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(1),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status": "idle"}),
            )),
            time(1),
        )
        .unwrap();
}

#[derive(Clone)]
struct PublisherFixture {
    publisher_id: String,
    generation: String,
    session_id: String,
    opencode_pid: u32,
    opencode_starttime: u64,
    kitty_pid: u32,
    kitty_starttime: u64,
}

impl Default for PublisherFixture {
    fn default() -> Self {
        Self {
            publisher_id: PUBLISHER_ID.into(),
            generation: PUBLISHER_GENERATION.into(),
            session_id: "ses-root".into(),
            opencode_pid: 10,
            opencode_starttime: 100,
            kitty_pid: 20,
            kitty_starttime: 200,
        }
    }
}

impl PublisherFixture {
    fn with_source(
        mut self,
        publisher_id: impl Into<String>,
        generation: impl Into<String>,
    ) -> Self {
        self.publisher_id = publisher_id.into();
        self.generation = generation.into();
        self
    }

    fn with_session(mut self, session_id: impl Into<String>) -> Self {
        self.session_id = session_id.into();
        self
    }

    fn with_processes(
        mut self,
        opencode_pid: u32,
        opencode_starttime: u64,
        kitty_pid: u32,
        kitty_starttime: u64,
    ) -> Self {
        self.opencode_pid = opencode_pid;
        self.opencode_starttime = opencode_starttime;
        self.kitty_pid = kitty_pid;
        self.kitty_starttime = kitty_starttime;
        self
    }

    fn binding(&self) -> BindingId {
        BindingId::new(
            self.session_id.clone(),
            ProcessIdentity::new(BOOT_ID, self.opencode_pid, self.opencode_starttime),
            ProcessIdentity::new(BOOT_ID, self.kitty_pid, self.kitty_starttime),
        )
    }

    fn message(
        &self,
        kind: PublisherKind,
        sequence: u64,
        payload: serde_json::Value,
    ) -> PublisherEnvelope {
        PublisherEnvelope {
            version: 1,
            kind,
            request_id: REQUEST_ID.into(),
            publisher: PublisherIdentity {
                id: self.publisher_id.clone(),
                generation: self.generation.clone(),
                seq: sequence,
            },
            opencode: ProcessDto {
                boot_id: BOOT_ID.into(),
                pid: self.opencode_pid,
                starttime_ticks: self.opencode_starttime,
            },
            kitty: Some(ProcessDto {
                boot_id: BOOT_ID.into(),
                pid: self.kitty_pid,
                starttime_ticks: self.kitty_starttime,
            }),
            session_id: self.session_id.clone(),
            profile: "personal".into(),
            cwd: "/project".into(),
            payload,
        }
    }

    fn event(
        &self,
        sequence: u64,
        name: &str,
        event_session_id: &str,
        payload: serde_json::Value,
    ) -> PublisherEnvelope {
        let payload = if name == "session.status" {
            match payload.get("status").and_then(|value| value.as_str()) {
                Some(status) => json!({"status": {"type": status}}),
                None => payload,
            }
        } else {
            payload
        };
        self.message(
            PublisherKind::Event,
            sequence,
            json!({"name": name, "session_id": event_session_id, "payload": payload}),
        )
    }
}

fn publisher(kind: PublisherKind, sequence: u64, payload: serde_json::Value) -> PublisherEnvelope {
    PublisherFixture::default().message(kind, sequence, payload)
}

#[allow(clippy::too_many_arguments)]
fn publisher_variant(
    kind: PublisherKind,
    sequence: u64,
    payload: serde_json::Value,
    publisher_id: &str,
    generation: &str,
    session_id: &str,
    opencode_pid: u32,
    opencode_starttime: u64,
    kitty_pid: u32,
    kitty_starttime: u64,
) -> PublisherEnvelope {
    PublisherFixture::default()
        .with_source(publisher_id, generation)
        .with_session(session_id)
        .with_processes(opencode_pid, opencode_starttime, kitty_pid, kitty_starttime)
        .message(kind, sequence, payload)
}

fn event(
    sequence: u64,
    name: &str,
    session_id: &str,
    payload: serde_json::Value,
) -> PublisherEnvelope {
    PublisherFixture::default().event(sequence, name, session_id, payload)
}

fn permission_payload(id: &str, session_id: &str) -> serde_json::Value {
    json!({
        "id": id,
        "sessionID": session_id,
        "permission": "external_directory",
        "patterns": ["/project/*"],
        "metadata": {},
        "always": []
    })
}

fn session_payload(session_id: &str, parent_id: Option<&str>) -> serde_json::Value {
    json!({
        "info": {
            "id": session_id,
            "projectID": "project-1",
            "directory": "/project",
            "parentID": parent_id,
            "title": session_id,
            "version": "1.18.1",
            "time": {"created": 1, "updated": 1}
        }
    })
}

fn activate_actor() -> Actor {
    let mut actor = Actor::new(Store::in_memory(0).unwrap(), "generation-a");
    actor
        .handle(
            Command::Publisher(event(
                1,
                "session.created",
                "ses-root",
                session_payload("ses-root", None),
            )),
            time(0),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(1),
        )
        .unwrap();
    actor
}

#[test]
fn actual_permission_asked_creates_pending_request_and_permission_reply_resolves_it() {
    let mut actor = activate_actor();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "permission.asked",
                "ses-root",
                json!({
                    "id": "per_actual",
                     "sessionID": "ses-root",
                     "permission": "file.write",
                     "patterns": ["/project/file"],
                     "metadata": {"path": "/project/file"},
                     "always": []
                }),
            )),
            time(2),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(2)).unwrap().slots["3"].color,
        Color::Permission
    );

    actor
        .handle(
            Command::Publisher(event(
                3,
                "permission.replied",
                "ses-root",
                json!({
                    "sessionID": "ses-root",
                    "requestID": "per_actual",
                    "reply": "once"
                }),
            )),
            time(3),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(3)).unwrap().slots["3"].color,
        Color::Unknown
    );
}

#[test]
fn actual_question_lifecycle_tracks_only_matching_request_ids() {
    let mut actor = activate_actor();
    let asked = json!({
        "id": "que-actual",
        "sessionID": "ses-root",
        "questions": [{
            "question": "Continue?",
            "header": "Continue",
            "options": [{"label": "Yes", "description": "Continue"}]
        }]
    });
    actor
        .handle(
            Command::Publisher(event(2, "question.asked", "ses-root", asked)),
            time(2),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(2)).unwrap().slots["3"].color,
        Color::Permission
    );

    actor
        .handle(
            Command::Publisher(event(
                3,
                "question.replied",
                "ses-root",
                json!({"sessionID":"ses-root","requestID":"que-other","answers":[["No"]]}),
            )),
            time(3),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(3)).unwrap().slots["3"].color,
        Color::Permission
    );

    actor
        .handle(
            Command::Publisher(event(
                4,
                "question.rejected",
                "ses-root",
                json!({"sessionID":"ses-root","requestID":"que-actual"}),
            )),
            time(4),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(4)).unwrap().slots["3"].color,
        Color::Unknown
    );
}

#[test]
fn malformed_question_event_is_atomic_and_same_sequence_can_retry() {
    let mut actor = activate_actor();
    let malformed = json!({"id":"que-bad","sessionID":"ses-root","questions":"wrong"});
    assert!(matches!(
        actor.handle(
            Command::Publisher(event(2, "question.asked", "ses-root", malformed)),
            time(2)
        ),
        Err(session_reconciler::actor::ActorError::InvalidMessage(_))
    ));
    let valid = json!({"id":"que-good","sessionID":"ses-root","questions":[]});
    actor
        .handle(
            Command::Publisher(event(2, "question.asked", "ses-root", valid)),
            time(2),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(2)).unwrap().slots["3"].color,
        Color::Permission
    );
}

#[test]
fn session_status_requires_the_1_18_nested_status_type_and_is_retryable() {
    let mut actor = activate_actor();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status":{"type":"busy"}}),
            )),
            time(2),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                3,
                "session.status",
                "ses-root",
                json!({"status":{"type":"retry","attempt":1,"message":"retrying","next":2}}),
            )),
            time(3),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                4,
                "session.status",
                "ses-root",
                json!({"status":{"type":"idle"}}),
            )),
            time(4),
        )
        .unwrap();
    for payload in [
        json!({}),
        json!({"status":null}),
        json!({"status":{"type":null}}),
        json!({"status":{"type":"unknown"}}),
    ] {
        assert!(matches!(
            actor.handle(
                Command::Publisher(event(5, "session.status", "ses-root", payload)),
                time(5)
            ),
            Err(session_reconciler::actor::ActorError::InvalidMessage(_))
        ));
    }
    actor
        .handle(
            Command::Publisher(event(
                5,
                "session.status",
                "ses-root",
                json!({"status":{"type":"busy"}}),
            )),
            time(5),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(5)).unwrap().slots["3"].color,
        Color::Busy
    );
}

#[test]
fn malformed_permission_asked_is_atomic_and_same_sequence_can_retry() {
    let mut actor = activate_actor();
    let valid = json!({
        "id": "per_actual",
        "sessionID": "ses-root",
        "permission": "file.write",
        "patterns": ["/project/file"],
        "metadata": {"path": "/project/file"},
        "always": []
    });
    for payload in [
        json!({}),
        json!({"id": null}),
        json!({"id": "per_actual", "sessionID": "ses-root"}),
        {
            let mut value = valid.clone();
            value["metadata"] = json!("wrong");
            value
        },
        json!({"id":"per_actual","sessionID":"ses-root","permission":"file.write","patterns":{},"metadata":{},"always":[]}),
    ] {
        assert!(matches!(
            actor.handle(
                Command::Publisher(event(2, "permission.asked", "ses-root", payload)),
                time(2),
            ),
            Err(session_reconciler::actor::ActorError::InvalidMessage(_))
        ));
        assert_eq!(
            actor.projection(time(2)).unwrap().slots["3"].color,
            Color::Unknown
        );
    }

    actor
        .handle(
            Command::Publisher(event(2, "permission.asked", "ses-root", valid)),
            time(2),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(2)).unwrap().slots["3"].color,
        Color::Permission
    );
}

#[test]
fn malformed_permission_reply_is_atomic_and_exact_matching_is_required() {
    let mut actor = activate_actor();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "permission.asked",
                "ses-root",
                permission_payload("per_strict", "ses-root"),
            )),
            time(2),
        )
        .unwrap();
    for payload in [
        json!({"sessionID":"ses-other","requestID":"per_strict","reply":"once"}),
        json!({"sessionID":"ses-root","requestID":"per_strict","reply":"unknown"}),
    ] {
        assert!(matches!(
            actor.handle(
                Command::Publisher(event(3, "permission.replied", "ses-root", payload)),
                time(3)
            ),
            Err(session_reconciler::actor::ActorError::InvalidMessage(_))
        ));
    }
    actor
        .handle(
            Command::Publisher(event(
                3,
                "permission.replied",
                "ses-root",
                json!({"sessionID":"ses-root","requestID":"per_strict","reply":"once"}),
            )),
            time(3),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(3)).unwrap().slots["3"].color,
        Color::Unknown
    );
}

#[test]
fn unvalidated_first_event_is_memory_only_and_absence_leaves_no_restart_orphans() {
    let path = database_path("pending-memory-only");
    let mut actor = Actor::new(Store::open(&path, 0).unwrap(), "generation-a");
    actor
        .handle(
            Command::Publisher(event(
                1,
                "permission.asked",
                "ses-root",
                permission_payload("per_pending", "ses-root"),
            )),
            time(1),
        )
        .unwrap();
    assert!(actor.projection(time(1)).unwrap().slots.is_empty());
    let assert_no_orphans = || {
        let db = Connection::open(&path).unwrap();
        for table in [
            "publisher_source",
            "event_source",
            "materialized_session",
            "semantic_request",
            "binding",
        ] {
            assert_eq!(
                db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row
                    .get::<_, i64>(0))
                    .unwrap(),
                0,
                "unexpected durable pending row in {table}"
            );
        }
    };
    assert_no_orphans();

    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Absent,
            },
            time(2),
        )
        .unwrap();
    assert_no_orphans();
    drop(actor);

    let restarted = Actor::restore(Store::open(&path, 3_000).unwrap(), "generation-b").unwrap();
    assert!(restarted.liveness_candidates().is_empty());
    assert_no_orphans();
    drop(restarted);
    fs::remove_file(path).unwrap();
}

#[test]
fn transient_liveness_keeps_a_pending_publisher_for_a_later_retry_while_absence_rejects_it() {
    let mut actor = Actor::new(Store::in_memory(0).unwrap(), "generation-a");
    actor
        .handle(
            Command::Publisher(event(
                1,
                "permission.asked",
                "ses-root",
                permission_payload("per_pending", "ses-root"),
            )),
            time(1),
        )
        .unwrap();

    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::TransientError,
            },
            time(2),
        )
        .unwrap();
    assert_eq!(actor.liveness_candidates(), vec![binding()]);

    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Absent,
            },
            time(3),
        )
        .unwrap();
    assert!(actor.liveness_candidates().is_empty());
}

#[test]
fn repeated_absent_claimants_and_pending_replacement_keep_durable_storage_empty() {
    let path = database_path("bounded-pending");
    let mut actor = Actor::new(Store::open(&path, 0).unwrap(), "generation-a");
    for index in 0..16_u32 {
        let fixture = PublisherFixture::default()
            .with_source(format!("publisher-{index}"), format!("generation-{index}"))
            .with_session(format!("ses-forged-{index}"))
            .with_processes(
                100 + index,
                1_000 + u64::from(index),
                200 + index,
                2_000 + u64::from(index),
            );
        actor
            .handle(
                Command::Publisher(fixture.event(
                    1,
                    "permission.asked",
                    &fixture.session_id,
                    permission_payload("per_forged", &fixture.session_id),
                )),
                time(u64::from(index)),
            )
            .unwrap();
        actor
            .handle(
                Command::Liveness {
                    binding: fixture.binding(),
                    outcome: CollectorOutcome::Absent,
                },
                time(u64::from(index) + 1),
            )
            .unwrap();
    }

    let first = PublisherFixture::default().with_source("pending-a", "generation-a");
    let replacement = PublisherFixture::default().with_source("pending-b", "generation-b");
    actor
        .handle(
            Command::Publisher(first.event(
                1,
                "permission.asked",
                "ses-root",
                permission_payload("per_a", "ses-root"),
            )),
            time(20),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(replacement.event(
                1,
                "question.asked",
                "ses-root",
                json!({"id":"que_b","sessionID":"ses-root","questions":[]}),
            )),
            time(21),
        )
        .unwrap();
    assert_eq!(actor.liveness_candidates(), vec![replacement.binding()]);
    actor
        .handle(
            Command::Liveness {
                binding: replacement.binding(),
                outcome: CollectorOutcome::Absent,
            },
            time(22),
        )
        .unwrap();

    let db = Connection::open(&path).unwrap();
    for table in [
        "publisher_source",
        "event_source",
        "materialized_session",
        "semantic_request",
        "binding",
    ] {
        assert_eq!(
            db.query_row(&format!("SELECT COUNT(*) FROM {table}"), [], |row| row
                .get::<_, i64>(0))
                .unwrap(),
            0,
            "unexpected durable pending row in {table}"
        );
    }
    drop(db);
    drop(actor);
    let restarted = Actor::restore(Store::open(&path, 23_000).unwrap(), "generation-b").unwrap();
    assert!(restarted.liveness_candidates().is_empty());
    drop(restarted);
    fs::remove_file(path).unwrap();
}

#[test]
fn obsolete_hello_is_inert_and_cannot_create_liveness_authority() {
    let mut actor = Actor::new(Store::in_memory(0).unwrap(), "generation-a");
    actor
        .handle(
            Command::Publisher(publisher(PublisherKind::Hello, 1, json!({}))),
            time(0),
        )
        .unwrap();
    assert!(actor.liveness_candidates().is_empty());
    assert!(actor.physically_active_bindings().is_empty());
}

#[test]
fn event_reducer_projects_pending_descendants_and_status_changes_for_the_root() {
    let mut actor = activate_actor();
    for (sequence, name, session_id, payload) in [
        (
            2,
            "session.created",
            "ses-root",
            session_payload("ses-root", None),
        ),
        (
            3,
            "session.created",
            "ses-child",
            session_payload("ses-child", Some("ses-root")),
        ),
        (4, "session.status", "ses-root", json!({"status": "busy"})),
        (
            5,
            "permission.asked",
            "ses-child",
            permission_payload("per_child", "ses-child"),
        ),
    ] {
        actor
            .handle(
                Command::Publisher(event(sequence, name, session_id, payload)),
                time(sequence),
            )
            .unwrap();
    }
    assert_eq!(
        actor.projection(time(5)).unwrap().slots["3"].color,
        Color::Permission
    );

    actor
        .handle(
            Command::Publisher(event(
                6,
                "permission.replied",
                "ses-child",
                json!({"sessionID":"ses-child","requestID":"per_child","reply":"reject"}),
            )),
            time(6),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(6)).unwrap().slots["3"].color,
        Color::Busy
    );
}

#[test]
fn later_authoritative_child_metadata_attaches_an_existing_child_lifecycle_to_its_parent() {
    let path = database_path("later-child-parent");
    let mut actor = Actor::new(Store::open(&path, 0).unwrap(), "generation-a");
    let child = PublisherFixture::default()
        .with_source("child-publisher", "child-generation")
        .with_session("ses-child");
    actor
        .handle(
            Command::Publisher(child.event(
                1,
                "session.status",
                "ses-child",
                json!({"status":"busy"}),
            )),
            time(2),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: child.binding(),
                outcome: CollectorOutcome::Live(Location::new(4, "DP-1")),
            },
            time(2),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(child.event(
                2,
                "session.updated",
                "ses-child",
                session_payload("ses-child", Some("ses-root")),
            )),
            time(3),
        )
        .unwrap();

    drop(actor);
    let connection = Connection::open(&path).unwrap();
    let parent: Option<String> = connection
        .query_row(
            "SELECT parent_session_id FROM intent_session WHERE session_id='ses-child'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(parent.as_deref(), Some("ses-root"));
    drop(connection);
    fs::remove_file(path).unwrap();
}

#[test]
fn event_reducer_rejects_duplicate_and_stale_sequences_without_mutating_materialized_state() {
    let mut actor = activate_actor();
    let first = event(2, "session.status", "ses-root", json!({"status": "busy"}));
    actor
        .handle(Command::Publisher(first.clone()), time(2))
        .unwrap();
    assert!(matches!(
        actor.handle(Command::Publisher(first), time(3)),
        Err(session_reconciler::actor::ActorError::StaleSource)
    ));
    assert_eq!(
        actor.projection(time(3)).unwrap().slots["3"].color,
        Color::Busy
    );
}

#[test]
fn event_reducer_keeps_source_high_water_independent_across_gaps_and_generations() {
    let mut actor = activate_actor();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status":"busy"}),
            )),
            time(2),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                4,
                "session.status",
                "ses-root",
                json!({"status":"idle"}),
            )),
            time(4),
        )
        .unwrap();
    assert!(matches!(
        actor.handle(
            Command::Publisher(event(
                3,
                "session.status",
                "ses-root",
                json!({"status":"busy"})
            )),
            time(5),
        ),
        Err(session_reconciler::actor::ActorError::StaleSource)
    ));
    assert!(matches!(
        actor.handle(
            Command::Publisher(event(
                4,
                "session.status",
                "ses-root",
                json!({"status":"busy"})
            )),
            time(6),
        ),
        Err(session_reconciler::actor::ActorError::StaleSource)
    ));

    let mut other_hello = publisher(
        PublisherKind::Event,
        10,
        json!({"name":"session.status","session_id":"ses-other","payload":{"sessionID":"ses-other","status":{"type":"busy"}}}),
    );
    other_hello.publisher.id = "550e8400-e29b-41d4-a716-446655440010".into();
    other_hello.publisher.generation = "550e8400-e29b-41d4-a716-446655440011".into();
    other_hello.session_id = "ses-other".into();
    other_hello.opencode.pid = 11;
    other_hello.opencode.starttime_ticks = 101;
    other_hello.kitty.as_mut().unwrap().pid = 21;
    other_hello.kitty.as_mut().unwrap().starttime_ticks = 201;
    other_hello.publisher.id = "publisher-other".into();
    other_hello.publisher.generation = "generation-other".into();
    actor
        .handle(Command::Publisher(other_hello), time(1))
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: BindingId::new(
                    "ses-other",
                    ProcessIdentity::new(BOOT_ID, 11, 101),
                    ProcessIdentity::new(BOOT_ID, 21, 201),
                ),
                outcome: CollectorOutcome::Live(Location::new(4, "DP-1")),
            },
            time(1),
        )
        .unwrap();
    let mut other_event = publisher(
        PublisherKind::Event,
        11,
        json!({"name":"session.status","session_id":"ses-other","payload":{"status":{"type":"busy"}}}),
    );
    other_event.publisher.id = "550e8400-e29b-41d4-a716-446655440010".into();
    other_event.publisher.generation = "550e8400-e29b-41d4-a716-446655440011".into();
    other_event.session_id = "ses-other".into();
    other_event.opencode.pid = 11;
    other_event.opencode.starttime_ticks = 101;
    other_event.kitty.as_mut().unwrap().pid = 21;
    other_event.kitty.as_mut().unwrap().starttime_ticks = 201;
    other_event.publisher.id = "publisher-other".into();
    other_event.publisher.generation = "generation-other".into();
    other_event.publisher.id = "publisher-other".into();
    other_event.publisher.generation = "generation-other".into();
    actor
        .handle(Command::Publisher(other_event), time(2))
        .unwrap();

    let snapshot = actor.projection(time(6)).unwrap();
    assert_eq!(snapshot.slots["3"].color, Color::Idle);
    assert_eq!(snapshot.slots["4"].color, Color::Busy);
}

#[test]
fn event_source_high_water_survives_restore_and_keeps_new_generations_independent() {
    let path = database_path("high-water-reopen");
    let source_a_event = event(8, "session.status", "ses-root", json!({"status":"busy"}));

    {
        let mut actor = Actor::new(Store::open(&path, 0).unwrap(), "generation-a");
        actor
            .handle(
                Command::Publisher(event(
                    1,
                    "session.status",
                    "ses-root",
                    json!({"status":"busy"}),
                )),
                time(0),
            )
            .unwrap();
        actor
            .handle(
                Command::Liveness {
                    binding: binding(),
                    outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
                },
                time(1),
            )
            .unwrap();
        actor
            .handle(Command::Publisher(source_a_event.clone()), time(2))
            .unwrap();
        assert_eq!(
            actor.projection(time(2)).unwrap().slots["3"].color,
            Color::Busy
        );
    }

    {
        let mut restored =
            Actor::restore(Store::open(&path, 3_000).unwrap(), "generation-b").unwrap();
        restored
            .handle(
                Command::Liveness {
                    binding: binding(),
                    outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
                },
                time(3),
            )
            .unwrap();

        let before_stale = Store::open(&path, 3_000).unwrap();
        let durable_row_before = before_stale.session_detail("ses-root").unwrap();
        let durable_projection_before = before_stale.projection_state().unwrap();
        drop(before_stale);

        for stale_sequence in [7, 8] {
            let stale = event(
                stale_sequence,
                "session.status",
                "ses-root",
                json!({"status":"idle"}),
            );
            assert!(matches!(
                restored.handle(Command::Publisher(stale), time(4)),
                Err(session_reconciler::actor::ActorError::StaleSource)
            ));
        }
        let after_stale = Store::open(&path, 4_000).unwrap();
        assert_eq!(
            after_stale.session_detail("ses-root").unwrap(),
            durable_row_before
        );
        assert_eq!(
            after_stale.projection_state().unwrap(),
            durable_projection_before
        );
        drop(after_stale);

        restored
            .handle(
                Command::Publisher(event(
                    9,
                    "session.status",
                    "ses-root",
                    json!({"status":"idle"}),
                )),
                time(5),
            )
            .unwrap();

        let source_b_hello = publisher_variant(
            PublisherKind::Event,
            1,
            json!({"name":"session.status","session_id":"ses-other","payload":{"sessionID":"ses-other","status":{"type":"busy"}}}),
            PUBLISHER_ID,
            "550e8400-e29b-41d4-a716-446655440020",
            "ses-other",
            11,
            101,
            21,
            201,
        );
        restored
            .handle(Command::Publisher(source_b_hello), time(6))
            .unwrap();
        let source_b_binding = BindingId::new(
            "ses-other",
            ProcessIdentity::new(BOOT_ID, 11, 101),
            ProcessIdentity::new(BOOT_ID, 21, 201),
        );
        restored
            .handle(
                Command::Liveness {
                    binding: source_b_binding,
                    outcome: CollectorOutcome::Live(Location::new(4, "DP-1")),
                },
                time(7),
            )
            .unwrap();
        restored
            .handle(
                Command::Publisher(publisher_variant(
                    PublisherKind::Event,
                    2,
                    json!({
                        "name":"session.status",
                        "session_id":"ses-other",
                         "payload":{"status":{"type":"busy"}}
                    }),
                    PUBLISHER_ID,
                    "550e8400-e29b-41d4-a716-446655440020",
                    "ses-other",
                    11,
                    101,
                    21,
                    201,
                )),
                time(8),
            )
            .unwrap();
        let snapshot = restored.projection(time(8)).unwrap();
        assert_eq!(snapshot.slots["3"].color, Color::Idle);
        assert_eq!(snapshot.slots["4"].color, Color::Busy);
    }

    let after_newer_events = Store::open(&path, 9_000).unwrap();
    assert_eq!(
        after_newer_events
            .session_detail("ses-root")
            .unwrap()
            .effective_state,
        Some(session_reconciler::rpc::EffectiveState::Idle)
    );
    assert_eq!(
        after_newer_events
            .session_detail("ses-other")
            .unwrap()
            .effective_state,
        Some(session_reconciler::rpc::EffectiveState::Busy)
    );
    drop(after_newer_events);

    {
        let mut restored =
            Actor::restore(Store::open(&path, 9_000).unwrap(), "generation-c").unwrap();
        restored
            .handle(
                Command::Liveness {
                    binding: binding(),
                    outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
                },
                time(9),
            )
            .unwrap();
        let source_b_binding = BindingId::new(
            "ses-other",
            ProcessIdentity::new(BOOT_ID, 11, 101),
            ProcessIdentity::new(BOOT_ID, 21, 201),
        );
        restored
            .handle(
                Command::Liveness {
                    binding: source_b_binding,
                    outcome: CollectorOutcome::Live(Location::new(4, "DP-1")),
                },
                time(9),
            )
            .unwrap();
        for stale in [
            event(9, "session.status", "ses-root", json!({"status":"busy"})),
            publisher_variant(
                PublisherKind::Event,
                2,
                json!({
                    "name":"session.status",
                    "session_id":"ses-other",
                     "payload":{"status":{"type":"idle"}}
                }),
                PUBLISHER_ID,
                "550e8400-e29b-41d4-a716-446655440020",
                "ses-other",
                11,
                101,
                21,
                201,
            ),
        ] {
            assert!(matches!(
                restored.handle(Command::Publisher(stale), time(10)),
                Err(session_reconciler::actor::ActorError::StaleSource)
            ));
        }
        restored
            .handle(
                Command::Publisher(event(
                    10,
                    "session.status",
                    "ses-root",
                    json!({"status":"busy"}),
                )),
                time(11),
            )
            .unwrap();
        restored
            .handle(
                Command::Publisher(publisher_variant(
                    PublisherKind::Event,
                    3,
                    json!({
                        "name":"session.status",
                        "session_id":"ses-other",
                     "payload":{"status":{"type":"idle"}}
                    }),
                    PUBLISHER_ID,
                    "550e8400-e29b-41d4-a716-446655440020",
                    "ses-other",
                    11,
                    101,
                    21,
                    201,
                )),
                time(12),
            )
            .unwrap();
    }
    fs::remove_file(path).unwrap();
}

#[test]
fn request_replies_before_asks_and_duplicate_lifecycle_events_do_not_invent_waiting() {
    let mut actor = activate_actor();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status":"idle"}),
            )),
            time(2),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                3,
                "permission.replied",
                "ses-root",
                json!({"sessionID":"ses-root","requestID":"not-pending","reply":"once"}),
            )),
            time(3),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(3)).unwrap().slots["3"].color,
        Color::Idle
    );

    for sequence in [4, 5] {
        actor
            .handle(
                Command::Publisher(event(
                    sequence,
                    "permission.asked",
                    "ses-root",
                    permission_payload("per_a", "ses-root"),
                )),
                time(sequence),
            )
            .unwrap();
    }
    assert_eq!(
        actor.projection(time(5)).unwrap().slots["3"].color,
        Color::Permission
    );

    for sequence in [6, 7] {
        actor
            .handle(
                Command::Publisher(event(
                    sequence,
                    "permission.replied",
                    "ses-root",
                    json!({"sessionID":"ses-root","requestID":"per_a","reply":"once"}),
                )),
                time(sequence),
            )
            .unwrap();
    }
    assert_eq!(
        actor.projection(time(7)).unwrap().slots["3"].color,
        Color::Idle
    );
}

#[test]
fn delayed_goodbye_from_a_superseded_source_cannot_deactivate_its_replacement() {
    let mut actor = activate_actor();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status":"busy"}),
            )),
            time(2),
        )
        .unwrap();

    let mut replacement_hello = publisher(
        PublisherKind::Event,
        1,
        json!({"name":"session.status","session_id":"ses-replacement","payload":{"sessionID":"ses-replacement","status":{"type":"busy"}}}),
    );
    replacement_hello.publisher.id = "550e8400-e29b-41d4-a716-446655440020".into();
    replacement_hello.publisher.generation = "550e8400-e29b-41d4-a716-446655440021".into();
    replacement_hello.session_id = "ses-replacement".into();
    replacement_hello.opencode.pid = 11;
    replacement_hello.opencode.starttime_ticks = 101;
    actor
        .handle(Command::Publisher(replacement_hello), time(3))
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: BindingId::new(
                    "ses-replacement",
                    ProcessIdentity::new(BOOT_ID, 11, 101),
                    ProcessIdentity::new(BOOT_ID, 20, 200),
                ),
                outcome: CollectorOutcome::Live(Location::new(4, "DP-2")),
            },
            time(4),
        )
        .unwrap();

    let mut replacement_event = publisher(
        PublisherKind::Event,
        2,
        json!({"name":"session.status","session_id":"ses-replacement","payload":{"status":{"type":"idle"}}}),
    );
    replacement_event.publisher.id = "550e8400-e29b-41d4-a716-446655440020".into();
    replacement_event.publisher.generation = "550e8400-e29b-41d4-a716-446655440021".into();
    replacement_event.session_id = "ses-replacement".into();
    replacement_event.opencode.pid = 11;
    replacement_event.opencode.starttime_ticks = 101;
    actor
        .handle(Command::Publisher(replacement_event), time(5))
        .unwrap();
    actor
        .handle(
            Command::Publisher(publisher(
                PublisherKind::Goodbye,
                3,
                json!({"disable_restore":true}),
            )),
            time(6),
        )
        .unwrap_err();

    let snapshot = actor.projection(time(6)).unwrap();
    assert_eq!(snapshot.slots["4"].color, Color::Idle);
    assert!(!snapshot.slots.contains_key("3"));
}

#[test]
fn same_identity_generation_handoff_preserves_semantics_without_flicker_and_revokes_old_source() {
    for detach_first in [false, true] {
        let mut actor = activate_actor();
        actor
            .handle(
                Command::Publisher(event(
                    2,
                    "permission.asked",
                    "ses-root",
                    permission_payload("per_handoff", "ses-root"),
                )),
                time(2),
            )
            .unwrap();
        if detach_first {
            actor
                .handle(
                    Command::Publisher(publisher(
                        PublisherKind::Detach,
                        3,
                        json!({"reason":"generic_dispose"}),
                    )),
                    time(3),
                )
                .unwrap();
        }

        let replacement = PublisherFixture::default()
            .with_source(
                "550e8400-e29b-41d4-a716-446655440020",
                "550e8400-e29b-41d4-a716-446655440021",
            )
            .event(1, "session.status", "ses-root", json!({"status":"busy"}));
        actor
            .handle(Command::Publisher(replacement), time(4))
            .unwrap();
        let old_sequence = if detach_first { 4 } else { 3 };
        let old_before_validation = actor.handle(
            Command::Publisher(event(old_sequence, "session.idle", "ses-root", json!({}))),
            time(4),
        );
        if detach_first {
            assert!(old_before_validation.is_err());
        } else {
            assert!(
                old_before_validation.is_ok(),
                "unvalidated replacement must not revoke the current active owner"
            );
        }
        actor
            .handle(
                Command::Liveness {
                    binding: binding(),
                    outcome: CollectorOutcome::TransientError,
                },
                time(4),
            )
            .unwrap();
        assert_eq!(
            actor.projection(time(4)).unwrap().slots["3"].color,
            Color::Permission
        );

        actor
            .handle(
                Command::Liveness {
                    binding: binding(),
                    outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
                },
                time(5),
            )
            .unwrap();
        assert!(actor
            .handle(
                Command::Publisher(event(
                    old_sequence + 1,
                    "session.idle",
                    "ses-root",
                    json!({}),
                )),
                time(6),
            )
            .is_err());
        assert_eq!(
            actor.projection(time(5)).unwrap().slots["3"].color,
            Color::Permission
        );

        assert_eq!(
            actor.projection(time(6)).unwrap().slots["3"].color,
            Color::Permission
        );
    }
}

fn assert_first_handoff_event_removes_adopted_state(
    name: &str,
    owner_event: PublisherEnvelope,
    replacement_name: &str,
    replacement_payload: serde_json::Value,
    expected_materialized: i64,
) {
    let path = database_path(name);
    let mut actor = Actor::new(Store::open(&path, 0).unwrap(), "generation-a");
    actor
        .handle(Command::Publisher(owner_event), time(0))
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(1),
        )
        .unwrap();

    let replacement =
        PublisherFixture::default().with_source("replacement-publisher", "replacement-generation");
    actor
        .handle(
            Command::Publisher(replacement.event(
                1,
                replacement_name,
                "ses-root",
                replacement_payload,
            )),
            time(2),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: replacement.binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(3),
        )
        .unwrap();

    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM semantic_request", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        0
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM materialized_session", [], |row| row
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        expected_materialized
    );
    drop(db);
    let snapshot = actor.projection(time(3)).unwrap();
    if expected_materialized == 0 {
        assert!(snapshot.slots.is_empty());
    } else {
        assert_ne!(snapshot.slots["3"].color, Color::Permission);
    }
    drop(actor);
    fs::remove_file(path).unwrap();
}

#[test]
fn handoff_first_session_deleted_removes_adopted_session_instead_of_resurrecting_it() {
    assert_first_handoff_event_removes_adopted_state(
        "handoff-delete",
        event(
            1,
            "session.created",
            "ses-root",
            session_payload("ses-root", None),
        ),
        "session.deleted",
        session_payload("ses-root", None),
        0,
    );
}

#[test]
fn handoff_first_permission_reply_removes_adopted_permission() {
    assert_first_handoff_event_removes_adopted_state(
        "handoff-permission-reply",
        event(
            1,
            "permission.asked",
            "ses-root",
            permission_payload("per_handoff", "ses-root"),
        ),
        "permission.replied",
        json!({"sessionID":"ses-root","requestID":"per_handoff","reply":"once"}),
        1,
    );
}

#[test]
fn handoff_first_question_reply_removes_adopted_question() {
    assert_first_handoff_event_removes_adopted_state(
        "handoff-question-reply",
        event(
            1,
            "question.asked",
            "ses-root",
            json!({"id":"que_handoff","sessionID":"ses-root","questions":[]}),
        ),
        "question.replied",
        json!({"sessionID":"ses-root","requestID":"que_handoff","answers":[]}),
        1,
    );
}

#[test]
fn handoff_first_question_rejected_removes_adopted_question() {
    assert_first_handoff_event_removes_adopted_state(
        "handoff-question-rejected",
        event(
            1,
            "question.asked",
            "ses-root",
            json!({"id":"que_handoff","sessionID":"ses-root","questions":[]}),
        ),
        "question.rejected",
        json!({"sessionID":"ses-root","requestID":"que_handoff"}),
        1,
    );
}

#[test]
fn unvalidated_exact_identity_claimant_cannot_copy_or_replace_current_authority() {
    let path = database_path("unvalidated-claimant");
    let mut actor = Actor::new(Store::open(&path, 0).unwrap(), "generation-a");
    actor
        .handle(
            Command::Publisher(event(
                1,
                "permission.asked",
                "ses-root",
                permission_payload("per_owner", "ses-root"),
            )),
            time(0),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(1),
        )
        .unwrap();

    let claimant = PublisherFixture::default()
        .with_source("claimant-publisher", "claimant-generation")
        .event(1, "session.status", "ses-root", json!({"status":"busy"}));
    actor.handle(Command::Publisher(claimant), time(2)).unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::TransientError,
            },
            time(3),
        )
        .unwrap();

    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM binding WHERE state='active' AND publisher_id=?1",
            ["claimant-publisher"],
            |row| row.get::<_, i64>(0),
        )
        .unwrap(),
        0
    );
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM semantic_request WHERE publisher_id=?1",
            ["claimant-publisher"],
            |row| row.get::<_, i64>(0),
        )
        .unwrap(),
        0
    );
    assert_eq!(
        db.query_row(
            "SELECT COUNT(*) FROM semantic_request WHERE publisher_id=?1",
            [PUBLISHER_ID],
            |row| row.get::<_, i64>(0),
        )
        .unwrap(),
        1
    );
    drop(db);
    assert_eq!(
        actor.projection(time(3)).unwrap().slots["3"].color,
        Color::Permission
    );
    drop(actor);
    fs::remove_file(path).unwrap();
}

#[test]
fn publisher_handoff_persists_closed_replacement_and_detachment_evidence() {
    let path = database_path("handoff-evidence");
    let mut actor = Actor::new(Store::open(&path, 0).unwrap(), "generation-a");
    actor
        .handle(
            Command::Publisher(event(
                1,
                "session.status",
                "ses-root",
                json!({"status":"idle"}),
            )),
            time(0),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(1),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(publisher(
                PublisherKind::Detach,
                2,
                json!({"reason":"generic_dispose"}),
            )),
            time(3),
        )
        .unwrap();
    let replacement = PublisherFixture::default()
        .with_source(
            "550e8400-e29b-41d4-a716-446655440020",
            "550e8400-e29b-41d4-a716-446655440021",
        )
        .event(1, "session.status", "ses-root", json!({"status":"busy"}));
    actor
        .handle(Command::Publisher(replacement), time(4))
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(5),
        )
        .unwrap();
    drop(actor);

    let db = Connection::open(&path).unwrap();
    let rows = db
        .prepare(
            "SELECT state,detached_at_unix_ms,detach_reason,replaced_at_unix_ms,
                    replacement_reason FROM binding ORDER BY binding_id",
        )
        .unwrap()
        .query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, Option<i64>>(1)?,
                row.get::<_, Option<String>>(2)?,
                row.get::<_, Option<i64>>(3)?,
                row.get::<_, Option<String>>(4)?,
            ))
        })
        .unwrap()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(
        rows,
        vec![
            (
                "superseded".into(),
                Some(3_000),
                Some("generic_dispose".into()),
                Some(5_000),
                Some("publisher_handoff".into()),
            ),
            (
                "active".into(),
                None,
                None,
                Some(5_000),
                Some("publisher_handoff".into()),
            ),
        ]
    );
    drop(db);
    fs::remove_file(path).unwrap();
}

#[test]
fn active_handoff_replacement_restores_despite_old_same_identity_tombstone() {
    let path = database_path("handoff-restart");
    {
        let mut actor = Actor::new(Store::open(&path, 0).unwrap(), "generation-a");
        actor
            .handle(
                Command::Publisher(event(
                    1,
                    "permission.asked",
                    "ses-root",
                    permission_payload("per_restart", "ses-root"),
                )),
                time(0),
            )
            .unwrap();
        actor
            .handle(
                Command::Liveness {
                    binding: binding(),
                    outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
                },
                time(1),
            )
            .unwrap();
        let replacement = PublisherFixture::default()
            .with_source(
                "550e8400-e29b-41d4-a716-446655440020",
                "550e8400-e29b-41d4-a716-446655440021",
            )
            .event(1, "session.status", "ses-root", json!({"status":"busy"}));
        actor
            .handle(Command::Publisher(replacement), time(2))
            .unwrap();
        actor
            .handle(
                Command::Liveness {
                    binding: binding(),
                    outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
                },
                time(3),
            )
            .unwrap();
    }

    let mut restarted = Actor::restore(Store::open(&path, 4_000).unwrap(), "generation-b").unwrap();
    assert_eq!(restarted.liveness_candidates(), vec![binding()]);
    restarted
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(4),
        )
        .unwrap();
    assert_eq!(
        restarted.projection(time(4)).unwrap().slots["3"].color,
        Color::Permission
    );
    drop(restarted);
    fs::remove_file(path).unwrap();
}

#[test]
fn failed_validated_handoff_rolls_back_copies_and_keeps_old_authority() {
    let mut actor = activate_actor();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "permission.asked",
                "ses-root",
                permission_payload("per_rollback", "ses-root"),
            )),
            time(2),
        )
        .unwrap();
    let replacement = PublisherFixture::default()
        .with_source(
            "550e8400-e29b-41d4-a716-446655440020",
            "550e8400-e29b-41d4-a716-446655440021",
        )
        .event(
            1,
            "permission.replied",
            "ses-root",
            json!({"sessionID":"ses-root","requestID":"per_rollback","reply":"once"}),
        );
    actor
        .handle(Command::Publisher(replacement), time(3))
        .unwrap();

    actor.fail_next_handoff();
    assert!(actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(4),
        )
        .is_err());
    actor
        .handle(
            Command::Publisher(event(3, "session.idle", "ses-root", json!({}))),
            time(5),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(5)).unwrap().slots["3"].color,
        Color::Permission
    );
}

#[test]
fn repeated_handoffs_keep_one_semantic_and_request_copy_per_identity() {
    let path = database_path("bounded-handoffs");
    let mut actor = Actor::new(Store::open(&path, 0).unwrap(), "generation-a");
    actor
        .handle(
            Command::Publisher(event(
                1,
                "permission.asked",
                "ses-root",
                permission_payload("per_bounded", "ses-root"),
            )),
            time(0),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(1),
        )
        .unwrap();

    for index in 0..3 {
        let replacement = PublisherFixture::default()
            .with_source(format!("publisher-{index}"), format!("generation-{index}"))
            .event(1, "session.status", "ses-root", json!({"status":"busy"}));
        actor
            .handle(Command::Publisher(replacement), time(2 + index * 2))
            .unwrap();
        actor
            .handle(
                Command::Liveness {
                    binding: binding(),
                    outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
                },
                time(3 + index * 2),
            )
            .unwrap();
    }
    drop(actor);

    let db = Connection::open(&path).unwrap();
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM materialized_session", [], |row| row
            .get::<_, i64>(
            0
        ))
        .unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM semantic_request", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM event_source", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        db.query_row("SELECT COUNT(*) FROM binding", [], |row| row
            .get::<_, i64>(0))
            .unwrap(),
        4
    );
    drop(db);
    fs::remove_file(path).unwrap();
}

#[test]
fn new_generation_cannot_revive_dead_or_superseded_exact_identity() {
    for terminal in ["dead", "superseded"] {
        let mut actor = activate_actor();
        if terminal == "dead" {
            actor
                .handle(
                    Command::Liveness {
                        binding: binding(),
                        outcome: CollectorOutcome::Absent,
                    },
                    time(2),
                )
                .unwrap();
        } else {
            let conflicting = PublisherFixture::default()
                .with_source(
                    "550e8400-e29b-41d4-a716-446655440030",
                    "550e8400-e29b-41d4-a716-446655440031",
                )
                .with_session("ses-other")
                .with_processes(11, 101, 20, 200)
                .event(1, "session.status", "ses-other", json!({"status":"busy"}));
            actor
                .handle(Command::Publisher(conflicting), time(2))
                .unwrap();
            actor
                .handle(
                    Command::Liveness {
                        binding: BindingId::new(
                            "ses-other",
                            ProcessIdentity::new(BOOT_ID, 11, 101),
                            ProcessIdentity::new(BOOT_ID, 20, 200),
                        ),
                        outcome: CollectorOutcome::Live(Location::new(4, "DP-1")),
                    },
                    time(3),
                )
                .unwrap();
        }

        let revival = PublisherFixture::default()
            .with_source(
                "550e8400-e29b-41d4-a716-446655440040",
                "550e8400-e29b-41d4-a716-446655440041",
            )
            .event(1, "session.status", "ses-root", json!({"status":"idle"}));
        assert!(
            actor.handle(Command::Publisher(revival), time(4)).is_err(),
            "{terminal} exact identity must remain terminal"
        );
    }
}

#[test]
fn wall_clock_discontinuity_does_not_age_monotonic_liveness_or_confirm_semantics() {
    let mut actor = activate_actor();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status":"busy"}),
            )),
            Timestamp {
                monotonic_seconds: 2,
                unix_ms: 10_000,
            },
        )
        .unwrap();

    actor
        .handle(
            Command::Tick,
            Timestamp {
                monotonic_seconds: 3,
                unix_ms: 9_000_000_000_000,
            },
        )
        .unwrap();
    let snapshot = actor
        .projection(Timestamp {
            monotonic_seconds: 3,
            unix_ms: 9_000_000_000_000,
        })
        .unwrap();

    assert_eq!(snapshot.slots["3"].color, Color::Busy);
    assert_eq!(snapshot.generated_at_unix_ms, 9_000_000_000_000);
}

#[test]
fn event_reducer_accepts_child_first_and_later_reconnects_it_to_a_root() {
    let mut actor = activate_actor();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "permission.asked",
                "ses-child",
                permission_payload("per_child", "ses-child"),
            )),
            time(2),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(2)).unwrap().slots["3"].color,
        Color::Unknown
    );
    actor
        .handle(
            Command::Publisher(event(
                3,
                "session.created",
                "ses-child",
                session_payload("ses-child", Some("ses-root")),
            )),
            time(3),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                4,
                "session.created",
                "ses-root",
                session_payload("ses-root", None),
            )),
            time(4),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(4)).unwrap().slots["3"].color,
        Color::Permission
    );
    actor
        .handle(
            Command::Publisher(event(
                5,
                "session.deleted",
                "ses-root",
                session_payload("ses-root", None),
            )),
            time(5),
        )
        .unwrap();
    assert!(actor.projection(time(5)).unwrap().slots.is_empty());
}

#[test]
fn deleting_a_cyclic_subtree_terminates_and_preserves_unrelated_descendants() {
    let mut actor = activate_actor();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status":{"type":"busy"}}),
            )),
            time(2),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                3,
                "session.created",
                "ses-a",
                session_payload("ses-a", Some("ses-b")),
            )),
            time(3),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                4,
                "session.created",
                "ses-b",
                session_payload("ses-b", Some("ses-a")),
            )),
            time(4),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                5,
                "session.created",
                "ses-c",
                session_payload("ses-c", Some("ses-root")),
            )),
            time(5),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                6,
                "permission.asked",
                "ses-c",
                permission_payload("per_c", "ses-c"),
            )),
            time(6),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                7,
                "session.deleted",
                "ses-a",
                session_payload("ses-a", Some("ses-b")),
            )),
            time(7),
        )
        .unwrap();

    assert_eq!(
        actor.projection(time(7)).unwrap().slots["3"].color,
        Color::Permission
    );
}

#[test]
fn event_projection_reloads_only_the_affected_root_and_keeps_unrelated_slots() {
    let mut actor = activate_actor();
    let mut other_hello = publisher(
        PublisherKind::Event,
        10,
        json!({"name":"session.status","session_id":"ses-other","payload":{"sessionID":"ses-other","status":{"type":"busy"}}}),
    );
    other_hello.session_id = "ses-other".into();
    other_hello.opencode.pid = 11;
    other_hello.opencode.starttime_ticks = 101;
    other_hello.kitty.as_mut().unwrap().pid = 21;
    other_hello.kitty.as_mut().unwrap().starttime_ticks = 201;
    other_hello.publisher.id = "publisher-other".into();
    other_hello.publisher.generation = "generation-other".into();
    actor
        .handle(Command::Publisher(other_hello), time(1))
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: BindingId::new(
                    "ses-other",
                    ProcessIdentity::new(BOOT_ID, 11, 101),
                    ProcessIdentity::new(BOOT_ID, 21, 201),
                ),
                outcome: CollectorOutcome::Live(Location::new(4, "DP-1")),
            },
            time(1),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status":"busy"}),
            )),
            time(2),
        )
        .unwrap();
    let mut other_event = publisher(
        PublisherKind::Event,
        11,
        json!({"name":"session.status","session_id":"ses-other","payload":{"status":{"type":"idle"}}}),
    );
    other_event.session_id = "ses-other".into();
    other_event.opencode.pid = 11;
    other_event.opencode.starttime_ticks = 101;
    other_event.kitty.as_mut().unwrap().pid = 21;
    other_event.kitty.as_mut().unwrap().starttime_ticks = 201;
    other_event.publisher.id = "publisher-other".into();
    other_event.publisher.generation = "generation-other".into();
    actor
        .handle(Command::Publisher(other_event), time(3))
        .unwrap();
    assert_eq!(actor.projection(time(3)).unwrap().slots.len(), 2);
    actor.take_projection_trace();

    actor
        .handle(
            Command::Publisher(event(
                4,
                "session.status",
                "ses-root",
                json!({"status":"idle"}),
            )),
            time(4),
        )
        .unwrap();
    let snapshot = actor.projection(time(4)).unwrap();
    assert_eq!(snapshot.slots["3"].color, Color::Idle);
    assert_eq!(snapshot.slots["4"].color, Color::Idle);
    assert_eq!(actor.take_projection_trace(), vec!["ses-root".to_owned()]);
}

#[test]
fn detached_identity_in_shared_slot_never_blanks_other_identity_and_rank_recomputes() {
    let mut actor = activate_actor();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status":"busy"}),
            )),
            time(1),
        )
        .unwrap();

    let mut other = publisher(
        PublisherKind::Event,
        1,
        json!({"name":"session.status","session_id":"ses-other","payload":{"sessionID":"ses-other","status":{"type":"idle"}}}),
    );
    other.session_id = "ses-other".into();
    other.opencode.pid = 11;
    other.opencode.starttime_ticks = 101;
    other.kitty.as_mut().unwrap().pid = 21;
    other.kitty.as_mut().unwrap().starttime_ticks = 201;
    other.publisher.id = "publisher-other".into();
    other.publisher.generation = "generation-other".into();
    actor.handle(Command::Publisher(other), time(1)).unwrap();
    let other_binding = BindingId::new(
        "ses-other",
        ProcessIdentity::new(BOOT_ID, 11, 101),
        ProcessIdentity::new(BOOT_ID, 21, 201),
    );
    actor
        .handle(
            Command::Liveness {
                binding: other_binding,
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(2),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(2)).unwrap().slots["3"].color,
        Color::Idle
    );

    let mut detach = publisher(
        PublisherKind::Detach,
        2,
        json!({"reason":"generic_dispose"}),
    );
    detach.session_id = "ses-other".into();
    detach.opencode.pid = 11;
    detach.opencode.starttime_ticks = 101;
    detach.kitty.as_mut().unwrap().pid = 21;
    detach.kitty.as_mut().unwrap().starttime_ticks = 201;
    detach.publisher.id = "publisher-other".into();
    detach.publisher.generation = "generation-other".into();
    actor.handle(Command::Publisher(detach), time(3)).unwrap();
    actor.handle(Command::Tick, time(8)).unwrap();

    let snapshot = actor.projection(time(8)).unwrap();
    assert_eq!(snapshot.slots.len(), 1);
    assert_eq!(snapshot.slots["3"].color, Color::Busy);
}

#[test]
fn parent_update_recomputes_the_current_root_projection() {
    let mut actor = activate_actor();
    let mut other_hello = publisher(
        PublisherKind::Event,
        10,
        json!({"name":"session.status","session_id":"ses-other","payload":{"sessionID":"ses-other","status":{"type":"busy"}}}),
    );
    other_hello.session_id = "ses-other".into();
    other_hello.opencode.pid = 11;
    other_hello.opencode.starttime_ticks = 101;
    other_hello.kitty.as_mut().unwrap().pid = 21;
    other_hello.kitty.as_mut().unwrap().starttime_ticks = 201;
    other_hello.publisher.id = "publisher-other".into();
    other_hello.publisher.generation = "generation-other".into();
    other_hello.publisher.id = "publisher-other".into();
    other_hello.publisher.generation = "generation-other".into();
    actor
        .handle(Command::Publisher(other_hello), time(1))
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: BindingId::new(
                    "ses-other",
                    ProcessIdentity::new(BOOT_ID, 11, 101),
                    ProcessIdentity::new(BOOT_ID, 21, 201),
                ),
                outcome: CollectorOutcome::Live(Location::new(4, "DP-1")),
            },
            time(1),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status":"idle"}),
            )),
            time(2),
        )
        .unwrap();
    let mut other_status = publisher(
        PublisherKind::Event,
        11,
        json!({"name":"session.status","session_id":"ses-other","payload":{"status":{"type":"idle"}}}),
    );
    other_status.session_id = "ses-other".into();
    other_status.opencode.pid = 11;
    other_status.opencode.starttime_ticks = 101;
    other_status.kitty.as_mut().unwrap().pid = 21;
    other_status.kitty.as_mut().unwrap().starttime_ticks = 201;
    other_status.publisher.id = "publisher-other".into();
    other_status.publisher.generation = "generation-other".into();
    actor
        .handle(Command::Publisher(other_status), time(3))
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                4,
                "session.created",
                "ses-child",
                session_payload("ses-child", Some("ses-root")),
            )),
            time(4),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                5,
                "question.asked",
                "ses-child",
                json!({
                    "id": "que_move",
                    "sessionID": "ses-child",
                    "questions": [{
                        "question": "Continue?",
                        "header": "Continue",
                        "options": [{"label": "Yes", "description": "Continue"}]
                    }]
                }),
            )),
            time(5),
        )
        .unwrap();
    actor.projection(time(5)).unwrap();
    actor.take_projection_trace();
    actor
        .handle(
            Command::Publisher(event(
                6,
                "session.updated",
                "ses-child",
                session_payload("ses-child", Some("ses-other")),
            )),
            time(6),
        )
        .unwrap();
    let snapshot = actor.projection(time(6)).unwrap();
    assert_eq!(snapshot.slots["3"].color, Color::Idle);
    assert_eq!(snapshot.slots["4"].color, Color::Idle);
    assert_eq!(actor.take_projection_trace(), vec!["ses-root".to_owned()]);
}

#[test]
fn malformed_event_does_not_advance_sequence_or_partially_mutate_state() {
    let mut actor = activate_actor();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status": "busy"}),
            )),
            time(2),
        )
        .unwrap();
    let before = actor.projection(time(2)).unwrap();
    for payload in [
        json!({}),
        json!({"status": null}),
        json!({"status": 42}),
        json!({"status": "unknown"}),
        json!({"status": []}),
        json!({"status": {}}),
        json!([]),
    ] {
        assert!(matches!(
            actor.handle(
                Command::Publisher(event(3, "session.status", "ses-root", payload)),
                time(3),
            ),
            Err(session_reconciler::actor::ActorError::InvalidMessage(_))
        ));
        assert_eq!(actor.projection(time(3)).unwrap().slots, before.slots);
        assert_eq!(actor.persisted_revision().unwrap(), before.revision);
    }
    actor
        .handle(
            Command::Publisher(event(
                3,
                "session.status",
                "ses-root",
                json!({"status": "idle"}),
            )),
            time(4),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(4)).unwrap().slots["3"].color,
        Color::Idle
    );
}

#[test]
fn failed_event_commit_leaves_sequence_and_projection_retryable() {
    let mut actor = activate_actor();
    actor.fail_next_event_reduction();
    assert!(matches!(
        actor.handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status":"busy"})
            )),
            time(2),
        ),
        Err(session_reconciler::actor::ActorError::Store(_))
    ));
    assert_eq!(
        actor.projection(time(2)).unwrap().slots["3"].color,
        Color::Unknown
    );
    actor
        .handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status":"busy"}),
            )),
            time(3),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(3)).unwrap().slots["3"].color,
        Color::Busy
    );
}

#[test]
fn detach_and_legacy_goodbye_keep_exact_grace_then_tick_hides_without_killing() {
    let detach_at_unix_ms = 3_000;
    let deadline_unix_ms = detach_at_unix_ms + DETACH_GRACE_MS;
    for (kind, payload) in [
        (PublisherKind::Detach, json!({"reason":"generic_dispose"})),
        (PublisherKind::Goodbye, json!({"disable_restore":true})),
    ] {
        let mut actor = activate_actor();
        actor
            .handle(
                Command::Publisher(event(
                    2,
                    "session.status",
                    "ses-root",
                    json!({"status": "busy"}),
                )),
                time(2),
            )
            .unwrap();
        actor
            .handle(
                Command::Publisher(publisher(kind.clone(), 3, payload)),
                time(3),
            )
            .unwrap();
        assert_eq!(
            actor
                .projection(Timestamp {
                    monotonic_seconds: 7,
                    unix_ms: deadline_unix_ms - 1
                })
                .unwrap()
                .slots["3"]
                .color,
            Color::Busy
        );
        if kind == PublisherKind::Goodbye {
            actor
                .handle(
                    Command::Tick,
                    Timestamp {
                        monotonic_seconds: 8,
                        unix_ms: deadline_unix_ms,
                    },
                )
                .unwrap();
        }
        assert!(actor
            .projection(Timestamp {
                monotonic_seconds: 8,
                unix_ms: deadline_unix_ms
            })
            .unwrap()
            .slots
            .is_empty());
        assert_eq!(actor.liveness_candidates(), vec![binding()]);
    }
}

#[test]
fn detached_absence_and_timeout_persist_bounded_death_evidence() {
    for (name, command, now, expected_at, expected_reason) in [
        (
            "detached-absent",
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Absent,
            },
            time(4),
            4_000,
            "collector_absent",
        ),
        (
            "detached-timeout",
            Command::Tick,
            time(31),
            31_000,
            "liveness_timeout",
        ),
    ] {
        let path = database_path(name);
        let mut actor = Actor::new(Store::open(&path, 0).unwrap(), "generation-a");
        actor
            .handle(
                Command::Publisher(event(
                    1,
                    "session.status",
                    "ses-root",
                    json!({"status":"busy"}),
                )),
                time(0),
            )
            .unwrap();
        actor
            .handle(
                Command::Liveness {
                    binding: binding(),
                    outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
                },
                time(1),
            )
            .unwrap();
        actor
            .handle(
                Command::Publisher(publisher(
                    PublisherKind::Detach,
                    2,
                    json!({"reason":"generic_dispose"}),
                )),
                time(3),
            )
            .unwrap();
        actor.handle(command, now).unwrap();
        drop(actor);

        let evidence = Connection::open(&path)
            .unwrap()
            .query_row(
                "SELECT state,dead_at_unix_ms,dead_reason,detach_reason FROM binding",
                [],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        row.get::<_, i64>(1)?,
                        row.get::<_, String>(2)?,
                        row.get::<_, String>(3)?,
                    ))
                },
            )
            .unwrap();
        assert_eq!(
            evidence,
            (
                "dead".into(),
                expected_at,
                expected_reason.into(),
                "generic_dispose".into()
            )
        );
        fs::remove_file(path).unwrap();
    }
}

#[test]
fn restart_revalidates_detached_liveness_and_respects_persisted_grace_deadline() {
    let deadline_unix_ms = 3_000 + DETACH_GRACE_MS;
    for (name, now_ms, visible) in [
        ("restart-detached-grace", deadline_unix_ms - 1, true),
        ("restart-detached-expired", deadline_unix_ms, false),
        ("restart-detached-clock-backward", 1_000, true),
    ] {
        let path = database_path(name);
        {
            let mut actor = Actor::new(Store::open(&path, 0).unwrap(), "generation-a");
            actor
                .handle(
                    Command::Publisher(event(
                        1,
                        "session.status",
                        "ses-root",
                        json!({"status":"idle"}),
                    )),
                    time(0),
                )
                .unwrap();
            actor
                .handle(
                    Command::Liveness {
                        binding: binding(),
                        outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
                    },
                    time(1),
                )
                .unwrap();
            actor
                .handle(
                    Command::Publisher(publisher(
                        PublisherKind::Detach,
                        2,
                        json!({"reason":"generic_dispose"}),
                    )),
                    time(3),
                )
                .unwrap();
        }

        let now = Timestamp {
            monotonic_seconds: 1,
            unix_ms: now_ms,
        };
        let mut restarted =
            Actor::restore(Store::open(&path, now_ms).unwrap(), "generation-b").unwrap();
        assert_eq!(restarted.liveness_candidates(), vec![binding()]);
        restarted
            .handle(
                Command::Liveness {
                    binding: binding(),
                    outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
                },
                now,
            )
            .unwrap();
        assert_eq!(
            restarted.projection(now).unwrap().slots.contains_key("3"),
            visible
        );
        drop(restarted);
        fs::remove_file(path).unwrap();
    }
}

#[test]
fn restart_keeps_persisted_event_facts_hidden_until_a_new_event_arrives() {
    let path = database_path("event-restart");
    {
        let mut actor = Actor::new(Store::open(&path, 0).unwrap(), "generation-a");
        actor
            .handle(
                Command::Publisher(event(
                    1,
                    "session.status",
                    "ses-root",
                    json!({"status":"busy"}),
                )),
                time(0),
            )
            .unwrap();
        actor
            .handle(
                Command::Liveness {
                    binding: binding(),
                    outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
                },
                time(1),
            )
            .unwrap();
        actor
            .handle(
                Command::Publisher(event(
                    2,
                    "session.status",
                    "ses-root",
                    json!({"status": "busy"}),
                )),
                time(2),
            )
            .unwrap();
    }
    let mut actor = Actor::restore(Store::open(&path, 3_000).unwrap(), "generation-b").unwrap();
    assert!(actor.projection(time(3)).unwrap().slots.is_empty());
    actor
        .handle(
            Command::Publisher(event(
                3,
                "session.status",
                "ses-root",
                json!({"status":"busy"}),
            )),
            time(4),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(5),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(5)).unwrap().slots["3"].color,
        Color::Busy
    );
    actor
        .handle(
            Command::Publisher(event(
                4,
                "session.status",
                "ses-root",
                json!({"status": "busy"}),
            )),
            time(6),
        )
        .unwrap();
    assert_eq!(
        actor.projection(time(6)).unwrap().slots["3"].color,
        Color::Busy
    );
    fs::remove_file(path).unwrap();
}

#[test]
fn hello_is_not_active_or_projectable_until_a_collector_validates_its_binding() {
    let mut actor = Actor::new(Store::in_memory(0).unwrap(), "generation-a");

    actor
        .handle(
            Command::Publisher(publisher(PublisherKind::Hello, 1, json!({}))),
            time(0),
        )
        .unwrap();

    assert!(actor.physically_active_bindings().is_empty());
    assert!(actor.projection(time(0)).unwrap().slots.is_empty());
}

#[test]
fn absent_or_transient_association_validation_keeps_publisher_semantics_hidden() {
    for (outcome, second_event_is_accepted) in [
        (CollectorOutcome::Absent, true),
        (CollectorOutcome::TransientError, false),
    ] {
        let mut actor = Actor::new(Store::in_memory(0).unwrap(), "generation-a");
        actor
            .handle(
                Command::Publisher(event(
                    1,
                    "session.status",
                    "ses-root",
                    json!({"status":"busy"}),
                )),
                time(0),
            )
            .unwrap();
        actor
            .handle(
                Command::Liveness {
                    binding: binding(),
                    outcome,
                },
                time(1),
            )
            .unwrap();

        let result = actor.handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status": "idle"}),
            )),
            time(1),
        );

        assert_eq!(result.is_ok(), second_event_is_accepted);
        assert!(actor.physically_active_bindings().is_empty());
        assert!(actor.projection(time(1)).unwrap().slots.is_empty());
    }
}

#[test]
fn restart_revalidates_the_durable_association_before_rebuilding_its_projection() {
    let path = database_path("restart-valid");
    persist_active_binding(&path);

    let mut restarted = Actor::restore(Store::open(&path, 2_000).unwrap(), "generation-b").unwrap();

    assert!(restarted.physically_active_bindings().is_empty());
    assert!(restarted.projection(time(2)).unwrap().slots.is_empty());
    restarted
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(2),
        )
        .unwrap();
    restarted
        .handle(
            Command::Publisher(event(
                3,
                "session.status",
                "ses-root",
                json!({"status": "idle"}),
            )),
            time(2),
        )
        .unwrap();

    assert_eq!(
        restarted.projection(time(2)).unwrap().slots,
        std::collections::BTreeMap::from([(
            "3".into(),
            Slot {
                color: Color::Idle,
                degraded: false,
            },
        )])
    );
    drop(restarted);
    fs::remove_file(path).unwrap();
}

#[test]
fn restart_marks_a_definitively_missing_durable_association_dead_without_projecting_it() {
    let path = database_path("restart-absent");
    persist_active_binding(&path);
    let mut restarted = Actor::restore(Store::open(&path, 2_000).unwrap(), "generation-b").unwrap();

    restarted
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Absent,
            },
            time(2),
        )
        .unwrap();

    assert!(restarted.physically_active_bindings().is_empty());
    assert!(restarted.projection(time(2)).unwrap().slots.is_empty());
    drop(restarted);
    assert!(Store::open(&path, 2_000)
        .unwrap()
        .recoverable_liveness_associations()
        .unwrap()
        .is_empty());
    fs::remove_file(path).unwrap();
}

#[test]
fn accepted_event_metadata_and_validated_location_are_durable_for_daemon_queries() {
    let mut actor = Actor::new(Store::in_memory(0).unwrap(), "generation-a");
    actor
        .handle(
            Command::Publisher(event(
                1,
                "session.status",
                "ses-root",
                json!({"status":"busy"}),
            )),
            time(0),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(13, "DP-1")),
            },
            time(1),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "session.created",
                "ses-root",
                session_payload("ses-root", None),
            )),
            time(1),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                3,
                "session.status",
                "ses-root",
                json!({"status": "idle"}),
            )),
            time(1),
        )
        .unwrap();

    let rows = actor.list_priority(None, None).unwrap();

    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0].session_id, "ses-root");
    assert_eq!(rows[0].title, "ses-root");
    assert_eq!(rows[0].workspace, Some(13));
    assert_eq!(rows[0].effective_state, Some(EffectiveState::Idle));
}

#[test]
fn definitive_liveness_loss_removes_the_durable_live_query_row_and_projection() {
    let mut actor = Actor::new(Store::in_memory(0).unwrap(), "generation-a");
    actor
        .handle(
            Command::Publisher(event(
                1,
                "session.status",
                "ses-root",
                json!({"status":"busy"}),
            )),
            time(0),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(1),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status": "busy"}),
            )),
            time(1),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Absent,
            },
            time(2),
        )
        .unwrap();

    assert!(actor.list_priority(None, None).unwrap().is_empty());
    assert!(actor.projection(time(2)).unwrap().slots.is_empty());
}

#[test]
fn projection_revision_changes_only_for_material_slots_and_survives_timestamp_only_publications() {
    let mut actor = Actor::new(Store::in_memory(0).unwrap(), "generation-a");
    actor
        .handle(
            Command::Publisher(event(
                1,
                "session.status",
                "ses-root",
                json!({"status":"busy"}),
            )),
            time(0),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(1),
        )
        .unwrap();
    actor
        .handle(
            Command::Publisher(event(
                2,
                "session.status",
                "ses-root",
                json!({"status": "busy"}),
            )),
            time(1),
        )
        .unwrap();

    let first = actor.projection(time(1)).unwrap();
    let timestamp_only = actor.projection(time(2)).unwrap();
    actor.handle(Command::Tick, time(31)).unwrap();
    let removed = actor.projection(time(31)).unwrap();

    assert_eq!(first.revision, 1);
    assert_eq!(timestamp_only.revision, 1);
    assert_eq!(timestamp_only.generated_at_unix_ms, 2_000);
    assert_eq!(removed.revision, 2);
    assert!(removed.slots.is_empty());
    assert_eq!(actor.persisted_revision().unwrap(), 2);
}

struct RecordingTitleResolver {
    expected_ids: BTreeSet<String>,
    titles: BTreeMap<String, String>,
    calls: Arc<AtomicUsize>,
}

impl SessionTitleResolver for RecordingTitleResolver {
    fn resolve(
        &self,
        session_ids: &BTreeSet<String>,
    ) -> Result<BTreeMap<String, String>, session_reconciler::actor::TitleResolutionError> {
        assert_eq!(session_ids, &self.expected_ids);
        self.calls.fetch_add(1, Ordering::Relaxed);
        Ok(self.titles.clone())
    }
}

struct DetailTitleResolver {
    calls: Arc<AtomicUsize>,
}

impl SessionTitleResolver for DetailTitleResolver {
    fn resolve(
        &self,
        session_ids: &BTreeSet<String>,
    ) -> Result<BTreeMap<String, String>, session_reconciler::actor::TitleResolutionError> {
        assert_eq!(session_ids.len(), 1);
        self.calls.fetch_add(1, Ordering::Relaxed);
        if session_ids.contains("ses-root") {
            Ok(BTreeMap::from([(
                "ses-root".to_owned(),
                "Authoritative source title".to_owned(),
            )]))
        } else {
            Ok(BTreeMap::new())
        }
    }
}

struct FailingTitleResolver;

impl SessionTitleResolver for FailingTitleResolver {
    fn resolve(
        &self,
        _: &BTreeSet<String>,
    ) -> Result<BTreeMap<String, String>, session_reconciler::actor::TitleResolutionError> {
        Err(session_reconciler::actor::TitleResolutionError::Unavailable)
    }
}

fn title_source_unavailable_reply(actor: &mut Actor, operation: RpcOperation) -> ReplyEnvelope {
    let (reply_sender, reply_receiver) = std::sync::mpsc::channel();
    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: REQUEST_ID.into(),
                operation,
                reply: reply_sender,
            },
            time(1),
        )
        .unwrap();
    reply_receiver.recv().unwrap()
}

fn assert_title_source_unavailable(reply: ReplyEnvelope) {
    assert!(!reply.ok);
    assert_eq!(reply.data, json!({}));
    assert_eq!(
        reply.error,
        Some(session_reconciler::rpc::ReplyError {
            code: "TITLE_SOURCE_UNAVAILABLE".into(),
            message: "OpenCode title source is unavailable".into(),
        })
    );
}

#[test]
fn title_source_failure_rejects_nonpaged_and_mutation_title_responses() {
    let mut store = Store::in_memory(0).unwrap();
    store.ensure_session("ses-root", 0).unwrap();
    store
        .refresh_display_metadata(
            "ses-root",
            session_reconciler::store::DisplayMetadata {
                title: Some("Local cached title"),
                ..Default::default()
            },
            0,
        )
        .unwrap();
    let mut actor = Actor::new_with_title_resolver(store, "generation-a", FailingTitleResolver);

    assert_title_source_unavailable(title_source_unavailable_reply(
        &mut actor,
        RpcOperation::List { project: None },
    ));
    assert_title_source_unavailable(title_source_unavailable_reply(
        &mut actor,
        RpcOperation::SetStatus {
            session_id: "ses-root".into(),
            status: IntentStatus::Reopen,
        },
    ));
}

#[test]
fn title_source_failure_rejects_restore_candidates_without_local_fallback() {
    let mut actor = Actor::new_with_title_resolver(
        Store::in_memory(0).unwrap(),
        "generation-a",
        FailingTitleResolver,
    );
    let fixture = PublisherFixture::default();
    actor
        .handle(
            Command::Publisher(fixture.event(
                1,
                "session.created",
                "ses-root",
                session_payload("ses-root", None),
            )),
            time(0),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: fixture.binding(),
                outcome: CollectorOutcome::Live(Location::new(3, "DP-1")),
            },
            time(1),
        )
        .unwrap();
    actor
        .handle(
            Command::Liveness {
                binding: fixture.binding(),
                outcome: CollectorOutcome::Absent,
            },
            time(2),
        )
        .unwrap();

    assert_title_source_unavailable(title_source_unavailable_reply(
        &mut actor,
        RpcOperation::RestoreCandidates {},
    ));
}

#[test]
fn list_rpc_returns_the_source_title_without_mutating_the_durable_local_title() {
    let path = database_path("rpc-source-title");
    let mut store = Store::open(&path, 0).unwrap();
    store.ensure_session("ses-root", 0).unwrap();
    store
        .refresh_display_metadata(
            "ses-root",
            session_reconciler::store::DisplayMetadata {
                title: Some("Local cached title"),
                ..Default::default()
            },
            0,
        )
        .unwrap();
    store.ensure_session("ses-missing", 0).unwrap();
    store
        .refresh_display_metadata(
            "ses-missing",
            session_reconciler::store::DisplayMetadata {
                title: Some("Another local cached title"),
                ..Default::default()
            },
            0,
        )
        .unwrap();
    let calls = Arc::new(AtomicUsize::new(0));
    let mut actor = Actor::new_with_title_resolver(
        store,
        "generation-a",
        RecordingTitleResolver {
            expected_ids: BTreeSet::from(["ses-root".to_owned(), "ses-missing".to_owned()]),
            titles: BTreeMap::from([(
                "ses-root".to_owned(),
                "Authoritative source title".to_owned(),
            )]),
            calls: Arc::clone(&calls),
        },
    );
    let (reply_sender, reply_receiver) = std::sync::mpsc::channel();

    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: REQUEST_ID.into(),
                operation: RpcOperation::List { project: None },
                reply: reply_sender,
            },
            time(1),
        )
        .unwrap();

    let reply = reply_receiver.recv().unwrap();
    let rows = reply.data.as_array().unwrap();
    assert_eq!(
        rows.iter()
            .find(|row| row["session_id"] == "ses-root")
            .unwrap()["title"],
        "Authoritative source title"
    );
    assert_eq!(
        rows.iter()
            .find(|row| row["session_id"] == "ses-missing")
            .unwrap()["title"],
        ""
    );
    assert_eq!(
        Store::open(&path, 1_000)
            .unwrap()
            .list(None)
            .unwrap()
            .into_iter()
            .find(|row| row.session_id == "ses-root")
            .unwrap()
            .title,
        "Local cached title"
    );
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    drop(actor);
    fs::remove_file(path).unwrap();
}

#[test]
fn match_prefix_rpc_resolves_titles_in_one_batch_without_mutating_local_titles() {
    let path = database_path("match-prefix-source-title");
    let mut store = Store::open(&path, 0).unwrap();
    for (session_id, title) in [
        ("ses-root", "Local cached title"),
        ("ses-missing", "Another local cached title"),
    ] {
        store.ensure_session(session_id, 0).unwrap();
        store
            .refresh_display_metadata(
                session_id,
                session_reconciler::store::DisplayMetadata {
                    title: Some(title),
                    ..Default::default()
                },
                0,
            )
            .unwrap();
    }
    let calls = Arc::new(AtomicUsize::new(0));
    let mut actor = Actor::new_with_title_resolver(
        store,
        "generation-a",
        RecordingTitleResolver {
            expected_ids: BTreeSet::from(["ses-root".to_owned(), "ses-missing".to_owned()]),
            titles: BTreeMap::from([(
                "ses-root".to_owned(),
                "Authoritative source title".to_owned(),
            )]),
            calls: Arc::clone(&calls),
        },
    );
    let (reply_sender, reply_receiver) = std::sync::mpsc::channel();

    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: REQUEST_ID.into(),
                operation: RpcOperation::MatchPrefix {
                    prefix: "ses-".into(),
                },
                reply: reply_sender,
            },
            time(1),
        )
        .unwrap();

    let reply = reply_receiver.recv().unwrap();
    let rows = reply.data.as_array().unwrap();
    assert_eq!(
        rows.iter()
            .find(|row| row["session_id"] == "ses-root")
            .unwrap()["title"],
        "Authoritative source title"
    );
    assert_eq!(
        rows.iter()
            .find(|row| row["session_id"] == "ses-missing")
            .unwrap()["title"],
        ""
    );
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert_eq!(
        Store::open(&path, 1_000)
            .unwrap()
            .session_detail("ses-root")
            .unwrap()
            .title,
        "Local cached title"
    );
    drop(actor);
    fs::remove_file(path).unwrap();
}

#[test]
fn list_priority_rpc_resolves_titles_in_one_batch_without_mutating_local_titles() {
    let path = database_path("list-priority-source-title");
    let calls = Arc::new(AtomicUsize::new(0));
    let mut actor = Actor::new_with_title_resolver(
        Store::open(&path, 0).unwrap(),
        "generation-a",
        RecordingTitleResolver {
            expected_ids: BTreeSet::from(["ses-root".to_owned(), "ses-missing".to_owned()]),
            titles: BTreeMap::from([(
                "ses-root".to_owned(),
                "Authoritative source title".to_owned(),
            )]),
            calls: Arc::clone(&calls),
        },
    );
    let missing = PublisherFixture::default()
        .with_source("missing-publisher", "missing-generation")
        .with_session("ses-missing")
        .with_processes(11, 101, 21, 201);
    for (fixture, session_id, location) in [
        (
            PublisherFixture::default(),
            "ses-root",
            Location::new(3, "DP-1"),
        ),
        (missing.clone(), "ses-missing", Location::new(4, "DP-1")),
    ] {
        actor
            .handle(
                Command::Publisher(fixture.event(
                    1,
                    "session.created",
                    session_id,
                    session_payload(session_id, None),
                )),
                time(0),
            )
            .unwrap();
        actor
            .handle(
                Command::Liveness {
                    binding: fixture.binding(),
                    outcome: CollectorOutcome::Live(location),
                },
                time(1),
            )
            .unwrap();
    }
    let (reply_sender, reply_receiver) = std::sync::mpsc::channel();

    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: REQUEST_ID.into(),
                operation: RpcOperation::ListPriority {
                    project: None,
                    cwd: None,
                },
                reply: reply_sender,
            },
            time(2),
        )
        .unwrap();

    let reply = reply_receiver.recv().unwrap();
    let rows = reply.data.as_array().unwrap();
    assert_eq!(
        rows.iter()
            .find(|row| row["session_id"] == "ses-root")
            .unwrap()["title"],
        "Authoritative source title"
    );
    assert_eq!(
        rows.iter()
            .find(|row| row["session_id"] == "ses-missing")
            .unwrap()["title"],
        ""
    );
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert_eq!(
        Store::open(&path, 2_000)
            .unwrap()
            .list_priority(None, None)
            .unwrap()
            .into_iter()
            .find(|row| row.session_id == "ses-root")
            .unwrap()
            .title,
        "ses-root"
    );
    drop(actor);
    fs::remove_file(path).unwrap();
}

#[test]
fn session_detail_rpc_resolves_titles_in_one_batch_without_mutating_local_titles() {
    let path = database_path("session-detail-source-title");
    let mut store = Store::open(&path, 0).unwrap();
    for (session_id, title) in [
        ("ses-root", "Local cached title"),
        ("ses-missing", "Another local cached title"),
    ] {
        store.ensure_session(session_id, 0).unwrap();
        store
            .refresh_display_metadata(
                session_id,
                session_reconciler::store::DisplayMetadata {
                    title: Some(title),
                    ..Default::default()
                },
                0,
            )
            .unwrap();
    }
    let calls = Arc::new(AtomicUsize::new(0));
    let mut actor = Actor::new_with_title_resolver(
        store,
        "generation-a",
        DetailTitleResolver {
            calls: Arc::clone(&calls),
        },
    );

    for (session_id, expected_title) in [
        ("ses-root", "Authoritative source title"),
        ("ses-missing", ""),
    ] {
        let (reply_sender, reply_receiver) = std::sync::mpsc::channel();
        actor
            .handle(
                Command::Rpc {
                    allow_source_pending: None,
                    allow_stale_activity: None,
                    request_id: REQUEST_ID.into(),
                    operation: RpcOperation::SessionDetail {
                        session_id: session_id.into(),
                    },
                    reply: reply_sender,
                },
                time(1),
            )
            .unwrap();
        assert_eq!(reply_receiver.recv().unwrap().data["title"], expected_title);
    }

    assert_eq!(calls.load(Ordering::Relaxed), 2);
    assert_eq!(
        Store::open(&path, 1_000)
            .unwrap()
            .session_detail("ses-root")
            .unwrap()
            .title,
        "Local cached title"
    );
    drop(actor);
    fs::remove_file(path).unwrap();
}

#[test]
fn restore_candidates_rpc_resolves_titles_in_one_batch_without_mutating_local_titles() {
    let path = database_path("restore-candidates-source-title");
    let calls = Arc::new(AtomicUsize::new(0));
    let mut actor = Actor::new_with_title_resolver(
        Store::open(&path, 0).unwrap(),
        "generation-a",
        RecordingTitleResolver {
            expected_ids: BTreeSet::from(["ses-root".to_owned(), "ses-missing".to_owned()]),
            titles: BTreeMap::from([(
                "ses-root".to_owned(),
                "Authoritative source title".to_owned(),
            )]),
            calls: Arc::clone(&calls),
        },
    );
    let missing = PublisherFixture::default()
        .with_source("missing-publisher", "missing-generation")
        .with_session("ses-missing")
        .with_processes(11, 101, 21, 201);
    for (fixture, session_id, location) in [
        (
            PublisherFixture::default(),
            "ses-root",
            Location::new(3, "DP-1"),
        ),
        (missing, "ses-missing", Location::new(4, "DP-1")),
    ] {
        actor
            .handle(
                Command::Publisher(fixture.event(
                    1,
                    "session.created",
                    session_id,
                    session_payload(session_id, None),
                )),
                time(0),
            )
            .unwrap();
        actor
            .handle(
                Command::Liveness {
                    binding: fixture.binding(),
                    outcome: CollectorOutcome::Live(location),
                },
                time(1),
            )
            .unwrap();
        actor
            .handle(
                Command::Liveness {
                    binding: fixture.binding(),
                    outcome: CollectorOutcome::Absent,
                },
                time(2),
            )
            .unwrap();
    }
    let (reply_sender, reply_receiver) = std::sync::mpsc::channel();

    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: REQUEST_ID.into(),
                operation: RpcOperation::RestoreCandidates {},
                reply: reply_sender,
            },
            time(3),
        )
        .unwrap();

    let reply = reply_receiver.recv().unwrap();
    let rows = reply.data.as_array().unwrap();
    assert_eq!(
        rows.iter()
            .find(|row| row["session_id"] == "ses-root")
            .unwrap()["title"],
        "Authoritative source title"
    );
    assert_eq!(
        rows.iter()
            .find(|row| row["session_id"] == "ses-missing")
            .unwrap()["title"],
        ""
    );
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert_eq!(
        Store::open(&path, 3_000)
            .unwrap()
            .restore_candidates()
            .unwrap()
            .into_iter()
            .find(|row| row.session_id == "ses-root")
            .unwrap()
            .title,
        "ses-root"
    );
    drop(actor);
    fs::remove_file(path).unwrap();
}

#[test]
fn set_status_rpc_resolves_titles_in_one_batch_without_mutating_local_titles() {
    let path = database_path("set-status-source-title");
    let mut store = Store::open(&path, 0).unwrap();
    for (session_id, title) in [
        ("ses-root", "Local cached title"),
        ("ses-missing", "Another local cached title"),
    ] {
        store.ensure_session(session_id, 0).unwrap();
        store
            .refresh_display_metadata(
                session_id,
                session_reconciler::store::DisplayMetadata {
                    title: Some(title),
                    ..Default::default()
                },
                0,
            )
            .unwrap();
    }
    let calls = Arc::new(AtomicUsize::new(0));
    let mut actor = Actor::new_with_title_resolver(
        store,
        "generation-a",
        DetailTitleResolver {
            calls: Arc::clone(&calls),
        },
    );

    for (session_id, expected_title) in [
        ("ses-root", "Authoritative source title"),
        ("ses-missing", ""),
    ] {
        let (reply_sender, reply_receiver) = std::sync::mpsc::channel();
        actor
            .handle(
                Command::Rpc {
                    allow_source_pending: None,
                    allow_stale_activity: None,
                    request_id: REQUEST_ID.into(),
                    operation: RpcOperation::SetStatus {
                        session_id: session_id.into(),
                        status: IntentStatus::Reopen,
                    },
                    reply: reply_sender,
                },
                time(1),
            )
            .unwrap();
        assert_eq!(reply_receiver.recv().unwrap().data["title"], expected_title);
    }

    assert_eq!(calls.load(Ordering::Relaxed), 2);
    assert_eq!(
        Store::open(&path, 1_000)
            .unwrap()
            .session_detail("ses-root")
            .unwrap()
            .title,
        "Local cached title"
    );
    drop(actor);
    fs::remove_file(path).unwrap();
}

#[test]
fn set_priority_rpc_resolves_titles_in_one_batch_without_mutating_local_titles() {
    let path = database_path("set-priority-source-title");
    let mut store = Store::open(&path, 0).unwrap();
    for (session_id, title) in [
        ("ses-root", "Local cached title"),
        ("ses-missing", "Another local cached title"),
    ] {
        store.ensure_session(session_id, 0).unwrap();
        store
            .refresh_display_metadata(
                session_id,
                session_reconciler::store::DisplayMetadata {
                    title: Some(title),
                    ..Default::default()
                },
                0,
            )
            .unwrap();
    }
    let calls = Arc::new(AtomicUsize::new(0));
    let mut actor = Actor::new_with_title_resolver(
        store,
        "generation-a",
        DetailTitleResolver {
            calls: Arc::clone(&calls),
        },
    );

    for (session_id, expected_title, priority) in [
        ("ses-root", "Authoritative source title", 1),
        ("ses-missing", "", 2),
    ] {
        let (reply_sender, reply_receiver) = std::sync::mpsc::channel();
        actor
            .handle(
                Command::Rpc {
                    allow_source_pending: None,
                    allow_stale_activity: None,
                    request_id: REQUEST_ID.into(),
                    operation: RpcOperation::SetPriority {
                        session_id: session_id.into(),
                        priority,
                    },
                    reply: reply_sender,
                },
                time(1),
            )
            .unwrap();
        assert_eq!(reply_receiver.recv().unwrap().data["title"], expected_title);
    }

    assert_eq!(calls.load(Ordering::Relaxed), 2);
    assert_eq!(
        Store::open(&path, 1_000)
            .unwrap()
            .session_detail("ses-root")
            .unwrap()
            .title,
        "Local cached title"
    );
    drop(actor);
    fs::remove_file(path).unwrap();
}

#[test]
fn swap_priority_rpc_resolves_titles_in_one_batch_without_mutating_local_titles() {
    let path = database_path("swap-priority-source-title");
    let mut store = Store::open(&path, 0).unwrap();
    for (session_id, title, priority) in [
        ("ses-root", "Local cached title", 1),
        ("ses-missing", "Another local cached title", 2),
    ] {
        store.ensure_session(session_id, 0).unwrap();
        store
            .refresh_display_metadata(
                session_id,
                session_reconciler::store::DisplayMetadata {
                    title: Some(title),
                    ..Default::default()
                },
                0,
            )
            .unwrap();
        store.set_priority(session_id, priority, 0).unwrap();
    }
    let calls = Arc::new(AtomicUsize::new(0));
    let mut actor = Actor::new_with_title_resolver(
        store,
        "generation-a",
        RecordingTitleResolver {
            expected_ids: BTreeSet::from(["ses-root".to_owned(), "ses-missing".to_owned()]),
            titles: BTreeMap::from([(
                "ses-root".to_owned(),
                "Authoritative source title".to_owned(),
            )]),
            calls: Arc::clone(&calls),
        },
    );
    let (reply_sender, reply_receiver) = std::sync::mpsc::channel();

    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: REQUEST_ID.into(),
                operation: RpcOperation::SwapPriority {
                    first: PriorityExpectation {
                        session_id: "ses-root".into(),
                        expected_priority: 1,
                    },
                    second: PriorityExpectation {
                        session_id: "ses-missing".into(),
                        expected_priority: 2,
                    },
                },
                reply: reply_sender,
            },
            time(1),
        )
        .unwrap();

    let reply = reply_receiver.recv().unwrap();
    let rows = reply.data.as_array().unwrap();
    assert_eq!(
        rows.iter()
            .find(|row| row["session_id"] == "ses-root")
            .unwrap()["title"],
        "Authoritative source title"
    );
    assert_eq!(
        rows.iter()
            .find(|row| row["session_id"] == "ses-missing")
            .unwrap()["title"],
        ""
    );
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    assert_eq!(
        Store::open(&path, 1_000)
            .unwrap()
            .session_detail("ses-root")
            .unwrap()
            .title,
        "Local cached title"
    );
    drop(actor);
    fs::remove_file(path).unwrap();
}

#[test]
fn default_constructor_list_rpc_preserves_the_local_title() {
    let mut store = Store::in_memory(0).unwrap();
    store.ensure_session("ses-root", 0).unwrap();
    store
        .refresh_display_metadata(
            "ses-root",
            session_reconciler::store::DisplayMetadata {
                title: Some("Local cached title"),
                ..Default::default()
            },
            0,
        )
        .unwrap();
    let mut actor = Actor::new(store, "generation-a");
    let (reply_sender, reply_receiver) = std::sync::mpsc::channel();

    actor
        .handle(
            Command::Rpc {
                allow_source_pending: None,
                allow_stale_activity: None,
                request_id: REQUEST_ID.into(),
                operation: RpcOperation::List { project: None },
                reply: reply_sender,
            },
            time(1),
        )
        .unwrap();

    assert_eq!(
        reply_receiver.recv().unwrap().data[0]["title"],
        "Local cached title"
    );
}
