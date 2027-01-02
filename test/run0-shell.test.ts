import { test, expect } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { preferTerminalAgent } from "../src/run0-process.ts";

const helper = fileURLToPath(new URL("../src/run0-shell.py", import.meta.url));
const linuxUser = process.platform === "linux" && process.getuid?.() !== 0;

test("preferTerminalAgent forces the terminal agent only outside a graphical session", () => {
	expect(preferTerminalAgent({ SSH_CONNECTION: "client 1 server 22" })).toBe(true);
	expect(preferTerminalAgent({ SSH_TTY: "/dev/pts/3" })).toBe(true);
	expect(preferTerminalAgent({})).toBe(true);
	expect(preferTerminalAgent({ DISPLAY: "" })).toBe(true);
	expect(preferTerminalAgent({ DISPLAY: ":0" })).toBe(false);
	expect(preferTerminalAgent({ WAYLAND_DISPLAY: "wayland-1" })).toBe(false);
	// SSH wins even when X11 forwarding provides DISPLAY: the session agent
	// still belongs to the remote desktop, not to this terminal.
	expect(preferTerminalAgent({ SSH_CONNECTION: "x", DISPLAY: ":0" })).toBe(true);
	// A herdr Core pane is the terminal in front of the user even when a
	// graphical systemd user service inherited DISPLAY into it.
	expect(preferTerminalAgent({ DISPLAY: ":0", HC_TERMINAL_ID: "pane-1" })).toBe(true);
	expect(preferTerminalAgent({ DISPLAY: ":0", HC_TERMINAL_SOCKET: "/tmp/herdr.sock" })).toBe(true);
	expect(preferTerminalAgent({ WAYLAND_DISPLAY: "wayland-1", HC_TERMINAL_SOCKET: "/tmp/herdr.sock" })).toBe(true);
	expect(preferTerminalAgent({ HC_TERMINAL_ID: "pane-1" })).toBe(true);
	// Whitespace-only HC values do not identify a Core pane.
	expect(preferTerminalAgent({ DISPLAY: ":0", HC_TERMINAL_ID: "  ", HC_TERMINAL_SOCKET: " " })).toBe(false);
});

