#!/usr/bin/env bun
import { claudeBindingMatcher, commandClaude } from "../lib/claude/hooks"
import { closeCodexConversation } from "../lib/codex/commands"
import { codexBindingMatcher } from "../lib/codex/runtime"
import { findRegisteredBinding } from "../lib/process-binding"
import { runExitCommand } from "../lib/exit-command"
import type { ExitIntent } from "../lib/lifecycle"

const clients = [
  { client: "claude" as const, matcher: claudeBindingMatcher },
  { client: "codex" as const, matcher: codexBindingMatcher },
]
export interface TrackerCommandPorts {
  detect(): Promise<"claude" | "codex" | undefined>
  claude(intent: ExitIntent): Promise<boolean>
  codex(intent: ExitIntent): Promise<void>
}
const defaultPorts: TrackerCommandPorts = {
  detect: async () => (await findRegisteredBinding(clients))?.client,
  claude: commandClaude,
  codex: closeCodexConversation,
}
export function runTrackerCommand(
  args: string[],
  options: {
    ports?: TrackerCommandPorts
    error?: (message: string) => void
  } = {},
): Promise<number> {
  const ports = options.ports ?? defaultPorts
  return runExitCommand(args, {
    usage: "Uso dentro de una conversación: archive, stash o keep",
    error: options.error,
    async close(intent) {
      const client = await ports.detect()
      if (!client)
        throw new Error(
          "No se ha encontrado una conversación local de Claude o Codex",
        )
      if (client === "claude") return ports.claude(intent)
      await ports.codex(intent)
    },
  })
}
if (import.meta.main)
  process.exitCode = await runTrackerCommand(process.argv.slice(2))
