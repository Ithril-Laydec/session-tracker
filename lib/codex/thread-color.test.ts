import { expect, test } from "bun:test"
import { codexThreadColor } from "./thread-color"

test("matches Codex's 64-bit FNV-1a assignments in the ordered Mocha palette", () => {
  expect(codexThreadColor("00000000-0000-0000-0000-000000000000")).toBe("38;2;235;160;172")
  expect(codexThreadColor("00000000-0000-0000-0000-000000000001")).toBe("38;2;148;226;213")
  expect(codexThreadColor("019E38DA-682A-7012-80C6-F21652D18DCF")).toBe("38;2;249;226;175")
  expect(codexThreadColor("invalid\x1b[31m")).toBeUndefined()
})
