import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { RootCatalogRow } from "../catalog"
import { handleCodexHook, type CodexHookPorts } from "./hooks"
import { parseCodexHook, reduceHookActivity } from "./hook-state"
import { requestAutoArchive } from "./auto-archive"
import { runtimeDirectory, runtimePaths, writeRuntime, type CodexBinding } from "./runtime"

const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
const binding: CodexBinding = {
  process: { pid: 120, startTicks: "8000", bootID: "test-boot" },
  kitty: { pid: 100, startTicks: "1000", bootID: "test-boot" },
}
const row: RootCatalogRow = { client: "codex", sessionID: "root", directory: "/work", title: "Example", updatedAt: 1,
  lifecycle: "open", terminal: null, schemaVersion: null, priority: 0, lastActivityAt: 1, degraded: false }
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "codex-hook-test-")); dirs.push(directory)
  const env = { XDG_RUNTIME_DIR: directory, CODEX_HOME: join(directory, "home") }
  const calls: string[] = []
  let stored = { ...row }
  const ports: CodexHookPorts = {
    binding: async () => binding,
    alive: async () => true,
    root: (_db, id) => id === "root" ? stored : undefined,
    resolve: (_db, id, transcript) => id === "root" && transcript === "/root.jsonl" ? id : undefined,
    open: async (_db, _home, id, interaction) => {
      calls.push(id)
      stored = { ...stored, schemaVersion: 1, terminal: "open", ...(interaction ? { lifecycle: "open" } : {}) }
      return { schemaVersion: 1, sessionID: id, lifecycle: stored.lifecycle, terminal: "open", priority: stored.priority }
    },
    now: () => 100,
    exit: async () => {
      const paths = runtimePaths(runtimeDirectory(env), binding)
      expect(stored).toMatchObject({ lifecycle: "archived", terminal: "closed" })
      expect(JSON.parse(await readFile(paths.state, "utf8"))).toMatchObject({ closedExplicitly: true, exitTitle: "Example" })
      expect(await Bun.file(paths.snapshot).exists()).toBe(false)
      expect(await Bun.file(join(runtimeDirectory(env), "catalog.changed")).exists()).toBe(true)
      calls.push("exit")
    },
    archive: async (_db, _home, id) => {
      calls.push(`archive:${id}`)
      stored = { ...stored, lifecycle: "archived", terminal: "closed" }
      return { schemaVersion: 1, sessionID: id, lifecycle: "archived", terminal: stored.terminal ?? undefined, priority: stored.priority }
    },
  }
  const hook = (event: string, extras = {}) => handleCodexHook({ session_id: "root", cwd: "/work", transcript_path: "/root.jsonl", hook_event_name: event, ...extras }, { env, ports })
  const paths = runtimePaths(runtimeDirectory(env), binding)
  const snapshot = async () => JSON.parse(await readFile(paths.snapshot, "utf8"))
  return { env, calls, ports, hook, paths, snapshot, get stored() { return stored },
    organize: (lifecycle: RootCatalogRow["lifecycle"]) => { stored = { ...stored, lifecycle } } }
}
test("a user prompt reopens archived or stashed roots, including organization changed while the TUI is open", async () => {
  for (const lifecycle of ["archived", "stashed"] as const) {
    const s = await setup()
    s.organize(lifecycle)
    await s.hook("SessionStart", { source: "resume" })
    expect(s.stored.lifecycle).toBe(lifecycle)
    await s.hook("UserPromptSubmit", { turn_id: "one" })
    expect(s.stored.lifecycle).toBe("open")
    expect((await s.snapshot()).observation).toMatchObject({ lifecycle: "open", terminal: "open", activity: "working" })
    s.organize(lifecycle)
    await s.hook("PostToolUse", { turn_id: "one" })
    await s.hook("Stop", { turn_id: "one" })
    expect(s.stored.lifecycle).toBe(lifecycle)
    await s.hook("UserPromptSubmit", { turn_id: "two" })
    expect(s.stored.lifecycle).toBe("open")
    const writes = s.calls.length
    await s.hook("UserPromptSubmit", { turn_id: "three" })
    expect(s.calls).toHaveLength(writes)
  }
})
test("a child's prompt and a queued prompt after an explicit close cannot reopen the root", async () => {
  const s = await setup()
  s.organize("archived")
  await s.hook("SessionStart")
  await s.hook("UserPromptSubmit", { agent_id: "child" })
  await s.hook("UserPromptSubmit", { transcript_path: "/child.jsonl" })
  expect(s.stored.lifecycle).toBe("archived")
  await writeRuntime(s.paths.state, { schemaVersion: 1, sessionID: "root", binding, activity: "stopped", opened: true, closedExplicitly: true })
  await s.hook("UserPromptSubmit")
  expect(s.stored.lifecycle).toBe("archived")
  expect(s.calls).toHaveLength(1)
})
test("failed reactivation keeps the archived observation and retries on the next prompt", async () => {
  const s = await setup()
  s.organize("archived")
  await s.hook("SessionStart")
  const open = s.ports.open
  s.ports.open = async () => { throw new Error("disk full") }
  await expect(s.hook("UserPromptSubmit")).rejects.toThrow("disk full")
  expect(s.stored.lifecycle).toBe("archived")
  expect((await s.snapshot()).observation.lifecycle).toBe("archived")
  s.ports.open = open
  await s.hook("UserPromptSubmit")
  expect(s.stored.lifecycle).toBe("open")
})
test("question replies and manual compaction reactivate, but background tools and automatic compaction do not", async () => {
  const s = await setup()
  await s.hook("UserPromptSubmit", { turn_id: "one" })
  await s.hook("PreToolUse", { turn_id: "one", tool_name: "request_user_input" })
  s.organize("stashed")
  await s.hook("PostToolUse", { turn_id: "one", tool_name: "Bash" })
  await s.hook("PostToolUse", { turn_id: "older", tool_name: "request_user_input" })
  expect(s.stored.lifecycle).toBe("stashed")
  await s.hook("PostToolUse", { turn_id: "one", tool_name: "request_user_input" })
  expect(s.stored.lifecycle).toBe("open")
  s.organize("archived")
  await s.hook("PreCompact", { turn_id: "one", trigger: "auto" })
  await s.hook("PostCompact", { turn_id: "one", trigger: "auto" })
  expect(s.stored.lifecycle).toBe("archived")
  await s.hook("PreCompact", { turn_id: "manual", trigger: "manual" })
  expect(s.stored.lifecycle).toBe("open")
})

