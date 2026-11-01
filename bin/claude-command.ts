#!/usr/bin/env bun
import { commandClaude } from "../lib/claude/hooks"
import { runExitCommand } from "../lib/exit-command"

export function runClaudeCommand(args: string[]): Promise<number> {
  return runExitCommand(args, {
    close: commandClaude,
    usage: "Uso dentro de Claude: /archive, /stash o /keep",
    unboundCode: 2,
  })
}
if (import.meta.main)
  process.exitCode = await runClaudeCommand(process.argv.slice(2))
