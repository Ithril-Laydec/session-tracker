import { expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import {
  appendFile,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { handleClaudeHook } from "./hooks"
import {
  requestClaudeAutoArchive,
  readClaudeTurnEvidence,
  principalTranscript,
} from "./auto-archive"
import { listClaudeEntries, saveClaudeRecoveryInfoResult } from "./store"
import { defaultClaudeStorePath } from "./paths"
import { clientRuntimePaths } from "../runtime"
import { requestClientAutoArchive } from "../../bin/auto-archive.ts"

const binding = {
  process: { pid: 321, startTicks: "555", bootID: "boot" },
  kitty: null,
}
const marker = "Trabajo verificado.\n\nAuto-archivando..."
async function fixture(
  run: (s: Awaited<ReturnType<typeof setup>>) => Promise<void>,
) {
  const s = await setup()
  try {
    await run(s)
  } finally {
    await rm(s.root, { recursive: true, force: true })
  }
}
async function setup() {
  const root = await mkdtemp(join(tmpdir(), "claude-auto-archive-")),
    home = join(root, "claude")
  const directory = join(home, "projects", "project")
  await mkdir(directory, { recursive: true })
  const transcript = join(directory, "principal.jsonl")
  const env = { HOME: root, CLAUDE_CONFIG_DIR: home, XDG_RUNTIME_DIR: root }
  const paths = clientRuntimePaths(
    join(root, "opencode-session-tracker-v2"),
    "claude",
    binding,
  )
  const store = defaultClaudeStorePath(env)
  let live = true,
    exits = 0
  const options = {
    env,
    binding: async () => binding,
    alive: async () => live,
    evidenceWaitMilliseconds: 0,
    exit: async () => {
      expect(listClaudeEntries(store)[0]!.lifecycle).toBe("archived")
      exits++
    },
  }
  const row = (type: string, uuid: string, content: unknown, extras = {}) => ({
    type,
    uuid,
    sessionId: "principal",
    isSidechain: false,
    message: { role: type, content },
    ...extras,
  })
  const append = async (
    type: string,
    uuid: string,
    content: unknown,
    extras = {},
  ) =>
    appendFile(
      transcript,
      JSON.stringify(row(type, uuid, content, extras)) + "\n",
    )
  await writeFile(transcript, "")
  await append("user", "user-one", "secret user prompt")
  await append("assistant", "helper-call", [
    { type: "tool_use", id: "arm", name: "Bash" },
  ])
  const hook = (event: string, extras = {}) =>
    handleClaudeHook(
      {
        hook_event_name: event,
        session_id: "principal",
        cwd: "/project",
        transcript_path: transcript,
        ...extras,
      },
      options,
    )
  await hook("SessionStart")
  await hook("UserPromptSubmit")
  await saveClaudeRecoveryInfoResult(store, "principal", {
    placement: { slot: 7, output: "DP-1", monitorIndex: 0 },
  })
  return {
    root,
    store,
    env,
    paths,
    transcript,
    append,
    hook,
    options,
    get exits() {
      return exits
    },
    setLive: (value: boolean) => {
      live = value
    },
    arm: () => requestClaudeAutoArchive(options),
    runtime: async () => JSON.parse(await readFile(paths.state, "utf8")),
    finish: async (text = marker) => {
      await append("assistant", "final-answer", [{ type: "text", text }])
      await hook("Stop", { last_assistant_message: text })
    },
  }
}

test("shared helper detects exactly one native client and never falls through after a failed arm", async () => {
  for (const client of ["claude", "codex"] as const) {
    const calls: string[] = []
    const options = {
      detect: async () => client,
      claude: async () => {
        calls.push("claude")
      },
      codex: async () => {
        calls.push("codex")
      },
    }
    await requestClientAutoArchive(options)
    expect(calls).toEqual([client])
    calls.length = 0
    await expect(
      requestClientAutoArchive({
        ...options,
        [client]: async () => {
          throw new Error("arm failed")
        },
      }),
    ).rejects.toThrow("arm failed")
    expect(calls).toEqual([])
  }
  await expect(
    requestClientAutoArchive({ detect: async () => undefined }),
  ).rejects.toThrow("local")
})

test("Claude auto-archive waits for native final Stop, saves before exit, consumes once and preserves placement", () =>
  fixture(async (s) => {
    await s.arm()
    expect(s.exits).toBe(0)
    await s.append("user", "tool-result", [
      {
        type: "tool_result",
        tool_use_id: "arm",
        content: "secret tool output",
      },
    ])
    await s.hook("PostToolUse", { tool_name: "Bash", tool_use_id: "arm" })
    expect((await s.runtime()).autoArchiveTurnID).toBeDefined()
    await s.finish()
    expect(s.exits).toBe(1)
    expect(listClaudeEntries(s.store)[0]).toMatchObject({
      terminal: "closed",
      lifecycle: "archived",
      recovery: { placement: { slot: 7 } },
    })
    const runtime = await s.runtime()
    expect(runtime).toMatchObject({
      closedExplicitly: true,
      autoArchived: true,
      exitTitle: "Claude · project",
    })
    expect(runtime).not.toHaveProperty("autoArchiveTurnID")
    expect(JSON.stringify(runtime)).not.toContain("secret")
    await s.hook("Stop", { last_assistant_message: marker })
    await s.hook("PostToolUse")
    expect(s.exits).toBe(1)
    expect(listClaudeEntries(s.store)[0]!.terminal).toBe("closed")
  }))

test("async Claude Stop waits for the native final transcript flush", () =>
  fixture(async (s) => {
    await s.arm()
    s.options.evidenceWaitMilliseconds = 500
    const stop = s.hook("Stop", { last_assistant_message: marker })
    await Bun.sleep(35)
    await s.append("assistant", "delayed-final", [{ type: "text", text: marker }])
    await stop
    expect(s.exits).toBe(1)
  }))

test("new input cancels while async Stop awaits its transcript flush", () =>
  fixture(async (s) => {
    await s.arm()
    s.options.evidenceWaitMilliseconds = 500
    const stop = s.hook("Stop", { last_assistant_message: marker })
    await Bun.sleep(35)
    await s.hook("UserPromptSubmit")
    await s.append("user", "new-user", "new request")
    await s.append("assistant", "delayed-final", [{ type: "text", text: marker }])
    await stop
    expect(s.exits).toBe(0)
    expect(await s.runtime()).not.toHaveProperty("autoArchiveTurnID")
    expect((await s.runtime()).activity).toBe("working")
  }))

test("Claude Stop without optional assistant text uses a fresh native final", () =>
  fixture(async (s) => {
    await s.arm()
    await s.append("user", "tool-result", [
      { type: "tool_result", tool_use_id: "arm", content: "helper completed" },
    ])
    await s.append("assistant", "native-final", [{ type: "text", text: marker }])
    await s.hook("Stop")
    expect(s.exits).toBe(1)
    expect(listClaudeEntries(s.store)[0]!.lifecycle).toBe("archived")
  }))

test("Claude auto-archive cannot close a principal while a child still works", () =>
  fixture(async (s) => {
    await s.arm()
    await s.hook("SubagentStart", { agent_id: "background-child" })
    await s.finish()
    expect(s.exits).toBe(0)
    expect((await s.runtime()).activity).toBe("working")
    expect(listClaudeEntries(s.store)[0]!.lifecycle).toBe("open")
  }))

test("missing Stop text cannot authorize stale evidence or override an explicit non-final payload", () =>
  fixture(async (s) => {
    await s.finish()
    await s.hook("UserPromptSubmit")
    await s.arm()
    await s.hook("Stop")
    expect(s.exits).toBe(0)
    await s.hook("UserPromptSubmit")
    await s.arm()
    await s.append("assistant", "new-final", [{ type: "text", text: marker }])
    await s.hook("Stop", { last_assistant_message: "Still working" })
    expect(s.exits).toBe(0)
    expect(await s.runtime()).not.toHaveProperty("autoArchiveTurnID")
  }))

test("malformed optional Stop text cannot authorize a native final", () =>
  fixture(async (s) => {
    for (const value of [null, 42, { text: marker }]) {
      await s.hook("UserPromptSubmit")
      await s.arm()
      await s.append("assistant", crypto.randomUUID(), [{ type: "text", text: marker }])
      await s.hook("Stop", { last_assistant_message: value })
      expect(s.exits).toBe(0)
      expect(await s.runtime()).not.toHaveProperty("autoArchiveTurnID")
    }
  }))

test("a marker alone, stale native assistant or non-final marker cannot archive", () =>
  fixture(async (s) => {
    await s.finish()
    expect(s.exits).toBe(0)
    await s.hook("UserPromptSubmit")
    await s.arm()
    // Native evidence still points to the assistant already present at arm time.
    await s.hook("Stop", { last_assistant_message: marker })
    expect(s.exits).toBe(0)
    await s.hook("UserPromptSubmit")
    await s.arm()
    await s.finish("Auto-archivando...\nMás trabajo pendiente")
    await s.hook("Stop", { last_assistant_message: marker })
    expect(s.exits).toBe(0)
  }))

for (const [event, extras] of [
  ["UserPromptSubmit", {}],
  ["SessionStart", { source: "compact" }],
  ["PreCompact", {}],
  ["StopFailure", {}],
  ["SessionEnd", { reason: "other" }],
] as const) {
  test(`${event} cancels Claude's armed request`, () =>
    fixture(async (s) => {
      await s.arm()
      await s.hook(event, extras)
      await s.finish()
      expect(s.exits).toBe(0)
      expect(await s.runtime()).not.toHaveProperty("autoArchiveTurnID")
    }))
}

test("a nontext user turn cancels and a newer native user anchor cannot consume the old request", () =>
  fixture(async (s) => {
    await s.arm()
    await s.append("user", "new-audio-user", [
      { type: "audio", data: "private" },
    ])
    await s.hook("UserPromptSubmit")
    await s.finish()
    expect(s.exits).toBe(0)
    await s.hook("UserPromptSubmit")
    await s.arm()
    await s.append(
      "user",
      "new-text-user",
      "new request without a corresponding old hook",
    )
    await s.finish()
    expect(s.exits).toBe(0)
  }))

test("foreign/missing transcripts and subagents cannot consume the principal request", () =>
  fixture(async (s) => {
    await s.arm()
    await s.append("assistant", "final-answer", [
      { type: "text", text: marker },
    ])
    for (const extras of [
      { agent_id: "child" },
      { session_id: "child", agent_id: "child" },
      { transcript_path: undefined },
      { transcript_path: join(s.root, "principal.jsonl") },
      { transcript_path: join(s.root, "subagents", "principal.jsonl") },
    ]) {
      await s.hook("Stop", { last_assistant_message: marker, ...extras })
      expect(s.exits).toBe(0)
    }
    await s.hook("Stop", { last_assistant_message: marker })
    expect(s.exits).toBe(1)
  }))

test("pending input and a dead principal prevent arming or completing auto-archive", () =>
  fixture(async (s) => {
    s.setLive(false)
    await expect(s.arm()).rejects.toThrow("turno activo")
    s.setLive(true)
    await s.arm()
    await s.hook("PreToolUse", {
      tool_name: "AskUserQuestion",
      tool_use_id: "question",
    })
    await expect(s.arm()).rejects.toThrow("turno activo")
    await s.finish()
    expect(s.exits).toBe(0)
    await s.hook("UserPromptSubmit")
    await s.arm()
    s.setLive(false)
    await s.finish()
    expect(s.exits).toBe(0)
  }))

test("failed archive writes never exit and can retry; exit failure cannot reopen archived metadata", () =>
  fixture(async (s) => {
    await s.arm()
    const db = new Database(s.store)
    db.exec(
      "CREATE TRIGGER fail_archive BEFORE UPDATE ON tracker WHEN json_extract(NEW.data,'$.lifecycle')='archived' BEGIN SELECT RAISE(FAIL,'archive write failed'); END",
    )
    await expect(s.finish()).rejects.toThrow("archive write failed")
    expect(s.exits).toBe(0)
    expect((await s.runtime()).autoArchiveTurnID).toBeDefined()
    db.exec("DROP TRIGGER fail_archive")
    db.close()
    s.options.exit = async () => {
      throw new Error("exit failed")
    }
    await expect(
      s.hook("Stop", { last_assistant_message: marker }),
    ).rejects.toThrow("exit failed")
    await s.hook("PostToolUse")
    expect(listClaudeEntries(s.store)[0]!.terminal).toBe("closed")
  }))

test("native evidence excludes tool-result and sidechain messages, rejects partial JSON and outside paths", () =>
  fixture(async (s) => {
    await s.append("user", "tool-result", [
      { type: "tool_result", content: "secret result" },
    ])
    await s.append(
      "assistant",
      "child-answer",
      [{ type: "text", text: marker }],
      { isSidechain: true },
    )
    expect(await readClaudeTurnEvidence(s.transcript, "principal")).toEqual({
      userID: "user-one",
      assistantID: "helper-call",
      final: false,
    })
    expect(
      await principalTranscript(s.transcript, "child", s.env),
    ).toBeUndefined()
    await appendFile(s.transcript, '{"type":')
    expect(
      await readClaudeTurnEvidence(s.transcript, "principal"),
    ).toBeUndefined()
  }))
