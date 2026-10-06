import { afterEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { METADATA_KEY } from "../lib/model"
import { parseOptions } from "./st.ts"

const temporary: string[] = []
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-st-cli-"))
  temporary.push(directory)
  const path = join(directory, "opencode.db")
  const db = new Database(path)
  db.exec("CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT, time_archived INTEGER, time_updated INTEGER)")
  const insert = db.query("INSERT INTO session VALUES(?,?,?,?,?,NULL,?)")
  for (const [id, parent, project, lifecycle, terminal, title, updated] of [
    ["ses_root", null, directory, "open", "open", "Main", 100],
    ["ses_nested", null, join(directory, "nested"), "stashed", "closed", "Saved", 90],
    ["ses_neighbor", null, directory + "-other", "open", "open", "Other", 120],
    ["ses_child", "ses_root", directory, "open", "open", "Child", 130],
    ["ses_unsafe", null, directory, "archived", "closed", "Title\x1b]2;injected\x07\nline", 10],
  ] as const) {
    insert.run(id, parent, project, title,
      JSON.stringify({ [METADATA_KEY]: { schemaVersion: 1, sessionID: id, lifecycle, terminal } }), updated)
  }
  insert.run("ses_legacy", null, directory, "Untracked", "{}", 500)
  db.close()
  return { directory, path }
}

async function run(args: string[], cwd: string) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "st.ts"), ...args], {
    cwd, env: { ...process.env, XDG_RUNTIME_DIR: join(cwd, "missing-runtime"), NO_COLOR: "1" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  })
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  return { code, stdout, stderr }
}

test("st reads native metadata without TTY, filters directory descendants and leaves DB untouched", async () => {
  const { path, directory } = await fixture()
  const original = await readFile(path)
  const output = await run(["--db", path, "--json"], directory)
  expect(output.code).toBe(0)
  expect(output.stderr).toBe("")
  const rows = JSON.parse(output.stdout)
  expect(rows.map((row: { sessionID: string }) => row.sessionID)).toEqual(["ses_legacy", "ses_root", "ses_unsafe", "ses_nested"])
  expect(rows[0]).toMatchObject({ activity: null, terminal: null, lifecycle: "open" })
  expect(rows[1]).toMatchObject({ activity: null, terminal: "open", lifecycle: "open" })
  expect(await readFile(path)).toEqual(original)
  const recovered = await run(["--db", path, "--restore", "--all", "--json"], directory)
  expect(JSON.parse(recovered.stdout).map((row: { sessionID: string }) => row.sessionID)).toEqual(["ses_neighbor", "ses_root"])
})

test("plain listing is safe for pipes and strips terminal control sequences from titles", async () => {
  const { path, directory } = await fixture()
  const output = await run(["--db", path], directory)
  expect(output.code).toBe(0)
  expect(output.stdout).toContain("Main")
  expect(output.stdout).toContain("Untracked")
  expect(output.stdout).toContain("stash")
  expect(output.stdout).toContain("archived")
  expect(output.stdout).not.toContain("\x1b")
  expect(output.stdout).not.toContain("\x07")
  expect(output.stdout).not.toContain("Child")
})

test("st combines both native catalogs, retains qualified activity dates and labels the final client column", async () => {
  const { path, directory } = await fixture()
  const codexPath = join(directory, "state_5.sqlite")
  const db = new Database(codexPath)
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT,title TEXT,source TEXT,archived INTEGER,updated_at INTEGER)")
  db.query("INSERT INTO threads VALUES(?,?,?,?,0,3)").run("ses_root", directory, "Codex root", "cli")
  db.close()
  const before = await readFile(codexPath)
  const output = await run(["--db", path, "--codex-db", codexPath, "--json"], directory)
  expect(output.code).toBe(0)
  expect(output.stderr).toBe("")
  const rows = JSON.parse(output.stdout)
  expect(rows.filter((row: { sessionID: string }) => row.sessionID === "ses_root")).toHaveLength(2)
  expect(rows.find((row: { client?: string }) => row.client === "codex")).toMatchObject({ lastActivityAt: 3000, sessionID: "ses_root", terminal: null })
  expect(rows.find((row: { client?: string; sessionID: string }) => row.client === "opencode" && row.sessionID === "ses_root")).toMatchObject({ lastActivityAt: null })
  const table = await run(["--db", path, "--codex-db", codexPath, "--list"], directory)
  expect(table.stdout.split("\n")[0]!.trimEnd()).toEndWith("CLIENT")
  expect(table.stdout).toContain("Codex")
  expect(table.stdout).toContain("OpenCode")
  expect(await readFile(codexPath)).toEqual(before)
})

