use session_reconciler::{paging, projection, rpc};

use projection::{
    ProjectionError as Error, ProjectionPage, ProjectionPoll as Poll,
    ProjectionRegistry as Registry, SourceJob,
};
use rpc::{IntentStatus, ReplyEnvelope, SessionRow};
use serde_json::json;
use std::{collections::BTreeSet, sync::atomic::Ordering};
use uuid::{Uuid, Version};

const REQUEST_ID: &str = "00000000-0000-4000-8000-000000000001";

fn row(id: &str) -> SessionRow {
    SessionRow {
        session_id: id.into(),
        project: "/project".into(),
        cwd: "/project".into(),
        title: "  Original title  ".into(),
        branch: None,
        cost: 0.0,
        status: IntentStatus::Open,
        priority: 1,
        profile: "personal".into(),
        created_at_unix_ms: 1,
        updated_at_unix_ms: 2,
        last_activity_at_unix_ms: None,
        effective_state: None,
        workspace: None,
    }
}

fn rows_with_bytes(bytes: usize) -> Vec<SessionRow> {
    let mut rows = vec![row("s")];
    rows[0].title = "\"\n\\".into();
    let base = serde_json::to_vec(&rows).unwrap().len();
    rows[0].title.push_str(&"x".repeat(bytes - base));
    assert_eq!(serde_json::to_vec(&rows).unwrap().len(), bytes);
    rows
}

fn start(reg: &mut Registry, rows: Vec<SessionRow>, now: u64) -> SourceJob {
    let ticket = reg.reserve(now).unwrap();
    reg.attach(&ticket, rows, None, REQUEST_ID.into()).unwrap()
}

fn reply() -> ReplyEnvelope {
    ReplyEnvelope::accepted(REQUEST_ID, json!([]))
}

#[test]
fn four_unattached_reservations_exhaust_admission_with_opaque_v4_tickets() {
    let mut reg = Registry::new();
    let tickets: BTreeSet<_> = (0..4).map(|_| reg.reserve(0).unwrap()).collect();
    assert_eq!(tickets.len(), 4);
    for ticket in tickets {
        assert_eq!(ticket.len(), 36);
        assert_eq!(
            Uuid::parse_str(&ticket).unwrap().get_version(),
            Some(Version::Random)
        );
    }
    assert_eq!(reg.reserve(0), Err(Error::ResourceExhausted));
}

#[test]
fn reservations_expire_at_exactly_sixty_seconds_from_admission() {
    for start in [0, 1_000, u64::MAX - 60_000] {
        let mut reg = Registry::new();
        for _ in 0..4 {
            reg.reserve(start).unwrap();
        }
        assert_eq!(reg.reserve(start + 59_999), Err(Error::ResourceExhausted));
        assert!(reg.reserve(start + 60_000).is_ok());
    }
}

#[test]
fn capture_preserves_order_and_context_moves_once_and_polling_never_extends_lifetime() {
    let mut reg = Registry::new();
    let ticket = reg.reserve(5_000).unwrap();
    let rows = vec![row("z"), row("a"), row("z")];
    let pointer = rows.as_ptr();
    let expected = rows.clone();
    let page = ProjectionPage {
        operation: paging::PageOperation::ListPriority,
        filters: paging::PageFilters::ListPriority {
            project: Some("/project".into()),
            cwd: None,
        },
        limit: 17,
    };
    assert_eq!(reg.poll(&ticket, 4_999), Poll::Pending);
    let job = reg
        .attach(&ticket, rows, Some(page.clone()), REQUEST_ID.into())
        .unwrap();
    assert_eq!(job.ticket, ticket);
    assert_eq!(job.session_ids, BTreeSet::from(["a".into(), "z".into()]));
    assert!(!job.cancelled.load(Ordering::Acquire));
    let duplicate = reg.attach(&ticket, vec![], None, REQUEST_ID.into());
    assert_eq!(duplicate.unwrap_err(), Error::InvalidState);
    let captured = reg.take_for_completion(&ticket, 5_001).unwrap();
    assert_eq!(captured.rows.as_ptr(), pointer);
    assert_eq!(captured.rows, expected);
    assert_eq!(captured.page, Some(page));
    assert_eq!(captured.request_id, REQUEST_ID);
    assert!(reg.take_for_completion(&ticket, 5_002).is_none());
    assert_eq!(reg.poll(&ticket, 64_999), Poll::Pending);
    assert_eq!(reg.poll(&ticket, 65_000), Poll::Expired);
    assert_eq!(reg.poll("unknown", 65_000), Poll::Expired);
    assert!(job.cancelled.load(Ordering::Acquire));
    assert!(reg.take_for_completion(&ticket, 65_000).is_none());
}

