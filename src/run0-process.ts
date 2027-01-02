import { spawn, spawnSync } from "node:child_process";
import { closeSync, constants, lstatSync, openSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { createOutputCapture, type Outcome, type Runner } from "./process.js";

const helper = fileURLToPath(new URL("./run0-shell.py", import.meta.url));

function systemIdentity(path: string): string {
	const selected = lstatSync(path);
	const canonical = realpathSync(path);
	const target = statSync(canonical);
	if (selected.uid !== 0 || !target.isFile() || (target.mode & 0o111) === 0)
		throw new Error(`Not a trusted executable: ${path}`);
	for (const start of [dirname(path), canonical]) {
		for (let candidate = start; ; candidate = dirname(candidate)) {
			const info = statSync(candidate);
			if (info.uid !== 0 || (info.mode & 0o022) !== 0 ||
				(candidate !== canonical && !info.isDirectory()))
				throw new Error(`Not a trusted system path: ${path}`);
			if (candidate === "/") break;
		}
	}
	return JSON.stringify([canonical, ...[selected, target].map(s => [s.dev, s.ino, s.mode, s.mtimeMs, s.ctimeMs])]);
}

export interface Run0Shell {
	readonly authPtyMarginMs?: number;
	run: Runner;
	close(): Promise<void>;
}

/**
 * Prefer the PTY terminal polkit agent over any session (desktop) agent when
 * Pi itself is not running in a graphical session: over SSH, or with no
 * DISPLAY/WAYLAND_DISPLAY the desktop agent may be unreachable or on another
 * seat, so its prompt can never be answered from this terminal. A herdr Core
 * pane (HC_TERMINAL_ID/HC_TERMINAL_SOCKET) is also the terminal in front of
 * the user even when a graphical systemd user service inherited DISPLAY, so
 * it wins over the desktop agent the same way SSH does.
 */
export function preferTerminalAgent(env: NodeJS.ProcessEnv = process.env): boolean {
	const inHerdrCorePane = Boolean(env.HC_TERMINAL_ID?.trim() || env.HC_TERMINAL_SOCKET?.trim());
	return inHerdrCorePane || Boolean(env.SSH_CONNECTION || env.SSH_TTY) || !(env.DISPLAY || env.WAYLAND_DISPLAY);
}

export function openRun0Shell(): Run0Shell {
	const run0 = "/usr/bin/run0";
	const python = "/usr/bin/python3";
	const identity = systemIdentity(run0);
	systemIdentity(python);
	// Ignore ambient sudo askpass and loader/systemd/bus overrides.
	const env = { PATH: "/usr/bin:/bin", TERM: process.env.TERM, LANG: process.env.LANG };
	// Bun does not reliably map numeric fd 0 to a higher child fd. Open
	// another reference to the terminal and give the worker that descriptor.
	const ttyInput = process.stdin.isTTY
		? openSync("/proc/self/fd/0", constants.O_RDONLY | constants.O_NOCTTY) : undefined;
	const child = (() => {
		try {
			return spawn(python, ["-I", "-B", helper], {
				env,
				stdio: ["pipe", "pipe", "ignore", ttyInput ?? "ignore", 1],
			});
		} finally {
			if (ttyInput !== undefined) closeSync(ttyInput);
		}
	})();
	const input = child.stdin!;
	const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity });
	let pending: { frame(line: string): void; died(code: number | null, error?: Error): void } | undefined;
	let closing: Promise<void> | undefined;
	let exited = false;
	let authInTerminal = false;
	let authPtyMarginMs: number | undefined;
	function flushAfterTermination(): Error | undefined {
		if (!authInTerminal) return;
		authInTerminal = false;
		// The worker could have died before discarding terminal typeahead. Do
		// not return input to the TUI until we have attempted that flush.
		const result = spawnSync(python, ["-I", "-B", helper, "--flush-terminal"], {
			env, stdio: ["inherit", "ignore", "ignore"], timeout: 500, killSignal: "SIGKILL",
		});
		if (result.status !== 0) return new Error("Could not flush terminal input after run0 authentication stopped");
	}
	const dead = new Promise<void>(resolve => {
		child.once("close", (code) => {
			exited = true;
			pending?.died(code, flushAfterTermination());
			lines.close();
			resolve();
		});
	});
	child.on("error", () => { void close().catch(() => {}); });
	input.on("error", () => { void close().catch(() => {}); });
	lines.on("error", () => { void close().catch(() => {}); });
	lines.on("line", (line) => pending?.frame(line));

	function close(): Promise<void> {
		if (closing) return closing;
		if (exited) return dead;
		input.end(); // EOF aborts the in-flight client and closes the PTY in the worker.
		closing = new Promise<void>((resolve, reject) => {
			const kill = setTimeout(() => child.kill("SIGKILL"), 1800);
			const watchdog = setTimeout(() => {
				child.unref();
				child.stdout?.destroy();
				input.destroy();
				const terminalError = flushAfterTermination();
				reject(new Error(`run0 shell termination could not be confirmed; restart Pi${terminalError ? `; ${terminalError.message}` : ""}`));
			}, 2500);
			void dead.then(() => {
				clearTimeout(kill);
				clearTimeout(watchdog);
				resolve();
			});
		});
		return closing;
	}

	const run: Runner = async (invocation): Promise<Outcome> => {
		if (closing || exited || pending || invocation.signal?.aborted)
			throw new Error("run0 shell is busy, cancelled or closed");
		if (systemIdentity(run0) !== identity)
			throw new Error("run0 binary changed; session authentication discarded");
		// The /usr/bin/run0 symlink name is significant: canonical systemd-run is a different CLI.
		const mode = invocation.interactive ? "auth" : invocation.captureDisplay ? "exec" : "check";
		const args = invocation.cwd ? [`--chdir=${invocation.cwd}`, ...invocation.args] : invocation.args;
		const output = createOutputCapture(invocation);
		return new Promise<Outcome>((resolve, reject) => {
			let cancelled = false;
			let timedOut = false;
			let protocolError: Error | undefined;
			const finish = (code: number | null, error?: Error) => {
				if (!pending) return;
				pending = undefined;
				clearTimeout(timer);
				invocation.signal?.removeEventListener("abort", abort);
				const captured = output.result();
				output.stop();
				if (error) reject(error);
				else resolve({ ...captured, code, cancelled, timedOut });
			};
			const abort = () => {
				cancelled = true;
				output.stop();
				void close().catch(error => finish(null, error));
			};
			const timer = setTimeout(() => {
				timedOut = true;
				abort();
			}, invocation.timeoutMs);
			pending = {
				frame(line) {
					if (cancelled || protocolError) return; // Wait for the PTY to close.
					try {
						const frame = JSON.parse(line);
						if (Number.isInteger(frame.code)) {
							if (mode === "auth") authPtyMarginMs = Number.isSafeInteger(frame.ptyMarginMs) ? frame.ptyMarginMs : undefined;
							authInTerminal = false; // The worker flushes before reporting an exit code.
							finish(frame.code < 0 ? null : frame.code);
						} else if (mode === "exec" && typeof frame.data === "string" && frame.data.length <= 10924) {
							const bytes = Buffer.from(frame.data, "base64");
							if (frame.stream === "stdout") output.writeStdout(bytes);
							else if (frame.stream === "stderr") output.writeStderr(bytes);
							else throw new Error();
						} else throw new Error();
					} catch {
						protocolError = new Error("Invalid run0 shell response");
						output.stop();
						void close().catch(error => finish(null, error));
					}
				},
				died(code, error) {
					if (error || protocolError) finish(null, error ?? protocolError);
					else if (cancelled || code === 130) {
						cancelled = true;
						finish(null);
					} else finish(null, new Error("run0 shell exited unexpectedly; check run0 (systemd ≥262), Python and PTY availability"));
				},
			};
			invocation.signal?.addEventListener("abort", abort, { once: true });
			if (invocation.signal?.aborted) abort();
			else {
				authInTerminal = mode === "auth";
				input.write(JSON.stringify({ argv: [run0, ...args], mode,
					...(mode === "auth" ? { preferTerminalAgent: preferTerminalAgent() } : {}) }) + "\n");
			}
		});
	};
	return { run, close, get authPtyMarginMs() { return authPtyMarginMs; } };
}
