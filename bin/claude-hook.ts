#!/usr/bin/env bun
import { appendFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { handleClaudeHook } from "../lib/claude/hooks"
try {
  await handleClaudeHook(JSON.parse(await Bun.stdin.text()))
} catch (error) {
  // Never print hook diagnostics into the TUI, nor record input/transcript contents.
  if (process.env.XDG_RUNTIME_DIR) {
    const directory = join(
      process.env.XDG_RUNTIME_DIR,
      "opencode-session-tracker-v2",
    )
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 })
      await appendFile(
        join(directory, "claude-errors.log"),
        `${new Date().toISOString()} Claude hook failed (${error instanceof Error ? error.name : "unknown"})\n`,
        { mode: 0o600 },
      )
    } catch {}
  }
}
