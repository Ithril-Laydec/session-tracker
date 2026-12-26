import { expect } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { spawnSync } from "node:child_process"
const directories: string[] = []
/** Every process a fixture starts inherits its private XDG_RUNTIME_DIR, whatever its parent.
 * A test that fails or times out kills the harness before its own cleanup runs; without this
 * the wrapper and a client that ignores SIGTERM survive and later hold the login session. */
export function killFixtureProcesses(home: string) {
  const marker = `XDG_RUNTIME_DIR=${join(home, "runtime")}`
  for (const entry of readdirSync("/proc")) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue
    try {
      if (readFileSync(`/proc/${entry}/environ`, "utf8").split("\0").includes(marker)) process.kill(Number(entry), "SIGKILL")
    } catch { /* Gone already, or another user's process. */ }
  }
}
/** Bun loads this module once per run, so a hook registered here would only cover the first
 * test file that imports it: every test file registers `afterEach(cleanFixtures)` itself. */
export function cleanFixtures() { for (const path of directories.splice(0)) { killFixtureProcesses(path); rmSync(path, { recursive: true, force: true }) } }
export function fixture({ missingHelper = false, hangingHelper = false, missingExitHelper = false, failingExitHelper = false, hangingExitHelper = false, noColor = false, kittyLinks = false, client = "codex" } = {}) {
  const home = mkdtempSync(join(tmpdir(), "tracker-codex-launcher-")); directories.push(home)
  const localLauncher = join(home, `${client}-tracked`)
  writeFileSync(localLauncher, readFileSync(resolve(import.meta.dir, "..", `${client}-tracked`)), { mode: 0o700 })
  for (const module of ["tracked_terminal.py", "codex_terminal.py", "claude_terminal.py", "claude_trust.py"]) writeFileSync(join(home, module), readFileSync(resolve(import.meta.dir, "..", module)))
  const native = join(home, client)
  writeFileSync(native, `#!/usr/bin/env python3
import os, sys, json, tty, signal, time, select
with open(os.environ['TRACKER_TEST_ARGUMENTS'],'w') as f: json.dump(sys.argv[1:],f)
mode=os.environ.get('TRACKER_TEST_MODE','normal')
client=os.environ.get('TRACKER_TEST_CLIENT','codex')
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
if mode=='ignore-signal':
    for sig in (signal.SIGTERM,signal.SIGHUP): signal.signal(sig,signal.SIG_IGN)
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
    if mode=='archive-title-foreign' or mode.endswith('foreign-binding'): state['binding']['process']['bootID']='old-boot'
    if mode=='archive-title-manual': state['manualArchived']=True
    if mode=='archive-title-unsafe': state['exitTitle']='Título\\x1b[31m\\ninyectado\\x1b]0;evil\\x07'
    (directory/('.%s-%d-%s.state' % (client,os.getpid(),ticks))).write_text(json.dumps(state))
    time.sleep(.05)
    if mode.startswith('archive-title-footer'):
        os.write(1,b'\\x1b[?2004l\\x1b[<u\\x1b[?25h\\x1b7\\x1b[r\\x1b8\\x1b]0;\\x07\\r\\n')
        resume_id='00000000-0000-0000-0000-000000000002' if mode.endswith('foreign-id') else state['sessionID']
        footer=('\\x1b[2mResume this session with:\\nclaude --resume '+resume_id+'\\n\\x1b[22m').encode()
        for i in range(0,len(footer),5):
            os.write(1,footer[i:i+5]);time.sleep(.001)
        os.write(1,b'\\x1b[?25h')
        if mode.endswith('warning'): os.write(1,b'Unexpected diagnostic\\n')
        if mode.endswith('stderr'): os.write(2,b'Important stderr diagnostic\\n')
    if mode.startswith('archive-title'): os.kill(os.getpid(),signal.SIGTERM)
    os.write(1,b'\\x1b[?1049l\\x1b[?2004l')
    if client=='codex': print('Token usage: total=42 input=40 output=2')
    if client=='codex': print('To continue this session, run:')
    if client=='codex': print('  codex resume 00000000-0000-0000-0000-000000000001')
    if client=='codex': print('Or run codex resume and select Título de prueba.')
    if mode=='normal-title-warning': print('Unexpected diagnostic')
if mode.startswith('queued-input'):
    if not select.select([0],[],[],3)[0]: sys.exit(22)
    # Leave the terminal's release report unread when the application exits.
    if mode=='queued-input-signal': os.kill(os.getpid(),signal.SIGTERM)
if mode=='signal': os.kill(os.getpid(),signal.SIGTERM)
if mode=='crash': os.kill(os.getpid(),signal.SIGKILL)
if mode in ('external-zero','ignore-signal'):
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
  if (!missingExitHelper) writeFileSync(join(home, `${client}-exit`), `#!/usr/bin/env python3
import os, sys, json, signal
pid=int(sys.argv[1])
try: os.kill(pid,0); dead=False
except ProcessLookupError: dead=True
with open('/proc/sys/kernel/random/boot_id') as source: boot=source.read().strip()
with open(os.environ['TRACKER_TEST_EXIT'],'w') as out:
    json.dump({'args':sys.argv[1:],'pid':os.getpid(),'parent':os.getppid(),'targetDead':dead,'boot':boot,
        'tty':[os.isatty(fd) for fd in (0,1,2)],'stdinEof':os.read(0,1)==b''},out)
from pathlib import Path
state_path=Path(os.environ['XDG_RUNTIME_DIR'])/'opencode-session-tracker-v2'/('.%s-%s-%s.state' % (os.environ['TRACKER_TEST_CLIENT'],sys.argv[1],sys.argv[2]))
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
    TRACKER_TEST_CLIENT: client,
    TRACKER_TEST_ARGUMENTS: join(home, "args.json"), TRACKER_TEST_READY: join(home, "ready"),
    TRACKER_TEST_BOOTSTRAP: join(home, "bootstrap.json"), TRACKER_TEST_HANGING_HELPER: hangingHelper ? "1" : "0",
    TRACKER_TEST_EXIT: join(home, "exit.json"), TRACKER_TEST_EXIT_FAILURE: failingExitHelper ? "1" : "0",
    TRACKER_TEST_EXIT_HANG: hangingExitHelper ? "1" : "0",
  }
  return { home, env, launcher: localLauncher }
}

export function runPTY(mode: string, args: string[] = ["resume", "id with spaces"], options: Parameters<typeof fixture>[0] = {}) {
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
  if os.environ['TRACKER_TEST_MODE'] in ('external-zero','ignore-signal') and os.path.exists(os.environ['TRACKER_TEST_READY']) and not sent:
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
    env: { TRACKER_SIGNAL_GRACE_SECONDS: "0.3", ...f.env, TRACKER_TEST_MODE: mode }, encoding: "utf8", timeout: options.hangingExitHelper ? 14000 : 8000,
  })
  // Here as well as in afterEach: a test that times out may never reach its hooks.
  killFixtureProcesses(f.home)
  expect(result.status).toBe(0)
  if (result.status !== 0) throw new Error(result.stderr)
  return { ...JSON.parse(result.stdout), args: JSON.parse(readFileSync(f.env.TRACKER_TEST_ARGUMENTS, "utf8")),
    nativePID: Number(readFileSync(f.env.TRACKER_TEST_READY, "utf8")) }
}
