import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { RootCatalogRow } from "../catalog"
import { withFileLock } from "../file-lock"
import { bootstrapCodexResume, explicitResumeSession, type CodexBootstrapPorts } from "./bootstrap"
import { getCodexRootSession } from "./catalog"
import { handleCodexHook } from "./hooks"
import { ensureRuntime, runtimeDirectory, runtimePaths, writeRuntime, type CodexBinding, type ProcessReader } from "./runtime"

const ID = "0195abcd-ef01-7234-8901-23456789abcd"
const dirs: string[] = []
afterEach(async () => { await Promise.all(dirs.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}
interface Process { name: string; parent: number; start: string; state?: string; exe?: string }
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "codex-bootstrap-")); dirs.push(home)
  const env = { XDG_RUNTIME_DIR: home, CODEX_HOME: home }
  const processes: Record<number, Process> = {
    120: { name: "codex", parent: 110, start: "12000" },
    110: { name: "python3", parent: 100, start: "11000" },
    100: { name: "kitty", parent: 1, start: "10000" },
  }
  let argv = ["codex", "--no-daemon", "resume", "--yolo", ID]
  const reader: ProcessReader = {
    async stat(pid) {
      const entry = processes[pid]
      if (!entry) throw new Error("process gone")
      const fields = Array<string>(20).fill("0")
      fields[0] = entry.state ?? "S"; fields[1] = String(entry.parent); fields[19] = entry.start
      return `${pid} (${entry.name}) ${fields.join(" ")}`
    },
    async exe(pid) { return processes[pid]!.exe ?? `/usr/bin/${processes[pid]!.name}` },
    async argv(pid) { return pid === 120 ? argv : [processes[pid]!.name] },
    async bootID() { return "boot" },
  }
  const binding: CodexBinding = { process: { pid: 120, startTicks: "12000", bootID: "boot" },
    kitty: { pid: 100, startTicks: "10000", bootID: "boot" } }
  let root: RootCatalogRow = { client: "codex", sessionID: ID, directory: "/project", title: "Fixture",
    schemaVersion: 1, lifecycle: "open", terminal: "open", priority: 4, updatedAt: 1, lastActivityAt: 1, degraded: false }
  const calls: string[] = []
  const ports: CodexBootstrapPorts = {
    root(_database, id) { calls.push("root"); return id === ID ? root : undefined },
    async open(database, codexHome, id) {
      expect(database).toBe(join(home, "state_5.sqlite"))
      expect(codexHome).toBe(home)
      calls.push("open")
      root = { ...root, terminal: "open" }
      return { schemaVersion: 1, sessionID: id, lifecycle: root.lifecycle, terminal: "open", priority: root.priority }
    },
    now: () => 123,
  }
  const options = { pid: 120, parentPID: 110, startTicks: "12000", reader, env, ports }
  const paths = runtimePaths(runtimeDirectory(env), binding)
  return { options, ports, reader, processes, calls, paths, binding, env, home,
    run: () => bootstrapCodexResume(options),
    snapshot: async () => JSON.parse(await readFile(paths.snapshot, "utf8")),
    get root() { return root }, set root(value: RootCatalogRow) { root = value },
    set argv(value: string[]) { argv = value },
  }
}

test("explicit resumes accept wrapper ordering and skip option values without treating them as IDs", () => {
  for (const args of [
    ["--no-daemon", "resume", "--yolo", ID], ["--yolo", "--no-daemon", "resume", ID],
    ["--model", "resume", "resume", "--model", ID, ID],
    ["-c", "features.example=true", "resume", `--cd=/some directory`, ID],
    ["resume", "--", ID],
  ]) expect(explicitResumeSession(args)).toBe(ID)
  for (const args of [
    ["--model", ID, "resume"], ["resume", "--model", ID], ["--config", ID, "resume"],
    ["resume", ID, "initial prompt"], ["resume", "session-name"], ["fork", ID],
    ["resume"], ["resume", "--last"], ["resume", "--all", ID], ["resume", "--help"],
    ["resume", ID, "--remote=unix://server"], ["resume", ID, "--unknown"],
    ["resume", ID, "--profile", "other"], ["-c", "sqlite_home='/other'", "resume", ID],
    ["resume", ID, "--image", "image.png"], ["resume", ID, "--model"],
  ]) expect(explicitResumeSession(args)).toBeUndefined()
})

