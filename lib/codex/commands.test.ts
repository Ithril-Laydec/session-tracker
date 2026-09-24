import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { closeCodexConversation, type CodexCommandPorts } from "./commands"
import { ensureRuntime, runtimeDirectory, runtimePaths, writeRuntime, type CodexBinding } from "./runtime"
const paths: string[] = []
afterEach(async () => { await Promise.all(paths.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
const binding: CodexBinding = { process: { pid: 88, startTicks: "23", bootID: "test" }, kitty: null }
async function fixture() {
  const path = await mkdtemp(join(tmpdir(), "codex-command-test-")); paths.push(path)
  const env = { XDG_RUNTIME_DIR: path, CODEX_HOME: join(path, "home"), CODEX_THREAD_ID: "root" }
  const directory = runtimeDirectory(env)
  await ensureRuntime(directory)
  const files = runtimePaths(directory, binding)
  const calls: string[] = []
  const ports: CodexCommandPorts = {
    binding: async () => binding, alive: async () => true,
    root: () => ({ sessionID: "root", client: "codex", directory: "/work", title: "Root", lifecycle: "open",
      terminal: "open", schemaVersion: 1, priority: 0, lastActivityAt: 0, updatedAt: 0, degraded: false }),
    save: async (_db, _home, id, lifecycle) => { calls.push(`save:${lifecycle}`); return { schemaVersion: 1, sessionID: id, lifecycle, terminal: "closed" } },
    exit: async () => {
      expect(await Bun.file(files.snapshot).exists()).toBe(false)
      expect(JSON.parse(await readFile(files.state, "utf8")).closedExplicitly).toBe(true)
      calls.push("exit")
    },
  }
  return { env, ports, calls, files }
}
test.each(["archived", "stashed"] as const)("%s is committed before exit", async (state) => {
  const f = await fixture()
  await writeFile(f.files.snapshot, "old")
  await closeCodexConversation(state, f)
  expect(f.calls).toEqual([`save:${state}`, "exit"])
})
test("failed write keeps the TUI and its snapshot", async () => {
  const f = await fixture()
  await writeFile(f.files.snapshot, "old")
  f.ports.save = async () => { throw new Error("write failed") }
  await expect(closeCodexConversation("archived", f)).rejects.toThrow("write failed")
  expect(f.calls).toEqual([])
  expect(await readFile(f.files.snapshot, "utf8")).toBe("old")
})
test("a different current conversation cannot be closed", async () => {
  const f = await fixture()
  await writeRuntime(f.files.state, { schemaVersion: 1, sessionID: "different", binding, activity: "working" })
  await expect(closeCodexConversation("stashed", f)).rejects.toThrow("ha cambiado")
  expect(f.calls).toEqual([])
})
test("child, missing process, and ordinary shell invocations are rejected", async () => {
  const f = await fixture()
  f.ports.root = () => undefined
  await expect(closeCodexConversation("stashed", f)).rejects.toThrow("principales")
  f.ports.binding = async () => undefined
  await expect(closeCodexConversation("stashed", f)).rejects.toThrow("TUI local")
  await expect(closeCodexConversation("stashed", { ...f, env: { ...f.env, CODEX_THREAD_ID: undefined } })).rejects.toThrow("dentro de Codex")
  expect(f.calls).toEqual([])
})
