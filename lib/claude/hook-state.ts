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
  principalActivity?: Activity | null
  activeSubagents?: string[]
  finishedSubagents?: string[]
  subagentTasks?: Record<string, string[]>
  pendingQuestions: PendingQuestion[]
  toolIDs: Record<string, string>
}

export function isSubagentID(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
}

function subagentIDs(value: unknown): string[] {
  return Array.isArray(value) ? [...new Set(value.filter(isSubagentID))] : []
}

/** Native Stop lists only in-flight background work; no descriptions are retained. */
function backgroundTasks(
  input: Record<string, unknown>,
): { id: string; type: string; status: string }[] | undefined {
  const tasks = input.background_tasks
  if (
    !Array.isArray(tasks) ||
    !tasks.every((task) =>
      record(task) && isSubagentID(task.id) &&
      typeof task.type === "string" && typeof task.status === "string",
    )
  )
    return
  return tasks.filter((task) => ["running", "pending"].includes(task.status))
}

/** Bash returns this native ID when a tool launched background work for a child. */
export function childBackgroundTaskID(
  input: Record<string, unknown>,
): string | undefined {
  if (
    input.hook_event_name !== "PostToolUse" || input.tool_name !== "Bash" ||
    !isSubagentID(input.agent_id) || !record(input.tool_response)
  )
    return
  const id = input.tool_response.backgroundTaskId
  return isSubagentID(id) ? id : undefined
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
  return {
    activity,
    principalActivity:
      ["working", "stopped", "asking", null].includes(raw.principalActivity as never)
        ? raw.principalActivity as Activity | null
        : activity,
    activeSubagents: subagentIDs(raw.activeSubagents),
    finishedSubagents: subagentIDs(raw.finishedSubagents),
    subagentTasks: record(raw.subagentTasks)
      ? Object.fromEntries(
          Object.entries(raw.subagentTasks)
            .filter(([id]) => isSubagentID(id))
            .map(([id, tasks]) => [id, subagentIDs(tasks)]),
        )
      : {},
    pendingQuestions,
    toolIDs,
  }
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
  const event = input.hook_event_name
  let active = new Set(previous.activeSubagents ?? [])
  const finished = new Set(previous.finishedSubagents ?? [])
  const childTasks = { ...previous.subagentTasks }
  let principal = previous.principalActivity === undefined
    ? previous.activity
    : previous.principalActivity
  if (event === "SessionStart" && input.source !== "compact") {
    active.clear()
    finished.clear()
    for (const id of Object.keys(childTasks)) delete childTasks[id]
  }
  const tasks = ["Stop", "SubagentStop"].includes(String(event))
    ? backgroundTasks(input) : undefined
  const snapshot = event === "Stop"
    ? tasks?.filter((task) => task.type === "subagent").map((task) => task.id)
    : undefined
  const inflight = new Set(tasks?.map((task) => task.id))
  // A synchronous child completion may precede an already-launched async Stop.
  // Its old task snapshot cannot put that child back or stop the parent's handoff.
  const staleStop = snapshot?.some((id) => finished.has(id)) ?? false
  if (snapshot && !staleStop) {
    active = new Set(snapshot)
    for (const [agent, owned] of Object.entries(childTasks))
      if (owned.some((id) => inflight.has(id))) active.add(agent)
  }
  if (event === "SubagentStart" && isSubagentID(input.agent_id)) {
    active.add(input.agent_id)
    finished.delete(input.agent_id)
  } else if (event === "SubagentStop" && isSubagentID(input.agent_id)) {
    const waiting = childTasks[input.agent_id]?.some(
      (id) => tasks === undefined || inflight.has(id),
    )
    if (!waiting) {
      if (active.has(input.agent_id) && principal !== "asking") principal = "working"
      active.delete(input.agent_id)
      finished.add(input.agent_id)
      delete childTasks[input.agent_id]
    }
  } else if (isSubagentID(input.agent_id)) {
    const taskID = childBackgroundTaskID(input)
    if (taskID && active.has(input.agent_id))
      childTasks[input.agent_id] = [
        ...new Set([...(childTasks[input.agent_id] ?? []), taskID]),
      ]
  } else if (!staleStop) {
    principal = hookActivity(input, principal)
  }
  const toolIDs = { ...previous.toolIDs }
  const principalEvent = input.agent_id === undefined
  if (
    principalEvent && (
      input.hook_event_name === "UserPromptSubmit" ||
      (input.hook_event_name === "SessionStart" && input.source !== "compact")
    )
  )
    pending = []
  if (
    principalEvent && input.hook_event_name === "PreToolUse" &&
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
    principalEvent && (
    input.hook_event_name === "Elicitation" ||
    input.hook_event_name === "PermissionRequest" ||
    (input.hook_event_name === "PreToolUse" &&
      input.tool_name === "AskUserQuestion"))
  )
    pending = questionStarted(pending, { id: toolID, async: false })
  if (
    principalEvent &&
    ["PostToolUse", "PostToolUseFailure", "ElicitationResult"].includes(
      String(input.hook_event_name),
    )
  ) {
    pending = questionAnswered(questionAnswered(pending, toolID), "permission")
  }
  if (
    principalEvent && (
      input.hook_event_name === "Stop" ||
      input.hook_event_name === "StopFailure"
    )
  )
    pending = questionAnswered(pending, "permission")
  return {
    activity: activityWithPending(
      principal === "asking" ? "asking" : active.size ? "working" : principal,
      pending.length > 0,
    ),
    principalActivity: principal,
    activeSubagents: [...active],
    finishedSubagents: [...finished],
    subagentTasks: childTasks,
    pendingQuestions: pending,
    toolIDs,
  }
}
