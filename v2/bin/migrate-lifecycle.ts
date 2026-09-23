#!/usr/bin/env bun
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { migrateLifecycle } from "../lib/migrate-lifecycle"
import { defaultDatabasePath } from "../lib/paths"
import { notifyCatalogChange } from "../lib/catalog-events"

const help = `Migración única de organización desde el st antiguo a OpenCode.
Uso: bun bin/migrate-lifecycle.ts [--apply] [--db RUTA] [--source RUTA]
Sin --apply sólo muestra el plan; no escribe ni crea copias.
open/reopen → open; closed → archived; stash → stashed.
Incluye todas las conversaciones principales y perfiles que existan en ambas bases.
Sólo cambia organización; conserva terminal, prioridades, fechas e historial.
--apply guarda previamente una copia privada de los metadatos modificados junto a la DB.
La fuente es session-reconciler.db (intent_session), no session-tracker.db.
`

export async function main(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) { process.stdout.write(help); return }
  let databasePath = defaultDatabasePath()
  let sourcePath = process.env.SESSION_RECONCILER_DATA_PATH
    ?? join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "opencode/session-reconciler.db")
  let apply = false
  for (let index = 0; index < args.length; index++) {
    const argument = args[index]
    if (argument === "--apply") apply = true
    else if (argument === "--db" || argument === "--source") {
      const value = args[++index]
      if (!value || value.startsWith("--")) throw new Error(`Falta una ruta después de ${argument}`)
      if (argument === "--db") databasePath = resolve(value)
      else sourcePath = resolve(value)
    } else throw new Error(`Argumento desconocido: ${argument}`)
  }
  const report = migrateLifecycle({ databasePath, sourcePath, apply })
  process.stdout.write(JSON.stringify({ mode: apply ? "applied" : "preview", ...report }, null, 2) + "\n")
  if (apply && report.changed) {
    const runtime = process.env.XDG_RUNTIME_DIR
    await notifyCatalogChange(runtime ? join(runtime, "opencode-session-tracker-v2") : undefined)
  }
}

if (import.meta.main) main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`migrate-lifecycle: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
