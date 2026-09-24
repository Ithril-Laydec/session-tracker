import { afterEach, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"

const directories: string[] = []
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }) })
const launcher = resolve(import.meta.dir, "codex-tracked")

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "tracker-codex-launcher-")); directories.push(home)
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
sys.exit(7 if mode=='error' else 0)
`)
  chmodSync(native, 0o700)
  const env = { ...process.env, PATH: `${home}:${process.env.PATH}`, TRACKER_TEST_ARGUMENTS: join(home, "args.json"), TRACKER_TEST_READY: join(home, "ready") }
  return { home, env }
}

function runPTY(mode: string, args: string[] = ["resume", "id with spaces"]) {
  const f = fixture()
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
 print(json.dumps({'exact':exact,'status':p.returncode,'childDead':child_dead,'cleanup':b'\\x1b[?1049l' in output and b'\\x1b[<u' in output and b'\\x1b[?2004l' in output}))
finally:
 if p.poll() is None:p.kill();p.wait()
 os.close(master);os.close(slave)
`
  const result = spawnSync("python3", ["-c", harness, launcher, JSON.stringify(args)], {
    env: { ...f.env, TRACKER_TEST_MODE: mode }, encoding: "utf8", timeout: 8000,
  })
  expect(result.status).toBe(0)
  if (result.status !== 0) throw new Error(result.stderr)
  return { result: JSON.parse(result.stdout), args: JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8")) }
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

test("noninteractive commands and remote clients pass through without terminal control or extra options", () => {
  for (const args of [["app-server", "--stdio"], ["exec", "hello"], ["--version"], ["--remote", "unix://socket", "resume", "id"], ["resume", "id", "--remote=unix://socket"], ["resume", "--help"], ["-C", "/some path", "archive", "id"]]) {
    const f = fixture()
    const result = spawnSync(launcher, args, { env: { ...f.env, TRACKER_TEST_MODE: "passthrough" }, encoding: "utf8" })
    expect(result.status).toBe(0)
    expect(result.stdout).toBe("native output\n")
    expect(JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8"))).toEqual(args)
  }
})