test("publishing an asynchronous question keeps asking without treating publication as a user reply", async () => {
  const s = await setup()
  const question = { turn_id: "one", tool_name: "functions.request_user_input_async", tool_use_id: "question" }
  await s.hook("UserPromptSubmit", { turn_id: "one" })
  await s.hook("PreToolUse", question)
  expect((await s.snapshot()).observation.activity).toBe("asking")
  s.organize("stashed")
  const writes = s.calls.length
  await s.hook("PostToolUse", { ...question, tool_response: { accepted: true } })
  expect((await s.snapshot()).observation).toMatchObject({ activity: "asking", lifecycle: "stashed" })
  expect(s.stored.lifecycle).toBe("stashed")
  expect(s.calls).toHaveLength(writes)
})

test("an asynchronous question survives parallel tools, Stop, and automatic compaction", async () => {
  const s = await setup()
  const question = { turn_id: "one", tool_name: "request_user_input_async", tool_use_id: "question" }
  await s.hook("UserPromptSubmit", { turn_id: "one" })
  await s.hook("PreToolUse", question)
  await s.hook("PostToolUse", { ...question, tool_response: { accepted: true } })
  const events: Array<[string, Record<string, unknown>]> = [
    ["PreToolUse", { tool_name: "functions.exec", tool_use_id: "background" }],
    ["PostToolUse", { tool_name: "functions.exec", tool_use_id: "background" }],
    ["Stop", {}],
    ["PreCompact", { trigger: "auto" }],
    ["PostCompact", { trigger: "auto" }],
    ["SessionStart", { source: "compact" }],
  ]
  for (const [event, extras] of events) {
    await s.hook(event, { turn_id: "one", ...extras })
    expect((await s.snapshot()).observation.activity).toBe("asking")
  }
  expect(s.calls).toEqual(["root"])
})

