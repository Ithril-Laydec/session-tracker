import { activityWithPending } from "../activity"
import { questionStarted, questionAnswered, type PendingQuestion } from "../question-state"
import { record, type Activity } from "../model"

export interface CodexHook {
  session_id: string
  hook_event_name: string
  cwd: string
  transcript_path?: string
  source?: string
  tool_name?: string
  turn_id?: string
  tool_use_id?: string
  trigger?: string
  /** Async publication acknowledgement; no question or answer contents are retained. */
  questionAccepted?: boolean
  autoArchiveFinal?: boolean
}

const events = new Set(["SessionStart", "SessionEnd", "UserPromptSubmit", "Stop", "Interrupt",
  "PermissionRequest", "PreToolUse", "PostToolUse", "PreCompact", "PostCompact"])

/** Retain structural fields and a final-marker boolean, never message contents. */
export function parseCodexHook(input: unknown): CodexHook | undefined {
  if (!record(input) || typeof input.session_id !== "string"
    || input.agent_id != null
    || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.session_id)
    || typeof input.hook_event_name !== "string" || !events.has(input.hook_event_name)
    || typeof input.cwd !== "string" || !input.cwd.startsWith("/") || input.cwd.includes("\0")) return
  let questionAccepted: boolean | undefined
  if (input.hook_event_name === "PostToolUse" && typeof input.tool_name === "string" && isAsyncQuestionTool(input.tool_name)) {
    let response = input.tool_response
    if (typeof response === "string") {
      try { response = JSON.parse(response) } catch { response = undefined }
    }
    if (record(response) && typeof response.accepted === "boolean") questionAccepted = response.accepted
  }
  return {
    session_id: input.session_id, hook_event_name: input.hook_event_name, cwd: input.cwd,
    ...(typeof input.transcript_path === "string" ? { transcript_path: input.transcript_path } : {}),
    ...(typeof input.source === "string" ? { source: input.source } : {}),
    ...(typeof input.tool_name === "string" ? { tool_name: input.tool_name } : {}),
    ...(typeof input.turn_id === "string" ? { turn_id: input.turn_id } : {}),
    ...(typeof input.tool_use_id === "string" ? { tool_use_id: input.tool_use_id } : {}),
    ...(typeof input.trigger === "string" ? { trigger: input.trigger } : {}),
    ...(questionAccepted === undefined ? {} : { questionAccepted }),
    ...(input.hook_event_name === "Stop" ? { autoArchiveFinal: typeof input.last_assistant_message === "string"
      && input.last_assistant_message.trimEnd().split(/\r?\n/).at(-1) === "Auto-archivando..." } : {}),
  }
}

export interface HookActivity {
  activity: Activity | null
  turnID?: string
  beforeCompact?: Activity | null
  pendingQuestions?: PendingQuestion[]
}

export function isQuestionTool(name: string | undefined): boolean {
  return /(?:^|[._])request_user_input(?:_async)?$/.test(name ?? "")
}

export function isAsyncQuestionTool(name: string | undefined): boolean {
  return /(?:^|[._])request_user_input_async$/.test(name ?? "")
}

/** Only the blocking question tool completes when the user has actually replied. */
export function isQuestionReply(hook: CodexHook): boolean {
  return hook.hook_event_name === "PostToolUse" && isQuestionTool(hook.tool_name) && !isAsyncQuestionTool(hook.tool_name)
}

/** Hooks approximate activity; approval resolution has no dedicated event in Codex. */
export function reduceHookActivity(previous: HookActivity | undefined, hook: CodexHook): HookActivity | undefined {
  const event = hook.hook_event_name
  if (event === "SessionEnd") return
  if (event === "SessionStart") return hook.source === "compact"
    ? (previous ?? { activity: null }) : { activity: "stopped" }
  // A late completion of an older turn must not stop a more recent prompt.
  if (hook.turn_id && previous?.turnID && hook.turn_id !== previous.turnID
    && event !== "UserPromptSubmit" && event !== "PreCompact") return previous
  const turnID = hook.turn_id ?? previous?.turnID
  const base = { ...(turnID ? { turnID } : {}) }
  // Async replies have no dedicated hook. A new prompt or explicit interrupt is
  // our conservative reset; unrelated tools and an ordinary Stop are not replies.
  if (event === "UserPromptSubmit") return { ...base, activity: "working" }
  if (event === "Interrupt") return { ...base, activity: "stopped" }
  let pending = previous?.pendingQuestions ?? []
  if (isQuestionTool(hook.tool_name)) {
    const async = isAsyncQuestionTool(hook.tool_name)
    const id = hook.tool_use_id || `anonymous:${async ? "async" : "sync"}`
    if (event === "PreToolUse") {
      pending = questionStarted(pending, { id, async })
    } else if (event === "PostToolUse" && (!async || hook.questionAccepted === false)) {
      pending = questionAnswered(pending, id)
    }
  }
  // A synchronous question cannot remain outstanding after the turn ends; an
  // async selector can, even when the assistant has already sent its final text.
  if (event === "Stop") pending = pending.filter((question) => question.async)
  const state = (activity: Activity | null): HookActivity => ({ ...base,
    activity: activityWithPending(activity, pending.length > 0),
    ...(pending.length ? { pendingQuestions: pending } : {}),
  })
  if (event === "Stop") return state("stopped")
  if (event === "PermissionRequest") return state("asking")
  if (event === "PreCompact") return { ...state("working"), beforeCompact: previous?.activity ?? null }
  if (event === "PostCompact") return state(previous?.beforeCompact ?? previous?.activity ?? null)
  return state("working")
}
