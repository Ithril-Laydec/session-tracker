import { afterEach, expect, test } from "bun:test"
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const temporary: string[] = []
const plugin = resolve(import.meta.dir, "..")
afterEach(async () => { await Promise.all(temporary.splice(0).map((path) => rm(path, { recursive: true, force: true }))) })
async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "tracker-install-codex-")); temporary.push(home)
  const directory = join(home, ".agents/plugins")
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, "marketplace.json"), JSON.stringify({ name: "personal", plugins: [
    { name: "session-tracker", source: { source: "local", path: "./plugins/session-tracker" } },
  ] }))
  const run = async (...args: string[]) => {
    const process = Bun.spawn(["python3", join(plugin, "scripts/install-codex.py"), ...args], {
      env: { ...Bun.env, HOME: home }, stdout: "pipe", stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([process.exited, new Response(process.stdout).text(), new Response(process.stderr).text()])
    return { code, stdout, stderr }
  }
  return { home, directory, run }
}

test("Codex link installer is dry-runnable and idempotent without changing marketplace contents", async () => {
  const f = await fixture()
  const original = await readFile(join(f.directory, "marketplace.json"))
  expect((await f.run("--dry-run")).code).toBe(0)
  expect(existsSync(join(f.home, ".local/bin"))).toBe(false)
  expect(existsSync(join(f.home, "plugins"))).toBe(false)
  expect((await f.run()).code).toBe(0)
  for (const command of ["archive", "stash", "keep", "codex-tracked"]) {
    expect(await realpath(join(f.home, ".local/bin", command))).toBe(join(plugin, "bin", command))
  }
  expect(await realpath(join(f.home, "plugins/session-tracker"))).toBe(plugin)
  expect(existsSync(join(f.directory, "plugins"))).toBe(false)
  expect((await f.run()).stdout).toContain("ya están instalados")
  expect(await readFile(join(f.directory, "marketplace.json"))).toEqual(original)
})

test.each(["stash", "keep"])("Codex installer rejects an unrelated %s command before creating any links", async (command) => {
  const f = await fixture()
  const bin = join(f.home, ".local/bin")
  await mkdir(bin, { recursive: true })
  await writeFile(join(bin, command), "existing user command")
  const result = await f.run()
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("No se reemplaza")
  expect(await readFile(join(bin, command), "utf8")).toBe("existing user command")
  expect(existsSync(join(bin, "archive"))).toBe(false)
  expect(existsSync(join(f.home, "plugins"))).toBe(false)
})

test("Codex installer preserves an unrelated dangling source link", async () => {
  const f = await fixture()
  await mkdir(join(f.home, "plugins"))
  await symlink("missing-other-plugin", join(f.home, "plugins/session-tracker"))
  const result = await f.run()
  expect(result.code).toBe(1)
  expect(result.stderr).toContain("No se reemplaza")
  expect(existsSync(join(f.home, ".local/bin"))).toBe(false)
})
