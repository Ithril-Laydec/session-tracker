#!/usr/bin/env bun
import { closeCodexConversation } from "../lib/codex/commands"
import { runExitCommand } from "../lib/exit-command"

export function runCodexCommand(args: string[], error = (value: string) => process.stderr.write(value)): Promise<number> {
  return runExitCommand(args, { close: closeCodexConversation,
    usage: "Uso dentro de Codex: !archive, !stash o !keep", error })
}
if (import.meta.main) process.exitCode = await runCodexCommand(process.argv.slice(2))
