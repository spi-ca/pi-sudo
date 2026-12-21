/** Temporary grant policy, independent of Pi UI and of the concrete subprocess implementation. */
import { isAbsolute } from "node:path";
import type { Outcome, Runner, SudoBackend } from "./process.js";

const AUTH_TIMEOUT_MS = 120_000;
const EXEC_TIMEOUT_MS = 60_000;
const INVALIDATE_TIMEOUT_MS = 5_000;
const MAX_MINUTES = 180;

// Only the fixed noninteractive true probe has captured diagnostic output.
// Authentication owns the terminal/askpass directly; never capture its output.
function probeFailure(result: Outcome): string {
	const state = result.cancelled ? "cancelled" : result.timedOut ? "timed out" : `exit ${result.code}`;
	const detail = result.stderr.replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, " ").trim();
	const summary = detail ? `: ${detail}` : "";
	return `Noninteractive sudo execution probe failed (${state})${summary}`.slice(0, 512);
}

function authFailure(result: Outcome, askpass: boolean): string {
	const phase = askpass ? "sudo -A -v" : "sudo -v";
	const state = result.cancelled ? "cancelled" : result.timedOut ? "timed out" : `exit ${result.code}`;
	return `${phase} authentication ${state}${askpass ? "; selected backend must support askpass (-A); no terminal/backend fallback" : ""}`;
}

export type Clock = {
	now(): number;
	wallNow?(): number;
	setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
	clearTimeout(timer: ReturnType<typeof setTimeout>): void;
};
export const approvalClock: Clock = {
	now: () => performance.now(),
	wallNow: () => Date.now(),
	setTimeout,
	clearTimeout,
};

export type ApprovalDeadline = { deadline: number; wallDeadline?: number };

export function approvalDeadline(clock: Clock, minutes: number): ApprovalDeadline {
	const ms = minutes * 60_000;
	const wall = clock.wallNow?.();
	return { deadline: clock.now() + ms, wallDeadline: wall === undefined ? undefined : wall + ms };
}

export function approvalRemainingMs(clock: Clock, approval?: ApprovalDeadline): number {
	if (!approval) return 0;
	// Wall time also expires an approval across suspend; monotonic time prevents rollback extending it.
	return Math.max(0, Math.min(approval.deadline - clock.now(),
		approval.wallDeadline === undefined ? Infinity : approval.wallDeadline - clock.wallNow!()));
}

export function validMinutes(input: string): number {
	if (!/^(?:[1-9]|[1-9][0-9]|1[0-7][0-9]|180)$/.test(input))
		throw new Error("Duration must be a whole number of minutes from 1 to 180");
	return Number(input);
}

export function validateExec(
	executable: string,
	args: string[],
	cwd?: string,
): void {
	if (
		!isAbsolute(executable) ||
		executable.includes("\0") ||
		executable.endsWith("/")
	)
		throw new Error("Executable must be an absolute file path");
	if (
		!Array.isArray(args) ||
		args.some((arg) => typeof arg !== "string" || arg.includes("\0"))
	)
		throw new Error("Arguments must be strings without NUL bytes");
	if (cwd !== undefined && (!isAbsolute(cwd) || cwd.includes("\0")))
		throw new Error("Working directory must be absolute");
}

/**
 * A process-local admission gate, not an OS capability or exclusive sudo cache.
 * One auth/exec operation may run at a time; lock closes admission synchronously
 * and waits for that operation before a final best-effort timestamp invalidation.
 */
export type ReauthTicket = { readonly reauth: unique symbol };

export class SudoAccess {
	private deadline?: number;
	private wallDeadline?: number;
	private pendingReauth?: { ticket: ReauthTicket; generation: number; deadline: number; wallDeadline?: number };
	private timer?: ReturnType<typeof setTimeout>;
	private active?: Promise<unknown>;
	private abort?: AbortController;
	private locking?: Promise<void>;
	// Revocation advances this fence so a late authentication cannot reopen access.
	private generation = 0;
	// A possibly live direct sudo process makes another grant unsafe in this runtime.
	private poisoned = false;
	private backend?: SudoBackend;

