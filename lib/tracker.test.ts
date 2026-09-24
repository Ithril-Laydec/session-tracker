import { describe, expect, test } from "bun:test"
import { METADATA_KEY, readState, type Lifecycle, type LiveSnapshot, type SessionSource, type SourceSession } from "./model"
import { createTracker } from "./tracker"

function fixture() {
  let session: SourceSession = { id: "ses_root", directory: "/project", title: "Root", metadata: { otherPlugin: { keep: true } } }
  let live: LiveSnapshot = { statuses: {}, permissions: [], questions: [] }
  const writes: Record<string, unknown>[] = []
  const source: SessionSource = {
    async get() { return structuredClone(session) },
    async updateMetadata(_id, metadata) { writes.push(structuredClone(metadata)); session.metadata = structuredClone(metadata) },
    async live() { return live },
  }
  return { source, writes, session, setLive: (value: LiveSnapshot) => { live = value }, tracker: createTracker(source, () => 1234) }
}

describe("durable root intent", () => {
  test.each(["archived", "stashed"] as const)("reactivation of %s preserves terminal, priority and recovery metadata", async (lifecycle) => {
    const f = fixture()
    f.session.metadata![METADATA_KEY] = {
      schemaVersion: 1, sessionID: "ses_root", lifecycle, terminal: "open", priority: 4,
      recovery: { slot: 3, directory: "/project" }, futureField: "keep",
    }
    await f.tracker.setLifecycle("ses_root", "open")
    expect(f.session.metadata![METADATA_KEY]).toEqual({
      schemaVersion: 1, sessionID: "ses_root", lifecycle: "open", terminal: "open", priority: 4,
      recovery: { slot: 3, directory: "/project" }, futureField: "keep",
    })
    await f.tracker.setLifecycle("ses_root", "open")
    expect(f.writes).toHaveLength(1)
  })

  test("reopen after abrupt loss keeps open; only explicit close clears the latch", async () => {
    const f = fixture()
    await f.tracker.open("ses_root")
    await f.tracker.setLifecycle("ses_root", "stashed")
    // Drop the tracker as a killed process would, without calling close.
    const restarted = createTracker(f.source)
    expect((await restarted.observe("ses_root")).terminal).toBe("open")
    await restarted.open("ses_root")
    expect((await restarted.observe("ses_root")).lifecycle).toBe("stashed")
    await restarted.close("ses_root")
    const afterQuit = createTracker(f.source)
    expect((await afterQuit.observe("ses_root")).terminal).toBe("closed")
    expect(f.session.metadata?.otherPlugin).toEqual({ keep: true })
  })

  test("parallel explicit actions serialize fresh reads and preserve unrelated metadata", async () => {
    const f = fixture()
    await Promise.all([f.tracker.open("ses_root"), f.tracker.setLifecycle("ses_root", "archived"), f.tracker.close("ses_root")])
    expect(readState(f.session)).toMatchObject({ lifecycle: "archived", terminal: "closed" })
    expect(f.session.metadata?.otherPlugin).toEqual({ keep: true })
    expect(f.writes).toHaveLength(3)
  })

  test.each(["archived", "stashed"] as const)("close with %s saves organization and terminal in one write", async (lifecycle) => {
    const f = fixture()
    await f.tracker.open("ses_root")
    Object.assign(f.session.metadata![METADATA_KEY]!, { priority: 7, futureField: "keep" })
    const state = await f.tracker.close("ses_root", lifecycle)
    expect(state).toMatchObject({ lifecycle, terminal: "closed", priority: 7 })
    expect(f.writes).toHaveLength(2)
    expect(f.writes[1]).toEqual({ otherPlugin: { keep: true }, [METADATA_KEY]: {
      schemaVersion: 1, sessionID: "ses_root", lifecycle, terminal: "closed", priority: 7, futureField: "keep",
    } })
    expect(await createTracker(f.source).observe("ses_root")).toMatchObject({ lifecycle, terminal: "closed" })
    await f.tracker.close("ses_root", lifecycle)
    expect(f.writes).toHaveLength(2)
  })

  test("failed combined close changes neither organization nor terminal and can be retried", async () => {
    const f = fixture()
    await f.tracker.open("ses_root")
    const update = f.source.updateMetadata
    f.source.updateMetadata = async () => { throw new Error("database unavailable") }
    await expect(f.tracker.close("ses_root", "archived")).rejects.toThrow("database unavailable")
    expect(readState(f.session)).toMatchObject({ lifecycle: "open", terminal: "open" })
    expect(f.writes).toHaveLength(1)
    f.source.updateMetadata = update
    await f.tracker.close("ses_root", "archived")
    expect(readState(f.session)).toMatchObject({ lifecycle: "archived", terminal: "closed" })
    expect(f.writes).toHaveLength(2)
  })

  test("explicit close records closed terminal intent even when organization-only metadata already matches", async () => {
    const f = fixture()
    f.session.metadata![METADATA_KEY] = { schemaVersion: 1, sessionID: "ses_root", lifecycle: "archived", priority: 3 }
    await f.tracker.close("ses_root", "archived")
    expect(f.writes).toHaveLength(1)
    expect(f.session.metadata![METADATA_KEY]).toEqual({ schemaVersion: 1, sessionID: "ses_root", lifecycle: "archived", terminal: "closed", priority: 3 })
  })

  test("combined close rejects invalid lifecycle values before reading or writing the source", async () => {
    const f = fixture()
    let reads = 0
    const get = f.source.get
    f.source.get = async (id) => { reads++; return get(id) }
    for (const lifecycle of ["closed", "stash", null, ""] as unknown as Lifecycle[]) {
      await expect(f.tracker.close("ses_root", lifecycle)).rejects.toThrow("Invalid lifecycle")
    }
    expect(reads).toBe(0)
    expect(f.writes).toHaveLength(0)
  })

  test("repeated open and live polling do not touch DB recency", async () => {
    const f = fixture()
    await f.tracker.open("ses_root")
    await f.tracker.open("ses_root")
    await f.tracker.observe("ses_root")
    await f.tracker.observe("ses_root")
    expect(f.writes).toHaveLength(1)
  })

  test("forked metadata cannot claim its parent's open terminal or lifecycle", async () => {
    const f = fixture()
    f.session.metadata![METADATA_KEY] = { schemaVersion: 1, sessionID: "ses_parent", lifecycle: "stashed", terminal: "open" }
    expect(readState(f.session)).toMatchObject({ terminal: "closed", lifecycle: "open" })
    await f.tracker.open("ses_root")
    expect(readState(f.session)).toMatchObject({ sessionID: "ses_root", terminal: "open", lifecycle: "open" })
  })

  test("children and unsupported schemas never receive metadata writes", async () => {
    const f = fixture()
    f.session.parentID = "ses_parent"
    try { await f.tracker.open("ses_root"); throw new Error("Expected rejection") } catch (error) {
      expect((error as Error).message).toContain("root")
    }
    delete f.session.parentID
    f.session.metadata![METADATA_KEY] = { schemaVersion: 2, sessionID: "ses_root", terminal: "open", lifecycle: "open" }
    try { await f.tracker.close("ses_root"); throw new Error("Expected rejection") } catch (error) {
      expect((error as Error).message).toContain("Unsupported")
    }
    expect(f.writes).toHaveLength(0)
  })

  test("a failed write is reported and does not poison later actions", async () => {
    const f = fixture()
    const update = f.source.updateMetadata
    f.source.updateMetadata = async () => { throw new Error("unavailable") }
    try { await f.tracker.open("ses_root"); throw new Error("Expected rejection") } catch (error) {
      expect((error as Error).message).toBe("unavailable")
    }
    expect(readState(f.session).terminal).toBe("closed")
    f.source.updateMetadata = update
    await f.tracker.open("ses_root")
    expect(readState(f.session).terminal).toBe("open")
  })
})

