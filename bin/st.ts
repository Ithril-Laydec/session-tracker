#!/usr/bin/env bun
import { defaultClaudeStorePath } from "../lib/claude/paths"
import { cycleClaudeLifecycle } from "../lib/claude/store"
import { writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { emitKeypressEvents, type Key } from "node:readline"
import { filterListing, loadListing, sortListing } from "../lib/listing"
import { formatListing, runListingUI, type UIKey } from "../lib/st-ui"
import { createProcessWatcher } from "../lib/process-watch"
import { subscribe as subscribeI3, watchSnapshots } from "./polybar"
import { createDesktopPorts } from "../lib/desktop-runtime"
import { cycleLifecycle, moveDirectory } from "../lib/actions"
import { createActivityReader } from "../lib/activity-reader"
import { notifyCatalogChange } from "../lib/catalog-events"
import { defaultDatabasePath } from "../lib/paths"
import { clientOf, sessionKey, sessionRef } from "../lib/client"
import { defaultCodexDatabasePath } from "../lib/codex/paths"
import { cycleCodexLifecycle } from "../lib/codex/store"
import { readCodexEmptySessionIDs } from "../lib/codex/visibility"
import { changePriorityOrder, priorityJournalPath, projectPriorityIntent, recoverPriorityIntent } from "../lib/priorities"
import { claudeAttachTarget } from "../lib/claude/background"
import { listClaudeEntries } from "../lib/claude/store"
import { assertClaudeResumeStore, assertCodexResumeDatabase, resumeCommand, resumeDirectory } from "../lib/resume"
import { getCodexRootSession } from "../lib/codex/catalog"

const help = `st — conversaciones de OpenCode, Codex y Claude (session-tracker)

Uso:
  st                         Selector del directorio actual y descendientes
  st --all                   Todos los proyectos
  st --project RUTA          Directorio indicado y descendientes
  st --restore               Sólo conversaciones con terminal=open
  st --list                  Tabla sin modo interactivo
  st --json                  Datos en JSON (se pueden combinar los filtros)

Opciones:
  -a, --all       Todos los proyectos
  -c, --current   Directorio actual (por defecto)
  -p, --project RUTA
  -l, --list     Listado sin selector; automático si la salida no es una TTY
  --restore      Intención de recuperación, aunque el proceso haya terminado
  --db RUTA      Base OpenCode alternativa (sólo OpenCode salvo --codex-db)
  --codex-db RUTA  Consulta una base Codex alternativa; combina ambos clientes
  --claude-store RUTA  Consulta metadata Claude alternativa; combina los clientes
  --runtime-dir RUTA  Directorio de snapshots alternativo
  -h, --help

Teclas: ↑/↓ o j/k · g/G primero/último · / buscar palabras · Esc limpiar búsqueda
        Enter termina la búsqueda; fuera de ella abre directamente
        Tab cambia organización · p prioridades por directorio · Alt+↑/↓ o Alt+k/j ajusta ±1
        a todos/actual · r refrescar · o trasladar y abrir aquí · f bifurcar (Claude) · q o Ctrl+C salir

Organización: open → archived → stash → open. Terminal: ● abierta (azul claro).
Actividad: ▶ trabajando / ■ parada / ? pregunta o aprobación pendiente.
En los listados, A es actividad y T es terminal; actividad vacía indica estado desconocido.
Incluye el historial nativo; terminal vacía indica cerrada o sin intención de terminal guardada.
Oculta las conversaciones Codex vacías; --restore y p conservan todas las terminales abiertas.
Tab y prioridades guardan los estados en el adaptador de cada cliente.
En p hay una fila por directorio con terminales abiertas; Enter abre o permite elegir conversación.
La columna CLIENT identifica el cliente que se abrirá. Trasladar con o sólo está disponible en OpenCode.
Los listados --list/--json son de sólo lectura.
`

export interface Options {
  all: boolean
  project?: string
  restore: boolean
  list: boolean
  json: boolean
  databasePath: string
  codexDatabasePath?: string
  claudeStorePath?: string
  includeClaude?: boolean
  includeCodex: boolean
  codexError?: string
  priorityJournal: string
  runtimeDirectory?: string
  launchFile?: string
}

export function parseOptions(args: string[], cwd: string, env = process.env): Options {
  const options: Options = {
    all: false, restore: false, list: false, json: false,
    databasePath: defaultDatabasePath(env),
    includeCodex: true, includeClaude: !args.includes("--db") || args.includes("--claude-store"),
    claudeStorePath: defaultClaudeStorePath(env),
    priorityJournal: priorityJournalPath(undefined, env),
    runtimeDirectory: env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, "opencode-session-tracker-v2") : undefined,
  }
  for (let i = 0; i < args.length; i++) {
    const argument = args[i]
    if (argument === "--all" || argument === "-a") { options.all = true; options.project = undefined }
    else if (argument === "--current" || argument === "-c") { options.all = false; options.project = undefined }
    else if (argument === "--restore") options.restore = true
    else if (argument === "--list" || argument === "-l") options.list = true
    else if (argument === "--json") options.json = true
    else if (["--project", "-p", "--db", "--codex-db", "--claude-store", "--runtime-dir", "--launch-file"].includes(argument)) {
      const value = args[++i]
      if (!value || value.startsWith("--")) throw new Error(`Falta una ruta después de ${argument}`)
      const path = resolve(cwd, value)
      if (argument === "--project" || argument === "-p") { options.project = path; options.all = false }
      else if (argument === "--db") options.databasePath = path
      else if (argument === "--claude-store") options.claudeStorePath = path
      else if (argument === "--codex-db") options.codexDatabasePath = path
      else if (argument === "--runtime-dir") options.runtimeDirectory = path
      else options.launchFile = path
    } else throw new Error(`Argumento desconocido: ${argument}. Usa st --help.`)
  }
  if (args.includes("--db")) {
    options.includeCodex = args.includes("--codex-db")
    if (!options.includeCodex) options.codexDatabasePath = undefined
    options.priorityJournal = priorityJournalPath(options.databasePath, env)
  }
  if (options.includeCodex && !options.codexDatabasePath) {
    try { options.codexDatabasePath = defaultCodexDatabasePath(env) }
    catch (error) { options.includeCodex = false; options.codexError = error instanceof Error ? error.message : String(error) }
  }
  return options
}

