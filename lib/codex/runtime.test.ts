import { expect, test } from "bun:test"
import { bindingAlive, findCodexBinding, type CodexBinding, type ProcessReader } from "./runtime"

interface ProcessFixture { name: string; parent: number; start?: string; state?: string; exe?: string; argv?: string[] }
function processTree(entries: Record<number, ProcessFixture>, boot = "boot-a"): ProcessReader {
  function entry(pid: number) {
    const value = entries[pid]
    if (!value) throw new Error("Process no longer exists")
    return value
  }
  return {
    async stat(pid) {
      const p = entry(pid), fields = Array<string>(20).fill("0")
      fields[0] = p.state ?? "S"; fields[1] = String(p.parent); fields[19] = p.start ?? String(pid * 10)
      return `${pid} (${p.name}) ${fields.join(" ")}`
    },
    async exe(pid) { const p = entry(pid); return p.exe ?? `/usr/bin/${p.name}` },
    async argv(pid) { const p = entry(pid); return p.argv ?? [p.name] },
    async bootID() { return boot },
  }
}

test("hook binding traverses shells to the closest local Codex TUI and its Kitty", async () => {
  const reader = processTree({
    60: { name: "bash", parent: 50 }, 50: { name: "codex", parent: 40, argv: ["codex", "resume", "uuid", "--no-daemon"] },
    40: { name: "bash", parent: 30 }, 30: { name: "kitty", parent: 1 },
  })
  expect(await findCodexBinding(reader, 60)).toEqual({
    process: { pid: 50, startTicks: "500", bootID: "boot-a" }, kitty: { pid: 30, startTicks: "300", bootID: "boot-a" },
  })
})

test("app-server, noninteractive, and remote Codex processes never borrow an enclosing TUI", async () => {
  for (const args of [
    ["app-server", "--stdio"], ["exec", "task"], ["review"], ["exec-server"],
    ["--remote", "unix://socket"], ["--remote=unix://socket"], ["resume", "uuid", "--remote", "unix://socket"],
    ["-C", "review", "exec", "task"], ["--profile", "personal", "e", "task"], ["archive", "uuid"],
    ["resume", "--help"], ["--version"],
  ]) {
    const reader = processTree({
      70: { name: "sh", parent: 60 }, 60: { name: "codex", parent: 50, argv: ["codex", ...args] },
      50: { name: "codex", parent: 30 }, 30: { name: "kitty", parent: 1 },
    })
    expect(await findCodexBinding(reader, 70)).toBeUndefined()
  }
})

test("TUI binding interprets option values and prompts without treating their words as commands", async () => {
  for (const args of [
    ["--profile", "review"], ["-C", "exec", "resume", "uuid"], ["--model", "app-server"],
    ["--", "review"], ["--", "--remote"], ["resume", "uuid", "review"],
    ["--profile=review", "fork", "uuid"], ["--config", "features.example=true", "--", "exec"],
    ["resume", "uuid", "--image", "--remote"],
  ]) {
    const reader = processTree({
      60: { name: "sh", parent: 50 }, 50: { name: "codex", parent: 30, argv: ["codex", ...args] },
      30: { name: "kitty", parent: 1 },
    })
    expect((await findCodexBinding(reader, 60))?.process.pid).toBe(50)
  }
})

test("binding rejects vanished and cyclic ancestry without trusting a misleading process name", async () => {
  expect(await findCodexBinding(processTree({ 50: { name: "sh", parent: 49 } }), 50)).toBeUndefined()
  expect(await findCodexBinding(processTree({ 50: { name: "sh", parent: 50 } }), 50)).toBeUndefined()
  expect(await findCodexBinding(processTree({ 50: { name: "codex", parent: 1, exe: "/tmp/not-codex" } }), 50)).toBeUndefined()
})

test("binding liveness rejects PID reuse, another boot, vanished processes and zombies", async () => {
  const binding: CodexBinding = { process: { pid: 50, startTicks: "500", bootID: "boot-a" }, kitty: null }
  expect(await bindingAlive(binding, processTree({ 50: { name: "codex", parent: 1 } }))).toBe(true)
  expect(await bindingAlive(binding, processTree({ 50: { name: "codex", parent: 1, start: "501" } }))).toBe(false)
  expect(await bindingAlive(binding, processTree({ 50: { name: "codex", parent: 1 } }, "boot-b"))).toBe(false)
  expect(await bindingAlive(binding, processTree({}))).toBe(false)
  for (const state of ["Z", "X"]) expect(await bindingAlive(binding, processTree({ 50: { name: "codex", parent: 1, state } }))).toBe(false)
})
