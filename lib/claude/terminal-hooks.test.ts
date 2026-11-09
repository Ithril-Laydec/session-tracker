import { expect, test } from "bun:test"
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { handleClaudeHook, commandClaude } from "./hooks"
import { defaultClaudeStorePath } from "./paths"
import { listClaudeEntries, setClaudePriorities, saveClaudeRecoveryInfoResult } from "./store"
import { clientRuntimePaths, runtimeDirectory } from "../runtime"
import type { ClientBinding } from "../process-binding"

const binding: ClientBinding = {
  process: { pid: 321, startTicks: "555", bootID: "boot" }, kitty: null,
}

async function fixture(run: (f: {
  hook(id: string, event: string, extra?: Record<string, unknown>, owner?: ClientBinding): Promise<void>
  entries(): ReturnType<typeof listClaudeEntries>
  paths: ReturnType<typeof clientRuntimePaths>
  env: NodeJS.ProcessEnv
  store: string
}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "claude-terminal-hooks-"))
  const env = { HOME: root, CLAUDE_CONFIG_DIR: join(root, "claude"), XDG_RUNTIME_DIR: root }
  const project = join(env.CLAUDE_CONFIG_DIR, "projects", "fixture")
  await mkdir(project, { recursive: true })
  const store = defaultClaudeStorePath(env)
  try {
    await run({
      env, store, entries: () => listClaudeEntries(store),
      paths: clientRuntimePaths(runtimeDirectory(env), "claude", binding),
      async hook(id, event, extra = {}, owner = binding) {
        const transcript = join(project, `${id}.jsonl`)
        await writeFile(transcript, "", { flag: "a" })
        await handleClaudeHook({
          session_id: id, cwd: "/project", transcript_path: transcript, hook_event_name: event, ...extra,
        }, { env, binding: async () => owner, alive: async () => true, now: () => 1000 })
      },
    })
  } finally { await rm(root, { recursive: true, force: true }) }
}

test.each(["resume", "clear", "logout"])("Claude %s closes the departing conversation before a later normal quit", (reason) =>
  fixture(async (f) => {
    await f.hook("first", "SessionStart")
    await f.hook("first", "UserPromptSubmit")
    setClaudePriorities(f.store, [{ sessionID: "first", priority: 7, expectedPriority: 0 }])
    saveClaudeRecoveryInfoResult(f.store, "first", { placement: { slot: 3, output: "DP-1", monitorIndex: 0 } })
    await f.hook("first", "SessionEnd", { reason })
    await f.hook("second", "SessionStart", { source: "resume" })
    await f.hook("second", "SessionEnd", { reason: "prompt_input_exit" })
    expect(f.entries().map((row) => [row.sessionID, row.terminal])).toEqual([["first", "closed"], ["second", "closed"]])
    expect(f.entries()[0]).toMatchObject({ lifecycle: "open", priority: 7, recovery: { placement: { slot: 3 } } })
  }))

test("Claude processes an explicit quit after an ambiguous SessionEnd", () => fixture(async (f) => {
  await f.hook("first", "SessionStart")
  await f.hook("first", "SessionEnd", { reason: "other" })
  expect(f.entries()[0]!.terminal).toBe("open")
  await f.hook("first", "SessionEnd", { reason: "prompt_input_exit" })
  expect(f.entries()[0]!.terminal).toBe("closed")
  await f.hook("first", "PostToolUse")
  expect(f.entries()[0]!.terminal).toBe("closed")
}))

test("Claude switching roots also closes the old root if its SessionEnd was lost", () => fixture(async (f) => {
  await f.hook("first", "SessionStart")
  await f.hook("second", "SessionStart", { source: "resume" })
  expect(f.entries().map((row) => [row.sessionID, row.terminal])).toEqual([["first", "closed"], ["second", "open"]])
  const before = await readFile(f.paths.snapshot, "utf8")
  for (const event of ["PostToolUse", "Stop", "SessionEnd"]) {
    await f.hook("first", event, { reason: "prompt_input_exit" })
    expect(await readFile(f.paths.snapshot, "utf8")).toBe(before)
    expect(JSON.parse(await readFile(f.paths.state, "utf8")).sessionID).toBe("second")
  }
}))

test("Claude same-session resume and compaction retain terminal intent", () => fixture(async (f) => {
  await f.hook("first", "SessionStart")
  for (const source of ["resume", "compact"]) {
    await f.hook("first", "SessionStart", { source })
    expect(f.entries()[0]!.terminal).toBe("open")
  }
}))

test("Claude keep survives all late SessionEnd reasons", () => fixture(async (f) => {
  await f.hook("first", "SessionStart")
  await commandClaude("keep", f.env, { binding: async () => binding, alive: async () => true, exit: async () => {} })
  for (const reason of ["other", "prompt_input_exit", "resume", "clear", "logout"]) {
    await f.hook("first", "SessionEnd", { reason })
    expect(f.entries()[0]!.terminal).toBe("open")
  }
}))

test("Claude closes shared terminal intent only after the last live instance leaves", () => fixture(async (f) => {
  const other = { ...binding, process: { ...binding.process, pid: 322 } }
  await f.hook("first", "SessionStart")
  await f.hook("first", "SessionStart", {}, other)
  await f.hook("first", "SessionEnd", { reason: "prompt_input_exit" })
  expect(f.entries()[0]!.terminal).toBe("open")
  await f.hook("first", "SessionEnd", { reason: "prompt_input_exit" }, other)
  expect(f.entries()[0]!.terminal).toBe("closed")
}))

test("Claude simultaneous departures cannot preserve each other's terminal intent", () => fixture(async (f) => {
  const other = { ...binding, process: { ...binding.process, pid: 322 } }
  await f.hook("first", "SessionStart")
  await f.hook("first", "SessionStart", {}, other)
  await Promise.all([
    f.hook("first", "SessionEnd", { reason: "prompt_input_exit" }),
    f.hook("first", "SessionEnd", { reason: "prompt_input_exit" }, other),
  ])
  expect(f.entries()[0]!.terminal).toBe("closed")
}))

test("Claude a late ambiguous end cannot undo evidence of an explicit departure", () => fixture(async (f) => {
  const other = { ...binding, process: { ...binding.process, pid: 322 } }
  await f.hook("first", "SessionStart")
  await f.hook("first", "SessionStart", {}, other)
  await f.hook("first", "SessionEnd", { reason: "prompt_input_exit" })
  await f.hook("first", "SessionEnd", { reason: "other" })
  expect(JSON.parse(await readFile(f.paths.state, "utf8")).endReason).toBe("prompt_input_exit")
  await f.hook("first", "SessionEnd", { reason: "prompt_input_exit" }, other)
  expect(f.entries()[0]!.terminal).toBe("closed")
}))

test("Claude concurrent resume and departure leave the new owner open", () => fixture(async (f) => {
  const other = { ...binding, process: { ...binding.process, pid: 322 } }
  await f.hook("first", "SessionStart")
  await Promise.all([
    f.hook("first", "SessionStart", { source: "resume" }, other),
    f.hook("first", "SessionEnd", { reason: "prompt_input_exit" }),
  ])
  expect(f.entries()[0]!.terminal).toBe("open")
}))