test("a user prompt or interrupt clears an asynchronous question without late publication reviving it", async () => {
  for (const event of ["UserPromptSubmit", "Interrupt"]) {
    const s = await setup()
    const question = { turn_id: "one", tool_name: "request_user_input_async", tool_use_id: "question" }
    await s.hook("UserPromptSubmit", { turn_id: "one" })
    await s.hook("PreToolUse", question)
    await s.hook("PostToolUse", { ...question, tool_response: { accepted: true } })
    const turn = event === "UserPromptSubmit" ? "two" : "one"
    await s.hook(event, { turn_id: turn })
    expect((await s.snapshot()).observation.activity).toBe(event === "UserPromptSubmit" ? "working" : "stopped")
    await s.hook("PostToolUse", { ...question, tool_response: { accepted: true } })
    expect((await s.snapshot()).observation.activity).not.toBe("asking")
    await s.hook("PreToolUse", { turn_id: turn, tool_name: "Bash", tool_use_id: "next-tool" })
    expect((await s.snapshot()).observation.activity).toBe("working")
    await s.hook("Stop", { turn_id: turn })
    expect((await s.snapshot()).observation.activity).toBe("stopped")
  }
})

test("child prompts, interruptions, and question completions cannot clear the root's pending question", async () => {
  const s = await setup()
  const question = { turn_id: "one", tool_name: "request_user_input", tool_use_id: "question" }
  await s.hook("UserPromptSubmit", { turn_id: "one" })
  await s.hook("PreToolUse", question)
  for (const identity of [{ agent_id: "child" }, { session_id: "child" }, { transcript_path: "/child.jsonl" }]) {
    await s.hook("UserPromptSubmit", { turn_id: "two", ...identity })
    await s.hook("Interrupt", { turn_id: "one", ...identity })
    await s.hook("PostToolUse", { ...question, ...identity })
    expect((await s.snapshot()).observation.activity).toBe("asking")
  }
  await s.hook("PostToolUse", question)
  expect((await s.snapshot()).observation.activity).toBe("working")
})

test("synchronous question completions clear only their own request while parallel questions remain", async () => {
  const s = await setup()
  const question = { turn_id: "one", tool_name: "functions.request_user_input" }
  await s.hook("UserPromptSubmit", { turn_id: "one" })
  await s.hook("PreToolUse", { ...question, tool_use_id: "first" })
  await s.hook("PreToolUse", { ...question, tool_use_id: "second" })
  s.organize("stashed")
  await s.hook("PostToolUse", { turn_id: "one", tool_name: "Bash", tool_use_id: "background" })
  expect((await s.snapshot()).observation.activity).toBe("asking")
  expect(s.stored.lifecycle).toBe("stashed")
  await s.hook("PostToolUse", { ...question, tool_use_id: "unrelated" })
  expect((await s.snapshot()).observation.activity).toBe("asking")
  await s.hook("PostToolUse", { ...question, tool_use_id: "first" })
  expect((await s.snapshot()).observation.activity).toBe("asking")
  expect(s.stored.lifecycle).toBe("open")
  await s.hook("PostToolUse", { ...question, tool_use_id: "first" })
  expect((await s.snapshot()).observation.activity).toBe("asking")
  await s.hook("PostToolUse", { ...question, tool_use_id: "second" })
  expect((await s.snapshot()).observation.activity).toBe("working")
})

test("a rejected asynchronous question does not leave a pending question or reactivate organization", async () => {
  const s = await setup()
  const question = { turn_id: "one", tool_name: "request_user_input_async", tool_use_id: "question" }
  await s.hook("UserPromptSubmit", { turn_id: "one" })
  await s.hook("PreToolUse", question)
  s.organize("archived")
  await s.hook("PostToolUse", { ...question, tool_response: { accepted: false } })
  expect((await s.snapshot()).observation.activity).toBe("working")
  expect(s.stored.lifecycle).toBe("archived")
  await s.hook("Stop", { turn_id: "one" })
  expect((await s.snapshot()).observation.activity).toBe("stopped")
})

