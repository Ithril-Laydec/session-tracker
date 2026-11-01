#!/usr/bin/env bun
import { requestAutoArchive } from "../lib/codex/auto-archive"
import { requestClaudeAutoArchive } from "../lib/claude/auto-archive"
import { codexBindingMatcher } from "../lib/codex/runtime"
import { claudeBindingMatcher } from "../lib/claude/hooks"
import { findRegisteredBinding } from "../lib/process-binding"

export async function requestClientAutoArchive(
  options: {
    detect?: () => Promise<"claude" | "codex" | undefined>
    claude?: () => Promise<void>
    codex?: () => Promise<void>
  } = {},
): Promise<void> {
  const client = await (
    options.detect ??
    (async () =>
      (
        await findRegisteredBinding([
          { client: "claude" as const, matcher: claudeBindingMatcher },
          { client: "codex" as const, matcher: codexBindingMatcher },
        ])
      )?.client)
  )()
  if (client === "claude") return (options.claude ?? requestClaudeAutoArchive)()
  if (client === "codex") return (options.codex ?? requestAutoArchive)()
  throw new Error(
    "Auto-archive requiere una conversación local de Claude Code o Codex",
  )
}
if (import.meta.main) {
  try {
    if (process.argv.length !== 2)
      throw new Error("Auto-archive no acepta argumentos")
    await requestClientAutoArchive()
    process.stdout.write("Petición registrada para el Stop del turno actual.\n")
  } catch (error) {
    process.stderr.write(
      `Session tracker: ${error instanceof Error ? error.message : "No se pudo solicitar el archivado"}\n`,
    )
    process.exitCode = 1
  }
}
