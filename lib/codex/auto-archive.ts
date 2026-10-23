import { isDeepStrictEqual } from "node:util"
import { withFileLock } from "../file-lock"
import type { RootCatalogRow } from "../catalog"
import { getCodexRootSession } from "./catalog"
import { defaultCodexDatabasePath } from "./paths"
import { bindingAlive, findCodexBinding, readRuntime, runtimeDirectory, runtimePaths, writeRuntime, type CodexBinding } from "./runtime"

interface AutoArchivePorts {
  binding(): Promise<CodexBinding | undefined>
  alive(binding: CodexBinding): Promise<boolean>
  root(database: string, sessionID: string): RootCatalogRow | undefined
}
const defaultPorts: AutoArchivePorts = { binding: findCodexBinding, alive: bindingAlive, root: getCodexRootSession }

/** Arm only the current root turn; the Stop hook owns the durable write. */
export async function requestAutoArchive(options: {
  env?: NodeJS.ProcessEnv
  ports?: AutoArchivePorts
} = {}): Promise<void> {
  const env = options.env ?? process.env
  const id = env.CODEX_THREAD_ID
  if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error("Auto-archive requiere una conversación Codex local")
  const ports = options.ports ?? defaultPorts
  const binding = await ports.binding()
  if (!binding) throw new Error("No se ha encontrado la TUI local de Codex")
  const paths = runtimePaths(runtimeDirectory(env), binding)
  await withFileLock(paths.lock, async () => {
    const current = await readRuntime(paths.state)
    const root = ports.root(defaultCodexDatabasePath(env), id)
    if (!root || root.sessionID !== id || root.client !== "codex" || root.degraded
      || !current || current.sessionID !== id || !isDeepStrictEqual(current.binding, binding)
      || !current.opened || current.ended || current.closedExplicitly || current.exitIntent
      || !current.turnID || current.activity !== "working" || current.pendingQuestions?.length
      || !await ports.alive(binding)) {
      throw new Error("Auto-archive requiere el turno activo de una conversación principal verificada, sin preguntas pendientes")
    }
    await writeRuntime(paths.state, { ...current, autoArchiveTurnID: current.turnID })
  })
}
