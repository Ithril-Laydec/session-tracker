#!/usr/bin/env bun
import { requestAutoArchive } from "../lib/codex/auto-archive"

if (import.meta.main) {
  try {
    if (process.argv.length !== 2) throw new Error("Auto-archive no acepta argumentos")
    await requestAutoArchive()
    process.stdout.write("Petición registrada para el Stop del turno actual.\n")
  } catch (error) {
    process.stderr.write(`Session tracker: ${error instanceof Error ? error.message : "No se pudo solicitar el archivado"}\n`)
    process.exitCode = 1
  }
}