	/** Never substitute a newly detected provider inside an existing grant or cleanup. */
	private checkedBackend(): string {
		if (typeof this.sudo === "string") return this.sudo; // Offline policy fixtures.
		try {
			const current = this.sudo();
			if (!this.backend) this.backend = { ...current };
			else if (current.identity !== this.backend.identity || current.path !== this.backend.path ||
				current.selectedPath !== this.backend.selectedPath)
				throw new Error("selected sudo path or binary identity changed");
			return this.backend.path;
		} catch (error) {
			this.clear();
			throw new Error(`Sudo backend unavailable or changed; credential cache may remain valid; explicit /sudo unlock required; no backend retry: ${String(error)}`);
		}
	}

	private async invoke(invocation: Omit<Parameters<Runner>[0], "executable">): Promise<Outcome> {
		const result = await this.run({ ...invocation, executable: this.checkedBackend() });
		if (result.terminationUnconfirmed) {
			this.poisoned = true;
			throw new Error(
				"sudo process termination could not be confirmed. Inspect running privileged processes; restart Pi before another unlock.",
			);
		}
		// A package replacement during authentication/execution cannot retain admission.
		this.checkedBackend();
		return result;
	}

	constructor(
		private readonly run: Runner,
		private readonly sudo: string | (() => SudoBackend),
		private readonly time: Clock = approvalClock,
		private readonly onChange: () => void = () => {},
		private readonly onExpiryError: (error: unknown) => void = () => {},
	) {}

	/** Also initiates revocation when a delayed timer has not yet observed expiry. */
	remainingMs(): number {
		if (this.deadline === undefined) return 0;
		const remaining = approvalRemainingMs(this.time, { deadline: this.deadline, wallDeadline: this.wallDeadline });
		if (remaining <= 0) {
			void this.lock().catch(this.onExpiryError);
			return 0;
		}
		return remaining;
	}

	/** Remove logical authority before any asynchronous cleanup can fail or stall. */
	private clear(): void {
		this.generation++;
		this.deadline = undefined;
		this.wallDeadline = undefined;
		this.pendingReauth = undefined;
		if (this.timer) this.time.clearTimeout(this.timer);
		this.timer = undefined;
		this.onChange();
	}

