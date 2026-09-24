#!/usr/bin/env bun
import { join } from "node:path"
import { defaultDatabasePath } from "../lib/paths"
import { jumpCandidate, type JumpCandidate } from "../lib/jump"

export async function runJump(args: string[], options: {
  env?: NodeJS.ProcessEnv
  select?: typeof jumpCandidate
  write?: (text: string) => void
  error?: (text: string) => void
} = {}): Promise<number> {
  const env = options.env ?? process.env
  const write = options.write ?? ((text) => process.stdout.write(text))
  const error = options.error ?? ((text) => process.stderr.write(text))
  try {
    let databasePath: string | undefined
    let runtimeDirectory: string | undefined
    for (let index = 0; index < args.length; index++) {
      const argument = args[index]
      if (argument === "--help" || argument === "-h") {
        write("Usage: jump.ts [--database PATH] [--runtime-dir PATH]\nPrint the next live Mod+p target as JSON. Exit 3 when no target is available.\n")
        return 0
      }
      if (argument !== "--database" && argument !== "--runtime-dir") throw new Error(`Unknown option: ${argument}`)
      const value = args[++index]
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${argument}`)
      if (argument === "--database") databasePath = value
      else runtimeDirectory = value
    }
    if (!runtimeDirectory) {
      if (!env.XDG_RUNTIME_DIR) throw new Error("XDG_RUNTIME_DIR is unavailable")
      runtimeDirectory = join(env.XDG_RUNTIME_DIR, "opencode-session-tracker-v2")
    }
    const candidate: JumpCandidate | undefined = await (options.select ?? jumpCandidate)({
      databasePath: databasePath ?? defaultDatabasePath(env), runtimeDirectory,
    })
    if (!candidate) return 3
    write(`${JSON.stringify(candidate)}\n`)
    return 0
  } catch (failure) {
    error(`oc-jump-next: ${failure instanceof Error ? failure.message : String(failure)}\n`)
    return 1
  }
}

if (import.meta.main) process.exitCode = await runJump(process.argv.slice(2))
