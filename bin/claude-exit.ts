#!/usr/bin/env bun
import { appendFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { finishClaudeTerminal } from "../lib/claude/exit"

export async function runClaudeExit(args: string[], options: {
  finish?: typeof finishClaudeTerminal
  env?: NodeJS.ProcessEnv
} = {}): Promise<number> {
  const [pid, startTicks, bootID, extra] = args
  if (extra !== undefined || !/^\d+$/.test(pid ?? "") || !/^\d+$/.test(startTicks ?? "")
    || !/^[a-zA-Z0-9-]{1,128}$/.test(bootID ?? "") || !Number.isSafeInteger(Number(pid)) || Number(pid) <= 1) return 1
  try {
    await (options.finish ?? finishClaudeTerminal)({ pid: Number(pid), startTicks: startTicks!, bootID: bootID!, env: options.env })
    return 0
  } catch {
    const runtime = (options.env ?? process.env).XDG_RUNTIME_DIR
    if (runtime) {
      const directory = join(runtime, "opencode-session-tracker-v2")
      await mkdir(directory, { recursive: true, mode: 0o700 }).catch(() => {})
      await appendFile(join(directory, "claude-errors.log"), `${new Date().toISOString()} Clean-exit state update failed\n`,
        { mode: 0o600 }).catch(() => {})
    }
    return 1
  }
}

if (import.meta.main) process.exitCode = await runClaudeExit(process.argv.slice(2))
