import { claudeThreadColor } from "./thread-color"
import { hasOtherLiveClaudeSession, isExplicitClaudeEnd, withClaudeTerminalLock } from "./terminal"
import {
  autoArchiveDecision,
  commitAutoArchive,
  hasAutoArchiveFinal,
} from "../auto-archive"
import {
  principalTranscript,
  readClaudeTurnEvidence,
  verifiedClaudeRuntime,
  waitClaudeFinalEvidence,
} from "./auto-archive"
import {
  isSubagentID,
  childBackgroundTaskID,
  readClaudeHookActivity,
  reduceClaudeHookActivity,
} from "./hook-state"
export { hookActivity } from "./hook-state"
import { basename, dirname, join, isAbsolute } from "node:path"
import { realpath, unlink } from "node:fs/promises"
import { createSnapshotPublisher } from "../snapshot"
import {
  findClientBinding,
  processReader,
  bindingAlive,
  requestBoundExit,
  type ProcessReader,
  type ClientBinding,
} from "../process-binding"
import {
  runtimeDirectory,
  clientRuntimeInstance,
  clientRuntimePaths,
  readRuntimeJSON,
  writeRuntimeJSON,
} from "../runtime"
import {
  exitIntentPatch,
  isLocalTrackerCommand,
  openTerminalPatch,
  type ExitIntent,
} from "../lifecycle"
import { record, type Activity } from "../model"
import { withFileLock } from "../file-lock"
import { notifyCatalogChange } from "../catalog-events"
import { claudeHome, defaultClaudeStorePath } from "./paths"
import { mutateClaude, getEntry, putEntry, type ClaudeEntry } from "./store"
import { readClaudeBackgroundJob } from "./background"
import {
  readClaudeTranscriptTitle,
  type ClaudeTranscriptTitle,
} from "./transcript-title"
/** Claude's native CLI policy stays in its adapter. */
export const claudeBindingMatcher = {
  candidate: () => true,
  classify(
    executable: string,
    argv: string[],
  ): "interactive" | "unsupported" | undefined {
    const exe = basename(executable)
    const native =
      exe === "claude" ||
      exe === "claude.exe" ||
      /[/]claude[/]versions[/][0-9][a-zA-Z0-9._-]*$/.test(executable)
    const node =
      exe === "node" &&
      argv.some((arg) => /[/]@anthropic-ai[/]claude-code[/]cli\.js$/.test(arg))
    if (!native && !node) return
    return argv.includes("-p") || argv.includes("--print")
      ? "unsupported"
      : "interactive"
  },
}
export function findClaudeBinding(
  reader: ProcessReader = processReader,
  from = process.ppid,
): Promise<ClientBinding | undefined> {
  return findClientBinding(claudeBindingMatcher, reader, from)
}
export function claudeInstance(binding: ClientBinding) {
  return clientRuntimeInstance("claude", binding)
}
/**
 * Hook title (/rename) > transcript custom > transcript AI > previous > fallback.
 * A background job's own name stands in for a transcript that is not written yet.
 */
