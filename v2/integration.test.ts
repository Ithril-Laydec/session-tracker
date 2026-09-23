import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { createOpencodeClient } from "@opencode-ai/sdk/v2"
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { listTrackedSessions } from "./lib/catalog"
import { METADATA_KEY, type LiveSnapshot, type SourceSession } from "./lib/model"
import { createSnapshotPublisher, type Snapshot } from "./lib/snapshot"
import { makeSource } from "./lib/source"
import { createTracker } from "./lib/tracker"
import { createTuiController } from "./lib/tui-controller"

test("SDK, controller, snapshots and offline catalog preserve intent through home, disposal and deliberate quit", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-integration-"))
  const databasePath = join(directory, "opencode.db")
  const runtimePath = join(directory, "runtime")
  let database: Database | undefined = new Database(databasePath)
  const closeDatabase = () => { database?.close(); database = undefined }
  try {
    database.exec("PRAGMA journal_mode=WAL")
    database.exec("CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT, time_archived INTEGER, time_updated INTEGER)")
    const insert = database.query("INSERT INTO session VALUES (?,?, '/project', ?, ?, NULL, 1234)")
    insert.run("ses_root", null, "Root", JSON.stringify({ otherPlugin: { keep: true } }))
    insert.run("ses_child", "ses_root", "Child", JSON.stringify({ childData: true }))

    let writes = 0
    let failLive = false
    let live: LiveSnapshot = { statuses: { ses_root: { type: "busy" } }, permissions: [], questions: [] }
    function readSession(id: string): SourceSession | undefined {
      const row = database!.query<{
        id: string; parent_id: string | null; directory: string; title: string; metadata: string;
      }, [string]>("SELECT * FROM session WHERE id=?").get(id)
      return row ? {
        id: row.id, ...(row.parent_id ? { parentID: row.parent_id } : {}),
        directory: row.directory, title: row.title, metadata: JSON.parse(row.metadata),
      } : undefined
    }
    const fakeFetch: typeof fetch = Object.assign(async (input: RequestInfo | URL) => {
      const request = input instanceof Request ? input : new Request(input)
      const url = new URL(request.url)
      const scope = url.searchParams.get("directory")
        ?? decodeURIComponent(request.headers.get("x-opencode-directory") ?? "")
      expect(scope).toBe("/project")
      if (!database) return Response.json({ message: "server stopped" }, { status: 503 })
      if (["/session/status", "/permission", "/question"].includes(url.pathname)) {
        if (failLive) return Response.json({ message: "temporarily unavailable" }, { status: 503 })
        return Response.json(url.pathname === "/session/status" ? live.statuses
          : url.pathname === "/permission" ? live.permissions : live.questions)
      }
      const match = /^\/session\/([^/]+)$/.exec(url.pathname)
      if (!match) return Response.json({ message: "unexpected route" }, { status: 404 })
      const id = decodeURIComponent(match[1])
      if (!readSession(id)) return Response.json({ message: "missing session" }, { status: 404 })
      if (request.method === "PATCH") {
        const body = await request.json() as { metadata: Record<string, unknown> }
        database.query("UPDATE session SET metadata=? WHERE id=?").run(JSON.stringify(body.metadata), id)
        writes++
      }
      return Response.json(readSession(id))
    }, { preconnect() {} })

    function createTui(instanceID: string) {
      const client = createOpencodeClient({ baseUrl: "http://fake-opencode.invalid", directory: "/project", fetch: fakeFetch })
      const publisher = createSnapshotPublisher({
        directory: runtimePath, instanceID,
        identities: async () => ({
          process: { pid: 101, startTicks: "10", bootID: "fixture-boot" },
          kitty: { pid: 202, startTicks: "20", bootID: "fixture-boot" },
        }),
      })
      return createTuiController(createTracker(makeSource(client), () => 1234), publisher)
    }
    const snapshot = async (instanceID: string): Promise<Snapshot> =>
      JSON.parse(await readFile(join(runtimePath, `${instanceID}.json`), "utf8"))
    const restoreIDs = () => listTrackedSessions(databasePath)
      .filter((session) => session.terminal === "open").map((session) => session.sessionID)

    const first = createTui("first")
    await first.select({ id: "ses_root" })
    expect((await snapshot("first")).observation).toMatchObject({ sessionID: "ses_root", activity: "working", terminal: "open" })
    expect(restoreIDs()).toEqual(["ses_root"])
    expect(writes).toBe(1)

    live = { statuses: { ses_child: { type: "busy" } }, permissions: [{ sessionID: "ses_child" }], questions: [{ sessionID: "ses_child" }] }
    await first.select({ id: "ses_child", parentID: "ses_root" })
    expect((await snapshot("first")).observation).toMatchObject({ sessionID: "ses_root", activity: "stopped" })
    expect(readSession("ses_child")?.metadata).toEqual({ childData: true })
    expect(writes).toBe(1)

    live.questions.push({ sessionID: "ses_root" })
    await first.refresh()
    expect((await snapshot("first")).observation.activity).toBe("asking")
    failLive = true
    await first.refresh()
    expect((await snapshot("first")).observation).toMatchObject({ activity: null, terminal: "open", error: "Live state unavailable" })
    expect(writes).toBe(1)
    failLive = false

    await first.select()
    expect(await readdir(runtimePath)).toEqual([])
    expect(restoreIDs()).toEqual(["ses_root"])
    await first.select({ id: "ses_root" })
    expect((await snapshot("first")).observation.sessionID).toBe("ses_root")
    expect(writes).toBe(1)

    await first.setLifecycle("stashed")
    await first.dispose()
    expect(await readdir(runtimePath)).toEqual([])
    // No server or TUI is alive; only native durable metadata remains available.
    closeDatabase()
    expect(restoreIDs()).toEqual(["ses_root"])
    expect(listTrackedSessions(databasePath)[0]).toMatchObject({ terminal: "open", lifecycle: "stashed" })

    database = new Database(databasePath)
    const second = createTui("second")
    await second.select({ id: "ses_root" })
    expect((await snapshot("second")).observation).toMatchObject({ terminal: "open", lifecycle: "stashed" })
    await second.close()
    await second.dispose()
    expect(readSession("ses_root")?.metadata?.otherPlugin).toEqual({ keep: true })
    expect(readSession("ses_root")?.metadata?.[METADATA_KEY]).toMatchObject({ terminal: "closed", lifecycle: "stashed" })
    expect(readSession("ses_child")?.metadata).toEqual({ childData: true })
    closeDatabase()
    expect(restoreIDs()).toEqual([])
    expect(await readdir(runtimePath)).toEqual([])
  } finally {
    closeDatabase()
    await rm(directory, { recursive: true, force: true })
  }
})