test("a root binds the TUI and opens durable intent once, then publishes events", async () => {
  const s = await setup()
  await s.hook("SessionStart", { source: "resume" })
  expect(s.calls).toEqual(["root"])
  expect((await s.snapshot()).observation).toMatchObject({ client: "codex", sessionID: "root", activity: "stopped", terminal: "open" })
  expect((await s.snapshot()).process).toEqual(binding.process)
  await s.hook("UserPromptSubmit", { turn_id: "one" })
  expect((await s.snapshot()).observation.activity).toBe("working")
  await s.hook("PermissionRequest", { turn_id: "one" })
  expect((await s.snapshot()).observation.activity).toBe("asking")
  await s.hook("PostToolUse", { turn_id: "one" })
  expect((await s.snapshot()).observation.activity).toBe("working")
  await s.hook("Stop", { turn_id: "one" })
  expect((await s.snapshot()).observation.activity).toBe("stopped")
  expect(s.calls).toEqual(["root"])
})
test("empty sessions wait for native persistence and the next event retries", async () => {
  const s = await setup()
  s.ports.root = () => undefined
  await s.hook("SessionStart")
  expect(s.calls).toEqual([])
  expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
  s.ports.root = () => row
  await s.hook("UserPromptSubmit")
  expect(s.calls).toEqual(["root"])
  expect((await s.snapshot()).observation.activity).toBe("working")
})
test("child events cannot modify principal activity", async () => {
  const s = await setup()
  await s.hook("UserPromptSubmit")
  await s.hook("PermissionRequest", { session_id: "child" })
  await s.hook("PermissionRequest", { agent_id: "child" })
  await s.hook("PermissionRequest", { transcript_path: "/child.jsonl" })
  await s.hook("PermissionRequest", { transcript_path: null })
  await s.hook("SubagentStop", { agent_id: "child" })
  expect((await s.snapshot()).observation.activity).toBe("working")
  expect(s.calls).toEqual(["root"])
})
test("foreign or unidentified session ends cannot remove the root's presence", async () => {
  for (const extras of [
    { transcript_path: "/child.jsonl" },
    { transcript_path: "/unknown.jsonl" },
    { transcript_path: null },
    { transcript_path: undefined },
    { agent_id: "child" },
    { session_id: "child" },
  ]) {
    const s = await setup()
    await s.hook("UserPromptSubmit", { turn_id: "one" })
    const before = await readFile(s.paths.state, "utf8")
    await s.hook("SessionEnd", extras)
    expect(await readFile(s.paths.state, "utf8")).toBe(before)
    expect((await s.snapshot()).observation.activity).toBe("working")
    await s.hook("UserPromptSubmit", { turn_id: "two" })
    expect((await s.snapshot()).observation.activity).toBe("working")
    expect(JSON.parse(await readFile(s.paths.state, "utf8"))).toMatchObject({ turnID: "two" })
    expect(s.calls).toEqual(["root"])
  }
})
test("a verified root end removes presence and preserves finalization without background revival", async () => {
  const s = await setup()
  await s.hook("SessionStart")
  await s.hook("SessionEnd")
  expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
  expect(JSON.parse(await readFile(s.paths.state, "utf8"))).toMatchObject({ sessionID: "root", binding, ended: true })
  for (const [event, extras] of [
    ["PostToolUse", {}], ["Stop", {}], ["Interrupt", {}], ["PermissionRequest", {}],
    ["PreCompact", { trigger: "auto" }], ["PostCompact", { trigger: "auto" }],
    ["SessionStart", { source: "compact" }],
  ] as const) {
    await s.hook(event, extras)
    expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
    expect(JSON.parse(await readFile(s.paths.state, "utf8"))).toMatchObject({ ended: true })
  }
  expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
  expect(s.stored.terminal).toBe("open")
  expect(s.calls).toEqual(["root"])
})
test("a verified root prompt recovers an ended live TUI and clears stale question state", async () => {
  const s = await setup()
  await s.hook("UserPromptSubmit", { turn_id: "one" })
  await s.hook("PreToolUse", { turn_id: "one", tool_name: "request_user_input_async", tool_use_id: "old-question" })
  await s.hook("SessionEnd")
  s.organize("archived")
  const checked: CodexBinding[] = []
  s.ports.alive = async (value) => { checked.push(value); return true }
  await s.hook("UserPromptSubmit", { turn_id: "two" })
  expect(checked).toContainEqual(binding)
  expect((await s.snapshot()).observation).toMatchObject({ activity: "working", lifecycle: "open", terminal: "open" })
  const runtime = JSON.parse(await readFile(s.paths.state, "utf8"))
  expect(runtime).toMatchObject({ sessionID: "root", binding, turnID: "two" })
  expect(runtime).not.toHaveProperty("ended")
  expect(runtime).not.toHaveProperty("pendingQuestions")
})
test("verified startup and resume events recover an ended live root with idle activity", async () => {
  for (const source of ["startup", "resume"]) {
    const s = await setup()
    await s.hook("UserPromptSubmit", { turn_id: "old" })
    await s.hook("SessionEnd")
    const checked: CodexBinding[] = []
    s.ports.alive = async (value) => { checked.push(value); return true }
    await s.hook("SessionStart", { source })
    expect(checked).toContainEqual(binding)
    expect((await s.snapshot()).observation).toMatchObject({ activity: "stopped", terminal: "open" })
    expect(JSON.parse(await readFile(s.paths.state, "utf8"))).not.toHaveProperty("ended")
  }
})
test("foreign prompts and unverified starts cannot recover an ended root", async () => {
  for (const [event, extras] of [
    ["UserPromptSubmit", { transcript_path: "/child.jsonl" }],
    ["UserPromptSubmit", { transcript_path: undefined }],
    ["UserPromptSubmit", { agent_id: "child" }],
    ["SessionStart", { source: "resume", transcript_path: "/child.jsonl" }],
    ["SessionStart", { source: "startup", transcript_path: "/unknown.jsonl" }],
    ["SessionStart", { source: "resume", transcript_path: undefined }],
    ["SessionStart", { source: "compact" }],
    ["SessionStart", { source: "unknown" }],
    ["SessionStart", {}],
  ] as const) {
    const s = await setup()
    await s.hook("SessionStart")
    await s.hook("SessionEnd")
    const before = await readFile(s.paths.state, "utf8")
    await s.hook(event, extras)
    expect(await readFile(s.paths.state, "utf8")).toBe(before)
    expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
    expect(s.calls).toEqual(["root"])
    await s.hook("UserPromptSubmit", { turn_id: "new-root-turn" })
    expect((await s.snapshot()).observation.activity).toBe("working")
  }
})
test("a dead or recycled process identity cannot recover ended presence", async () => {
  for (const [event, extras] of [
    ["UserPromptSubmit", { turn_id: "new-root-turn" }],
    ["SessionStart", { source: "startup" }],
    ["SessionStart", { source: "resume" }],
  ] as const) {
    const s = await setup()
    await s.hook("SessionStart")
    await s.hook("SessionEnd")
    const before = await readFile(s.paths.state, "utf8")
    const checked: CodexBinding[] = []
    s.ports.alive = async (value) => { checked.push(value); return false }
    await s.hook(event, extras)
    expect(checked).toContainEqual(binding)
    expect(await readFile(s.paths.state, "utf8")).toBe(before)
    expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
    expect(s.calls).toEqual(["root"])
  }
})
test("a live current process cannot recover ended state owned by a different binding", async () => {
  for (const previousBinding of [
    { ...binding, process: { ...binding.process, startTicks: "8001" } },
    { ...binding, process: { ...binding.process, bootID: "previous-boot" } },
    { ...binding, kitty: { ...binding.kitty!, pid: 101 } },
  ]) {
    const s = await setup()
    await s.hook("SessionStart")
    await s.hook("SessionEnd")
    await writeRuntime(s.paths.state, {
      schemaVersion: 1, sessionID: "root", binding: previousBinding, activity: "stopped", opened: true, ended: true,
    })
    const before = await readFile(s.paths.state, "utf8")
    s.ports.alive = async () => true
    for (const [event, extras] of [
      ["UserPromptSubmit", { turn_id: "new-root-turn" }], ["SessionStart", { source: "resume" }],
    ] as const) {
      await s.hook(event, extras)
      expect(await readFile(s.paths.state, "utf8")).toBe(before)
      expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
      expect(s.calls).toEqual(["root"])
    }
  }
})
test("process death during a durable reopen cannot publish recovered presence", async () => {
  for (const [event, extras] of [
    ["UserPromptSubmit", { turn_id: "new-root-turn" }], ["SessionStart", { source: "resume" }],
  ] as const) {
    const s = await setup()
    await s.hook("SessionStart")
    await s.hook("SessionEnd")
    s.organize("archived")
    const before = await readFile(s.paths.state, "utf8")
    let alive = true
    const checks: boolean[] = []
    s.ports.alive = async () => { checks.push(alive); return alive }
    const open = s.ports.open
    s.ports.open = async (...args) => {
      const stored = await open(...args)
      alive = false
      return stored
    }
    await s.hook(event, extras)
    expect(checks).toEqual([true, false])
    expect(s.calls).toEqual(["root", "root"])
    expect(await readFile(s.paths.state, "utf8")).toBe(before)
    expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
  }
})
test("explicit close and keep intent take precedence over ended-session recovery", async () => {
  for (const intent of [{ closedExplicitly: true }, { exitIntent: "keep" as const }]) {
    const s = await setup()
    await s.hook("SessionStart")
    await s.hook("SessionEnd")
    await writeRuntime(s.paths.state, {
      schemaVersion: 1, sessionID: "root", binding, activity: "stopped", opened: true, ended: true, ...intent,
    })
    const before = await readFile(s.paths.state, "utf8")
    for (const [event, extras] of [
      ["UserPromptSubmit", { turn_id: "new-root-turn" }],
      ["SessionStart", { source: "startup" }],
      ["SessionStart", { source: "resume" }],
    ] as const) {
      await s.hook(event, extras)
      expect(await readFile(s.paths.state, "utf8")).toBe(before)
      expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
      expect(s.calls).toEqual(["root"])
    }
  }
})
test("late hooks after an explicit close cannot reopen the conversation", async () => {
  const s = await setup()
  await s.hook("SessionStart")
  await writeRuntime(s.paths.state, { schemaVersion: 1, sessionID: "root", binding, activity: "stopped", opened: true, closedExplicitly: true })
  await s.hook("PostToolUse")
  await s.hook("SessionStart", { source: "resume" })
  await s.hook("SessionEnd")
  await s.hook("PostToolUse")
  expect(s.calls).toEqual(["root"])
  expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
  await s.hook("SessionStart", { source: "resume" })
  expect(s.calls).toEqual(["root"])
})

