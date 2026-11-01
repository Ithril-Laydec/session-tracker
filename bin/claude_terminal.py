"""Claude-specific CLI policy; terminal handling and summaries are shared with Codex."""
from pathlib import Path
import sys
from tracked_terminal import PlainOutput as ExitOutput, native_binary, command_path, run_client

CLIENT = "claude"
LABEL = "Claude"
PROTOCOL = "claude-session"
NON_INTERACTIVE = {
    "auth", "update", "upgrade", "doctor", "mcp", "plugin", "plugins", "agents",
    "cloud", "install", "uninstall", "setup-token", "remote-control", "gateway", "daemon",
    "auto-mode", "logs", "respawn", "rm", "stop", "kill", "self-hosted-runner", "ultrareview",
    "help", "version", "feedback", "purge", "completion", "config",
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
def prepare_environment(wrapper): command_path(wrapper, include_checkout=True)
def prepare_arguments(arguments): return arguments
# Claude starts tracking immediately through SessionStart and confirms /exit itself.
def observe(mode, child): return None
def finalize(identity): return True
def resume_command(session_id, arguments): return f"cl --resume {session_id}"
def main(): return run_client(sys.modules[__name__], Path(__file__).resolve().with_name("claude-tracked"))
