#!/usr/bin/env bun
import { appendFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { bootstrapCodexResume } from "../lib/codex/bootstrap"

if (import.meta.main) {
  const [pid, startTicks, extra] = process.argv.slice(2)
  if (extra === undefined && /^\d+$/.test(pid ?? "") && /^\d+$/.test(startTicks ?? "")
    && Number.isSafeInteger(Number(pid)) && Number(pid) > 1) {
    try {
      await bootstrapCodexResume({ pid: Number(pid), startTicks: startTicks!, parentPID: process.ppid })
    } catch (error) {
      // This observer must never print into the foreground TUI or expose prompts.
      const runtime = process.env.XDG_RUNTIME_DIR
      if (runtime) {
        const directory = join(runtime, "opencode-session-tracker-v2")
        await mkdir(directory, { recursive: true, mode: 0o700 }).catch(() => {})
        await appendFile(join(directory, "codex-hook.log"),
          `${new Date().toISOString()} Bootstrap: ${error instanceof Error ? error.message : "Observer failed"}\n`,
          { mode: 0o600 }).catch(() => {})
      }
    }
  }
}
