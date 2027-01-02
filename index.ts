/** Pi adapter: user consent and terminal ownership live here; grant policy lives in SudoAccess. */
import { Type } from "typebox";
import { Container, truncateToWidth } from "@earendil-works/pi-tui";
import { createQuestionnaireComponent, normalizeQuestions, type QuestionnaireResult } from "pi-ask-user/ui";
import type { TUI, TuiMainScreenRenderState } from "@earendil-works/pi-tui";
import type {
	ExtensionAPI,
	ExtensionUIContext,
	ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";
import { trustedAskpass } from "./src/askpass.js";
import { boundedError, boundedText, formatOutcome } from "./src/output.js";
import { runProcess, selectBackendFamily, sudoBackend, type Outcome, type Runner, type SudoBackend } from "./src/process.js";
import { approvalClock, approvalDeadline, approvalRemainingMs, SudoAccess, validateExec, validMinutes, type ApprovalDeadline, type Clock, type ReauthTicket } from "./src/sudo.js";
import { openRun0Shell, preferTerminalAgent, type Run0Shell } from "./src/run0-process.js";
import { createCallRenderer, renderResult, safeText, type CallClock } from "./src/render.js";

const approvalWarnings = [
	"• The model can run any sudo-policy command without asking again. Use sudo_exec, not bash.",
	"• Untrusted text may influence the model.",
	"• Lock cannot undo changes or guarantee root descendants stop.",
	"• This terminal's sudo cache may be shared.",
];

async function approveUnlock(ui: ExtensionUIContext, minutes: number, mode: string, reauth = false, signal?: AbortSignal): Promise<boolean> {
	const prompt = reauth
		? `Reauthenticate sudo_exec for the remaining window (at most ${minutes} ${minutes === 1 ? "minute" : "minutes"}; no extension)?`
		: `Allow sudo_exec to run as administrator for up to ${minutes} ${minutes === 1 ? "minute" : "minutes"}?`;
	const authentication = mode === "terminal" ? "Authenticate in this terminal" : `Authenticate with ${mode}`;
	// The askpass path can be arbitrarily long. Reject, rather than let the
	// questionnaire silently shorten a disclosure or drop a risk warning.
	return approveDisclosure(ui, [prompt, authentication, ...approvalWarnings].join("\n"), signal);
}

async function approveDisclosure(ui: ExtensionUIContext, disclosure: string, signal?: AbortSignal): Promise<boolean> {
	const questions = normalizeQuestions({ questions: [{
		id: "sudo", prompt: disclosure,
		options: [{ value: "no", label: "NO (default)" }, { value: "yes", label: "YES" }],
		defaultValues: ["no"], allowOther: false, optional: false,
		multiSelect: false, requireReview: false,
	}] });
	if (typeof questions === "string" || questions.length !== 1 || questions[0]?.prompt !== disclosure ||
		questions[0]?.id !== "sudo" || questions[0]?.options.length !== 2 ||
		questions[0]?.options[0]?.value !== "no" || questions[0]?.options[0]?.label !== "NO (default)" ||
		questions[0]?.options[1]?.value !== "yes" || questions[0]?.options[1]?.label !== "YES" ||
		questions[0]?.defaultValues.length !== 1 || questions[0]?.defaultValues[0] !== "no" ||
		questions[0]?.allowOther || questions[0]?.optional || questions[0]?.multiSelect || questions[0]?.requireReview)
		throw new Error("Sudo consent disclosure cannot be shown intact");
	const cancelled: QuestionnaireResult = { cancelled: true, questions, answers: [] };
	let dismiss: (() => void) | undefined;
	const onAbort = () => dismiss?.();
	signal?.addEventListener("abort", onAbort, { once: true });
	try {
		const result = await ui.custom<QuestionnaireResult>((tui, theme, keybindings, done) => {
			dismiss = () => done(cancelled);
			if (signal?.aborted) dismiss();
			let shown: { width: number; columns: number; rows: number; lines: number } | undefined;
			let component: ReturnType<typeof createQuestionnaireComponent>;
			const fullFrame = (width: number) => component.render(width);
			const fits = (width: number, lines: number) =>
				width >= 32 && width === tui.terminal.columns &&
				lines <= Math.max(0, tui.terminal.rows - 5);
			const contains = (child: TUI["children"][number]): boolean =>
				child === wrapper || (child instanceof Container && child.children.some(contains));
			const canSubmit = (answer: QuestionnaireResult): boolean => {
				const selected = answer.answers.find(item => item.id === "sudo");
				if (selected?.kind === "single" && selected.value === "no") return true;
				if (selected?.kind !== "single" || selected.value !== "yes") return false;
				const width = tui.terminal.columns;
				const lines = fullFrame(width).length;
				if (shown && shown.width === width && shown.columns === width &&
					shown.rows === tui.terminal.rows && shown.lines === lines && fits(width, lines)) {
					// Pi 0.87.1 mounts the transcript first, then fixed dock components.
					// Reserve every dock sibling at full height and one transcript row.
					const owner = tui.children.find(contains);
					const siblings = tui.children.slice(1).filter(child => child !== owner);
					const available = tui.terminal.rows - 1 - siblings.reduce((rows, child) => rows + child.render(width).length, 0);
					if (owner && owner !== tui.children[0] && lines <= available) return true;
				}
				ui.notify("Sudo consent is clipped; enlarge the terminal or reduce widgets, then confirm again. Esc cancels.", "warning");
				return false;
			};
			component = createQuestionnaireComponent({ questions, tui, theme, keybindings, done, canSubmit });
			const wrapper = {
				get focused() { return component.focused; },
				set focused(value: boolean) {
					// Host dialog restoration returns focus before repainting the dock.
					// A frame from before focus changed is no longer proof of visibility.
					shown = undefined;
					component.focused = value;
				},
				render(width: number) {
					const lines = fullFrame(width);
					shown = fits(width, lines.length)
						? { width, columns: tui.terminal.columns, rows: tui.terminal.rows, lines: lines.length }
						: undefined;
					return shown ? lines : [truncateToWidth(theme.fg("warning", "Resize / Esc to cancel"), Math.max(1, width), "")];
				},
				invalidate() { shown = undefined; component.invalidate(); },
				handleInput(data: string) { component.handleInput(data); },
				handleMouse(event: Parameters<typeof component.handleMouse>[0]) { return component.handleMouse(event); },
			};
			return wrapper;
		}, { blocked: { kind: "permission", message: "Approve sudo access" } });
		return !signal?.aborted && !result.cancelled && result.answers.some(answer =>
			answer.id === "sudo" && answer.kind === "single" && answer.value === "yes");
	} finally {
		signal?.removeEventListener("abort", onAbort);
	}
}

// waitForIdle has no cancellation API in Pi 0.87.1. Release this command's
// ownership on revocation without waiting for a potentially long agent turn.
async function waitForIdleOrRevoked(waitForIdle: () => Promise<void>, signal: AbortSignal): Promise<void> {
	if (signal.aborted) throw new Error("Unlock was revoked");
	let onAbort!: () => void;
	const revoked = new Promise<never>((_resolve, reject) => {
		onAbort = () => reject(new Error("Unlock was revoked"));
		signal.addEventListener("abort", onAbort, { once: true });
	});
	try {
		await Promise.race([waitForIdle(), revoked]);
	} finally {
		signal.removeEventListener("abort", onAbort);
	}
}

// sudo inherits the real TTY. In regular mode, stop() moves below the footer;
// after sudo writes, old differential-render coordinates cannot be trusted.
function checkTerminalAuthHandoff(tui: TUI): void {
	if (tui.mode === "regular") {
		if (typeof (tui as TUI & { captureRenderState?: unknown }).captureRenderState !== "function" ||
			typeof (tui as TUI & { restoreRenderState?: unknown }).restoreRenderState !== "function")
			throw new Error("Regular TUI does not support safe terminal authentication handoff");
	} else if (tui.mode !== "fullscreen") {
		throw new Error("Unsupported TUI mode for terminal authentication");
	}
}

function terminalAuthHandoff(tui: TUI): void {
	if (tui.mode === "regular") tui.stop();
	else tui.stop({ preserveScreen: true });
}

function resumeTerminalAuth(tui: TUI): void {
	if (tui.mode === "regular") {
		const main = tui as TUI & {
			captureRenderState(): TuiMainScreenRenderState;
			restoreRenderState(state: TuiMainScreenRenderState): void;
		};
		// Cancellation can leave sudo's prompt mid-line. Re-anchor on a fresh line.
		tui.terminal.write("\r\n");
		main.restoreRenderState({
			...main.captureRenderState(),
			previousLines: [], previousWidth: 0, previousHeight: 0,
			cursorRow: 0, hardwareCursorRow: 0, maxLinesRendered: 0, previousViewportTop: 0,
		});
	}
	tui.start();
	// The host can request a render while authentication has TUI stopped.
	// Pi 0.87.1 leaves that request pending, so start() alone may never schedule
	// another frame. Flush without force: force would clear regular scrollback.
	tui.renderNow();
}

function checkHost(): void {
	if (process.platform !== "linux" && process.platform !== "darwin")
		throw new Error("pi-sudo supports Linux and macOS only");
	if (process.getuid?.() === 0)
		throw new Error("Run Pi as a regular user, not root");
}

type StatusTimer = Pick<Clock, "setTimeout" | "clearTimeout">;

function createUnlockStatus(backend: "sudo" | "run0", timer: StatusTimer, refresh: () => void) {
	let tick: ReturnType<typeof setTimeout> | undefined;
	const stop = () => {
		if (tick) timer.clearTimeout(tick);
		tick = undefined;
	};
	return {
		stop,
		show(ui: ExtensionUIContext, ms: number, phase?: string, cacheWarning?: boolean) {
			stop();
			let label: string | undefined;
			if (ms > 0) {
				const seconds = Math.ceil(ms / 1000);
				label = `⚡ ${backend} · unlocked ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
				if (ms <= 30_000) label = ui.theme.bold(label);
				tick = timer.setTimeout(refresh, Math.min(1000, ms));
				tick.unref?.();
			} else if (cacheWarning) label = `⚠ ${backend} · cache uncertain`;
			else if (phase) label = `⏳ ${backend} · ${phase}`;
			ui.setStatus("pi-sudo", label ? ui.theme.fg(ms <= 0 && cacheWarning ? "error" : "warning", label) : undefined);
		},
	};
}

export function sudoExtension(
	pi: ExtensionAPI,
	run: Runner = runProcess,
	hasTerminal = () =>
		Boolean(
			process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY,
		),
	ensureHost = checkHost,
	askpassEnvironment = () => process.env.SUDO_ASKPASS,
	resolveAskpass = trustedAskpass,
	statusTimer: StatusTimer = globalThis,
	accessClock?: Clock,
	resolveBackend: () => SudoBackend = sudoBackend,
	callClock?: CallClock,
): void {
	let ui: ExtensionUIContext | undefined;
	let closed = false;
	let cacheWarning = false;
	const unlockStatus = createUnlockStatus("sudo", statusTimer, updateStatus);
	const cleanupFailed = (error: unknown) =>
		String(error).includes("sudo -k cleanup failed; credential cache may remain valid") ||
		String(error).includes("sudo -k failed; credential cache may remain valid") ||
		String(error).includes("Sudo backend unavailable or changed; credential cache may remain valid");
	function updateStatus(): void {
		if (closed || !ui) return;
		// remainingMs may synchronously revoke an expired grant and call back here.
		const remaining = access.remainingMs();
		if (closed || !ui) return;
		unlockStatus.show(ui, remaining, pending?.epoch === authorizationEpoch ? pending.phase : undefined, cacheWarning);
	}
	let pending: { epoch: number; abort: AbortController; phase: string } | undefined;
	// Cleanup ownership, not authorization: only SudoAccess can admit an execution.
	let touched = false;
	// Fence UI awaits before unlock starts; SudoAccess.generation fences the later auth awaits.
	let authorizationEpoch = 0;
	// Host checks remain separate from SudoAccess's lazy, pinned backend validation.
	const checkedRun: Runner = async (invocation) => {
		const invalidating = invocation.args[0] === "-k";
		try {
			ensureHost();
			const result = await run(invocation);
			if (invalidating) {
				cacheWarning = result.code !== 0 || result.cancelled || result.timedOut || Boolean(result.terminationUnconfirmed);
				updateStatus();
			}
			return result;
		} catch (error) {
			if (invalidating) {
				cacheWarning = true;
				updateStatus();
			}
			throw error;
		}
	};
	const access = new SudoAccess(
		checkedRun,
		resolveBackend,
		accessClock,
		updateStatus,
		(error) => {
			cacheWarning = true;
			updateStatus();
			if (!closed) ui?.notify(
				boundedError(safeText(`✗ sudo · Expired; cache cleanup failed\n${String(error)}`)),
				"error",
			);
		},
	);

	pi.on("session_start", (_event, ctx) => {
		closed = false;
		ui = ctx.ui;
		updateStatus();
	});

	pi.registerCommand("sudo", {
		description:
			"Sudo unlock [1–180 minutes], reauth, lock, status, or help (unlock/reauth require TUI + TTY)",
		handler: async (raw, ctx) => {
			if (!closed) ui = ctx.ui;
			const parts = raw.trim().split(/\s+/);
			try {
				if ((parts[0] === "" || parts[0] === "help") && parts.length === 1) {
					ctx.ui.notify(
						"sudo · Help\n/sudo unlock [1–180 minutes] (default 5) | /sudo reauth | /sudo lock | /sudo status\nUnlock requires TUI + real TTY. SUDO_ASKPASS selects OS askpass automatically. Reauth keeps the original deadline. Ordinary bash is not elevated.",
						"info",
					);
				} else if (parts[0] === "status" && parts.length === 1) {
					const remaining = access.remainingMs();
					ctx.ui.notify(
						remaining
							? `⚡ sudo_exec · Unlocked · up to ${Math.ceil(remaining / 1000)}s left; OS sudo credentials may expire sooner (ordinary bash is not elevated)`
							: cacheWarning
								? "⚠ sudo · Locked; OS credential cache may remain valid. /sudo lock retries cleanup."
								: pending && pending.epoch === authorizationEpoch
									? `⏳ sudo · ${pending.phase}; sudo_exec is locked`
									: "sudo · Locked",
						cacheWarning ? "warning" : "info",
					);
				} else if (parts[0] === "lock" && parts.length === 1) {
					authorizationEpoch++;
					pending?.abort.abort();
					touched = true;
					updateStatus();
					try {
						await access.lock();
					} catch (error) {
						cacheWarning = true;
						throw error;
					}
					cacheWarning = false;
					updateStatus();
					touched = false;
					ctx.ui.notify(
						"✓ sudo · Locked; current sudo timestamp invalidated (shared cache may be repopulated)",
						"info",
					);
				} else if (
					(parts[0] === "reauth" && parts.length === 1) ||
					(parts[0] === "unlock" && parts.length <= 3 &&
						(parts.length < 3 || (parts[2] === "--askpass" && parts[1] !== "--askpass")))
				) {
					const reauth = parts[0] === "reauth";
					const minutesArg = parts[1] === "--askpass" ? undefined : parts[1];
					const minutes = reauth ? 0 : minutesArg ? validMinutes(minutesArg) : 5;
					if (ctx.mode !== "tui" || !hasTerminal()) {
						if (reauth && access.remainingMs() > 0) await access.lock();
						throw new Error(
							"Unlock requires Pi TUI with real terminal stdin, stdout and stderr",
						);
					}
					try { ensureHost(); }
					catch (error) {
						if (reauth && access.remainingMs() > 0) await access.lock();
						throw error;
					}
					if (pending) throw new Error("Sudo unlock is already pending");
					if (!reauth && access.remainingMs() > 0) throw new Error("Already unlocked; lock first (no automatic renewal)");
					// SudoAccess captures both deadlines and revokes before any UI await.
					const ticket: ReauthTicket | undefined = reauth ? access.beginReauth() : undefined;
					const attempt = { epoch: authorizationEpoch, abort: new AbortController(), phase: "confirmation" };
					pending = attempt;
					const epoch = attempt.epoch;
					updateStatus();
					try {
						const selectedAskpass = askpassEnvironment();
						if (parts.includes("--askpass") && selectedAskpass === undefined)
							throw new Error("--askpass requires SUDO_ASKPASS");
						const helper = selectedAskpass === undefined ? undefined : resolveAskpass(selectedAskpass);
						if (epoch !== authorizationEpoch || closed)
							throw new Error("Unlock was revoked");
						const displayHelper = helper && safeText(helper.replace(/[\x00-\x1f\x7f-\x9f]/g, (char) =>
							`\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
						));
						const approved = await approveUnlock(
							ctx.ui, reauth ? Math.ceil(access.reauthRemainingMs(ticket!) / 60_000) : minutes,
							displayHelper ? `OS askpass (${displayHelper})` : "terminal", reauth, attempt.abort.signal,
						);
						if (!approved) {
							if (epoch === authorizationEpoch && !closed && !attempt.abort.signal.aborted)
								ctx.ui.notify(`sudo · ${reauth ? "Reauthentication" : "Unlock"} declined; access remains locked`, "info");
							return;
						}
						attempt.phase = "waiting for idle";
						updateStatus();
						// Consent is shown during the agent turn, but sudo must not take
						// the terminal (or start askpass) until the turn has settled.
						await waitForIdleOrRevoked(() => ctx.waitForIdle(), attempt.abort.signal);
						if (epoch !== authorizationEpoch || closed || attempt.abort.signal.aborted)
							throw new Error("Unlock was revoked");
						attempt.phase = `authenticating · ${helper ? "askpass" : "terminal"}`;
						updateStatus();
						// No password enters Pi input dialogs, tools, pipes, transcripts or model context.
						const authenticate = () => {
							touched = true;
							const authHelper = helper
									? () => {
											const selected = askpassEnvironment();
											if (selected === undefined)
												throw new Error("SUDO_ASKPASS helper changed after confirmation");
											const current = resolveAskpass(selected);
											if (current !== helper)
												throw new Error(
													"SUDO_ASKPASS helper changed after confirmation",
												);
											return current;
										}
									: undefined;
							return ticket ? access.reauth(ticket, true, authHelper) : access.unlock(minutes, true, authHelper);
						};
						if (helper) {
							await authenticate();
						} else {
							const error = await ctx.ui.custom<unknown>(
								(tui, _theme, _keys, done) => {
									void (async () => {
										let attemptedStop = false;
										let cancelled = false;
										let cancellation: Promise<void> | undefined;
										let failure: unknown;
										const onInterrupt = () => {
											if (cancelled) return;
											cancelled = true;
											// Revoke immediately and abort active auth/probe, including late success.
											cancellation = access.lock();
											void cancellation.catch(() => {});
										};
										try {
											checkTerminalAuthHandoff(tui);
											process.on("SIGINT", onInterrupt);
											// A failed stop can leave input disabled; still attempt restoration.
											attemptedStop = true;
											terminalAuthHandoff(tui);
											if (cancelled) throw new Error("Unlock cancelled");
											await authenticate();
											if (cancelled) throw new Error("Unlock cancelled");
										} catch (error) {
											failure = error;
										} finally {
											try {
												if (attemptedStop) resumeTerminalAuth(tui);
											} catch (error) {
												failure = failure
													? new Error(`${String(failure)}; TUI restoration failed: ${String(error)}`)
													: error;
												try { await access.lock(); }
												catch (cleanupError) { failure = new Error(`${String(failure)}; sudo cache cleanup failed: ${String(cleanupError)}`); }
											} finally {
												try {
													if (cancelled) {
														failure ??= new Error("Unlock cancelled");
														try { await cancellation; }
														catch (cleanupError) { failure = new Error(`${String(failure)}; sudo cache cleanup failed: ${String(cleanupError)}`); }
													}
												} finally {
													process.removeListener("SIGINT", onInterrupt);
													done(failure);
												}
											}
										}
									})();
									return { render: () => [], invalidate: () => {} };
								}, { blocked: { kind: "auth", message: "Waiting for authentication" } });
							if (error) throw error;
						}
						if (access.remainingMs() > 0) {
							cacheWarning = false;
							updateStatus();
							ctx.ui.notify(
								`✓ sudo_exec · Ready${reauth ? " · original deadline unchanged" : ""}. /sudo status shows the remaining window; OS sudo credentials may expire sooner. /sudo lock ends access.`,
								"info",
							);
						}
					} finally {
						try {
							if (ticket) await access.abandonReauth(ticket);
						} catch (error) {
							cacheWarning = true;
							throw error;
						} finally {
							if (pending === attempt) pending = undefined;
							updateStatus();
						}
					}
				} else {
					throw new Error(
						"Usage: /sudo unlock [minutes] | /sudo reauth | /sudo lock | /sudo status",
					);
				}
			} catch (error) {
				if (cleanupFailed(error)) cacheWarning = true;
				updateStatus();
				ctx.ui.notify(boundedError(safeText(`✗ sudo · Request failed\n${String(error)}`)), "error");
			}
		},
	});

	const callRenderer = registerExecTool(pi, "Run one absolute executable with argv during a user-unlocked sudo window. Use sudo_exec, not bash; grant and OS cache differ. No shell or password parameters. 60s timeout. Completed nonzero exit is a tool error and preserves the grant; cancellation, timeout, or transport failure revokes it.",
		async (params, ctx, signal, onOutput) => {
			if (!closed) ui = ctx.ui;
			try {
				ensureHost();
			} catch (error) {
				try {
					await access.lock();
				} catch {
					cacheWarning = true;
					updateStatus();
					throw new Error(
						boundedError(
							`sudo -k cleanup failed; credential cache may remain valid; original: ${String(error)}`,
						),
					);
				}
				throw new Error(boundedError(error));
			}
			if (!touched)
				throw new Error("sudo locked; user must run /sudo unlock in TUI");
			return access.exec(params.executable, params.args, params.cwd ?? ctx.cwd, signal, onOutput);
		}, (error) => {
			if (cleanupFailed(error)) cacheWarning = true;
			updateStatus();
		}, callClock);

	// Pi 0.87.1 emits shutdown for session replacement and reload as well as exit.
	// No grant is persisted or carried into a replacement extension runtime.
	pi.on("session_shutdown", async (_event, ctx) => {
		authorizationEpoch++;
		pending?.abort.abort();
		closed = true;
		callRenderer.stopAll();
		ctx.ui.setStatus("pi-sudo", undefined);
		unlockStatus.stop();
		ui = undefined;
		if (touched) {
			try {
				await access.lock();
			} catch (error) {
				cacheWarning = true;
				ctx.ui.notify(
					boundedError(safeText(`✗ sudo · Shutdown cleanup failed\n${String(error)}`)),
					"error",
				);
			}
		}
		touched = false;
		ctx.ui.setStatus("pi-sudo", undefined);
		ui = undefined;
	});
}