#[test]
fn exact_capture_byte_boundaries_and_cleanup_after_rejected_moved_and_expired_rows() {
    use paging::{MAX_SNAPSHOT_BYTES, MAX_TOTAL_SNAPSHOT_BYTES};
    let mut reg = Registry::new();
    for _ in 0..5 {
        let ticket = reg.reserve(0).unwrap();
        let rows = rows_with_bytes(MAX_SNAPSHOT_BYTES + 1);
        let result = reg.attach(&ticket, rows, None, REQUEST_ID.into());
        assert_eq!(result.unwrap_err(), Error::ResourceExhausted);
        assert_eq!(reg.poll(&ticket, 0), Poll::Expired);
        assert_eq!(reg.pending_bytes(), 0);
    }
    let jobs: Vec<_> = (0..4)
        .map(|_| start(&mut reg, rows_with_bytes(MAX_SNAPSHOT_BYTES), 0))
        .collect();
    assert_eq!(reg.pending_bytes(), MAX_TOTAL_SNAPSHOT_BYTES);
    assert_eq!(reg.reserve(0), Err(Error::ResourceExhausted));
    drop(reg.take_for_completion(&jobs[0].ticket, 1).unwrap());
    assert_eq!(
        reg.pending_bytes(),
        MAX_TOTAL_SNAPSHOT_BYTES - MAX_SNAPSHOT_BYTES
    );
    reg.expire(60_000);
    assert_eq!(reg.pending_bytes(), 0);
    assert!(jobs.iter().all(|job| job.cancelled.load(Ordering::Acquire)));
    assert!(reg.take_for_completion(&jobs[1].ticket, 60_000).is_none());
}

#[test]
fn completed_success_and_error_replay_unchanged_without_recapture_or_lifetime_extension() {
    for reply in [
        ReplyEnvelope::accepted(
            REQUEST_ID,
            json!({"items": [], "next_cursor": "frozen", "total": 4}),
        ),
        ReplyEnvelope::rejected(REQUEST_ID, "TITLE_SOURCE_UNAVAILABLE", "source unavailable"),
    ] {
        let mut reg = Registry::new();
        let ticket = start(&mut reg, vec![row("s")], 10).ticket;
        reg.complete(&ticket, reply.clone(), 20).unwrap();
        assert_eq!(reg.pending_bytes(), 0);
        assert!(reg.take_for_completion(&ticket, 20).is_none());
        for _ in 0..2 {
            assert_eq!(reg.poll(&ticket, 60_009), Poll::Complete(&reply));
        }
        let replacement = ReplyEnvelope::accepted("replacement", json!(null));
        assert_eq!(
            reg.complete(&ticket, replacement, 60_009),
            Err(Error::InvalidState)
        );
        assert_eq!(reg.poll(&ticket, 60_009), Poll::Complete(&reply));
        assert_eq!(reg.poll(&ticket, 60_010), Poll::Expired);
        assert_eq!(reg.complete(&ticket, reply, 60_010), Err(Error::Expired));
    }
}

#[test]
fn admission_evicts_only_delivered_completions_in_admission_order_even_with_equal_times() {
    let mut reg = Registry::new();
    let reply = reply();
    let jobs: Vec<_> = (0..4)
        .map(|index| {
            let job = start(&mut reg, vec![], 0);
            if index < 3 {
                reg.complete(&job.ticket, reply.clone(), 0).unwrap();
            }
            job
        })
        .collect();
    assert_eq!(reg.reserve(0), Err(Error::ResourceExhausted));
    for index in [1, 0] {
        assert_eq!(reg.poll(&jobs[index].ticket, 1), Poll::Complete(&reply));
    }
    reg.reserve(2).unwrap();
    assert_eq!(reg.poll(&jobs[0].ticket, 2), Poll::Expired);
    assert!(jobs[0].cancelled.load(Ordering::Acquire));
    assert_eq!(reg.poll(&jobs[1].ticket, 2), Poll::Complete(&reply));
    reg.reserve(2).unwrap();
    assert_eq!(reg.reserve(2), Err(Error::ResourceExhausted));
    assert!(!jobs[2].cancelled.load(Ordering::Acquire));
    assert!(reg.take_for_completion(&jobs[3].ticket, 2).is_some());
}

