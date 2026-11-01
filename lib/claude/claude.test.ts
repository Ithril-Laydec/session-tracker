import { test, expect } from "bun:test"
import { mkdtemp, rm, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { handleClaudeHook, findClaudeBinding, claudeInstance } from "./hooks"
import {
  listClaudeEntries,
  cycleClaudeLifecycle,
  setClaudePriorities,
} from "./store"
import {
  listClaudeRecoverySessions,
  saveClaudeRecoveryInfoResult,
} from "./recovery"
import { defaultClaudeStorePath } from "./paths"
import { loadListing } from "../listing"
import { parseSnapshot } from "../desktop"
import { sessionKey, sessionRef } from "../client"
import { resumeCommand } from "../resume"
const binding = {
  process: { pid: 321, startTicks: "555", bootID: "boot" },
  kitty: { pid: 100, startTicks: "111", bootID: "boot" },
}
async function fixture(
  run: (
    env: NodeJS.ProcessEnv,
    hook: (event: string, extra?: Record<string, unknown>) => Promise<void>,
  ) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "claude-tracker-")),
    env = {
      HOME: root,
      CLAUDE_CONFIG_DIR: join(root, "claude"),
      XDG_RUNTIME_DIR: root,
    }
  try {
    await run(env, (event, extra = {}) =>
      handleClaudeHook(
        {
          session_id: "session-one",
          cwd: "/project",
          hook_event_name: event,
          ...extra,
        },
        { env, binding: async () => binding, now: () => 1000 },
      ),
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}
test("Claude lifecycle preserves crash recovery, excludes children and only explicit quit closes terminal", () =>
  fixture(async (env, hook) => {
    const path = defaultClaudeStorePath(env)
    await hook("SessionStart")
    expect(listClaudeRecoverySessions(path)).toHaveLength(1)
    await hook("UserPromptSubmit")
    await hook("Stop")
    await hook("SessionEnd", { reason: "other" })
    expect(listClaudeRecoverySessions(path)).toHaveLength(1)
    await hook("SessionStart")
    await hook("SessionEnd", { reason: "prompt_input_exit" })
    expect(listClaudeRecoverySessions(path)).toHaveLength(0)
    await hook("PostToolUse")
    expect(listClaudeRecoverySessions(path)).toHaveLength(0)
    await hook("SessionStart", { session_id: "child", agent_id: "agent" })
    expect(listClaudeEntries(path)).toHaveLength(1)
    await hook("UserPromptSubmit", {
      session_id: "child",
      transcript_path: "/project/subagents/agent-child.jsonl",
    })
    expect(listClaudeEntries(path)).toHaveLength(1)
  }))
test("Claude organization remains on resume, reactivates on input, and preserves priority and recovery metadata", () =>
  fixture(async (env, hook) => {
    const path = defaultClaudeStorePath(env)
    await hook("SessionStart")
    expect(cycleClaudeLifecycle(path, "session-one")).toBe("archived")
    await hook("SessionStart")
    expect(listClaudeEntries(path)[0]!.lifecycle).toBe("archived")
    setClaudePriorities(path, [
      { sessionID: "session-one", priority: 7, expectedPriority: 0 },
    ])
    expect(() =>
      setClaudePriorities(path, [
        { sessionID: "session-one", priority: 8, expectedPriority: 0 },
      ]),
    ).toThrow()
    expect(
      saveClaudeRecoveryInfoResult(path, "session-one", {
        placement: { slot: 4, output: "DP-1", monitorIndex: 0 },
      }),
    ).toBe("changed")
    await hook("UserPromptSubmit")
    const row = listClaudeEntries(path)[0]!
    expect(row.lifecycle).toBe("open")
    expect(row.priority).toBe(7)
    expect(row.recovery?.placement?.slot).toBe(4)
    expect(row.updatedAt).toBe(1000)
  }))
test("Claude parallel tools do not clear pending questions and snapshots share client identity", () =>
  fixture(async (env, hook) => {
    await hook("SessionStart")
    await hook("PreToolUse", {
      tool_name: "AskUserQuestion",
      tool_use_id: "question",
    })
    await hook("PostToolUse", { tool_name: "Read", tool_use_id: "read" })
    const snapshotPath = join(
      env.XDG_RUNTIME_DIR!,
      "opencode-session-tracker-v2",
      `${claudeInstance(binding)}.json`,
    )
    let snapshot = parseSnapshot(
      JSON.parse(await readFile(snapshotPath, "utf8")),
    )!
    expect(snapshot.observation.activity).toBe("asking")
    expect(snapshot.claudeHome).toBe(env.CLAUDE_CONFIG_DIR!)
    await hook("PostToolUse", {
      tool_name: "AskUserQuestion",
      tool_use_id: "question",
    })
    snapshot = parseSnapshot(JSON.parse(await readFile(snapshotPath, "utf8")))!
    expect(snapshot.observation.activity).toBe("working")
    expect(sessionRef(sessionKey(snapshot.observation))).toEqual({
      client: "claude",
      sessionID: "session-one",
    })
    expect(resumeCommand(snapshot.observation)).toEqual([
      "claude-tracked",
      "--dangerously-skip-permissions",
      "--resume",
      "session-one",
    ])
    const rows = await loadListing({
      databasePath: join(env.HOME!, "missing.sqlite"),
      includeClaude: true,
      claudeStorePath: defaultClaudeStorePath(env),
      includeCodex: true,
      codexDatabasePath: join(env.HOME!, "missing-codex.sqlite"),
    })
    expect(rows).toHaveLength(1)
    expect(rows[0]!.client).toBe("claude")
  }))
function stat(name: string, parent: number, ticks: string) {
  return (
    `123 (${name}) S ${parent} ` + Array(17).fill("0").join(" ") + ` ${ticks}`
  )
}
test("Claude process binding validates native/node CLI ancestry and excludes print mode", async () => {
  const reader = {
    bootID: async () => "boot",
    stat: async (pid: number) =>
      pid === 3 ? stat("claude", 2, "55") : stat("kitty", 1, "11"),
    exe: async () => "/opt/claude",
    argv: async () => ["claude"],
  }
  expect((await findClaudeBinding(reader, 3))?.process.pid).toBe(3)
  expect(
    await findClaudeBinding(
      { ...reader, argv: async () => ["claude", "--print", "hello"] },
      3,
    ),
  ).toBeUndefined()
  expect(
    await findClaudeBinding(
      {
        ...reader,
        exe: async () => "/usr/bin/node",
        argv: async () => ["node", "/some/untrusted/cli.js"],
      },
      3,
    ),
  ).toBeUndefined()
  expect(
    (
      await findClaudeBinding(
        {
          ...reader,
          exe: async () => "/usr/bin/node",
          argv: async () => [
            "node",
            "/lib/node_modules/@anthropic-ai/claude-code/cli.js",
          ],
        },
        3,
      )
    )?.process.pid,
  ).toBe(3)
})

test("Claude archive/stash/keep save before exit and only signal a verified live principal", async () => {
  const { commandClaude } = await import("./hooks")
  for (const action of ["archived", "stashed", "keep"] as const)
    await fixture(async (env, hook) => {
      await hook("SessionStart", { session_title: "Native title" })
      let exited = false
      await commandClaude(action, env, {
        binding: async () => binding,
        alive: async () => true,
        exit: async () => {
          const row = listClaudeEntries(defaultClaudeStorePath(env))[0]!
          expect(row.title).toBe("Native title")
          expect(row.terminal).toBe(action === "keep" ? "open" : "closed")
          expect(row.lifecycle).toBe(action === "keep" ? "open" : action)
          // Reenter the same lock as SessionEnd would: it must already be released.
          await hook("SessionEnd", { reason: "other" })
          exited = true
        },
      })
      expect(exited).toBe(true)
    })
})

test("malformed or unavailable Claude observations cannot establish terminal intent", () =>
  fixture(async (env) => {
    const options = { env, binding: async () => binding }
    for (const input of [
      null,
      {},
      {
        session_id: "../bad",
        cwd: "/project",
        hook_event_name: "SessionStart",
      },
      { session_id: "id", cwd: "relative", hook_event_name: "SessionStart" },
    ])
      await handleClaudeHook(input, options)
    await handleClaudeHook(
      { session_id: "id", cwd: "/project", hook_event_name: "SessionStart" },
      { env, binding: async () => undefined },
    )
    expect(listClaudeEntries(defaultClaudeStorePath(env))).toEqual([])
  }))

test("PermissionRequest without tool_use_id clears after its tool completes; API failure stops activity", () =>
  fixture(async (env, hook) => {
    await hook("SessionStart")
    await hook("PreToolUse", { tool_name: "Bash", tool_use_id: "bash-one" })
    await hook("PermissionRequest", { tool_name: "Bash" })
    const snapshot = () =>
      Bun.file(
        join(
          env.XDG_RUNTIME_DIR!,
          "opencode-session-tracker-v2",
          `${claudeInstance(binding)}.json`,
        ),
      ).json()
    expect((await snapshot()).observation.activity).toBe("asking")
    await hook("PostToolUse", { tool_name: "Bash", tool_use_id: "bash-one" })
    expect((await snapshot()).observation.activity).toBe("working")
    await hook("StopFailure")
    expect((await snapshot()).observation.activity).toBe("stopped")
    await hook("Elicitation", { elicitation_id: "form-one" })
    expect((await snapshot()).observation.activity).toBe("asking")
    await hook("PostToolUse", { tool_name: "Read", tool_use_id: "read" })
    expect((await snapshot()).observation.activity).toBe("asking")
    await hook("ElicitationResult", { elicitation_id: "form-one" })
    expect((await snapshot()).observation.activity).toBe("working")
  }))

test("slash keep submission does not reactivate an archived conversation before local command expansion", () =>
  fixture(async (env, hook) => {
    const { commandClaude } = await import("./hooks")
    await hook("SessionStart")
    cycleClaudeLifecycle(defaultClaudeStorePath(env), "session-one")
    await hook("UserPromptSubmit", { prompt: "/keep" })
    await commandClaude("keep", env, {
      binding: async () => binding,
      alive: async () => true,
      exit: async () => {},
    })
    const row = listClaudeEntries(defaultClaudeStorePath(env))[0]!
    expect(row.lifecycle).toBe("archived")
    expect(row.terminal).toBe("open")
  }))
