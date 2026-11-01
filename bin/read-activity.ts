#!/usr/bin/env bun
import { listClaudeEntries } from "../lib/claude/store"
import { createInterface } from "node:readline"
import { readLastActivities } from "../lib/catalog"
import { readCodexLastActivities } from "../lib/codex/catalog"
import { clientOf, sessionRef } from "../lib/client"

// Private line protocol for st. This process never launches tools or writes SQLite.
const databasePath = process.argv[2]
const codexDatabasePath = process.argv[3]
if (!databasePath) throw new Error("Missing database path")
for await (const line of createInterface({ input: process.stdin })) {
  let id: unknown
  try {
    const request = JSON.parse(line)
    id = request.id
    if (!Number.isSafeInteger(id) || !Array.isArray(request.sessionIDs) || request.sessionIDs.length > 250
      || !request.sessionIDs.every((value: unknown) => typeof value === "string" && value.length > 0 && value.length < 256)) {
      throw new Error("Invalid activity request")
    }
    const refs = (request.sessionIDs as string[]).map(sessionRef)
    const values = readLastActivities(databasePath, refs.filter((ref) => clientOf(ref) === "opencode").map((ref) => ref.sessionID))
    const codexIDs = refs.filter((ref) => clientOf(ref) === "codex").map((ref) => ref.sessionID)
    if (codexIDs.length) {
      if (!codexDatabasePath) throw new Error("Missing Codex database path")
      for (const [id, date] of Object.entries(readCodexLastActivities(codexDatabasePath, codexIDs))) values[`codex:${id}`] = date
    }
    if (process.argv[4]) {
      const selected=new Set(refs.filter(ref=>clientOf(ref)==="claude").map(ref=>ref.sessionID))
      for(const row of listClaudeEntries(process.argv[4])) if(selected.has(row.sessionID)) values[`claude:${row.sessionID}`]=row.lastActivityAt
    }
    process.stdout.write(JSON.stringify({ id, values }) + "\n")
  } catch (error) {
    process.stdout.write(JSON.stringify({ id, error: error instanceof Error ? error.message : String(error) }) + "\n")
  }
}
