import { expect, test } from "bun:test"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { fixture, runPTY } from "./fixtures/tracked-terminal"
import { claudeThreadColor } from "../lib/claude/thread-color"

const id = "00000000-0000-0000-0000-000000000001"
const color = claudeThreadColor(id)
const options = { client: "claude" }

test("Claude manual and auto archive render the shared footer after terminal restoration, with literal OSC8 resume ID", () => {
  for (const [mode, label] of [
    ["archive-title-manual", "Archived."],
    ["archive-title", "Auto-archived."],
  ]) {
    const actual = runPTY(mode, ["--dangerously-skip-permissions"], {
      ...options,
      kittyLinks: true,
    })
    expect(actual.result).toEqual({
      exact: true,
      status: 143,
      childDead: true,
      cleanup: true,
    })
    const start = `\x1b]8;;claude-session:///${id}\x1b\\`
    const end = "\x1b]8;;\x1b\\"
    expect(actual.output).toContain(
      `\x1b[90m${label}\x1b[0m\r\n${start}cl --resume \x1b[${color}m${id}\x1b[0m${end}\r\n\x1b[${color}mTítulo de prueba\x1b[0m`,
    )
    expect(actual.output.indexOf(label)).toBeGreaterThan(
      actual.output.lastIndexOf("\x1b[?1049l"),
    )
    expect(actual.finish).toBeNull()
    expect(actual.bootstrap).toBeNull()
  }
})

test("Claude summary respects NO_COLOR, rejects foreign process state and sanitizes terminal controls", () => {
  const plain = runPTY("archive-title-manual", [], {
    ...options,
    noColor: true,
    kittyLinks: true,
  })
  expect(plain.output).toContain(
    `Archived.\r\n\x1b]8;;claude-session:///${id}\x1b\\cl --resume ${id}`,
  )
  expect(plain.output).not.toContain("\x1b[38;2;")
  expect(runPTY("archive-title-foreign", [], options).output).not.toContain(
    "cl --resume ",
  )
  const unsafe = runPTY("archive-title-unsafe", [], options)
  expect(unsafe.output).toContain("Título inyectado")
  expect(unsafe.output).not.toContain("\x1b[31m")
  expect(unsafe.output).not.toContain("\x1b]0;evil")
})

test("Claude print/help/version/subcommands pass through byte-for-byte without Codex options or terminal cleanup", () => {
  for (const args of [
    ["-p", "hello"],
    ["--print", "hello"],
    ["--resume", "--print"],
    ["--print=json"],
    ["--help"],
    ["--version"],
    ["auth", "status"],
    ["mcp", "list"],
    ["doctor"],
    ["install", "latest"],
    ["update"],
    ["agents"],
    ["cloud"],
    ["--dangerously-skip-permissions", "daemon", "status"],
  ]) {
    const f = fixture(options)
    const result = spawnSync(f.launcher, args, {
      env: { ...f.env, TRACKER_TEST_MODE: "passthrough" },
      encoding: "utf8",
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("native output\n")
    expect(
      JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8")),
    ).toEqual(args)
  }
})

test("Claude interactive alias and option values preserve argv, literal prompts, input replies and exact terminal state", () => {
  for (const args of [
    ["--dangerously-skip-permissions", "--resume", id],
    ["--model", "doctor"],
    ["--append-system-prompt", "--print"],
    ["--", "mcp"],
    ["literal $(date); ' quote"],
  ]) {
    const actual = runPTY("normal", args, options)
    expect(actual.args).toEqual(args)
    expect(actual.result).toEqual({
      exact: true,
      status: 0,
      childDead: true,
      cleanup: true,
    })
    expect(actual.finish).toBeNull()
  }
  expect(runPTY("resize", [], options).result.exact).toBe(true)
})

test("Claude wrapper restores terminal after crashes/signals and flushes old key reports without reading future shell input", () => {
  for (const mode of [
    "signal",
    "crash",
    "wait",
    "queued-input",
    "queued-input-signal",
  ]) {
    const actual = runPTY(mode, [], options)
    expect(actual.result.exact).toBe(true)
    expect(actual.result.cleanup).toBe(true)
    expect(actual.result.childDead).toBe(true)
    if (mode.startsWith("queued-input")) {
      expect(actual.queuedInput).toBe("")
      expect(actual.nextInput).toBe("next shell command\n")
    }
  }
})

test("Claude native override and desktop fallback work without a login shell", () => {
  const f = fixture(options)
  const localBin = join(f.home, ".local/bin")
  mkdirSync(localBin, { recursive: true })
  const native = join(localBin, "claude")
  writeFileSync(native, readFileSync(join(f.home, "claude")), { mode: 0o700 })
  const args = ["--dangerously-skip-permissions", "--resume", id]
  for (const override of ["", native]) {
    const result = spawnSync(f.launcher, args, {
      env: {
        ...f.env,
        HOME: f.home,
        PATH: "/usr/bin:/bin",
        SESSION_TRACKER_CLAUDE_BIN: override,
        TRACKER_TEST_MODE: "passthrough",
      },
      encoding: "utf8",
    })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("native output\n")
    expect(
      JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8")),
    ).toEqual(args)
  }
})
