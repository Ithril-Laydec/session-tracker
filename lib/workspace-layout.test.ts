import { expect, test } from "bun:test"
import { runtimeLayoutFile, slotCapacity, validSlot, workspaceNumber, workspaceSlot } from "./workspace-layout"

test("shared layout preserves slots 11 and 100 and pairs them across monitors", () => {
  const capacity = slotCapacity({ WORKSPACE_LAYOUT_FILE: "/fixture/layout.json" }, () => JSON.stringify({ schemaVersion: 1, slotsPerMonitor: 100 }))
  expect(capacity).toBe(100)
  for (const slot of [1, 10, 11, 99, 100]) {
    expect(validSlot(slot, capacity)).toBe(true)
    expect(workspaceSlot(workspaceNumber(1, slot, capacity), capacity)).toBe(slot)
  }
  expect(workspaceNumber(1, 100, capacity)).toBe(200)
  expect(validSlot(101, capacity)).toBe(false)
})

test("active runtime layout takes precedence until activation publishes the new capacity", () => {
  const env = { XDG_STATE_HOME: "/fixture/state" }
  const active = runtimeLayoutFile(env)
  let current = 10
  const read = (path: string) => JSON.stringify({ schemaVersion: 1, slotsPerMonitor: path === active ? current : 100 })
  expect(slotCapacity(env, read)).toBe(10)
  expect(workspaceNumber(1, 7, slotCapacity(env, read))).toBe(17)
  current = 100
  expect(slotCapacity(env, read)).toBe(100)
  expect(workspaceNumber(1, 7, slotCapacity(env, read))).toBe(107)
})

test("explicit overrides are strict and standalone installs fall back only for missing files", () => {
  const missing = () => { throw Object.assign(new Error("missing"), { code: "ENOENT" }) }
  expect(slotCapacity({}, missing)).toBe(100)
  expect(slotCapacity({ WS_SLOT_CAPACITY: "10", WORKSPACE_LAYOUT_FILE: "/missing" }, missing)).toBe(10)
  expect(workspaceSlot(20, 10)).toBe(10)
  expect(() => slotCapacity({ WORKSPACE_LAYOUT_FILE: "/missing" }, missing)).toThrow()
  for (const value of ["", "0", "101", "1.5", "-1", "true"]) {
    expect(() => slotCapacity({ WS_SLOT_CAPACITY: value }, missing)).toThrow()
  }
  for (const raw of ["broken", "null", '{"schemaVersion":2,"slotsPerMonitor":100}', '{"schemaVersion":1,"slotsPerMonitor":101}']) {
    expect(() => slotCapacity({}, () => raw)).toThrow()
  }
})

test("workspace numbers stay within the positive i3 int32 range", () => {
  expect(workspaceSlot(2_147_483_647, 100)).toBe(47)
  expect(workspaceNumber(21_474_836, 47, 100)).toBe(2_147_483_647)
  expect(() => workspaceSlot(2_147_483_648, 100)).toThrow()
  expect(() => workspaceNumber(21_474_836, 48, 100)).toThrow()
})
