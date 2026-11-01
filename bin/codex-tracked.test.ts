import { afterEach, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
import { codexThreadColor } from "../lib/codex/thread-color"

const directories: string[] = []
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })
const launcher = resolve(import.meta.dir, "codex-tracked")

test("Kitty desktop PATH can launch Codex from ~/.local/bin", () => {
  const f = fixture({ kittyLinks: true })
  const localBin = join(f.home, ".local", "bin")
  mkdirSync(localBin, { recursive: true })
  writeFileSync(join(localBin, "codex"), readFileSync(join(f.home, "codex")), { mode: 0o700 })
  const id = "01a16938-79b6-7c01-9443-dc773805c05a"
  const result = spawnSync(f.launcher, ["resume", id], {
    env: { ...f.env, HOME: f.home, PATH: "/usr/bin:/bin", TRACKER_TEST_MODE: "passthrough" }, encoding: "utf8",
  })
  expect(result.status).toBe(0)
  expect(result.stdout).toContain("native output")
  expect(JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8")).slice(-2)).toEqual(["resume", id])
})

test.each([
  { args: ["--yolo", "-c", "disable_paste_burst=true"] },
  { args: ["--no-daemon", "resume", "--yolo", "thread-id"] },
])("local launches disable burst-paste detection for co and st (%j)", ({ args }: { args: readonly string[] }) => {
  const f = fixture()
  const result = spawnSync(f.launcher, args, {
    env: { ...f.env, TRACKER_TEST_MODE: "passthrough" }, encoding: "utf8",
  })
  expect(result.status).toBe(0)
  const actual = JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8"))
  expect(actual.slice(0, 2)).toEqual(["-c", "tui.disable_paste_burst=true"])
  expect(actual.slice(2)).toEqual(args.includes("--no-daemon") ? args : ["--no-daemon", ...args])
})

test("desktop launches expose manual tracker commands to child shells", () => {
  const f = fixture()
  const localBin = join(f.home, ".local", "bin")
  mkdirSync(localBin, { recursive: true })
  for (const command of ["archive", "stash", "keep"]) {
    writeFileSync(join(localBin, command), `#!/bin/sh\necho mock-${command}\n`, { mode: 0o700 })
  }
  const result = spawnSync(f.launcher, ["resume", "thread-id"], {
    env: { ...f.env, HOME: f.home, PATH: `${f.home}:/usr/bin:/bin`, TRACKER_TEST_MODE: "manual-commands" }, encoding: "utf8",
  })
  expect(result.status).toBe(0)
  expect(result.stdout).toBe("mock-archive\nmock-stash\nmock-keep\n")
})

function fixture({ missingHelper = false, hangingHelper = false, missingExitHelper = false, failingExitHelper = false, hangingExitHelper = false, noColor = false, kittyLinks = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "tracker-codex-launcher-")); directories.push(home)
  const localLauncher = join(home, "codex-tracked")
  writeFileSync(localLauncher, readFileSync(launcher), { mode: 0o700 })
  const native = join(home, "codex")
  writeFileSync(native, `#!/usr/bin/env python3
import os, sys, json, tty, signal, time, select
with open(os.environ['TRACKER_TEST_ARGUMENTS'],'w') as f: json.dump(sys.argv[1:],f)
mode=os.environ.get('TRACKER_TEST_MODE','normal')
if mode=='passthrough':
    print('native output'); sys.exit(0)
if mode=='manual-commands':
    os.execv('/bin/bash', ['bash', '-c', 'archive && stash && keep'])
tty.setraw(0)
if mode=='nested-keyboard': os.write(1,b'\\x1b[>31u'*4)
os.write(1,b'\\x1b[?1049h\\x1b[?2004h\\x1b[>1u')
if mode=='nested-keyboard': os.write(1,b'\\x1b[>31u'*4)
if mode=='external-zero':
    for sig in (signal.SIGINT,signal.SIGTERM,signal.SIGHUP): signal.signal(sig,lambda *_: sys.exit(0))
with open(os.environ['TRACKER_TEST_READY'],'w') as f: f.write(str(os.getpid()))
if mode.startswith(('archive-title','normal-title')):
    from pathlib import Path
    raw=Path('/proc/self/stat').read_text()
    ticks=raw[raw.rindex(')')+1:].split()[19]
    boot=Path('/proc/sys/kernel/random/boot_id').read_text().strip()
    directory=Path(os.environ['XDG_RUNTIME_DIR'])/'opencode-session-tracker-v2'
    directory.mkdir()
    state={'schemaVersion':1,'sessionID':'00000000-0000-0000-0000-000000000001',
        'binding':{'process':{'pid':os.getpid(),'startTicks':ticks,'bootID':boot}},
        'closedExplicitly':mode.startswith('archive-title'),'autoArchived':mode=='archive-title','exitTitle':'Título de prueba','exitColor':'38;2;148;226;213'}
    if mode=='archive-title-foreign': state['binding']['process']['bootID']='old-boot'
    if mode=='archive-title-manual': state['manualArchived']=True
    if mode=='archive-title-unsafe': state['exitTitle']='Título\\x1b[31m\\ninyectado\\x1b]0;evil\\x07'
    (directory/('.codex-%d-%s.state' % (os.getpid(),ticks))).write_text(json.dumps(state))
    time.sleep(.05)
    if mode.startswith('archive-title'): os.kill(os.getpid(),signal.SIGTERM)
    os.write(1,b'\\x1b[?1049l\\x1b[?2004l')
    print('Token usage: total=42 input=40 output=2')
    print('To continue this session, run:')
    print('  codex resume 00000000-0000-0000-0000-000000000001')
    print('Or run codex resume and select Título de prueba.')
    if mode=='normal-title-warning': print('Unexpected diagnostic')
if mode.startswith('queued-input'):
    if not select.select([0],[],[],3)[0]: sys.exit(22)
    # Leave the terminal's release report unread when the application exits.
    if mode=='queued-input-signal': os.kill(os.getpid(),signal.SIGTERM)
if mode=='signal': os.kill(os.getpid(),signal.SIGTERM)
if mode=='crash': os.kill(os.getpid(),signal.SIGKILL)
if mode=='external-zero':
    while True: time.sleep(.05)
if mode=='ctrl-d':
    if os.read(0,1)!=b'\\x04': sys.exit(23)
if mode=='ctrl-c':
    if os.read(0,1)!=b'\\x03': sys.exit(23)
    os.write(1,b'interrupted-but-open')
    if os.read(0,1)!=b'\\x03': sys.exit(23)
if mode=='wait':
    while True: time.sleep(.05)
if mode=='bootstrap':
    deadline=time.monotonic()+3
    while not os.path.exists(os.environ['TRACKER_TEST_BOOTSTRAP']) and time.monotonic()<deadline: time.sleep(.01)
    if not os.path.exists(os.environ['TRACKER_TEST_BOOTSTRAP']): sys.exit(21)
if mode=='linger': time.sleep(.15)
if mode=='resize':
    import termios
    assert os.isatty(0) and os.isatty(1)
    deadline=time.monotonic()+3
    while termios.tcgetwinsize(1)!=(40,120) and time.monotonic()<deadline: time.sleep(.01)
    assert termios.tcgetwinsize(0)==termios.tcgetwinsize(1)==(40,120)
    os.write(1,b'\\x1b[6n')
    assert select.select([0],[],[],3)[0]
    assert os.read(0,6)==b'\\x1b[1;1R'
sys.exit(7 if mode=='error' else 0)
`)
  chmodSync(native, 0o700)
  if (!missingHelper) writeFileSync(join(home, "codex-bootstrap"), `#!/usr/bin/env python3
import os, sys, json, signal
pid=int(sys.argv[1])
with open('/proc/%d/stat' % pid) as source: raw=source.read()
fields=raw[raw.rfind(')')+1:].split()
payload={'args':sys.argv[1:],'pid':os.getpid(),'parent':os.getppid(),'targetParent':int(fields[1]),
    'targetTicks':fields[19],'sessionLeader':os.getsid(0)==os.getpid(),
    'tty':[os.isatty(fd) for fd in (0,1,2)],'stdinEof':os.read(0,1)==b''}
path=os.environ['TRACKER_TEST_BOOTSTRAP']
with open(path+'.tmp','w') as out: json.dump(payload,out)
os.replace(path+'.tmp',path)
print('private bootstrap output',flush=True)
print('private bootstrap error',file=sys.stderr,flush=True)
if os.environ.get('TRACKER_TEST_HANGING_HELPER')=='1':
    while True: signal.pause()
`, { mode: 0o700 })
  if (!missingExitHelper) writeFileSync(join(home, "codex-exit"), `#!/usr/bin/env python3
import os, sys, json, signal
pid=int(sys.argv[1])
try: os.kill(pid,0); dead=False
except ProcessLookupError: dead=True
with open('/proc/sys/kernel/random/boot_id') as source: boot=source.read().strip()
with open(os.environ['TRACKER_TEST_EXIT'],'w') as out:
    json.dump({'args':sys.argv[1:],'pid':os.getpid(),'parent':os.getppid(),'targetDead':dead,'boot':boot,
        'tty':[os.isatty(fd) for fd in (0,1,2)],'stdinEof':os.read(0,1)==b''},out)
from pathlib import Path
state_path=Path(os.environ['XDG_RUNTIME_DIR'])/'opencode-session-tracker-v2'/('.codex-%s-%s.state' % (sys.argv[1],sys.argv[2]))
if state_path.exists() and os.environ['TRACKER_TEST_EXIT_FAILURE']=='0':
    state=json.loads(state_path.read_text());state['closedExplicitly']=True
    state_path.write_text(json.dumps(state))
print('private exit output',flush=True)
print('private exit error',file=sys.stderr,flush=True)
if os.environ['TRACKER_TEST_EXIT_HANG']=='1':
    while True: signal.pause()
sys.exit(int(os.environ['TRACKER_TEST_EXIT_FAILURE']))
`, { mode: 0o700 })
  const codexHome = join(home, "native-home"), runtime = join(home, "runtime")
  mkdirSync(codexHome, { mode: 0o700 }); mkdirSync(runtime, { mode: 0o700 })
  const env = {
    ...process.env, NO_COLOR: noColor ? "1" : "", KITTY_WINDOW_ID: kittyLinks ? "1" : "", PATH: `${home}:${process.env.PATH}`, CODEX_HOME: codexHome,
    CODEX_SQLITE_HOME: codexHome, XDG_RUNTIME_DIR: runtime, CODEX_THREAD_ID: "", SESSION_TRACKER_INTERNAL_RPC: "",
    TRACKER_TEST_ARGUMENTS: join(home, "args.json"), TRACKER_TEST_READY: join(home, "ready"),
    TRACKER_TEST_BOOTSTRAP: join(home, "bootstrap.json"), TRACKER_TEST_HANGING_HELPER: hangingHelper ? "1" : "0",
    TRACKER_TEST_EXIT: join(home, "exit.json"), TRACKER_TEST_EXIT_FAILURE: failingExitHelper ? "1" : "0",
    TRACKER_TEST_EXIT_HANG: hangingExitHelper ? "1" : "0",
  }
  return { home, env, launcher: localLauncher }
}

