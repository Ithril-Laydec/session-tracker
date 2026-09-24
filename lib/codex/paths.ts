import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { isAbsolute, join, resolve } from "node:path"

export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return resolve(env.CODEX_HOME?.trim() || join(env.HOME || homedir(), ".codex"))
}

/** Match Codex's SQLite override without copying its configuration or credentials. */
export function defaultCodexDatabasePath(env: NodeJS.ProcessEnv = process.env): string {
  const home = codexHome(env)
  let directory = env.CODEX_SQLITE_HOME?.trim()
  if (!directory) {
    const config = join(home, "config.toml")
    if (existsSync(config)) {
      const parsed = Bun.TOML.parse(readFileSync(config, "utf8")) as Record<string, unknown>
      if (typeof parsed.sqlite_home === "string") directory = parsed.sqlite_home
    }
  }
  return join(directory ? (isAbsolute(directory) ? directory : resolve(home, directory)) : home, "state_5.sqlite")
}
