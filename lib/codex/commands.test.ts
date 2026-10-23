import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { StoredTrackerState } from "../model"
import { closeCodexConversation, type CodexCommandPorts, type CodexExitIntent } from "./commands"
import { ensureRuntime, readRuntime, runtimeDirectory, runtimePaths, writeRuntime, type CodexBinding } from "./runtime"
const paths: string[] = []
afterEach(async () => { await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
const binding: CodexBinding = { process: { pid: 88, startTicks: "23", bootID: "test" }, kitty: null }
const intents: CodexExitIntent[] = ["archived", "stashed", "keep"]
async function fixture() {
  const path = await mkdtemp(join(tmpdir(), "codex-command-test-")); paths.push(path)
  const env = { XDG_RUNTIME_DIR: path, CODEX_HOME: join(path, "home"), CODEX_THREAD_ID: "root" }
  const directory = runtimeDirectory(env)
  await ensureRuntime(directory)
  const files = runtimePaths(directory, binding)
  const calls: string[] = []
  let saved: StoredTrackerState & { recovery: unknown; future: unknown } = {
    schemaVersion: 1, sessionID: "root", lifecycle: "stashed", terminal: "closed", priority: 7,
    recovery: { placement: { slot: 3 }, future: true }, future: { keep: true },
  }
  const patches: Parameters<CodexCommandPorts["save"]>[3][] = []
  const ports: CodexCommandPorts = {
    binding: async () => binding, alive: async () => true,
    root: () => ({ sessionID: "root", client: "codex", directory: "/work", title: "Root", lifecycle: "open",
      terminal: "open", schemaVersion: 1, priority: 0, lastActivityAt: 0, updatedAt: 0, degraded: false }),
    save: async (_db, _home, id, patch) => {
      expect(id).toBe("root")
      calls.push("save"); patches.push(patch)
      saved = { ...saved, ...patch }
      return saved
    },
    exit: async () => {
      expect(await Bun.file(files.snapshot).exists()).toBe(false)
      expect(await Bun.file(join(directory, "catalog.changed")).exists()).toBe(true)
      expect(await readRuntime(files.state)).toMatchObject({ sessionID: "root", binding, opened: true, activity: "stopped" })
      calls.push("exit")
    },
  }
  return { env, ports, calls, files, directory, patches, saved: () => saved }
}
test.each(intents)("%s is committed and marked before exit", async (intent) => {
  const f = await fixture()
  await writeFile(f.files.snapshot, "old")
  const exit = f.ports.exit
  f.ports.exit = async (binding) => {
    const runtime = await readRuntime(f.files.state)
    expect(runtime?.manualArchived).toBe(intent === "archived")
    if (intent === "keep") {
      expect(runtime?.exitIntent).toBe("keep")
      expect(runtime?.closedExplicitly).toBeUndefined()
    } else {
      expect(runtime?.closedExplicitly).toBe(true)
      expect(runtime?.exitIntent).toBeUndefined()
    }
    expect(f.saved().terminal).toBe(intent === "keep" ? "open" : "closed")
    await exit(binding)
  }
  await closeCodexConversation(intent, f)
  expect(f.calls).toEqual(["save", "exit"])
  expect(f.patches).toEqual([intent === "keep" ? { terminal: "open" } : { lifecycle: intent, terminal: "closed" }])
  expect(f.saved()).toMatchObject({
    lifecycle: intent === "keep" ? "stashed" : intent, priority: 7,
    recovery: { placement: { slot: 3 }, future: true }, future: { keep: true },
  })
})
test.each(intents)("%s write failure keeps the TUI, runtime and snapshot", async (intent) => {
  const f = await fixture()
  await writeFile(f.files.snapshot, "old")
  const original = { schemaVersion: 1 as const, sessionID: "root", binding, activity: "working" as const, opened: true }
  await writeRuntime(f.files.state, original)
  f.ports.save = async () => { throw new Error("write failed") }
  await expect(closeCodexConversation(intent, f)).rejects.toThrow("write failed")
  expect(f.calls).toEqual([])
  expect(await readFile(f.files.snapshot, "utf8")).toBe("old")
  expect(await readRuntime(f.files.state)).toEqual(original)
  expect(await Bun.file(join(f.directory, "catalog.changed")).exists()).toBe(false)
})
test.each(intents)("%s rejects a different current conversation or process binding", async (intent) => {
  const f = await fixture()
  await writeRuntime(f.files.state, { schemaVersion: 1, sessionID: "different", binding, activity: "working" })
  await expect(closeCodexConversation(intent, f)).rejects.toThrow("ha cambiado")
  await writeRuntime(f.files.state, { schemaVersion: 1, sessionID: "root", activity: "working",
    binding: { ...binding, process: { ...binding.process, bootID: "other-boot" } } })
  await expect(closeCodexConversation(intent, f)).rejects.toThrow("ha cambiado")
  expect(f.calls).toEqual([])
})
test.each(intents)("%s rejects children, wrong root IDs, missing processes and ordinary shells", async (intent) => {
  const f = await fixture()
  const root = f.ports.root
  f.ports.root = (db, id) => ({ ...root(db, id)!, sessionID: "another-root" })
  await expect(closeCodexConversation(intent, f)).rejects.toThrow("principales")
  f.ports.root = () => undefined
  await expect(closeCodexConversation(intent, f)).rejects.toThrow("principales")
  f.ports.binding = async () => undefined
  await expect(closeCodexConversation(intent, f)).rejects.toThrow("TUI local")
  for (const id of [undefined, "", "root/invalid", "x".repeat(129)]) {
    await expect(closeCodexConversation(intent, { ...f, env: { ...f.env, CODEX_THREAD_ID: id } })).rejects.toThrow("dentro de Codex")
  }
  expect(f.calls).toEqual([])
})
test.each(intents)("%s rechecks process liveness under the lock before writing", async (intent) => {
  const f = await fixture()
  let checks = 0
  f.ports.alive = async () => ++checks === 1
  await expect(closeCodexConversation(intent, f)).rejects.toThrow("ya terminó")
  expect(f.calls).toEqual([])
})
