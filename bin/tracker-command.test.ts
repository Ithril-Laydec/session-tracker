import { expect, test } from "bun:test"
import {
  runTrackerCommand,
  type TrackerCommandPorts,
} from "./tracker-command.ts"

test("one shared command dispatcher validates before detection, routes one client, and never falls through after a failed save", async () => {
  for (const client of ["claude", "codex"] as const) {
    const calls: string[] = []
    const ports: TrackerCommandPorts = {
      detect: async () => {
        calls.push("detect")
        return client
      },
      claude: async (intent) => {
        calls.push(`claude:${intent}`)
        return true
      },
      codex: async (intent) => {
        calls.push(`codex:${intent}`)
      },
    }
    for (const intent of ["archived", "stashed", "keep"]) {
      calls.length = 0
      expect(await runTrackerCommand([intent], { ports })).toBe(0)
      expect(calls).toEqual(["detect", `${client}:${intent}`])
    }
    calls.length = 0
    expect(
      await runTrackerCommand(["invalid"], { ports, error: () => {} }),
    ).toBe(1)
    expect(calls).toEqual([])
    const failurePorts = {
      ...ports,
      [client]: async () => {
        throw new Error("save failed")
      },
    }
    expect(
      await runTrackerCommand(["archived"], {
        ports: failurePorts,
        error: () => {},
      }),
    ).toBe(1)
    expect(calls).toEqual(["detect"])
  }
})