function runPTY(mode: string, args: string[] = ["resume", "id with spaces"], options: Parameters<typeof fixture>[0] = {}) {
  const f = fixture(options)
  const harness = `
import os,sys,json,pty,termios,subprocess,select,time,signal,re
master,slave=pty.openpty()
termios.tcsetwinsize(slave,(24,80))
original=termios.tcgetattr(slave)
# Deliberately non-default state proves exact restoration, not stty sane.
original[3] &= ~termios.ECHO
original[6][termios.VINTR]=b'\\x1f'
termios.tcsetattr(slave,termios.TCSANOW,original)
p=subprocess.Popen([sys.argv[1],*json.loads(sys.argv[2])],stdin=slave,stdout=slave,stderr=slave)
output=b''
deadline=time.monotonic()+(12 if os.environ['TRACKER_TEST_EXIT_HANG']=='1' else 5)
sent=False
interrupted=False
cursor_replied=False
try:
 while p.poll() is None and time.monotonic()<deadline:
  if select.select([master],[],[],.02)[0]: output+=os.read(master,65536)
  if os.environ['TRACKER_TEST_MODE']=='wait' and os.path.exists(os.environ['TRACKER_TEST_READY']) and not sent:
   p.send_signal(signal.SIGTERM);sent=True
  if os.environ['TRACKER_TEST_MODE']=='resize' and os.path.exists(os.environ['TRACKER_TEST_READY']) and not sent:
   termios.tcsetwinsize(slave,(40,120));p.send_signal(signal.SIGWINCH);sent=True
  if os.environ['TRACKER_TEST_MODE']=='resize' and b'\\x1b[6n' in output and not cursor_replied:
   os.write(master,b'\\x1b[1;1R');cursor_replied=True
  if os.environ['TRACKER_TEST_MODE'].startswith('queued-input') and os.path.exists(os.environ['TRACKER_TEST_READY']) and not sent:
   os.write(master,b'\\x1b[0;133:3u');sent=True
  if os.environ['TRACKER_TEST_MODE']=='external-zero' and os.path.exists(os.environ['TRACKER_TEST_READY']) and not sent:
   p.send_signal(signal.SIGTERM);sent=True
  if os.environ['TRACKER_TEST_MODE'] in ('ctrl-d','ctrl-c') and os.path.exists(os.environ['TRACKER_TEST_READY']) and not sent:
   os.write(master,b'\\x04' if os.environ['TRACKER_TEST_MODE']=='ctrl-d' else b'\\x03');sent=True
  if os.environ['TRACKER_TEST_MODE']=='ctrl-c' and b'interrupted-but-open' in output and not interrupted:
   assert p.poll() is None and not os.path.exists(os.environ['TRACKER_TEST_EXIT']), 'interrupt closed the conversation'
   interrupted=True;os.write(master,b'\\x03')
 if p.poll() is None: p.kill();raise RuntimeError('launcher hung')
 while select.select([master],[],[],.02)[0]: output+=os.read(master,65536)
 exact=termios.tcgetattr(slave)==original
 queued_input=None
 next_input=None
 if os.environ['TRACKER_TEST_MODE'].startswith('queued-input'):
  inspect=termios.tcgetattr(slave)
  inspect[3] &= ~(termios.ICANON | termios.ECHO)
  inspect[6][termios.VMIN]=0
  inspect[6][termios.VTIME]=0
  # TCSANOW is deliberate: the harness must not flush away the regression.
  termios.tcsetattr(slave,termios.TCSANOW,inspect)
  queued_input=os.read(slave,65536).decode()
  os.write(master,b'next shell command\\n')
  if not select.select([slave],[],[],1)[0]: raise RuntimeError('next shell input lost')
  next_input=os.read(slave,65536).decode()
  termios.tcsetattr(slave,termios.TCSANOW,original)
 # Emulate the protocol's independent stacks, including unbalanced nested pushes.
 stacks={'main':[0],'alternate':[0]}
 screen='main'
 for sequence in re.findall(rb'\\x1b\\[(?:\\?1049[hl]|[<>=][0-9]*u)',output):
  if sequence==b'\\x1b[?1049h': screen='alternate'
  elif sequence==b'\\x1b[?1049l': screen='main'
  else:
   op=sequence[2:3]
   value=int(sequence[3:-1] or (b'1' if op==b'<' else b'0'))
   if op==b'>': stacks[screen].append(value)
   elif op==b'=': stacks[screen][-1]=value
   else: stacks[screen]=stacks[screen][:-value] or [0]
 child_dead=True
 if os.path.exists(os.environ['TRACKER_TEST_READY']):
  with open(os.environ['TRACKER_TEST_READY']) as f: child=int(f.read())
  try: os.kill(child,0);child_dead=False
  except ProcessLookupError: pass
 bootstrap=None
 bootstrap_dead=True
 if os.path.exists(os.environ['TRACKER_TEST_BOOTSTRAP']):
  with open(os.environ['TRACKER_TEST_BOOTSTRAP']) as source: bootstrap=json.load(source)
  try: os.kill(bootstrap['pid'],0);bootstrap_dead=False
  except ProcessLookupError: pass
 finish=None
 finish_dead=True
 if os.path.exists(os.environ['TRACKER_TEST_EXIT']):
  with open(os.environ['TRACKER_TEST_EXIT']) as source: finish=json.load(source)
  try: os.kill(finish['pid'],0);finish_dead=False
  except ProcessLookupError: pass
 print(json.dumps({'result':{'exact':exact,'status':p.returncode,'childDead':child_dead,'cleanup':b'\\x1b[?1049l' in output and b'\\x1b[<u' in output and b'\\x1b[?2004l' in output},
  'bootstrap':bootstrap,'bootstrapDead':bootstrap_dead,'wrapperPID':p.pid,
  'finish':finish,'finishDead':finish_dead,'interrupted':interrupted,'closeWarning':b'no se pudo confirmar el cierre' in output,
  'privateOutput':b'private bootstrap' in output or b'private exit' in output,'queuedInput':queued_input,'nextInput':next_input,
  'output':output.decode(),'keyboardReset':all(stack[-1]==0 for stack in stacks.values())}))
finally:
 if p.poll() is None:p.kill();p.wait()
 if os.path.exists(os.environ['TRACKER_TEST_BOOTSTRAP']):
  with open(os.environ['TRACKER_TEST_BOOTSTRAP']) as source: helper=json.load(source)['pid']
  try: os.kill(helper,signal.SIGKILL)
  except ProcessLookupError: pass
 os.close(master);os.close(slave)
`
  const result = spawnSync("python3", ["-c", harness, f.launcher, JSON.stringify(args)], {
    env: { ...f.env, TRACKER_TEST_MODE: mode }, encoding: "utf8", timeout: options.hangingExitHelper ? 14000 : 8000,
  })
  expect(result.status).toBe(0)
  if (result.status !== 0) throw new Error(result.stderr)
  return { ...JSON.parse(result.stdout), args: JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8")),
    nativePID: Number(readFileSync(f.env.TRACKER_TEST_READY, "utf8")) }
}

