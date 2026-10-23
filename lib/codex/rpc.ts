import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface } from "node:readline"
import { basename, dirname, join } from "node:path"
import { homedir } from "node:os"
import { record } from "../model"
import { codexHome as defaultHome, defaultCodexDatabasePath } from "./paths"

export interface CodexRpc {
  request<T = unknown>(method: string, params: unknown): Promise<T>
  close(): Promise<void>
}
export interface CodexRpcOptions {
  codexHome?: string
  databasePath?: string
  executable?: string
  timeoutMs?: number
  totalTimeoutMs?: number
  env?: NodeJS.ProcessEnv
}

/** A metadata-only, short-lived stdio connection; never resumes or starts a model turn. */
export async function openCodexRpc(options: CodexRpcOptions = {}): Promise<CodexRpc> {
  const env = options.env ?? process.env
  const home = options.codexHome ?? defaultHome(env)
  const databasePath = options.databasePath ?? defaultCodexDatabasePath({ ...env, CODEX_HOME: home })
  if (basename(databasePath) !== "state_5.sqlite") throw new Error("La API de Codex requiere su archivo nativo state_5.sqlite")
  const timeoutMs = options.timeoutMs ?? 2_000
  // Hooks inherit Kitty's desktop PATH, which may omit the user install.
  // Resolve with the supplied environment and retain explicit overrides.
  const executable = options.executable ?? Bun.which("codex", { PATH: env.PATH })
    ?? Bun.which(join(env.HOME || homedir(), ".local", "bin", "codex")) ?? "codex"
  const child: ChildProcessWithoutNullStreams = spawn(executable, [
    "app-server", "--stdio", "-c", "analytics.enabled=false", "-c", "features.daemon_auto_start=false",
  ], {
    cwd: home,
    env: { ...env, CODEX_HOME: home, CODEX_SQLITE_HOME: dirname(databasePath), SESSION_TRACKER_INTERNAL_RPC: "1" },
    stdio: ["pipe", "pipe", "pipe"],
  })
  let sequence = 0, ended = false
  const pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>()
  // Startup diagnostics can include configuration paths. Drain without printing or retaining them.
  child.stderr.on("data", () => {})
  function fail(error: Error) {
    ended = true
    clearTimeout(lifetime)
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(error) }
    pending.clear()
  }
  // One budget covers startup and every request, including interrupted-journal cleanup.
  const lifetime = setTimeout(() => {
    fail(new Error("Timeout total de la API de Codex")); child.kill()
  }, options.totalTimeoutMs ?? 4_000)
  child.on("error", () => fail(new Error("No se pudo iniciar la API de Codex")))
  child.stdin.on("error", () => fail(new Error("Se cerró la entrada de la API de Codex")))
  child.on("exit", (code) => fail(new Error(`La API de Codex terminó (${code ?? "señal"})`)))
  const lines = createInterface({ input: child.stdout })
  lines.on("line", (line) => {
    if (line.length > 4 * 1024 * 1024) { fail(new Error("Respuesta de Codex demasiado grande")); child.kill(); return }
    let message: unknown
    try { message = JSON.parse(line) } catch { fail(new Error("Respuesta de Codex no válida")); child.kill(); return }
    if (!record(message)) { fail(new Error("Respuesta de Codex no válida")); child.kill(); return }
    const entry = typeof message.id === "number" ? pending.get(message.id) : undefined
    if (!entry) return
    pending.delete(message.id as number); clearTimeout(entry.timer)
    if (message.error !== undefined) {
      const error = message.error as { code?: unknown }
      entry.reject(new Error(`Codex rechazó la operación de metadata (${typeof error?.code === "number" ? error.code : "RPC"})`))
    } else entry.resolve(message.result)
  })
  const connection: CodexRpc = {
    request<T>(method: string, params: unknown): Promise<T> {
      if (ended) return Promise.reject(new Error("La API de Codex no está disponible"))
      return new Promise<T>((resolve, reject) => {
        const id = ++sequence
        const timer = setTimeout(() => {
          pending.delete(id); reject(new Error(`Timeout de la API de Codex: ${method}`)); child.kill()
        }, timeoutMs)
        pending.set(id, { resolve: resolve as (value: unknown) => void, reject, timer })
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`, (error) => {
          if (error) { const entry = pending.get(id); pending.delete(id); clearTimeout(timer); entry?.reject(new Error("No se pudo escribir a la API de Codex")) }
        })
      })
    },
    async close() {
      clearTimeout(lifetime)
      if (!ended) child.stdin.end()
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) { lines.close(); return }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => { child.kill("SIGKILL") }, 1_000)
        child.once("exit", () => { clearTimeout(timer); resolve() })
      })
      lines.close()
    },
  }
  try {
    await connection.request("initialize", {
      clientInfo: { name: "ithril-session-tracker", version: "2.0.0" },
      capabilities: { experimentalApi: false, requestAttestation: false },
    })
    child.stdin.write('{"method":"initialized"}\n')
    return connection
  } catch (error) { await connection.close(); throw error }
}
