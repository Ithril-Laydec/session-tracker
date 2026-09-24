import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Observation } from "./model"

export interface ProcessIdentity { pid: number; startTicks: string; bootID: string }
export interface Snapshot {
  schemaVersion: 1
  instanceID: string
  process: ProcessIdentity
  kitty: ProcessIdentity | null
  profile?: "personal" | "gentle-ai"
  codexHome?: string
  codexDatabasePath?: string
  observation: Observation
}
export interface SnapshotPublisher {
  publish(observation: Observation): Promise<void>
  clear(): Promise<void>
  remove(): Promise<void>
}
export function parseProcStat(text: string): { parentPID: number; startTicks: string; name: string } {
  const end = text.lastIndexOf(")")
  const fields = text.slice(end + 1).trim().split(/\s+/)
  if (end < 0 || !/^\d+$/.test(fields[19] ?? "") || !/^\d+$/.test(fields[1] ?? "")) {
    throw new Error("Invalid process stat")
  }
  return { parentPID: Number(fields[1]), startTicks: fields[19], name: text.slice(text.indexOf("(") + 1, end) }
}
async function identity(pid: number, bootID: string): Promise<ProcessIdentity> {
  const stat = parseProcStat(await readFile(`/proc/${pid}/stat`, "utf8"))
  return { pid, startTicks: stat.startTicks, bootID }
}
async function kittyIdentity(bootID: string): Promise<ProcessIdentity | null> {
  // Walk the ancestry rather than treating KITTY_WINDOW_ID as an X11 window ID.
  let pid = process.pid
  const seen = new Set<number>()
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid)
    try {
      const stat = parseProcStat(await readFile(`/proc/${pid}/stat`, "utf8"))
      if (stat.name === "kitty") return { pid, startTicks: stat.startTicks, bootID }
      pid = stat.parentPID
    } catch { return null }
  }
  return null
}

export function createSnapshotPublisher(options: {
  directory?: string
  instanceID?: string
  identities?: () => Promise<{ process: ProcessIdentity; kitty: ProcessIdentity | null }>
  profile?: "personal" | "gentle-ai"
  codexHome?: string
  codexDatabasePath?: string
} = {}): SnapshotPublisher {
  const runtime = process.env.XDG_RUNTIME_DIR
  const directory = options.directory ?? (runtime ? join(runtime, "opencode-session-tracker-v2") : undefined)
  if (!directory) throw new Error("XDG_RUNTIME_DIR is required for the Polybar snapshot")
  const instanceID = options.instanceID ?? crypto.randomUUID()
  const profile = options.profile ?? (process.env.OC_PROFILE === "gentle-ai" ? "gentle-ai" : "personal")
  if (!/^[a-zA-Z0-9_-]+$/.test(instanceID)) throw new Error("Invalid snapshot instance ID")
  const path = join(directory, `${instanceID}.json`)
  const temporary = join(directory, `.${instanceID}.tmp`)
  const identities = options.identities ?? (async () => {
    const bootID = (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim()
    return { process: await identity(process.pid, bootID), kitty: await kittyIdentity(bootID) }
  })
  let binding: Awaited<ReturnType<typeof identities>> | undefined
  let pending: Promise<void> = Promise.resolve()
  let removed = false
  let publishedState: string | undefined
  async function clearFiles() {
    publishedState = undefined
    for (const file of [path, temporary]) {
      try { await unlink(file) } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
    }
  }
  return {
    publish(observation) {
      if (removed) return Promise.resolve()
      const captured = structuredClone(observation)
      const state = JSON.stringify([
        captured.client ?? "opencode", captured.sessionID, captured.directory, captured.title, captured.lifecycle,
        captured.terminal, captured.activity, captured.error ?? null,
      ])
      pending = pending.catch(() => {}).then(async () => {
        if (removed) return
        if (state === publishedState) {
          try { await stat(path); return }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error }
        }
        binding ??= await identities()
        const snapshot: Snapshot = { schemaVersion: 1, instanceID, ...binding, profile, observation: captured,
          ...(options.codexHome ? { codexHome: options.codexHome } : {}),
          ...(options.codexDatabasePath ? { codexDatabasePath: options.codexDatabasePath } : {}),
        }
        await mkdir(directory, { recursive: true, mode: 0o700 })
        await writeFile(temporary, JSON.stringify(snapshot) + "\n", { mode: 0o600 })
        await rename(temporary, path)
        publishedState = state
      })
      return pending
    },
    clear() {
      pending = pending.catch(() => {}).then(clearFiles)
      return pending
    },
    async remove() {
      removed = true
      await pending.catch(() => {})
      await clearFiles()
    },
  }
}
