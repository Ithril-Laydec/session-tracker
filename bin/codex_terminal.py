"""Codex-specific CLI policy, bootstrap/finalizer and native footer recognition."""
import os
import re
from pathlib import Path
import subprocess
import sys
import threading
import signal
from tracked_terminal import BoundedExitOutput, stop_helper, native_binary, command_path, run_client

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


class ExitOutput(BoundedExitOutput):
    PREFIXES = (b"Token usage:", b"To continue this session, run:")

    def is_footer(self, plain, session_id):
        return re.fullmatch(rb"(?:Token usage: [^\n]*\n)?To continue this session, run:\n"
                            rb"  codex resume [a-zA-Z0-9_-]+\n"
                            rb"(?:Or run codex resume and select [^\n]*\.\n)?\s*", plain) is not None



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
