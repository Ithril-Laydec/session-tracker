import { spawn } from "node:child_process"
import { readFile, readlink } from "node:fs/promises"

export interface ProcessIdentity {
  pid: number
  startTicks: string
  bootID: string
}
export interface ClientBinding {
  process: ProcessIdentity
  kitty: ProcessIdentity | null
}

export function parseProcStat(text: string): {
  parentPID: number
  startTicks: string
  name: string
} {
  const end = text.lastIndexOf(")")
  const fields = text
    .slice(end + 1)
    .trim()
    .split(/\s+/)
  if (
    end < 0 ||
    !/^\d+$/.test(fields[19] ?? "") ||
    !/^\d+$/.test(fields[1] ?? "")
  ) {
    throw new Error("Invalid process stat")
  }
  return {
    parentPID: Number(fields[1]),
    startTicks: fields[19],
    name: text.slice(text.indexOf("(") + 1, end),
  }
}
export interface ProcessReader {
  stat(pid: number): Promise<string>
  exe(pid: number): Promise<string>
  argv(pid: number): Promise<string[]>
  bootID(): Promise<string>
}
export const processReader: ProcessReader = {
  stat: (pid) => readFile(`/proc/${pid}/stat`, "utf8"),
  exe: (pid) => readlink(`/proc/${pid}/exe`),
  argv: async (pid) =>
    (await readFile(`/proc/${pid}/cmdline`, "utf8"))
      .split("\0")
      .filter(Boolean),
  bootID: async () =>
    (await readFile("/proc/sys/kernel/random/boot_id", "utf8")).trim(),
}

/** Native adapters decide which executable/argv represents their interactive client. */
export interface BindingMatcher {
  candidate(name: string): boolean
  classify(
    executable: string,
    argv: string[],
  ): "interactive" | "unsupported" | undefined
}

/** Walk only real ancestry; an unsupported nearest client cannot borrow an enclosing TUI. */
export async function findClientBinding(
  matcher: BindingMatcher,
  reader: ProcessReader = processReader,
  from = process.ppid,
): Promise<ClientBinding | undefined> {
  const bootID = await reader.bootID()
  let pid = from
  let principal: ProcessIdentity | undefined
  let kitty: ProcessIdentity | null = null
  const seen = new Set<number>()
  while (pid > 1 && !seen.has(pid)) {
    seen.add(pid)
    let info: ReturnType<typeof parseProcStat>
    try {
      info = parseProcStat(await reader.stat(pid))
    } catch {
      break
    }
    if (!principal && matcher.candidate(info.name)) {
      const executable = (await reader.exe(pid)).replace(/ \(deleted\)$/, "")
      const mode = matcher.classify(executable, await reader.argv(pid))
      if (mode === "unsupported") return
      if (mode === "interactive")
        principal = { pid, startTicks: info.startTicks, bootID }
    }
    if (info.name === "kitty") {
      kitty = { pid, startTicks: info.startTicks, bootID }
      break
    }
    pid = info.parentPID
  }
  return principal ? { process: principal, kitty } : undefined
}

export interface RegisteredBindingMatcher<Client extends string> {
  client: Client
  matcher: BindingMatcher
}
/** One ancestry pass chooses the nearest registered client; never prefer an outer client's shell. */
export async function findRegisteredBinding<Client extends string>(
  registrations: readonly RegisteredBindingMatcher<Client>[],
  reader: ProcessReader = processReader,
  from = process.ppid,
): Promise<{ client: Client; binding: ClientBinding } | undefined> {
  let candidates: RegisteredBindingMatcher<Client>[] = []
  let client: Client | undefined
  const binding = await findClientBinding(
    {
      candidate(name) {
        candidates = registrations.filter((entry) =>
          entry.matcher.candidate(name),
        )
        return candidates.length > 0
      },
      classify(executable, argv) {
        for (const entry of candidates) {
          const mode = entry.matcher.classify(executable, argv)
          if (mode !== undefined) {
            client = entry.client
            return mode
          }
        }
      },
    },
    reader,
    from,
  )
  return binding && client !== undefined ? { client, binding } : undefined
}

export async function bindingAlive(
  binding: ClientBinding,
  reader: ProcessReader = processReader,
): Promise<boolean> {
  try {
    if ((await reader.bootID()) !== binding.process.bootID) return false
    const text = await reader.stat(binding.process.pid)
    const state = text
      .slice(text.lastIndexOf(")") + 1)
      .trim()
      .split(/\s+/)[0]
    return (
      !["Z", "X"].includes(state ?? "") &&
      parseProcStat(text).startTicks === binding.process.startTicks
    )
  } catch {
    return false
  }
}

/** pidfd pins the inspected process, so PID reuse cannot close an unrelated terminal. */
export async function requestBoundExit(
  binding: ClientBinding,
  clientName = "cliente",
): Promise<void> {
  const script = `import os, signal, sys
pid, expected_ticks, expected_boot = int(sys.argv[1]), sys.argv[2], sys.argv[3]
fd = os.pidfd_open(pid)
try:
    with open('/proc/sys/kernel/random/boot_id') as f: boot = f.read().strip()
    with open('/proc/%d/stat' % pid) as f: raw = f.read()
    ticks = raw[raw.rfind(')')+1:].split()[19]
    if boot != expected_boot or ticks != expected_ticks: raise RuntimeError('Tracked process changed')
    signal.pidfd_send_signal(fd, signal.SIGTERM)
finally:
    os.close(fd)
`
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      "python3",
      [
        "-c",
        script,
        String(binding.process.pid),
        binding.process.startTicks,
        binding.process.bootID,
      ],
      {
        stdio: ["ignore", "ignore", "pipe"],
      },
    )
    // Do not leak shell/transcript output into a command error.
    child.stderr?.resume()
    child.once("error", reject)
    child.once("exit", (code) =>
      code === 0
        ? resolve()
        : reject(
            new Error(
              `Estado guardado, pero no se pudo cerrar ${clientName}; puedes salir con /exit`,
            ),
          ),
    )
  })
}
