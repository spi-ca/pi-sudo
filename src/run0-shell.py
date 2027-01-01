"""Unprivileged argv-only shell. Its PID, session and controlling PTY outlive requests."""
import base64
import fcntl
import json
import os
import pty
import resource
import select
import selectors
import signal
import subprocess
import sys
import termios
import time


class Closed(Exception):
    pass


def send(**message):
    print(json.dumps(message, separators=(",", ":")), flush=True)


def check_control():
    # A cancelled request may already be buffered when the worker wakes up.
    if select.select([0], [], [], 0)[0]:
        raise Closed()


def write_all(fd, data):
    while data:
        control, _, _ = select.select([0], [fd], [])
        if control:
            raise Closed()
        try:
            data = data[os.write(fd, data):]
        except BlockingIOError:
            continue


def pty_threshold(slave):
    # Match polkit 127/128's whole-second boot epoch and /proc start ticks.
    # Its cached epoch may differ after a clock change; this is not authority.
    try:
        with open("/proc/stat", encoding="ascii") as stat:
            boot = next(int(line.split()[1]) for line in stat if line.startswith("btime "))
        return os.fstat(slave).st_ctime - boot
    except (OSError, ValueError, StopIteration, IndexError):
        return None


pty_created = time.monotonic()


def auth_delay(age):
    # polkit compares devpts ctime (wall clock) with the requester's
    # monotonic start in whole seconds against a cached boot epoch, so
    # neither a tick nor a wall-clock margin is reliable when the wall
    # clock steps. Guarantee the PTY is >5s old in monotonic terms (the
    # fixed 5s wait that worked before the computed delay); the shell is
    # created before the approval dialog, so this normally adds no wait
    # at authentication time.
    return min(5.1, max(0.0, 5.0 - age))


def start_time(pid):
    try:
        with open(f"/proc/{pid}/stat", "rb") as stat:
            ticks = int(stat.read().rsplit(b")", 1)[1].split()[19])
        return ticks / os.sysconf("SC_CLK_TCK")
    except (OSError, ValueError, IndexError):
        return None


def prepare_auth(real_input, real_output, deadline):
    notice = b"run0: preparing terminal (Ctrl+C to cancel)...\r\n"
    while True:
        remaining = max(0, deadline - time.monotonic())
        # Once the deadline passes, drain queued input without flushing away
        # Ctrl+C. A blocked notice must never hold up cancellation or dispatch.
        outputs = [real_output] if remaining and notice else []
        readable, writable, _ = select.select([0, real_input], outputs, [], remaining)
        if 0 in readable:
            raise Closed()
        if real_input in readable:
            data = os.read(real_input, 8192)
            if not data or b"\x03" in data:
                raise Closed()
        elif not remaining:
            return
        if writable:
            try:
                notice = notice[os.write(real_output, notice):]
            except BlockingIOError:
                continue


