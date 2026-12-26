"""Claude-specific CLI policy; terminal handling and summaries are shared with Codex."""
from pathlib import Path
import os
import re
import sys
from claude_trust import trust_current_folder
from tracked_terminal import BoundedExitOutput, native_binary, command_path, run_client, finish_tracking

class ExitOutput(BoundedExitOutput):
    # Retain the native hint's single leading line break even across reads.
    # The shared filter emits it unchanged unless the whole footer is replaced.
    PREFIXES = tuple(
        newline + style + b"Resume this session with:"
        for newline in (b"\r\n", b"\n")
        for style in (b"", b"\x1b[2m")
    ) + (b"Resume this session with:",)

    def is_footer(self, plain, session_id):
        # Claude repeats launch flags (e.g. --dangerously-skip-permissions) before --resume.
        match = re.fullmatch(
            rb"\n?Resume this session with:\nclaude(?: --?[a-zA-Z0-9][a-zA-Z0-9-]*(?:=\S+| [^\s-]\S*)?)*"
            rb" --resume ([a-zA-Z0-9_-]+)\n\s*", plain)
        return match is not None and session_id is not None and match[1].decode("ascii") == session_id

    def preserved_suffix(self, tail):
        # Ink may show the cursor after the native hint. Keep that cleanup byte.
        match = re.search(rb"(?:\x1b\[\?25h[ \t\r\n]*)+$", tail)
        return match[0] if match else b""


CLIENT = "claude"
LABEL = "Claude"
PROTOCOL = "claude-session"
NON_INTERACTIVE = {
    "auth", "update", "upgrade", "doctor", "mcp", "plugin", "plugins", "agents",
    "cloud", "install", "uninstall", "setup-token", "remote-control", "gateway", "daemon",
    "auto-mode", "logs", "respawn", "rm", "stop", "kill", "self-hosted-runner", "ultrareview",
    "help", "version", "feedback", "purge", "completion", "config",
    # A background session keeps its own daemon process: attaching is a viewer, not a tracked root.
    "attach",
}
VALUE_OPTIONS = {
    "--model", "--fallback-model", "--agent", "--agents", "--system-prompt", "--system-prompt-file",
    "--append-system-prompt", "--append-system-prompt-file", "--settings", "--setting-sources",
    "--permission-mode", "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools",
    "--tools", "--mcp-config", "--plugin-dir", "--add-dir", "--output-format", "--input-format",
    "--json-schema", "--max-turns", "--max-budget-usd", "--session-id", "--name", "-n",
    "--effort", "--debug-file", "--advisor", "--betas",
}
OPTIONAL_VALUE_OPTIONS = {"--resume", "-r", "--fork-session", "--debug", "-d"}

def local_tui_mode(arguments):
    index = 0
    first = None
    while index < len(arguments):
        arg = arguments[index]
        if arg == "--": break
        if arg in ("-p", "--print", "-h", "--help", "-v", "-V", "--version") or arg.startswith("--print="):
            return None
        if arg in VALUE_OPTIONS:
            index += 2; continue
        if arg in OPTIONAL_VALUE_OPTIONS and index + 1 < len(arguments) and not arguments[index + 1].startswith("-"):
            index += 2; continue
        if not arg.startswith("-") and first is None: first = arg
        index += 1
    return None if first in NON_INTERACTIVE else first or ""

def native(wrapper): return native_binary("claude", wrapper, "SESSION_TRACKER_CLAUDE_BIN")
def prepare_environment(wrapper):
    command_path(wrapper, include_checkout=True)
    # En bypass, deja ejecutar `rm` peligrosos sin preguntar. Claude Code la
    # ignora en el `env` de settings.json: tiene que llegar por el entorno.
    os.environ.setdefault("CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS", "1")
    trust_current_folder()
def prepare_arguments(arguments): return arguments
# SessionStart registers the principal; the wrapper confirms its clean departure.
def observe(mode, child): return None
def finalize(identity): return finish_tracking(identity, Path(__file__).resolve().with_name("claude-exit"))
def resume_command(session_id, arguments): return f"cl --resume {session_id}"
def main(): return run_client(sys.modules[__name__], Path(__file__).resolve().with_name("claude-tracked"))
