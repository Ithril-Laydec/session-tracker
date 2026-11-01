import { expect, test } from "bun:test"
import { activityFor, type Activity, type LiveSnapshot } from "./model"
import { reduceHookActivity, type HookActivity } from "./codex/hook-state"
import {
  reduceClaudeHookActivity,
  type ClaudeHookActivity,
} from "./claude/hook-state"

const live = (
  status: "busy" | "idle",
  questions: string[] = [],
): LiveSnapshot => ({
  statuses: { root: { type: status } },
  permissions: [],
  questions: questions.map((sessionID) => ({ sessionID })),
})

test("all client adapters share working/stopped/question precedence without clearing unrelated pending input", () => {
  let codex: HookActivity | undefined
  let claude: ClaudeHookActivity = {
    activity: null,
    pendingQuestions: [],
    toolIDs: {},
  }
  const step = (
    event: string,
    status: "busy" | "idle",
    questions: string[],
    tool?: "ask" | "read",
  ) => {
    const toolID = tool === "ask" ? "question" : "read"
    codex = reduceHookActivity(codex, {
      session_id: "root",
      cwd: "/project",
      hook_event_name: event,
      tool_name:
        tool === "ask"
          ? "request_user_input"
          : tool === "read"
            ? "read_file"
            : undefined,
      tool_use_id: tool ? toolID : undefined,
    })
    claude = reduceClaudeHookActivity(claude, {
      hook_event_name: event,
      tool_name:
        tool === "ask"
          ? "AskUserQuestion"
          : tool === "read"
            ? "Read"
            : undefined,
      tool_use_id: tool ? toolID : undefined,
    })
    const expected: Activity = questions.includes("root")
      ? "asking"
      : status === "busy"
        ? "working"
        : "stopped"
    expect(activityFor("root", live(status, questions))).toBe(expected)
    expect(codex?.activity).toBe(expected)
    expect(claude.activity).toBe(expected)
  }
  step("SessionStart", "idle", [])
  step("UserPromptSubmit", "busy", [])
  step("PreToolUse", "busy", ["root"], "ask")
  step("PreToolUse", "busy", ["root"], "read")
  step("PostToolUse", "busy", ["root"], "read")
  step("PostToolUse", "busy", [], "ask")
  step("Stop", "idle", [])
})

test("native differences stay in adapters: Codex async publication survives Stop, Claude permission without ID correlates prior tool", () => {
  const base = { session_id: "root", cwd: "/project" }
  let codex = reduceHookActivity(undefined, {
    ...base,
    hook_event_name: "PreToolUse",
    tool_name: "request_user_input_async",
    tool_use_id: "async",
  })
  codex = reduceHookActivity(codex, {
    ...base,
    hook_event_name: "PostToolUse",
    tool_name: "request_user_input_async",
    tool_use_id: "async",
    questionAccepted: true,
  })
  expect(
    reduceHookActivity(codex, { ...base, hook_event_name: "Stop" })?.activity,
  ).toBe("asking")
  expect(
    reduceHookActivity(codex, { ...base, hook_event_name: "UserPromptSubmit" })
      ?.activity,
  ).toBe("working")
  let claude: ClaudeHookActivity = {
    activity: "working",
    pendingQuestions: [],
    toolIDs: {},
  }
  claude = reduceClaudeHookActivity(claude, {
    hook_event_name: "PreToolUse",
    tool_name: "Bash",
    tool_use_id: "bash",
  })
  claude = reduceClaudeHookActivity(claude, {
    hook_event_name: "PermissionRequest",
    tool_name: "Bash",
  })
  expect(claude.activity).toBe("asking")
  expect(
    reduceClaudeHookActivity(claude, {
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_use_id: "bash",
    }).activity,
  ).toBe("working")
  expect(activityFor("root", live("busy", ["child"]))).toBe("working")
})

test("Claude's previous runtime question IDs remain usable after the shared question-state extraction", async () => {
  const { readClaudeHookActivity } = await import("./claude/hook-state")
  const restored = readClaudeHookActivity(
    { sessionID: "root", pending: ["question"], toolIDs: { Bash: "call" } },
    "root",
    "asking",
  )
  expect(restored.pendingQuestions).toEqual([{ id: "question", async: false }])
  expect(
    reduceClaudeHookActivity(restored, {
      hook_event_name: "PostToolUse",
      tool_name: "Read",
      tool_use_id: "other",
    }).activity,
  ).toBe("asking")
  const answered = reduceClaudeHookActivity(restored, {
    hook_event_name: "PostToolUse",
    tool_name: "AskUserQuestion",
    tool_use_id: "question",
  })
  expect(answered.activity).toBe("working")
  expect(
    readClaudeHookActivity(
      { sessionID: "root", ...restored },
      "root",
      "asking",
    ),
  ).toEqual(restored)
  expect(
    readClaudeHookActivity(
      { sessionID: "other", ...restored },
      "root",
      "stopped",
    ).pendingQuestions,
  ).toEqual([])
})