for (const [mode, status] of [["normal", 0], ["error", 7], ["signal", 143], ["crash", 137], ["wait", 143], ["external-zero", 0]] as const) {
  test(`launcher restores exact tty modes and terminal protocols after ${mode}`, () => {
    const actual = runPTY(mode)
    expect(actual.result).toEqual({ exact: true, status, childDead: true, cleanup: true })
    expect(actual.args).toEqual(["-c", "tui.disable_paste_burst=true", "--no-daemon", "resume", "id with spaces"])
    expect(actual.finish !== null).toBe(mode === "normal")
    expect(actual.privateOutput).toBe(false)
  })
}

test.each(["ctrl-d", "ctrl-c"])("%s confirms terminal closure only after the native child exits", (mode) => {
  const actual = runPTY(mode, ["--yolo"])
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.finish.targetDead).toBe(true)
  expect(actual.finish.parent).toBe(actual.wrapperPID)
  expect(actual.finish.args[0]).toBe(String(actual.nativePID))
  expect(actual.finish.args[1]).toMatch(/^\d+$/)
  expect(actual.finish.args[2]).toBe(actual.finish.boot)
  expect(actual.finish.tty).toEqual([false, false, false])
  expect(actual.finish.stdinEof).toBe(true)
  expect(actual.interrupted).toBe(mode === "ctrl-c")
  expect(actual.privateOutput).toBe(false)
  expect(actual.closeWarning).toBe(false)
})

