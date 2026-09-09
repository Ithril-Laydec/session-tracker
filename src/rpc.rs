use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::ipc::PROTOCOL_VERSION;

pub type RpcReply = ReplyEnvelope;

pub const DEFAULT_PAGE_LIMIT: u16 = 100;
pub const MAX_PAGE_LIMIT: u16 = 250;
pub const MAX_REPLY_BYTES: usize = 65_536;
pub const ROOT_BACKFILL_REPAIR_MANIFEST_SHA256: &str =
    "a37764b50d793f8c9de4b2131f6474713037ac3b67579b37d92a4402492605ff";
pub const ROOT_BACKFILL_REPAIR_CONFIRMATION: &str =
    "repair_root_backfill_timestamps_v1|manifest_sha256=a37764b50d793f8c9de4b2131f6474713037ac3b67579b37d92a4402492605ff";

pub fn paging_v1_capabilities() -> PagingV1Capabilities {
    PagingV1Capabilities {
        operations: vec![
            "list_page".into(),
            "match_prefix_page".into(),
            "list_priority_page".into(),
            "restore_candidates_page".into(),
            "active_kitty_targets_page".into(),
        ],
        default_limit: DEFAULT_PAGE_LIMIT,
        max_limit: MAX_PAGE_LIMIT,
        max_reply_bytes: MAX_REPLY_BYTES,
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub struct ProtocolError {
    pub code: &'static str,
    pub message: String,
}

impl ProtocolError {
    pub fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: "INVALID_MESSAGE",
            message: message.into(),
        }
    }

    pub fn version() -> Self {
        Self {
            code: "UNSUPPORTED_VERSION",
            message: "unsupported protocol version".into(),
        }
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ReplyEnvelope {
    #[serde(rename = "v")]
    pub version: u8,
    pub kind: String,
    pub request_id: String,
    pub ok: bool,
    pub data: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ReplyError>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ReplyError {
    pub code: String,
    pub message: String,
}

impl ReplyEnvelope {
    pub fn accepted(request_id: impl Into<String>, data: Value) -> Self {
        Self {
            version: PROTOCOL_VERSION,
            kind: "reply".into(),
            request_id: request_id.into(),
            ok: true,
            data,
            error: None,
        }
    }

    pub fn rejected(
        request_id: impl Into<String>,
        code: impl Into<String>,
        message: impl Into<String>,
    ) -> Self {
        Self {
            version: PROTOCOL_VERSION,
            kind: "reply".into(),
            request_id: request_id.into(),
            ok: false,
            data: json!({}),
            error: Some(ReplyError {
                code: code.into(),
                message: message.into(),
            }),
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RequestKind {
    Request,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct RpcRequest {
    #[serde(rename = "v")]
    pub version: u8,
    pub kind: RequestKind,
    pub request_id: String,
    #[serde(flatten)]
    pub operation: RpcOperation,
    #[serde(
        default,
        deserialize_with = "pending_flag",
        skip_serializing_if = "Option::is_none"
    )]
    pub allow_source_pending: Option<bool>,
    #[serde(
        default,
        deserialize_with = "pending_flag",
        skip_serializing_if = "Option::is_none"
    )]
    pub allow_stale_activity: Option<bool>,
}

fn pending_flag<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<bool>, D::Error> {
    bool::deserialize(deserializer).map(Some)
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(
    tag = "op",
    content = "args",
    rename_all = "snake_case",
    deny_unknown_fields
)]
pub enum RpcOperation {
    ProjectionResult {
        ticket: String,
    },
    List {
        project: Option<String>,
    },
    ListPage {
        project: Option<String>,
        cursor: Option<String>,
        limit: Option<u16>,
    },
    MatchPrefix {
        prefix: String,
    },
    MatchPrefixPage {
        prefix: String,
        cursor: Option<String>,
        limit: Option<u16>,
    },
    SessionDetail {
        session_id: String,
    },
    SetStatus {
        session_id: String,
        status: IntentStatus,
    },
    ListPriority {
        project: Option<String>,
        cwd: Option<String>,
    },
    ListPriorityPage {
        project: Option<String>,
        cwd: Option<String>,
        cursor: Option<String>,
        limit: Option<u16>,
    },
    SetPriority {
        session_id: String,
        priority: u64,
    },
    SwapPriority {
        first: PriorityExpectation,
        second: PriorityExpectation,
    },
    PrepareLaunch {
        session_id: String,
        cwd: String,
    },
    ContinueForCwd {
        cwd: String,
    },
    RestoreCandidates {},
    RestoreCandidatesPage {
        cursor: Option<String>,
        limit: Option<u16>,
    },
    JumpCandidate {
        focused_mark: Option<String>,
    },
    ActiveKittyTargets {},
    ActiveKittyTargetsPage {
        cursor: Option<String>,
        limit: Option<u16>,
    },
    RepairRootBackfillTimestampsV1 {
        confirmation: String,
    },
    Status {},
}

impl RpcOperation {
    pub fn is_source_collection_start(&self) -> bool {
        matches!(
            self,
            Self::List { .. }
                | Self::ListPriority { .. }
                | Self::MatchPrefix { .. }
                | Self::ListPage { cursor: None, .. }
                | Self::ListPriorityPage { cursor: None, .. }
                | Self::MatchPrefixPage { cursor: None, .. }
        )
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum IntentStatus {
    Open,
    Closed,
    Reopen,
    Stash,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub struct PriorityExpectation {
    pub session_id: String,
    pub expected_priority: u64,
}

impl RpcRequest {
    pub fn validate(&self) -> Result<(), ProtocolError> {
        if self.version != PROTOCOL_VERSION {
            return Err(ProtocolError::version());
        }
        if !is_uuid_v4(&self.request_id) {
            return Err(ProtocolError::invalid("request_id must be a UUIDv4"));
        }
        if self.allow_source_pending == Some(true) && self.allow_stale_activity == Some(true) {
            return Err(ProtocolError::invalid(
                "stale activity and precise pending are mutually exclusive",
            ));
        }
        let non_empty = |value: &str| !value.is_empty();
        let valid = match &self.operation {
            RpcOperation::ProjectionResult { ticket } => is_uuid_v4(ticket),
            RpcOperation::List { .. }
            | RpcOperation::RestoreCandidates {}
            | RpcOperation::ActiveKittyTargets {}
            | RpcOperation::Status {} => true,
            RpcOperation::ListPage { limit, .. }
            | RpcOperation::ListPriorityPage { limit, .. }
            | RpcOperation::RestoreCandidatesPage { limit, .. }
            | RpcOperation::ActiveKittyTargetsPage { limit, .. } => {
                limit.is_none_or(|limit| (1..=MAX_PAGE_LIMIT).contains(&limit))
            }
            RpcOperation::MatchPrefix { prefix } => non_empty(prefix),
            RpcOperation::MatchPrefixPage { prefix, limit, .. } => {
                non_empty(prefix) && limit.is_none_or(|limit| (1..=MAX_PAGE_LIMIT).contains(&limit))
            }
            RpcOperation::SessionDetail { session_id }
            | RpcOperation::SetPriority { session_id, .. }
            | RpcOperation::PrepareLaunch { session_id, .. }
            | RpcOperation::SetStatus { session_id, .. } => non_empty(session_id),
            RpcOperation::ListPriority { .. } => true,
            RpcOperation::RepairRootBackfillTimestampsV1 { confirmation } => {
                confirmation == ROOT_BACKFILL_REPAIR_CONFIRMATION
            }
            RpcOperation::SwapPriority { first, second } => {
                non_empty(&first.session_id)
                    && non_empty(&second.session_id)
                    && first.session_id != second.session_id
            }
            RpcOperation::ContinueForCwd { cwd } => non_empty(cwd),
            RpcOperation::JumpCandidate { focused_mark } => {
                focused_mark.as_deref().is_none_or(non_empty)
            }
        };
        valid.then_some(()).ok_or_else(|| {
            ProtocolError::invalid("request contains an empty or conflicting argument")
        })
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct SessionRow {
    pub session_id: String,
    pub project: String,
    pub cwd: String,
    pub title: String,
    pub branch: Option<String>,
    pub cost: f64,
    pub status: IntentStatus,
    pub priority: u64,
    pub profile: String,
    pub created_at_unix_ms: i64,
    pub updated_at_unix_ms: i64,
    pub last_activity_at_unix_ms: Option<i64>,
    pub effective_state: Option<EffectiveState>,
    pub workspace: Option<u32>,
}

impl SessionRow {
    pub fn with_resolved_title(mut self, titles: &BTreeMap<String, String>) -> Self {
        self.title = titles.get(&self.session_id).cloned().unwrap_or_default();
        self
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EffectiveState {
    Permission,
    Question,
    Idle,
    Busy,
    Unknown,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct PrepareLaunchData {
    pub session_id: String,
    pub cwd: String,
    pub profile: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct RepairRootBackfillTimestampsData {
    pub outcome: String,
    pub repaired_count: u64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct RestoreCandidate {
    pub session_id: String,
    pub cwd: String,
    pub profile: String,
    pub title: String,
    pub preferred_restore_workspace: Option<u32>,
    pub preferred_restore_monitor: Option<String>,
}

impl RestoreCandidate {
    pub fn with_resolved_title(mut self, titles: &BTreeMap<String, String>) -> Self {
        self.title = titles.get(&self.session_id).cloned().unwrap_or_default();
        self
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct JumpCandidate {
    pub workspace: u32,
    pub monitor: String,
    pub x11_window: u64,
    pub i3_mark: String,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ActiveKittyTarget {
    pub boot_id: String,
    pub pid: u32,
    pub starttime_ticks: u64,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct StatusData {
    pub generation: String,
    pub revision: u64,
    pub accepted_messages: u64,
    pub dropped_messages: u64,
    pub rejected_messages: u64,
    pub dropped_invalid_publisher: u64,
    pub pending_publishers: u64,
    pub collector_failures: u64,
    pub ipc_reply_failures: u64,
    pub snapshot_failures: u64,
    pub snapshot_retry_pending: bool,
    pub capabilities: StatusCapabilities,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct StatusCapabilities {
    pub paging_v1: PagingV1Capabilities,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_projection_v1: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub source_activity_swr_v1: Option<bool>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct PagingV1Capabilities {
    pub operations: Vec<String>,
    pub default_limit: u16,
    pub max_limit: u16,
    pub max_reply_bytes: usize,
}

fn is_uuid_v4(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| {
            matches!(index, 8 | 13 | 18 | 23) && byte == b'-'
                || !matches!(index, 8 | 13 | 18 | 23) && byte.is_ascii_hexdigit()
        })
        && value.as_bytes()[14] == b'4'
        && matches!(
            value.as_bytes()[19],
            b'8' | b'9' | b'a' | b'b' | b'A' | b'B'
        )
}
