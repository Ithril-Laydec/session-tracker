#!/usr/bin/env python3
"""Install local links only; plugin activation and hooks trust remain native Codex steps."""

import argparse
import json
import os
from pathlib import Path
import re
import sys


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dry-run", action="store_true", help="validate and print links without changing files")
    options = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    home = Path.home()
    marketplace = home / ".agents/plugins/marketplace.json"
    config = json.loads(marketplace.read_text())
    name = config.get("name", "")
    if not isinstance(name, str) or not re.fullmatch(r"[A-Za-z0-9_-]+", name):
        raise ValueError(f"Nombre de marketplace no válido: {marketplace}")
    entries = [entry for entry in config.get("plugins", []) if entry.get("name") == "session-tracker"]
    if len(entries) != 1 or entries[0].get("source") != {"source": "local", "path": "./plugins/session-tracker"}:
        raise ValueError(f"El marketplace no apunta a ./plugins/session-tracker: {marketplace}")
    if json.loads((root / ".codex-plugin/plugin.json").read_text()).get("name") != "session-tracker":
        raise ValueError("El manifiesto del plugin no corresponde a session-tracker")

    links = [(root / "bin" / command, home / ".local/bin" / command)
             for command in ("archive", "stash", "keep", "codex-tracked")]
    # Codex resolves the implicit personal marketplace's local sources from HOME.
    links.append((root, home / "plugins/session-tracker"))
    pending = []
    # Validate every destination first: a conflict must not leave a partial installation.
    for source, target in links:
        if not source.exists() or (source.is_file() and not os.access(source, os.X_OK)):
            raise ValueError(f"Falta un origen ejecutable: {source}")
        if target.is_symlink() and target.resolve() == source.resolve():
            continue
        if target.exists() or target.is_symlink():
            raise ValueError(f"No se reemplaza el destino existente: {target}")
        ancestor = target.parent
        while not ancestor.exists() and not ancestor.is_symlink():
            ancestor = ancestor.parent
        if not ancestor.is_dir():
            raise ValueError(f"El directorio de instalación está bloqueado por un archivo: {ancestor}")
        pending.append((source, target))

    for source, target in pending:
        relative = os.path.relpath(source, target.parent.resolve())
        if not options.dry_run:
            target.parent.mkdir(parents=True, exist_ok=True)
            target.symlink_to(relative, target_is_directory=source.is_dir())
        print(f"{target} -> {relative}")
    if not pending:
        print("Los enlaces de Session Tracker ya están instalados.")
    if not options.dry_run:
        print(f"Activación en Codex: codex plugin add session-tracker@{name}")
        print("Después revisa y habilita los hooks en /hooks desde una nueva TUI.")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, TypeError, KeyError) as error:
        print(f"install-codex: {error}", file=sys.stderr)
        sys.exit(1)
