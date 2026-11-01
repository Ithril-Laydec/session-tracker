import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { createInterface, type Interface } from "node:readline"
import { fileURLToPath } from "node:url"

/** SQLite history reads run outside the input/render process, only for requested rows. */
export function createActivityReader(databasePath: string, codexDatabasePath?: string, claudeStorePath?: string) {
  let child: ChildProcessWithoutNullStreams | undefined
  let lines: Interface | undefined
  let stopped = false
  let nextID = 0
  const pending = new Map<number, {
    resolve: (values: Record<string, number | null>) => void
    reject: (error: Error) => void
  }>()
  const fail = (error: Error) => {
    for (const request of pending.values()) request.reject(error)
    pending.clear()
  }
  function start() {
    if (stopped) throw new Error("Activity reader is closed")
    if (child) return child
    const process = spawn(globalThis.process.execPath, [fileURLToPath(new URL("../bin/read-activity.ts", import.meta.url)), databasePath,
      codexDatabasePath ?? "", claudeStorePath ?? ""], { stdio: "pipe" })
    child = process
    lines = createInterface({ input: process.stdout })
    // Bound diagnostic capture; history payloads never travel through this channel.
    let diagnostic = ""
    process.stderr.on("data", (chunk) => { diagnostic = (diagnostic + chunk.toString()).slice(-2048) })
    lines.on("line", (line) => {
      try {
        const reply = JSON.parse(line)
        const request = pending.get(reply.id)
        if (!request) return
        pending.delete(reply.id)
        if (typeof reply.error === "string") request.reject(new Error(reply.error))
        else if (reply.values && typeof reply.values === "object" && !Array.isArray(reply.values)
          && Object.values(reply.values).every((value) => value === null || (typeof value === "number" && Number.isFinite(value)))) {
          request.resolve(reply.values)
        } else request.reject(new Error("Invalid activity response"))
      } catch { fail(new Error("Invalid activity response")) }
    })
    process.on("error", (error) => fail(error))
    process.stdin.on("error", (error) => fail(error))
    process.on("close", () => {
      if (child === process) child = undefined
      lines?.close()
      fail(new Error(diagnostic.trim() || "Activity reader stopped"))
    })
    return process
  }
  async function batch(sessionIDs: readonly string[]): Promise<Record<string, number | null>> {
    const process = start()
    const id = ++nextID
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      process.stdin.write(JSON.stringify({ id, sessionIDs }) + "\n", (error) => {
        if (!error) return
        pending.delete(id)
        reject(error)
      })
    })
  }
  return {
    async read(sessionIDs: readonly string[]): Promise<Record<string, number | null>> {
      const result: Record<string, number | null> = {}
      const ids = [...new Set(sessionIDs)]
      for (let offset = 0; offset < ids.length; offset += 250) Object.assign(result, await batch(ids.slice(offset, offset + 250)))
      return result
    },
    close() {
      stopped = true
      fail(new Error("Activity reader is closed"))
      lines?.close()
      child?.kill()
    },
  }
}