def run(argv, mode, master, slave, prefer_terminal=False):
    # Real terminal descriptors are never inherited by run0. Only this bridge
    # sees authentication input, and neither auth stream uses the JSON channel.
    auth = mode == "auth"
    real_input = real_output = None
    child = None
    code = None
    try:
        check_control()
        if auth:
            # Reopen instead of mutating O_NONBLOCK on Pi's shared descriptors.
            flags = os.O_NOCTTY | os.O_NONBLOCK
            real_input = os.open(os.ttyname(3), os.O_RDONLY | flags)
            real_output = os.open(os.ttyname(4), os.O_WRONLY | flags)
            if termios.tcgetattr(real_input)[3] & (termios.ECHO | termios.ICANON):
                raise OSError("Pi has not handed off the terminal")
            winsize = fcntl.ioctl(real_output, termios.TIOCGWINSZ, bytes(8))
            fcntl.ioctl(slave, termios.TIOCSWINSZ, winsize)
            termios.tcflush(slave, termios.TCIOFLUSH)
            delay = auth_delay(time.monotonic() - pty_created)
            prepare_auth(real_input, real_output, time.monotonic() + delay)
        check_control()
        child = subprocess.Popen(
            # In a non-graphical Pi session, prefer this PTY's terminal agent
            # (systemd 263+); otherwise let systemd choose the session agent.
            argv, env={**os.environ, "SYSTEMD_POLKIT_AGENT_FALLBACK": "0"} if auth and prefer_terminal else None,
            stdin=slave if auth else subprocess.DEVNULL,
            stdout=slave if auth else subprocess.PIPE,
            stderr=slave if auth else subprocess.PIPE,
        )
        started = start_time(child.pid) if auth else None
        with selectors.DefaultSelector() as ready:
            ready.register(0, selectors.EVENT_READ, "control")
            ready.register(master, selectors.EVENT_READ, "pty")
            if auth:
                ready.register(real_input, selectors.EVENT_READ, "input")
            else:
                ready.register(child.stdout, selectors.EVENT_READ, "stdout")
                ready.register(child.stderr, selectors.EVENT_READ, "stderr")
            while True:
                events = ready.select(0.05)
                # Control EOF takes precedence over terminal input or output.
                if any(key.data == "control" for key, _ in events):
                    raise Closed()
                code = child.poll()
                for key, _ in events:
                    try:
                        data = os.read(key.fd, 8192)
                    except BlockingIOError:
                        continue
                    if key.data == "input":
                        if not data or b"\x03" in data:
                            raise Closed()
                        if code is None:
                            write_all(master, data)
                    elif key.data == "pty":
                        if auth:
                            write_all(real_output, data)
                    elif not data:
                        ready.unregister(key.fileobj)
                    elif mode == "exec":
                        send(stream=key.data, data=base64.b64encode(data).decode("ascii"))
                # Wait for both output pipes to close; the parent bounds the wait.
                if code is not None and (auth or len(ready.get_map()) == 2):
                    timing = {}
                    if started is not None:
                        threshold = pty_threshold(slave)
                        if threshold is not None:
                            timing["ptyMarginMs"] = round((started - threshold) * 1000)
                    return code, timing
    finally:
        try:
            if child is not None:
                if child.poll() is None:
                    child.terminate()
                    try:
                        child.wait(timeout=0.5)
                    except subprocess.TimeoutExpired:
                        child.kill()
                        child.wait(timeout=0.5)
                for pipe in (child.stdout, child.stderr):
                    if pipe is not None:
                        pipe.close()
        finally:
            try:
                if real_input is not None:
                    termios.tcflush(slave, termios.TCIOFLUSH)
                    if code == 0:
                        # GUI approval and a raw Ctrl+C can arrive together. Drain
                        # typeahead with cancellation priority before reporting success.
                        prepare_auth(real_input, real_output, 0)
                    else:
                        termios.tcflush(real_input, termios.TCIFLUSH)
            finally:
                for fd in (real_input, real_output):
                    if fd is not None:
                        os.close(fd)


def main():
    global pty_created
    if os.getuid() == 0 or os.geteuid() == 0:
        raise OSError("run0 shell must be unprivileged")
    os.setsid()
    master, slave = pty.openpty()
    pty_created = time.monotonic()
    os.set_blocking(master, False)
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    attrs = termios.tcgetattr(slave)
    attrs[3] &= ~(termios.ECHO | termios.ECHONL | termios.ISIG)
    termios.tcsetattr(slave, termios.TCSAFLUSH, attrs)
    try:
        for line in sys.stdin.buffer:
            request = json.loads(line)
            code, timing = run(request["argv"], request["mode"], master, slave,
                               bool(request.get("preferTerminalAgent")))
            send(code=code, **timing)
    except Closed:
        # EOF during a request or Ctrl+C at the real terminal: do not reuse this PTY.
        return 130
    finally:
        # Closing our own PTY hangs up its session leader (this process).
        signal.signal(signal.SIGHUP, signal.SIG_IGN)
        os.close(master)
        os.close(slave)
    return 0


def terminate(_signum, _frame):
    raise Closed()


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, terminate)
    signal.signal(signal.SIGHUP, terminate)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    try:
        if sys.argv[1:] == ["--flush-terminal"]:
            termios.tcflush(0, termios.TCIFLUSH)
        else:
            sys.exit(main())
    except (Closed, OSError, ValueError, subprocess.SubprocessError):
        # No exception payload (which could include arguments or terminal data).
        sys.exit(1)
