import { afterEach, expect, test } from "bun:test"
import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { cleanFixtures, fixture, runPTY } from "./fixtures/tracked-terminal"

afterEach(cleanFixtures)
import { claudeThreadColor } from "../lib/claude/thread-color"

const id = "00000000-0000-0000-0000-000000000001"
const color = claudeThreadColor(id)
const options = { client: "claude" }

test("Claude EOF filtering preserves active UI and unknown bytes across every chunk width", () => {
  const result = spawnSync("python3", ["-c", `
import sys
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from claude_terminal import ExitOutput
session='${id}'
footer=('Resume this session with:\\r\\nclaude --resume '+session+'\\r\\n').encode()
end=b'\\x1b[?2004l';cursor=b'\\x1b[?25h'
for leading,kept in [(b'',b''),(b'\\n',b''),(b'\\r\\n',b''),(b'\\n\\n',b'\\n'),
                     (b'\\n\\x1b[2m',b''),(b'\\r\\n\\x1b[2m',b'')]:
    for width in range(1,len(footer+end+cursor+leading)):
        chunks=[];output=ExitOutput(chunks.append);data=end+leading+footer+cursor
        for offset in range(0,len(data),width): output.feed(data[offset:offset+width])
        output.finish(True,session)
        assert b''.join(chunks)==end+kept+cursor
        chunks=[];output=ExitOutput(chunks.append)
        for offset in range(0,len(data),width): output.feed(data[offset:offset+width])
        output.finish(False,session)
        assert b''.join(chunks)==data
for data,replace,target in [(footer,True,session),(end+footer,False,session),
    (end+footer,True,'foreign'),(end+footer+b'warning\\n',True,session),
    (end+footer+b'\\x1b[?2004hactive UI',True,session),(end+footer+b'x'*70000,True,session)]:
    chunks=[];output=ExitOutput(chunks.append);output.feed(data);output.finish(replace,target)
    assert b''.join(chunks)==data
`, import.meta.dir], { encoding: "utf8" })
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
})

test("Claude recognizes native footers that repeat launch flags before --resume", () => {
  const result = spawnSync("python3", ["-c", `
import sys
sys.dont_write_bytecode=True
sys.path.insert(0,sys.argv[1])
from claude_terminal import ExitOutput
session='${id}'
end=b'\\x1b[?2004l'
for command in [b'claude --dangerously-skip-permissions --resume ', b'claude --model opus --resume ']:
    footer=b'\\nResume this session with:\\r\\n'+command+session.encode()+b'\\r\\n'
    chunks=[];output=ExitOutput(chunks.append);output.feed(end+footer);output.finish(True,session)
    assert b''.join(chunks)==end,(command,b''.join(chunks))
footer=b'\\nResume this session with:\\r\\nclaude --resume '+session.encode()+b' && rm x\\r\\n'
chunks=[];output=ExitOutput(chunks.append);output.feed(end+footer);output.finish(True,session)
assert b''.join(chunks)==end+footer
`, import.meta.dir], { encoding: "utf8" })
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
})

test("Claude replaces only its matching native EOF footer and preserves stderr diagnostics", () => {
  for (const mode of ["archive-title-footer", "archive-title-footer-stderr"]) {
    const actual = runPTY(mode, [], options)
    expect(actual.output).toContain(`cl --resume \x1b[${color}m${id}`)
    expect(actual.output).not.toContain("Resume this session with:")
    expect(actual.output).not.toContain("claude --resume ")
    expect(actual.output).not.toContain("\x1b]0;\x07\r\n")
    if (mode.endsWith("stderr"))
      expect(actual.output).toContain("Important stderr diagnostic")
  }
})

test("Claude preserves native hints for foreign bindings, foreign IDs and unknown trailing output", () => {
  for (const suffix of ["foreign-binding", "foreign-id", "warning"]) {
    const actual = runPTY(`archive-title-footer-${suffix}`, [], options)
    expect(actual.output).toContain("Resume this session with:")
    expect(actual.output).toContain("claude --resume ")
    if (suffix === "foreign-binding") expect(actual.output).not.toContain("cl --resume ")
    if (suffix === "warning") expect(actual.output).toContain("Unexpected diagnostic")
  }
})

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
      `\x1b[38;2;170;170;170m${label}\x1b[0m\r\n${start}cl --resume \x1b[${color}m${id}\x1b[0m${end}\r\n\x1b[${color}mTítulo de prueba\x1b[0m`,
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
    ["attach", "abc12345"],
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
    expect(actual.finish.targetDead).toBe(true)
    expect(actual.privateOutput).toBe(false)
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
    "external-zero",
  ]) {
    const actual = runPTY(mode, [], options)
    expect(actual.result.exact).toBe(true)
    expect(actual.result.cleanup).toBe(true)
    expect(actual.result.childDead).toBe(true)
    expect(actual.finish !== null).toBe(mode === "queued-input")
    if (mode.startsWith("queued-input")) {
      expect(actual.queuedInput).toBe("")
      expect(actual.nextInput).toBe("next shell command\n")
    }
  }
})

test.each(["ctrl-d", "ctrl-c"])("Claude %s confirms closure only after its native child exits", (mode) => {
  const actual = runPTY(mode, [], options)
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.finish.targetDead).toBe(true)
  expect(actual.finish.parent).toBe(actual.wrapperPID)
  expect(actual.finish.args[0]).toBe(String(actual.nativePID))
  expect(actual.finish.args[1]).toMatch(/^\d+$/)
  expect(actual.finish.args[2]).toBe(actual.finish.boot)
  expect(actual.finish.tty).toEqual([false, false, false])
  expect(actual.finish.stdinEof).toBe(true)
  expect(actual.interrupted).toBe(mode === "ctrl-c")
  expect(actual.privateOutput).toBe(false)
  expect(actual.closeWarning).toBe(false)
  expect(actual.output).not.toContain("cl --resume")
})

test.each([{ missingExitHelper: true }, { failingExitHelper: true }])("Claude reports failed closure without corrupting its terminal (%j)", (failure) => {
  const actual = runPTY("normal", [], { ...options, ...failure })
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.closeWarning).toBe(true)
  expect(actual.privateOutput).toBe(false)
})

test("Claude stops and reaps a hanging finalizer before returning the terminal", () => {
  const actual = runPTY("normal", [], { ...options, hangingExitHelper: true })
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.finishDead).toBe(true)
  expect(actual.closeWarning).toBe(true)
  expect(actual.privateOutput).toBe(false)
}, 15000)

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

test("Claude wrapper kills a client that ignores the shutdown signal instead of waiting forever", () => {
  const actual = runPTY("ignore-signal", [], options)
  expect(actual.result.childDead).toBe(true)
  expect(actual.result.cleanup).toBe(true)
  expect(actual.finish).toBe(null)
})
