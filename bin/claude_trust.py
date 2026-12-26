"""Answer "Trust this folder?" beforehand for the folders the user chose.

Claude Code asks once per Git repository, even below a trusted folder, and has no setting for it.
Its documentation offers `projects[path].hasTrustDialogAccepted` in `.claude.json` instead. Opt-in:
one folder per line in ~/.config/session-tracker/claude-trusted-roots; without that file, or on
any doubt, nothing is written and Claude asks as usual.
"""
from pathlib import Path
import json
import os
import subprocess
import tempfile
import time

LOCK_WAIT_SECONDS = 1.0


def trusted_roots(env):
    config = Path(env.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    try: lines = (config / "session-tracker/claude-trusted-roots").read_text().splitlines()
    except FileNotFoundError: return []
    roots = [Path(os.path.expanduser(line.strip())) for line in lines if line.strip() and not line.lstrip().startswith("#")]
    # The whole home or disk would also cover downloads and temporary files.
    return [root.resolve() for root in roots if root.is_absolute() and root.resolve() not in (Path("/"), Path.home().resolve())]


def trust_key(directory):
    """The folder Claude asks about: the repository, or the main checkout of a worktree."""
    def git(option):
        result = subprocess.run(["git", "-C", str(directory), "rev-parse", "--path-format=absolute", option],
                                capture_output=True, text=True, timeout=2)
        return Path(result.stdout.rstrip("\n")).resolve() if result.returncode == 0 and result.stdout.strip() else None
    common = git("--git-common-dir")
    if common is None: return directory
    return common.parent if common.name == ".git" else git("--show-toplevel") or directory


def accept(path, key):
    """Add only this mark, under the lock Claude Code itself takes to write the file."""
    def accepted(config): return config.get("projects", {}).get(key, {}).get("hasTrustDialogAccepted") is True
    if accepted(json.loads(path.read_text())): return
    lock = Path(f"{path}.lock")
    deadline = time.monotonic() + LOCK_WAIT_SECONDS
    while True:
        try: lock.mkdir(); break
        except FileExistsError:
            if time.monotonic() >= deadline: return
            time.sleep(0.02)
    temporary = None
    try:
        config = json.loads(path.read_text())
        if accepted(config): return
        config.setdefault("projects", {}).setdefault(key, {})["hasTrustDialogAccepted"] = True
        with tempfile.NamedTemporaryFile("w", dir=path.parent, prefix=f"{path.name}.tmp.", delete=False) as file:
            temporary = file.name
            json.dump(config, file, indent=2, ensure_ascii=False)
            file.flush(); os.fsync(file.fileno())
        os.chmod(temporary, path.stat().st_mode & 0o777)
        os.replace(temporary, path); temporary = None
    finally:
        if temporary: os.unlink(temporary)
        lock.rmdir()


def trust_current_folder(env=os.environ):
    try:
        roots = trusted_roots(env)
        if not roots: return
        key = trust_key(Path.cwd().resolve())
        if not any(key == root or root in key.parents for root in roots): return
        accept((Path(env.get("CLAUDE_CONFIG_DIR") or Path.home()) / ".claude.json").resolve(), str(key))
    except Exception:
        pass  # Claude asks, as it would without this.
