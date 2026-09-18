import { describe, expect, setSystemTime, test } from "bun:test"
import { EventEmitter } from "node:events"
import { PassThrough } from "node:stream"
import { renderCliHelp, runCli, runCliProcess, type CliProcessIO, type LaunchInfo } from "./cli"
import { DaemonUnavailableError, RpcResponseError, RpcTimeoutError, SourceProjectionLoadingError, type ReconcilerRpcClient, type RpcSessionRow } from "./rpc"
import { formatTime, stripAnsi } from "./ui"

const HELP_GOLDEN = `
\x1b[1msessions-track\x1b[0m - Track OpenCode session states

\x1b[1mUsage:\x1b[0m
  st                                Interactive mode (current directory tree, default)
  st --all                          Interactive mode (all projects)
  st --current                      Interactive mode (current directory tree, same as default)
  st --project <path>               Interactive mode (selected directory tree)
  st close <id>                     Close a session
  st open <id>                      Open a session
  st reopen <id>                    Reopen a session
  st stash <id>                     Stash a session
  st --list                         Non-interactive list (current directory tree, default)
  st --list --all                   Non-interactive list (all projects)
  st --list --current               Non-interactive list (current directory tree)
  st --list --project <path>        Non-interactive list (selected directory tree)

\x1b[1mInteractive keys:\x1b[0m
  ↑/k  ↓/j    Navigate
  Tab          Toggle status (open→stash→closed→reopen→...)
  Enter        Open session in its project directory
  o            Open session in current directory
  e            Toggle detail mode (show/hide all session details)
  a            Toggle all / current directory tree
  /            Search (ESC to exit)
  r            Refresh
  g/G          Jump to first/last
  q            Quit

\x1b[1mOptions:\x1b[0m
  --all, -a           Show sessions from all projects (overrides default cwd filter)
  --current, -c       Current directory and descendants (same as default)
  --project, -p <path> Selected directory and descendants
  --list, -l          Non-interactive list mode
  --help, -h          Show this help
`

describe("sessions-track help", () => {
  test("preserves the exact current help golden without contacting the daemon", () => {
    expect(renderCliHelp()).toBe(HELP_GOLDEN)
  })
})

class FakeRpc implements ReconcilerRpcClient {
  readonly calls: Array<{ operation: string; args: Record<string, unknown> }> = []

  constructor(private readonly rows: RpcSessionRow[]) {}

  async request<T>(operation: string, args: Record<string, unknown>): Promise<T> {
    this.calls.push({ operation, args })
    if (operation === "status") return { capabilities: {} } as T
    if (operation === "list") return this.rows as T
    throw new Error(`unexpected operation: ${operation}`)
  }
}

function row(overrides: Partial<RpcSessionRow> = {}): RpcSessionRow {
  return {
    session_id: "ses_first",
    project: "/project",
    cwd: "/project",
    title: "First session",
    branch: "main",
    cost: 1.25,
    status: "open",
    priority: 0,
    profile: "personal",
    created_at_unix_ms: 1_704_067_200_000,
    updated_at_unix_ms: 1_704_067_200_000,
    effective_state: "idle",
    workspace: 3,
    ...overrides,
  }
}