/** Keypress decoding is provided by Node, including split escape sequences and Unicode. */
function terminalIO() {
  const input = process.stdin
  const output = process.stdout
  const queue: UIKey[] = []
  let wake: (() => void) | undefined
  let ended = false
  let entered = false
  const wasRaw = input.isRaw ?? false
  const enqueue = (key: UIKey) => { if (!ended) { queue.push(key); wake?.(); wake = undefined } }
  const keys = (async function* () {
    while (!ended) {
      const key = queue.shift()
      if (key !== undefined) yield key
      else await new Promise<void>((resolve) => { wake = resolve })
    }
  })()
  const cancel = () => enqueue("ctrl-c")
  const resize = () => enqueue("resize")
  function keypress(text: string | undefined, key: Key) {
    if (key.ctrl && key.name === "c") { cancel(); return }
    if (key.meta && (key.name === "up" || key.name === "k")) { enqueue("alt-up"); return }
    if (key.meta && (key.name === "down" || key.name === "j")) { enqueue("alt-down"); return }
    const names: Record<string, UIKey> = {
      up: "up", down: "down", home: "home", end: "end", return: "enter",
      enter: "enter", escape: "escape", backspace: "backspace", tab: "tab",
    }
    if (key.name && names[key.name]) enqueue(names[key.name])
    else if (!key.ctrl && !key.meta && text) for (const char of text) if (char >= " " && char !== "\x7f") enqueue(char)
  }
  return {
    keys,
    terminal: {
      columns: () => output.columns || 100,
      rows: () => output.rows || 24,
      // Raw/inherited TTY settings may disable ONLCR. Always start each row at column 1.
      render: (text: string) => { output.write(`\x1b[H\x1b[2J${text.replaceAll("\n", "\r\n")}`) },
      enter() {
        entered = true
        emitKeypressEvents(input)
        input.on("keypress", keypress)
        input.on("end", cancel)
        output.on("resize", resize)
        process.on("SIGINT", cancel)
        process.on("SIGTERM", cancel)
        process.on("SIGHUP", cancel)
        input.setRawMode(true)
        input.resume()
        output.write("\x1b[?1049h\x1b[?25l")
      },
      exit() {
        if (!entered) return
        entered = false
        ended = true
        wake?.()
        input.off("keypress", keypress)
        input.off("end", cancel)
        output.off("resize", resize)
        process.off("SIGINT", cancel)
        process.off("SIGTERM", cancel)
        process.off("SIGHUP", cancel)
        input.setRawMode(wasRaw)
        input.pause()
        output.write("\x1b[?25h\x1b[?1049l")
      },
    },
  }
}

