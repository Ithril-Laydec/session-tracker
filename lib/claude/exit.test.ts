import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { runClaudeExit } from "../../bin/claude-exit.ts"
import { clientRuntimePaths, ensureRuntime, readRuntimeJSON, runtimeDirectory, writeRuntimeJSON } from "../runtime"
import type { ClientBinding } from "../process-binding"
import { finishClaudeTerminal, type ClaudeExitPorts } from "./exit"
import { defaultClaudeStorePath } from "./paths"
import { claudeThreadColor } from "./thread-color"
import { getEntry, listClaudeEntries, mutateClaude, putEntry, type ClaudeEntry } from "./store"

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
const binding: ClientBinding = {
  process: { pid: 120, startTicks: "8000", bootID: "test-boot" },
  kitty: { pid: 100, startTicks: "7000", bootID: "test-boot" },
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "claude-exit-test-")); directories.push(directory)
  const env = { XDG_RUNTIME_DIR: directory, CLAUDE_CONFIG_DIR: join(directory, "home") }
  const runtime = runtimeDirectory(env), paths = clientRuntimePaths(runtime, "claude", binding)
  const store = defaultClaudeStorePath(env)
  await ensureRuntime(runtime)
  const state = { schemaVersion: 1, sessionID: "root", binding, activity: "stopped", opened: true,
    pendingQuestions: [], claudeStorePath: store, ended: true }
  await writeRuntimeJSON(paths.state, state)
  await writeFile(paths.snapshot, "presence")
  const original: ClaudeEntry = { client: "claude", sessionID: "root", directory: "/work", title: "Root", updatedAt: 1,
    lifecycle: "archived", terminal: "open", schemaVersion: 1, priority: 8, lastActivityAt: 1, degraded: false,
    recovery: { placement: { slot: 8, output: "DP-1", monitorIndex: 0 } } }
  mutateClaude(store, (db) => putEntry(db, original))
  const ports: Partial<ClaudeExitPorts> = {
    bootID: async () => binding.process.bootID,
    processExists: async () => false,
    alive: async () => false,
  }
  const options = { ...binding.process, env, ports }
  return { env, runtime, paths, state, store, original, ports, options,
    row: () => listClaudeEntries(store)[0]!, finish: () => finishClaudeTerminal(options) }
}

test("Claude clean exit closes the bound conversation and stores the unarchived exit summary", async () => {
  const f = await fixture()
  await f.finish()
  expect(f.row()).toEqual({ ...f.original, terminal: "closed" })
  const runtime = await readRuntimeJSON(f.paths.state)
  expect(runtime).toMatchObject({ sessionID: "root", binding, ended: true, closedExplicitly: true,
    exitTitle: "Root", exitColor: claudeThreadColor("root") })
  expect(runtime).not.toHaveProperty("manualArchived")
  expect(runtime).not.toHaveProperty("autoArchived")
  expect(await Bun.file(f.paths.snapshot).exists()).toBe(false)
  expect(await Bun.file(join(f.runtime, "catalog.changed")).exists()).toBe(true)
  await f.finish()
  expect(f.row()).toEqual({ ...f.original, terminal: "closed" })
})

test.each(["missing", "malformed", "unopened", "unknown-intent", "foreign-store"])("Claude %s runtime never authorizes a close", async (variant) => {
  const f = await fixture()
  if (variant === "missing") await unlink(f.paths.state)
  else if (variant === "malformed") await writeFile(f.paths.state, "not JSON")
  else await writeRuntimeJSON(f.paths.state, { ...f.state,
    ...(variant === "unopened" ? { opened: false } : {}),
    ...(variant === "unknown-intent" ? { exitIntent: "future" } : {}),
    ...(variant === "foreign-store" ? { claudeStorePath: join(f.runtime, "another.sqlite") } : {}),
  })
  await f.finish()
  expect(f.row()).toEqual(f.original)
  expect(await Bun.file(f.paths.snapshot).exists()).toBe(true)
})

test.each(["pid", "startTicks", "bootID"] as const)("Claude runtime with another %s cannot authorize closure", async (field) => {
  const f = await fixture()
  await writeRuntimeJSON(f.paths.state, { ...f.state, binding: { ...binding,
    process: { ...binding.process, [field]: field === "pid" ? 121 : field === "startTicks" ? "8001" : "another-boot" } } })
  await f.finish()
  expect(f.row()).toEqual(f.original)
})

test.each(["boot", "live", "reused-after-lock"])("Claude %s process evidence preserves recovery", async (variant) => {
  const f = await fixture()
  if (variant === "boot") f.ports.bootID = async () => "another-boot"
  else {
    let reads = 0
    f.ports.processExists = async () => variant === "live" || ++reads > 1
  }
  await f.finish()
  expect(f.row()).toEqual(f.original)
  expect(await readRuntimeJSON(f.paths.state)).toEqual(f.state)
})

