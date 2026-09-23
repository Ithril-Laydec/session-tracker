import { mkdir, rename, unlink, writeFile } from "node:fs/promises"
import { join } from "node:path"

/** A disposable wake-up signal, never a second copy of session state. */
export async function notifyCatalogChange(directory?: string): Promise<void> {
  if (!directory) return
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const token = crypto.randomUUID()
  const temporary = join(directory, `.catalog-${token}.tmp`)
  try {
    await writeFile(temporary, token, { mode: 0o600 })
    await rename(temporary, join(directory, "catalog.changed"))
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error
    })
  }
}