test("a new root can start in the same TUI after the previous root's SessionEnd", async () => {
  const s = await setup()
  await s.hook("SessionStart")
  await s.hook("SessionEnd")
  s.ports.root = (_database, id) => id === "next" ? { ...s.stored, sessionID: id } : undefined
  s.ports.resolve = (_database, id) => id
  await s.hook("SessionStart", { session_id: "next", source: "startup" })
  expect(s.calls).toEqual(["root", "next"])
  expect((await s.snapshot()).observation).toMatchObject({ sessionID: "next", terminal: "open" })
  expect(JSON.parse(await readFile(s.paths.state, "utf8"))).not.toHaveProperty("ended")
})

test("keep intent blocks late hooks and survives SessionEnd without changing recovery intent", async () => {
  const s = await setup()
  await s.hook("SessionStart")
  await writeRuntime(s.paths.state, { schemaVersion: 1, sessionID: "root", binding, activity: "stopped", opened: true, exitIntent: "keep" })
  for (const event of ["PostToolUse", "UserPromptSubmit", "SessionStart", "SessionEnd", "UserPromptSubmit"]) await s.hook(event)
  expect(JSON.parse(await readFile(s.paths.state, "utf8"))).toMatchObject({ exitIntent: "keep", ended: true })
  expect(s.stored.terminal).toBe("open")
  expect(s.calls).toEqual(["root"])
  expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
})
test("failed durable writes do not publish an open snapshot", async () => {
  const s = await setup()
  s.ports.open = async () => { throw new Error("disk full") }
  await expect(s.hook("SessionStart")).rejects.toThrow("disk full")
  expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
})
test("internal metadata RPC processes never create hook activity", async () => {
  const s = await setup()
  await handleCodexHook({ session_id: "root", cwd: "/work", hook_event_name: "SessionStart" }, {
    env: { ...s.env, SESSION_TRACKER_INTERNAL_RPC: "1" }, ports: s.ports,
  })
  expect(s.calls).toEqual([])
})
test("late turn completions are ignored and manual compaction restores idle", () => {
  const hook = { session_id: "root", cwd: "/work", hook_event_name: "Stop", turn_id: "older" }
  expect(reduceHookActivity({ activity: "working", turnID: "newer" }, hook)).toEqual({ activity: "working", turnID: "newer" })
  const compact = reduceHookActivity({ activity: "stopped", turnID: "previous" }, { ...hook, turn_id: "compact", hook_event_name: "PreCompact" })
  expect(compact?.activity).toBe("working")
  expect(reduceHookActivity(compact, { ...hook, turn_id: "compact", hook_event_name: "PostCompact" })?.activity).toBe("stopped")
})
test("question tools produce asking and parser discards private contents", () => {
  const hook = parseCodexHook({ session_id: "root", cwd: "/work", hook_event_name: "PreToolUse",
    tool_name: "request_user_input", prompt: "private", tool_input: { private: true } })!
  expect(reduceHookActivity(undefined, hook)?.activity).toBe("asking")
  expect(hook).not.toHaveProperty("prompt")
  expect(hook).not.toHaveProperty("tool_input")
})

