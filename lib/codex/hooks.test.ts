import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { RootCatalogRow } from "../catalog"
import { handleCodexHook, type CodexHookPorts } from "./hooks"
import { parseCodexHook, reduceHookActivity } from "./hook-state"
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
  const ports: CodexHookPorts = {
    binding: async () => binding,
    root: (_db, id) => id === "root" ? row : undefined,
    resolve: (_db, id, transcript) => id === "root" && transcript === "/root.jsonl" ? id : undefined,
    open: async (_db, _home, id) => { calls.push(id); return { schemaVersion: 1, sessionID: id, lifecycle: "open", terminal: "open" } },
    now: () => 100,
  }
  const hook = (event: string, extras = {}) => handleCodexHook({ session_id: "root", cwd: "/work", transcript_path: "/root.jsonl", hook_event_name: event, ...extras }, { env, ports })
  const paths = runtimePaths(runtimeDirectory(env), binding)
  const snapshot = async () => JSON.parse(await readFile(paths.snapshot, "utf8"))
  return { env, calls, ports, hook, paths, snapshot }
}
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
test("session end removes presence and keeps recovery intent", async () => {
  const s = await setup()
  await s.hook("SessionStart")
  await s.hook("SessionEnd")
  expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
  expect(await Bun.file(s.paths.state).exists()).toBe(false)
  expect(s.calls).toEqual(["root"])
})
test("late hooks after an explicit close cannot reopen the conversation", async () => {
  const s = await setup()
  await s.hook("SessionStart")
  await writeRuntime(s.paths.state, { schemaVersion: 1, sessionID: "root", binding, activity: "stopped", opened: true, closedExplicitly: true })
  await s.hook("PostToolUse")
  await s.hook("SessionEnd")
  await s.hook("PostToolUse")
  expect(s.calls).toEqual(["root"])
  expect(await Bun.file(s.paths.snapshot).exists()).toBe(false)
  await s.hook("SessionStart", { source: "resume" })
  expect(s.calls).toEqual(["root", "root"])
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
