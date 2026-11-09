import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ClientBinding } from "../process-binding"
import { clientRuntimePaths, writeRuntimeJSON } from "../runtime"
import { hasOtherLiveClaudeSession } from "./terminal"

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
const binding: ClientBinding = { process: { pid: 120, startTicks: "8000", bootID: "boot" }, kitty: null }
const other: ClientBinding = { process: { pid: 121, startTicks: "8001", bootID: "boot" }, kitty: null }

async function fixture(extra = {}) {
  const directory = await mkdtemp(join(tmpdir(), "claude-terminal-test-")); directories.push(directory)
  const store = join(directory, "home", "session-tracker.sqlite")
  const paths = clientRuntimePaths(directory, "claude", other)
  const state = { schemaVersion: 1, sessionID: "root", binding: other, activity: "stopped", opened: true,
    pendingQuestions: [], claudeStorePath: store, ...extra }
  await writeRuntimeJSON(paths.state, state)
  return { directory, store, paths, state, check: (alive = true) => hasOtherLiveClaudeSession(directory, store, "root", binding, async () => alive) }
}

test.each([undefined, "other"])("a live Claude owner still protects the session after ambiguous end %s", async (endReason) => {
  const f = await fixture({ ended: true, endReason })
  expect(await f.check()).toBe(true)
  expect(await f.check(false)).toBe(false)
})

test.each(["clear", "resume", "logout", "prompt_input_exit"])("a departed Claude owner with reason %s does not retain shared presence", async (endReason) => {
  const f = await fixture({ ended: true, endReason })
  expect(await f.check()).toBe(false)
})

test.each([
  { closedExplicitly: true }, { exitIntent: "keep" }, { exitIntent: "future" }, { opened: false },
  { sessionID: "other-session" }, { claudeStorePath: "/another/store.sqlite" }, { binding },
  { binding: { ...other, process: { ...other.process, pid: 122 } } },
])("foreign or closed Claude runtimes cannot claim another active owner (%j)", async (extra) => {
  const f = await fixture(extra)
  expect(await f.check()).toBe(false)
})

test("legacy Claude runtime ownership is scoped by its verified snapshot or principal transcript", async () => {
  const f = await fixture({ claudeStorePath: undefined })
  expect(await f.check()).toBe(false)
  await writeRuntimeJSON(f.paths.snapshot, {
    schemaVersion: 1, instanceID: "claude-121-8001", process: other.process, kitty: other.kitty,
    claudeStorePath: f.store, observation: { client: "claude", sessionID: "root", directory: "/project",
      title: "Root", lifecycle: "open", terminal: "open", activity: "stopped", observedAt: 1 },
  })
  expect(await f.check()).toBe(true)
  await rm(f.paths.snapshot)
  await writeRuntimeJSON(f.paths.state, { ...f.state, transcriptPath: join(f.directory, "home", "projects", "project", "root.jsonl") })
  expect(await f.check()).toBe(true)
  await writeRuntimeJSON(f.paths.state, { ...f.state, transcriptPath: "/foreign/projects/project/root.jsonl" })
  expect(await f.check()).toBe(false)
})