const finalArchive = { turn_id: "one", last_assistant_message: "Commit y deploy verificados.\n\nAuto-archivando..." }
async function arm(s: Awaited<ReturnType<typeof setup>>) {
  await requestAutoArchive({ env: { ...s.env, CODEX_THREAD_ID: "root" }, ports: s.ports })
}

test("auto-archive waits for final Stop, commits closure before exit and is consumed once", async () => {
  const s = await setup()
  await s.hook("UserPromptSubmit", { turn_id: "one" })
  await arm(s)
  expect(s.stored.lifecycle).toBe("open")
  await s.hook("PostToolUse", { turn_id: "one" })
  expect(s.stored.lifecycle).toBe("open")
  await s.hook("Stop", finalArchive)
  expect(s.stored).toMatchObject({ lifecycle: "archived", terminal: "closed", priority: 0 })
  expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
  expect(JSON.parse(await readFile(s.paths.state, "utf8"))).toMatchObject({ closedExplicitly: true, exitTitle: "Example", autoArchived: true })
  expect(s.calls.slice(-2)).toEqual(["archive:root", "exit"])
  expect(JSON.parse(await readFile(s.paths.state, "utf8"))).not.toHaveProperty("autoArchiveTurnID")
  await s.hook("Stop", finalArchive)
  expect(s.calls.filter((call) => call.startsWith("archive:"))).toEqual(["archive:root"])
  await s.hook("PostToolUse", { turn_id: "one" })
  expect(s.stored.lifecycle).toBe("archived")
  await s.hook("UserPromptSubmit", { turn_id: "two" })
  expect(s.stored.lifecycle).toBe("archived")
})