test("an explicit restored root publishes idle presence immediately without rewriting open metadata", async () => {
  const f = await fixture()
  const before = structuredClone(f.root)
  expect(await f.run()).toBe(true)
  expect(f.calls).toEqual(["root"])
  expect(f.root).toEqual(before)
  expect(await f.snapshot()).toMatchObject({ process: f.binding.process, kitty: f.binding.kitty,
    codexHome: f.home, codexDatabasePath: join(f.home, "state_5.sqlite"), observation: {
      client: "codex", sessionID: ID, activity: "stopped", lifecycle: "open", terminal: "open", observedAt: 123,
    } })
  expect(JSON.parse(await readFile(f.paths.state, "utf8"))).toMatchObject({ sessionID: ID, opened: true, activity: "stopped" })
  expect(await f.run()).toBe(false)
  expect(f.calls).toEqual(["root"])
})

test.each(["archived", "stashed"] as const)("resuming %s establishes terminal presence without reactivating organization", async (lifecycle) => {
  const f = await fixture()
  f.root = { ...f.root, lifecycle, terminal: "closed" }
  expect(await f.run()).toBe(true)
  expect(f.calls).toEqual(["root", "open"])
  expect(f.root).toMatchObject({ lifecycle, terminal: "open", priority: 4 })
  expect((await f.snapshot()).observation).toMatchObject({ lifecycle, terminal: "open", activity: "stopped" })
})

test("native catalog validation rejects children and missing roots and preserves existing recovery metadata", async () => {
  const f = await fixture()
  const dbPath = join(f.home, "state_5.sqlite"), db = new Database(dbPath)
  try {
    db.exec("CREATE TABLE threads(id TEXT,cwd TEXT,title TEXT,source TEXT,archived INTEGER,updated_at INTEGER); CREATE TABLE thread_attachments(id TEXT,thread_id TEXT,attachment_type TEXT,identity_key TEXT,payload TEXT)")
    const payload = JSON.stringify({ journalVersion: 1, sessionID: ID, revision: 1, state: {
      schemaVersion: 1, sessionID: ID, lifecycle: "open", terminal: "open", priority: 7, recovery: { placement: { slot: 3 } }, future: "keep",
    } })
    db.query("INSERT INTO threads VALUES(?,?,?,?,?,?)").run(ID, "/fixture", "Fixture", '{"subagent":"review"}', 0, 1)
    db.query("INSERT INTO thread_attachments VALUES(?,?,?,?,?)").run("a", ID, "ithril.session-tracker-v2", "state", payload)
    f.ports.root = getCodexRootSession
    expect(await f.run()).toBe(false)
    db.exec("DELETE FROM threads")
    expect(await f.run()).toBe(false)
    db.query("INSERT INTO threads VALUES(?,?,?,?,?,?)").run(ID, "/fixture", "Fixture", "cli", 0, 1)
    expect(await f.run()).toBe(true)
    expect(f.calls).toEqual([])
    expect(db.query<{ payload: string }, []>("SELECT payload FROM thread_attachments").get()!.payload).toBe(payload)
  } finally { db.close() }
})

test("option values, a prompt, or an unrecognized invocation never reach the database", async () => {
  const f = await fixture()
  for (const args of [["resume", "--model", ID], ["resume", ID, "prompt"], ["app-server", "--stdio"], ["--yolo"]]) {
    f.argv = ["codex", ...args]
    expect(await f.run()).toBe(false)
  }
  expect(f.calls).toEqual([])
})

test("wrong parents, reused PIDs, non-Codex executables and missing Kitty ancestry cannot establish presence", async () => {
  const f = await fixture()
  f.options.parentPID = 100
  expect(await f.run()).toBe(false)
  f.options.parentPID = 110; f.options.startTicks = "old"
  expect(await f.run()).toBe(false)
  f.options.startTicks = "11999"
  expect(await f.run()).toBe(false)
  f.options.startTicks = "12000"; f.processes[120]!.exe = "/bin/not-codex"
  expect(await f.run()).toBe(false)
  delete f.processes[120]!.exe; f.processes[100]!.name = "bash"
  expect(await f.run()).toBe(false)
  expect(f.calls).toEqual([])
})