function registerExecTool(
	pi: ExtensionAPI,
	description: string,
	execute: (params: { executable: string; args: string[]; cwd?: string }, ctx: ExtensionToolContext,
		signal?: AbortSignal, onOutput?: Parameters<Runner>[0]["onOutput"]) => Promise<Outcome>,
	reportError: (error: unknown) => void = () => {},
	callClock?: CallClock,
) {
	const callRenderer = createCallRenderer(callClock);
	pi.registerTool({
		name: "sudo_exec",
		label: "#",
		exposure: "model-only",
		description,
		parameters: Type.Object({
			executable: Type.String({
				description: "Absolute path to executable; never a shell command",
			}),
			args: Type.Array(Type.String(), {
				description: "Argument vector (not a shell string)",
			}),
			cwd: Type.Optional(
				Type.String({ description: "Absolute working directory" }),
			),
		}),
		renderCall: callRenderer.renderCall,
		renderResult,
		async execute(_id, params, signal, onUpdate, ctx) {
			// Pi marks the TUI row started before invoking execute; its first update
			// renders after admission, while export/print never admit a spinner.
			if (ctx.mode === "tui" && !signal?.aborted) callRenderer.start(_id);
			const onAbort = () => callRenderer.stop(_id);
			signal?.addEventListener("abort", onAbort, { once: true });
			if (signal?.aborted) onAbort();
			try {
				let result;
				let lastDisplayOutput: string | undefined;
				try {
					onUpdate?.({
						content: [{ type: "text", text: "Checking access and running command…" }],
						details: undefined,
					});
					result = await execute(params, ctx, signal,
						onUpdate ? ({ stdout, stderr, truncated, displayOutput, displayTruncated }) => {
							lastDisplayOutput = displayOutput;
							const output = displayOutput ?? [stdout, stderr].filter(Boolean).join("\n");
							const bounded = boundedText([output]);
							onUpdate({
								content: [{ type: "text", text: bounded.text }],
								details: { streaming: true, truncated: truncated || bounded.truncated, displayOutput, displayTruncated },
							});
						} : undefined,
					);
				} catch (error) {
					reportError(error);
					// Spawn/transport failures have no Outcome or Pi details. Preserve
					// the last streamed ordered tail after the error diagnostic.
					const message = lastDisplayOutput
						? `${String(error)}\n${lastDisplayOutput}`
						: error;
					throw new Error(boundedError(message));
				}
				if (result.cleanupWarning) reportError(result.cleanupWarning);
				const isError = result.code !== 0 || result.cancelled || result.timedOut;
				const { text, truncated } = formatOutcome(result);
				return {
					...(isError ? { isError: true } : {}),
					content: [{ type: "text", text }],
					details: {
						code: result.code,
						cancelled: result.cancelled,
						timedOut: result.timedOut,
						truncated,
						displayOutput: result.displayOutput,
						displayTruncated: result.displayTruncated,
					},
				};
			} finally {
				signal?.removeEventListener("abort", onAbort);
				callRenderer.stop(_id);
			}
		},
	});

	return callRenderer;
}

