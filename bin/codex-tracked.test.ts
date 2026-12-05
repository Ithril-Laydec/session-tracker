import { cleanFixtures, fixture, runPTY } from "./fixtures/tracked-terminal"

afterEach(cleanFixtures)
import { afterEach, expect, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { codexThreadColor } from "../lib/codex/thread-color"

const launcher = resolve(import.meta.dir, "codex-tracked")

test("Kitty desktop PATH can launch Codex from ~/.local/bin", () => {
  const f = fixture({ kittyLinks: true })
  const localBin = join(f.home, ".local", "bin")
  mkdirSync(localBin, { recursive: true })
  writeFileSync(join(localBin, "codex"), readFileSync(join(f.home, "codex")), { mode: 0o700 })
  const id = "01a16938-79b6-7c01-9443-dc773805c05a"
  const result = spawnSync(f.launcher, ["resume", id], {
    env: { ...f.env, HOME: f.home, PATH: "/usr/bin:/bin", TRACKER_TEST_MODE: "passthrough" }, encoding: "utf8",
  })
  expect(result.status).toBe(0)
  expect(result.stdout).toContain("native output")
  expect(JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8")).slice(-2)).toEqual(["resume", id])
})

test.each([
  { args: ["--yolo", "-c", "disable_paste_burst=true"] },
  { args: ["--no-daemon", "resume", "--yolo", "thread-id"] },
])("local launches disable burst-paste detection for co and st (%j)", ({ args }: { args: readonly string[] }) => {
  const f = fixture()
  const result = spawnSync(f.launcher, args, {
    env: { ...f.env, TRACKER_TEST_MODE: "passthrough" }, encoding: "utf8",
  })
  expect(result.status).toBe(0)
  const actual = JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8"))
  expect(actual.slice(0, 2)).toEqual(["-c", "tui.disable_paste_burst=true"])
  expect(actual.slice(2)).toEqual(args.includes("--no-daemon") ? args : ["--no-daemon", ...args])
})

test("desktop launches expose manual tracker commands to child shells", () => {
  const f = fixture()
  const localBin = join(f.home, ".local", "bin")
  mkdirSync(localBin, { recursive: true })
  for (const command of ["archive", "stash", "keep"]) {
    writeFileSync(join(localBin, command), `#!/bin/sh\necho mock-${command}\n`, { mode: 0o700 })
  }
  const result = spawnSync(f.launcher, ["resume", "thread-id"], {
    env: { ...f.env, HOME: f.home, PATH: `${f.home}:/usr/bin:/bin`, TRACKER_TEST_MODE: "manual-commands" }, encoding: "utf8",
  })
  expect(result.status).toBe(0)
  expect(result.stdout).toBe("mock-archive\nmock-stash\nmock-keep\n")
})


for (const [mode, status] of [["normal", 0], ["error", 7], ["signal", 143], ["crash", 137], ["wait", 143], ["external-zero", 0]] as const) {
  test(`launcher restores exact tty modes and terminal protocols after ${mode}`, () => {
    const actual = runPTY(mode)
    expect(actual.result).toEqual({ exact: true, status, childDead: true, cleanup: true })
    expect(actual.args).toEqual(["-c", "tui.disable_paste_burst=true", "--no-daemon", "resume", "id with spaces"])
    expect(actual.finish !== null).toBe(mode === "normal")
    expect(actual.privateOutput).toBe(false)
  })
}

test.each(["ctrl-d", "ctrl-c"])("%s confirms terminal closure only after the native child exits", (mode) => {
  const actual = runPTY(mode, ["--yolo"])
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
})

test.each([{ missingExitHelper: true }, { failingExitHelper: true }])("a failed finalizer leaves the terminal usable and reports recovery remains pending (%j)", (options) => {
  const actual = runPTY("normal", ["--yolo"], options)
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.closeWarning).toBe(true)
  expect(actual.privateOutput).toBe(false)
})

test("a hanging exit finalizer is stopped and reaped while the terminal is restored", () => {
  const actual = runPTY("normal", ["--yolo"], { hangingExitHelper: true })
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.finishDead).toBe(true)
  expect(actual.closeWarning).toBe(true)
  expect(actual.privateOutput).toBe(false)
}, 15000)

for (const [mode, status] of [["queued-input", 0], ["queued-input-signal", 143]] as const) {
  test(`launcher discards pending release reports after ${mode} without reading later shell input`, () => {
    const actual = runPTY(mode, ["--yolo"])
    expect(actual.result).toEqual({ exact: true, status, childDead: true, cleanup: true })
    expect(actual.queuedInput).toBe("")
    expect(actual.nextInput).toBe("next shell command\n")
  })
}

test("launcher resets enhanced keyboard reporting in both screens despite unmatched pushes", () => {
  const actual = runPTY("nested-keyboard", ["--yolo"])
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.keyboardReset).toBe(true)
})

