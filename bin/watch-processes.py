#!/usr/bin/env python3
"""Watch an exact set of Linux process identities; stdin EOF ends the helper."""

import json
import os
import selectors
import sys


def main():
    with open("/proc/sys/kernel/random/boot_id") as boot_file:
        boot_id = boot_file.read().strip()
    selector = selectors.DefaultSelector()
    os.set_blocking(sys.stdin.fileno(), False)
    selector.register(sys.stdin.fileno(), selectors.EVENT_READ, None)
    # None retains a dead identity until the caller removes it, suppressing repeats.
    watched = {}
    pending = b""
    ready = False

    def emit(event, identity=None):
        message = {"event": event}
        if identity is not None:
            message.update(zip(("pid", "startTicks", "bootID"), identity))
        print(json.dumps(message), flush=True)

    def forget(identity):
        fd = watched.pop(identity)
        if fd is not None:
            selector.unregister(fd)
            os.close(fd)

    def replace(identities):
        desired = set()
        for item in identities:
            pid, ticks, boot = item["pid"], item["startTicks"], item["bootID"]
            if (type(pid) is not int or pid <= 0 or not isinstance(ticks, str)
                    or not ticks.isdigit() or not isinstance(boot, str)):
                raise ValueError("Invalid process identity")
            desired.add((pid, ticks, boot))
        for identity in watched.keys() - desired:
            forget(identity)
        for identity in desired - watched.keys():
            pid, ticks, boot = identity
            fd = None
            try:
                # Open first: validating /proc before pidfd_open would permit PID reuse.
                fd = os.pidfd_open(pid)
                with open(f"/proc/{pid}/stat") as stat_file:
                    stat = stat_file.read()
                fields = stat[stat.rfind(")") + 1:].split()
                if boot != boot_id or fields[19] != ticks:
                    raise ProcessLookupError("Process identity no longer matches")
                selector.register(fd, selectors.EVENT_READ, identity)
                watched[identity] = fd
            except (ProcessLookupError, FileNotFoundError):
                if fd is not None:
                    os.close(fd)
                watched[identity] = None
                emit("exit", identity)
            except BaseException:
                if fd is not None:
                    os.close(fd)
                raise

    try:
        while True:
            for key, _ in selector.select():
                if key.data is None:
                    chunk = os.read(sys.stdin.fileno(), 65536)
                    if not chunk:
                        return
                    pending += chunk
                    while b"\n" in pending:
                        line, pending = pending.split(b"\n", 1)
                        replace(json.loads(line))
                        if not ready:
                            ready = True
                            emit("ready")
                else:
                    identity = key.data
                    # A stdin update in this batch may already have removed this fd.
                    if watched.get(identity) != key.fd:
                        continue
                    forget(identity)
                    watched[identity] = None
                    emit("exit", identity)
    finally:
        for identity in list(watched):
            forget(identity)
        selector.close()


if __name__ == "__main__":
    try:
        main()
    except (BrokenPipeError, KeyboardInterrupt):
        pass
    except Exception as error:
        print(json.dumps({"event": "error", "message": str(error)}), flush=True)
        sys.exit(1)
