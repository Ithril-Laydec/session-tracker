import { isAbsolute, resolve } from "node:path"
import { record } from "../model"
import { readRecoveryInfo, type RecoveryInfo, type RecoverySaveResult, type RecoverySession } from "../recovery"
import { codexHome } from "./paths"
import { decodeCodexJournal, readCodexRawState, readCodexRecords, updateCodexState, type UpdateCodexStateOptions } from "./store"

/** Recovery uses the same native terminal intent regardless of archived/stashed organization. */
export function listCodexRecoverySessions(databasePath: string, home = codexHome()): RecoverySession[] {
  return readCodexRecords(databasePath).flatMap((row) => {
    try {
      const entry = decodeCodexJournal(row.id, row.attachments)
      if (entry?.state.terminal !== "open") return []
      return [{
        client: "codex" as const, sessionID: row.id, directory: row.directory, title: row.title,
        ...(row.localProvider ? { localProvider: row.localProvider, ...(row.localModel ? { localModel: row.localModel } : {}) } : {}),
        recovery: { ...readRecoveryInfo(entry.raw.recovery, "codex"), codexHome: home, codexDatabasePath: resolve(databasePath) },
      }]
    } catch { return [] /* Invalid per-conversation state never authorizes a launch. */ }
  })
}

/** Merge location only; observing a window must never establish terminal-open intent. */
export async function saveCodexRecoveryInfoResult(databasePath: string, sessionID: string, info: RecoveryInfo,
  options: Pick<UpdateCodexStateOptions, "openRpc"> = {},
): Promise<RecoverySaveResult> {
  const parsed = readRecoveryInfo(info, "codex")
  if (!parsed || info.profile !== undefined || (info.placement !== undefined && !parsed.placement)
    || (info.codexHome !== undefined && !isAbsolute(info.codexHome))
    || (info.codexDatabasePath !== undefined && resolve(info.codexDatabasePath) !== resolve(databasePath))) {
    throw new Error("Invalid Codex recovery information")
  }
  const merge = (raw: Record<string, unknown>) => {
    const previous = record(raw.recovery) ? raw.recovery : {}
    return { ...previous, ...parsed, ...(parsed.placement ? { placement: {
      ...(record(previous.placement) ? previous.placement : {}), ...parsed.placement,
    } } : {}) }
  }
  const raw = readCodexRawState(databasePath, sessionID)
  if (!raw) return "untracked"
  if (JSON.stringify(raw.recovery ?? {}) === JSON.stringify(merge(raw))) return "unchanged"
  await updateCodexState({ ...options, databasePath, codexHome: info.codexHome, sessionID,
    update: (_state, current) => ({ recovery: merge(current) }),
  })
  return "changed"
}
