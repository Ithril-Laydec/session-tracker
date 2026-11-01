import { expect, test } from "bun:test"
import { claudeThreadColor } from "./thread-color"

test("Claude title accents are stable across UUID casing and accept opaque native IDs", () => {
  expect(claudeThreadColor("00000000-0000-0000-0000-000000000001")).toBe("38;2;148;226;213")
  expect(claudeThreadColor("019E38DA-682A-7012-80C6-F21652D18DCF"))
    .toBe(claudeThreadColor("019e38da-682a-7012-80c6-f21652d18dcf")!)
  expect(claudeThreadColor("session-one")).toMatch(/^38;2;\d+;\d+;\d+$/)
  expect(claudeThreadColor("session-one")).not.toBe(claudeThreadColor("session-two")!)
  expect(claudeThreadColor("")).toBeUndefined()
  expect(claudeThreadColor("invalid\x1b[31m")).toBeUndefined()
})
