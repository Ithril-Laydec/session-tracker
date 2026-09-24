#!/usr/bin/env bun
import { createInterface } from "node:readline"
import { readLastActivities } from "../lib/catalog"

// Private line protocol for st. This process never launches tools or writes SQLite.
const databasePath = process.argv[2]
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
    const values = readLastActivities(databasePath, request.sessionIDs)
    process.stdout.write(JSON.stringify({ id, values }) + "\n")
  } catch (error) {
    process.stdout.write(JSON.stringify({ id, error: error instanceof Error ? error.message : String(error) }) + "\n")
  }
}
