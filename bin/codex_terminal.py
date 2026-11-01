"""Codex-specific CLI policy, bootstrap/finalizer and native footer recognition."""
import os
import re
from pathlib import Path
import subprocess
import sys
import threading
import signal
from tracked_terminal import stop_helper, native_binary, command_path, run_client

CLIENT = "codex"
LABEL = "Codex"
PROTOCOL = "codex-session"

NON_INTERACTIVE = {
    "agents", "exec", "e", "review", "login", "logout", "mcp", "plugin",
    "app-server", "remote-control", "completion", "update", "doctor", "sandbox",
    "debug", "apply", "a", "queue", "archive", "delete", "migrate-rollouts",
    "unarchive", "cloud", "exec-server", "features", "help",
}
VALUE_OPTIONS = {
    "-c", "--config", "-C", "--cd", "-p", "--profile", "-m", "--model",
    "-s", "--sandbox", "-a", "--ask-for-approval", "--local-provider", "--enable",
    "--disable", "--remote", "--remote-auth-token-env", "--add-dir", "-i", "--image",
}


def local_tui_mode(arguments):
    """Recognize documented CLI modes without interpreting prompts or shell syntax."""
    skip = False
    first_positional = None
    for arg in arguments:
        if skip:
            skip = False
            continue
        if arg == "--":
            break
        if arg in ("-h", "--help", "-V", "--version", "--remote") or arg.startswith("--remote="):
            return None
        if arg in VALUE_OPTIONS:
            skip = True
            continue
        if not arg.startswith("-") and first_positional is None:
            first_positional = arg
    return None if first_positional in NON_INTERACTIVE else first_positional or ""


def start_resume_tracking(child):
    """Observe an explicit resume once; real hooks take over when input begins."""
    try:
        stat = Path(f"/proc/{child.pid}/stat").read_text()
        ticks = stat[stat.rindex(")") + 1:].split()[19]
        observer = subprocess.Popen(
            [str(Path(__file__).resolve().with_name("codex-bootstrap")), str(child.pid), ticks],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
    except (OSError, ValueError, IndexError):
        return None

    def reap():
        try:
            observer.wait(timeout=8)
        except subprocess.TimeoutExpired:
            stop_helper(observer)

    # Reap promptly even when the foreground conversation remains open for days.
    threading.Thread(target=reap, daemon=True).start()
    return observer


def finish_session_tracking(identity):
    """Confirm a normal TUI exit without borrowing its terminal or reading input."""
    helper = None
    try:
        helper = subprocess.Popen(
            [str(Path(__file__).resolve().with_name("codex-exit")), *identity],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        return helper.wait(timeout=8) == 0
    except (OSError, subprocess.TimeoutExpired):
        stop_helper(helper)
        return False


class ExitOutput:
    """Stream active UI bytes; retain only a bounded tail after input modes end."""
    DISABLE = b"\x1b[?2004l"
    ENABLE = b"\x1b[?2004h"
    LIMIT = 65536
    PREFIXES = (b"Token usage:", b"To continue this session, run:")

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

    def finish(self, replace_footer):
        self.append(self.pending)
        self.pending = b""
        tail = self.tail or b""
        self.tail = None
        if replace_footer:
            # Only remove the exact known native footer at EOF, never errors or
            # transcript content. ANSI SGRs may decorate commands and titles.
            starts = [tail.find(p) for p in self.PREFIXES]
            starts = [p for p in starts if p >= 0]
            if starts:
                start = min(starts)
                plain = re.sub(rb"\x1b\[[0-9;]*m", b"", tail[start:]).replace(b"\r\n", b"\n")
                if re.fullmatch(rb"(?:Token usage: [^\n]*\n)?To continue this session, run:\n"
                                rb"  codex resume [a-zA-Z0-9_-]+\n"
                                rb"(?:Or run codex resume and select [^\n]*\.\n)?\s*", plain):
                    tail = tail[:start]
        self.emit(tail)



def native(wrapper): return native_binary("codex", wrapper)
def prepare_environment(wrapper): command_path(wrapper)
def prepare_arguments(arguments):
    if "--no-daemon" not in arguments: arguments = ["--no-daemon", *arguments]
    return ["-c", "tui.disable_paste_burst=true", *arguments]
def observe(mode, child): return start_resume_tracking(child) if mode == "resume" else None
def finalize(identity): return finish_session_tracking(identity)
def resume_command(session_id, arguments):
    local_qwen = "--oss" in arguments and any(
        arguments[index] in ("--model", "-m") and arguments[index + 1] in ("qwen3:14b", "qwen3-loc:14b")
        for index in range(len(arguments) - 1)
    )
    return f"{'loc' if local_qwen else 'co'} resume {session_id}"
def main(): return run_client(sys.modules[__name__], Path(__file__).resolve().with_name("codex-tracked"))
