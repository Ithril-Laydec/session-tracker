import { afterEach, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"

const directories: string[] = []
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })
const launcher = resolve(import.meta.dir, "codex-tracked")

function fixture({ missingHelper = false, hangingHelper = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), "tracker-codex-launcher-")); directories.push(home)
  const localLauncher = join(home, "codex-tracked")
  writeFileSync(localLauncher, readFileSync(launcher), { mode: 0o700 })
  const native = join(home, "codex")
  writeFileSync(native, `#!/usr/bin/env python3
import os, sys, json, tty, signal, time
with open(os.environ['TRACKER_TEST_ARGUMENTS'],'w') as f: json.dump(sys.argv[1:],f)
mode=os.environ.get('TRACKER_TEST_MODE','normal')
if mode=='passthrough':
    print('native output'); sys.exit(0)
tty.setraw(0)
os.write(1,b'\\x1b[?1049h\\x1b[?2004h\\x1b[>1u')
with open(os.environ['TRACKER_TEST_READY'],'w') as f: f.write(str(os.getpid()))
if mode=='signal': os.kill(os.getpid(),signal.SIGTERM)
if mode=='wait':
    while True: time.sleep(.05)
if mode=='bootstrap':
    deadline=time.monotonic()+3
    while not os.path.exists(os.environ['TRACKER_TEST_BOOTSTRAP']) and time.monotonic()<deadline: time.sleep(.01)
    if not os.path.exists(os.environ['TRACKER_TEST_BOOTSTRAP']): sys.exit(21)
if mode=='linger': time.sleep(.15)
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
  const codexHome = join(home, "native-home"), runtime = join(home, "runtime")
  mkdirSync(codexHome, { mode: 0o700 }); mkdirSync(runtime, { mode: 0o700 })
  const env = {
    ...process.env, PATH: `${home}:${process.env.PATH}`, CODEX_HOME: codexHome,
    CODEX_SQLITE_HOME: codexHome, XDG_RUNTIME_DIR: runtime, CODEX_THREAD_ID: "", SESSION_TRACKER_INTERNAL_RPC: "",
    TRACKER_TEST_ARGUMENTS: join(home, "args.json"), TRACKER_TEST_READY: join(home, "ready"),
    TRACKER_TEST_BOOTSTRAP: join(home, "bootstrap.json"), TRACKER_TEST_HANGING_HELPER: hangingHelper ? "1" : "0",
  }
  return { home, env, launcher: localLauncher }
}

function runPTY(mode: string, args: string[] = ["resume", "id with spaces"], options: Parameters<typeof fixture>[0] = {}) {
  const f = fixture(options)
  const harness = `
import os,sys,json,pty,termios,subprocess,select,time,signal
master,slave=pty.openpty()
original=termios.tcgetattr(slave)
# Deliberately non-default state proves exact restoration, not stty sane.
original[3] &= ~termios.ECHO
original[6][termios.VINTR]=b'\\x1f'
termios.tcsetattr(slave,termios.TCSANOW,original)
p=subprocess.Popen([sys.argv[1],*json.loads(sys.argv[2])],stdin=slave,stdout=slave,stderr=slave)
output=b''
deadline=time.monotonic()+5
sent=False
try:
 while p.poll() is None and time.monotonic()<deadline:
  if select.select([master],[],[],.02)[0]: output+=os.read(master,65536)
  if os.environ['TRACKER_TEST_MODE']=='wait' and os.path.exists(os.environ['TRACKER_TEST_READY']) and not sent:
   p.send_signal(signal.SIGTERM);sent=True
 if p.poll() is None: p.kill();raise RuntimeError('launcher hung')
 while select.select([master],[],[],.02)[0]: output+=os.read(master,65536)
 exact=termios.tcgetattr(slave)==original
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
 print(json.dumps({'result':{'exact':exact,'status':p.returncode,'childDead':child_dead,'cleanup':b'\\x1b[?1049l' in output and b'\\x1b[<u' in output and b'\\x1b[?2004l' in output},
  'bootstrap':bootstrap,'bootstrapDead':bootstrap_dead,'wrapperPID':p.pid,
  'privateOutput':b'private bootstrap' in output}))
finally:
 if p.poll() is None:p.kill();p.wait()
 if os.path.exists(os.environ['TRACKER_TEST_BOOTSTRAP']):
  with open(os.environ['TRACKER_TEST_BOOTSTRAP']) as source: helper=json.load(source)['pid']
  try: os.kill(helper,signal.SIGKILL)
  except ProcessLookupError: pass
 os.close(master);os.close(slave)
`
  const result = spawnSync("python3", ["-c", harness, f.launcher, JSON.stringify(args)], {
    env: { ...f.env, TRACKER_TEST_MODE: mode }, encoding: "utf8", timeout: 8000,
  })
  expect(result.status).toBe(0)
  if (result.status !== 0) throw new Error(result.stderr)
  return { ...JSON.parse(result.stdout), args: JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8")),
    nativePID: Number(readFileSync(f.env.TRACKER_TEST_READY, "utf8")) }
}

for (const [mode, status] of [["normal", 0], ["error", 7], ["signal", 143], ["wait", 143]] as const) {
  test(`launcher restores exact tty modes and terminal protocols after ${mode}`, () => {
    const actual = runPTY(mode)
    expect(actual.result).toEqual({ exact: true, status, childDead: true, cleanup: true })
    expect(actual.args).toEqual(["--no-daemon", "resume", "id with spaces"])
  })
}

test("launcher does not duplicate --no-daemon and keeps literal argv", () => {
  expect(runPTY("normal", ["--no-daemon", "resume", "literal $(date); ' quote"]).args)
    .toEqual(["--no-daemon", "resume", "literal $(date); ' quote"])
})

test("resume bootstraps the exact native child without using or contaminating its terminal", () => {
  const actual = runPTY("bootstrap", ["resume", "--yolo", "0195abcd-ef01-7234-8901-23456789abcd"])
  expect(actual.result).toEqual({ exact: true, status: 0, childDead: true, cleanup: true })
  expect(actual.bootstrap.args).toEqual([String(actual.nativePID), actual.bootstrap.targetTicks])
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
  }
})

test("resume without a terminal passes through without a bootstrap process", () => {
  const f = fixture()
  const result = spawnSync(f.launcher, ["resume", "thread-id"], { env: { ...f.env, TRACKER_TEST_MODE: "passthrough" }, encoding: "utf8" })
  expect(result.status).toBe(0)
  expect(result.stdout).toBe("native output\n")
  expect(existsSync(f.env.TRACKER_TEST_BOOTSTRAP)).toBe(false)
  expect(JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8"))).toEqual(["--no-daemon", "resume", "thread-id"])
})