test("a marker without a request never archives; a missing final marker consumes the request", async () => {
  const s = await setup()
  await s.hook("UserPromptSubmit", { turn_id: "one" })
  await s.hook("Stop", finalArchive)
  expect(s.stored.lifecycle).toBe("open")
  await s.hook("PreToolUse", { turn_id: "one" })
  await arm(s)
  await s.hook("Stop", { turn_id: "one", last_assistant_message: "Todavía hay un fallo." })
  await s.hook("Stop", finalArchive)
  expect(s.stored.lifecycle).toBe("open")
})

test("interruptions, new prompts, compaction and restarts cancel auto-archive", async () => {
  for (const [event, extras] of [
    ["Interrupt", { turn_id: "one" }],
    ["UserPromptSubmit", { turn_id: "two" }],
    ["PreCompact", { turn_id: "one", trigger: "auto" }],
    ["SessionStart", { source: "resume" }],
    ["SessionEnd", {}],
  ] as const) {
    const s = await setup()
    await s.hook("UserPromptSubmit", { turn_id: "one" })
    await arm(s)
    await s.hook(event, extras)
    await s.hook("Stop", finalArchive)
    expect(s.stored.lifecycle).toBe("open")
    expect(JSON.parse(await readFile(s.paths.state, "utf8"))).not.toHaveProperty("autoArchiveTurnID")
  }
})

test("foreign, missing and stale Stop identities cannot consume the root request", async () => {
  for (const extras of [{ agent_id: "child" }, { transcript_path: "/child.jsonl" },
    { transcript_path: undefined }, { session_id: "child" }, { turn_id: "older" }, { turn_id: undefined }]) {
    const s = await setup()
    await s.hook("UserPromptSubmit", { turn_id: "one" })
    await arm(s)
    await s.hook("Stop", { ...finalArchive, ...extras })
    expect(s.stored.lifecycle).toBe("open")
    await s.hook("Stop", finalArchive)
    expect(s.stored.lifecycle).toBe("archived")
  }
})

