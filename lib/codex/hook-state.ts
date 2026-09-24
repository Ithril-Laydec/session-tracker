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
}

const events = new Set(["SessionStart", "SessionEnd", "UserPromptSubmit", "Stop", "Interrupt",
  "PermissionRequest", "PreToolUse", "PostToolUse", "PreCompact", "PostCompact"])

/** Only structural fields are retained: never prompts, tool arguments, or assistant text. */
export function parseCodexHook(input: unknown): CodexHook | undefined {
  if (!record(input) || typeof input.session_id !== "string"
    || input.agent_id != null
    || !/^[a-zA-Z0-9_-]{1,128}$/.test(input.session_id)
    || typeof input.hook_event_name !== "string" || !events.has(input.hook_event_name)
    || typeof input.cwd !== "string" || !input.cwd.startsWith("/") || input.cwd.includes("\0")) return
  return {
    session_id: input.session_id, hook_event_name: input.hook_event_name, cwd: input.cwd,
    ...(typeof input.transcript_path === "string" ? { transcript_path: input.transcript_path } : {}),
    ...(typeof input.source === "string" ? { source: input.source } : {}),
    ...(typeof input.tool_name === "string" ? { tool_name: input.tool_name } : {}),
    ...(typeof input.turn_id === "string" ? { turn_id: input.turn_id } : {}),
    ...(typeof input.tool_use_id === "string" ? { tool_use_id: input.tool_use_id } : {}),
    ...(typeof input.trigger === "string" ? { trigger: input.trigger } : {}),
  }
}

export interface HookActivity {
  activity: Activity | null
  turnID?: string
  beforeCompact?: Activity | null
}

export function isQuestionTool(name: string | undefined): boolean {
  return /(?:^|[._])request_user_input(?:_async)?$/.test(name ?? "")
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
  if (event === "Stop" || event === "Interrupt") return { ...base, activity: "stopped" }
  if (event === "PermissionRequest") return { ...base, activity: "asking" }
  if (event === "PreCompact") return { ...base, activity: "working", beforeCompact: previous?.activity ?? null }
  if (event === "PostCompact") return { ...base, activity: previous?.beforeCompact ?? previous?.activity ?? null }
  if (event === "PreToolUse" && isQuestionTool(hook.tool_name)) {
    return { ...base, activity: "asking" }
  }
  return { ...base, activity: "working" }
}