describe("sessions-track daemon list", () => {
  test.each([
    { error: new SourceProjectionLoadingError(), code: 1, message: "sessions-track: saved activity is still loading; retry\n" },
    { error: new RpcResponseError("SOURCE_PROJECTION_EXPIRED", "ticket expired"), code: 1, message: "sessions-track: saved activity preparation expired; retry\n" },
    { error: new DOMException("The operation was aborted", "AbortError"), code: 0, message: "" },
  ])("handles projection preparation errors and quiet cancellation (%#)", async ({ error, code, message }) => {
    const stdout: string[] = []
    const stderr: string[] = []
    expect(await runCli(["--list"], {
      rpc: { request: async () => { throw error } },
      cwd: () => "/project",
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    })).toBe(code)
    expect(stdout).toEqual([])
    expect(stderr.join("")).toBe(message)
  })

  test("displays last saved activity instead of the tracker update time", async () => {
    const rpc = new FakeRpc([row({
      last_activity_at_unix_ms: 1_704_067_200_987,
      updated_at_unix_ms: Date.now(),
    })])
    const stdout: string[] = []

    const code = await runCli(["--list"], {
      rpc,
      cwd: () => "/project",
      stdout: (line) => stdout.push(line),
      stderr: () => {},
    })

    expect(code).toBe(0)
    const output = stripAnsi(stdout.join(""))
    expect(output).toContain(formatTime("2024-01-01 00:00:00"))
    expect(output).not.toContain("just now")
  })

  test.each([{}, { last_activity_at_unix_ms: null }])("renders dim '-' for an old daemon or null activity (%j)", async (activity) => {
    const stdout: string[] = []
    const code = await runCli(["--list"], {
      rpc: new FakeRpc([row({ ...activity, updated_at_unix_ms: Date.now() })]),
      cwd: () => "/project",
      stdout: (line) => stdout.push(line),
      stderr: () => {},
    })

    expect(code).toBe(0)
    expect(stdout.join("")).toContain(`\x1b[2m${"-".padEnd(18)}\x1b[0m`)
    expect(stripAnsi(stdout.join(""))).not.toContain("just now")
  })

  test("st -a hides migrated children while preserving legitimate Untitled roots", async () => {
    const calls: Array<{ operation: string; args: Record<string, unknown> }> = []
    const rootRows = [
      row({ session_id: "ses_root_untitled", title: "", project: "/root" }),
      row({ session_id: "ses_root_titled", title: "Root title", project: "/other" }),
    ]
    const rpc: ReconcilerRpcClient = {
      request: async <T>(operation: string, args: Record<string, unknown>) => {
        calls.push({ operation, args })
        if (operation === "status") return {
          capabilities: {
            paging_v1: {
              operations: ["list_page", "match_prefix_page", "list_priority_page", "restore_candidates_page", "active_kitty_targets_page"],
              default_limit: 100,
              max_limit: 250,
              max_reply_bytes: 65_536,
            },
          },
        } as T
        if (operation === "list_page") {
          expect(args.project).toBeNull() // Rust root fixture excludes durable children before this seam.
          return { items: rootRows, next_cursor: null, total: rootRows.length } as T
        }
        throw new Error(`unexpected operation: ${operation}`)
      },
    }
    const stdout: string[] = []

    const code = await runCli(["--list", "-a"], {
      rpc,
      cwd: () => "/current",
      stdout: (line) => stdout.push(line),
      stderr: () => {},
    })

    expect(code).toBe(0)
    expect(calls).toEqual([
      { operation: "status", args: {} },
      { operation: "list_page", args: { project: null, cursor: null, limit: 250 } },
    ])
    const output = stripAnsi(stdout.join(""))
    expect(output).toContain("(untitled)")
    expect(output).toContain("Root title")
    expect(output).not.toContain("migrated-child")
  })

  test("literal --all renders the same legitimate Untitled root set through the paged RPC path", async () => {
    const calls: Array<{ operation: string; args: Record<string, unknown> }> = []
    const rpc: ReconcilerRpcClient = {
      request: async <T>(operation: string, args: Record<string, unknown>) => {
        calls.push({ operation, args })
        if (operation === "status") return {
          capabilities: {
            paging_v1: {
              operations: ["list_page", "match_prefix_page", "list_priority_page", "restore_candidates_page", "active_kitty_targets_page"],
              default_limit: 100,
              max_limit: 250,
              max_reply_bytes: 65_536,
            },
          },
        } as T
        if (operation === "list_page") {
          expect(args.project).toBeNull()
          return {
            items: [
              row({ session_id: "ses_root_untitled", title: "", project: "/root" }),
              row({ session_id: "ses_root_titled", title: "Root title", project: "/other" }),
            ],
            next_cursor: null,
            total: 2,
          } as T
        }
        throw new Error(`unexpected operation: ${operation}`)
      },
    }
    const stdout: string[] = []

    const code = await runCli(["--list", "--all"], {
      rpc,
      cwd: () => "/current",
      stdout: (line) => stdout.push(line),
      stderr: () => {},
    })

    expect(code).toBe(0)
    expect(calls).toEqual([
      { operation: "status", args: {} },
      { operation: "list_page", args: { project: null, cursor: null, limit: 250 } },
    ])
    const output = stripAnsi(stdout.join(""))
    expect(output).toContain("(untitled)")
    expect(output).toContain("Root title")
    expect(output).not.toContain("migrated-child")
  })

  test("uses an exact paging capability to render paged rows without losing the compatible cost output", async () => {
    const calls: Array<{ operation: string; args: Record<string, unknown> }> = []
    const rpc: ReconcilerRpcClient = {
      request: async <T>(operation: string, args: Record<string, unknown>) => {
        calls.push({ operation, args })
        if (operation === "status") return {
          capabilities: {
            paging_v1: {
              operations: ["list_page", "match_prefix_page", "list_priority_page", "restore_candidates_page", "active_kitty_targets_page"],
              default_limit: 100,
              max_limit: 250,
              max_reply_bytes: 65_536,
            },
          },
        } as T
        if (operation === "list_page") return {
          items: [row({ session_id: "ses_paged", title: "Paged session", cost: 4.5 })],
          next_cursor: null,
          total: 1,
        } as T
        throw new Error(`unexpected operation: ${operation}`)
      },
    }
    const stdout: string[] = []

    const code = await runCli(["--list", "--project", "/project"], {
      rpc,
      cwd: () => "/current",
      stdout: (line) => stdout.push(line),
      stderr: () => {},
    })

    expect(code).toBe(0)
    expect(calls).toEqual([
      { operation: "status", args: {} },
      { operation: "list_page", args: { project: "/project", cursor: null, limit: 250 } },
    ])
    expect(stripAnsi(stdout.join(""))).toContain("$4.50")
  })

  test.each(["2024-01-01T00:00:30Z", "2024-07-01T12:00:00Z", "2026-01-01T12:00:00Z"])("uses fake RPC list data and preserves the compatible seven-column listing golden at %s", async (now) => {
    setSystemTime(new Date(now))
    try {
      const rpc = new FakeRpc([
        row({ session_id: "ses_closed", status: "closed", cost: 0, title: "Closed session", last_activity_at_unix_ms: 1_704_067_200_000 }),
        row({ session_id: "ses_first", status: "open", cost: 1.25, title: "First session", last_activity_at_unix_ms: 1_704_067_200_000 }),
      ])
      const stdout: string[] = []
      const stderr: string[] = []

      const code = await runCli(["--list", "--project", "/project"], {
        rpc,
        cwd: () => "/current",
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      })

      expect(code).toBe(0)
      expect(rpc.calls).toEqual([
        { operation: "status", args: {} },
        { operation: "list", args: { project: "/project" } },
      ])
      expect(stderr).toEqual([])
      const activityTime = formatTime("2024-01-01 00:00:00").padEnd(18)
      const golden = "\nSessions for /project\n\n" +
          `   OPEN  ${activityTime} First session                           $1.25 /project                  \n` +
          "────────────────────────────────────────────────────────────────────────\n" +
          `  CLOSED ${activityTime} Closed session                                /project                 `
      const output = stripAnsi(stdout.join(""))
      expect(output.trimEnd()).toBe(golden.trimEnd())
      expect(output).toEndWith("\n\n")
    } finally {
      setSystemTime()
    }
  })

  test("lets --all override --project before the daemon request", async () => {
    const rpc = new FakeRpc([row()])

    const code = await runCli(["--list", "--project", "/ignored", "--all"], {
      rpc,
      cwd: () => "/current",
      stdout: () => {},
      stderr: () => {},
    })

    expect(code).toBe(0)
    expect(rpc.calls).toEqual([
      { operation: "status", args: {} },
      { operation: "list", args: { project: null } },
    ])
  })

  test.each([{ args: [] }, { args: ["--list"] }])("reports a request timeout without claiming the daemon is offline (%j)", async ({ args }) => {
    const calls: string[] = []
    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runCli([...args], {
      rpc: {
        request: async <T>(operation: string) => {
          calls.push(operation)
          if (operation === "status") return { capabilities: {} } as T
          throw new RpcTimeoutError()
        },
      },
      cwd: () => "/current",
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      interactive: { input: inputChunks("q"), rows: 24, enter: () => {}, exit: () => {} },
    })

    expect(code).toBe(1)
    expect(calls).toEqual(["status", "list"])
    expect(stdout).toEqual([])
    expect(stderr).toEqual(["sessions-track: reconciler request timed out\n"])
  })

  test("fails closed with the required diagnostic when the daemon is unavailable", async () => {
    const stdout: string[] = []
    const stderr: string[] = []
    const rpc: ReconcilerRpcClient = {
      request: async () => {
        throw new DaemonUnavailableError()
      },
    }

    const code = await runCli(["--list"], {
      rpc,
      cwd: () => "/current",
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    })

    expect(code).toBe(1)
    expect(stdout).toEqual([])
    expect(stderr).toEqual(["sessions-track: reconciler daemon unavailable\n"])
  })

  test("only normalizes the title-source RPC response error", async () => {
    const error = new RpcResponseError("UNRELATED_FAILURE", "unexpected reconciler failure")
    try {
      await runCli(["--list"], {
        rpc: { request: async () => { throw error } },
        cwd: () => "/current",
        stdout: () => {},
        stderr: () => {},
      })
      throw new Error("runCli unexpectedly resolved")
    } catch (caught) {
      expect(caught).toBe(error)
    }
  })

  test("keeps the legacy fallback bounded and reports oversized rows or responses as actionable failures", async () => {
    const calls: string[] = []
    const rpc: ReconcilerRpcClient = {
      request: async <T>(operation: string) => {
        calls.push(operation)
        if (operation === "status") return {
          capabilities: {
            paging_v1: {
              operations: ["list_page", "match_prefix_page", "list_priority_page", "restore_candidates_page", "active_kitty_targets_page"],
              default_limit: 100,
              max_limit: 249,
              max_reply_bytes: 65_536,
            },
          },
        } as T
        throw new RpcResponseError("response-too-large", "response exceeds protocol limit")
      },
    }
    const stderr: string[] = []

    const code = await runCli(["--list"], {
      rpc,
      cwd: () => "/current",
      stdout: () => {},
      stderr: (line) => stderr.push(line),
    })

    expect(code).toBe(1)
    expect(calls).toEqual(["status", "list"])
    expect(stderr).toEqual([
      "sessions-track: response exceeds protocol limit; upgrade the daemon to paging_v1 or reduce the result; the response exceeds the protocol limit\n",
    ])

    const rowCalls: string[] = []
    const rowClient: ReconcilerRpcClient = {
      request: async <T>(operation: string) => {
        rowCalls.push(operation)
        if (operation === "status") return {
          capabilities: {
            paging_v1: {
              operations: ["list_page", "match_prefix_page", "list_priority_page", "restore_candidates_page", "active_kitty_targets_page"],
              default_limit: 100,
              max_limit: 250,
              max_reply_bytes: 65_536,
            },
          },
        } as T
        throw new RpcResponseError("row-too-large", "row exceeds protocol limit")
      },
    }
    const rowStderr: string[] = []

    const rowCode = await runCli(["--list"], {
      rpc: rowClient,
      cwd: () => "/current",
      stdout: () => {},
      stderr: (line) => rowStderr.push(line),
    })

    expect(rowCode).toBe(1)
    expect(rowCalls).toEqual(["status", "list_page"])
    expect(rowStderr).toEqual([
      "sessions-track: row exceeds protocol limit; reduce the affected data or update the daemon; one result row exceeds the protocol limit\n",
    ])
  })
})

