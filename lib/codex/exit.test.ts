import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runCodexExit } from "../../bin/codex-exit.ts"
import type { RootCatalogRow } from "../catalog"
import { finishCodexTerminal, type CodexExitPorts } from "./exit"
import { handleCodexHook, type CodexHookPorts } from "./hooks"
import { ensureRuntime, readRuntime, runtimeDirectory, runtimePaths, writeRuntime, type CodexBinding, type CodexRuntime } from "./runtime"

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
const binding: CodexBinding = { process: { pid: 120, startTicks: "8000", bootID: "test-boot" }, kitty: null }

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "codex-exit-test-")); directories.push(directory)
  const env = { XDG_RUNTIME_DIR: directory, CODEX_HOME: join(directory, "home") }
  const runtime = runtimeDirectory(env), paths = runtimePaths(runtime, binding)
  await ensureRuntime(runtime)
  const state: CodexRuntime = { schemaVersion: 1, sessionID: "root", binding, activity: "stopped", opened: true }
  await writeRuntime(paths.state, state)
  await writeFile(paths.snapshot, "presence")
  let row: RootCatalogRow = { client: "codex", sessionID: "root", directory: "/work", title: "Root", updatedAt: 1,
    lifecycle: "archived", terminal: "open", schemaVersion: 1, priority: 8, lastActivityAt: 1, degraded: false }
  const calls: string[] = []
  const ports: CodexExitPorts = {
    bootID: async () => binding.process.bootID,
    processExists: async () => false,
    root: (_database, id) => id === "root" ? row : undefined,
    close: async (_database, _home, id) => {
      calls.push(id)
      row = { ...row, terminal: "closed" }
      return { schemaVersion: 1, sessionID: id, lifecycle: row.lifecycle, terminal: "closed", priority: row.priority }
    },
  }
  const options = { ...binding.process, env, ports }
  return { env, runtime, paths, state, ports, calls, options, get row() { return row },
    finish: () => finishCodexTerminal(options) }
}

test("a clean native exit closes only its bound root and retires presence", async () => {
  const f = await fixture()
  await f.finish()
  expect(f.calls).toEqual(["root"])
  expect(f.row).toMatchObject({ lifecycle: "archived", priority: 8, terminal: "closed" })
  expect(await readRuntime(f.paths.state)).toMatchObject({ sessionID: "root", binding, closedExplicitly: true, ended: true })
  expect(await readRuntime(f.paths.state)).toMatchObject({ exitTitle: "Root", autoArchived: false })
  expect(await Bun.file(f.paths.snapshot).exists()).toBe(false)
  expect(await Bun.file(join(f.runtime, "catalog.changed")).exists()).toBe(true)
  await f.finish()
  expect(f.calls).toEqual(["root"])
})

test("SessionEnd preserves open until clean finalization, then late hooks cannot reopen it", async () => {
  const f = await fixture()
  const hookPorts: CodexHookPorts = {
    binding: async () => binding, alive: async () => false, root: f.ports.root, resolve: (_database, id) => id,
    open: async () => { throw new Error("A late hook reopened the terminal") }, now: () => 1,
    exit: async () => { throw new Error("Unexpected exit") },
    archive: async () => { throw new Error("Unexpected archive") },
  }
  const hook = (hook_event_name: string) => handleCodexHook({ hook_event_name, session_id: "root", cwd: "/work" }, { env: f.env, ports: hookPorts })
  await hook("SessionEnd")
  expect(f.row.terminal).toBe("open")
  expect(await readRuntime(f.paths.state)).toMatchObject({ ended: true, opened: true })
  await f.finish()
  for (const event of ["PostToolUse", "UserPromptSubmit", "SessionStart", "SessionEnd"]) await hook(event)
  expect(f.calls).toEqual(["root"])
  expect(f.row.terminal).toBe("closed")
  expect(await Bun.file(f.paths.snapshot).exists()).toBe(false)
})

