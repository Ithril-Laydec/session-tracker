import { afterEach, expect, test } from "bun:test"
import { mkdtemp, readFile, readdir, rm, stat, unlink } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createSnapshotPublisher, parseProcStat } from "./snapshot"
import type { Observation } from "./model"
import { parseSnapshot } from "./desktop"

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
const observation: Observation = { sessionID: "ses_root", directory: "/project", title: "Root", lifecycle: "open", terminal: "open", activity: "working", observedAt: 1234 }
const identities = async () => ({ process: { pid: 111, startTicks: "99", bootID: "boot" }, kitty: null })

test("publishes one complete private snapshot and cleanup does not change durable intent", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-snapshot-")); directories.push(directory)
  const publisher = createSnapshotPublisher({ directory, instanceID: "instance", identities })
  await publisher.publish(observation)
  expect(JSON.parse(await readFile(join(directory, "instance.json"), "utf8"))).toMatchObject({ schemaVersion: 1, observation, process: { pid: 111 } })
  expect((await stat(join(directory, "instance.json"))).mode & 0o777).toBe(0o600)
  await publisher.remove()
  await publisher.publish({ ...observation, activity: "stopped" })
  expect(await readdir(directory)).toEqual([])
  expect(observation.terminal).toBe("open")
})

test("publishes the selected profile while accepting older snapshots without a profile", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-profile-")); directories.push(directory)
  const publisher = createSnapshotPublisher({ directory, instanceID: "instance", identities, profile: "gentle-ai" })
  await publisher.publish(observation)
  const snapshot = JSON.parse(await readFile(join(directory, "instance.json"), "utf8"))
  expect(snapshot.profile).toBe("gentle-ai")
  expect(parseSnapshot(snapshot)?.profile).toBe("gentle-ai")
  delete snapshot.profile
  expect(parseSnapshot(snapshot)?.observation).toEqual(observation)
  expect(parseSnapshot({ ...snapshot, profile: "unknown" })).toBeUndefined()
  await publisher.remove()
})

test("dispose during a pending publish cannot leave a late snapshot", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-dispose-")); directories.push(directory)
  let release!: () => void
  let entered!: () => void
  const ready = new Promise<void>((resolve) => { entered = resolve })
  const blocked = new Promise<void>((resolve) => { release = resolve })
  const publisher = createSnapshotPublisher({ directory, instanceID: "instance", identities: async () => { entered(); await blocked; return identities() } })
  const publishing = publisher.publish(observation)
  await ready
  const removing = publisher.remove()
  release()
  await Promise.all([publishing, removing])
  expect(await readdir(directory)).toEqual([])
})

test("home clears the view but a subsequent conversation can publish again", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-route-")); directories.push(directory)
  const publisher = createSnapshotPublisher({ directory, instanceID: "instance", identities })
  await publisher.publish(observation)
  await publisher.clear()
  expect(await readdir(directory)).toEqual([])
  await publisher.publish({ ...observation, sessionID: "ses_next" })
  expect(JSON.parse(await readFile(join(directory, "instance.json"), "utf8")).observation.sessionID).toBe("ses_next")
  await publisher.remove()
})

test("proc stat parser handles parentheses and spaces in the command name", () => {
  const fields = Array.from({ length: 20 }, () => "0"); fields[0] = "S"; fields[1] = "12"; fields[19] = "1234567"
  expect(parseProcStat(`34 (name ) with spaces) ${fields.join(" ")}`)).toEqual({ parentPID: 12, startTicks: "1234567", name: "name ) with spaces" })
})

test("unchanged observations do not rewrite snapshots, and clearing allows the same state again", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-v2-quiet-")); directories.push(directory)
  const publisher = createSnapshotPublisher({ directory, instanceID: "instance", identities })
  const file = join(directory, "instance.json")
  await publisher.publish(observation)
  const original = await stat(file)
  await publisher.publish({ ...observation, observedAt: observation.observedAt + 60_000 })
  expect((await stat(file)).ino).toBe(original.ino)
  expect(JSON.parse(await readFile(file, "utf8")).observation.observedAt).toBe(observation.observedAt)
  await unlink(file)
  await publisher.publish(observation)
  expect(JSON.parse(await readFile(file, "utf8")).observation.activity).toBe("working")
  await publisher.publish({ ...observation, activity: "stopped", observedAt: observation.observedAt + 60_001 })
  expect(JSON.parse(await readFile(file, "utf8")).observation.activity).toBe("stopped")
  await publisher.clear()
  await publisher.publish({ ...observation, activity: "stopped" })
  expect(JSON.parse(await readFile(file, "utf8")).observation.activity).toBe("stopped")
  await publisher.remove()
})