describe("sessions-track daemon status commands", () => {
  test("does not retry a status mutation after a request timeout", async () => {
    const calls: string[] = []
    const stdout: string[] = []
    const stderr: string[] = []
    const code = await runCli(["close", "ses_first"], {
      rpc: {
        request: async <T>(operation: string) => {
          calls.push(operation)
          if (operation === "status") return { capabilities: {} } as T
          if (operation === "match_prefix") return [row()] as T
          if (operation === "set_status") throw new RpcTimeoutError()
          throw new Error(`unexpected operation: ${operation}`)
        },
      },
      cwd: () => "/current",
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    })

    expect(code).toBe(1)
    expect(calls).toEqual(["status", "match_prefix", "set_status"])
    expect(stdout).toEqual([])
    expect(stderr).toEqual(["sessions-track: reconciler request timed out\n"])
  })

  test("matches a prefix then writes status through fake RPC with the current badge output", async () => {
    const calls: Array<{ operation: string; args: Record<string, unknown> }> = []
    const rpc: ReconcilerRpcClient = {
      request: async <T>(operation: string, args: Record<string, unknown>) => {
        calls.push({ operation, args })
        if (operation === "status") return { capabilities: {} } as T
        if (operation === "match_prefix") return [row({ session_id: "ses_target_123456789", title: "Target session" })] as T
        if (operation === "set_status") return row({ status: "closed" }) as T
        throw new Error(`unexpected operation: ${operation}`)
      },
    }
    const stdout: string[] = []
    const stderr: string[] = []

    const code = await runCli(["close", "ses_target"], {
      rpc,
      cwd: () => "/current",
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    })

    expect(code).toBe(0)
    expect(calls).toEqual([
      { operation: "status", args: {} },
      { operation: "match_prefix", args: { prefix: "ses_target" } },
      { operation: "set_status", args: { session_id: "ses_target_123456789", status: "closed" } },
    ])
    expect(stripAnsi(stdout.join(""))).toBe("CLOSED Target session ses_target_12345\n")
    expect(stderr).toEqual([])
  })

  test("preserves the no-match and ambiguous-prefix diagnostics without any status write", async () => {
    const calls: Array<{ operation: string; args: Record<string, unknown> }> = []
    const rpc: ReconcilerRpcClient = {
      request: async <T>(operation: string, args: Record<string, unknown>) => {
        calls.push({ operation, args })
        if (operation === "status") return { capabilities: {} } as T
        if (operation === "match_prefix") {
          return [
            row({ session_id: "ses_abcdefghijklmno1", title: "First" }),
            row({ session_id: "ses_abcdefghijklmno2", title: "Second" }),
          ] as T
        }
        throw new Error(`unexpected operation: ${operation}`)
      },
    }
    const stderr: string[] = []

    const code = await runCli(["reopen", "ses_abc"], {
      rpc,
      cwd: () => "/current",
      stdout: () => {},
      stderr: (line) => stderr.push(line),
    })

    expect(code).toBe(1)
    expect(calls).toEqual([
      { operation: "status", args: {} },
      { operation: "match_prefix", args: { prefix: "ses_abc" } },
    ])
    expect(stripAnsi(stderr.join(""))).toBe(
      'Multiple sessions match "ses_abc":\n  ses_abcdefghijkl  First\n  ses_abcdefghijkl  Second\nBe more specific.\n',
    )
  })
})

