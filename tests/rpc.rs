use session_reconciler::rpc::{RpcReply, RpcRequest, ROOT_BACKFILL_REPAIR_CONFIRMATION};

#[test]
fn rpc_request_decodes_every_consumer_operation_with_its_exact_args() {
    let cases = [
        ("list", serde_json::json!({"project": null})),
        ("match_prefix", serde_json::json!({"prefix": "ses"})),
        ("session_detail", serde_json::json!({"session_id": "ses-1"})),
        (
            "set_status",
            serde_json::json!({"session_id": "ses-1", "status": "reopen"}),
        ),
        (
            "set_status",
            serde_json::json!({"session_id": "ses-1", "status": "closed"}),
        ),
        (
            "set_status",
            serde_json::json!({"session_id": "ses-1", "status": "stash"}),
        ),
        (
            "list_priority",
            serde_json::json!({"project": null, "cwd": null}),
        ),
        (
            "set_priority",
            serde_json::json!({"session_id": "ses-1", "priority": 2}),
        ),
        (
            "swap_priority",
            serde_json::json!({"first":{"session_id":"ses-1","expected_priority":2},"second":{"session_id":"ses-2","expected_priority":1}}),
        ),
        (
            "prepare_launch",
            serde_json::json!({"session_id": "ses-1", "cwd": "/project"}),
        ),
        ("continue_for_cwd", serde_json::json!({"cwd": "/project"})),
        ("restore_candidates", serde_json::json!({})),
        ("jump_candidate", serde_json::json!({"focused_mark": null})),
        ("active_kitty_targets", serde_json::json!({})),
        (
            "repair_root_backfill_timestamps_v1",
            serde_json::json!({"confirmation": ROOT_BACKFILL_REPAIR_CONFIRMATION}),
        ),
        ("status", serde_json::json!({})),
    ];

    for (op, args) in cases {
        let request: RpcRequest = serde_json::from_value(serde_json::json!({
            "v": 1,
            "kind": "request",
            "request_id": "550e8400-e29b-41d4-a716-446655440000",
            "op": op,
            "args": args,
        }))
        .unwrap();
        request.validate().unwrap();
        assert_eq!(
            request.operation.is_source_collection_start(),
            matches!(op, "list" | "list_priority" | "match_prefix")
        );
        assert_eq!(serde_json::to_value(request).unwrap()["op"], op);
    }

    let reply = RpcReply::rejected("request-id", "CONFLICT", "expected priority changed");
    assert_eq!(
        serde_json::to_value(reply).unwrap(),
        serde_json::json!({"v":1,"kind":"reply","request_id":"request-id","ok":false,"data":{},"error":{"code":"CONFLICT","message":"expected priority changed"}})
    );
}

#[test]
fn rpc_request_rejects_unknown_envelope_fields_and_malformed_operation_args() {
    let request = |op, args| {
        serde_json::json!({
            "v": 1,
            "kind": "request",
            "request_id": "550e8400-e29b-41d4-a716-446655440000",
            "op": op,
            "args": args,
        })
    };
    let cases = [
        (
            "unknown top-level field",
            serde_json::json!({"v":1,"kind":"request","request_id":"550e8400-e29b-41d4-a716-446655440000","op":"status","args":{},"unexpected":true}),
        ),
        (
            "unknown variant arg",
            request(
                "list",
                serde_json::json!({"project": null, "unexpected": true}),
            ),
        ),
        (
            "invalid status enum",
            request(
                "set_status",
                serde_json::json!({"session_id": "ses-1", "status": "invalid"}),
            ),
        ),
        (
            "missing required variant arg",
            request("match_prefix", serde_json::json!({})),
        ),
        (
            "wrong administrative confirmation",
            request(
                "repair_root_backfill_timestamps_v1",
                serde_json::json!({"confirmation": "wrong"}),
            ),
        ),
    ];

    for (name, malformed) in cases {
        let decoded = serde_json::from_value::<RpcRequest>(malformed);
        assert!(
            decoded.map_or(true, |request| request.validate().is_err()),
            "{name}"
        );
    }
}

#[test]
fn source_projection_wire_is_explicitly_opted_in_and_ticket_validated() {
    let base = serde_json::json!({"v":1,"kind":"request","request_id":"550e8400-e29b-41d4-a716-446655440000","op":"list","args":{"project":null}});
    let mut opted = base.clone();
    opted["allow_source_pending"] = true.into();
    let request: RpcRequest = serde_json::from_value(opted.clone()).unwrap();
    request.validate().unwrap();
    assert_eq!(serde_json::to_value(request).unwrap(), opted);
    opted["allow_source_pending"] = false.into();
    assert_eq!(
        serde_json::from_value::<RpcRequest>(opted.clone())
            .unwrap()
            .allow_source_pending,
        Some(false)
    );
    let legacy: RpcRequest = serde_json::from_value(base.clone()).unwrap();
    assert_eq!(serde_json::to_value(legacy).unwrap(), base);
    for invalid in [
        serde_json::json!("true"),
        serde_json::json!(1),
        serde_json::Value::Null,
        serde_json::json!([]),
    ] {
        opted["allow_source_pending"] = invalid;
        assert!(serde_json::from_value::<RpcRequest>(opted.clone()).is_err());
    }
    let mut poll = base;
    poll["op"] = "projection_result".into();
    for (ticket, valid) in [
        ("550e8400-e29b-41d4-a716-446655440000", true),
        ("bad", false),
        ("550e8400-e29b-11d4-a716-446655440000", false),
    ] {
        poll["args"] = serde_json::json!({"ticket":ticket});
        let request: RpcRequest = serde_json::from_value(poll.clone()).unwrap();
        assert_eq!(request.validate().is_ok(), valid);
    }
}

#[test]
fn only_initial_source_collection_pages_are_eligible() {
    for (op, args) in [
        ("list_page", serde_json::json!({"project":null})),
        ("match_prefix_page", serde_json::json!({"prefix":"a"})),
        (
            "list_priority_page",
            serde_json::json!({"project":null,"cwd":null}),
        ),
    ] {
        for cursor in [
            serde_json::Value::Null,
            serde_json::json!("existing-cursor"),
        ] {
            let mut args = args.clone();
            args["cursor"] = cursor.clone();
            let operation: session_reconciler::rpc::RpcOperation =
                serde_json::from_value(serde_json::json!({"op":op,"args":args})).unwrap();
            assert_eq!(operation.is_source_collection_start(), cursor.is_null());
        }
    }
}

#[test]
fn stale_activity_is_explicit_and_cannot_conflict_with_precise_pending() {
    let mut value = serde_json::json!({"v":1,"kind":"request","request_id":"550e8400-e29b-41d4-a716-446655440000","op":"list","args":{"project":null},"allow_stale_activity":true});
    let request: RpcRequest = serde_json::from_value(value.clone()).unwrap();
    request.validate().unwrap();
    assert_eq!(serde_json::to_value(request).unwrap(), value);
    value["allow_source_pending"] = true.into();
    assert!(serde_json::from_value::<RpcRequest>(value.clone())
        .unwrap()
        .validate()
        .is_err());
    value["allow_source_pending"] = false.into();
    for invalid in [
        serde_json::Value::Null,
        serde_json::json!(1),
        serde_json::json!("true"),
    ] {
        value["allow_stale_activity"] = invalid;
        assert!(serde_json::from_value::<RpcRequest>(value.clone()).is_err());
    }
}
