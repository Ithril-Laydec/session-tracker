import { test, expect } from "bun:test"
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { spawnSync } from "node:child_process"

test("Claude installer preserves existing hooks/settings, backs up once and is idempotent", async () => {
  const home = await mkdtemp(join(tmpdir(), "claude-install-")),
    config = join(home, "claude")
  try {
    await mkdir(config)
    const original = {
      theme: "dark",
      hooks: {
        Stop: [
          {
            matcher: "*",
            hooks: [{ type: "command", command: "echo existing" }],
          },
        ],
      },
    }
    await writeFile(join(config, "settings.json"), JSON.stringify(original))
    for (let i = 0; i < 2; i++) {
      const result = spawnSync(
        "python3",
        [join(import.meta.dir, "../scripts/install-claude.py")],
        {
          env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: config },
          encoding: "utf8",
        },
      )
      expect(result.status).toBe(0)
    }
    const settings = JSON.parse(
      await readFile(join(config, "settings.json"), "utf8"),
    )
    expect(settings.theme).toBe("dark")
    expect(settings.hooks.PreCompact).toBeDefined()
    expect(settings.hooks.CwdChanged[0].hooks[0].command).toContain("bin/claude-hook.ts")
    expect(settings.hooks.SubagentStart[0].hooks[0].async).toBeUndefined()
    expect(settings.hooks.SubagentStop[0].hooks[0].command).toContain("bin/claude-hook.ts")
    const hooks = settings.hooks.Stop.flatMap((group: any) => group.hooks)
    expect(hooks).toHaveLength(2)
    expect(hooks[0].command).toBe("echo existing")
    expect(hooks[1].command).toContain("bin/claude-hook.ts")
    expect(hooks[1].async).toBe(true)
    expect(settings.hooks.UserPromptSubmit[0].hooks[0].async).toBeUndefined()
    expect(
      JSON.parse(
        await readFile(
          join(config, "settings.json.before-session-tracker"),
          "utf8",
        ),
      ),
    ).toEqual(original)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("Claude installer retires its PermissionRequest hook so EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS stays effective", async () => {
  const home = await mkdtemp(join(tmpdir(), "claude-install-")),
    config = join(home, "claude")
  try {
    await mkdir(config)
    const tracker = `/home/u/.bun/bin/bun ${join(import.meta.dir, "claude-hook.ts")}`
    await writeFile(
      join(config, "settings.json"),
      JSON.stringify({
        hooks: {
          PermissionRequest: [
            { matcher: "*", hooks: [{ type: "command", command: tracker, timeout: 5 }] },
            { matcher: "Bash", hooks: [{ type: "command", command: "echo foreign" }] },
          ],
        },
      }),
    )
    const result = spawnSync(
      "python3",
      [join(import.meta.dir, "../scripts/install-claude.py")],
      { env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: config }, encoding: "utf8" },
    )
    expect(result.status).toBe(0)
    const settings = JSON.parse(await readFile(join(config, "settings.json"), "utf8"))
    expect(settings.hooks.PermissionRequest).toEqual([
      { matcher: "Bash", hooks: [{ type: "command", command: "echo foreign" }] },
    ])
    expect(settings.hooks.Notification[0].hooks[0].command).toContain("bin/claude-hook.ts")
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("Claude installer drops an emptied PermissionRequest event entirely", async () => {
  const home = await mkdtemp(join(tmpdir(), "claude-install-")),
    config = join(home, "claude")
  try {
    await mkdir(config)
    const tracker = `/home/u/.bun/bin/bun ${join(import.meta.dir, "claude-hook.ts")}`
    await writeFile(
      join(config, "settings.json"),
      JSON.stringify({
        hooks: { PermissionRequest: [{ matcher: "*", hooks: [{ type: "command", command: tracker }] }] },
      }),
    )
    const result = spawnSync(
      "python3",
      [join(import.meta.dir, "../scripts/install-claude.py")],
      { env: { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: config }, encoding: "utf8" },
    )
    expect(result.status).toBe(0)
    const settings = JSON.parse(await readFile(join(config, "settings.json"), "utf8"))
    expect(settings.hooks.PermissionRequest).toBeUndefined()
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

test("shared archive/stash/keep commands terminate only their verified temporary Claude ancestor", async () => {
  const { copyFile, chmod } = await import("node:fs/promises")
  const { listClaudeEntries } = await import("../lib/claude/store")
  for (const command of ["archive", "stash", "keep"] as const) {
    const home = await mkdtemp(join(tmpdir(), "claude-command-process-"))
    try {
      const executable = join(home, "claude"),
        script = join(home, "driver.sh"),
        store = join(home, "tracker.sqlite")
      await copyFile("/bin/bash", executable)
      await chmod(executable, 0o700)
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
      const input = JSON.stringify({
        session_id: "fixture-session",
        cwd: home,
        hook_event_name: "SessionStart",
      })
      await writeFile(
        script,
        `set -eu\nprintf '%s' ${quote(input)} | ${quote(process.execPath)} ${quote(join(import.meta.dir, "claude-hook.ts"))}\n${quote(join(import.meta.dir, command))}\nexit 99\n`,
      )
      const result = spawnSync(executable, [script], {
        env: {
          ...process.env,
          HOME: home,
          CLAUDE_CONFIG_DIR: join(home, "config"),
          CLAUDE_TRACKER_STORE: store,
          XDG_RUNTIME_DIR: home,
        },
        encoding: "utf8",
        timeout: 10000,
      })
      expect(result.signal).toBe("SIGTERM")
      const row = listClaudeEntries(store)[0]!
      expect(row.terminal).toBe(command === "keep" ? "open" : "closed")
      expect(row.lifecycle).toBe(
        command === "archive"
          ? "archived"
          : command === "stash"
            ? "stashed"
            : "open",
      )
      expect(() => process.kill(process.pid, 0)).not.toThrow()
    } finally {
      await rm(home, { recursive: true, force: true })
    }
  }
})