test.each(["working", "asking", "closed", "malformed"])("a previous %s runtime always wins over bootstrap", async (kind) => {
  const f = await fixture()
  await ensureRuntime(runtimeDirectory(f.env))
  const content = kind === "malformed" ? "unknown-version" : JSON.stringify({ schemaVersion: 1, sessionID: ID,
    binding: f.binding, activity: kind === "closed" ? "stopped" : kind, opened: true, ...(kind === "closed" ? { closedExplicitly: true } : {}) })
  await writeFile(f.paths.state, content)
  await writeFile(f.paths.snapshot, "prior snapshot")
  expect(await f.run()).toBe(false)
  expect(await readFile(f.paths.state, "utf8")).toBe(content)
  expect(await readFile(f.paths.snapshot, "utf8")).toBe("prior snapshot")
  expect(f.calls).toEqual([])
})

test.each(["native-exit", "native-reuse", "wrapper-exit", "wrapper-reuse"])("a %s during metadata persistence prevents publication", async (change) => {
  const f = await fixture()
  f.root = { ...f.root, terminal: "closed" }
  const open = f.ports.open
  f.ports.open = async (...args) => {
    const state = await open(...args)
    if (change === "native-exit") f.processes[120]!.state = "Z"
    if (change === "native-reuse") f.processes[120]!.start = "12001"
    if (change === "wrapper-exit") delete f.processes[110]
    if (change === "wrapper-reuse") f.processes[110]!.start = "11001"
    return state
  }
  expect(await f.run()).toBe(false)
  expect(await Bun.file(f.paths.state).exists()).toBe(false)
  expect(await Bun.file(f.paths.snapshot).exists()).toBe(false)
})

test("a failed metadata update cannot publish an open terminal", async () => {
  const f = await fixture()
  f.root = { ...f.root, terminal: "closed" }
  f.ports.open = async () => { throw new Error("injected failure") }
  await expect(f.run()).rejects.toThrow("injected failure")
  expect(await Bun.file(f.paths.state).exists()).toBe(false)
  expect(await Bun.file(f.paths.snapshot).exists()).toBe(false)
})

test("a hook winning the runtime lock cannot be overwritten by bootstrap", async () => {
  const f = await fixture(), locked = deferred(), release = deferred()
  const hook = withFileLock(f.paths.lock, async () => {
    locked.resolve()
    await release.promise
    await writeRuntime(f.paths.state, { schemaVersion: 1, sessionID: ID, binding: f.binding, activity: "working", opened: true })
  })
  await locked.promise
  const bootstrap = f.run()
  release.resolve()
  await hook
  expect(await bootstrap).toBe(false)
  expect(JSON.parse(await readFile(f.paths.state, "utf8")).activity).toBe("working")
  expect(f.calls).toEqual([])
})

test("a real hook following bootstrap replaces initial idle with its live activity", async () => {
  const f = await fixture(), opening = deferred(), release = deferred()
  f.root = { ...f.root, terminal: "closed" }
  const open = f.ports.open
  f.ports.open = async (...args) => { opening.resolve(); await release.promise; return open(...args) }
  const bootstrap = f.run()
  await opening.promise
  const hook = handleCodexHook({ session_id: ID, cwd: "/project", transcript_path: "/root.jsonl", hook_event_name: "UserPromptSubmit", turn_id: "turn" }, {
    env: f.env, ports: { ...f.ports, binding: async () => f.binding, alive: async () => true, resolve: () => ID,
      exit: async () => { throw new Error("Unexpected exit") },
      archive: async () => { throw new Error("Unexpected archive") } },
  })
  release.resolve()
  expect(await bootstrap).toBe(true)
  await hook
  expect((await f.snapshot()).observation.activity).toBe("working")
  expect(JSON.parse(await readFile(f.paths.state, "utf8")).turnID).toBe("turn")
})