test("launcher does not duplicate --no-daemon and keeps literal argv", () => {
  expect(runPTY("normal", ["--no-daemon", "resume", "literal $(date); ' quote"]).args)
    .toEqual(["-c", "tui.disable_paste_burst=true", "--no-daemon", "resume", "literal $(date); ' quote"])
})

test("resume bootstraps the exact native child without using or contaminating its terminal", () => {
  const actual = runPTY("bootstrap", ["resume", "--yolo", "0195abcd-ef01-7234-8901-23456789abcd"])
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.bootstrap.args).toEqual([String(actual.nativePID), actual.bootstrap.targetTicks])
  expect(actual.finish.args.slice(0, 2)).toEqual(actual.bootstrap.args)
  expect(actual.bootstrap.parent).toBe(actual.wrapperPID)
  expect(actual.bootstrap.targetParent).toBe(actual.wrapperPID)
  expect(actual.bootstrap.sessionLeader).toBe(true)
  expect(actual.bootstrap.tty).toEqual([false, false, false])
  expect(actual.bootstrap.stdinEof).toBe(true)
  expect(actual.privateOutput).toBe(false)
  expect(actual.bootstrapDead).toBe(true)
})

test("new sessions, prompts and option values named resume never start a bootstrap", () => {
  for (const args of [["--yolo"], ["--model", "resume", "--yolo"], ["--", "resume"], ["--profile", "resume"]]) {
    const actual = runPTY("linger", args)
    expect(actual.result.status).toBe(0)
    expect(actual.bootstrap).toBeNull()
  }
})

test("a missing bootstrap helper does not prevent Codex or terminal cleanup", () => {
  const actual = runPTY("linger", ["resume", "--yolo", "thread-id"], { missingHelper: true })
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.bootstrap).toBeNull()
  expect(actual.privateOutput).toBe(false)
})

test("a bootstrap still running when Codex exits is cancelled and reaped", () => {
  const actual = runPTY("bootstrap", ["resume", "thread-id"], { hangingHelper: true })
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.bootstrap).not.toBeNull()
  expect(actual.bootstrapDead).toBe(true)
})

