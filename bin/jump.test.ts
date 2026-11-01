import { expect, test } from "bun:test"
import { runJump } from "./jump.ts"

test("jump CLI emits one JSON target and resolves native paths", async () => {
  let output = ""
  let received: unknown
  const candidate = { sessionID: "ses_one", workspace: 13, monitor: "DP-1", x11_window: 100 }
  const status = await runJump([], {
    env: { XDG_RUNTIME_DIR: "/runtime", XDG_DATA_HOME: "/data", XDG_STATE_HOME: "/state", CODEX_HOME: "/codex-home" },
    select: async (options) => { received = options; return candidate }, write: (text) => { output += text },
  })
  expect(status).toBe(0)
  expect(JSON.parse(output)).toEqual(candidate)
  expect(received).toEqual({
    databasePath: "/data/opencode/opencode.db", runtimeDirectory: "/runtime/opencode-session-tracker-v2",
    includeClaude: true, includeCodex: true, codexDatabasePath: "/codex-home/state_5.sqlite",
    priorityJournal: "/state/session-tracker/priority-intent.json",
  })
})

test("jump CLI preserves the selected client's identity and explicit native catalog", async () => {
  let output = ""
  const candidate = { client: "codex" as const, sessionID: "thread-one", workspace: 13, monitor: "DP-1", x11_window: 100 }
  const status = await runJump(["--database", "/oc.db", "--codex-db", "/cx.db", "--runtime-dir", "/runtime"], {
    env: {}, select: async (options) => {
      expect(options).toEqual({ databasePath: "/oc.db", codexDatabasePath: "/cx.db", includeClaude: false, includeCodex: true, runtimeDirectory: "/runtime", priorityJournal: "/.session-tracker-priority-intent.json" })
      return candidate
    }, write(text) { output += text },
  })
  expect(status).toBe(0)
  expect(JSON.parse(output)).toEqual(candidate)
})

test("jump CLI separates absent targets from failures and honors explicit paths", async () => {
  let output = "", error = ""
  const base = { env: {}, write: (text: string) => { output += text }, error: (text: string) => { error += text } }
  expect(await runJump(["--database", "/explicit.db", "--runtime-dir", "/runtime"], {
    ...base, select: async (options) => { expect(options.databasePath).toBe("/explicit.db"); return undefined },
  })).toBe(3)
  expect(output).toBe("")
  expect(error).toBe("")
  expect(await runJump(["--database", "/explicit.db", "--runtime-dir", "/runtime"], {
    ...base, select: async () => { throw new Error("native DB missing") },
  })).toBe(1)
  expect(error).toContain("native DB missing")
})

test("help and argument validation run without reading desktop or database", async () => {
  const select = async () => { throw new Error("must not query") }
  let output = "", error = ""
  const options = { env: {}, select, write: (text: string) => { output += text }, error: (text: string) => { error += text } }
  expect(await runJump(["--help"], options)).toBe(0)
  expect(output).toContain("Exit 3")
  expect(await runJump(["--database"], options)).toBe(1)
  expect(error).toContain("Missing value")
  expect(await runJump(["--unknown"], options)).toBe(1)
  expect(error).not.toContain("must not query")
})