test.skipIf(!linuxUser)("run0 shell pins the same real controlling PTY, parent, UID and cgroup only until close", () => {
	const result = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", String.raw`
import base64, json, os, subprocess, sys

def shell():
    return subprocess.Popen([sys.executable, '-I', '-B', sys.argv[1]],
                            stdin=subprocess.PIPE, stdout=subprocess.PIPE)

probe = '''import json, os
p = os.getppid()
fd = os.open('/dev/tty', os.O_RDWR)
fields = lambda pid: open(f'/proc/{pid}/stat').read().rsplit(')', 1)[1].split()
assert fields(p)[4] == fields(os.getpid())[4] != '0'
print(json.dumps([p, os.getsid(0), fields(p)[4], os.getuid(),
                  open('/proc/self/cgroup').read(), os.isatty(fd)]))'''

def request(worker):
    worker.stdin.write(json.dumps(dict(argv=[sys.executable, '-c', probe], mode='exec')).encode() + b'\n')
    worker.stdin.flush()
    data = b''
    for line in worker.stdout:
        frame = json.loads(line)
        if 'code' in frame:
            assert frame['code'] == 0, data
            return json.loads(data)
        assert frame['stream'] == 'stdout'
        data += base64.b64decode(frame['data'])
    raise AssertionError('no response')

with shell() as first, shell() as next_session:
    a, b, c = request(first), request(first), request(next_session)
    assert a == b and a[0] == a[1] == first.pid and a[3] == os.getuid() and a[5]
    assert c[0] != a[0] and c[2] != a[2]
    first.stdin.close()
    assert first.wait(timeout=2) == 0 and not os.path.exists(f'/proc/{first.pid}')
    next_session.stdin.close()
`, helper], { encoding: "utf8", timeout: 6000 });
	expect(result.error).toBeUndefined();
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
});

test.skipIf(!linuxUser)("authentication reads only from the real terminal bridge and Ctrl+C closes the worker", () => {
	const result = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", String.raw`
import fcntl, json, os, pty, select, subprocess, sys, termios, tty

master, slave = pty.openpty()
master = fcntl.fcntl(master, fcntl.F_DUPFD_CLOEXEC, 10)
tty.setraw(slave)
original = termios.tcgetattr(slave)
os.dup2(slave, 3)
os.dup2(slave, 4)
worker = subprocess.Popen([sys.executable, '-I', '-B', sys.argv[1]], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, pass_fds=(3,4),
                          env={**os.environ, 'SYSTEMD_POLKIT_AGENT_FALLBACK': '1'})

def start():
    probe = """import os
assert os.environ['SYSTEMD_POLKIT_AGENT_FALLBACK'] == '1'
fields = open('/proc/self/stat').read().rsplit(')', 1)[1].split()
start = int(fields[19]) / os.sysconf('SC_CLK_TCK')
boot = next(int(line.split()[1]) for line in open('/proc/stat') if line.startswith('btime '))
assert start >= os.fstat(0).st_ctime - boot
print('fixture prompt:', flush=True)
v = input()
print('tty-only:' + v, flush=True)
"""
    argv = [sys.executable, '-c', probe]
    worker.stdin.write(json.dumps(dict(argv=argv, mode='auth')).encode() + b'\n')
    worker.stdin.flush()

def read_tty(until, timeout=2):
    output = b''
    while until not in output:
        assert select.select([master], [], [], timeout)[0], output
        output += os.read(master, 4096)
    return output

try:
    os.write(master, b'early\n')
    start()
    read_tty(b'fixture prompt:', 8)
    os.write(master, b'fake-input\n')
    assert b'tty-only:fake-input' in read_tty(b'tty-only:fake-input')
    frame = json.loads(worker.stdout.readline())
    assert frame.pop('ptyMarginMs') >= 0 and frame == {'code': 0}
    assert termios.tcgetattr(4) == original
    # No mode overrides the agent preference.
    for mode in ('check', 'exec'):
        argv = [sys.executable, '-c', "import os; assert os.environ['SYSTEMD_POLKIT_AGENT_FALLBACK'] == '1'"]
        worker.stdin.write(json.dumps(dict(argv=argv, mode=mode)).encode() + b'\n')
        worker.stdin.flush()
        assert json.loads(worker.stdout.readline()) == {'code': 0}
    start()
    read_tty(b'fixture prompt:')
    os.write(master, b'\x03')
    assert worker.wait(timeout=2) == 130
    assert worker.stdout.read() == b'' and termios.tcgetattr(4) == original
finally:
    if worker.poll() is None:
        worker.terminate()
        worker.wait(timeout=2)
`, helper], { encoding: "utf8", timeout: 20000 });
	expect(result.error).toBeUndefined();
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
}, 22000);

test.skipIf(!linuxUser)("run0 shell drops a queued request if cancellation EOF is already observable", () => {
	const result = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", String.raw`
import json, subprocess, sys
request = json.dumps(dict(argv=[sys.executable, '-c', 'print("dispatched")'], mode='exec')).encode() + b'\n'
# A regular pipe preloaded with data and EOF models a worker waking up late.
import os
reader, writer = os.pipe()
os.write(writer, request)
os.close(writer)
with subprocess.Popen([sys.executable, '-I', '-B', sys.argv[1]], stdin=reader, stdout=subprocess.PIPE) as worker:
    os.close(reader)
    assert worker.stdout.read() == b''
    assert worker.wait(timeout=2) == 130
`, helper], { encoding: "utf8", timeout: 4000 });
	expect(result.error).toBeUndefined();
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
});

test.skipIf(!linuxUser)("closing the control pipe interrupts backpressured auth terminal output", () => {
	const result = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", String.raw`
import fcntl, json, os, pty, select, subprocess, sys, tty
master, slave = pty.openpty()
master = fcntl.fcntl(master, fcntl.F_DUPFD_CLOEXEC, 10)
tty.setraw(slave)
os.dup2(slave, 3)
os.dup2(slave, 4)
with subprocess.Popen([sys.executable, '-I', '-B', sys.argv[1]], stdin=subprocess.PIPE,
                      stdout=subprocess.PIPE, pass_fds=(3,4)) as worker:
    argv = [sys.executable, '-c', 'import os; os.write(1, b"x" * 2_000_000)']
    worker.stdin.write(json.dumps(dict(argv=argv, mode='auth')).encode() + b'\n')
    worker.stdin.flush()
    while True:
        assert select.select([master], [], [], 8)[0]
        if b'x' in os.read(master, 4096):
            break
    # Leave the real terminal output unread and stop the bridge.
    worker.stdin.close()
    assert worker.wait(timeout=2) == 130 and worker.stdout.read() == b''
`, helper], { encoding: "utf8", timeout: 20000 });
	expect(result.error).toBeUndefined();
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
}, 22000);

test.skipIf(!linuxUser || !existsSync("/usr/bin/run0") || !existsSync("/usr/bin/script"))(
	"production transport maps stdin to a controlling terminal under Bun without password capture", () => {
		const script = String.raw`
import { openRun0Shell } from "./src/run0-process.ts";
process.stdin.setRawMode(true);
const shell = openRun0Shell();
try {
	const result = await shell.run({ executable: "/usr/bin/run0", args: ["--version"], interactive: true, timeoutMs: 8500 });
	if (result.code !== 0 || result.stdout || result.stderr || !Number.isInteger(shell.authPtyMarginMs)) throw new Error("invalid terminal handoff");
	console.log("terminal-handoff-ok");
} finally {
	await shell.close();
	process.stdin.setRawMode(false);
}
`;
		const quote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;
		const result = spawnSync("/usr/bin/script", ["-qec", `${quote(process.execPath)} -e ${quote(script)}`, "/dev/null"], {
			cwd: fileURLToPath(new URL("..", import.meta.url)),
			encoding: "utf8", timeout: 10000,
		});
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(0);
		expect(result.stdout).toContain("terminal-handoff-ok");
	}, 12000,
);

test.skipIf(!linuxUser)("auth frame preferTerminalAgent forces SYSTEMD_POLKIT_AGENT_FALLBACK=0", () => {
	const result = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", String.raw`
import fcntl, json, os, pty, subprocess, sys, tty
master, slave = pty.openpty()
master = fcntl.fcntl(master, fcntl.F_DUPFD_CLOEXEC, 10)
tty.setraw(slave)
os.dup2(slave, 3)
os.dup2(slave, 4)
with subprocess.Popen([sys.executable, '-I', '-B', sys.argv[1]], stdin=subprocess.PIPE,
                      stdout=subprocess.PIPE, pass_fds=(3,4),
                      env={**os.environ, 'SYSTEMD_POLKIT_AGENT_FALLBACK': '1'}) as worker:
    probe = "import os; assert os.environ['SYSTEMD_POLKIT_AGENT_FALLBACK'] == '0'"
    frame = json.dumps(dict(argv=[sys.executable, '-c', probe], mode='auth', preferTerminalAgent=True))
    worker.stdin.write(frame.encode() + b'\n')
    worker.stdin.flush()
    assert json.loads(worker.stdout.readline())['code'] == 0
`, helper], { encoding: "utf8", timeout: 8000 });
	expect(result.error).toBeUndefined();
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
}, 10000);

test.skipIf(!linuxUser)("run0 preparation honors Ctrl+C with blocked output and at the dispatch boundary", () => {
	const result = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", String.raw`
import os, runpy, sys, time
bridge = runpy.run_path(sys.argv[1])
delay = bridge['auth_delay']
assert delay(10) == delay(5.0) == 0
assert abs(delay(1.25) - 3.75) < 1e-8
assert delay(0) == 5.0
assert delay(-5) == 5.1
control, keep = os.pipe()
os.dup2(control, 0)
reader, writer = os.pipe()
sink, output = os.pipe()
os.set_blocking(output, False)
try:
    while True:
        os.write(output, b'x' * 4096)
except BlockingIOError:
    pass
for delay in (5, 0):
    os.write(writer, b'early\x03')
    try:
        bridge['prepare_auth'](reader, output, time.monotonic() + delay)
    except bridge['Closed']:
        continue
    raise AssertionError('Ctrl+C lost')
`, helper], { encoding: "utf8", timeout: 2500 });
	expect(result.error).toBeUndefined();
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
});

test.skipIf(!linuxUser)("run0 cancels when GUI success races with queued raw Ctrl+C", () => {
	const result = spawnSync("/usr/bin/python3", ["-I", "-B", "-c", String.raw`
import fcntl, os, pty, runpy, subprocess, sys, tty
bridge = runpy.run_path(sys.argv[1])
master, slave = pty.openpty()
master = fcntl.fcntl(master, fcntl.F_DUPFD_CLOEXEC, 10)
tty.setraw(slave)
os.dup2(slave, 3)
os.dup2(slave, 4)
control, keep = os.pipe()
os.dup2(control, 0)
inner, terminal = pty.openpty()
bridge['run'].__globals__['auth_delay'] = lambda *args: 0
# Queue cancellation after select has returned but before the bridge sees success.
original = subprocess.Popen.poll
def poll(self):
    code = original(self)
    if code == 0:
        os.write(master, b'early\x03')
    return code
subprocess.Popen.poll = poll
try:
    bridge['run']([sys.executable, '-c', 'pass'], 'auth', inner, terminal)
except bridge['Closed']:
    pass
else:
    raise AssertionError('GUI completion swallowed cancellation')
`, helper], { encoding: "utf8", timeout: 3000 });
	expect(result.error).toBeUndefined();
	expect(result.stderr).toBe("");
	expect(result.status).toBe(0);
});
