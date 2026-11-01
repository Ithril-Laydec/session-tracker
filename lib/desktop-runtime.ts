import { execFile } from "node:child_process"
import { readdir, readFile, stat } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { parseProcessStat, type DesktopPorts } from "./desktop"
import { applyStoredStates } from "./metadata-view"
import { assertWorkspaceReady } from "./workspace-layout"

const exec = promisify(execFile)

export function createDesktopPorts(runtimeDirectory: string, databasePath?: string, codexDatabasePath?: string, claudeStorePath?: string): DesktopPorts {
  return {
    now: () => Date.now(),
    async readSnapshots() {
      let names: string[]
      try { names = await readdir(runtimeDirectory) }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
        throw error
      }
      const files = await Promise.all(names.filter((name) => name.endsWith(".json")).map(async (name) => {
        const path = join(runtimeDirectory, name)
        try {
          const [content, info] = await Promise.all([readFile(path, "utf8"), stat(path)])
          return { content: JSON.parse(content) as unknown, modifiedAt: info.mtimeMs }
        } catch { return undefined }
      }))
      const available = files.filter((file) => file !== undefined)
      return databasePath ? applyStoredStates(databasePath, available, { codexDatabasePath, claudeStorePath }) : available
    },
    async readBootID() { return (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim() },
    async readProcess(pid) {
      try { return parseProcessStat(await readFile(`/proc/${pid}/stat`, "utf8")) }
      catch { return undefined }
    },
    async readTree() {
      assertWorkspaceReady()
      const result = await exec("i3-msg", ["-t", "get_tree"], { timeout: 5_000, maxBuffer: 16 * 1024 * 1024 })
      assertWorkspaceReady()
      return JSON.parse(result.stdout)
    },
    async findKittyWindows(pid) {
      try {
        const result = await exec("xdotool", ["search", "--pid", String(pid)], { timeout: 5_000 })
        return result.stdout.trim().split(/\s+/).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0)
      } catch (error) {
        if ((error as { code?: unknown }).code === 1) return []
        throw error
      }
    },
  }
}