async function* inputChunks(...chunks: string[]): AsyncGenerator<string> {
  yield* chunks
}

function fakeProcessIO(tty = true, highWaterMark?: number) {
  const stdout: string[] = []
  const stderr: string[] = []
  const raw: boolean[] = []
  const launches: LaunchInfo[] = []
  const signals = new EventEmitter()
  const stdin = Object.assign(new PassThrough({ highWaterMark }), { setRawMode: (active: boolean) => raw.push(active) })
  const io: CliProcessIO = {
    stdin,
    stdout: { write: (line) => stdout.push(line), rows: 24 },
    stderr: { write: (line) => stderr.push(line), isTTY: tty },
    cwd: () => "/current",
    onLaunch: (info) => launches.push(info),
    onSignal: (signal, handler) => {
      signals.on(signal, handler)
      return () => { signals.off(signal, handler) }
    },
  }
  return { io, stdin, stdout, stderr, raw, signals, launches }
}

describe("CLI process loading and cancellation", () => {
  test.each(["ascii", "utf8"])("a 1 MiB input flood has a bounded queue and explicit overflow during pending RPC (%s)", async (encoding) => {
    const fake = fakeProcessIO(true, 1_024)
    const chunk = Buffer.from(encoding === "ascii" ? "x".repeat(1_024) : "\u00e9".repeat(512))
    let lists = 0
    let written = 0
    let abortedAt = 0
    let backpressured = false
    let timedOut = false
    const code = await runCliProcess([], fake.io, ({ signal, onProjectionPending }) => ({
      request: async <T>(operation: string) => {
        if (operation === "status") return { capabilities: {} } as T
        if (++lists === 1) {
          setImmediate(() => fake.stdin.write("r"))
          return [row()] as T
        }
        onProjectionPending(true)
        return await new Promise<T>((_, reject) => {
          const finish = (error: Error | DOMException) => {
            clearTimeout(timer)
            signal.removeEventListener("abort", abort)
            onProjectionPending(false)
            reject(error)
          }
          const abort = () => { abortedAt = written; finish(new DOMException("cancelled", "AbortError")) }
          const timer = setTimeout(() => { timedOut = true; finish(new RpcTimeoutError()) }, 100)
          signal.addEventListener("abort", abort, { once: true })
          setImmediate(() => {
            for (let index = 0; index < 1_024; index++) {
              written += chunk.length
              if (!fake.stdin.write(chunk)) { backpressured = true; break }
            }
          })
        })
      },
    }))

    expect({ abortedAt, backpressured, timedOut }).toEqual({ abortedAt: 17 * 1_024, backpressured: true, timedOut: false })
    expect(written).toBeLessThanOrEqual(18 * 1_024)
    expect(fake.stdin.readableLength).toBeLessThanOrEqual(1_024)
    expect(code).toBe(1)
    expect(fake.stderr.join("")).toBe("\r\x1b[2KLoading saved activity...\r\x1b[2Ksessions-track: input buffer exceeded 16384 bytes; aborting\n")
    expect(fake.raw).toEqual([true, false])
    expect(fake.stdout.filter((line) => line.startsWith("\x1b[2J"))).toHaveLength(1)
    expect(fake.launches).toEqual([])
    expect(fake.stdin.listenerCount("data")).toBe(0)
    expect(fake.stdin.listenerCount("error")).toBe(0)
    expect(fake.signals.eventNames()).toEqual([])
  })

  test.each([true, false])("a fatal input error interrupts pending RPC and reports the original failure once (TTY %p)", async (tty) => {
    const fake = fakeProcessIO(tty)
    const original = new Error("stdin read failed")
    const setRawMode = fake.stdin.setRawMode
    fake.stdin.setRawMode = (active) => {
      const result = setRawMode(active)
      if (!active) fake.stdin.emit("error", new Error("teardown error"))
      return result
    }
    let lists = 0
    let aborted = false
    let timedOut = false
    const code = await runCliProcess([], fake.io, ({ signal, onProjectionPending }) => ({
      request: async <T>(operation: string) => {
        if (operation === "status") return { capabilities: {} } as T
        if (++lists === 1) {
          setImmediate(() => fake.stdin.write("r"))
          return [row()] as T
        }
        onProjectionPending(true)
        return await new Promise<T>((_, reject) => {
          const finish = (error: Error | DOMException) => {
            clearTimeout(timer)
            signal.removeEventListener("abort", abort)
            onProjectionPending(false)
            reject(error)
          }
          const abort = () => { aborted = true; finish(new DOMException("cancelled", "AbortError")) }
          const timer = setTimeout(() => { timedOut = true; finish(new RpcTimeoutError()) }, 100)
          signal.addEventListener("abort", abort, { once: true })
          setImmediate(() => {
            fake.stdin.emit("error", original)
            fake.stdin.emit("error", new Error("secondary input failure"))
          })
        })
      },
    }))

    expect(aborted).toBe(true)
    expect(timedOut).toBe(false)
    expect(code).toBe(1)
    expect(fake.stderr.join("")).toBe((tty ? "\r\x1b[2KLoading saved activity...\r\x1b[2K" : "") + "sessions-track: stdin read failed\n")
    expect(fake.raw).toEqual([true, false])
    expect(fake.stdout.filter((line) => line.startsWith("\x1b[2J"))).toHaveLength(1)
    expect(fake.launches).toEqual([])
    expect(fake.stdin.listenerCount("data")).toBe(0)
    expect(fake.stdin.listenerCount("error")).toBe(0)
    expect(fake.signals.eventNames()).toEqual([])
  })

  test.each([
    { mode: "normal", initial: false, signalName: undefined },
    { mode: "priority", initial: false, signalName: undefined },
    { mode: "normal", initial: true, signalName: "SIGINT" },
    { mode: "normal", initial: true, signalName: "SIGTERM" },
    { mode: "normal", initial: false, signalName: "SIGINT" },
    { mode: "normal", initial: false, signalName: "SIGTERM" },
  ])("interrupts pending loads and refreshes without waiting for the input loop (%j)", async ({ mode, initial, signalName }) => {
    const fake = fakeProcessIO()
    let firstList = true
    let firstPriority = true
    const calls: string[] = []
    const code = await runCliProcess([], fake.io, ({ signal, onProjectionPending }) => ({
      request: async <T>(operation: string) => {
        calls.push(operation)
        if (operation === "status") return { capabilities: {} } as T
        if (operation === "list" && firstList && !initial) {
          firstList = false
          setImmediate(() => fake.stdin.write(mode === "normal" ? "r" : "p"))
          return [row()] as T
        }
        if (operation === "list_priority" && firstPriority) {
          firstPriority = false
          setImmediate(() => fake.stdin.write("r"))
          return [row()] as T
        }
        onProjectionPending(true)
        return await new Promise<T>((_, reject) => {
          const fail = (error: Error | DOMException) => {
            clearTimeout(timer)
            signal.removeEventListener("abort", abort)
            onProjectionPending(false)
            reject(error)
          }
          const abort = () => fail(new DOMException("cancelled", "AbortError"))
          const timer = setTimeout(() => fail(new RpcTimeoutError()), 100)
          signal.addEventListener("abort", abort, { once: true })
          setImmediate(() => {
            if (signalName) {
              fake.signals.emit(signalName)
              fake.signals.emit(signalName)
            } else {
              fake.stdin.write(Buffer.alloc(16 * 1_024, "x"))
              fake.stdin.write("\x03")
            }
          })
        })
      },
    }))

    expect(code).toBe(0)
    expect(fake.raw).toEqual(initial ? [] : [true, false])
    expect(fake.stdout.filter((line) => line === "\x1b[?1049l")).toHaveLength(initial ? 0 : 1)
    if (initial) expect(fake.stdout).toEqual([])
    expect(fake.stderr.join("")).toBe("\r\x1b[2KLoading saved activity...\r\x1b[2K")
    expect(fake.launches).toEqual([])
    expect(calls).not.toContain("prepare_launch")
    expect(fake.stdin.listenerCount("data")).toBe(0)
    expect(fake.stdin.listenerCount("end")).toBe(0)
    expect(fake.signals.eventNames()).toEqual([])
  })

  test.each<{ tty: boolean; error?: Error | DOMException; code: number; diagnostic: string }>([
    { tty: true, code: 0, diagnostic: "" },
    { tty: false, code: 0, diagnostic: "" },
    { tty: true, error: new SourceProjectionLoadingError(), code: 1, diagnostic: "sessions-track: saved activity is still loading; retry\n" },
    { tty: false, error: new SourceProjectionLoadingError(), code: 1, diagnostic: "sessions-track: saved activity is still loading; retry\n" },
    { tty: true, error: new RpcResponseError("SOURCE_PROJECTION_EXPIRED", "expired"), code: 1, diagnostic: "sessions-track: saved activity preparation expired; retry\n" },
    { tty: true, error: new DOMException("cancelled", "AbortError"), code: 0, diagnostic: "" },
  ])("clears loading before success/error/cancel and keeps redirected output clean (%#)", async ({ tty, error, code, diagnostic }) => {
    const fake = fakeProcessIO(tty)
    expect(await runCliProcess(["--list", "--all"], fake.io, ({ onProjectionPending }) => ({
      request: async <T>(operation: string) => {
        if (operation === "status") return { capabilities: {} } as T
        onProjectionPending(true)
        expect(fake.stdout).toEqual([])
        expect(fake.raw).toEqual([])
        try {
          if (error) throw error
          return [] as T
        } finally {
          onProjectionPending(false)
        }
      },
    }))).toBe(code)
    expect(stripAnsi(fake.stdout.join(""))).toBe(error ? "" : "No tracked sessions found.\n")
    expect(fake.stderr.join("")).toBe((tty ? "\r\x1b[2KLoading saved activity...\r\x1b[2K" : "") + diagnostic)
    expect(fake.raw).toEqual([])
    expect(fake.signals.eventNames()).toEqual([])
  })

  test("ordinary keys buffered during a refresh retain navigation and confirmed launch behavior", async () => {
    const fake = fakeProcessIO()
    let lists = 0
    expect(await runCliProcess([], fake.io, ({ onProjectionPending }) => ({
      request: async <T>(operation: string, args: Record<string, unknown>) => {
        if (operation === "status") return { capabilities: {} } as T
        if (operation === "prepare_launch") return { session_id: args.session_id, cwd: "/current", profile: "gen" } as T
        if (++lists === 1) setImmediate(() => fake.stdin.write("r"))
        else {
          onProjectionPending(true)
          fake.stdin.write(Buffer.alloc(16 * 1_024 - 3, "x"))
          fake.stdin.write("j")
          fake.stdin.write("o")
          fake.stdin.write("y")
          await new Promise<void>((resolve) => setImmediate(resolve))
          onProjectionPending(false)
        }
        return [row(), row({ session_id: "ses_second", title: "Second session" })] as T
      },
    }))).toBe(0)
    expect(lists).toBe(2)
    expect(fake.launches).toEqual([{ sessionId: "ses_second", cwd: "/current", profile: "gen" }])
    expect(fake.raw).toEqual([true, false])
    expect(fake.stdin.listenerCount("data")).toBe(0)
    expect(fake.signals.eventNames()).toEqual([])
  })

  test("cancellation during prepare_launch cannot publish launch data even if the fake reply succeeds", async () => {
    const fake = fakeProcessIO()
    expect(await runCliProcess([], fake.io, () => ({
      request: async <T>(operation: string) => {
        if (operation === "status") return { capabilities: {} } as T
        if (operation === "prepare_launch") {
          fake.signals.emit("SIGINT")
          return { session_id: "ses_first", cwd: "/current", profile: "gen" } as T
        }
        setImmediate(() => { fake.stdin.write("o"); fake.stdin.write("y") })
        return [row()] as T
      },
    }))).toBe(0)
    expect(fake.launches).toEqual([])
    expect(fake.raw).toEqual([true, false])
    expect(fake.stdout.filter((line) => line === "\x1b[?1049l")).toHaveLength(1)
    expect(fake.stderr).toEqual([])
    expect(fake.signals.eventNames()).toEqual([])
  })

  test("help and factory failure leave no input or signal listeners", async () => {
    const fake = fakeProcessIO()
    expect(await runCliProcess(["--help"], fake.io, () => ({ request: async () => { throw new Error("unexpected RPC") } }))).toBe(0)
    expect(fake.stdout.join("")).toBe(HELP_GOLDEN)
    expect(fake.stderr).toEqual([])
    expect(fake.raw).toEqual([])
    expect(fake.signals.eventNames()).toEqual([])
    await expect(runCliProcess([], fake.io, () => { throw new Error("factory failed") })).rejects.toThrow("factory failed")
    expect(fake.stdin.listenerCount("data")).toBe(0)
    expect(fake.stdin.listenerCount("end")).toBe(0)
    expect(fake.signals.eventNames()).toEqual([])
  })

  test("idle stdin errors report once after terminal cleanup", async () => {
    const fake = fakeProcessIO()
    const error = new Error("input failed")
    expect(await runCliProcess([], fake.io, () => ({
      request: async <T>(operation: string) => {
        if (operation === "status") return { capabilities: {} } as T
        setImmediate(() => {
          try { fake.stdin.emit("error", error) }
          catch { fake.stdin.write("q") }
        })
        return [row()] as T
      },
    }))).toBe(1)
    expect(fake.stderr).toEqual(["sessions-track: input failed\n"])
    expect(fake.raw).toEqual([true, false])
    expect(fake.stdin.listenerCount("error")).toBe(0)
    expect(fake.signals.eventNames()).toEqual([])
    expect(fake.launches).toEqual([])
  })
})

