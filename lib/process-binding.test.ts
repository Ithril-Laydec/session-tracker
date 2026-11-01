import { expect, test } from "bun:test"
import {
  findRegisteredBinding,
  parseProcStat,
  processReader,
  requestBoundExit,
  type ProcessReader,
} from "./process-binding"
import { codexBindingMatcher } from "./codex/runtime"
import { claudeBindingMatcher } from "./claude/hooks"
import { spawn } from "node:child_process"

const registrations = [
  { client: "claude", matcher: claudeBindingMatcher },
  { client: "codex", matcher: codexBindingMatcher },
]
function tree(
  inner: "claude" | "codex",
  outer: "claude" | "codex",
  args: string[] = [],
): ProcessReader {
  return {
    bootID: async () => "boot",
    stat: async (pid) => {
      const name =
        pid === 60 ? "sh" : pid === 50 ? inner : pid === 40 ? outer : "kitty"
      const parent = pid === 60 ? 50 : pid === 50 ? 40 : pid === 40 ? 30 : 1
      const fields = Array<string>(20).fill("0")
      fields[0] = "S"
      fields[1] = String(parent)
      fields[19] = String(pid * 10)
      return `${pid} (${name}) ${fields.join(" ")}`
    },
    exe: async (pid) =>
      `/usr/bin/${pid === 60 ? "sh" : pid === 50 ? inner : pid === 40 ? outer : "kitty"}`,
    argv: async (pid) =>
      pid === 60
        ? ["sh"]
        : pid === 50
          ? [inner, ...args]
          : pid === 40
            ? [outer]
            : ["kitty"],
  }
}

test("shared command detection selects the nearest real client in either nesting order", async () => {
  for (const [inner, outer] of [
    ["claude", "codex"],
    ["codex", "claude"],
  ] as const) {
    expect(
      await findRegisteredBinding(registrations, tree(inner, outer), 60),
    ).toEqual({
      client: inner,
      binding: {
        process: { pid: 50, startTicks: "500", bootID: "boot" },
        kitty: { pid: 30, startTicks: "300", bootID: "boot" },
      },
    })
  }
  expect(
    await findRegisteredBinding(
      registrations,
      tree("codex", "claude", ["exec", "task"]),
      60,
    ),
  ).toBeUndefined()
  expect(
    await findRegisteredBinding(
      registrations,
      tree("claude", "codex", ["--print", "task"]),
      60,
    ),
  ).toBeUndefined()
})

test("common pinned exit rejects a stale identity without killing the fixture, then closes the exact process", async () => {
  const child = spawn("python3", ["-c", "import time; time.sleep(30)"], {
    stdio: "ignore",
  })
  const exited = new Promise<void>((resolve) =>
    child.once("exit", () => resolve()),
  )
  try {
    const pid = child.pid!
    const { startTicks } = parseProcStat(await processReader.stat(pid))
    const bootID = await processReader.bootID()
    await expect(
      requestBoundExit(
        {
          process: { pid, startTicks: String(BigInt(startTicks) + 1n), bootID },
          kitty: null,
        },
        "fixture",
      ),
    ).rejects.toThrow()
    expect(() => process.kill(pid, 0)).not.toThrow()
    await requestBoundExit(
      { process: { pid, startTicks, bootID }, kitty: null },
      "fixture",
    )
    await exited
    expect(child.signalCode).toBe("SIGTERM")
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL")
  }
})
