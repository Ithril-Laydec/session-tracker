import { afterEach, describe, expect, test } from "bun:test"
import { chmod, mkdir, mkdtemp, readdir, rename, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const wrapper = join(import.meta.dir, "st")
const temporary: string[] = []

afterEach(async () => {
  await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true })))
})

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "st-v2-wrapper-"))
  temporary.push(root)
  const bin = join(root, "bin")
  const project = join(root, "project")
  const runtime = join(root, "tmp")
  await Promise.all([mkdir(bin), mkdir(project), mkdir(runtime)])
  const argsLog = join(root, "args")
  const launchLog = join(root, "launch")
  const launcher = join(bin, "mock-launcher")
  const mockBun = join(bin, "bun")
  await writeFile(mockBun, `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\0' "$@" > "$ST_TEST_ARGS_LOG"
[[ "$2" == --launch-file ]]
[[ "$3" == "$TMPDIR"/st-launch.* ]]
[[ "$(stat -c '%a' "$3")" == 600 ]]
if [[ "\${ST_TEST_RAW:-}" == yes ]]; then stty raw -echo; fi
printf '%s' "$ST_TEST_DATA" | base64 --decode > "$3"
exit "\${ST_TEST_CLI_STATUS:-0}"
`)
  await writeFile(launcher, `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\0' "$PWD" "$OC_PROFILE" "$OPENCODE_CONFIG_DIR" "$@" > "$ST_TEST_LAUNCH_LOG"
if [[ "\${ST_TEST_WAIT:-}" == yes ]]; then
  trap 'exit 143' TERM
  while true; do sleep 0.05; done
fi
exit "\${ST_TEST_LAUNCHER_STATUS:-0}"
`)
  await Promise.all([chmod(mockBun, 0o755), chmod(launcher, 0o755)])
  const environment = (data: string, overrides: Record<string, string> = {}) => ({
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    TMPDIR: runtime,
    ST_TEST_ARGS_LOG: argsLog,
    ST_TEST_LAUNCH_LOG: launchLog,
    ST_TEST_DATA: Buffer.from(data).toString("base64"),
    SESSION_TRACKER_LAUNCHER: launcher,
    OC_PROFILE: "gentle-ai",
    OPENCODE_CONFIG_DIR: "/old/profile",
    ...overrides,
  })
  const spawn = (data = "", args: string[] = [], overrides: Record<string, string> = {}, command = wrapper) =>
    Bun.spawn({ cmd: ["bash", command, ...args], cwd: root, env: environment(data, overrides), stdin: "ignore", stdout: "pipe", stderr: "pipe" })
  const result = async (child: ReturnType<typeof spawn>) => {
    const [exitCode, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    const contents = async (path: string) => await Bun.file(path).exists() ? await Bun.file(path).text() : ""
    return { exitCode, stdout, stderr, args: (await contents(argsLog)).split("\0").slice(0, -1), launch: (await contents(launchLog)).split("\0").slice(0, -1), leftovers: await readdir(runtime) }
  }
  return { root, bin, project, runtime, argsLog, launchLog, launcher, mockBun, environment, spawn, result }
}

async function isolatedPath(bin: string) {
  for (const name of ["bash", "realpath", "mktemp", "stat", "base64", "tail", "od", "tr", "unlink", "stty"]) {
    const command = Bun.which(name)
    if (!command) throw new Error(`Missing test utility: ${name}`)
    await symlink(command, join(bin, name))
  }
}

