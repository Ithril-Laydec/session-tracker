import { spawn } from "node:child_process"
import { unlink } from "node:fs/promises"
import { isDeepStrictEqual } from "node:util"
import type { RootCatalogRow } from "../catalog"
import { notifyCatalogChange } from "../catalog-events"
import { withFileLock } from "../file-lock"
import type { StoredTrackerState, TrackerState } from "../model"
import { getCodexRootSession } from "./catalog"
import { codexHome, defaultCodexDatabasePath } from "./paths"
import { updateCodexState } from "./store"
import { codexThreadColor } from "./thread-color"
import { bindingAlive, ensureRuntime, findCodexBinding, readRuntime, runtimeDirectory, runtimePaths,
  writeRuntime, type CodexBinding } from "./runtime"

/** pidfd pins the inspected process, so PID reuse cannot close an unrelated terminal. */
export async function requestExit(binding: CodexBinding): Promise<void> {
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

export type CodexExitIntent = "archived" | "stashed" | "keep"
type CodexExitPatch = Pick<TrackerState, "terminal"> & Partial<Pick<TrackerState, "lifecycle">>

export interface CodexCommandPorts {
  binding(): Promise<CodexBinding | undefined>
  alive(binding: CodexBinding): Promise<boolean>
  root(databasePath: string, id: string): RootCatalogRow | undefined
  save(databasePath: string, home: string, id: string, patch: CodexExitPatch): Promise<StoredTrackerState>
  exit(binding: CodexBinding): Promise<void>
}
const defaultPorts: CodexCommandPorts = {
  binding: findCodexBinding, alive: bindingAlive, root: getCodexRootSession,
  save: (databasePath, home, sessionID, patch) => updateCodexState({
    databasePath, codexHome: home, sessionID, update: () => patch,
  }),
  exit: requestExit,
}

/** Commit the requested recovery intent before closing the bound local TUI. */
export async function closeCodexConversation(intent: CodexExitIntent, options: {
  env?: NodeJS.ProcessEnv
  ports?: CodexCommandPorts
} = {}): Promise<void> {
  if (!["archived", "stashed", "keep"].includes(intent)) throw new Error("Intención de salida no válida")
  const env = options.env ?? process.env
  const id = env.CODEX_THREAD_ID
  if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error("Ejecuta este comando dentro de Codex con !archive, !stash o !keep")
  const ports = options.ports ?? defaultPorts
  const binding = await ports.binding()
  if (!binding || !await ports.alive(binding)) throw new Error("No se ha encontrado la TUI local de Codex")
  const directory = runtimeDirectory(env)
  const paths = runtimePaths(directory, binding)
  const database = defaultCodexDatabasePath(env)
  await ensureRuntime(directory)
  await withFileLock(paths.lock, async () => {
    const root = ports.root(database, id)
    if (!root || root.sessionID !== id || root.client !== "codex") throw new Error("Sólo se pueden cerrar conversaciones principales persistidas")
    const current = await readRuntime(paths.state)
    if (current && (current.sessionID !== id || !isDeepStrictEqual(current.binding, binding))) {
      throw new Error("La conversación de esta terminal ha cambiado")
    }
    if (!await ports.alive(binding)) throw new Error("El proceso de Codex ya terminó")
    await ports.save(database, codexHome(env), id, intent === "keep"
      ? { terminal: "open" }
      : { lifecycle: intent, terminal: "closed" })
    // Late hooks and the wrapper must retain this committed exit intent.
    await writeRuntime(paths.state, {
      schemaVersion: 1, sessionID: id, binding, activity: "stopped", opened: true,
      exitTitle: root.title, exitColor: codexThreadColor(id),
      manualArchived: intent === "archived",
      ...(intent === "keep" ? { exitIntent: "keep" as const } : { closedExplicitly: true }),
    })
    await unlink(paths.snapshot).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error })
    await notifyCatalogChange(directory)
  })
  await ports.exit(binding)
}