test.each(["closed", "keep"])("Claude explicit %s intent survives wrapper finalization", async (intent) => {
  const f = await fixture()
  const state = { ...f.state, ...(intent === "keep" ? { exitIntent: "keep" } : { closedExplicitly: true }) }
  await writeRuntimeJSON(f.paths.state, state)
  await f.finish()
  expect(f.row()).toEqual(f.original)
  expect(await readRuntimeJSON(f.paths.state)).toEqual(state)
})

test("a second live Claude owner retains the shared terminal intent while the exited owner retires", async () => {
  const f = await fixture()
  const other = { ...binding, process: { ...binding.process, pid: 121 } }
  const paths = clientRuntimePaths(f.runtime, "claude", other)
  await writeRuntimeJSON(paths.state, { ...f.state, binding: other, ended: false })
  await writeFile(paths.snapshot, "other presence")
  f.ports.alive = async (candidate) => candidate.process.pid === 121
  await f.finish()
  expect(f.row()).toEqual(f.original)
  expect(await readRuntimeJSON(f.paths.state)).toMatchObject({ closedExplicitly: true, ended: true })
  expect(await Bun.file(f.paths.snapshot).exists()).toBe(false)
  expect(await readFile(paths.snapshot, "utf8")).toBe("other presence")
})

test("simultaneous Claude finalizers retire both owners and leave shared recovery closed", async () => {
  const f = await fixture()
  const other = { ...binding, process: { ...binding.process, pid: 121 } }
  const otherPaths = clientRuntimePaths(f.runtime, "claude", other)
  await writeRuntimeJSON(otherPaths.state, { ...f.state, binding: other, ended: false })
  await writeFile(otherPaths.snapshot, "other presence")
  await Promise.all([f.finish(), finishClaudeTerminal({ ...other.process, env: f.env, ports: f.ports })])
  expect(f.row()).toEqual({ ...f.original, terminal: "closed" })
  for (const paths of [f.paths, otherPaths]) {
    expect(await readRuntimeJSON(paths.state)).toMatchObject({ closedExplicitly: true, ended: true })
    expect(await Bun.file(paths.snapshot).exists()).toBe(false)
  }
})

test("a failed Claude durable close leaves runtime and recovery intact", async () => {
  const f = await fixture()
  f.ports.close = () => { throw new Error("disk full") }
  await expect(f.finish()).rejects.toThrow("disk full")
  expect(f.row()).toEqual(f.original)
  expect(await readRuntimeJSON(f.paths.state)).toEqual(f.state)
  expect(await readFile(f.paths.snapshot, "utf8")).toBe("presence")
  expect(await Bun.file(join(f.runtime, "catalog.changed")).exists()).toBe(false)
})

test("Claude finalization preserves a concurrent metadata change and handles an already closed row", async () => {
  const f = await fixture()
  mutateClaude(f.store, (db) => putEntry(db, { ...getEntry(db, "root")!, lifecycle: "stashed", priority: 15 }))
  await f.finish()
  expect(f.row()).toEqual({ ...f.original, lifecycle: "stashed", priority: 15, terminal: "closed" })
  await writeRuntimeJSON(f.paths.state, f.state)
  await f.finish()
  expect(f.row()).toEqual({ ...f.original, lifecycle: "stashed", priority: 15, terminal: "closed" })
})

test("Claude exit command validates identities and records write errors without private details", async () => {
  const f = await fixture()
  const args = [String(binding.process.pid), binding.process.startTicks, binding.process.bootID]
  const finish: typeof finishClaudeTerminal = (options) => finishClaudeTerminal({ ...options, ports: f.ports })
  await unlink(f.paths.state)
  expect(await runClaudeExit(args, { finish, env: f.env })).toBe(0)
  for (const invalid of [args.slice(0, 2), [...args, "extra"], ["1", "8000", "test-boot"], ["120", "bad", "test-boot"]])
    expect(await runClaudeExit(invalid, { finish, env: f.env })).toBe(1)
  await writeRuntimeJSON(f.paths.state, f.state)
  f.ports.close = () => { throw new Error("private session and path") }
  expect(await runClaudeExit(args, { finish, env: f.env })).toBe(1)
  const log = await readFile(join(f.runtime, "claude-errors.log"), "utf8")
  expect(log).toContain("Clean-exit state update failed")
  expect(log).not.toContain("private")
  expect(f.row()).toEqual(f.original)
})

test("Claude finalizer accepts inherited environment without consulting another boot's runtime", async () => {
  await finishClaudeTerminal({ ...binding.process, ports: {
    bootID: async () => "another-boot",
    processExists: async () => { throw new Error("Foreign boot process must not be consulted") },
  } })
})
