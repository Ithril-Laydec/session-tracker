import { spawn } from "node:child_process"
import { closeSync, mkdirSync, openSync } from "node:fs"
import { dirname } from "node:path"

/** The inherited open file description keeps flock held until this process closes it. */
export async function withFileLock<T>(path: string, action: () => Promise<T> | T, seconds = 5): Promise<T> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const fd = openSync(path, "a", 0o600)
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn("flock", ["--exclusive", "--timeout", String(seconds), "3"], {
        stdio: ["ignore", "ignore", "ignore", fd],
      })
      child.once("error", reject)
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error("El tracker está ocupado; vuelve a intentarlo")))
    })
    return await action()
  } finally { closeSync(fd) }
}