describe("sessions-track interactive daemon flow", () => {
  test("interactive a hides migrated children while preserving Untitled roots", async () => {
    const calls: Array<{ operation: string; args: Record<string, unknown> }> = []
    const capability = {
      capabilities: {
        paging_v1: {
          operations: ["list_page", "match_prefix_page", "list_priority_page", "restore_candidates_page", "active_kitty_targets_page"],
          default_limit: 100,
          max_limit: 250,
          max_reply_bytes: 65_536,
        },
      },
    }
    const currentRoot = row({ session_id: "ses_current_root", title: "Current root", project: "/current" })
    const allRoots = [
      row({ session_id: "ses_root_untitled", title: "", project: "/root" }),
      row({ session_id: "ses_root_titled", title: "All root", project: "/other" }),
    ]
    const rpc: ReconcilerRpcClient = {
      request: async <T>(operation: string, args: Record<string, unknown>) => {
        calls.push({ operation, args })
        if (operation === "status") return capability as T
        if (operation === "list_page") {
          const items = args.project === null ? allRoots : [currentRoot]
          return { items, next_cursor: null, total: items.length } as T
        }
        throw new Error(`unexpected operation: ${operation}`)
      },
    }
    const stdout: string[] = []

    const code = await runCli([], {
      rpc,
      cwd: () => "/current",
      stdout: (line) => stdout.push(line),
      stderr: () => {},
      interactive: {
        input: inputChunks("a", "q"),
        rows: 24,
        enter: () => {},
        exit: () => {},
      },
    })

    expect(code).toBe(0)
    expect(calls).toEqual([
      { operation: "status", args: {} },
      { operation: "list_page", args: { project: "/current", cursor: null, limit: 250 } },
      { operation: "status", args: {} },
      { operation: "list_page", args: { project: null, cursor: null, limit: 250 } },
    ])
    const output = stripAnsi(stdout.join(""))
    expect(output).toContain("All sessions")
    expect(output).toContain("(untitled)")
    expect(output).toContain("All root")
    expect(output).not.toContain("migrated-child")
  })

  test("uses paged list data for the TUI without changing its visible cost/header contract", async () => {
    const calls: string[] = []
    const rpc: ReconcilerRpcClient = {
      request: async <T>(operation: string) => {
        calls.push(operation)
        if (operation === "status") return {
          capabilities: {
            paging_v1: {
              operations: ["list_page", "match_prefix_page", "list_priority_page", "restore_candidates_page", "active_kitty_targets_page"],
              default_limit: 100,
              max_limit: 250,
              max_reply_bytes: 65_536,
            },
          },
        } as T
        if (operation === "list_page") return {
          items: [row({ title: "Paged TUI session", cost: 8.25 })],
          next_cursor: null,
          total: 1,
        } as T
        throw new Error(`unexpected operation: ${operation}`)
      },
    }
    const stdout: string[] = []

    const code = await runCli([], {
      rpc,
      cwd: () => "/current",
      stdout: (line) => stdout.push(line),
      stderr: () => {},
      interactive: {
        input: inputChunks("q"),
        rows: 24,
        enter: () => {},
        exit: () => {},
      },
    })

    expect(code).toBe(0)
    expect(calls).toEqual(["status", "list_page"])
    const output = stripAnsi(stdout.join(""))
    expect(output).toContain("Sessions for /current")
    expect(output).toContain("Paged TUI session")
    expect(output).toContain("$8.25")
  })

  test("prepares the selected launch with its profile without resetting saved activity on reopening", async () => {
    const calls: Array<{ operation: string; args: Record<string, unknown> }> = []
    let tracked = row({ profile: "gen", project: "/project", last_activity_at_unix_ms: 1_704_067_200_000 })
    const rpc: ReconcilerRpcClient = {
      request: async <T>(operation: string, args: Record<string, unknown>) => {
        calls.push({ operation, args })
        if (operation === "status") return { capabilities: {} } as T
        if (operation === "list") return [tracked] as T
        if (operation === "prepare_launch") {
          tracked = { ...tracked, status: "reopen", updated_at_unix_ms: Date.now() }
          return { session_id: "ses_first", cwd: "/current", profile: "gen" } as T
        }
        throw new Error(`unexpected operation: ${operation}`)
      },
    }
    const launched: Array<{ sessionId: string; cwd: string; profile: string }> = []
    const lifecycle: string[] = []
    const stdout: string[] = []

    const code = await runCli([], {
      rpc,
      cwd: () => "/current",
      stdout: (line) => stdout.push(stripAnsi(line)),
      stderr: () => {},
      interactive: {
        input: inputChunks("o", "y"),
        rows: 24,
        enter: () => lifecycle.push("enter"),
        exit: () => lifecycle.push("exit"),
      },
      onLaunch: (info) => launched.push(info),
    })

    expect(code).toBe(0)
    expect(calls).toEqual([
      { operation: "status", args: {} },
      { operation: "list", args: { project: "/current" } },
      { operation: "prepare_launch", args: { session_id: "ses_first", cwd: "/current" } },
    ])
    expect(launched).toEqual([{ sessionId: "ses_first", cwd: "/current", profile: "gen" }])
    expect(lifecycle).toEqual(["enter", "exit"])

    expect(await runCli(["--list"], {
      rpc,
      cwd: () => "/current",
      stdout: (line) => stdout.push(stripAnsi(line)),
      stderr: () => {},
    })).toBe(0)
    expect(stdout[0]).toContain(formatTime("2024-01-01 00:00:00"))
    expect(stdout.at(-1)).toContain(formatTime("2024-01-01 00:00:00"))
    expect(stdout.at(-1)).toContain("REOPEN")
    expect(stdout.join("")).not.toContain("just now")
  })

  test("writes a Tab status change without resetting activity after a mapped refresh", async () => {
    const calls: Array<{ operation: string; args: Record<string, unknown> }> = []
    let tracked = row({ status: "open", last_activity_at_unix_ms: 1_704_067_200_000 })
    const rpc: ReconcilerRpcClient = {
      request: async <T>(operation: string, args: Record<string, unknown>) => {
        calls.push({ operation, args })
        if (operation === "status") return { capabilities: {} } as T
        if (operation === "list") return [tracked] as T
        if (operation === "set_status") {
          tracked = { ...tracked, status: "stash", updated_at_unix_ms: Date.now() }
          return tracked as T
        }
        throw new Error(`unexpected operation: ${operation}`)
      },
    }
    const lifecycle: string[] = []
    const stdout: string[] = []

    const code = await runCli([], {
      rpc,
      cwd: () => "/current",
      stdout: (line) => stdout.push(stripAnsi(line)),
      stderr: () => {},
      interactive: {
        input: inputChunks("\t", "r", "q"),
        rows: 24,
        enter: () => lifecycle.push("enter"),
        exit: () => lifecycle.push("exit"),
      },
    })

    expect(code).toBe(0)
    expect(calls).toEqual([
      { operation: "status", args: {} },
      { operation: "list", args: { project: "/current" } },
      { operation: "set_status", args: { session_id: "ses_first", status: "stash" } },
      { operation: "status", args: {} },
      { operation: "list", args: { project: "/current" } },
    ])
    expect(lifecycle).toEqual(["enter", "exit"])
    expect(stdout).toHaveLength(3)
    for (const frame of stdout) {
      expect(frame).toContain(formatTime("2024-01-01 00:00:00"))
      expect(frame).not.toContain("just now")
    }
  })

  test("new saved activity advances the displayed age on refresh without changing tracker updated time", async () => {
    const tracked = row({ last_activity_at_unix_ms: 1_704_067_200_000 })
    const stdout: string[] = []
    const code = await runCli([], {
      rpc: new FakeRpc([tracked]),
      cwd: () => "/current",
      stdout: (line) => stdout.push(stripAnsi(line)),
      stderr: () => {},
      interactive: {
        input: (async function* () {
          tracked.last_activity_at_unix_ms = Date.now()
          yield "r"
          yield "q"
        })(),
        rows: 24,
        enter: () => {},
        exit: () => {},
      },
    })

    expect(code).toBe(0)
    expect(stdout).toHaveLength(2)
    expect(stdout[0]).toContain(formatTime("2024-01-01 00:00:00"))
    expect(stdout[1]).toContain("just now")
    expect(tracked.updated_at_unix_ms).toBe(1_704_067_200_000)
  })

  test("writes Tab status through RPC for the selected filtered row rather than its unfiltered index", async () => {
    const calls: Array<{ operation: string; args: Record<string, unknown> }> = []
    const rpc: ReconcilerRpcClient = {
      request: async <T>(operation: string, args: Record<string, unknown>) => {
        calls.push({ operation, args })
        if (operation === "status") return { capabilities: {} } as T
        if (operation === "list") {
          return [
            row({ session_id: "ses_hidden", title: "Hidden session", status: "open" }),
            row({ session_id: "ses_selected", title: "Target session", status: "closed" }),
          ] as T
        }
        if (operation === "set_status") return row({ session_id: "ses_selected", status: "reopen" }) as T
        throw new Error(`unexpected operation: ${operation}`)
      },
    }

    const code = await runCli([], {
      rpc,
      cwd: () => "/current",
      stdout: () => {},
      stderr: () => {},
      interactive: {
        input: inputChunks("/", "T", "a", "r", "g", "e", "t", "\t", "q"),
        rows: 24,
        enter: () => {},
        exit: () => {},
      },
    })

    expect(code).toBe(0)
    expect(calls).toEqual([
      { operation: "status", args: {} },
      { operation: "list", args: { project: "/current" } },
      { operation: "set_status", args: { session_id: "ses_selected", status: "reopen" } },
    ])
  })

  test("loads live priority rows and sends the preserved Alt-k priority increment through RPC", async () => {
    const calls: Array<{ operation: string; args: Record<string, unknown> }> = []
    let tracked = row({ priority: 2, last_activity_at_unix_ms: 1_704_067_200_000 })
    const rpc: ReconcilerRpcClient = {
      request: async <T>(operation: string, args: Record<string, unknown>) => {
        calls.push({ operation, args })
        if (operation === "status") return { capabilities: {} } as T
        if (operation === "list" || operation === "list_priority") return [tracked] as T
        if (operation === "set_priority") {
          tracked = { ...tracked, priority: 3, updated_at_unix_ms: Date.now() }
          return tracked as T
        }
        throw new Error(`unexpected operation: ${operation}`)
      },
    }

    const stdout: string[] = []
    const code = await runCli([], {
      rpc,
      cwd: () => "/current",
      stdout: (line) => stdout.push(stripAnsi(line)),
      stderr: () => {},
      interactive: {
        input: inputChunks("p", "\x1bk", "q"),
        rows: 24,
        enter: () => {},
        exit: () => {},
      },
    })

    expect(code).toBe(0)
    expect(calls).toEqual([
      { operation: "status", args: {} },
      { operation: "list", args: { project: "/current" } },
      { operation: "status", args: {} },
      { operation: "list_priority", args: { project: null, cwd: null } },
      { operation: "set_priority", args: { session_id: "ses_first", priority: 3 } },
      { operation: "status", args: {} },
      { operation: "list_priority", args: { project: null, cwd: null } },
    ])
    expect(stdout).toHaveLength(3)
    for (const frame of stdout) {
      expect(frame).toContain(formatTime("2024-01-01 00:00:00"))
      expect(frame).not.toContain("just now")
    }
    expect(stdout[1]).toContain("[p:2]")
    expect(stdout[2]).toContain("[p:3]")
  })

  test("renders the current interactive header, cost column, keybindings, and footer from fake RPC rows", async () => {
    const rpc = new FakeRpc([row({ project: "/current", title: "Interactive session", cost: 1.25 })])
    const stdout: string[] = []

    const code = await runCli([], {
      rpc,
      cwd: () => "/current",
      stdout: (line) => stdout.push(line),
      stderr: () => {},
      interactive: {
        input: inputChunks("q"),
        rows: 24,
        enter: () => {},
        exit: () => {},
      },
    })

    const output = stripAnsi(stdout.join(""))
    expect(code).toBe(0)
    expect(stdout.join("")).toStartWith("\x1b[2J\x1b[H")
    expect(output).toContain("Sessions for /current")
    expect(output).toContain("Interactive session")
    expect(output).toContain("$1.25")
    expect(output).toContain("Tab toggle status")
    expect(output).toContain("1 session")
  })
})