test("noninteractive commands and remote clients pass through without terminal control or extra options", () => {
  for (const args of [["app-server", "--stdio"], ["exec", "hello"], ["--version"], ["--remote", "unix://socket", "resume", "id"], ["resume", "id", "--remote=unix://socket"], ["resume", "--help"], ["-C", "/some path", "archive", "id"]]) {
    const f = fixture()
    const result = spawnSync(f.launcher, args, { env: { ...f.env, TRACKER_TEST_MODE: "passthrough" }, encoding: "utf8" })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("native output\n")
    expect(JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8"))).toEqual(args)
    expect(existsSync(f.env.TRACKER_TEST_BOOTSTRAP)).toBe(false)
    expect(existsSync(f.env.TRACKER_TEST_EXIT)).toBe(false)
  }
})

test("resume without a terminal passes through without a bootstrap process", () => {
  const f = fixture()
  const result = spawnSync(f.launcher, ["resume", "thread-id"], { env: { ...f.env, TRACKER_TEST_MODE: "passthrough" }, encoding: "utf8" })
  expect(result.status).toBe(0)
  expect(result.stdout).toBe("native output\n")
  expect(existsSync(f.env.TRACKER_TEST_BOOTSTRAP)).toBe(false)
  expect(existsSync(f.env.TRACKER_TEST_EXIT)).toBe(false)
  expect(JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8"))).toEqual(["-c", "tui.disable_paste_burst=true", "--no-daemon", "resume", "thread-id"])
})

test("archived exit prints the conversation in its Codex identity color after restoring the screen", () => {
  const actual = runPTY("archive-title", ["--yolo"])
  const color = codexThreadColor("00000000-0000-0000-0000-000000000001")
  const title = `\x1b[${color}mTítulo de prueba\x1b[0m`
  expect(actual.result).toEqual({ exact: true, status: 143, childDead: true, cleanup: true })
  expect(actual.output).toContain(`\x1b[38;2;170;170;170mAuto-archived.\x1b[0m\r\nco resume \x1b[${color}m00000000-0000-0000-0000-000000000001\x1b[0m\r\n${title}`)
  expect(actual.output.indexOf(title)).toBeGreaterThan(actual.output.lastIndexOf("\x1b[?1049l"))
  expect(actual.finish).toBeNull()
})

test("a local Qwen exit offers the local resume alias", () => {
  for (const model of ["qwen3:14b", "qwen3-loc:14b"]) {
    const actual = runPTY("archive-title", ["--yolo", "--oss", "--local-provider", "ollama", "--model", model])
    expect(actual.output).toContain("loc resume ")
    expect(actual.output).not.toContain("co resume ")
  }
})

test("manual archive prints Archived in the same gray and respects NO_COLOR", () => {
  const actual = runPTY("archive-title-manual", ["--yolo"])
  expect(actual.output).toContain("\x1b[38;2;170;170;170mArchived.\x1b[0m\r\nco resume ")
  expect(actual.output).not.toContain("Auto-archived.")
  const plain = runPTY("archive-title-manual", ["--yolo"], { noColor: true })
  expect(plain.output).toContain("Archived.\r\nco resume ")
  expect(plain.output).not.toContain("\x1b[38;2;170;170;170m")
})

test("exit title ignores foreign process state and strips terminal controls from titles", () => {
  expect(runPTY("archive-title-foreign", ["--yolo"]).output).not.toContain("co resume ")
  const actual = runPTY("archive-title-unsafe", ["--yolo"])
  expect(actual.output).toContain("Título inyectado")
  expect(actual.output).not.toContain("\x1b[31m")
  expect(actual.output).not.toContain("\x1b]0;evil")
  const plain = runPTY("archive-title", ["--yolo"], { noColor: true })
  expect(plain.output).toContain("Auto-archived.\r\nco resume 00000000-0000-0000-0000-000000000001\r\nTítulo de prueba")
  expect(plain.output).not.toContain("\x1b[38;2;")
})

test("normal exit replaces native usage and resume text with the colored ID and title", () => {
  const actual = runPTY("normal-title", ["--yolo"])
  const color = codexThreadColor("00000000-0000-0000-0000-000000000001")
  expect(actual.output).toContain(`co resume \x1b[${color}m00000000-0000-0000-0000-000000000001\x1b[0m\r\n\x1b[${color}mTítulo de prueba\x1b[0m`)
  for (const text of ["Token usage:", "To continue this session", "Or run codex", "Auto-archived.", "Conversación:"]) {
    expect(actual.output).not.toContain(text)
  }
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
})

test("Kitty resume links wrap only the command and preserve its displayed identity colors", () => {
  const id = "00000000-0000-0000-0000-000000000001"
  const color = codexThreadColor(id)
  const start = `\x1b]8;;codex-session:///${id}\x1b\\`
  const end = "\x1b]8;;\x1b\\"
  for (const mode of ["normal-title", "archive-title"]) {
    const actual = runPTY(mode, ["--yolo"], { kittyLinks: true })
    expect(actual.output).toContain(`${start}co resume \x1b[${color}m${id}\x1b[0m${end}\r\n\x1b[${color}mTítulo de prueba\x1b[0m`)
    expect(actual.output).not.toContain("To continue this session")
  }
  expect(runPTY("normal-title", ["--yolo"]).output).not.toContain("\x1b]8;;")
  const plain = runPTY("normal-title", ["--yolo"], { kittyLinks: true, noColor: true })
  expect(plain.output).toContain(`${start}co resume ${id}${end}\r\nTítulo de prueba`)
})

test("output relay propagates window size and terminal replies remain on native stdin", () => {
  expect(runPTY("resize", ["--yolo"]).result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
})

test("unrecognized native exit text and failed tracking retain the original resume hint", () => {
  const warning = runPTY("normal-title-warning", ["--yolo"])
  expect(warning.output).toContain("Unexpected diagnostic")
  expect(warning.output).toContain("To continue this session")
  const failed = runPTY("normal-title", ["--yolo"], { failingExitHelper: true })
  expect(failed.output).toContain("To continue this session")
  expect(failed.output).not.toContain("co resume ")
})

test("footer recognition is independent of read boundaries and never strips active UI text", () => {
  const result = spawnSync("python3", ["-c", `
import runpy,sys
Filter=runpy.run_path(sys.argv[1])['ExitOutput']
footer=b'Token usage: total=42 input=40 output=2\\nTo continue this session, run:\\n  codex resume abc-123\\nOr run codex resume and select Title.\\n'
end=b'\\x1b[?2004l'
for n in range(1,len(footer)+len(end)):
    chunks=[];f=Filter(chunks.append);data=end+footer
    for i in range(0,len(data),n): f.feed(data[i:i+n])
    f.finish(True)
    assert b''.join(chunks)==end
for data,replace in [(footer,True),(end+footer,False),(end+footer+b'unknown warning\\n',True),
                     (end+footer+b'\\x1b[?2004hactive UI',True), (end+footer+b'x'*70000,True)]:
    chunks=[];f=Filter(chunks.append);f.feed(data);f.finish(replace)
    assert b''.join(chunks)==data
chunks=[];f=Filter(chunks.append);f.feed(end+b'editor or shell output\\n')
assert b''.join(chunks)==end+b'editor or shell output\\n'
` , launcher], { encoding: "utf8" })
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
})

test("Codex wrapper kills a client that ignores the shutdown signal instead of waiting forever", () => {
  const actual = runPTY("ignore-signal")
  expect(actual.result.childDead).toBe(true)
  expect(actual.result.cleanup).toBe(true)
  expect(actual.finish).toBe(null)
})
