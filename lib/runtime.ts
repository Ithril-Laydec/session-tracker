import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Client } from "./client"
import type { ClientBinding } from "./process-binding"

export function runtimeDirectory(env: NodeJS.ProcessEnv = process.env): string {
  if (!env.XDG_RUNTIME_DIR)
    throw new Error("XDG_RUNTIME_DIR no está disponible")
  return join(env.XDG_RUNTIME_DIR, "opencode-session-tracker-v2")
}
export function clientRuntimeInstance(
  client: Client,
  binding: ClientBinding,
): string {
  return `${client}-${binding.process.pid}-${binding.process.startTicks}`
}
export function clientRuntimePaths(
  directory: string,
  client: Client,
  binding: ClientBinding,
) {
  const instance = clientRuntimeInstance(client, binding)
  return {
    snapshot: join(directory, `${instance}.json`),
    state: join(directory, `.${instance}.state`),
    lock: join(directory, `.${instance}.lock`),
  }
}
/** Runtime is disposable. Each native adapter validates the returned structure before use. */
export async function readRuntimeJSON(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"))
  } catch {
    return undefined
  }
}
export async function writeRuntimeJSON(
  path: string,
  value: unknown,
  temporary = `${path}.${crypto.randomUUID()}.tmp`,
): Promise<void> {
  try {
    await writeFile(temporary, JSON.stringify(value) + "\n", { mode: 0o600 })
    await rename(temporary, path)
  } finally {
    await unlink(temporary).catch(() => {})
  }
}
export async function ensureRuntime(directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
}
export async function clearClientRuntime(
  directory: string,
  client: Client,
  binding: ClientBinding,
): Promise<void> {
  const paths = clientRuntimePaths(directory, client, binding)
  for (const path of [paths.snapshot, paths.state])
    await unlink(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
}