test.each([{ missingExitHelper: true }, { failingExitHelper: true }])("a failed finalizer leaves the terminal usable and reports recovery remains pending (%j)", (options) => {
  const actual = runPTY("normal", ["--yolo"], options)
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.closeWarning).toBe(true)
  expect(actual.privateOutput).toBe(false)
})

test("a hanging exit finalizer is stopped and reaped while the terminal is restored", () => {
  const actual = runPTY("normal", ["--yolo"], { hangingExitHelper: true })
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.finishDead).toBe(true)
  expect(actual.closeWarning).toBe(true)
  expect(actual.privateOutput).toBe(false)
}, 15000)

for (const [mode, status] of [["queued-input", 0], ["queued-input-signal", 143]] as const) {
  test(`launcher discards pending release reports after ${mode} without reading later shell input`, () => {
    const actual = runPTY(mode, ["--yolo"])
    expect(actual.result).toEqual({ exact: true, status, childDead: true, cleanup: true })
    expect(actual.queuedInput).toBe("")
    expect(actual.nextInput).toBe("next shell command\n")
  })
}

test("launcher resets enhanced keyboard reporting in both screens despite unmatched pushes", () => {
  const actual = runPTY("nested-keyboard", ["--yolo"])
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.keyboardReset).toBe(true)
})

