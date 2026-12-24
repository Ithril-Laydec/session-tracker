import { defaultClaudeStorePath } from "./claude/paths"
import { clientOf, type SessionRef } from "./client"
import type { RootCatalogRow } from "./catalog"
import { realpathSync, statSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { defaultCodexDatabasePath } from "./codex/paths"

/** Literal argv shared by consumers; cwd and client environment belong to the launcher. */
export function resumeCommand(reference: SessionRef & Partial<Pick<RootCatalogRow, "localProvider" | "localModel">> & { attach?: string; fork?: { name?: string }; prompt?: string }): string[] {
  if (!/^[a-zA-Z0-9_-]+$/.test(reference.sessionID)) throw new Error("Identificador de conversación no válido")
  if (clientOf(reference) === "claude" && reference.attach !== undefined) {
    if (!/^[a-zA-Z0-9_-]+$/.test(reference.attach)) throw new Error("Identificador de sesión en segundo plano no válido")
    return ["claude-tracked", "attach", reference.attach]
  }
  if (clientOf(reference) === "claude" && reference.fork) {
    const name = reference.fork.name ? ["--name", reference.fork.name] : []
    return ["claude-tracked", "--dangerously-skip-permissions", "--resume", reference.sessionID, "--fork-session", ...name]
  }
  if (clientOf(reference) === "claude") return ["claude-tracked", "--dangerously-skip-permissions", "--resume", reference.sessionID,
    // After "--", Claude sends it as the next message as soon as the conversation opens.
    ...(reference.prompt ? ["--", reference.prompt] : [])]
  if (clientOf(reference) !== "codex") return ["op", "--session", reference.sessionID]
  if (reference.localProvider) {
    if (!reference.localModel || !/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]*$/.test(reference.localModel)) {
      throw new Error("La conversación local no tiene un modelo válido")
    }
    return ["codex-tracked", "--oss", "--local-provider", reference.localProvider, "--model", reference.localModel,
      "resume", "--yolo", reference.sessionID]
  }
  return ["codex-tracked", "resume", "--yolo", reference.sessionID]
}

const isDirectory = (path: string) => { try { return statSync(path).isDirectory() } catch { return false } }

/** Removed worktrees must not strand a conversation: resume from the closest directory that still exists. */
export function resumeDirectory(directory: string, exists: (path: string) => boolean = isDirectory): string {
  let current = resolve(directory)
  while (!exists(current) && dirname(current) !== current) current = dirname(current)
  return current
}

/** An alternate catalog must never silently resume a same-named thread in another DB. */
export function assertCodexResumeDatabase(databasePath: string, env = process.env): void {
  const canonical = (path: string) => { try { return realpathSync.native(path) } catch { return resolve(path) } }
  if (canonical(databasePath) !== canonical(defaultCodexDatabasePath(env))) {
    throw new Error("La base indicada con --codex-db sólo admite consultas: configura CODEX_SQLITE_HOME para abrir sus conversaciones")
  }
}

/** Alternate Claude metadata must never resume into a different configured home. */
export function assertClaudeResumeStore(storePath: string, env = process.env): void {
  const canonical = (path: string) => { try { return realpathSync.native(path) } catch { return resolve(path) } }
  if (canonical(storePath) !== canonical(defaultClaudeStorePath(env))) throw new Error("El catálogo Claude alternativo sólo admite consultas: configura CLAUDE_CONFIG_DIR y CLAUDE_TRACKER_STORE para abrir sus conversaciones")
}
