"""JSONL control bridge to a real Unix PTY; terminal interpretation belongs to xterm."""

import base64
from collections import deque
import errno
import fcntl
import json
import os
import pty
import selectors
import signal
import struct
import sys
import termios
import time


def emit(message):
    sys.stdout.write(json.dumps(message, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def read_config(fd):
    # A buffered readline can swallow the first controls before os.read takes over.
    pending = bytearray()
    while b"\n" not in pending:
        chunk = os.read(fd, 65536)
        if not chunk:
            raise EOFError("missing PTY configuration")
        pending.extend(chunk)
    line, _, tail = pending.partition(b"\n")
    return json.loads(line), tail


def resize(fd, command):
    size = struct.pack("HHHH", command["rows"], command["cols"], 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, size)


def forward_output(master):
    try:
        output = os.read(master, 65536)
    except BlockingIOError:
        return None  # No bytes available yet. Keep the read interest.
    except OSError as error:
        if error.errno != errno.EIO:  # Linux reports EIO when the slave closes.
            raise
        return False
    if not output:
        return False
    emit({"type": "data", "data": base64.b64encode(output).decode("ascii")})
    return True


def queue_commands(pending, queue):
    """Parse complete lines. Stop bypasses pending writes to a stalled slave."""
    while (end := pending.find(b"\n")) >= 0:
        command = json.loads(pending[:end])
        del pending[:end + 1]
        if command["type"] == "stop":
            return True
        if command["type"] == "input":
            data = base64.b64decode(command["data"], validate=True)
            if data:
                queue.append(memoryview(data))
        elif command["type"] == "resize":
            queue.append(command)
        else:
            raise ValueError("unknown control message")
    return False


def flush_commands(master, queue):
    # A partial paste must precede the next key or resize. Never block the output pump.
    while queue:
        command = queue[0]
        if isinstance(command, memoryview):
            try:
                count = os.write(master, command)
            except BlockingIOError:
                return
            if count < len(command):
                queue[0] = command[count:]
                return
        else:
            resize(master, command)
            emit({"type": "resized", "id": command["id"], "cols": command["cols"], "rows": command["rows"]})
        queue.popleft()


def terminate(pid, signum):
    try:
        os.killpg(pid, signum)
    except ProcessLookupError:
        pass


def run():
    control = sys.stdin.fileno()
    config, pending = read_config(control)
    pid, master = pty.fork()
    if pid == 0:
        os.chdir(config["cwd"])
        resize(0, config)
        os.execvpe(config["command"][0], config["command"], config["env"])

    reaped = False
    try:
        os.set_blocking(master, False)
        os.set_blocking(control, False)
        with selectors.DefaultSelector() as selector:
            selector.register(master, selectors.EVENT_READ, "pty")
            selector.register(control, selectors.EVENT_READ, "control")
            queue = deque()
            stop_at = None
            disconnected = False
            readable = True
            emit({"type": "ready", "pid": pid})
            while True:
                if stop_at is None and (disconnected or queue_commands(pending, queue)):
                    queue.clear()
                    selector.unregister(control)
                    terminate(pid, signal.SIGTERM)
                    stop_at = time.monotonic() + 1

                if readable:
                    mask = selectors.EVENT_READ | (selectors.EVENT_WRITE if queue else 0)
                    selector.modify(master, mask, "pty")
                for key, events in selector.select(0.05):
                    if key.data == "control":
                        try:
                            chunk = os.read(control, 65536)
                        except BlockingIOError:
                            continue
                        disconnected = not chunk
                        pending.extend(chunk)
                        continue
                    if events & selectors.EVENT_READ and forward_output(master) is False:
                        selector.unregister(master)
                        readable = False
                    elif events & selectors.EVENT_WRITE:
                        flush_commands(master, queue)

                ended, status = os.waitpid(pid, os.WNOHANG)
                if ended:
                    reaped = True
                    while forward_output(master):
                        pass
                    emit({"type": "exit", "code": os.waitstatus_to_exitcode(status)})
                    return
                if stop_at is not None and time.monotonic() >= stop_at:
                    terminate(pid, signal.SIGKILL)
                    stop_at = float("inf")
    finally:
        os.close(master)
        if not reaped:
            terminate(pid, signal.SIGKILL)
            os.waitpid(pid, 0)


if __name__ == "__main__":
    run()
