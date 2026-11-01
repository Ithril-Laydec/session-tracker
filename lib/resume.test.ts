import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assertCodexResumeDatabase, resumeCommand } from "./resume"

const temporary: string[] = []
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })

test("resume routes native IDs to the corresponding wrapper and enables YOLO for Codex", () => {
  expect(resumeCommand({ sessionID: "ses_root" })).toEqual(["op", "--session", "ses_root"])
  expect(resumeCommand({ client: "codex", sessionID: "native-uuid" })).toEqual(["codex-tracked", "resume", "--yolo", "native-uuid"])
  expect(resumeCommand({ client: "codex", sessionID: "local-uuid", localProvider: "ollama", localModel: "qwen3:14b" })).toEqual([
    "codex-tracked", "--oss", "--local-provider", "ollama", "--model", "qwen3:14b", "resume", "--yolo", "local-uuid",
  ])
  expect(() => resumeCommand({ client: "codex", sessionID: "local-uuid", localProvider: "ollama" })).toThrow()
  expect(() => resumeCommand({ client: "codex", sessionID: "id; arbitrary" })).toThrow()
})

test("alternate Codex catalogs cannot open the wrong database and equivalent aliases remain usable", async () => {
  const directory = await mkdtemp(join(tmpdir(), "tracker-resume-")); temporary.push(directory)
  const databasePath = join(directory, "state_5.sqlite"), alias = join(directory, "alias.sqlite")
  await writeFile(databasePath, "fixture")
  await symlink(databasePath, alias)
  const env = { CODEX_HOME: directory, CODEX_SQLITE_HOME: directory }
  expect(() => assertCodexResumeDatabase(databasePath, env)).not.toThrow()
  expect(() => assertCodexResumeDatabase(alias, env)).not.toThrow()
  expect(() => assertCodexResumeDatabase(join(directory, "other.sqlite"), env)).toThrow("sólo admite consultas")
})
