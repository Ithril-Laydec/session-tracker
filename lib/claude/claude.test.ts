import { test, expect } from "bun:test"
import { mkdtemp, mkdir, writeFile, rm, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { handleClaudeHook, findClaudeBinding, claudeInstance } from "./hooks"
import {
  listClaudeEntries,
  cycleClaudeLifecycle,
  setClaudePriorities,
} from "./store"
import {
  listClaudeRecoverySessions,
  saveClaudeRecoveryInfoResult,
} from "./recovery"
import { defaultClaudeStorePath } from "./paths"
import { claudeAttachTarget } from "./background"
import { loadListing } from "../listing"
import { parseSnapshot } from "../desktop"
import { sessionKey, sessionRef } from "../client"
import { resumeCommand } from "../resume"
const binding = {
  process: { pid: 321, startTicks: "555", bootID: "boot" },
  kitty: { pid: 100, startTicks: "111", bootID: "boot" },
}
async function fixture(
  run: (
    env: NodeJS.ProcessEnv,
    hook: (event: string, extra?: Record<string, unknown>) => Promise<void>,
  ) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "claude-tracker-")),
    env = {
      HOME: root,
      CLAUDE_CONFIG_DIR: join(root, "claude"),
      XDG_RUNTIME_DIR: root,
    }
  try {
    const project = join(env.CLAUDE_CONFIG_DIR, "projects", "fixture")
    await mkdir(project, { recursive: true })
    const transcript = join(project, "session-one.jsonl")
    await writeFile(transcript, "")
    await run(env, (event, extra = {}) =>
      handleClaudeHook(
        {
          session_id: "session-one",
          cwd: "/project",
          hook_event_name: event,
          transcript_path: transcript,
          ...extra,
        },
        { env, binding: async () => binding, now: () => 1000 },
      ),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test("Claude child lifecycle updates only its registered principal through concurrent background work", () =>
  fixture(async (env, hook) => {
    const store = defaultClaudeStorePath(env)
    const runtime = join(env.XDG_RUNTIME_DIR!, "opencode-session-tracker-v2")
    const snapshotPath = join(runtime, `${claudeInstance(binding)}.json`)
    const activity = async () => parseSnapshot(JSON.parse(await readFile(snapshotPath, "utf8")))!.observation.activity
    const background = (ids: string[]) => ids.map((id) => ({ id, type: "subagent", status: "running" }))
    await hook("SubagentStart", { agent_id: "unregistered" })
    expect(listClaudeEntries(store)).toHaveLength(0)
    await hook("SessionStart")
    await hook("UserPromptSubmit")
    await hook("SubagentStart", { agent_id: "one", cwd: "/child-worktree" })
    await hook("SubagentStart", { agent_id: "two" })
    await hook("SubagentStart", { agent_id: "foreign", session_id: "other" })
    await hook("SubagentStart", { agent_id: "bad-path", transcript_path: "/missing/session-one.jsonl" })
    await hook("PreToolUse", { agent_id: "one", tool_name: "AskUserQuestion", tool_use_id: "child-question" })
    await hook("Stop", { background_tasks: background(["one", "two"]) })
    expect(await activity()).toBe("working")
    await hook("SubagentStop", { agent_id: "one", agent_transcript_path: "/child.jsonl", background_tasks: background(["one", "two"]) })
    await hook("Stop", { background_tasks: background(["two"]) })
    expect(await activity()).toBe("working")
    await hook("SubagentStop", { agent_id: "two" })
    expect(await activity()).toBe("working")
    await hook("Stop", { background_tasks: [] })
    expect(await activity()).toBe("stopped")
    expect(listClaudeEntries(store)).toMatchObject([{ sessionID: "session-one", directory: "/project" }])
    const state = JSON.parse(await readFile(join(runtime, `.${claudeInstance(binding)}.state`), "utf8"))
    expect(state.activeSubagents).toEqual([])
    expect(state.finishedSubagents.sort()).toEqual(["one", "two"])
    await hook("SessionEnd", { reason: "prompt_input_exit" })
    await hook("SubagentStart", { agent_id: "late" })
    expect(listClaudeEntries(store)[0]!.terminal).toBe("closed")
  }))

test("Claude scopes a child's native background Bash IDs to its principal without retaining tool output", () =>
  fixture(async (env, hook) => {
    await hook("SessionStart")
    await hook("UserPromptSubmit")
    await hook("SubagentStart", { agent_id: "child" })
    const folder = join(env.CLAUDE_CONFIG_DIR!, "projects", "fixture", "session-one", "subagents")
    await mkdir(folder, { recursive: true })
    const childPath = join(folder, "agent-child.jsonl")
    await writeFile(childPath, "")
    await hook("PostToolUse", {
      agent_id: "child", transcript_path: childPath, cwd: "/child-worktree", tool_name: "Bash",
      tool_response: { backgroundTaskId: "owned", stdout: "secret output", stderr: "secret error" },
    })
    await hook("PostToolUse", {
      agent_id: "stranger", tool_name: "Bash", tool_response: { backgroundTaskId: "unowned" },
    })
    const runtime = join(env.XDG_RUNTIME_DIR!, "opencode-session-tracker-v2")
    const statePath = join(runtime, `.${claudeInstance(binding)}.state`)
    expect(JSON.parse(await readFile(statePath, "utf8")).subagentTasks).toEqual({ child: ["owned"] })
    const background_tasks = [{ id: "owned", type: "shell", status: "running" }]
    await hook("SubagentStop", { agent_id: "child", background_tasks })
    await hook("Stop", { background_tasks })
    const state = JSON.parse(await readFile(statePath, "utf8"))
    expect(state.activity).toBe("working")
    expect(state.activeSubagents).toEqual(["child"])
    expect(JSON.stringify(state)).not.toContain("secret")
    expect(listClaudeEntries(defaultClaudeStorePath(env))[0]!.directory).toBe("/project")
    await hook("SubagentStart", { agent_id: "child" })
    await hook("SubagentStop", { agent_id: "child", background_tasks: [] })
    await hook("Stop", { background_tasks: [] })
    expect(JSON.parse(await readFile(statePath, "utf8")).activity).toBe("stopped")
  }))
test("Claude lifecycle preserves crash recovery, excludes children and only explicit quit closes terminal", () =>
  fixture(async (env, hook) => {
    const path = defaultClaudeStorePath(env)
    await hook("SessionStart")
    expect(listClaudeRecoverySessions(path)).toHaveLength(0)
    await hook("UserPromptSubmit")
    expect(listClaudeRecoverySessions(path)).toHaveLength(1)
    await hook("Stop")
    await hook("SessionEnd", { reason: "other" })
    expect(listClaudeRecoverySessions(path)).toHaveLength(1)
    await hook("SessionStart")
    await hook("SessionEnd", { reason: "prompt_input_exit" })
    expect(listClaudeRecoverySessions(path)).toHaveLength(0)
    await hook("PostToolUse")
    expect(listClaudeRecoverySessions(path)).toHaveLength(0)
    await hook("SessionStart", { session_id: "child", agent_id: "agent" })
    expect(listClaudeEntries(path)).toHaveLength(1)
    await hook("UserPromptSubmit", {
      session_id: "child",
      transcript_path: "/project/subagents/agent-child.jsonl",
    })
    expect(listClaudeEntries(path)).toHaveLength(1)
  }))
test("Claude organization remains on resume, reactivates on input, and preserves priority and recovery metadata", () =>
  fixture(async (env, hook) => {
    const path = defaultClaudeStorePath(env)
    await hook("SessionStart")
    expect(cycleClaudeLifecycle(path, "session-one")).toBe("archived")
    await hook("SessionStart")
    expect(listClaudeEntries(path)[0]!.lifecycle).toBe("archived")
    setClaudePriorities(path, [
      { sessionID: "session-one", priority: 7, expectedPriority: 0 },
    ])
    expect(() =>
      setClaudePriorities(path, [
        { sessionID: "session-one", priority: 8, expectedPriority: 0 },
      ]),
    ).toThrow()
    expect(
      saveClaudeRecoveryInfoResult(path, "session-one", {
        placement: { slot: 4, output: "DP-1", monitorIndex: 0 },
      }),
    ).toBe("changed")
    await hook("UserPromptSubmit")
    const row = listClaudeEntries(path)[0]!
    expect(row.lifecycle).toBe("open")
    expect(row.priority).toBe(7)
    expect(row.recovery?.placement?.slot).toBe(4)
    expect(row.updatedAt).toBe(1000)
  }))
test("Claude parallel tools do not clear pending questions and snapshots share client identity", () =>
  fixture(async (env, hook) => {
    await hook("SessionStart")
    await hook("PreToolUse", {
      tool_name: "AskUserQuestion",
      tool_use_id: "question",
    })
    await hook("PostToolUse", { tool_name: "Read", tool_use_id: "read" })
    const snapshotPath = join(
      env.XDG_RUNTIME_DIR!,
      "opencode-session-tracker-v2",
      `${claudeInstance(binding)}.json`,
    )
    let snapshot = parseSnapshot(
      JSON.parse(await readFile(snapshotPath, "utf8")),
    )!
    expect(snapshot.observation.activity).toBe("asking")
    expect(snapshot.claudeHome).toBe(env.CLAUDE_CONFIG_DIR!)
    await hook("PostToolUse", {
      tool_name: "AskUserQuestion",
      tool_use_id: "question",
    })
    snapshot = parseSnapshot(JSON.parse(await readFile(snapshotPath, "utf8")))!
    expect(snapshot.observation.activity).toBe("working")
    expect(sessionRef(sessionKey(snapshot.observation))).toEqual({
      client: "claude",
      sessionID: "session-one",
    })
    expect(resumeCommand(snapshot.observation)).toEqual([
      "claude-tracked",
      "--dangerously-skip-permissions",
      "--resume",
      "session-one",
    ])
    const rows = await loadListing({
      databasePath: join(env.HOME!, "missing.sqlite"),
      includeClaude: true,
      claudeStorePath: defaultClaudeStorePath(env),
      includeCodex: true,
      codexDatabasePath: join(env.HOME!, "missing-codex.sqlite"),
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.client).toBe("claude")
  }))
function stat(name: string, parent: number, ticks: string) {
  return (
    `123 (${name}) S ${parent} ` + Array(17).fill("0").join(" ") + ` ${ticks}`
  )
}
test("Claude process binding validates native/node CLI ancestry and excludes print mode", async () => {
  const reader = {
    bootID: async () => "boot",
    stat: async (pid: number) =>
      pid === 3 ? stat("claude", 2, "55") : stat("kitty", 1, "11"),
    exe: async () => "/opt/claude",
    argv: async () => ["claude"],
  }
  expect((await findClaudeBinding(reader, 3))?.process.pid).toBe(3)
  expect(
    await findClaudeBinding(
      { ...reader, argv: async () => ["claude", "--print", "hello"] },
      3,
    ),
  ).toBeUndefined()
  expect(
    await findClaudeBinding(
      {
        ...reader,
        exe: async () => "/usr/bin/node",
        argv: async () => ["node", "/some/untrusted/cli.js"],
      },
      3,
    ),
  ).toBeUndefined()
  expect(
    (
      await findClaudeBinding(
        {
          ...reader,
          exe: async () => "/usr/bin/node",
          argv: async () => [
            "node",
            "/lib/node_modules/@anthropic-ai/claude-code/cli.js",
          ],
        },
        3,
      )
    )?.process.pid,
  ).toBe(3)
})

test("Claude archive/stash/keep save before exit and only signal a verified live principal", async () => {
  const { commandClaude } = await import("./hooks")
  for (const action of ["archived", "stashed", "keep"] as const)
    await fixture(async (env, hook) => {
      await hook("SessionStart", { session_title: "Native title" })
      let exited = false
      await commandClaude(action, env, {
        binding: async () => binding,
        alive: async () => true,
        exit: async () => {
          const row = listClaudeEntries(defaultClaudeStorePath(env))[0]!
          expect(row.title).toBe("Native title")
          expect(row.terminal).toBe(action === "keep" ? "open" : "closed")
          expect(row.lifecycle).toBe(action === "keep" ? "open" : action)
          // Reenter the same lock as SessionEnd would: it must already be released.
          await hook("SessionEnd", { reason: "other" })
          exited = true
        },
      })
      expect(exited).toBe(true)
    })
})

test("malformed or unavailable Claude observations cannot establish terminal intent", () =>
  fixture(async (env) => {
    const options = { env, binding: async () => binding }
    for (const input of [
      null,
      {},
      {
        session_id: "../bad",
        cwd: "/project",
        hook_event_name: "SessionStart",
      },
      { session_id: "id", cwd: "relative", hook_event_name: "SessionStart" },
    ])
      await handleClaudeHook(input, options)
    await handleClaudeHook(
      { session_id: "id", cwd: "/project", hook_event_name: "SessionStart" },
      { env, binding: async () => undefined },
    )
    expect(listClaudeEntries(defaultClaudeStorePath(env))).toEqual([])
  }))

test("PermissionRequest without tool_use_id clears after its tool completes; API failure stops activity", () =>
  fixture(async (env, hook) => {
    await hook("SessionStart")
    await hook("PreToolUse", { tool_name: "Bash", tool_use_id: "bash-one" })
    await hook("PermissionRequest", { tool_name: "Bash" })
    const snapshot = () =>
      Bun.file(
        join(
          env.XDG_RUNTIME_DIR!,
          "opencode-session-tracker-v2",
          `${claudeInstance(binding)}.json`,
        ),
      ).json()
    expect((await snapshot()).observation.activity).toBe("asking")
    await hook("PostToolUse", { tool_name: "Bash", tool_use_id: "bash-one" })
    expect((await snapshot()).observation.activity).toBe("working")
    await hook("StopFailure")
    expect((await snapshot()).observation.activity).toBe("stopped")
    await hook("Elicitation", { elicitation_id: "form-one" })
    expect((await snapshot()).observation.activity).toBe("asking")
    await hook("PostToolUse", { tool_name: "Read", tool_use_id: "read" })
    expect((await snapshot()).observation.activity).toBe("asking")
    await hook("ElicitationResult", { elicitation_id: "form-one" })
    expect((await snapshot()).observation.activity).toBe("working")
  }))

test("slash keep submission does not reactivate an archived conversation before local command expansion", () =>
  fixture(async (env, hook) => {
    const { commandClaude } = await import("./hooks")
    await hook("SessionStart")
    cycleClaudeLifecycle(defaultClaudeStorePath(env), "session-one")
    await hook("UserPromptSubmit", { prompt: "/keep" })
    await commandClaude("keep", env, {
      binding: async () => binding,
      alive: async () => true,
      exit: async () => {},
    })
    const row = listClaudeEntries(defaultClaudeStorePath(env))[0]!
    expect(row.lifecycle).toBe("archived")
    expect(row.terminal).toBe("open")
  }))

test("Claude titles come from native transcript titles without downgrading a custom title", () =>
  fixture(async (env, hook) => {
    const store = defaultClaudeStorePath(env)
    const transcript = join(env.CLAUDE_CONFIG_DIR!, "projects", "fixture", "session-one.jsonl")
    const title = () => listClaudeEntries(store)[0]!.title
    const append = async (...rows: Record<string, unknown>[]) =>
      writeFile(transcript, rows.map((row) => JSON.stringify({ sessionId: "session-one", ...row }) + "\n").join(""), { flag: "a" })
    await hook("SessionStart")
    expect(title()).toBe("Claude · project")
    await append(
      { type: "ai-title", aiTitle: "Foreign", sessionId: "other" },
      { type: "user", message: { content: "ai-title" } },
      { type: "ai-title", aiTitle: "  First idea " },
    )
    await hook("PreToolUse")
    expect(title()).toBe("First idea")
    await append({ type: "ai-title", aiTitle: "Better idea" }, { type: "ai-title", aiTitle: 7 })
    await hook("Stop")
    expect(title()).toBe("Better idea")
    await append({ type: "custom-title", customTitle: "my-name" }, { type: "ai-title", aiTitle: "Later idea" })
    await hook("Stop")
    expect(title()).toBe("my-name")
    // A huge turn can push the custom marker out of the bounded tail window.
    await append({ type: "user", message: { content: "x".repeat(300_000) } }, { type: "ai-title", aiTitle: "Tail idea" })
    await hook("Stop")
    expect(title()).toBe("my-name")
    await hook("Stop", { session_title: "Hook name" })
    expect(title()).toBe("Hook name")
    await writeFile(transcript, "not json\n")
    await hook("Stop")
    expect(title()).toBe("Hook name")
  }))

test("Claude transcript titles are read only from the principal transcript", () =>
  fixture(async (env, hook) => {
    const foreign = join(env.HOME!, "session-one.jsonl")
    await writeFile(foreign, JSON.stringify({ type: "ai-title", aiTitle: "Foreign", sessionId: "session-one" }) + "\n")
    await hook("SessionStart", { transcript_path: foreign })
    expect(listClaudeEntries(defaultClaudeStorePath(env))[0]!.title).toBe("Claude · project")
  }))

test("a background fork is listed with its source, named by its job and follows Claude after a directory change", () =>
  fixture(async (env, hook) => {
    const store = defaultClaudeStorePath(env)
    const job = join(env.CLAUDE_CONFIG_DIR!, "jobs", "fork-one")
    await mkdir(job, { recursive: true })
    const state = (extra: Record<string, unknown> = {}) => writeFile(join(job, "state.json"), JSON.stringify({
      sessionId: "fork-one", forkSessionId: "fork-one", forkParentSessionId: "session-one",
      name: "Source topic ⑂", nameSource: "auto", intent: "private prompt", ...extra,
    }))
    await state()
    const forkBinding = { ...binding, process: { ...binding.process, pid: 654 } }
    const fork = (event: string, extra: Record<string, unknown> = {}, background = true) =>
      handleClaudeHook(
        { session_id: "fork-one", cwd: "/repo/main", hook_event_name: event, ...extra },
        {
          env: background ? { ...env, CLAUDE_CODE_SESSION_KIND: "bg", CLAUDE_JOB_DIR: job } : env,
          binding: async () => forkBinding,
          now: () => 2000,
        },
      )
    const row = () => listClaudeEntries(store).find((entry) => entry.sessionID === "fork-one")!
    await hook("SessionStart", { cwd: "/repo/worktree" })
    await fork("SessionStart")
    expect(row()).toMatchObject({ directory: "/repo/worktree", title: "Source topic ⑂", titleSource: "ai", backgroundJob: "fork-one" })
    expect(JSON.stringify(row())).not.toContain("private prompt")
    // Claude still reports its own placement: the row stays with its source.
    await fork("UserPromptSubmit")
    expect(row().directory).toBe("/repo/worktree")
    await fork("CwdChanged", { old_cwd: "/repo/main", new_cwd: "/repo/other" })
    expect(row()).toMatchObject({ directory: "/repo/other", lastActivityAt: 2000 })
    expect(row().forkStartDirectory).toBeUndefined()
    // Once Claude moved, returning to the first directory is a real choice.
    await fork("CwdChanged", { old_cwd: "/repo/other", new_cwd: "/repo/main" })
    expect(row().directory).toBe("/repo/main")
    await state({ name: "Renamed", nameSource: "user" })
    await fork("Stop")
    expect(row()).toMatchObject({ title: "Renamed", titleSource: "custom" })
    // Resumed in a terminal, it is no longer a background session.
    await fork("SessionStart", {}, false)
    expect(row().backgroundJob).toBeUndefined()
    expect(row().title).toBe("Renamed")
  }))

test("a job record that is foreign, outside the Claude home or without a tracked source establishes nothing", () =>
  fixture(async (env) => {
    const store = defaultClaudeStorePath(env)
    const jobs = join(env.CLAUDE_CONFIG_DIR!, "jobs")
    const outside = join(env.HOME!, "elsewhere", "fork-one")
    await mkdir(join(jobs, "other"), { recursive: true })
    await mkdir(join(jobs, "fork-one"), { recursive: true })
    await mkdir(outside, { recursive: true })
    const record = { sessionId: "fork-one", forkSessionId: "fork-one", forkParentSessionId: "untracked", name: "Job name" }
    await writeFile(join(jobs, "other", "state.json"), JSON.stringify({ ...record, sessionId: "other", name: "Foreign" }))
    await writeFile(join(outside, "state.json"), JSON.stringify(record))
    await writeFile(join(jobs, "fork-one", "state.json"), JSON.stringify(record))
    const start = (session: string, directory: string, kind = "bg") =>
      handleClaudeHook(
        { session_id: session, cwd: "/repo/main", hook_event_name: "SessionStart" },
        {
          env: { ...env, CLAUDE_CODE_SESSION_KIND: kind, CLAUDE_JOB_DIR: directory },
          binding: async () => ({ ...binding, process: { ...binding.process, pid: session.length } }),
          now: () => 1,
        },
      )
    await start("fork-a", join(jobs, "other"))
    await start("fork-bb", outside)
    await start("fork-ccc", join(jobs, "fork-one"), "interactive")
    for (const entry of listClaudeEntries(store))
      expect(entry).toMatchObject({ directory: "/repo/main", title: "Claude · main" })
    expect(listClaudeEntries(store).some((entry) => entry.backgroundJob)).toBe(false)
    await start("fork-one", join(jobs, "fork-one"))
    expect(listClaudeEntries(store).find((entry) => entry.sessionID === "fork-one"))
      .toMatchObject({ directory: "/repo/main", title: "Job name", backgroundJob: "fork-one" })
  }))

test("a background conversation is attached while Claude keeps its job and resumed afterwards", () =>
  fixture(async (env) => {
    const job = join(env.CLAUDE_CONFIG_DIR!, "jobs", "abc12345")
    expect(claudeAttachTarget({ backgroundJob: "abc12345" }, env)).toBeUndefined()
    await mkdir(job, { recursive: true })
    await writeFile(join(job, "state.json"), "{}")
    expect(claudeAttachTarget({ backgroundJob: "abc12345" }, env)).toBe("abc12345")
    expect(claudeAttachTarget({}, env)).toBeUndefined()
    expect(claudeAttachTarget({ backgroundJob: "../abc12345" }, env)).toBeUndefined()
    expect(resumeCommand({ client: "claude", sessionID: "native", attach: "abc12345" })).toEqual(["claude-tracked", "attach", "abc12345"])
    expect(resumeCommand({ client: "claude", sessionID: "native" })).toEqual(["claude-tracked", "--dangerously-skip-permissions", "--resume", "native"])
    expect(() => resumeCommand({ client: "claude", sessionID: "native", attach: "a b" })).toThrow()
  }))
