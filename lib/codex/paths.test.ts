import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { codexHome, defaultCodexDatabasePath } from "./paths"

const directories: string[] = []
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })
test("Codex paths respect home and SQLite overrides without creating storage", () => {
  const home = mkdtempSync(join(tmpdir(), "tracker-codex-paths-")); directories.push(home)
  expect(codexHome({ HOME: home })).toBe(join(home, ".codex"))
  expect(defaultCodexDatabasePath({ CODEX_HOME: home })).toBe(join(home, "state_5.sqlite"))
  writeFileSync(join(home, "config.toml"), 'sqlite_home = "./state"\n')
  expect(defaultCodexDatabasePath({ CODEX_HOME: home })).toBe(join(home, "state", "state_5.sqlite"))
  expect(defaultCodexDatabasePath({ CODEX_HOME: home, CODEX_SQLITE_HOME: "/other" })).toBe("/other/state_5.sqlite")
})
