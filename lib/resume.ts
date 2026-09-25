import { clientOf, type SessionRef } from "./client"
import { realpathSync } from "node:fs"
import { resolve } from "node:path"
import { defaultCodexDatabasePath } from "./codex/paths"

/** Literal argv shared by consumers; cwd and client environment belong to the launcher. */
export function resumeCommand(reference: SessionRef): string[] {
  if (!/^[a-zA-Z0-9_-]+$/.test(reference.sessionID)) throw new Error("Identificador de conversación no válido")
  return clientOf(reference) === "codex" ? ["codex-tracked", "resume", "--yolo", reference.sessionID]
    : ["op", "--session", reference.sessionID]
}

/** An alternate catalog must never silently resume a same-named thread in another DB. */
export function assertCodexResumeDatabase(databasePath: string, env = process.env): void {
  const canonical = (path: string) => { try { return realpathSync.native(path) } catch { return resolve(path) } }
  if (canonical(databasePath) !== canonical(defaultCodexDatabasePath(env))) {
    throw new Error("La base indicada con --codex-db sólo admite consultas: configura CODEX_SQLITE_HOME para abrir sus conversaciones")
  }
}