#[test]
fn exact_reply_limit_and_oversize_completion_can_be_safely_finalized() {
    let mut reply = ReplyEnvelope::accepted(REQUEST_ID, json!(""));
    let overhead = serde_json::to_vec(&reply).unwrap().len();
    reply.data = json!("x".repeat(rpc::MAX_REPLY_BYTES - overhead));
    assert_eq!(
        serde_json::to_vec(&reply).unwrap().len(),
        rpc::MAX_REPLY_BYTES
    );
    for moved in [false, true] {
        let mut reg = Registry::new();
        let ticket = start(&mut reg, vec![], 0).ticket;
        if moved {
            drop(reg.take_for_completion(&ticket, 1).unwrap());
        }
        let pending_bytes = reg.pending_bytes();
        let mut oversized = reply.clone();
        oversized.request_id.push('x');
        assert_eq!(
            reg.complete(&ticket, oversized, 1),
            Err(Error::ResponseTooLarge)
        );
        assert_eq!(reg.pending_bytes(), pending_bytes);
        assert_eq!(reg.poll(&ticket, 1), Poll::Pending);
        if moved {
            assert!(reg.take_for_completion(&ticket, 1).is_none());
        }
        let final_reply = if moved {
            reply.clone()
        } else {
            ReplyEnvelope::rejected(REQUEST_ID, "RESPONSE_TOO_LARGE", "use a paged read")
        };
        reg.complete(&ticket, final_reply.clone(), 1).unwrap();
        assert_eq!(reg.pending_bytes(), 0);
        assert_eq!(reg.poll(&ticket, 1), Poll::Complete(&final_reply));
        assert!(reg.take_for_completion(&ticket, 1).is_none());
    }
}

#[test]
fn cancellation_frees_resources_and_rejects_late_completion_without_recapture() {
    for mode in 0..4 {
        let mut reg = Registry::new();
        let job = start(&mut reg, vec![row("s")], 0);
        let ticket = &job.ticket;
        let now = if mode == 1 { 60_000 } else { 1 };
        match mode {
            0 => {
                reg.discard(ticket);
                reg.discard(ticket);
            }
            1 => reg.expire(now),
            2 => reg.cancel_all(),
            _ => job.cancelled.store(true, Ordering::Release),
        }
        assert_eq!(reg.poll(ticket, now), Poll::Expired);
        assert!(job.cancelled.load(Ordering::Acquire));
        assert!(reg.take_for_completion(ticket, now).is_none());
        assert_eq!(reg.complete(ticket, reply(), now), Err(Error::Expired));
        let late = reg.attach(ticket, vec![], None, REQUEST_ID.into());
        assert_eq!(late.unwrap_err(), Error::Expired);
        assert_eq!(reg.pending_bytes(), 0);
        for _ in 0..4 {
            reg.reserve(now).unwrap();
        }
    }
}

#[test]
fn cancel_all_and_drop_cancel_every_state_including_unattached_reservations() {
    for explicit in [false, true] {
        let jobs;
        {
            let mut reg = Registry::new();
            jobs = (0..3)
                .map(|_| start(&mut reg, vec![row("s")], 0))
                .collect::<Vec<_>>();
            drop(reg.take_for_completion(&jobs[1].ticket, 0).unwrap());
            reg.complete(&jobs[2].ticket, reply(), 0).unwrap();
            let reserved = reg.reserve(0).unwrap();
            assert!(reg.take_for_completion(&reserved, 0).is_none());
            assert_eq!(
                reg.complete(&reserved, reply(), 0),
                Err(Error::InvalidState)
            );
            if explicit {
                reg.cancel_all();
                assert_eq!(reg.pending_bytes(), 0);
                for _ in 0..4 {
                    reg.reserve(1).unwrap();
                }
            }
        }
        assert!(jobs.iter().all(|job| job.cancelled.load(Ordering::Acquire)));
    }
}
