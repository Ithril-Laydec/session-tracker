#!/usr/bin/env bun
import { closeCodexConversation } from "../lib/codex/commands"

export async function runCodexCommand(args: string[], error = (value: string) => process.stderr.write(value)): Promise<number> {
  try {
    if (args.length !== 1 || (args[0] !== "archived" && args[0] !== "stashed" && args[0] !== "keep")) {
      throw new Error("Uso dentro de Codex: !archive, !stash o !keep")
    }
    await closeCodexConversation(args[0])
    return 0
  } catch (failure) {
    error(`Session tracker: ${failure instanceof Error ? failure.message : "No se pudo guardar el estado"}\n`)
    return 1
  }
}
if (import.meta.main) process.exitCode = await runCodexCommand(process.argv.slice(2))
