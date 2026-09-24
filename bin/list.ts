#!/usr/bin/env bun
import { join } from "node:path"
import { homedir } from "node:os"
import { listTrackedSessions } from "../lib/catalog"

export function main(args: string[]): void {
  if (args.includes("--help")) {
    console.log("Usage: bun bin/list.ts [--db PATH] [--restore]\nLists tracked root conversations from the OpenCode DB read-only. --restore selects terminal=open.")
    return
  }
  let path = join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local/share"), "opencode/opencode.db")
  let restore = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--restore") restore = true
    else if (args[i] === "--db" && args[i + 1] && !args[i + 1].startsWith("--")) path = args[++i]
    else throw new Error("Usage: bun bin/list.ts [--db PATH] [--restore]")
  }
  const rows = listTrackedSessions(path).filter((row) => !restore || row.terminal === "open")
  console.log(JSON.stringify(rows, null, 2))
}
if (import.meta.main) {
  try { main(process.argv.slice(2)) } catch (error) {
    console.error(error instanceof Error ? error.message : "Cannot read tracked sessions")
    process.exitCode = 1
  }
}
