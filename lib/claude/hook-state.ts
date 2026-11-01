import { record, type Activity } from "../model"
import { activityWithPending } from "../activity"
import {
  isPendingQuestions,
  questionStarted,
  questionAnswered,
  type PendingQuestion,
} from "../question-state"

export interface ClaudeHookActivity {
  activity: Activity | null
  pendingQuestions: PendingQuestion[]
  toolIDs: Record<string, string>
}
/** Runtime snapshots from the first adapter kept IDs under pending; accept them without rewriting history. */
export function readClaudeHookActivity(
  raw: unknown,
  sessionID: string,
  activity: Activity | null,
): ClaudeHookActivity {
  if (!record(raw) || raw.sessionID !== sessionID)
    return { activity, pendingQuestions: [], toolIDs: {} }
  const pendingQuestions = isPendingQuestions(raw.pendingQuestions)
    ? raw.pendingQuestions
    : Array.isArray(raw.pending)
      ? raw.pending
          .filter((id): id is string => typeof id === "string")
          .map((id) => ({ id, async: false }))
      : []
  const toolIDs = record(raw.toolIDs)
    ? Object.fromEntries(
        Object.entries(raw.toolIDs).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string",
        ),
      )
    : {}
  return { activity, pendingQuestions, toolIDs }
}

export function hookActivity(
  input: Record<string, unknown>,
  previous: Activity | null,
): Activity | null {
  if (
    input.hook_event_name === "Elicitation" ||
    input.hook_event_name === "PermissionRequest" ||
    (input.hook_event_name === "PreToolUse" &&
      input.tool_name === "AskUserQuestion") ||
    (input.hook_event_name === "Notification" &&
      input.notification_type === "permission_prompt")
  )
    return "asking"
  if (
    input.hook_event_name === "Stop" ||
    input.hook_event_name === "StopFailure" ||
    (input.hook_event_name === "SessionStart" && input.source !== "compact")
  )
    return "stopped"
  if (
    [
      "UserPromptSubmit",
      "PreToolUse",
      "PostToolUse",
      "PostToolUseFailure",
      "PostToolBatch",
      "Elicitation",
      "ElicitationResult",
    ].includes(String(input.hook_event_name))
  )
    return "working"
  return previous
}
/** Claude's native adapter maps events to shared question identity/precedence primitives. */
export function reduceClaudeHookActivity(
  previous: ClaudeHookActivity,
  input: Record<string, unknown>,
): ClaudeHookActivity {
  let pending = previous.pendingQuestions
  const toolIDs = { ...previous.toolIDs }
  if (
    input.hook_event_name === "UserPromptSubmit" ||
    (input.hook_event_name === "SessionStart" && input.source !== "compact")
  )
    pending = []
  if (
    input.hook_event_name === "PreToolUse" &&
    typeof input.tool_name === "string" &&
    typeof input.tool_use_id === "string"
  )
    toolIDs[input.tool_name] = input.tool_use_id
  const toolID =
    typeof input.tool_use_id === "string"
      ? input.tool_use_id
      : input.hook_event_name === "PermissionRequest" &&
          typeof input.tool_name === "string" &&
          toolIDs[input.tool_name]
        ? toolIDs[input.tool_name]!
        : typeof input.elicitation_id === "string"
          ? input.elicitation_id
          : "permission"
  if (
    input.hook_event_name === "Elicitation" ||
    input.hook_event_name === "PermissionRequest" ||
    (input.hook_event_name === "PreToolUse" &&
      input.tool_name === "AskUserQuestion")
  )
    pending = questionStarted(pending, { id: toolID, async: false })
  if (
    ["PostToolUse", "PostToolUseFailure", "ElicitationResult"].includes(
      String(input.hook_event_name),
    )
  ) {
    pending = questionAnswered(questionAnswered(pending, toolID), "permission")
  }
  if (
    input.hook_event_name === "Stop" ||
    input.hook_event_name === "StopFailure"
  )
    pending = questionAnswered(pending, "permission")
  return {
    activity: activityWithPending(
      hookActivity(input, previous.activity),
      pending.length > 0,
    ),
    pendingQuestions: pending,
    toolIDs,
  }
}
