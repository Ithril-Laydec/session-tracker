import { homedir } from "node:os"
import { join, resolve } from "node:path"

export function defaultDatabasePath(env = process.env): string {
  const name = env.OPENCODE_DB ?? "opencode.db"
  if (name === ":memory:") throw new Error("El tracker necesita una base de datos persistente")
  return resolve(join(env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "opencode"), name)
}