describe("st shell handoff", () => {
  test("noninteractive list and help preserve arguments and need no controlling TTY", async () => {
    const f = await fixture()
    for (const args of [["--list", "--all"], ["--help"]]) {
      const output = await f.result(f.spawn("", args))
      expect(output.exitCode).toBe(0)
      expect(output.args[0]).toBe(join(import.meta.dir, "st.ts"))
      expect(output.args.slice(3)).toEqual(args)
      expect(output.launch).toEqual([])
      expect(output.leftovers).toEqual([])
      expect(output.stdout).toBe("")
    }
  })

  test("resolves a ~/.local/bin style symlink to the real CLI", async () => {
    const f = await fixture()
    const linked = join(f.bin, "st")
    await symlink(wrapper, linked)
    const output = await f.result(f.spawn("", ["--help"], {}, linked))
    expect(output.exitCode).toBe(0)
    expect(output.args[0]).toBe(join(import.meta.dir, "st.ts"))
  })

  test("preserves newlines, spaces and shell metacharacters in cwd and forces personal profile", async () => {
    const f = await fixture()
    const project = join(f.root, "project with spaces\n$(touch SENTINEL)`touch SENTINEL`;quoted'")
    await mkdir(project)
    const output = await f.result(f.spawn(`ses_safe-123\0${project}\0`))
    expect(output.exitCode).toBe(0)
    expect(output.launch).toEqual([project, "personal", join(import.meta.dir, "../../../../ai/opencode-personal"), "--session", "ses_safe-123"])
    expect(await Bun.file(join(f.root, "SENTINEL")).exists()).toBe(false)
    expect(await Bun.file(join(project, "SENTINEL")).exists()).toBe(false)
    expect(output.stdout).not.toContain("\x1b]7")
    expect(output.leftovers).toEqual([])
  })

  test("a failed CLI never launches a session and preserves its exit status", async () => {
    const f = await fixture()
    const output = await f.result(f.spawn(`ses_123\0${f.project}\0`, [], { ST_TEST_CLI_STATUS: "7" }))
    expect(output.exitCode).toBe(7)
    expect(output.launch).toEqual([])
    expect(output.leftovers).toEqual([])
  })

  test("preserves a failed launcher's status and removes its private temporary file", async () => {
    const f = await fixture()
    const output = await f.result(f.spawn(`ses_123\0${f.project}\0`, [], { ST_TEST_LAUNCHER_STATUS: "23" }))
    expect(output.exitCode).toBe(23)
    expect(output.launch.length).toBe(5)
    expect(output.leftovers).toEqual([])
  })

  test("rejects malformed or unsafe handoffs without launching", async () => {
    const f = await fixture()
    for (const data of [
      "ses_123", `ses_123\0${f.project}`, `ses_123\0${f.project}\0extra\0`,
      `\0${f.project}\0`, `ses_$(touch SENTINEL)\0${f.project}\0`,
      "ses_123\0relative/path\0", "ses_123\0/does/not/exist\0", "ses_123\0\0",
      `ses_123\0${f.project}\0\0`,
    ]) {
      const output = await f.result(f.spawn(data))
      expect(output.exitCode).toBe(1)
      expect(output.stderr).toContain("invalid launch data")
      expect(output.launch).toEqual([])
      expect(output.leftovers).toEqual([])
    }
  })

  test("uses op by default with the personal profile", async () => {
    const f = await fixture()
    await symlink(f.launcher, join(f.bin, "op"))
    const output = await f.result(f.spawn(`ses_123\0${f.project}\0`, [], { SESSION_TRACKER_LAUNCHER: "" }))
    expect(output.exitCode).toBe(0)
    expect(output.launch.slice(1)).toEqual(["personal", join(import.meta.dir, "../../../../ai/opencode-personal"), "--session", "ses_123"])
  })

  test("Codex handoff resumes in YOLO mode while preserving its native ID and directory", async () => {
    const f = await fixture()
    const id = "019f0000-1111-7222-8333-123456789abc"
    const output = await f.result(f.spawn(`${id}\0${f.project}\0codex\0`, [], { SESSION_TRACKER_CODEX_LAUNCHER: f.launcher }))
    expect(output.exitCode).toBe(0)
    expect(output.launch).toEqual([f.project, "gentle-ai", "/old/profile", "--no-daemon", "resume", "--yolo", id])
    expect(output.leftovers).toEqual([])
  })

  test("local Codex handoff retains its provider and model", async () => {
    const f = await fixture()
    const id = "019f0000-1111-7222-8333-123456789abc"
    const output = await f.result(f.spawn(`${id}\0${f.project}\0codex\0ollama\0qwen3:14b\0`, [], {
      SESSION_TRACKER_CODEX_LAUNCHER: f.launcher,
    }))
    expect(output.exitCode).toBe(0)
    expect(output.launch.slice(0, 4)).toEqual([f.project, "gentle-ai", "/old/profile", "--no-daemon"])
    expect(output.launch).toContain("--disable")
    expect(output.launch).toContain("remote_plugin")
    expect(output.launch).toContain("mcp_servers.thunderbird={command=\"/bin/true\",enabled=false}")
    expect(output.launch).toContain("model_reasoning_effort=\"none\"")
    expect(output.launch).toContain("model_context_window=16384")
    expect(output.launch).toContain("model_instructions_file=\"/home/ithril/.dotfiles/ai/local-codex/instructions.md\"")
    expect(output.launch.slice(-4)).toEqual(["--model", "qwen3:14b", "resume", id])
    expect(output.leftovers).toEqual([])
  })

  test("local Codex handoff without a model cannot launch", async () => {
    const f = await fixture()
    const output = await f.result(f.spawn(`ses_local\0${f.project}\0codex\0ollama\0\0`, [], {
      SESSION_TRACKER_CODEX_LAUNCHER: f.launcher,
    }))
    expect(output.exitCode).toBe(1)
    expect(output.launch).toEqual([])
  })

  test("Claude handoff attaches a background conversation and resumes any other", async () => {
    const f = await fixture()
    const id = "7d24ff4d-1f09-4d6a-9b73-151ad1159c5e"
    const claude = { SESSION_TRACKER_CLAUDE_LAUNCHER: f.launcher }
    const attached = await f.result(f.spawn(`${id}\0${f.project}\0claude\0\0\0bg7d24ff\0`, [], claude))
    expect(attached.exitCode).toBe(0)
    expect(attached.launch.slice(3)).toEqual(["attach", "bg7d24ff"])
    const resumed = await f.result(f.spawn(`${id}\0${f.project}\0claude\0\0\0`, [], claude))
    expect(resumed.exitCode).toBe(0)
    expect(resumed.launch.slice(3)).toEqual(["--dangerously-skip-permissions", "--resume", id])
    expect(resumed.launch[0]).toBe(f.project)
  })

  test("Claude fork handoff starts a named copy of the conversation", async () => {
    const f = await fixture()
    const id = "7d24ff4d-1f09-4d6a-9b73-151ad1159c5e"
    const claude = { SESSION_TRACKER_CLAUDE_LAUNCHER: f.launcher }
    const named = await f.result(f.spawn(`${id}\0${f.project}\0claude\0\0\0\0Plan (fork)\0`, [], claude))
    expect(named.exitCode).toBe(0)
    expect(named.launch[0]).toBe(f.project)
    expect(named.launch.slice(3)).toEqual(["--dangerously-skip-permissions", "--resume", id, "--fork-session", "--name", "Plan (fork)"])
    const untitled = await f.result(f.spawn(`${id}\0${f.project}\0claude\0\0\0\0\0`, [], claude))
    expect(untitled.exitCode).toBe(0)
    expect(untitled.launch.slice(3)).toEqual(["--dangerously-skip-permissions", "--resume", id, "--fork-session"])
  })

  test("fork data for another client or with a background job cannot launch", async () => {
    const f = await fixture()
    for (const data of [`ses_1\0${f.project}\0codex\0\0\0\0x\0`, `ses_1\0${f.project}\0claude\0\0\0job\0x\0`]) {
      const output = await f.result(f.spawn(data, [], { SESSION_TRACKER_CLAUDE_LAUNCHER: f.launcher, SESSION_TRACKER_CODEX_LAUNCHER: f.launcher }))
      expect(output.exitCode).toBe(1)
      expect(output.launch).toEqual([])
    }
  })

  test("attach data for another client or with an unsafe job cannot launch", async () => {
    const f = await fixture()
    for (const data of [`ses_1\0${f.project}\0codex\0\0\0job\0`, `ses_1\0${f.project}\0claude\0\0\0a b\0`, `ses_1\0${f.project}\0claude\0\0\0\0`]) {
      const output = await f.result(f.spawn(data, [], { SESSION_TRACKER_CLAUDE_LAUNCHER: f.launcher, SESSION_TRACKER_CODEX_LAUNCHER: f.launcher }))
      expect(output.exitCode).toBe(1)
      expect(output.launch).toEqual([])
    }
  })

  test("qualified OpenCode handoff retains the original personal launcher behavior", async () => {
    const f = await fixture()
    const output = await f.result(f.spawn(`ses_123\0${f.project}\0opencode\0`))
    expect(output.exitCode).toBe(0)
    expect(output.launch.slice(-2)).toEqual(["--session", "ses_123"])
    expect(output.launch[1]).toBe("personal")
  })

  test("falls back to opencode with the explicit personal configuration", async () => {
    const f = await fixture()
    await isolatedPath(f.bin)
    await symlink(f.launcher, join(f.bin, "opencode"))
    const output = await f.result(f.spawn(`ses_123\0${f.project}\0`, [], { SESSION_TRACKER_LAUNCHER: "", PATH: f.bin }))
    expect(output.exitCode).toBe(0)
    expect(output.launch.slice(1)).toEqual(["personal", join(import.meta.dir, "../../../../ai/opencode-personal"), "--session", "ses_123"])
  })

  test("finds Bun under HOME when it is absent from PATH", async () => {
    const f = await fixture()
    const home = join(f.root, "home")
    await mkdir(join(home, ".bun/bin"), { recursive: true })
    await rename(f.mockBun, join(home, ".bun/bin/bun"))
    await isolatedPath(f.bin)
    const output = await f.result(f.spawn("", ["--help"], { HOME: home, PATH: f.bin }))
    expect(output.exitCode).toBe(0)
    expect(output.args[0]).toBe(join(import.meta.dir, "st.ts"))
    expect(output.leftovers).toEqual([])
  })

  test("SIGTERM reaches the active launcher and cleans up", async () => {
    const f = await fixture()
    const child = f.spawn(`ses_123\0${f.project}\0`, [], { ST_TEST_WAIT: "yes" })
    const deadline = Date.now() + 2000
    while (!await Bun.file(f.launchLog).exists() && Date.now() < deadline) await Bun.sleep(10)
    expect(await Bun.file(f.launchLog).exists()).toBe(true)
    child.kill("SIGTERM")
    const output = await f.result(child)
    expect(output.exitCode).toBe(143)
    expect(output.leftovers).toEqual([])
  })

  test("restores the exact saved terminal settings even when the CLI fails", async () => {
    const f = await fixture()
    const driver = join(f.root, "tty-driver")
    const terminalLog = join(f.root, "terminal")
    await writeFile(driver, `#!/usr/bin/env bash
before="$(stty -g)"
bash "$ST_TEST_WRAPPER" --list
status=$?
after="$(stty -g)"
printf '%s\\n%s\\n%s\\n' "$before" "$after" "$status" > "$ST_TEST_TERMINAL_LOG"
`)
    await chmod(driver, 0o755)
    const child = Bun.spawn({
      cmd: ["script", "-qec", driver, "/dev/null"], cwd: f.root,
      env: f.environment("", { ST_TEST_RAW: "yes", ST_TEST_CLI_STATUS: "9", ST_TEST_WRAPPER: wrapper, ST_TEST_TERMINAL_LOG: terminalLog }),
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    })
    await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    const [before, after, status] = (await Bun.file(terminalLog).text()).trim().split("\n")
    expect(after).toBe(before)
    expect(status).toBe("9")
    expect(await readdir(f.runtime)).toEqual([])
  })
})