async function authenticateOnTerminal(ctx: Pick<ExtensionToolContext, "ui">, authenticate: () => Promise<Outcome>, cancel: () => void): Promise<Outcome> {
	const result = await ctx.ui.custom<{ outcome: Outcome } | { error: unknown }>((tui, _theme, _keys, done) => {
		void (async () => {
			let stopped = false;
			let previousRaw: boolean | undefined;
			try {
				checkTerminalAuthHandoff(tui);
				process.on("SIGINT", cancel);
				stopped = true;
				terminalAuthHandoff(tui);
				if (process.stdin.isTTY) {
					previousRaw = Boolean(process.stdin.isRaw);
					process.stdin.setRawMode(true);
				}
				tui.terminal.write("run0 · Check the system dialog or terminal prompt (Ctrl+C to cancel).\r\n");
				const outcome = await authenticate();
				return { outcome };
			} catch (error) {
				return { error };
			} finally {
				process.removeListener("SIGINT", cancel);
				try {
					if (previousRaw !== undefined) process.stdin.setRawMode(previousRaw);
				} finally {
					if (stopped) resumeTerminalAuth(tui);
				}
			}
		})().then(done, error => done({ error }));
		return { render: () => [], invalidate: () => {} };
	}, { blocked: { kind: "auth", message: "Waiting for authentication" } });
	if ("error" in result) throw result.error;
	return result.outcome;
}