test.each(["missing", "malformed", "unopened", "unknown-intent"] as const)("%s runtime never authorizes a close", async (variant) => {
  const f = await fixture()
  if (variant === "missing") await unlink(f.paths.state)
  else if (variant === "malformed") await writeFile(f.paths.state, "not JSON")
  else await writeFile(f.paths.state, JSON.stringify({ ...f.state, ...(variant === "unopened" ? { opened: false } : { exitIntent: "future" }) }))
  await f.finish()
  expect(f.calls).toEqual([])
})

test.each(["pid", "startTicks", "bootID"] as const)("a runtime with a different %s cannot close a root", async (field) => {
  const f = await fixture()
  const process = { ...binding.process, [field]: field === "pid" ? 121 : "different" }
  await writeRuntime(f.paths.state, { ...f.state, binding: { process, kitty: null } })
  await f.finish()
  expect(f.calls).toEqual([])
})

test.each(["boot", "live", "reused-after-lock"] as const)("%s process evidence preserves recovery intent", async (variant) => {
  const f = await fixture()
  if (variant === "boot") f.ports.bootID = async () => "different-boot"
  else {
    let reads = 0
    f.ports.processExists = async () => variant === "live" || ++reads > 1
  }
  await f.finish()
  expect(f.calls).toEqual([])
  expect(f.row.terminal).toBe("open")
})

test.each(["missing", "different", "degraded", "closed"] as const)("a %s native root needs no durable close write", async (variant) => {
  const f = await fixture()
  f.ports.root = () => variant === "missing" ? undefined : { ...f.row,
    ...(variant === "different" ? { sessionID: "other" } : {}),
    ...(variant === "degraded" ? { degraded: true } : {}),
    ...(variant === "closed" ? { terminal: "closed" as const } : {}),
  }
  await f.finish()
  expect(f.calls).toEqual([])
})

test.each(["closed", "keep"] as const)("explicit %s intent survives a subsequent clean exit", async (intent) => {
  const f = await fixture()
  await writeRuntime(f.paths.state, { ...f.state, ...(intent === "keep" ? { exitIntent: "keep" as const } : { closedExplicitly: true }) })
  await f.finish()
  expect(f.calls).toEqual([])
  expect(await readRuntime(f.paths.state)).toMatchObject(intent === "keep" ? { exitIntent: "keep" } : { closedExplicitly: true })
})

test("a failed durable close leaves open state and runtime available for recovery", async () => {
  const f = await fixture()
  f.ports.close = async () => { throw new Error("disk full") }
  await expect(f.finish()).rejects.toThrow("disk full")
  expect(f.row.terminal).toBe("open")
  expect(await readRuntime(f.paths.state)).toEqual(f.state)
  expect(await readFile(f.paths.snapshot, "utf8")).toBe("presence")
  expect(await Bun.file(join(f.runtime, "catalog.changed")).exists()).toBe(false)
})

test("internal RPC and invalid wrapper identities never consult native state", async () => {
  const f = await fixture()
  f.ports.bootID = async () => { throw new Error("invalid identity used") }
  for (const patch of [{ pid: 1 }, { pid: NaN }, { startTicks: "bad" }, { bootID: "" }, { env: { ...f.env, SESSION_TRACKER_INTERNAL_RPC: "1" } }]) {
    await finishCodexTerminal({ ...f.options, ...patch })
  }
  expect(f.calls).toEqual([])
})

test("the exit command returns zero for absent runtime, rejects invalid arguments, and reports write failure privately", async () => {
  const f = await fixture()
  const args = [String(binding.process.pid), binding.process.startTicks, binding.process.bootID]
  const finish: typeof finishCodexTerminal = (options) => finishCodexTerminal({ ...options, ports: f.ports })
  await unlink(f.paths.state)
  expect(await runCodexExit(args, { finish, env: f.env })).toBe(0)
  expect(await runCodexExit([...args, "extra"], { finish, env: f.env })).toBe(1)
  await writeRuntime(f.paths.state, f.state)
  f.ports.close = async () => { throw new Error("private error with session details") }
  expect(await runCodexExit(args, { finish, env: f.env })).toBe(1)
  const log = await readFile(join(f.runtime, "codex-hook.log"), "utf8")
  expect(log).toContain("Clean-exit state update failed")
  expect(log).not.toContain("private error")
  expect(f.row.terminal).toBe("open")
})
