import { spawn } from "node:child_process"
import { unlink } from "node:fs/promises"
import type { RootCatalogRow } from "../catalog"
import { notifyCatalogChange } from "../catalog-events"
import { withFileLock } from "../file-lock"
import type { Lifecycle, StoredTrackerState } from "../model"
import { getCodexRootSession } from "./catalog"
import { codexHome, defaultCodexDatabasePath } from "./paths"
import { updateCodexState } from "./store"
import { bindingAlive, ensureRuntime, findCodexBinding, readRuntime, runtimeDirectory, runtimePaths,
  writeRuntime, type CodexBinding } from "./runtime"

/** pidfd pins the inspected process, so PID reuse cannot close an unrelated terminal. */
async function requestExit(binding: CodexBinding): Promise<void> {
  const script = `import os, signal, sys
pid, expected_ticks, expected_boot = int(sys.argv[1]), sys.argv[2], sys.argv[3]
fd = os.pidfd_open(pid)
try:
    with open('/proc/sys/kernel/random/boot_id') as f: boot = f.read().strip()
    with open('/proc/%d/stat' % pid) as f: raw = f.read()
    ticks = raw[raw.rfind(')')+1:].split()[19]
    if boot != expected_boot or ticks != expected_ticks: raise RuntimeError('Codex process changed')
    signal.pidfd_send_signal(fd, signal.SIGTERM)
finally:
    os.close(fd)
`
  await new Promise<void>((resolve, reject) => {
    const child = spawn("python3", ["-c", script, String(binding.process.pid), binding.process.startTicks, binding.process.bootID], {
      stdio: ["ignore", "ignore", "pipe"],
    })
    // Do not leak shell/transcript output into a command error.
    child.stderr?.resume()
    child.once("error", reject)
    child.once("exit", (code) => code === 0 ? resolve() : reject(new Error("Estado guardado, pero no se pudo cerrar Codex; puedes salir con /exit")))
  })
}

export interface CodexCommandPorts {
  binding(): Promise<CodexBinding | undefined>
  alive(binding: CodexBinding): Promise<boolean>
  root(databasePath: string, id: string): RootCatalogRow | undefined
  save(databasePath: string, home: string, id: string, lifecycle: Lifecycle): Promise<StoredTrackerState>
  exit(binding: CodexBinding): Promise<void>
}
const defaultPorts: CodexCommandPorts = {
  binding: findCodexBinding, alive: bindingAlive, root: getCodexRootSession,
  save: (databasePath, home, sessionID, lifecycle) => updateCodexState({
    databasePath, codexHome: home, sessionID, update: (state) => ({ ...state, lifecycle, terminal: "closed" }),
  }),
  exit: requestExit,
}

/** Only !archive/!stash closes a recovery intent; native SessionEnd alone is ambiguous. */
export async function closeCodexConversation(lifecycle: "archived" | "stashed", options: {
  env?: NodeJS.ProcessEnv
  ports?: CodexCommandPorts
} = {}): Promise<void> {
  if (lifecycle !== "archived" && lifecycle !== "stashed") throw new Error("Organización no válida")
  const env = options.env ?? process.env
  const id = env.CODEX_THREAD_ID
  if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error("Ejecuta este comando dentro de Codex con !archive o !stash")
  const ports = options.ports ?? defaultPorts
  const binding = await ports.binding()
  if (!binding || !await ports.alive(binding)) throw new Error("No se ha encontrado la TUI local de Codex")
  const directory = runtimeDirectory(env)
  const paths = runtimePaths(directory, binding)
  const database = defaultCodexDatabasePath(env)
  await ensureRuntime(directory)
  await withFileLock(paths.lock, async () => {
    const root = ports.root(database, id)
    if (!root) throw new Error("Sólo se pueden cerrar conversaciones principales persistidas")
    const current = await readRuntime(paths.state)
    if (current && current.sessionID !== id) throw new Error("La conversación de esta terminal ha cambiado")
    if (!await ports.alive(binding)) throw new Error("El proceso de Codex ya terminó")
    await ports.save(database, codexHome(env), id, lifecycle)
    // A late tool hook must never reopen a conversation after a confirmed explicit close.
    await writeRuntime(paths.state, {
      schemaVersion: 1, sessionID: id, binding, activity: "stopped", opened: true, closedExplicitly: true,
    })
    await unlink(paths.snapshot).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error })
    await notifyCatalogChange(directory)
  })
  await ports.exit(binding)
}