function discloseArgv(value: string | string[]): string {
	return JSON.stringify(value).replace(/[\p{Cc}\p{Cf}\p{White_Space}]/gu, (char) =>
		Array.from({ length: char.length }, (_, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, "0")}`).join(""));
}

export function run0Extension(
	pi: ExtensionAPI,
	openShell = openRun0Shell,
	hasTerminal = () => Boolean(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY),
	ensureHost = checkHost,
	authenticate = authenticateOnTerminal,
	time: Clock = approvalClock,
): void {
	let shell: Run0Shell | undefined;
	const defaultMinutes = 5;
	type Consent = ApprovalDeadline & { explicit: boolean };
	let consent: Consent | undefined;
	const remaining = (window = consent) => approvalRemainingMs(time, window);
	let pending: { abort: AbortController; settled: Promise<void> } | undefined;
	let closing: Promise<void> | undefined;
	let expiring: Promise<void> | undefined;
	let lockEpoch = 0;
	let closed = false;
	let poisonError: Error | undefined;

	let ui: ExtensionUIContext | undefined;
	let phaseLabel: string | undefined;
	const unlockStatus = createUnlockStatus("run0", time, updateStatus);
	function updateStatus() {
		if (closed || !ui) return;
		const left = remaining();
		if (consent && !left && !pending) {
			// An in-flight probe must be able to finish and ask for fresh consent.
			// While idle, revoke before closing so a concurrent /sudo lock can join.
			const task = expiring = lock(true);
			void task.catch(error => ui?.notify(boundedError(error), "warning")).finally(() => {
				if (expiring === task) expiring = undefined;
			});
			return;
		}
		unlockStatus.show(ui, left, phaseLabel);
	}

	async function dispose(): Promise<void> {
		const previous = shell;
		consent = undefined;
		shell = undefined;
		updateStatus();
		try { await previous?.close(); }
		catch (error) {
			poisonError = error instanceof Error ? error : new Error(String(error));
			throw poisonError;
		}
	}

	function lock(revoke: boolean): Promise<void> {
		if (closing) return closing;
		consent = undefined;
		phaseLabel = undefined;
		unlockStatus.stop();
		updateStatus();
		const attempt = pending;
		attempt?.abort.abort();
		const task = (async () => {
			await attempt?.settled;
			try {
				if (revoke && !attempt && shell) {
					const result = await shell.run({ executable: "/usr/bin/run0", args: ["-k"], timeoutMs: 5000 });
					if (result.code !== 0 || result.cancelled || result.timedOut)
						throw new Error("run0 -k did not revoke the polkit entry");
				}
			} finally {
				await dispose();
				if (poisonError) throw poisonError;
			}
		})();
		closing = task;
		void task.finally(() => { if (closing === task) closing = undefined; }).catch(() => {});
		return task;
	}

	async function waitForExpiry(task: Promise<void>) {
		const epoch = lockEpoch;
		await task.catch(() => {}); // requireAvailable reports unconfirmed termination.
		if (epoch !== lockEpoch || closed) throw new Error("run0 request cancelled by lock or shutdown");
	}

	type RequestContext = Pick<ExtensionToolContext, "mode" | "hasUI" | "ui">;
	function requireAvailable(ctx: RequestContext) {
		if (poisonError) throw new Error("run0 unavailable; restart Pi");
		if (closed || closing) throw new Error("run0 unavailable; session closing");
		if (pending)
			throw new Error("run0 is busy with another sudo_exec or unlock request; retry serially after it finishes");
		ensureHost();
		if (ctx.mode !== "tui" || !ctx.hasUI || !hasTerminal())
			throw new Error("run0 requires Pi TUI and real terminal input/output");
	}

	function request(ctx: RequestContext, signal?: AbortSignal) {
		requireAvailable(ctx);
		if (signal?.aborted) throw new Error("run0 request cancelled");
		const abort = new AbortController();
		const cancel = () => abort.abort();
		signal?.addEventListener("abort", cancel, { once: true });
		let settle!: () => void;
		pending = { abort, settled: new Promise<void>(resolve => { settle = resolve; }) };
		const checkCancellation = () => {
			if (abort.signal.aborted || signal?.aborted || closed) throw new Error("run0 request cancelled");
		};
		ui = ctx.ui;
		const phase = (text?: string) => {
			phaseLabel = text;
			updateStatus();
		};
		const invoke = (session: Run0Shell, args: string[], timeoutMs: number, options: Partial<Parameters<Runner>[0]> = {}) =>
			session.run({ ...options, executable: "/usr/bin/run0", args, timeoutMs, signal: abort.signal });
		const checkAuth = async (session: Run0Shell, stage: "initial" | "post-auth" = "initial") => {
			phase("checking authentication");
			const probe = await invoke(session, ["-n", "-v"], 5000);
			checkCancellation();
			if (probe.timedOut) throw new Error(`run0 -n -v ${stage} verification timed out; command not run`);
			if (probe.cancelled || probe.code === null)
				throw new Error(`run0 ${stage} authentication check interrupted; command not run`);
			if (stage === "post-auth" && probe.code !== 0) {
				const margin = session.authPtyMarginMs;
				const timing = margin === undefined ? "unavailable" : `${margin}ms`;
				throw new Error(`run0 -v succeeded but -n -v failed on the same terminal (exit ${probe.code}; estimated auth start minus PTY ctime: ${timing}); check polkit temporary authorization; command not run`);
			}
			return probe.code === 0;
		};
		const refreshAuth = async (session: Run0Shell, window: Consent) => {
			phase("authentication");
			const auth = await authenticate(ctx, () => {
				checkCancellation();
				const budget = remaining(window);
				if (!budget) throw new Error("run0 session approval expired; request again");
				return invoke(session, ["-v"], Math.min(120_000, budget), { interactive: true });
			}, cancel);
			checkCancellation();
			if (auth.timedOut) throw new Error("run0 -v interactive authentication timed out; command not run");
			if (auth.cancelled || auth.code === null)
				throw new Error("run0 authentication cancelled; command not run");
			if (auth.code !== 0)
				throw new Error(`run0 -v authentication failed (exit ${auth.code}); command not run`);
			if (!remaining(window)) throw new Error("run0 session approval expired; request again");
			await checkAuth(session, "post-auth");
		};
		const approve = async (minutes: number, explicit: boolean, details: string[] = [], previous?: Consent) => {
			phase("approval");
			// Create the shell before the dialog so its PTY ages while the
			// user reads and approves; authentication then rarely waits.
			shell ??= openShell();
			const accepted = await approveDisclosure(ctx.ui, [
				previous ? `Reauthenticate run0 for the remaining window (at most ${minutes} min; no extension)?` :
					`Allow administrator commands via run0 for up to ${minutes} ${minutes === 1 ? "minute" : "minutes"}?`,
				preferTerminalAgent() ? "Authenticate in this terminal" : "Authenticate with the session (desktop) polkit agent",
				"The model can run other admin commands without asking again.",
				...(explicit ? ["Polkit may ask you to authenticate again before the window ends."] : []),
				...details,
				"Ordinary bash is not elevated. Use /sudo lock to revoke approval.",
			].join("\n"), abort.signal);
			checkCancellation();
			if (!accepted) throw new Error("run0 session approval declined");
			return previous ?? { ...approvalDeadline(time, minutes), explicit };
		};
		const openApproved = async (window: Consent) => {
			checkCancellation();
			if (!remaining(window)) throw new Error("run0 session approval expired; request again");
			const session = shell = shell ?? openShell();
			if (!await checkAuth(session)) await refreshAuth(session, window);
			checkCancellation();
			if (!remaining(window)) throw new Error("run0 session approval expired; request again");
			consent = window;
			updateStatus();
			return session;
		};
		return {
			abort, phase, checkCancellation, invoke, checkAuth, refreshAuth, approve, openApproved,
			finish() {
				signal?.removeEventListener("abort", cancel);
				pending = undefined;
				settle();
				if (!closed) phase();
			},
		};
	}

	pi.registerCommand("sudo", {
		description: "run0 unlock [1–180 minutes], reauth, status, lock, or help",
		async handler(raw, ctx) {
			const parts = raw.trim().split(/\s+/);
			const [action, duration] = parts;
			try {
				if (action === "lock" && parts.length === 1) {
					lockEpoch++;
					await lock(true);
					ctx.ui.notify("run0 · Locked. The next administrator request requires approval.", "info");
				} else if (action === "status" && parts.length === 1) {
					const left = remaining();
					ctx.ui.notify(poisonError ? "run0 · Unavailable until Pi restarts" : pending ? "run0 · Request in progress" :
						left ? `run0 · Session approved · up to ${Math.ceil(left / 1000)}s left; polkit may expire sooner` : "run0 · Locked", "info");
				} else if ((action === "unlock" && parts.length <= 2) || (action === "reauth" && parts.length === 1)) {
					if (expiring) await waitForExpiry(expiring);
					const reauth = action === "reauth";
					const previous = reauth ? consent : undefined;
					const left = remaining();
					if (reauth && (!previous || !left)) throw new Error("Locked; use /sudo unlock first");
					if (!reauth && left) throw new Error("Already unlocked; /sudo lock before opening another window");
					const minutes = reauth ? Math.ceil(left / 60_000) : duration === undefined ? defaultMinutes : validMinutes(duration);
					let req: ReturnType<typeof request>;
					try { req = request(ctx); }
					catch (error) {
						// Fail closed on host/TTY loss without revoking another active request.
						if (previous && !pending && !closing) await dispose();
						throw error;
					}
					try {
						// Drop the old PTY and admission before any confirmation. Only the
						// original deadlines and explicit/implicit policy may survive.
						if (shell) await dispose();
						req.checkCancellation();
						if (previous && !remaining(previous)) throw new Error("run0 session approval expired; request again");
						const window = await req.approve(minutes, previous?.explicit ?? true, [], previous);
						req.phase("waiting for idle");
						await waitForIdleOrRevoked(() => ctx.waitForIdle(), req.abort.signal);
						await req.openApproved(window);
						req.checkCancellation();
						ctx.ui.notify(reauth ? "run0 · Reauthenticated. Original deadline unchanged." :
							`run0 · Approved for up to ${minutes} min. Polkit may need reauthentication sooner.`, "info");
					} catch (error) {
						await dispose();
						throw error;
					} finally {
						req.finish();
					}
				} else if ((action === "" || action === "help") && parts.length === 1) {
					ctx.ui.notify("run0 · /sudo unlock [1–180 minutes] (default 5) | /sudo reauth (no extension) | /sudo status | /sudo lock. Without explicit unlock, the first sudo_exec asks for a five-minute window.", "info");
				} else throw new Error("Usage: /sudo unlock [minutes] | /sudo reauth | /sudo status | /sudo lock");
			} catch (error) {
				ctx.ui.notify(boundedError(safeText(`run0 · ${String(error)}`)), "warning");
			}
		},
	});

	const renderer = registerExecTool(pi,
		"Execute one absolute executable with argv via run0 under a user-approved Pi session window, subject to polkit. No shell or password parameters. 60s execution timeout.",
		async (params, ctx, signal, onOutput) => {
			const { executable } = params;
			const args = [...params.args];
			const cwd = params.cwd ?? ctx.cwd;
			validateExec(executable, args, cwd);
			if (expiring) await waitForExpiry(expiring);
			const req = request(ctx, signal);
			try {
				let session = remaining() ? shell : undefined;
				if (session && !await req.checkAuth(session)) {
					if (consent?.explicit && remaining()) await req.refreshAuth(session, consent);
					else session = undefined;
				}
				if (session && !remaining()) session = undefined;
				if (!session) {
					if (shell) await dispose();
					req.checkCancellation();
					const window = await req.approve(defaultMinutes, false, [
						`First executable: ${discloseArgv(executable)}`,
						`Arguments: ${discloseArgv(args)}`,
						`Working directory: ${discloseArgv(cwd)}`,
					]);
					session = await req.openApproved(window);
				}
				req.phase();
				req.checkCancellation();
				const budget = remaining();
				if (!budget) throw new Error("run0 session approval expired; request again");
				const result = await req.invoke(session, ["-n", "--pipe", "--", executable, ...args], Math.min(60_000, budget),
					{ cwd, onOutput, captureDisplay: true });
				if (result.cancelled || result.timedOut || result.code === null || req.abort.signal.aborted) await dispose();
				return result;
			} catch (error) {
				await dispose();
				throw error;
			} finally {
				req.finish();
			}
		});

	pi.on("session_shutdown", async (_event, ctx) => {
		closed = true;
		unlockStatus.stop();
		renderer.stopAll();
		ctx.ui.setStatus("pi-sudo", undefined);
		try { await lock(false); }
		catch (error) { ctx.ui.notify(boundedError(error), "warning"); }
		ui = undefined;
	});
}

export default function extension(pi: ExtensionAPI): void {
	if (selectBackendFamily() === "run0") run0Extension(pi);
	else sudoExtension(pi);
}
