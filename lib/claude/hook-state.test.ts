import { expect, test } from "bun:test"
import { readClaudeHookActivity, reduceClaudeHookActivity } from "./hook-state"

function fixture() {
  let state = readClaudeHookActivity(undefined, "root", "stopped")
  return (hook_event_name: string, fields: Record<string, unknown> = {}) => {
    state = reduceClaudeHookActivity(state, { hook_event_name, ...fields })
    return state
  }
}
const task = (id: string, type = "subagent", status = "running") => ({ id, type, status })

test("Claude principal Stop stays working until every child and the notified principal finish", () => {
  const step = fixture()
  step("UserPromptSubmit")
  step("SubagentStart", { agent_id: "one" })
  step("SubagentStart", { agent_id: "two" })
  expect(step("Stop", { background_tasks: [task("one"), task("two")] })).toMatchObject({
    activity: "working", principalActivity: "stopped", activeSubagents: ["one", "two"],
  })
  expect(step("SubagentStop", {
    agent_id: "one", background_tasks: [task("one"), task("two")],
  })).toMatchObject({ activity: "working", principalActivity: "working", activeSubagents: ["two"] })
  expect(step("SubagentStop", { agent_id: "one" }).activeSubagents).toEqual(["two"])
  expect(step("Stop", { background_tasks: [task("two")] }).activity).toBe("working")
  expect(step("SubagentStop", { agent_id: "two" })).toMatchObject({
    activity: "working", principalActivity: "working", activeSubagents: [],
  })
  expect(step("Stop", { background_tasks: [] }).activity).toBe("stopped")
})

test("Claude reconciles native background snapshots without counting shells or future crons", () => {
  const step = fixture()
  expect(step("Stop", { background_tasks: [task("pending", "subagent", "pending"), task("shell", "shell")] })).toMatchObject({
    activity: "working", activeSubagents: ["pending"],
  })
  expect(step("Stop").activity).toBe("working")
  expect(step("Stop", { background_tasks: [{}] }).activeSubagents).toEqual(["pending"])
  expect(step("Stop", {
    background_tasks: [task("done", "subagent", "completed"), task("shell", "shell")],
    session_crons: [{ id: "future" }],
  })).toMatchObject({ activity: "stopped", activeSubagents: [] })
})

test("late async principal Stop cannot resurrect a finished child or interrupt its handoff", () => {
  const step = fixture()
  step("SubagentStart", { agent_id: "child" })
  step("Stop", { background_tasks: [task("child")] })
  step("SubagentStop", { agent_id: "child" })
  expect(step("Stop", { background_tasks: [task("child")] })).toMatchObject({
    activity: "working", principalActivity: "working", activeSubagents: [],
  })
  expect(step("Stop", { background_tasks: [] }).activity).toBe("stopped")
  expect(step("SubagentStart", { agent_id: "child" }).activeSubagents).toEqual(["child"])
})

test("principal pending questions retain precedence while children work and new input preserves children", () => {
  const step = fixture()
  step("SubagentStart", { agent_id: "child" })
  expect(step("PreToolUse", { tool_name: "AskUserQuestion", tool_use_id: "question" }).activity).toBe("asking")
  expect(step("Stop", { background_tasks: [task("child")] }).activity).toBe("asking")
  expect(step("PostToolUse", { tool_name: "AskUserQuestion", tool_use_id: "question" }).activity).toBe("working")
  expect(step("UserPromptSubmit").activeSubagents).toEqual(["child"])
  expect(step("SessionStart", { source: "resume" })).toMatchObject({
    activity: "stopped", activeSubagents: [], finishedSubagents: [],
  })
})

test("a paused child keeps working through its owned background Bash until its native resume and final Stop", () => {
  const step = fixture()
  step("SubagentStart", { agent_id: "child" })
  step("Stop", { background_tasks: [task("child")] })
  const response = {
    agent_id: "child", tool_name: "Bash",
    tool_response: { backgroundTaskId: "owned-shell", stdout: "private output" },
  }
  expect(step("PostToolUse", response)).toMatchObject({
    activity: "working", principalActivity: "stopped", subagentTasks: { child: ["owned-shell"] },
  })
  expect(step("SubagentStop", {
    agent_id: "child", background_tasks: [task("child"), task("owned-shell", "shell")],
  })).toMatchObject({ activity: "working", activeSubagents: ["child"], finishedSubagents: [] })
  expect(step("Stop", { background_tasks: [task("owned-shell", "shell")] }).activity).toBe("working")
  // An internal agent/sibling must not borrow the child's shell ownership.
  expect(step("SubagentStop", {
    agent_id: "internal", background_tasks: [task("owned-shell", "shell")],
  }).activeSubagents).toEqual(["child"])
  step("SubagentStart", { agent_id: "child" })
  expect(step("SubagentStop", { agent_id: "child", background_tasks: [task("child")] })).toMatchObject({
    activity: "working", activeSubagents: [], subagentTasks: {},
  })
  expect(step("Stop", { background_tasks: [] }).activity).toBe("stopped")
})

test("child background publication cannot clear a principal permission without a call ID", () => {
  const step = fixture()
  step("SubagentStart", { agent_id: "child" })
  step("PreToolUse", { tool_name: "Read", tool_use_id: "root-call" })
  step("PermissionRequest", { tool_name: "Bash" })
  step("PreToolUse", { agent_id: "child", tool_name: "Read", tool_use_id: "child-call" })
  expect(step("PostToolUse", {
    agent_id: "child", tool_name: "Bash", tool_response: { backgroundTaskId: "shell" },
  })).toMatchObject({
    activity: "asking", pendingQuestions: [{ id: "permission", async: false }],
    toolIDs: { Read: "root-call" },
  })
})

test("permission prompts are tracked from Notification alone, without a PermissionRequest hook", () => {
  for (const outcome of ["PostToolUse", "PostToolUseFailure"]) {
    const step = fixture()
    step("UserPromptSubmit")
    expect(step("PreToolUse", { tool_name: "Bash", tool_use_id: "call" }).activity).toBe("working")
    expect(step("Notification", { notification_type: "permission_prompt" }).activity).toBe("asking")
    expect(step(outcome, { tool_name: "Bash", tool_use_id: "call" }).activity).toBe("working")
  }
})
