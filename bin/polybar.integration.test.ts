import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createInterface } from "node:readline"
import { fileURLToPath } from "node:url"
import { parseProcessStat, type DesktopSnapshot, type SlotProjection } from "../lib/desktop"
import { METADATA_KEY } from "../lib/model"
import { notifyCatalogChange } from "../lib/catalog-events"
import { CODEX_ATTACHMENT_TYPE } from "../lib/codex/store"

test("reader combines clients, follows native edits, isolates unavailable catalogs and detects death without polling", async () => {
  const temporary = await mkdtemp(join(tmpdir(), "session-tracker-v2-reader-"))
  const bin = join(temporary, "bin")
  const runtime = join(temporary, "runtime")
  const databasePath = join(temporary, "opencode.db")
  const database = new Database(databasePath)
  const codexDatabasePath = join(temporary, "state_5.sqlite")
  const codex = new Database(codexDatabasePath)
  codex.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT,title TEXT,source TEXT,archived INTEGER,updated_at INTEGER)")
  codex.exec("CREATE TABLE thread_attachments(id TEXT,thread_id TEXT,attachment_type TEXT,identity_key TEXT,payload TEXT)")
  codex.query("INSERT INTO threads VALUES ('root-test',?,'Codex fixture','cli',0,1)").run(temporary)
  database.exec("CREATE TABLE session (id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT)")
  const state = { schemaVersion: 1, sessionID: "root-test", lifecycle: "open", terminal: "open" }
  database.query("INSERT INTO session VALUES (?,NULL,?,?,?)").run("root-test", temporary, "Fixture", JSON.stringify({ [METADATA_KEY]: state }))
  const updateLifecycle = (lifecycle: string) => database.query("UPDATE session SET metadata=? WHERE id=?")
    .run(JSON.stringify({ [METADATA_KEY]: { ...state, lifecycle } }), "root-test")
  const updateCodexLifecycle = (lifecycle: string) => codex.query("UPDATE thread_attachments SET payload=?").run(JSON.stringify({
    journalVersion: 1, sessionID: "root-test", revision: 1, state: { ...state, lifecycle },
  }))
  codex.query("INSERT INTO thread_attachments VALUES ('attachment','root-test',?,'1:fixture','{}')").run(CODEX_ATTACHMENT_TYPE)
  updateCodexLifecycle("open")
  const python = Bun.which("python3")!
  const children: ChildProcessWithoutNullStreams[] = []
  const output: SlotProjection[] = []
  let stderr = ""
  async function until(predicate: () => boolean) {
    const deadline = Date.now() + 1_500
    while (!predicate()) {
      if (Date.now() >= deadline) throw new Error(`Reader event timeout: ${JSON.stringify(output)} ${stderr}`)
      await Bun.sleep(5)
    }
  }
  function launch(command: string, args: string[], options = {}) {
    const child = spawn(command, args, { stdio: "pipe", detached: true, ...options })
    children.push(child)
    return child
  }
  try {
    await mkdir(bin)
    // PATH contains only these fixtures and Python: no test command can reach the real desktop.
    await symlink(python, join(bin, "python3"))
    await writeFile(join(bin, "i3-msg"), `#!${python}
import json, signal, sys
if sys.argv[1:] == ["-t", "get_tree"]:
    print(json.dumps({"type": "root", "nodes": [{"type": "workspace", "num": 2, "nodes": [{"type": "con", "window": 900}]}]}))
elif sys.argv[1:] == ["-t", "subscribe", "-m", '["workspace","window"]']:
    print('{"success":true}', flush=True)
    signal.pause()
else:
    sys.exit(2)
`, { mode: 0o755 })
    await writeFile(join(bin, "xdotool"), `#!${python}
import sys
if len(sys.argv) != 4 or sys.argv[1:3] != ["search", "--pid"]:
    sys.exit(2)
print(900)
`, { mode: 0o755 })

    const target = launch(python, ["-c", "import signal; signal.pause()"])
    await once(target, "spawn")
    const identity = {
      pid: target.pid!,
      startTicks: parseProcessStat(await readFile(`/proc/${target.pid}/stat`, "utf8"))!.startTicks,
      bootID: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
    }
    const reader = launch(process.execPath, [fileURLToPath(new URL("./polybar.ts", import.meta.url)), "--runtime-dir", runtime, "--db", databasePath, "--codex-db", codexDatabasePath], {
      env: { ...process.env, PATH: bin, DISPLAY: "", I3SOCK: "", XAUTHORITY: "" },
    })
    reader.stderr.on("data", (chunk) => { stderr += chunk })
    const lines = createInterface({ input: reader.stdout })
    lines.on("line", (line) => { output.push(JSON.parse(line)) })
    // The missing-directory watch is installed before the first output; ack ordering is immaterial.
    await until(() => output.length >= 1)
    expect(output.at(-1)).toEqual({})

    const snapshot: DesktopSnapshot = {
      schemaVersion: 1, instanceID: "integration-test", process: identity, kitty: identity,
      observation: {
        sessionID: "root-test", directory: temporary, title: "Fixture", lifecycle: "open",
        terminal: "open", activity: "working", observedAt: 1,
      },
    }
    await mkdir(runtime)
    const serialized = JSON.stringify(snapshot)
    await writeFile(join(runtime, ".publication.tmp"), serialized)
    const snapshotPath = join(runtime, "instance.json")
    await rename(join(runtime, ".publication.tmp"), snapshotPath)
    await until(() => output.at(-1)?.["2"]?.activity === "working")
    expect(output.at(-1)).toEqual({ 2: { activity: "working", degraded: false } })

    // An already running TUI still has its old snapshot. Tab edits must nevertheless
    // reach Polybar immediately, without restarting that conversation or polling SQLite.
    updateLifecycle("archived")
    await notifyCatalogChange(runtime)
    await until(() => Object.keys(output.at(-1)!).length === 0)
    expect(await readFile(snapshotPath, "utf8")).toBe(serialized)
    updateLifecycle("open")
    await notifyCatalogChange(runtime)
    await until(() => output.at(-1)?.["2"]?.activity === "working")

    const codexSnapshot: DesktopSnapshot = {
      ...snapshot, instanceID: "codex-integration", codexDatabasePath,
      observation: { ...snapshot.observation, client: "codex", activity: "asking" },
    }
    const codexSerialized = JSON.stringify(codexSnapshot)
    const codexSnapshotPath = join(runtime, "codex.json")
    await writeFile(join(runtime, ".codex.tmp"), codexSerialized)
    await rename(join(runtime, ".codex.tmp"), codexSnapshotPath)
    await until(() => output.at(-1)?.["2"]?.activity === "asking")
    expect(output.at(-1)).toEqual({ 2: { activity: "asking", degraded: false } })
    updateCodexLifecycle("stashed")
    await notifyCatalogChange(runtime)
    await until(() => output.at(-1)?.["2"]?.activity === "working")
    expect(await readFile(codexSnapshotPath, "utf8")).toBe(codexSerialized)

    codex.exec("ALTER TABLE threads RENAME TO unavailable_threads")
    await notifyCatalogChange(runtime)
    await until(() => output.at(-1)?.["2"]?.degraded === true)
    expect(output.at(-1)).toEqual({ 2: { activity: "working", degraded: true } })
    codex.exec("ALTER TABLE unavailable_threads RENAME TO threads")
    await notifyCatalogChange(runtime)
    await until(() => output.at(-1)?.["2"]?.degraded === false)

    // Only this disposable child dies; no snapshot write or fake i3 event follows.
    const exited = once(target, "close")
    target.kill("SIGKILL")
    await exited
    await until(() => Object.keys(output.at(-1)!).length === 0)
    expect(await readFile(snapshotPath, "utf8")).toBe(serialized)
    expect(JSON.parse(await readFile(snapshotPath, "utf8")).observation.terminal).toBe("open")
    expect(stderr).toBe("")
    lines.close()
  } finally {
    await Promise.all(children.map(async (child) => {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, "close")
        child.kill()
        await Promise.race([closed, Bun.sleep(500)])
      }
      // Every child owns a fresh process group; remove only our test's descendants on failure.
      try { process.kill(-child.pid!, "SIGKILL") } catch { /* Already exited. */ }
    }))
    database.close()
    codex.close()
    await rm(temporary, { recursive: true, force: true })
  }
}, 5_000)
