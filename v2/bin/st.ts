#!/usr/bin/env bun
import { writeFile } from "node:fs/promises"
import { join, resolve } from "node:path"
import { emitKeypressEvents, type Key } from "node:readline"
import { filterListing, loadListing, sortListing } from "../lib/listing"
import { formatListing, runListingUI, type UIKey } from "../lib/st-ui"
import { createProcessWatcher } from "../lib/process-watch"
import { createDesktopPorts, subscribe as subscribeI3, watchSnapshots } from "./polybar"
import { cycleLifecycle, adjustPriority, moveDirectory } from "../lib/actions"
import { createActivityReader } from "../lib/activity-reader"
import { notifyCatalogChange } from "../lib/catalog-events"
import { defaultDatabasePath } from "../lib/paths"

const help = `st — conversaciones de OpenCode (session-tracker-v2)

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
  --db RUTA      Base de datos nativa alternativa
  --runtime-dir RUTA  Directorio de snapshots alternativo
  -h, --help

Teclas: ↑/↓ o j/k · g/G primero/último · / buscar palabras · Esc limpiar búsqueda
        Enter termina la búsqueda; fuera de ella abre directamente
        Tab cambia organización · p prioridades · Alt+↑/↓ o Alt+k/j reordena
        a todos/actual · r refrescar · o trasladar y abrir aquí · q o Ctrl+C salir

Organización: open → archived → stash → open. Terminal: ● abierta / ○ cerrada.
Actividad: ▶ trabajando / ■ parada / ? pregunta o aprobación pendiente.
En los listados, A es actividad y T es terminal; — indica estado desconocido.
Incluye el historial nativo; terminal — indica que no hay intención de terminal guardada.
Tab y prioridades guardan metadata en OpenCode. Los listados --list/--json son de sólo lectura.
`

export interface Options {
  all: boolean
  project?: string
  restore: boolean
  list: boolean
  json: boolean
  databasePath: string
  runtimeDirectory?: string
  launchFile?: string
}

export function parseOptions(args: string[], cwd: string, env = process.env): Options {
  const options: Options = {
    all: false, restore: false, list: false, json: false,
    databasePath: defaultDatabasePath(env),
    runtimeDirectory: env.XDG_RUNTIME_DIR ? join(env.XDG_RUNTIME_DIR, "opencode-session-tracker-v2") : undefined,
  }
  for (let i = 0; i < args.length; i++) {
    const argument = args[i]
    if (argument === "--all" || argument === "-a") { options.all = true; options.project = undefined }
    else if (argument === "--current" || argument === "-c") { options.all = false; options.project = undefined }
    else if (argument === "--restore") options.restore = true
    else if (argument === "--list" || argument === "-l") options.list = true
    else if (argument === "--json") options.json = true
    else if (["--project", "-p", "--db", "--runtime-dir", "--launch-file"].includes(argument)) {
      const value = args[++i]
      if (!value || value.startsWith("--")) throw new Error(`Falta una ruta después de ${argument}`)
      const path = resolve(cwd, value)
      if (argument === "--project" || argument === "-p") { options.project = path; options.all = false }
      else if (argument === "--db") options.databasePath = path
      else if (argument === "--runtime-dir") options.runtimeDirectory = path
      else options.launchFile = path
    } else throw new Error(`Argumento desconocido: ${argument}. Usa st --help.`)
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
  const load = () => loadListing({ databasePath: options.databasePath, runtimeDirectory: options.runtimeDirectory, ports })
  const activity = createActivityReader(options.databasePath)
  if (options.list || options.json || !process.stdin.isTTY || !process.stdout.isTTY) {
    const interrupts = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((signal, index) => {
      const cancel = () => { activity.close(); process.exit([130, 143, 129][index]!) }
      process.once(signal, cancel)
      return () => process.off(signal, cancel)
    })
    try {
      const rows = sortListing(filterListing(await load(), { cwd, ...options }))
      const dates = await activity.read(rows.map((row) => row.sessionID))
      for (const row of rows) row.lastActivityAt = dates[row.sessionID] ?? null
      process.stdout.write(options.json ? JSON.stringify(rows, null, 2) + "\n"
        : formatListing(rows, { width: process.stdout.columns || 160, cwd, color: !!process.stdout.isTTY && !process.env.NO_COLOR }) + "\n")
    } finally { interrupts.forEach((off) => off()); activity.close() }
    return
  }
  async function mutate(action: () => void) {
    action()
    try { await notifyCatalogChange(options.runtimeDirectory) }
    catch { throw new Error("Cambio guardado, pero no se pudo notificar a los otros listados y Polybar") }
  }
  const io = terminalIO()
  const selected = await runListingUI({
    load, cwd, all: options.all, project: options.project, restore: options.restore,
    loadActivity: (ids) => activity.read(ids),
    cycleLifecycle: (id) => mutate(() => { cycleLifecycle(options.databasePath, id) }),
    async adjustPriority(id, direction, rows) {
      const fresh = (await load()).filter((row) => row.lifecycle === "open" && row.terminal === "open" && row.live)
      if (fresh.length !== rows.length || fresh.some((row) => !rows.some((previous) => previous.sessionID === row.sessionID && previous.priority === row.priority))) {
        throw new Error("La lista de prioridades cambió; pulsa r para actualizarla")
      }
      await mutate(() => adjustPriority(options.databasePath, id, direction, rows))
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
  if (selected.moveDirectory) {
    const current = (await load()).find((row) => row.sessionID === selected.sessionID)
    if (!current) throw new Error("La conversación ya no existe")
    if (resolve(current.directory) !== resolve(selected.directory)) {
      if (current.live) throw new Error("Cierra la conversación en su terminal antes de trasladarla a otro directorio")
      await mutate(() => moveDirectory(options.databasePath, selected.sessionID, selected.directory))
    }
  }
  if (options.launchFile) {
    if (!/^[a-zA-Z0-9_-]+$/.test(selected.sessionID) || selected.directory.includes("\0")) throw new Error("Datos de sesión no válidos")
    await writeFile(options.launchFile, `${selected.sessionID}\0${selected.directory}\0`, { mode: 0o600 })
  } else {
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`
    process.stdout.write(`cd -- ${quote(selected.directory)} && OC_PROFILE=personal op --session ${quote(selected.sessionID)}\n`)
  }
}

if (import.meta.main) main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`st: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
