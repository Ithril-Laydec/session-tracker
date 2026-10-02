import { expect, test } from "bun:test"
import { join } from "node:path"

// Exercise the real Bash wrapper, Bun TTY adapter and SQLite reader. Desktop
// ports are disabled; the only launcher is a fixture that records the handoff.
const driver = String.raw`
import errno, fcntl, json, os, pty, re, select, signal, sqlite3, struct, sys, tempfile, termios, time

wrapper, columns, postprocess = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
mutations = len(sys.argv) > 4 and sys.argv[4] == "1"
height = 18
with tempfile.TemporaryDirectory(prefix="st-v2-pty-") as root:
    path = os.path.join(root, "opencode.db")
    db = sqlite3.connect(path)
    db.execute("CREATE TABLE session(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT, time_archived INTEGER, time_updated INTEGER)")
    state = json.dumps({"ithril.session-tracker-v2": {"schemaVersion": 1, "sessionID": "ses_main", "lifecycle": "open", "terminal": "open", "priority": 5}})
    db.executemany("INSERT INTO session VALUES(?,?,?,?,?,NULL,?)", [
        ("ses_main", None, root, "Main conversation", state, 200),
        ("ses_legacy", None, root, "Legacy conversation", None, 100),
        ("ses_child", "ses_main", root, "Hidden child", None, 300),
    ])
    if mutations:
        second = json.dumps({"ithril.session-tracker-v2": {"schemaVersion": 1, "sessionID": "ses_second", "lifecycle": "open", "terminal": "open", "priority": 5}})
        db.execute("INSERT INTO session VALUES(?,NULL,?,?,?,NULL,90)", ("ses_second", root, "Other active conversation", second))
        single = json.dumps({"ithril.session-tracker-v2": {"schemaVersion": 1, "sessionID": "ses_single", "lifecycle": "open", "terminal": "open", "priority": 9}})
        os.mkdir(os.path.join(root, "single"))
        db.execute("INSERT INTO session VALUES(?,NULL,?,?,?,NULL,80)", ("ses_single", os.path.join(root, "single"), "Single conversation", single))
    db.commit()
    db.close()
    before = open(path, "rb").read()
    launch_log = os.path.join(root, "launched.json")
    launcher = os.path.join(root, "launcher")
    with open(launcher, "w") as out:
        out.write("#!" + sys.executable + "\nimport json,os,sys,termios\n")
        out.write("with open(os.environ['ST_PTY_LOG'],'w') as out: json.dump({'args':sys.argv[1:],'cwd':os.getcwd(),'profile':os.environ.get('OC_PROFILE'),'canonical':bool(termios.tcgetattr(0)[3]&termios.ICANON)},out)\n")
    os.chmod(launcher, 0o700)
    if mutations:
        runtime = os.path.join(root, "runtime")
        snapshots = os.path.join(runtime, "opencode-session-tracker-v2")
        os.makedirs(snapshots)
        boot = open("/proc/sys/kernel/random/boot_id").read().strip()
        ticks = open("/proc/self/stat").read().rsplit(")", 1)[1].split()[19]
        identity = {"pid": os.getpid(), "startTicks": ticks, "bootID": boot}
        for sid in ["ses_main", "ses_second"]:
            with open(os.path.join(snapshots, sid + ".json"), "w") as out:
                json.dump({"schemaVersion": 1, "instanceID": sid, "process": identity, "kitty": None,
                    "observation": {"sessionID": sid, "directory": root, "title": sid, "lifecycle": "open", "terminal": "open", "activity": "stopped", "observedAt": 1}}, out)
        fake_bin = os.path.join(root, "bin")
        os.mkdir(fake_bin)
        with open(os.path.join(fake_bin, "i3-msg"), "w") as out:
            out.write("#!" + sys.executable + "\nimport signal\nprint('{\"success\":true}',flush=True)\nsignal.pause()\n")
        os.chmod(os.path.join(fake_bin, "i3-msg"), 0o700)
    pid, master = pty.fork()
    if pid == 0:
        os.chdir(root)
        fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", height, columns, 0, 0))
        attrs = termios.tcgetattr(0)
        if postprocess:
            attrs[1] |= termios.OPOST | termios.ONLCR
        else:
            attrs[1] &= ~termios.OPOST
        termios.tcsetattr(0, termios.TCSANOW, attrs)
        env = os.environ.copy()
        env.pop("XDG_RUNTIME_DIR", None)
        if mutations:
            env["XDG_RUNTIME_DIR"] = runtime
            env["PATH"] = fake_bin + os.pathsep + env.get("PATH", "")
        env.update(TERM="xterm-256color", SESSION_TRACKER_LAUNCHER=launcher, ST_PTY_LOG=launch_log)
        os.execve(wrapper, [wrapper, "--db", path], env)
    data = b""
    reaped = False
    def read():
        global data
        if select.select([master], [], [], 0.05)[0]:
            try:
                data += os.read(master, 65536)
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
    def frame():
        text = data.decode("utf-8", "replace").rsplit("\x1b[H\x1b[2J", 1)[-1]
        return re.sub(r"\x1b\[[0-9;?]*[A-Za-z]", "", text)
    def wait_for(predicate):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            read()
            if predicate(frame()):
                return frame()
        raise AssertionError("Selector did not reach expected frame: " + repr(frame()))
    def conversation_rows(text):
        rows = []
        for line in text.replace("\r", "").split("\n"):
            match = re.match(r"^[> ] ([▶■? ]) ([●○ ]) (.{8}) .+ OpenCode$", line)
            if match and match[3].strip() in ["open", "archived", "stash"]:
                rows.append(line)
        return rows
    try:
        count = 4 if mutations else 2
        screen = wait_for(lambda text: len(conversation_rows(text)) == count and "Le" in conversation_rows(text)[1]
            and "loading" not in text.lower())
        assert "Hidden child" not in screen, screen
        # Explicit CR is essential with OPOST disabled. Otherwise every row
        # begins where the previous one ended, even if its text exists in stdout.
        assert not re.search(r"(?<!\r)\n", screen), repr(screen)
        lines = screen.replace("\r", "").split("\n")
        assert len(lines) <= height, lines
        assert all(len(line) <= columns for line in lines), lines
        assert "Ma" in conversation_rows(screen)[0], screen
        assert len(conversation_rows(screen)) == count, "Each conversation must occupy one row: " + screen
        assert conversation_rows(screen)[1][2:6] == "    ", "Untracked history must leave A/T blank: " + screen
        assert conversation_rows(screen)[0][2] == ("■" if mutations else " "), screen
        assert conversation_rows(screen)[0][4] == "●", screen
        assert "open" in screen, screen
        assert ("4 sessions" if mutations else "2 sessions") in screen, screen
        initial_screen = lines
        if columns == 40 and not mutations:
            # Real SIGWINCH must rebuild the table without losing the selected ID.
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", height, 100, 0, 0))
            wide = wait_for(lambda text: "Main conversation" in text and "Legacy conversation" in text)
            assert len(conversation_rows(wide)) == count, wide
            assert conversation_rows(wide)[0].startswith("> "), wide
            assert all(len(line) <= 100 for line in wide.replace("\r", "").split("\n")), wide
            fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", height, 40, 0, 0))
            narrow = wait_for(lambda text: len(conversation_rows(text)) == count and "Main conversation" not in text
                and all(len(line) <= 40 for line in text.replace("\r", "").split("\n")))
            assert conversation_rows(narrow)[0].startswith("> "), narrow
        # Native sessions with no v2 state must also be searchable and resumable.
        os.write(master, b"/legacy")
        wait_for(lambda text: f"1 of {count} sessions" in text and len(conversation_rows(text)) == 1 and "Le" in conversation_rows(text)[0])
        os.write(master, b"\r")
        wait_for(lambda text: "Filter: legacy" in text)
        assert not os.path.exists(launch_log), "Enter in search must return to navigation"
        if mutations:
            def stored(sid):
                with sqlite3.connect(path) as db:
                    return json.loads(db.execute("SELECT metadata FROM session WHERE id=?", (sid,)).fetchone()[0] or "{}").get("ithril.session-tracker-v2", {})
            for lifecycle in ["archived", "stashed", "open"]:
                os.write(master, b"\t")
                label = "stash" if lifecycle == "stashed" else lifecycle
                wait_for(lambda text: "saving" not in text and "loading" not in text and "Action failed" not in text
                    and stored("ses_legacy").get("lifecycle") == lifecycle and re.search(r"^> .*\b" + label + r"\b", text, re.M))
                assert "terminal" not in stored("ses_legacy"), "Tab invented a closed terminal"
            os.write(master, b"p")
            wait_for(lambda text: "Priority Mode" in text and "2 conversations" in text and "Single conversation" in text
                and "2 directories" in text)
            os.write(master, b"j")
            wait_for(lambda text: re.search(r"^>\s+5\s+2 conversations", text, re.M))
            # Each press changes only this directory by one. It can stop in
            # the gap below nine without altering the neighboring directory.
            for priority in [6, 7]:
                os.write(master, b"\x1bk")
                wait_for(lambda text: stored("ses_main").get("priority") == priority
                    and "saving" not in text and "loading" not in text
                    and re.search(r"^>\s+" + str(priority) + r"\s+2 conversations", text, re.M))
                assert stored("ses_single").get("priority") == 9
                assert frame().index("Single conversation") < frame().index("2 conversations")
            os.write(master, b"\x1bj")
            wait_for(lambda text: stored("ses_main").get("priority") == 6
                and "saving" not in text and "loading" not in text
                and re.search(r"^>\s+6\s+2 conversations", text, re.M))
            os.write(master, b"/main\r")
            wait_for(lambda text: "Filter: main" in text)
            # Crossing the neighbor's priority and raising the first row keeps
            # the selection, even with a filtered view and only two directories.
            for priority in range(7, 11):
                os.write(master, b"\x1bk")
                wait_for(lambda text: stored("ses_main").get("priority", 0) == priority
                    and "saving" not in text and "loading" not in text
                    and re.search(r"^>\s+" + str(priority) + r"\s+2 conversations", text, re.M))
            assert stored("ses_main")["directoryPriority"]["value"] == 10
            assert stored("ses_single").get("priority", 0) == 9
            # Enter on a group opens its exact terminal-open conversations;
            # the legacy row has unknown terminal intent and must stay out.
            os.write(master, b"\r")
            wait_for(lambda text: "Priority Mode" not in text and "Main conversation" in text and "Other active conversation" in text)
            assert "Legacy conversation" not in frame() and "Single conversation" not in frame()
            os.write(master, b"\x1b")
            wait_for(lambda text: "Priority Mode" in text and "2 conversations" in text)
            os.write(master, b"p/legacy\r")
            wait_for(lambda text: "Filter: legacy" in text)
        os.write(master, b"\r")
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            read()
            done, status = os.waitpid(pid, os.WNOHANG)
            if done:
                reaped = True
                assert os.waitstatus_to_exitcode(status) == 0, data
                break
        assert reaped, "Wrapper did not exit after fixture launcher"
        with open(launch_log) as source:
            launched = json.load(source)
        assert launched == {"args": ["--session", "ses_legacy"], "cwd": root, "profile": "personal", "canonical": True}, launched
        if not mutations:
            assert open(path, "rb").read() == before, "Listing changed the native DB"
        assert b"\x1b[?1049l" in data and b"\x1b[?25h" in data, "Terminal not restored"
        print(json.dumps({"columns": columns, "postprocess": postprocess, "screen": initial_screen}))
    finally:
        if not reaped:
            os.killpg(pid, signal.SIGKILL)
            os.waitpid(pid, 0)
        os.close(master)
`

for (const [columns, postprocess, mutations] of [[40, 1, 0], [60, 1, 0], [100, 1, 0], [60, 0, 0], [100, 1, 1]]) {
  test(`real selector renders ${columns} columns (OPOST=${postprocess}, mutations=${mutations}) and resumes native history`, async () => {
    const child = Bun.spawn(["python3", "-c", driver, join(import.meta.dir, "st"), String(columns), String(postprocess), String(mutations)], {
      stdin: "ignore", stdout: "pipe", stderr: "pipe",
    })
    const [code, stdout, stderr] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    expect(stderr).toBe("")
    expect(code).toBe(0)
    expect(JSON.parse(stdout).columns).toBe(columns)
  }, 15000)
}
