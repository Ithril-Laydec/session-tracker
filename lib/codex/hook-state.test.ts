import { expect, test } from "bun:test"
import { isQuestionReply, parseCodexHook, reduceHookActivity, type CodexHook, type HookActivity } from "./hook-state"

const hook = (event: string, extras: Partial<CodexHook> = {}): CodexHook => ({
  session_id: "root", cwd: "/work", hook_event_name: event, turn_id: "turn", ...extras,
})

test("async publication parser retains only the acknowledgement, including JSON string responses", () => {
  for (const tool_name of ["request_user_input_async", "functions.request_user_input_async"]) {
    for (const accepted of [true, false]) {
      for (const tool_response of [{ accepted, private: "answer" }, JSON.stringify({ accepted, private: "answer" })]) {
        const parsed = parseCodexHook({ ...hook("PostToolUse", { tool_name, tool_use_id: "question" }),
          tool_response, tool_input: { questions: "private" }, prompt: "private" })!
        expect(parsed.questionAccepted).toBe(accepted)
        expect(parsed).not.toHaveProperty("tool_response")
        expect(parsed).not.toHaveProperty("tool_input")
        expect(parsed).not.toHaveProperty("prompt")
        expect(isQuestionReply(parsed)).toBe(false)
      }
    }
  }
  for (const tool_response of [null, [], "not JSON", { accepted: "false" }, { answers: "private" }]) {
    expect(parseCodexHook({ ...hook("PostToolUse", { tool_name: "request_user_input_async" }), tool_response })?.questionAccepted).toBeUndefined()
  }
  expect(isQuestionReply(hook("PostToolUse", { tool_name: "functions.request_user_input" }))).toBe(true)
})

test("acknowledgements on unrelated events and tools cannot become question replies", () => {
  for (const event of ["PreToolUse", "PostToolUse", "PermissionRequest"]) {
    const parsed = parseCodexHook({ ...hook(event, { tool_name: "Bash" }), tool_response: { accepted: false } })!
    expect(parsed).not.toHaveProperty("questionAccepted")
    expect(isQuestionReply(parsed)).toBe(false)
  }
})

test("pending async questions survive missing output, stale turns and compaction without mutating input", () => {
  const previous: HookActivity = { activity: "asking", turnID: "turn", pendingQuestions: [{ id: "q", async: true }] }
  const before = structuredClone(previous)
  for (const event of [
    hook("PostToolUse", { tool_name: "request_user_input_async", tool_use_id: "q" }),
    hook("PreToolUse", { tool_name: "Bash" }),
    hook("Stop"), hook("SessionStart", { source: "compact" }),
    hook("Stop", { turn_id: "old" }),
  ]) expect(reduceHookActivity(previous, event)).toMatchObject(previous)
  const compact = reduceHookActivity(previous, hook("PreCompact"))
  expect(reduceHookActivity(compact, hook("PostCompact"))).toMatchObject(previous)
  expect(previous).toEqual(before)
})

test("duplicate question starts are idempotent and only async questions survive Stop", () => {
  const q = hook("PreToolUse", { tool_name: "request_user_input_async", tool_use_id: "async" })
  let state = reduceHookActivity(undefined, q)
  state = reduceHookActivity(state, q)
  expect(state?.pendingQuestions).toEqual([{ id: "async", async: true }])
  state = reduceHookActivity(state, hook("PreToolUse", { tool_name: "request_user_input", tool_use_id: "sync" }))
  state = reduceHookActivity(state, hook("Stop"))
  expect(state?.pendingQuestions).toEqual([{ id: "async", async: true }])
  expect(state?.activity).toBe("asking")
  expect(reduceHookActivity(state, hook("SessionStart", { source: "resume" }))).toEqual({ activity: "stopped" })
  expect(reduceHookActivity(state, hook("SessionEnd"))).toBeUndefined()
})

test("older hooks without tool IDs can still close a synchronous question without losing an async selector", () => {
  let state = reduceHookActivity(undefined, hook("PreToolUse", { tool_name: "request_user_input_async" }))
  state = reduceHookActivity(state, hook("PreToolUse", { tool_name: "request_user_input" }))
  state = reduceHookActivity(state, hook("PostToolUse", { tool_name: "request_user_input" }))
  expect(state?.activity).toBe("asking")
  expect(state?.pendingQuestions).toEqual([{ id: "anonymous:async", async: true }])
  state = reduceHookActivity(state, hook("PostToolUse", { tool_name: "request_user_input_async", questionAccepted: false }))
  expect(state).toEqual({ activity: "working", turnID: "turn" })
})