	// Reject contention rather than queueing privileged work across a grant boundary.
	private start<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
		if (this.poisoned)
			throw new Error(
				"Sudo process termination was unconfirmed; inspect processes and restart Pi",
			);
		if (this.active || this.locking)
			throw new Error("Sudo is busy (unlock, execution or lock in progress)");
		const abort = new AbortController();
		this.abort = abort;
		const task = work(abort.signal);
		this.active = task;
		void task
			.finally(() => {
				if (this.active === task) {
					this.active = undefined;
					this.abort = undefined;
				}
			})
			.catch(() => {});
		return task;
	}

	private async invalidate(): Promise<void> {
		let result: Outcome;
		try {
			result = await this.invoke({
				args: ["-k"],
				timeoutMs: INVALIDATE_TIMEOUT_MS,
			});
		} catch (error) {
			throw new Error(`sudo -k failed; credential cache may remain valid; ${String(error)}`);
		}
		if (result.code !== 0 || result.cancelled || result.timedOut)
			throw new Error(`sudo -k failed; credential cache may remain valid (${result.cancelled ? "cancelled" : result.timedOut ? "timed out" : `exit ${result.code}`})`);
	}

	/** Revoke admission synchronously, before UI waits. The handle cannot mint or extend a grant. */
	beginReauth(): ReauthTicket {
		if (this.active || this.locking || this.poisoned) throw new Error("Sudo is busy or unavailable");
		const remaining = this.remainingMs();
		if (!remaining) throw new Error("Sudo is locked or expired; use /sudo unlock first");
		this.checkedBackend();
		const deadline = this.deadline!;
		const wallDeadline = this.wallDeadline;
		this.clear();
		const ticket = {} as ReauthTicket;
		const generation = this.generation;
		this.pendingReauth = { ticket, generation, deadline, wallDeadline };
		this.timer = this.time.setTimeout(() => { void this.lock().catch(this.onExpiryError); }, remaining);
		this.timer.unref?.();
		return ticket;
	}

	/** Display-only bound; authentication still checks the private deadlines. */
	reauthRemainingMs(ticket: ReauthTicket): number {
		const pending = this.pendingReauth;
		if (!pending || pending.ticket !== ticket || pending.generation !== this.generation)
			throw new Error("Reauth was revoked");
		const remaining = approvalRemainingMs(this.time, pending);
		if (remaining <= 0) {
			void this.lock().catch(this.onExpiryError);
			throw new Error("Reauth expired");
		}
		return remaining;
	}

	/** Only the current handle can clean up its own abandoned attempt. */
	async abandonReauth(ticket: ReauthTicket): Promise<void> {
		if (this.pendingReauth?.ticket === ticket) await this.lock();
	}

	async reauth(ticket: ReauthTicket, interactive: boolean, askpass?: () => string): Promise<void> {
		if (!interactive) throw new Error("Reauth requires interactive Pi TUI and a real terminal");
		const pending = this.pendingReauth;
		if (!pending || pending.ticket !== ticket || pending.generation !== this.generation)
			throw new Error("Reauth was revoked");
		if (this.active || this.locking) throw new Error("Sudo is busy");
		this.reauthRemainingMs(ticket);
		this.pendingReauth = undefined;
		if (this.timer) this.time.clearTimeout(this.timer);
		this.timer = undefined;
		return this.authenticate(pending.generation, pending.deadline, pending.wallDeadline, askpass);
	}

	async unlock(
		minutes: number,
		interactive: boolean,
		askpass?: () => string,
	): Promise<void> {
		if (!interactive)
			throw new Error(
				"Unlock requires interactive Pi TUI and a real terminal on stdin/stdout/stderr",
			);
		if (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_MINUTES)
			throw new Error("Duration must be 1–180 minutes");
		if (this.active || this.locking || this.pendingReauth) throw new Error("Sudo is busy");
		if (this.deadline !== undefined)
			throw new Error("Already unlocked; lock first (no automatic renewal)");
		const generation = ++this.generation;
		return this.authenticate(generation, undefined, undefined, askpass, minutes);
	}

	private authenticate(generation: number, originalDeadline: number | undefined, originalWallDeadline: number | undefined,
		askpass: (() => string) | undefined, minutes?: number): Promise<void> {
		return this.start(async (signal) => {
			let invalidated = false;
			try {
				// Only a new explicit unlock may select a new backend. Reauth/cleanup stay pinned.
				if (minutes !== undefined && typeof this.sudo !== "string") this.backend = { ...this.sudo() };
				await this.invalidate();
				// Combining -k with -v ignores and does not update the cache.
				invalidated = true;
				if (signal.aborted) throw new Error("Unlock cancelled");
				// Resolve and recheck immediately before sudo's authentication child starts.
				const helper = askpass?.();
				let auth: Outcome;
				try {
					auth = await this.invoke({
						args: helper ? ["-A", "-v"] : ["-v"],
						interactive: !helper,
						askpass: helper,
						timeoutMs: AUTH_TIMEOUT_MS,
						signal,
					});
				} catch (error) {
					throw new Error(`${helper ? "sudo -A -v" : "sudo -v"} authentication transport failed: ${String(error)}`);
				}
				if (
					auth.code !== 0 ||
					auth.cancelled ||
					auth.timedOut ||
					signal.aborted
				)
					throw new Error(signal.aborted ? "Unlock cancelled during sudo authentication" : authFailure(auth, Boolean(helper)));
				// Verify the execution path (same process parent, noninteractive, real command), not just -v.
				let probe: Outcome;
				try {
					probe = await this.invoke({
						args: ["-n", "--", "/usr/bin/true"],
						timeoutMs: INVALIDATE_TIMEOUT_MS,
						signal,
					});
				} catch (error) {
					throw new Error(`Noninteractive sudo execution probe transport failed: ${String(error)}`);
				}
				if (
					probe.code !== 0 ||
					probe.cancelled ||
					probe.timedOut ||
					signal.aborted
				)
					throw new Error(signal.aborted ? "Unlock cancelled during sudo execution probe" : probeFailure(probe));
				if (generation !== this.generation)
					throw new Error("Unlock was revoked");
				// Reauth never resets either clock, even while consent/authentication takes time.
				const { deadline, wallDeadline } = originalDeadline === undefined
					? approvalDeadline(this.time, minutes!) : { deadline: originalDeadline, wallDeadline: originalWallDeadline };
				const remaining = approvalRemainingMs(this.time, { deadline, wallDeadline });
				if (remaining <= 0) throw new Error("Reauth expired before completion");
				this.deadline = deadline;
				this.wallDeadline = wallDeadline;
				this.timer = this.time.setTimeout(() => {
					void this.lock().catch(this.onExpiryError);
				}, remaining);
				this.timer.unref?.();
				this.onChange();
			} catch (error) {
				this.clear();
				if (invalidated) {
					try {
						await this.invalidate();
					} catch {
						throw new Error(
							`sudo -k cleanup failed; credential cache may remain valid; original: ${String(error)}`,
						);
					}
				}
				throw error;
			}
		});
	}

	async exec(
		executable: string,
		args: string[],
		cwd?: string,
		signal?: AbortSignal,
		onOutput?: Parameters<Runner>[0]["onOutput"],
	): Promise<Outcome> {
		validateExec(executable, args, cwd);
		if (!this.remainingMs())
			throw new Error("Sudo is locked or expired; use /sudo unlock first");
		return this.start(async (ownSignal) => {
			let revoked = false;
			const onAbort = () => this.abort?.abort();
			if (signal?.aborted) onAbort();
			else signal?.addEventListener("abort", onAbort, { once: true });
			try {
				const remaining = this.remainingMs();
				if (ownSignal.aborted || !remaining)
					throw new Error("Sudo execution cancelled or expired before spawn");
				const result = await this.invoke({
					args: ["-n", "--", executable, ...args],
					cwd,
					timeoutMs: Math.min(EXEC_TIMEOUT_MS, remaining),
					signal: ownSignal,
					onOutput,
					captureDisplay: true,
				});
				// Do not mutate runner-owned outcomes (a fake runner may reuse them).
				const outcome = {
					...result,
					cancelled: result.cancelled || ownSignal.aborted,
				};
				// A completed nonzero exit may be a sudo denial or a command failure.
				// Neither renews the grant; do not infer which from stderr or re-authenticate.
				if (outcome.code === null || outcome.cancelled || outcome.timedOut) {
					this.clear();
					revoked = true;
					try {
						await this.invalidate();
					} catch {
						outcome.cleanupWarning =
							"sudo -k cleanup failed; credential cache may remain valid";
					}
				}
				return outcome;
			} catch (error) {
				if (!revoked) {
					this.clear();
					try {
						await this.invalidate();
					} catch {
						throw new Error(
							`sudo -k cleanup failed; credential cache may remain valid; original: ${String(error)}`,
						);
					}
				}
				throw error;
			} finally {
				signal?.removeEventListener("abort", onAbort);
			}
		});
	}

	/** Repeated locks share cleanup; they never wait to close logical admission. */
	lock(): Promise<void> {
		if (this.locking) return this.locking;
		this.clear();
		this.abort?.abort();
		const active = this.active;
		// An in-flight sudo can update its timestamp: invalidate again after it settles.
		const task = (async () => {
			if (active) await active.catch(() => {});
			await this.invalidate();
		})();
		this.locking = task;
		void task
			.finally(() => {
				if (this.locking === task) this.locking = undefined;
			})
			.catch(() => {});
		return task;
	}
}