describe("activity comes only from the root", () => {
  test.each(["busy", "retry"] as const)("root %s remains working despite idle children", async (type) => {
    const f = fixture()
    f.setLive({ statuses: { ses_root: { type }, ses_child: { type: "idle" } }, permissions: [], questions: [] })
    expect((await f.tracker.observe("ses_root")).activity).toBe("working")
  })

  test("busy or asking children cannot change a stopped root", async () => {
    const f = fixture()
    f.setLive({ statuses: { ses_child: { type: "busy" } }, permissions: [{ sessionID: "ses_child" }], questions: [{ sessionID: "ses_child" }] })
    expect((await f.tracker.observe("ses_root")).activity).toBe("stopped")
  })

  test.each(["permissions", "questions"] as const)("root pending %s overrides busy and recovers after reply", async (field) => {
    const f = fixture()
    const live: LiveSnapshot = { statuses: { ses_root: { type: "busy" } }, permissions: [], questions: [] }
    live[field] = [{ sessionID: "ses_root" }]
    f.setLive(live)
    expect((await f.tracker.observe("ses_root")).activity).toBe("asking")
    live[field] = []
    expect((await f.tracker.observe("ses_root")).activity).toBe("working")
    live.statuses = {}
    expect((await f.tracker.observe("ses_root")).activity).toBe("stopped")
    expect(f.writes).toHaveLength(0)
  })

  test("failed observation reports unavailable without closing or inventing stopped", async () => {
    const f = fixture()
    await f.tracker.open("ses_root")
    f.source.live = async () => { throw new Error("credentials must not leak") }
    expect(await f.tracker.observe("ses_root")).toMatchObject({ activity: null, terminal: "open", observedAt: 1234, error: "Live state unavailable" })
    expect(readState(f.session).terminal).toBe("open")
    expect(f.writes).toHaveLength(1)
  })
})
