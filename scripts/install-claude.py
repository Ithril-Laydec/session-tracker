#!/usr/bin/env python3
"""Merge local tracker hooks into Claude settings, preserving unrelated settings."""
import json
import os
from pathlib import Path
import shlex
import shutil

root = Path(__file__).resolve().parent.parent
home = Path(os.environ.get("CLAUDE_CONFIG_DIR", str(Path.home() / ".claude")))
settings = home / "settings.json"
value = json.loads(settings.read_text()) if settings.exists() else {}
command = shlex.quote(shutil.which("bun") or str(Path.home() / ".bun/bin/bun")) + " " + shlex.quote(str(root / "bin/claude-hook.ts"))
hooks = value.setdefault("hooks", {})
# PermissionRequest is retired: any hook on it makes Claude Code void
# CLAUDE_CODE_EVEN_MORE_DANGEROUSLY_SKIP_PERMISSIONS. Notification's
# permission_prompt already reports the asking state.
RETIRED = ["PermissionRequest"]
for event in ["SessionStart", "SessionEnd", "UserPromptSubmit", "PreToolUse", "PostToolUse", "PostToolUseFailure", "Notification", "Stop", "StopFailure", "PostToolBatch", "Elicitation", "ElicitationResult", "PreCompact", "SubagentStart", "SubagentStop", "CwdChanged"] + RETIRED:
    if event in RETIRED and event not in hooks: continue
    groups = hooks.setdefault(event, [])
    # Replace only our own registrations; rerunning never adds duplicates.
    def owns_hook(hook):
        try:
            args = shlex.split(hook.get("command", ""))
        except ValueError:
            return False
        return hook.get("type") == "command" and len(args) == 2 and args[1].endswith("/session-tracker/bin/claude-hook.ts")
    for group in groups:
        group["hooks"] = [hook for hook in group.get("hooks", []) if not owns_hook(hook)]
    groups[:] = [group for group in groups if group.get("hooks")]
    if event in RETIRED:
        if not groups: del hooks[event]
        continue
    hook = {"type": "command", "command": command, "timeout": 5}
    # Claude flushes the final transcript after synchronous Stop hooks return.
    # Background execution lets the tracker verify that persisted final safely.
    if event == "Stop": hook["async"] = True
    groups.append({"matcher": "*", "hooks": [hook]})
home.mkdir(parents=True, exist_ok=True, mode=0o700)
if settings.exists():
    backup = settings.with_name("settings.json.before-session-tracker")
    if not backup.exists(): backup.write_bytes(settings.read_bytes()); backup.chmod(0o600)
temporary = settings.with_name(".settings-session-tracker.tmp")
temporary.write_text(json.dumps(value, indent=2) + "\n")
temporary.chmod(0o600)
temporary.replace(settings)
print(f"Claude tracker hooks installed: {settings}")