function claudeTitle(
  hookTitle: unknown,
  transcript: ClaudeTranscriptTitle | undefined,
  previous: ClaudeEntry | undefined,
  cwd: string,
): Pick<ClaudeEntry, "title" | "titleSource"> {
  if (typeof hookTitle === "string" && hookTitle.trim())
    return { title: hookTitle.trim(), titleSource: "custom" }
  // A custom title outside the bounded tail must not be replaced by an AI one.
  if (transcript && (transcript.source === "custom" || previous?.titleSource !== "custom"))
    return { title: transcript.title, titleSource: transcript.source }
  return previous
    ? { title: previous.title, titleSource: previous.titleSource }
    : { title: `Claude · ${basename(cwd)}` }
}
export async function handleClaudeHook(
  input: unknown,
  options: {
    env?: NodeJS.ProcessEnv
    binding?: () => Promise<ClientBinding | undefined>
    now?: () => number
    alive?: (binding: ClientBinding) => Promise<boolean>
    exit?: (binding: ClientBinding) => Promise<void>
    evidenceWaitMilliseconds?: number
  } = {},
) {
  if (
    !record(input) ||
    typeof input.session_id !== "string" ||
    !/^[a-zA-Z0-9_-]+$/.test(input.session_id) ||
    typeof input.cwd !== "string" ||
    !isAbsolute(input.cwd)
  )
    return
  const subagentEvent = ["SubagentStart", "SubagentStop"].includes(
    String(input.hook_event_name),
  )
  const childTaskEvent = childBackgroundTaskID(input) !== undefined
  const childEvent = subagentEvent || childTaskEvent
  if (childEvent ? !isSubagentID(input.agent_id) : input.agent_id !== undefined)
    return
  const allowed = [
    "SessionStart",
    "SessionEnd",
    "UserPromptSubmit",
    "PreToolUse",
    "PostToolUse",
    "PostToolUseFailure",
    "PostToolBatch",
    "PermissionRequest",
    "Notification",
    "Stop",
    "StopFailure",
    "Elicitation",
    "ElicitationResult",
    "PreCompact",
    "SubagentStart",
    "SubagentStop",
    "CwdChanged",
  ]
  if (!allowed.includes(String(input.hook_event_name))) return
  if (
    typeof input.transcript_path === "string" &&
    /[/]subagents[/]/.test(input.transcript_path) && !childTaskEvent
  )
    return
  const env = options.env ?? process.env,
    binding = await (options.binding ?? findClaudeBinding)()
  if (!binding) return
  const directory = runtimeDirectory(env),
    instanceID = claudeInstance(binding),
    store = defaultClaudeStorePath(env),
    id = input.session_id,
    now = (options.now ?? Date.now)(),
    // /cd reports its destination separately from the base hook cwd.
    cwd =
      input.hook_event_name === "CwdChanged" &&
      typeof input.new_cwd === "string" &&
      isAbsolute(input.new_cwd)
        ? input.new_cwd
        : input.cwd
  const paths = clientRuntimePaths(directory, "claude", binding)
  let awaitedTurn: { turnID?: string; pendingTurnID: string } | undefined
  // Native synchronous Stop runs before the final JSONL flush. Our installed
  // Stop hook is asynchronous, so wait without holding the runtime lock: new
  // user input can cancel immediately. Everything is revalidated under lock.
  if (
    input.hook_event_name === "Stop" &&
    (input.last_assistant_message === undefined ||
      hasAutoArchiveFinal(input.last_assistant_message))
  ) {
    const armed = verifiedClaudeRuntime(
      await readRuntimeJSON(paths.state),
      binding,
    )
    if (armed?.sessionID === id && armed.autoArchiveTurnID) {
      const transcript = await principalTranscript(input.transcript_path, id, env)
      if (transcript && transcript === armed.transcriptPath) {
        awaitedTurn = {
          turnID: armed.turnID,
          pendingTurnID: armed.autoArchiveTurnID,
        }
        await waitClaudeFinalEvidence(
          transcript,
          id,
          armed,
          options.evidenceWaitMilliseconds ?? 1500,
        )
      }
    }
  }
  let exitAfterSave = false
  const update = async () => {
    const rawRuntime = await readRuntimeJSON(paths.state)
    const verified = verifiedClaudeRuntime(rawRuntime, binding)
    const current = verified?.sessionID === id ? verified : undefined
    if (
      awaitedTurn &&
      (current?.turnID !== awaitedTurn.turnID ||
        current?.autoArchiveTurnID !== awaitedTurn.pendingTurnID)
    )
      return
    if (current?.closedExplicitly || current?.exitIntent === "keep") return
    if (
      current?.ended &&
      !["SessionStart", "UserPromptSubmit", "SessionEnd"].includes(
        String(input.hook_event_name),
      )
    )
      return
    const starting =
      (input.hook_event_name === "SessionStart" && input.source !== "compact") ||
      input.hook_event_name === "UserPromptSubmit"
    const ending = input.hook_event_name === "SessionEnd"
    // A late tool/Stop event from the root we left must not replace the active
    // root's runtime or reopen its terminal intent.
    if (verified && !current && !starting && !ending) return
    const transcriptPath = await principalTranscript(
      input.transcript_path,
      id,
      env,
    )
    const childTranscript =
      childTaskEvent && current?.transcriptPath &&
      typeof input.transcript_path === "string" &&
      await realpath(input.transcript_path).catch(() => undefined) === join(
        dirname(current.transcriptPath), id, "subagents", `agent-${input.agent_id}.jsonl`,
      )
    // Child lifecycle events belong to an already registered principal. Their
    // separate agent_transcript_path never establishes a root or its directory.
    if (
      childEvent &&
      (!current || (!childTranscript &&
        (!transcriptPath || transcriptPath !== current.transcriptPath)))
    )
      return
    if (childTaskEvent && !readClaudeHookActivity(rawRuntime, id, null)
      .activeSubagents?.includes(String(input.agent_id)))
      return
    // Foreign/missing Stop transcripts may not consume a principal's armed request.
    if (
      current?.autoArchiveTurnID &&
      input.hook_event_name === "Stop" &&
      (!transcriptPath || transcriptPath !== current.transcriptPath)
    )
      return
    const transcriptTitle =
      !childEvent && input.hook_event_name !== "SessionEnd" && transcriptPath
        ? await readClaudeTranscriptTitle(transcriptPath, id)
        : undefined
    const job = childEvent ? undefined : await readClaudeBackgroundJob(env, id)
    const explicitEnd = ending && isExplicitClaudeEnd(input.reason)
    const departing = explicitEnd ? id
      : starting && verified && !current && verified.exitIntent !== "keep" ? verified.sessionID
      : undefined
    const closeDeparting = departing !== undefined && !await hasOtherLiveClaudeSession(
      directory, store, departing, binding, options.alive ?? bindingAlive,
    )
    let entry = mutateClaude(store, (db) => {
      // A new root in this process proves that the previous one was left, even
      // if its SessionEnd hook was lost. Preserve other live owners of that root.
      if (closeDeparting && departing !== id) {
        const previous = getEntry(db, departing!)
        if (previous) putEntry(db, { ...previous, terminal: "closed" })
      }
      const previous = getEntry(db, id)
      if (childEvent) {
        if (!previous || previous.terminal === "closed") return
        const row = { ...previous, lastActivityAt: now, updatedAt: now }
        putEntry(db, row)
        return row
      }
      if (ending) {
        if (previous && closeDeparting)
          putEntry(db, { ...previous, terminal: "closed" })
        return previous
      }
      if (previous?.terminal === "closed" && !starting) return
      // Slash commands expand after UserPromptSubmit; keep must preserve organization.
      // Inspect only the command name transiently; never store prompt text.
      const localCommand = isLocalTrackerCommand(input.prompt)
      const interaction =
        input.hook_event_name === "UserPromptSubmit" && !localCommand
      const activityEvent = [
        "UserPromptSubmit",
        "PreToolUse",
        "PostToolUse",
        "PostToolUseFailure",
        "Stop",
        "StopFailure",
      ].includes(String(input.hook_event_name))
      // Claude starts a background fork of a linked worktree in the main
      // checkout. List it with its source until Claude reports another cwd.
      let source: string | undefined
      if (!previous && job?.parentSessionID) {
        try { source = getEntry(db, job.parentSessionID)?.directory } catch {}
      }
      const { backgroundJob: _job, forkStartDirectory: placed, ...kept } = previous ?? {}
      const placement =
        source && source !== cwd ? { directory: source, forkStartDirectory: cwd }
        : previous && placed === cwd ? { directory: previous.directory, forkStartDirectory: cwd }
        : { directory: cwd }
      const row: ClaudeEntry = {
        ...(previous ? kept as ClaudeEntry : {
          schemaVersion: 1 as const,
          client: "claude" as const,
          sessionID: id,
          lifecycle: "open" as const,
          priority: 0,
          lastActivityAt: null,
          degraded: false,
        }),
        ...placement,
        ...(job ? { backgroundJob: job.short } : {}),
        ...claudeTitle(input.session_title, transcriptTitle ?? job?.title, previous, cwd),
        ...openTerminalPatch(interaction),
        ...(activityEvent
          ? {
              lastActivityAt: now,
              updatedAt: now,
            }
          : { updatedAt: previous?.updatedAt ?? now }),
        recovery: {
          ...previous?.recovery,
          claudeHome: claudeHome(env),
          claudeStorePath: store,
        },
      }
      putEntry(db, row)
      return row
    })
    if (ending) {
      if (current) {
        await writeRuntimeJSON(paths.state, {
          ...current,
          claudeStorePath: store,
          ended: true,
          endReason: explicitEnd ? input.reason
            : record(rawRuntime) && isExplicitClaudeEnd(rawRuntime.endReason) ? rawRuntime.endReason : "other",
          autoArchiveTurnID: undefined,
          autoArchiveUserID: undefined,
          autoArchiveAssistantID: undefined,
        })
        await unlink(paths.snapshot).catch(() => {})
      }
      await notifyCatalogChange(directory)
      return
    }
    if (!entry) return
    let activity: Activity | null = "stopped"
    try {
      const snapshot = await Bun.file(paths.snapshot).json()
      if (snapshot.observation.sessionID === id)
        activity = snapshot.observation.activity
    } catch {}
    const previous = readClaudeHookActivity(rawRuntime, id, activity)
    const state = reduceClaudeHookActivity(previous, input)
    const runtime = {
      schemaVersion: 1,
      sessionID: id,
      binding,
      claudeStorePath: store,
      opened: true,
      ...state,
      turnID:
        input.hook_event_name === "UserPromptSubmit"
          ? crypto.randomUUID()
          : input.hook_event_name === "SessionStart"
            ? undefined
            : current?.turnID,
      transcriptPath: transcriptPath ?? current?.transcriptPath,
    }
    let final = false
    if (
      current?.autoArchiveTurnID &&
      input.hook_event_name === "Stop" &&
      transcriptPath &&
      // Claude's native Stop payload makes this field optional. The persisted
      // principal transcript remains authoritative when it is absent; an
      // explicit non-final payload still vetoes an old transcript marker.
      (input.last_assistant_message === undefined ||
        hasAutoArchiveFinal(input.last_assistant_message))
    ) {
      const evidence = await readClaudeTurnEvidence(transcriptPath, id)
      final =
        !!evidence?.final &&
        evidence.userID === current.autoArchiveUserID &&
        !!evidence.assistantID &&
        evidence.assistantID !== current.autoArchiveAssistantID
    }
    const decision = autoArchiveDecision({
      pending: current?.autoArchiveTurnID,
      currentTurn: current?.turnID,
      stopTurn: current?.turnID,
      stop: input.hook_event_name === "Stop",
      cancel: [
        "UserPromptSubmit",
        "SessionStart",
        "SessionEnd",
        "PreCompact",
        "StopFailure",
      ].includes(String(input.hook_event_name)),
      final,
      activity: state.activity,
      healthy:
        !entry.degraded &&
        !!current &&
        (current.autoArchiveTurnID
          ? await (options.alive ?? bindingAlive)(binding)
          : false),
    })
    if (decision === "archive") {
      await commitAutoArchive({
        statePath: paths.state,
        snapshotPath: paths.snapshot,
        directory,
        archive: () =>
          mutateClaude(store, (db) => {
            const root = getEntry(db, id)
            if (!root || root.degraded)
              throw new Error("No se pudo verificar la conversación Claude")
            putEntry(db, { ...root, ...exitIntentPatch("archived") })
          }),
        closedRuntime: {
          ...runtime,
          closedExplicitly: true,
          autoArchived: true,
          exitTitle: entry.title,
          exitColor: claudeThreadColor(id),
        },
      })
      exitAfterSave = true
      return
    }
    await writeRuntimeJSON(paths.state, {
      ...runtime,
      ...(decision === "preserve"
        ? {
            autoArchiveTurnID: current?.autoArchiveTurnID,
            autoArchiveUserID: current?.autoArchiveUserID,
            autoArchiveAssistantID: current?.autoArchiveAssistantID,
          }
        : {}),
    })
    const publisher = createSnapshotPublisher({
      directory,
      instanceID,
      claudeHome: claudeHome(env),
      claudeStorePath: store,
      identities: async () => binding,
    })
    await publisher.publish({
      client: "claude",
      sessionID: id,
      directory: entry.directory,
      title: entry.title,
      lifecycle: entry.lifecycle,
      terminal: entry.terminal ?? "open",
      activity: state.activity,
      observedAt: now,
    })
    await notifyCatalogChange(directory)
  }
  await withFileLock(paths.lock, () =>
    ["SessionStart", "UserPromptSubmit", "SessionEnd"].includes(String(input.hook_event_name))
      ? withClaudeTerminalLock(directory, store, update)
      : update(),
  )
  if (exitAfterSave)
    await (options.exit ?? ((value) => requestBoundExit(value, "Claude")))(
      binding,
    )
}
export async function commandClaude(
  action: ExitIntent,
  env = process.env,
  ports = {
    binding: findClaudeBinding,
    alive: bindingAlive,
    exit: (binding: ClientBinding) => requestBoundExit(binding, "Claude"),
  },
) {
  const binding = await ports.binding()
  if (!binding || !(await ports.alive(binding))) return false
  const directory = runtimeDirectory(env)
  const paths = clientRuntimePaths(directory, "claude", binding)
  await withFileLock(paths.lock, () => withClaudeTerminalLock(directory, defaultClaudeStorePath(env), async () => {
    const snapshot = await Bun.file(paths.snapshot).json()
    if (
      snapshot.process.pid !== binding.process.pid ||
      snapshot.process.startTicks !== binding.process.startTicks ||
      snapshot.process.bootID !== binding.process.bootID
    )
      throw new Error("La sesión Claude no coincide")
    const summary = mutateClaude(defaultClaudeStorePath(env), (db) => {
      const entry = getEntry(db, snapshot.observation.sessionID)
      if (!entry) throw new Error("Conversación Claude no registrada")
      putEntry(db, {
        ...entry,
        ...exitIntentPatch(action),
      })
      return entry
    })
    await writeRuntimeJSON(paths.state, {
      schemaVersion: 1,
      sessionID: summary.sessionID,
      binding,
      claudeStorePath: defaultClaudeStorePath(env),
      opened: true,
      activity: "stopped",
      pendingQuestions: [],
      toolIDs: {},
      exitTitle: summary.title,
      exitColor: claudeThreadColor(summary.sessionID),
      manualArchived: action === "archived",
      ...(action === "keep"
        ? { exitIntent: "keep" }
        : { closedExplicitly: true }),
    })
    await unlink(paths.snapshot)
    await notifyCatalogChange(directory)
  }))
  // Release the lock before signaling: SessionEnd hooks may need the same lock.
  if (await ports.alive(binding)) await ports.exit(binding)
  return true
}