test("a pending question or dead process prevents auto-archive at Stop", async () => {
  for (const reason of ["question", "dead", "degraded"]) {
    const s = await setup()
    await s.hook("UserPromptSubmit", { turn_id: "one" })
    await arm(s)
    if (reason === "question") await s.hook("PreToolUse", { turn_id: "one", tool_name: "request_user_input_async", tool_use_id: "ask" })
    if (reason === "dead") s.ports.alive = async () => false
    if (reason === "degraded") s.ports.root = () => ({ ...s.stored, degraded: true })
    await s.hook("Stop", finalArchive)
    expect(s.stored.lifecycle).toBe("open")
  }
})

test("failed archive writes never publish archived state and can retry the same Stop", async () => {
  const s = await setup()
  await s.hook("UserPromptSubmit", { turn_id: "one" })
  await arm(s)
  const archive = s.ports.archive
  s.ports.archive = async () => { throw new Error("disk full") }
  await expect(s.hook("Stop", finalArchive)).rejects.toThrow("disk full")
  expect((await s.snapshot()).observation.lifecycle).toBe("open")
  expect(s.calls).not.toContain("exit")
  s.ports.archive = archive
  await s.hook("Stop", finalArchive)
  expect(s.stored.lifecycle).toBe("archived")
})

test("background hooks cannot transfer an armed request from a different process binding", async () => {
  const s = await setup()
  await s.hook("UserPromptSubmit", { turn_id: "one" })
  await arm(s)
  const current = JSON.parse(await readFile(s.paths.state, "utf8"))
  await writeRuntime(s.paths.state, { ...current, binding: { ...binding,
    process: { ...binding.process, bootID: "previous-boot" } } })
  await s.hook("PostToolUse", { turn_id: "one" })
  await s.hook("Stop", finalArchive)
  expect(s.stored.lifecycle).toBe("open")
})

test("a failed process exit preserves the committed archive and cannot reopen through late hooks", async () => {
  const s = await setup()
  await s.hook("UserPromptSubmit", { turn_id: "one" })
  await arm(s)
  s.ports.exit = async () => { throw new Error("exit failed") }
  await expect(s.hook("Stop", finalArchive)).rejects.toThrow("exit failed")
  await s.hook("PostToolUse", { turn_id: "one" })
  expect(s.stored).toMatchObject({ lifecycle: "archived", terminal: "closed" })
  expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
  expect(JSON.parse(await readFile(s.paths.state, "utf8"))).toMatchObject({ closedExplicitly: true })
})

test("arming requires a tracked active root with a live matching process and no questions", async () => {
  for (const patch of [{ turnID: undefined }, { activity: "stopped" }, { ended: true },
    { closedExplicitly: true }, { exitIntent: "keep" }, { sessionID: "child" },
    { pendingQuestions: [{ id: "ask", async: true }] },
    { binding: { ...binding, process: { ...binding.process, bootID: "old-boot" } } }]) {
    const s = await setup()
    await s.hook("UserPromptSubmit", { turn_id: "one" })
    const current = JSON.parse(await readFile(s.paths.state, "utf8"))
    await writeRuntime(s.paths.state, { ...current, ...patch })
    await expect(arm(s)).rejects.toThrow("turno activo")
  }
  const s = await setup()
  await s.hook("UserPromptSubmit", { turn_id: "one" })
  s.ports.alive = async () => false
  await expect(arm(s)).rejects.toThrow("turno activo")
  await expect(requestAutoArchive({ env: s.env, ports: s.ports })).rejects.toThrow("conversación Codex local")
  await expect(requestAutoArchive({ env: { ...s.env, CODEX_THREAD_ID: "child" }, ports: s.ports })).rejects.toThrow("turno activo")
})

test("Stop parses only the exact final line and does not retain assistant text", () => {
  const base = { session_id: "root", cwd: "/work", hook_event_name: "Stop" }
  for (const text of ["Auto-archivando...", "Resumen privado\n\nAuto-archivando...\n"]) {
    const parsed = parseCodexHook({ ...base, last_assistant_message: text })!
    expect(parsed.autoArchiveFinal).toBe(true)
    expect(parsed).not.toHaveProperty("last_assistant_message")
  }
  for (const text of ["**Auto-archivando...**", "Auto-archivando...\nMás texto", "Ejemplo: Auto-archivando...", undefined]) {
    expect(parseCodexHook({ ...base, last_assistant_message: text })?.autoArchiveFinal).toBe(false)
  }
})