export async function main(args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) { process.stdout.write(help); return }
  const cwd = process.cwd()
  const options = parseOptions(args, cwd)
  const ports = options.runtimeDirectory ? createDesktopPorts(options.runtimeDirectory) : undefined
  const priorityPaths = { databasePath: options.databasePath, codexDatabasePath: options.codexDatabasePath, claudeStorePath: options.claudeStorePath, journalPath: options.priorityJournal }
  let sourceErrors = new Map<string, string>()
  const describeErrors = (errors: ReadonlyMap<string, string>) => [...errors].map(([client, error]) => `${client}: ${error}`).join(" · ")
  const loadRaw = async (strict = false) => {
    // A desktop refresh may overlap a mutation's fresh catalog read. Its errors
    // must never clear the errors used to authorize that mutation.
    const errors = new Map<string, string>()
    if (options.codexError) errors.set("codex", options.codexError)
    try {
      const rows = await loadListing({ databasePath: options.databasePath, codexDatabasePath: options.codexDatabasePath,
        includeCodex: options.includeCodex, includeClaude: options.includeClaude, claudeStorePath: options.claudeStorePath, runtimeDirectory: options.runtimeDirectory, ports,
        onSourceError: (client, error) => { errors.set(client, error instanceof Error ? error.message : String(error)) } })
      if (strict && errors.size) throw new Error(`No se pueden cambiar prioridades con un catálogo incompleto: ${describeErrors(errors)}`)
      return rows
    } finally { sourceErrors = errors }
  }
  const sourceWarning = () => describeErrors(sourceErrors)
  const load = async () => {
    const rows = projectPriorityIntent(await loadRaw(), priorityPaths)
    if (!options.codexDatabasePath || !rows.some((row) => clientOf(row) === "codex")) return rows
    // Presentation is conservative: an unavailable history never hides a native conversation.
    const empty = readCodexEmptySessionIDs(options.codexDatabasePath)
    return rows.map((row) => clientOf(row) === "codex" && empty.has(row.sessionID) ? { ...row, empty: true } : row)
  }
  const activity = createActivityReader(options.databasePath, options.codexDatabasePath, options.claudeStorePath)
  if (options.list || options.json || !process.stdin.isTTY || !process.stdout.isTTY) {
    const interrupts = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal, index) => {
      const cancel = () => { activity.close(); process.exit([130, 143, 129][index]!) }
      process.once(signal, cancel)
      return () => process.off(signal, cancel)
    })
    try {
      const rows = sortListing(filterListing(await load(), { cwd, ...options }))
      if (sourceErrors.size) process.stderr.write(`st: ${sourceWarning()}\n`)
      const dates = await activity.read(rows.map(sessionKey))
      for (const row of rows) row.lastActivityAt = dates[sessionKey(row)] ?? null
      process.stdout.write(options.json ? JSON.stringify(rows, null, 2) + "\n"
        : formatListing(rows, { width: process.stdout.columns || 160, cwd, color: !!process.stdout.isTTY && !process.env.NO_COLOR }) + "\n")
    } finally { interrupts.forEach((off) => off()); activity.close() }
    return
  }
  await recoverPriorityIntent(options.priorityJournal)
  async function mutate(action: () => void | Promise<void>) {
    await action()
    try { await notifyCatalogChange(options.runtimeDirectory) }
    catch { throw new Error("Cambio guardado, pero no se pudo notificar a los otros listados y Polybar") }
  }
  const io = terminalIO()
  const selected = await runListingUI({
    load, cwd, all: options.all, project: options.project, restore: options.restore,
    warning: sourceWarning,
    loadActivity: (ids) => activity.read(ids),
    cycleLifecycle: (key) => mutate(async () => {
      const reference = sessionRef(key)
      if (clientOf(reference) === "claude") cycleClaudeLifecycle(options.claudeStorePath!, reference.sessionID)
      else if (clientOf(reference) === "codex") await cycleCodexLifecycle(options.codexDatabasePath!, reference.sessionID)
      else cycleLifecycle(options.databasePath, reference.sessionID)
    }),
    async adjustPriority(directory, direction, rows) {
      await mutate(() => changePriorityOrder({ ...priorityPaths, directory, direction, expected: rows, load: () => loadRaw(true) }))
    },
    ...io,
    subscribe(refresh) {
      const snapshots = options.runtimeDirectory ? watchSnapshots(options.runtimeDirectory, refresh) : undefined
      const processes = createProcessWatcher(refresh, refresh)
      if (ports) ports.watchProcesses = (identities) => processes.watch(identities)
      const abort = new AbortController()
      // Tracker changes publish snapshots. Avoid rescanning on every unrelated token written to SQLite.
      void snapshots?.reconnect()
      if (ports) void subscribeI3((event) => {
        if (event && typeof event === "object" && (("success" in event && event.success === true)
          || ("change" in event && ["new", "move", "close", "rename", "init", "empty", "restored", "reload"].includes(String(event.change))))) refresh()
      }, abort.signal)
      return () => { abort.abort(); snapshots?.close(); processes.close(); if (ports) ports.watchProcesses = undefined }
    },
  }).finally(() => activity.close())
  if (!selected) return
  const native = clientOf(selected) === "codex" ? getCodexRootSession(options.codexDatabasePath!, selected.sessionID) : undefined
  if (clientOf(selected) === "codex") {
    assertCodexResumeDatabase(options.codexDatabasePath!)
    if (!native) throw new Error("La conversación Codex ya no existe")
  }
  let attach: string | undefined
  if (clientOf(selected) === "claude") {
    assertClaudeResumeStore(options.claudeStorePath!)
    // A fork starts a new conversation, so a background owner of the original is irrelevant.
    if (!selected.fork) attach = claudeAttachTarget(listClaudeEntries(options.claudeStorePath!).find((row) => row.sessionID === selected.sessionID))
  }
  const command = resumeCommand({ ...selected, localProvider: native?.localProvider, localModel: native?.localModel, attach })
  // Codex owns its cwd: resuming from here makes it offer the current directory, so no catalog move is needed.
  if (selected.moveDirectory && clientOf(selected) !== "codex") {
    if (clientOf(selected) !== "opencode") throw new Error("Claude no permite trasladar una conversación desde st")
    const current = (await load()).find((row) => sessionKey(row) === sessionKey(selected))
    if (!current) throw new Error("La conversación ya no existe")
    if (resolve(current.directory) !== resolve(selected.directory)) {
      if (current.live) throw new Error("Cierra la conversación en su terminal antes de trasladarla a otro directorio")
      await mutate(() => moveDirectory(options.databasePath, selected.sessionID, selected.directory))
    }
  }
  // A removed worktree keeps its catalog path; the client gets the closest existing directory instead.
  const directory = selected.moveDirectory ? selected.directory : resumeDirectory(selected.directory)
  if (options.launchFile) {
    if (!/^[a-zA-Z0-9_-]+$/.test(selected.sessionID) || directory.includes("\0")) throw new Error("Datos de sesión no válidos")
    if (selected.fork?.name?.includes("\0")) throw new Error("Datos de sesión no válidos")
    // Seven fields mark a fork: an empty background job followed by the copy's name.
    const tail = selected.fork ? `\0${selected.fork.name ?? ""}\0` : attach ? `${attach}\0` : ""
    await writeFile(options.launchFile, `${selected.sessionID}\0${directory}\0${clientOf(selected)}\0${native?.localProvider ?? ""}\0${native?.localModel ?? ""}\0${tail}`, { mode: 0o600 })
  } else {
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
    const invocation = `${clientOf(selected) === "opencode" ? "OC_PROFILE=personal " : ""}${command.map(quote).join(" ")}`
    process.stdout.write(`cd -- ${quote(directory)} && ${invocation}\n`)
  }
}

if (import.meta.main) main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`st: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