test("launcher does not duplicate --no-daemon and keeps literal argv", () => {
  expect(runPTY("normal", ["--no-daemon", "resume", "literal $(date); ' quote"]).args)
    .toEqual(["-c", "tui.disable_paste_burst=true", "--no-daemon", "resume", "literal $(date); ' quote"])
})

test("resume bootstraps the exact native child without using or contaminating its terminal", () => {
  const actual = runPTY("bootstrap", ["resume", "--yolo", "0195abcd-ef01-7234-8901-23456789abcd"])
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.bootstrap.args).toEqual([String(actual.nativePID), actual.bootstrap.targetTicks])
  expect(actual.finish.args.slice(0, 2)).toEqual(actual.bootstrap.args)
  expect(actual.bootstrap.parent).toBe(actual.wrapperPID)
  expect(actual.bootstrap.targetParent).toBe(actual.wrapperPID)
  expect(actual.bootstrap.sessionLeader).toBe(true)
  expect(actual.bootstrap.tty).toEqual([false, false, false])
  expect(actual.bootstrap.stdinEof).toBe(true)
  expect(actual.privateOutput).toBe(false)
  expect(actual.bootstrapDead).toBe(true)
})

test("new sessions, prompts and option values named resume never start a bootstrap", () => {
  for (const args of [["--yolo"], ["--model", "resume", "--yolo"], ["--", "resume"], ["--profile", "resume"]]) {
    const actual = runPTY("linger", args)
    expect(actual.result.status).toBe(0)
    expect(actual.bootstrap).toBeNull()
  }
})