test("st hides confirmed empty Codex history while preserving useful sessions, directory priority and restore", async () => {
  const { path, directory } = await fixture()
  const codexPath = join(directory, "state_5.sqlite")
  const rolloutPath = join(directory, "rollout.jsonl")
  const rollout = "metadata-only\n"
  await writeFile(rolloutPath, rollout)
  const db = new Database(codexPath)
  db.exec(`CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT,title TEXT,source TEXT,archived INTEGER,updated_at INTEGER,
    name TEXT,first_user_message TEXT,preview TEXT,tokens_used INTEGER,history_mode TEXT,rollout_path TEXT);
    CREATE TABLE thread_attachments(id TEXT PRIMARY KEY,thread_id TEXT,attachment_type TEXT,identity_key TEXT,payload TEXT);`)
  for (const [id, name, firstMessage] of [["codex_empty", null, ""], ["codex_named", "Named deliberately", ""],
    ["codex_started", null, "First message"], ["codex_command", null, ""]] as const) {
    db.query("INSERT INTO threads VALUES(?,?,'','cli',0,3,?,?,'',0,'paginated',?)")
      .run(id, directory, name, firstMessage, rolloutPath)
  }
  db.query("INSERT INTO thread_attachments VALUES('tracker','codex_empty',?,'1',?)").run(METADATA_KEY, JSON.stringify({
    journalVersion: 1, sessionID: "codex_empty", revision: 1,
    state: { schemaVersion: 1, sessionID: "codex_empty", lifecycle: "open", terminal: "open", priority: 9,
      directoryPriority: { directory, revision: 1, value: 9 } },
  }))
  db.close()
  const historyPath = join(directory, "thread_history_1.sqlite")
  const history = new Database(historyPath)
  history.exec(`CREATE TABLE thread_items(thread_id TEXT);
    CREATE TABLE thread_realtime_items(thread_id TEXT);
    CREATE TABLE thread_history_projection_state(thread_id TEXT,next_rollout_byte_offset INTEGER);`)
  for (const id of ["codex_empty", "codex_named", "codex_started", "codex_command"]) {
    history.query("INSERT INTO thread_history_projection_state VALUES(?,?)").run(id, Buffer.byteLength(rollout))
  }
  history.exec("INSERT INTO thread_items VALUES('codex_command')")
  history.close()
  const before = await readFile(codexPath), historyBefore = await readFile(historyPath)
  const args = ["--db", path, "--codex-db", codexPath]
  const output = await run([...args, "--json"], directory)
  expect(output.code).toBe(0)
  expect(output.stderr).toBe("")
  const rows = JSON.parse(output.stdout) as { sessionID: string; client: string; priority: number }[]
  expect(rows.filter((row) => row.client === "codex").map((row) => row.sessionID).sort())
    .toEqual(["codex_command", "codex_named", "codex_started"])
  expect(rows.find((row) => row.sessionID === "codex_started")!.priority).toBe(9)
  expect(rows.find((row) => row.sessionID === "ses_root")!.priority).toBe(9)
  const table = await run([...args, "--list"], directory)
  expect(table.code).toBe(0)
  expect(table.stdout).toContain("Named deliberately")
  expect(table.stdout.match(/Codex/g)).toHaveLength(3)
  const restored = await run([...args, "--restore", "--json"], directory)
  expect(restored.code).toBe(0)
  expect((JSON.parse(restored.stdout) as { sessionID: string }[]).some((row) => row.sessionID === "codex_empty")).toBe(true)
  expect(await readFile(codexPath)).toEqual(before)
  expect(await readFile(historyPath)).toEqual(historyBefore)
})

test("explicit OpenCode DB ignores Codex configuration and invalid defaults disable only that source", async () => {
  const { path, directory } = await fixture()
  await writeFile(join(directory, "config.toml"), "not valid = [toml")
  const env = { CODEX_HOME: directory, OPENCODE_DB: path }
  expect(parseOptions(["--db", path], directory, env)).toMatchObject({ includeCodex: false, codexDatabasePath: undefined })
  const mixed = parseOptions([], directory, env)
  expect(mixed.includeCodex).toBe(false)
  expect(mixed.codexError).toBeDefined()
  expect(mixed.databasePath).toBe(path)
})

test("default st includes nested sessions recorded under another path to the same directory", async () => {
  const { path, directory } = await fixture()
  const project = join(directory, "project"), alias = join(directory, "alias")
  await mkdir(join(project, "one", "two"), { recursive: true })
  await symlink(project, alias)
  const db = new Database(path)
  const insert = db.query("INSERT INTO session VALUES (?,NULL,?,?,NULL,NULL,1)")
  insert.run("ses_deep", join(project, "one", "two"), "Deep")
  insert.run("ses_alias", join(alias, "one", "two"), "Aliased")
  insert.run("ses_project_neighbor", project + "-other", "Neighbor")
  db.close()
  const original = await readFile(path)
  for (const args of [[], ["--project", alias]]) {
    const output = await run(["--db", path, "--json", ...args], project)
    expect(output.code).toBe(0)
    expect(JSON.parse(output.stdout).map((row: { sessionID: string }) => row.sessionID)).toEqual(["ses_alias", "ses_deep"])
  }
  expect(await readFile(path)).toEqual(original)
})

test("help needs no DB or TTY and invalid arguments fail before touching the DB", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-st-help-")); temporary.push(directory)
  const help = await run(["--db", join(directory, "absent.db"), "--help"], directory)
  expect(help.code).toBe(0)
  expect(help.stdout).toContain("--restore")
  const invalid = await run(["--db"], directory)
  expect(invalid.code).toBe(1)
  expect(invalid.stderr).toContain("Falta una ruta")
})

test("CLI options resolve relative paths and distinguish terminal recovery from lifecycle", () => {
  expect(parseOptions(["--all", "--project", "nested", "--restore", "--list"], "/project", {}))
    .toMatchObject({ all: false, project: "/project/nested", restore: true, list: true })
  expect(parseOptions(["--project", "/elsewhere", "--current"], "/project", {}))
    .toMatchObject({ all: false, project: undefined })
  expect(parseOptions(["--project", "/elsewhere", "--all"], "/project", {}))
    .toMatchObject({ all: true, project: undefined })
  expect(() => parseOptions(["stash", "ses_root"], "/project", {})).toThrow("Argumento desconocido")
})
