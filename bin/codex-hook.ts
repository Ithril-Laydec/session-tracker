#!/usr/bin/env bun
import { appendFile, mkdir } from "node:fs/promises"
import { join } from "node:path"
import { handleCodexHook } from "../lib/codex/hooks"

if (import.meta.main) {
  try {
    const raw = await Bun.stdin.text()
    if (raw.length <= 4 * 1024 * 1024) await handleCodexHook(JSON.parse(raw))
  } catch (error) {
    // Hook stdout can inject model context, and stderr interrupts the TUI. Keep both silent.
    // Diagnostics contain neither hook input nor transcript/tool contents.
    const runtime = process.env.XDG_RUNTIME_DIR
    if (runtime) {
      const directory = join(runtime, "opencode-session-tracker-v2")
      await mkdir(directory, { recursive: true, mode: 0o700 }).catch(() => {})
      await appendFile(join(directory, "codex-hook.log"),
        `${new Date().toISOString()} ${error instanceof Error ? error.message : "Hook failed"}\n`,
        { mode: 0o600 }).catch(() => {})
    }
  }
}