test("a missing bootstrap helper does not prevent Codex or terminal cleanup", () => {
  const actual = runPTY("linger", ["resume", "--yolo", "thread-id"], { missingHelper: true })
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.bootstrap).toBeNull()
  expect(actual.privateOutput).toBe(false)
})

test("a bootstrap still running when Codex exits is cancelled and reaped", () => {
  const actual = runPTY("bootstrap", ["resume", "thread-id"], { hangingHelper: true })
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.bootstrap).not.toBeNull()
  expect(actual.bootstrapDead).toBe(true)
})

test("noninteractive commands and remote clients pass through without terminal control or extra options", () => {
  for (const args of [["app-server", "--stdio"], ["exec", "hello"], ["--version"], ["--remote", "unix://socket", "resume", "id"], ["resume", "id", "--remote=unix://socket"], ["resume", "--help"], ["-C", "/some path", "archive", "id"]]) {
    const f = fixture()
    const result = spawnSync(f.launcher, args, { env: { ...f.env, TRACKER_TEST_MODE: "passthrough" }, encoding: "utf8" })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("native output\n")
    expect(JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8"))).toEqual(args)
    expect(existsSync(f.env.TRACKER_TEST_BOOTSTRAP)).toBe(false)
    expect(existsSync(f.env.TRACKER_TEST_EXIT)).toBe(false)
  }
})

test("resume without a terminal passes through without a bootstrap process", () => {
  const f = fixture()
  const result = spawnSync(f.launcher, ["resume", "thread-id"], { env: { ...f.env, TRACKER_TEST_MODE: "passthrough" }, encoding: "utf8" })
  expect(result.status).toBe(0)
  expect(result.stdout).toBe("native output\n")
  expect(existsSync(f.env.TRACKER_TEST_BOOTSTRAP)).toBe(false)
  expect(existsSync(f.env.TRACKER_TEST_EXIT)).toBe(false)
  expect(JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8"))).toEqual(["-c", "tui.disable_paste_burst=true", "--no-daemon", "resume", "thread-id"])
})

test("archived exit prints the conversation in its Codex identity color after restoring the screen", () => {
  const actual = runPTY("archive-title", ["--yolo"])
  const color = codexThreadColor("00000000-0000-0000-0000-000000000001")
  const title = `\x1b[${color}mTítulo de prueba\x1b[0m`
  expect(actual.result).toEqual({ exact: true, status: 143, childDead: true, cleanup: true })
  expect(actual.output).toContain(`\x1b[90mAuto-archived.\x1b[0m\r\nco resume \x1b[${color}m00000000-0000-0000-0000-000000000001\x1b[0m\r\n${title}`)
  expect(actual.output.indexOf(title)).toBeGreaterThan(actual.output.lastIndexOf("\x1b[?1049l"))
  expect(actual.finish).toBeNull()
})

test("a local Qwen exit offers the local resume alias", () => {
  for (const model of ["qwen3:14b", "qwen3-loc:14b"]) {
    const actual = runPTY("archive-title", ["--yolo", "--oss", "--local-provider", "ollama", "--model", model])
    expect(actual.output).toContain("loc resume ")
    expect(actual.output).not.toContain("co resume ")
  }
})

test("manual archive prints Archived in the same gray and respects NO_COLOR", () => {
  const actual = runPTY("archive-title-manual", ["--yolo"])
  expect(actual.output).toContain("\x1b[90mArchived.\x1b[0m\r\nco resume ")
  expect(actual.output).not.toContain("Auto-archived.")
  const plain = runPTY("archive-title-manual", ["--yolo"], { noColor: true })
  expect(plain.output).toContain("Archived.\r\nco resume ")
  expect(plain.output).not.toContain("\x1b[90m")
})

test("exit title ignores foreign process state and strips terminal controls from titles", () => {
  expect(runPTY("archive-title-foreign", ["--yolo"]).output).not.toContain("co resume ")
  const actual = runPTY("archive-title-unsafe", ["--yolo"])
  expect(actual.output).toContain("Título inyectado")
  expect(actual.output).not.toContain("\x1b[31m")
  expect(actual.output).not.toContain("\x1b]0;evil")
  const plain = runPTY("archive-title", ["--yolo"], { noColor: true })
  expect(plain.output).toContain("Auto-archived.\r\nco resume 00000000-0000-0000-0000-000000000001\r\nTítulo de prueba")
  expect(plain.output).not.toContain("\x1b[38;2;")
})

test("normal exit replaces native usage and resume text with the colored ID and title", () => {
  const actual = runPTY("normal-title", ["--yolo"])
  const color = codexThreadColor("00000000-0000-0000-0000-000000000001")
  expect(actual.output).toContain(`co resume \x1b[${color}m00000000-0000-0000-0000-000000000001\x1b[0m\r\n\x1b[${color}mTítulo de prueba\x1b[0m`)
  for (const text of ["Token usage:", "To continue this session", "Or run codex", "Auto-archived.", "Conversación:"]) {
    expect(actual.output).not.toContain(text)
  }
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
})

test("Kitty resume links wrap only the command and preserve its displayed identity colors", () => {
  const id = "00000000-0000-0000-0000-000000000001"
  const color = codexThreadColor(id)
  const start = `\x1b]8;;codex-session:///${id}\x1b\\`
  const end = "\x1b]8;;\x1b\\"
  for (const mode of ["normal-title", "archive-title"]) {
    const actual = runPTY(mode, ["--yolo"], { kittyLinks: true })
    expect(actual.output).toContain(`${start}co resume \x1b[${color}m${id}\x1b[0m${end}\r\n\x1b[${color}mTítulo de prueba\x1b[0m`)
    expect(actual.output).not.toContain("To continue this session")
  }
  expect(runPTY("normal-title", ["--yolo"]).output).not.toContain("\x1b]8;;")
  const plain = runPTY("normal-title", ["--yolo"], { kittyLinks: true, noColor: true })
  expect(plain.output).toContain(`${start}co resume ${id}${end}\r\nTítulo de prueba`)
})

test("output relay propagates window size and terminal replies remain on native stdin", () => {
  expect(runPTY("resize", ["--yolo"]).result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
})

test("unrecognized native exit text and failed tracking retain the original resume hint", () => {
  const warning = runPTY("normal-title-warning", ["--yolo"])
  expect(warning.output).toContain("Unexpected diagnostic")
  expect(warning.output).toContain("To continue this session")
  const failed = runPTY("normal-title", ["--yolo"], { failingExitHelper: true })
  expect(failed.output).toContain("To continue this session")
  expect(failed.output).not.toContain("co resume ")
})

test("footer recognition is independent of read boundaries and never strips active UI text", () => {
  const result = spawnSync("python3", ["-c", `
import runpy,sys
Filter=runpy.run_path(sys.argv[1])['ExitOutput']
footer=b'Token usage: total=42 input=40 output=2\\nTo continue this session, run:\\n  codex resume abc-123\\nOr run codex resume and select Title.\\n'
end=b'\\x1b[?2004l'
for n in range(1,len(footer)+len(end)):
    chunks=[];f=Filter(chunks.append);data=end+footer
    for i in range(0,len(data),n): f.feed(data[i:i+n])
    f.finish(True)
    assert b''.join(chunks)==end
for data,replace in [(footer,True),(end+footer,False),(end+footer+b'unknown warning\\n',True),
                     (end+footer+b'\\x1b[?2004hactive UI',True), (end+footer+b'x'*70000,True)]:
    chunks=[];f=Filter(chunks.append);f.feed(data);f.finish(replace)
    assert b''.join(chunks)==data
chunks=[];f=Filter(chunks.append);f.feed(end+b'editor or shell output\\n')
assert b''.join(chunks)==end+b'editor or shell output\\n'
` , launcher], { encoding: "utf8" })
  expect(result.stderr).toBe("")
  expect(result.status).toBe(0)
})
