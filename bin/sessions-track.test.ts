import { afterEach, describe, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { createServer, type Server } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { formatTime, stripAnsi } from "./lib/ui"

const projectRoot = join(import.meta.dir, "..")
const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })))
})

async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "sessions-track-cli-"))
  temporaryDirectories.push(directory)
  return directory
}

async function listen(server: Server, socketPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, () => {
      server.off("error", reject)
      resolve()
    })
  })
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve())
  })
}

function pagingCapability(): Record<string, unknown> {
  return {
    capabilities: {
      paging_v1: {
        operations: ["list_page", "match_prefix_page", "list_priority_page", "restore_candidates_page", "active_kitty_targets_page"],
        default_limit: 100,
        max_limit: 250,
        max_reply_bytes: 65_536,
      },
    },
  }
}

async function runCommand(
  cmd: string[],
  cwd: string,
  env: Record<string, string | undefined> = process.env,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const child = Bun.spawn({
    cmd,
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    child.exited,
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

describe("sessions-track executable", () => {
  test.each([true, false])("pending activity respects stderr TTY state without changing listing stdout (%p)", async (tty) => {
    const runtimeDirectory = await temporaryDirectory()
    const requests: string[] = []
    const server = createServer((socket) => {
      socket.once("data", (line) => {
        const request = JSON.parse(line.toString())
        requests.push(request.op)
        const reply = request.op === "list"
          ? { ok: false, data: { ticket: "550e8400-e29b-41d4-a716-446655440000" }, error: { code: "SOURCE_PROJECTION_PENDING" } }
          : { ok: true, data: request.op === "status" ? { capabilities: { source_projection_v1: true } } : [] }
        socket.end(`${JSON.stringify({ v: 1, kind: "reply", request_id: request.request_id, ...reply })}\n`)
      })
    })
    await listen(server, join(runtimeDirectory, "reconciler.sock"))
    try {
      const result = await runCommand([
        process.execPath, "-e",
        `Object.defineProperty(process.stderr, "isTTY", { value: ${tty} });
         process.argv = [process.execPath, "bin/sessions-track", "--list", "--all"];
         await import("./bin/sessions-track");`,
      ], projectRoot, { ...process.env, HOME: await temporaryDirectory(), SESSION_RECONCILER_RUNTIME_DIR: runtimeDirectory })

      expect(result.exitCode).toBe(0)
      expect(stripAnsi(result.stdout)).toBe("No tracked sessions found.\n")
      expect(result.stderr).toBe(tty ? "\r\x1b[2KLoading saved activity...\r\x1b[2K" : "")
      expect(requests).toEqual(["status", "list", "projection_result"])
    } finally {
      await close(server)
    }
  })

  test.each(["SIGINT", "SIGTERM"] as const)("%s cancels an isolated entrypoint's initial pending load without launch data or terminal teardown", async (signal) => {
    const runtimeDirectory = await temporaryDirectory()
    const launchFile = join(runtimeDirectory, "launch")
    const requests: string[] = []
    let interrupt = () => {}
    const server = createServer((socket) => {
      socket.once("data", (line) => {
        const request = JSON.parse(line.toString())
        requests.push(request.op)
        if (request.op === "projection_result") { interrupt(); return }
        const reply = request.op === "status"
          ? { ok: true, data: { capabilities: { source_projection_v1: true } } }
          : { ok: false, data: { ticket: "550e8400-e29b-41d4-a716-446655440000" }, error: { code: "SOURCE_PROJECTION_PENDING" } }
        socket.end(`${JSON.stringify({ v: 1, kind: "reply", request_id: request.request_id, ...reply })}\n`)
      })
    })
    await listen(server, join(runtimeDirectory, "reconciler.sock"))
    const child = Bun.spawn({
      cmd: [process.execPath, "-e", `
        Object.defineProperty(process.stderr, "isTTY", { value: true });
        process.argv = [process.execPath, "bin/sessions-track", "--launch-file", ${JSON.stringify(launchFile)}];
        await import("./bin/sessions-track");`],
      cwd: projectRoot,
      env: { ...process.env, HOME: await temporaryDirectory(), SESSION_RECONCILER_RUNTIME_DIR: runtimeDirectory },
      stdout: "pipe", stderr: "pipe",
    })
    interrupt = () => child.kill(signal)
    const deadline = setTimeout(() => child.kill("SIGKILL"), 1_500)
    try {
      const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(code).toBe(0)
      expect(stdout).toBe("")
      expect(stderr).toBe("\r\x1b[2KLoading saved activity...\r\x1b[2K")
      expect(await Bun.file(launchFile).exists()).toBe(false)
      expect(requests).toEqual(["status", "list", "projection_result"])
    } finally {
      clearTimeout(deadline)
      if (child.exitCode === null) child.kill("SIGKILL")
      await close(server)
    }
  })

  test("uses the fake reconciler daemon for --list instead of opening a tracker database", async () => {
    const runtimeDirectory = await temporaryDirectory()
    const homeDirectory = await temporaryDirectory()
    const socketPath = join(runtimeDirectory, "reconciler.sock")
    const requests: Array<Record<string, unknown>> = []
    const server = createServer((socket) => {
      socket.setEncoding("utf8")
      socket.once("data", (line: string) => {
        const request = JSON.parse(line) as Record<string, unknown>
        requests.push(request)
        const data = request.op === "status"
          ? { capabilities: {} }
          : [{
              session_id: "ses_process",
              project: "/project",
              cwd: "/project",
              title: "Process session",
              branch: "main",
              cost: 1.25,
              status: "open",
              priority: 0,
              profile: "personal",
              created_at_unix_ms: 1_704_067_200_000,
              updated_at_unix_ms: Date.now(),
              last_activity_at_unix_ms: 1_704_067_200_987,
              effective_state: "idle",
              workspace: 3,
            }]
        socket.end(`${JSON.stringify({
          v: 1,
          kind: "reply",
          request_id: request.request_id,
          ok: true,
          data,
        })}\n`)
      })
    })
    await listen(server, socketPath)

    try {
      const child = Bun.spawn({
        cmd: [process.execPath, "bin/sessions-track", "--list", "--all"],
        cwd: projectRoot,
        env: { ...process.env, HOME: homeDirectory, SESSION_RECONCILER_RUNTIME_DIR: runtimeDirectory },
        stdout: "pipe",
        stderr: "pipe",
      })
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ])

      expect(exitCode).toBe(0)
      expect(requests).toHaveLength(2)
      expect(requests[0].op).toBe("status")
      expect(requests[0].args).toEqual({})
      expect(requests[1].op).toBe("list")
      expect(requests[1].args).toEqual({ project: null })
      expect(stripAnsi(stdout)).toContain("Process session")
      expect(stripAnsi(stdout)).toContain("$1.25")
      expect(stripAnsi(stdout)).toContain(formatTime("2024-01-01 00:00:00"))
      expect(stripAnsi(stdout)).not.toContain("just now")
      expect(stderr).toBe("")
    } finally {
      await close(server)
    }
  })

  test("st prints the exact help without requiring a TTY or a daemon", async () => {
    const child = Bun.spawn({
      cmd: ["bash", "bin/st", "--help"],
      cwd: projectRoot,
      env: { ...process.env, PATH: `${join(projectRoot, "bin")}:${process.env.PATH ?? ""}` },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])

    expect(exitCode).toBe(0)
    expect(stripAnsi(stdout)).toContain("sessions-track - Track OpenCode session states")
    expect(stderr).toBe("")
  })

  test("fails closed with the required daemon-unavailable diagnostic and no SQLite fallback", async () => {
    const homeDirectory = await temporaryDirectory()
    const child = Bun.spawn({
      cmd: [process.execPath, "bin/sessions-track", "--list"],
      cwd: projectRoot,
      env: {
        ...process.env,
        HOME: homeDirectory,
        SESSION_RECONCILER_RUNTIME_DIR: "",
        XDG_RUNTIME_DIR: "",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])

    expect(exitCode).toBe(1)
    expect(stdout).toBe("")
    expect(stderr).toBe("sessions-track: reconciler daemon unavailable\n")
  })

  test("normalizes a title-source failure from a paginated listing without stdout", async () => {
    const runtimeDirectory = await temporaryDirectory()
    const socketPath = join(runtimeDirectory, "reconciler.sock")
    const server = createServer((socket) => {
      socket.setEncoding("utf8")
      socket.once("data", (line: string) => {
        const request = JSON.parse(line) as { request_id: string; op: string }
        const reply = request.op === "status"
          ? { v: 1, kind: "reply", request_id: request.request_id, ok: true, data: pagingCapability() }
          : {
              v: 1,
              kind: "reply",
              request_id: request.request_id,
              ok: false,
              data: {},
              error: { code: "TITLE_SOURCE_UNAVAILABLE", message: "source database cannot be read" },
            }
        socket.end(`${JSON.stringify(reply)}\n`)
      })
    })
    await listen(server, socketPath)

    try {
      const result = await runCommand(
        [process.execPath, "bin/sessions-track", "--list"],
        projectRoot,
        { ...process.env, SESSION_RECONCILER_RUNTIME_DIR: runtimeDirectory },
      )

      expect(result.exitCode).toBe(1)
      expect(result.stdout).toBe("")
      expect(result.stderr).toBe("OpenCode title source is unavailable\n")
    } finally {
      await close(server)
    }
  })

  test("st preserves the normalized title-source failure for a mutating command", async () => {
    const runtimeDirectory = await temporaryDirectory()
    const socketPath = join(runtimeDirectory, "reconciler.sock")
    const server = createServer((socket) => {
      socket.setEncoding("utf8")
      socket.once("data", (line: string) => {
        const request = JSON.parse(line) as { request_id: string; op: string }
        const reply = request.op === "status"
          ? { v: 1, kind: "reply", request_id: request.request_id, ok: true, data: { capabilities: {} } }
          : {
              v: 1,
              kind: "reply",
              request_id: request.request_id,
              ok: false,
              data: {},
              error: { code: "TITLE_SOURCE_UNAVAILABLE", message: "source database cannot be read" },
            }
        socket.end(`${JSON.stringify(reply)}\n`)
      })
    })
    await listen(server, socketPath)

    try {
      const result = await runCommand(
        ["script", "-qec", "bash bin/st close ses_target", "/dev/null"],
        projectRoot,
        {
          ...process.env,
          PATH: `${join(projectRoot, "bin")}:${process.env.PATH ?? ""}`,
          SESSION_RECONCILER_RUNTIME_DIR: runtimeDirectory,
        },
      )

      expect(result.exitCode).toBe(1)
      expect(result.stderr).toBe("")
      expect(result.stdout.replace(/\r/g, "")).toBe("OpenCode title source is unavailable\n")
    } finally {
      await close(server)
    }
  })

  test("package contract includes runtime modules and resolves packed entrypoints from an isolated tree", async () => {
    const packDirectory = await temporaryDirectory()
    const installDirectory = await temporaryDirectory()
    const dryRun = await runCommand(["npm", "pack", "--dry-run", "--json", "--ignore-scripts"], projectRoot)

    expect(dryRun.exitCode).toBe(0)
    const manifest = JSON.parse(dryRun.stdout) as Array<{ files: Array<{ path: string }> }>
    const paths = manifest[0].files.map((file) => file.path)
    expect(paths).toContain("publisher.ts")
    expect(paths).toContain("bin/lib/cli.ts")
    expect(paths).toContain("bin/lib/rpc.ts")

    const packed = await runCommand([
      "npm",
      "pack",
      "--json",
      "--ignore-scripts",
      "--pack-destination",
      packDirectory,
    ], projectRoot)
    expect(packed.exitCode).toBe(0)
    const archive = join(packDirectory, (JSON.parse(packed.stdout) as Array<{ filename: string }>)[0].filename)
    const extracted = await runCommand(["tar", "-xzf", archive, "-C", installDirectory], projectRoot)
    expect(extracted.exitCode).toBe(0)

    const help = await runCommand(
      [process.execPath, "bin/sessions-track", "--help"],
      join(installDirectory, "package"),
      { ...process.env, HOME: await temporaryDirectory(), SESSION_RECONCILER_RUNTIME_DIR: "", XDG_RUNTIME_DIR: "" },
    )
    expect(help.exitCode).toBe(0)
    expect(stripAnsi(help.stdout)).toContain("sessions-track - Track OpenCode session states")
    expect(help.stderr).toBe("")

    const plugin = await runCommand(
      [process.execPath, "-e", "await import('./plugin.ts')"],
      join(installDirectory, "package"),
    )
    expect(plugin.exitCode).toBe(0)
    expect(plugin.stderr).toBe("")
  })
})
