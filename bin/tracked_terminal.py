"""Shared terminal supervisor and final summary renderer for native client adapters."""
import os
import json
import re
import unicodedata
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import termios
import threading
import pty
import select
import time
import tty


def signal_grace_seconds():
    """Seconds a client gets to leave after SIGTERM or SIGHUP before it is killed."""
    try:
        value = float(os.environ.get("TRACKER_SIGNAL_GRACE_SECONDS", "5"))
    except ValueError:
        return 5.0
    return value if value > 0 else 5.0


def stop_helper(observer):
    if observer is None:
        return
    try:
        if observer.poll() is None:
            # The helper and any short-lived metadata RPC share their own group.
            os.killpg(observer.pid, signal.SIGKILL)
        observer.wait()
    except OSError:
        pass


def finish_tracking(identity, helper_path):
    """Confirm a clean native exit privately, with a bounded helper lifetime."""
    helper = None
    try:
        helper = subprocess.Popen(
            [str(helper_path), *identity],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        return helper.wait(timeout=8) == 0
    except (OSError, subprocess.TimeoutExpired):
        stop_helper(helper)
        return False


def child_identity(child):
    """Keep the identity while /proc still exists; hooks bind their state to it."""
    try:
        raw = Path(f"/proc/{child.pid}/stat").read_text()
        ticks = raw[raw.rindex(")") + 1:].split()[19]
        boot = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
        return str(child.pid), ticks, boot
    except (OSError, ValueError, IndexError):
        return None


def closed_summary(identity, arguments, adapter):
    """Only the owner wrapper prints, after restoring the terminal; hooks stay silent."""
    if identity is None or not os.environ.get("XDG_RUNTIME_DIR"):
        return
    pid, ticks, boot = identity
    path = Path(os.environ["XDG_RUNTIME_DIR"]) / "opencode-session-tracker-v2" / f".{adapter.CLIENT}-{pid}-{ticks}.state"
    try:
        state = json.loads(path.read_text())
        if state.get("schemaVersion") != 1 or state.get("binding", {}).get("process") != {
            "pid": int(pid), "startTicks": ticks, "bootID": boot,
        }:
            return
        if state.get("closedExplicitly") is not True and state.get("exitIntent") != "keep":
            return
        title = state.get("exitTitle")
        session_id = state.get("sessionID")
        if not isinstance(title, str) or not isinstance(session_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", session_id):
            return
        # Remove terminal escapes and invisible controls; titles are untrusted data.
        title = re.sub(r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]", "", title)
        title = "".join(c if unicodedata.category(c) not in ("Cc", "Cf", "Zl", "Zp") else " " for c in title).strip()
        color = state.get("exitColor", "")
        resume_id = session_id
        colored = not os.environ.get("NO_COLOR")
        if isinstance(color, str) and re.fullmatch(r"38;2;\d{1,3};\d{1,3};\d{1,3}", color) and colored:
            title = f"\x1b[{color}m{title}\x1b[0m"
            session_id = f"\x1b[{color}m{session_id}\x1b[0m"
        archive_label = "Auto-archived." if state.get("autoArchived") is True else "Archived." if state.get("manualArchived") is True else ""
        prefix = (f"\x1b[38;2;170;170;170m{archive_label}\x1b[0m\n" if colored else f"{archive_label}\n") if archive_label else ""
        command = adapter.resume_command(session_id, arguments)
        if os.environ.get("KITTY_WINDOW_ID") and re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", resume_id):
            command = f"\x1b]8;;{adapter.PROTOCOL}:///{resume_id}\x1b\\{command}\x1b]8;;\x1b\\"
        return f"{prefix}{command}\n{title}\n", resume_id
    except (OSError, ValueError, TypeError, AttributeError):
        pass


class BoundedExitOutput:
    """Stream active UI bytes; retain only a bounded tail after input modes end."""
    DISABLE = b"\x1b[?2004l"
    ENABLE = b"\x1b[?2004h"
    LIMIT = 65536
    PREFIXES = ()

    def __init__(self, emit):
        self.emit = emit
        self.pending = b""
        self.tail = None

    def feed(self, data):
        self.pending += data
        while True:
            markers = [(self.pending.find(marker), marker) for marker in (self.DISABLE, self.ENABLE)]
            markers = [(pos, marker) for pos, marker in markers if pos >= 0]
            if not markers:
                # Keep a split mode sequence until the next read.
                keep = max((n for n in range(1, len(self.DISABLE))
                            if any(self.pending.endswith(m[:n]) for m in (self.DISABLE, self.ENABLE))), default=0)
                chunk = self.pending[:-keep] if keep else self.pending
                self.pending = self.pending[-keep:] if keep else b""
                self.append(chunk)
                return
            pos, marker = min(markers)
            self.append(self.pending[:pos])
            self.pending = self.pending[pos + len(marker):]
            if self.tail is not None:
                self.emit(self.tail)
            self.emit(marker)
            self.tail = b"" if marker == self.DISABLE else None

    def append(self, data):
        if self.tail is None:
            self.emit(data)
        else:
            self.tail += data
            starts = [self.tail.find(p) for p in self.PREFIXES]
            starts = [p for p in starts if p >= 0]
            if starts:
                start = min(starts)
                self.emit(self.tail[:start])
                self.tail = self.tail[start:]
            else:
                # A handoff to a shell/editor also releases input modes. Stream
                # its output immediately instead of buffering the whole handoff.
                keep = max((n for p in self.PREFIXES for n in range(1, len(p))
                            if self.tail.endswith(p[:n])), default=0)
                self.emit(self.tail[:-keep] if keep else self.tail)
                self.tail = self.tail[-keep:] if keep else b""
            if len(self.tail) > self.LIMIT:
                self.emit(self.tail)
                self.tail = None

    def finish(self, replace_footer, session_id=None):
        self.append(self.pending)
        self.pending = b""
        tail = self.tail or b""
        self.tail = None
        if replace_footer:
            starts = [tail.find(p) for p in self.PREFIXES]
            starts = [p for p in starts if p >= 0]
            if starts:
                start = min(starts)
                suffix = self.preserved_suffix(tail)
                candidate = tail[start:len(tail) - len(suffix)] if suffix else tail[start:]
                plain = re.sub(rb"\x1b\[[0-9;]*m", b"", candidate).replace(b"\r\n", b"\n")
                if self.is_footer(plain, session_id):
                    tail = tail[:start] + suffix
        self.emit(tail)


    def is_footer(self, plain, session_id):
        return False

    def preserved_suffix(self, tail):
        return b""


class PlainOutput:
    """Clients without a recognized native footer stream every byte unchanged."""
    def __init__(self, emit): self.emit = emit
    def feed(self, data): self.emit(data)
    def finish(self, replace_footer, session_id=None): pass


def native_binary(name, wrapper, override=None):
    native = os.environ.get(override) if override else None
    native = native or shutil.which(name)
    if not native:
        candidate = Path.home() / ".local" / "bin" / name
        if candidate.is_file() and os.access(candidate, os.X_OK): native = str(candidate)
    if not native or os.path.realpath(native) == os.path.realpath(wrapper): return None
    return native


def command_path(wrapper, include_checkout=False):
    inherited = os.environ.get("PATH", os.defpath)
    local_bin = str(Path.home() / ".local" / "bin")
    if include_checkout:
        os.environ["PATH"] = os.pathsep.join([str(Path(wrapper).resolve().parent), local_bin, inherited])
    elif local_bin not in inherited.split(os.pathsep):
        os.environ["PATH"] = inherited + os.pathsep + local_bin


def write_output(data):
    while data:
        written = os.write(1, data)
        data = data[written:]


class OutputRelay:
    """No input relay: raw mode, keyboard replies and stdin stay on the real TTY."""
    def __init__(self, output_factory):
        self.master, self.slave = pty.openpty()
        tty.setraw(self.slave)
        self.resize()
        self.output = output_factory(write_output)
        self.stopping = threading.Event()
        self.thread = threading.Thread(target=self.read, daemon=True)

    def resize(self):
        try:
            termios.tcsetwinsize(self.slave, termios.tcgetwinsize(1))
        except (OSError, termios.error):
            pass

    def start(self):
        self.thread.start()

    def read(self):
        deadline = None
        try:
            while True:
                if self.stopping.is_set() and deadline is None:
                    deadline = time.monotonic() + .5
                if deadline is not None and time.monotonic() >= deadline:
                    break
                if select.select([self.master], [], [], .05)[0]:
                    data = os.read(self.master, 65536)
                    if not data:
                        break
                    self.output.feed(data)
                elif self.stopping.is_set():
                    break
        except OSError:
            pass

    def stop(self):
        self.stopping.set()
        self.thread.join(timeout=1)
        os.close(self.master)
        os.close(self.slave)


# Codex 0.156.1 tui.rs::restore_after_exit, alternate_screen.rs and keyboard_modes.rs:
# leave mouse/alternate-scroll modes, restore both keyboard stacks, bracketed paste,
# focus reporting, and the user's cursor shape. Ending synchronized output also
# makes cleanup visible if the process died partway through drawing a frame.
# Reset the active keyboard flags explicitly as well: unmatched pushes must not
# leave key-release reporting enabled when the shell takes back the terminal.
TERMINAL_CLEANUP = (
    b"\x1b[?2026l"
    b"\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l"
    b"\x1b[<1u\x1b[=0u\x1b[?1007l\x1b[?1049l"
    b"\x1b[<1u\x1b[<u\x1b[=0u\x1b[>4;0m"
    b"\x1b[?2004l\x1b[?1004l\x1b[0 q\x1b[?25h\x1b[0m"
)


def run_client(adapter, wrapper):
    native = adapter.native(wrapper)
    if not native:
        print(f"No se encuentra el binario nativo de {adapter.LABEL} en PATH ni ~/.local/bin", file=sys.stderr)
        return 127
    arguments = sys.argv[1:]
    mode = adapter.local_tui_mode(arguments)
    if mode is None:
        os.execv(native, [native, *arguments])
    adapter.prepare_environment(wrapper)
    arguments = adapter.prepare_arguments(arguments)
    if not os.isatty(0) or not os.isatty(1):
        os.execv(native, [native, *arguments])

    original = termios.tcgetattr(0)
    child = None
    observer = None
    identity = None
    status = None
    pending_signal = None
    deadline = None
    relay = OutputRelay(adapter.ExitOutput)

    def kill_unresponsive():
        if child is not None and child.poll() is None:
            try:
                child.kill()
            except ProcessLookupError:
                pass

    def forward(signum, _frame):
        nonlocal pending_signal, deadline
        pending_signal = signum
        if child is not None and child.poll() is None:
            try:
                child.send_signal(signum)
            except ProcessLookupError:
                pass
            # A client that ignores the request would hold this wrapper, and with it the
            # whole login session, until systemd's stop timeout (98 s reboot, 5/12/2026).
            # Its conversation is already on disk, so killing it loses nothing.
            if signum != signal.SIGINT and deadline is None:
                deadline = threading.Timer(signal_grace_seconds(), kill_unresponsive)
                deadline.daemon = True
                deadline.start()

    for signum in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
        signal.signal(signum, forward)

    def resize(_signum, _frame):
        relay.resize()
        if child is not None and child.poll() is None:
            try:
                child.send_signal(signal.SIGWINCH)
            except ProcessLookupError:
                pass

    signal.signal(signal.SIGWINCH, resize)
    relay.start()
    try:
        child = subprocess.Popen([native, *arguments], stdout=relay.slave)
        identity = child_identity(child)
        observer = adapter.observe(mode, child)
        if pending_signal is not None:
            forward(pending_signal, None)
        status = child.wait()
        return status if status >= 0 else 128 - status
    except OSError:
        print(f"No se pudo iniciar {adapter.LABEL}", file=sys.stderr)
        return 127
    finally:
        if deadline is not None:
            deadline.cancel()
        stop_helper(observer)
        relay.stop()
        # Finalize first to obtain the latest title of a normal exit. Explicit
        # exits already persisted their summary before terminating the process.
        close_failed = False
        if status == 0 and pending_signal is None and identity is not None:
            close_failed = not adapter.finalize(identity)
        summary_data = closed_summary(identity, arguments, adapter) if status is not None else None
        summary, session_id = summary_data if summary_data else (None, None)
        try:
            relay.output.finish(bool(summary), session_id)
        except OSError:
            pass
        try:
            os.write(1, TERMINAL_CLEANUP)
        except OSError:
            pass  # The terminal itself may have been closed.
        try:
            # Finish queued output, then discard input left for the departed TUI
            # (e.g. Kitty CSI-u release reports) before handing control to bash.
            # This also drops typeahead entered before the prompt returns. Never
            # read or wait for input afterward: the next shell command is its own.
            termios.tcsetattr(0, termios.TCSAFLUSH, original)
        except termios.error:
            pass
        # Ctrl+D, /exit and a confirmed Ctrl+C exit return normally. External
        # signals, crashes and power loss must keep the durable recovery intent.
        # SessionEnd itself is ambiguous, so only the owner waiting on the native
        # child confirms the exit. Stop bootstrap first to prevent a late reopen.
        if close_failed:
            print("Session tracker: no se pudo confirmar el cierre; la sesión podría volver a recuperarse.", file=sys.stderr)
        if summary:
            try:
                print(summary, end="", flush=True)
            except OSError:
                pass
