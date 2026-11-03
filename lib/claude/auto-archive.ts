import { createReadStream } from "node:fs"
import { realpath } from "node:fs/promises"
import { createInterface } from "node:readline"
import { basename, join, relative } from "node:path"
import { isDeepStrictEqual } from "node:util"
import {
  assertAutoArchiveTurn,
  hasAutoArchiveFinal,
  type AutoArchiveTurn,
} from "../auto-archive"
import { record } from "../model"
import { isPendingQuestions } from "../question-state"
import { withFileLock } from "../file-lock"
import { bindingAlive, type ClientBinding } from "../process-binding"
import {
  clientRuntimePaths,
  readRuntimeJSON,
  runtimeDirectory,
  writeRuntimeJSON,
} from "../runtime"
import { claudeHome, defaultClaudeStorePath } from "./paths"
import { listClaudeEntries } from "./store"
import { findClaudeBinding } from "./hooks"

export interface ClaudeArchiveRuntime extends AutoArchiveTurn {
  transcriptPath?: string
  autoArchiveUserID?: string
  autoArchiveAssistantID?: string
}
export interface ClaudeTurnEvidence {
  userID: string
  assistantID?: string
  final: boolean
}

/** Async Stop hooks let Claude flush its final message while we await evidence. */
export async function waitClaudeFinalEvidence(
  path: string,
  sessionID: string,
  armed: ClaudeArchiveRuntime,
  milliseconds: number,
): Promise<void> {
  const deadline = performance.now() + milliseconds
  while (true) {
    const evidence = await readClaudeTurnEvidence(path, sessionID)
    if (
      (evidence && evidence.userID !== armed.autoArchiveUserID) ||
      (evidence?.final && evidence.assistantID !== armed.autoArchiveAssistantID) ||
      performance.now() >= deadline
    )
      return
    await Bun.sleep(Math.min(25, Math.max(0, deadline - performance.now())))
  }
}

/** Only the native principal transcript under this configured home is eligible. */
export async function principalTranscript(
  path: unknown,
  sessionID: string,
  env = process.env,
): Promise<string | undefined> {
  if (typeof path !== "string" || basename(path) !== `${sessionID}.jsonl`)
    return
  try {
    const root = await realpath(join(claudeHome(env), "projects"))
    const file = await realpath(path)
    const parts = relative(root, file).split(/[\\/]/)
    if (
      parts.length === 2 &&
      parts[0] !== ".." &&
      parts[1] === `${sessionID}.jsonl`
    )
      return file
  } catch {}
}
/** Read IDs and final-marker evidence only; no transcript contents leave this function. */
export async function readClaudeTurnEvidence(
  path: string,
  sessionID: string,
): Promise<ClaudeTurnEvidence | undefined> {
  let userID: string | undefined,
    assistantID: string | undefined,
    final = false
  const stream = createReadStream(path, { encoding: "utf8" })
  const lines = createInterface({ input: stream, crlfDelay: Infinity })
  try {
    for await (const line of lines) {
      if (!line.trim()) continue
      let row: unknown
      try {
        row = JSON.parse(line)
      } catch {
        return
      }
      if (
        !record(row) ||
        row.sessionId !== sessionID ||
        row.isSidechain === true ||
        row.isMeta === true ||
        typeof row.uuid !== "string" ||
        !record(row.message)
      )
        continue
      const content = row.message.content
      if (
        row.type === "user" &&
        (typeof content === "string" ||
          (Array.isArray(content) &&
            content.some(
              (part) =>
                record(part) && (part.type === "text" || part.type === "image"),
            )))
      ) {
        userID = row.uuid
        assistantID = undefined
        final = false
      } else if (row.type === "assistant" && userID) {
        assistantID = row.uuid
        const text =
          typeof content === "string"
            ? content
            : Array.isArray(content)
              ? content
                  .filter((part) => record(part) && part.type === "text")
                  .map((part) => part.text)
                  .join("\n")
              : undefined
        final = hasAutoArchiveFinal(text)
      }
    }
  } finally {
    lines.close()
    stream.destroy()
  }
  return userID ? { userID, assistantID, final } : undefined
}
export function verifiedClaudeRuntime(
  raw: unknown,
  binding: ClientBinding,
): ClaudeArchiveRuntime | undefined {
  if (
    !record(raw) ||
    raw.schemaVersion !== 1 ||
    typeof raw.sessionID !== "string" ||
    typeof raw.opened !== "boolean" ||
    !isPendingQuestions(raw.pendingQuestions) ||
    (raw.turnID !== undefined &&
      (typeof raw.turnID !== "string" || !raw.turnID)) ||
    (raw.ended !== undefined && typeof raw.ended !== "boolean") ||
    (raw.closedExplicitly !== undefined &&
      typeof raw.closedExplicitly !== "boolean") ||
    !isDeepStrictEqual(raw.binding, binding) ||
    !["working", "stopped", "asking", null].includes(raw.activity as never)
  )
    return
  return raw as unknown as ClaudeArchiveRuntime
}
export async function requestClaudeAutoArchive(
  options: {
    env?: NodeJS.ProcessEnv
    binding?: () => Promise<ClientBinding | undefined>
    alive?: (binding: ClientBinding) => Promise<boolean>
  } = {},
): Promise<void> {
  const env = options.env ?? process.env
  const binding = await (options.binding ?? findClaudeBinding)()
  if (!binding)
    throw new Error("Auto-archive requiere una conversación Claude Code local")
  const paths = clientRuntimePaths(runtimeDirectory(env), "claude", binding)
  await withFileLock(paths.lock, async () => {
    const current = verifiedClaudeRuntime(
      await readRuntimeJSON(paths.state),
      binding,
    )
    const id = current?.sessionID
    const root = id
      ? listClaudeEntries(defaultClaudeStorePath(env)).find(
          (row) => row.sessionID === id,
        )
      : undefined
    const turnID = assertAutoArchiveTurn(
      "claude",
      id ?? "",
      root,
      current,
      binding,
      await (options.alive ?? bindingAlive)(binding),
    )
    const transcript = await principalTranscript(
      current!.transcriptPath,
      id!,
      env,
    )
    const evidence = transcript
      ? await readClaudeTurnEvidence(transcript, id!)
      : undefined
    if (!evidence?.userID || !evidence.assistantID)
      throw new Error(
        "Auto-archive no pudo verificar el turno nativo de Claude",
      )
    await writeRuntimeJSON(paths.state, {
      ...current,
      autoArchiveTurnID: turnID,
      autoArchiveUserID: evidence.userID,
      autoArchiveAssistantID: evidence.assistantID,
    })
  })
}
