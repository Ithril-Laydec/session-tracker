import { existsSync } from "node:fs"
import { open, realpath } from "node:fs/promises"
import { basename, dirname, isAbsolute, join } from "node:path"
import { record } from "../model"
import { claudeHome } from "./paths"
import type { ClaudeTranscriptTitle } from "./transcript-title"

const JOB_ID = /^[a-zA-Z0-9_-]+$/
const STATE_BYTES = 1024 * 1024

/** What Claude's own job record says about the background session running a hook. */
export interface ClaudeBackgroundJob {
  /** Job directory name: the id `claude attach` takes. */
  short: string
  title?: ClaudeTranscriptTitle
  /** Set only for the conversation the fork itself created. */
  parentSessionID?: string
}

const jobState = (home: string, short: string) => join(home, "jobs", short, "state.json")

/**
 * Background sessions (`claude --bg`, `/fork`) run under Claude's daemon and
 * announce their job directory through the environment. Only a record under
 * this configured home that names this conversation is trusted, and only its
 * name and fork lineage are read: no intent, detail or prompt text.
 */
export async function readClaudeBackgroundJob(
  env: NodeJS.ProcessEnv,
  sessionID: string,
): Promise<ClaudeBackgroundJob | undefined> {
  const directory = env.CLAUDE_JOB_DIR
  if (env.CLAUDE_CODE_SESSION_KIND !== "bg" || !directory || !isAbsolute(directory)) return
  const short = basename(directory)
  if (!JOB_ID.test(short)) return
  let state: unknown
  try {
    const home = await realpath(claudeHome(env))
    const path = await realpath(join(directory, "state.json"))
    if (path !== jobState(home, short) || dirname(dirname(path)) !== join(home, "jobs")) return
    const file = await open(path, "r")
    try {
      const { size } = await file.stat()
      if (size > STATE_BYTES) return
      state = JSON.parse(await file.readFile("utf8"))
    } finally {
      await file.close()
    }
  } catch {
    return
  }
  if (!record(state) || (state.sessionId !== sessionID && state.resumeSessionId !== sessionID)) return
  const name = typeof state.name === "string" ? state.name.trim() : ""
  const parent = state.forkParentSessionId
  return {
    short,
    ...(name ? { title: { title: name, source: state.nameSource === "user" ? "custom" as const : "ai" as const } } : {}),
    ...(state.forkSessionId === sessionID && typeof parent === "string" && JOB_ID.test(parent) && parent !== sessionID
      ? { parentSessionID: parent }
      : {}),
  }
}

/**
 * A conversation last seen running in the background is opened with
 * `claude attach`: `--resume` is refused while the daemon still runs it, and
 * attach also reopens a stopped one. Once Claude removed the job, resume.
 */
export function claudeAttachTarget(
  entry: { backgroundJob?: string } | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const short = entry?.backgroundJob
  if (!short || !JOB_ID.test(short)) return
  return existsSync(jobState(claudeHome(env), short)) ? short : undefined
}
