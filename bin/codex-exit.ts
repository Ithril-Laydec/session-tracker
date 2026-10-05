#!/usr/bin/env bun
import { appendFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { finishCodexTerminal } from "../lib/codex/exit"

export async function runCodexExit(args: string[], options: {
  finish?: typeof finishCodexTerminal
  env?: NodeJS.ProcessEnv
} = {}): Promise<number> {
  const [pid, startTicks, bootID, extra] = args
  if (extra !== undefined || !/^\d+$/.test(pid ?? "") || !/^\d+$/.test(startTicks ?? "")
    || !/^[a-zA-Z0-9-]{1,128}$/.test(bootID ?? "") || !Number.isSafeInteger(Number(pid)) || Number(pid) <= 1) return 1
  try {
    await (options.finish ?? finishCodexTerminal)({ pid: Number(pid), startTicks: startTicks!, bootID: bootID!, env: options.env })
    return 0
  } catch {
    // Never print into the terminal or retain session IDs, paths, or hook contents.
    const runtime = (options.env ?? process.env).XDG_RUNTIME_DIR
    if (runtime) {
      const directory = join(runtime, "opencode-session-tracker-v2")
      await mkdir(directory, { recursive: true, mode: 0o700 }).catch(() => {})
      await appendFile(join(directory, "codex-hook.log"), `${new Date().toISOString()} Clean-exit state update failed\n`,
        { mode: 0o600 }).catch(() => {})
    }
    return 1
  }
}

if (import.meta.main) process.exitCode = await runCodexExit(process.argv.slice(2))
