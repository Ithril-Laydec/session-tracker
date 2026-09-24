import { afterEach, describe, expect, test } from "bun:test"
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process"
import { once } from "node:events"
import { readFile, readdir, readlink } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { createProcessWatcher, type ProcessWatcher } from "./process-watch"
import { parseProcStat, type ProcessIdentity } from "./snapshot"

const helper = fileURLToPath(new URL("../bin/watch-processes.py", import.meta.url))
const children: ChildProcessWithoutNullStreams[] = []
const watchers: ProcessWatcher[] = []
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(condition: () => boolean | Promise<boolean>) {
  const limit = Date.now() + 3000
  while (!await condition()) {
    if (Date.now() > limit) throw new Error("Process watcher did not settle")
    await sleep(10)
  }
}

function launch(command: string, args: string[]) {
  const child = spawn(command, args, { stdio: "pipe" })
  children.push(child)
  return child
}

async function target() {
  const child = launch(process.execPath, ["-e", "setInterval(() => {}, 60000)"])
  await once(child, "spawn")
  const identity: ProcessIdentity = {
    pid: child.pid!,
    startTicks: parseProcStat(await readFile(`/proc/${child.pid}/stat`, "utf8")).startTicks,
    bootID: (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
  }
  return { child, identity }
}

async function pidfds(child: ChildProcessWithoutNullStreams) {
  const directory = `/proc/${child.pid}/fd`
  const links = await Promise.all((await readdir(directory)).map((fd) => readlink(`${directory}/${fd}`).catch(() => "")))
  return links.filter((link) => link === "anon_inode:[pidfd]").length
}

async function stop(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode !== null || child.signalCode !== null) return
  const exited = once(child, "close")
  child.kill()
  await exited
}

afterEach(async () => {
  for (const watcher of watchers.splice(0)) watcher.close()
  await Promise.all(children.splice(0).map(stop))
})

describe("process watcher", () => {
  test("one idle helper detects death and suppresses repeated dead identities", async () => {
    const process = await target()
    const helpers: ChildProcessWithoutNullStreams[] = []
    let changes = 0
    const errors: unknown[] = []
    const watcher = createProcessWatcher(() => { changes++ }, (error) => errors.push(error), {
      launch: () => { const child = launch("python3", [helper]); helpers.push(child); return child },
    })
    watchers.push(watcher)
    expect(watcher.available()).toBe(false)
    watcher.watch([])
    expect(helpers).toHaveLength(0)
    watcher.watch([process.identity])
    await until(async () => changes === 1 && await pidfds(helpers[0]) === 1)
    expect(watcher.available()).toBe(true)
    await sleep(60)
    expect(changes).toBe(1)
    expect(helpers).toHaveLength(1)
    await stop(process.child)
    await until(() => changes === 2)
    watcher.watch([process.identity])
    await sleep(60)
    expect(changes).toBe(2)
    expect(await pidfds(helpers[0])).toBe(0)
    // Removing/re-adding a dead identity permits a new notification.
    watcher.watch([])
    watcher.watch([process.identity])
    await until(() => changes === 3)
    expect(errors).toHaveLength(0)
    const exited = once(helpers[0], "close")
    watcher.close()
    expect(watcher.available()).toBe(false)
    await exited
    expect(helpers[0].exitCode !== null || helpers[0].signalCode !== null).toBe(true)
  })

  test("rejects stale boot/start identities and removes watches without false exits", async () => {
    const process = await target()
    let helperChild: ChildProcessWithoutNullStreams
    let changes = 0
    const watcher = createProcessWatcher(() => { changes++ }, undefined, {
      launch: () => helperChild = launch("python3", [helper]),
    })
    watchers.push(watcher)
    watcher.watch([
      process.identity,
      { ...process.identity, startTicks: String(BigInt(process.identity.startTicks) + 1n) },
      { ...process.identity, bootID: "a-different-boot" },
    ])
    await until(async () => changes === 3 && await pidfds(helperChild!) === 1)
    watcher.watch([])
    await until(async () => await pidfds(helperChild!) === 0)
    await stop(process.child)
    await sleep(60)
    expect(changes).toBe(3)
  })

  test("clears on helper failure, reconnects, and restores the desired watches", async () => {
    const process = await target()
    const helpers: ChildProcessWithoutNullStreams[] = []
    let changes = 0
    const errors: unknown[] = []
    const watcher = createProcessWatcher(() => { changes++ }, (error) => errors.push(error), {
      retryMs: 10,
      launch: () => { const child = launch("python3", [helper]); helpers.push(child); return child },
    })
    watchers.push(watcher)
    watcher.watch([process.identity])
    await until(async () => changes === 1 && await pidfds(helpers[0]) === 1)
    await stop(helpers[0])
    await until(async () => helpers.length === 2 && changes === 2 && await pidfds(helpers[1]) === 1)
    expect(errors).toHaveLength(1)
    await stop(process.child)
    await until(() => changes === 3)
    watcher.close()
    await sleep(40)
    expect(helpers).toHaveLength(2)
    expect(errors).toHaveLength(1)
  })

  test("closing while a retry is pending prevents another subprocess", async () => {
    const process = await target()
    let launches = 0
    let errors = 0
    const watcher = createProcessWatcher(() => {}, () => { errors++ }, {
      retryMs: 100,
      launch: () => { launches++; throw new Error("python3 unavailable") },
    })
    watchers.push(watcher)
    watcher.watch([process.identity])
    expect(errors).toBe(1)
    watcher.close()
    await sleep(120)
    expect(launches).toBe(1)
  })
})
