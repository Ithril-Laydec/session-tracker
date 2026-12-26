import { afterEach, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"

const homes: string[] = []
afterEach(() => { for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true }) })
const git = (cwd: string, ...args: string[]) => {
  const result = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" })
  if (result.status !== 0) throw new Error(result.stderr)
}
function fixture(roots?: string) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "claude-trust-"))); homes.push(home)
  for (const folder of ["projects/repo/sub", "elsewhere/repo", ".config/session-tracker"]) mkdirSync(join(home, folder), { recursive: true })
  for (const repo of ["projects/repo", "elsewhere/repo"]) git(join(home, repo), "init", "-q")
  if (roots !== undefined) writeFileSync(join(home, ".config/session-tracker/claude-trusted-roots"), roots)
  const config = join(home, ".claude.json")
  writeFileSync(config, JSON.stringify({ name: "Ámbar 🙂", projects: { "/other": { hasTrustDialogAccepted: false, n: 1.5 } } }))
  chmodSync(config, 0o600)
  const open = (cwd: string) => {
    const result = spawnSync("python3", ["-B", "-c", "import sys; sys.path.insert(0, sys.argv[1]); from claude_trust import trust_current_folder; trust_current_folder()", import.meta.dir],
      { cwd: join(home, cwd), encoding: "utf8", env: { PATH: process.env.PATH, HOME: home } })
    expect(result.stderr).toBe(""); expect(result.status).toBe(0)
    return JSON.parse(readFileSync(config, "utf8"))
  }
  return { home, config, open }
}

test("trusts the repository below a chosen folder and leaves everything else in the file alone", () => {
  const f = fixture("# mine\n~/projects\n")
  expect(f.open("projects/repo/sub")).toEqual({ name: "Ámbar 🙂", projects: { "/other": { hasTrustDialogAccepted: false, n: 1.5 }, [join(f.home, "projects/repo")]: { hasTrustDialogAccepted: true } } })
  expect(statSync(f.config).mode & 0o777).toBe(0o600)
  expect(readdirSync(f.home).filter((name) => name.startsWith(".claude.json"))).toEqual([".claude.json"])
  // Already trusted: the file is not written again.
  const inode = statSync(f.config).ino
  f.open("projects/repo")
  expect(statSync(f.config).ino).toBe(inode)
})

test("a worktree counts as its main checkout, wherever it is", () => {
  const f = fixture("~/projects")
  git(join(f.home, "projects/repo"), "commit", "-q", "--allow-empty", "-m", "x")
  git(join(f.home, "projects/repo"), "worktree", "add", "-q", join(f.home, "elsewhere/tree"))
  git(join(f.home, "elsewhere/repo"), "commit", "-q", "--allow-empty", "-m", "x")
  git(join(f.home, "elsewhere/repo"), "worktree", "add", "-q", join(f.home, "projects/foreign"))
  expect(Object.keys(f.open("projects/foreign").projects)).toEqual(["/other"])
  expect(Object.keys(f.open("elsewhere/tree").projects)).toEqual(["/other", join(f.home, "projects/repo")])
})

test("writes nothing outside the chosen folders, without the list, or for the whole home", () => {
  for (const [roots, cwd] of [["~/projects", "elsewhere/repo"], [undefined, "projects/repo"], ["~\n/\nprojects", "projects/repo"], ["~/proj", "projects/repo"]] as const) {
    const f = fixture(roots), before = readFileSync(f.config, "utf8")
    f.open(cwd)
    expect(readFileSync(f.config, "utf8")).toBe(before)
  }
})

test("gives up when Claude holds the lock, and never replaces a damaged file", () => {
  const f = fixture("~/projects"), before = readFileSync(f.config, "utf8")
  mkdirSync(`${f.config}.lock`)
  f.open("projects/repo")
  expect(readFileSync(f.config, "utf8")).toBe(before)
  expect(existsSync(`${f.config}.lock`)).toBe(true)
  rmSync(`${f.config}.lock`, { recursive: true })
  writeFileSync(f.config, "{")
  expect(() => f.open("projects/repo")).toThrow()
  expect(readFileSync(f.config, "utf8")).toBe("{")
})
