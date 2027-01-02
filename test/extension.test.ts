import { test, expect } from "bun:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { stripVTControlCharacters } from "node:util";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionToolContext,
	ExtensionUIContext,
	ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { run0Extension, sudoExtension as extension } from "../index.js";
import { runProcess, type Invocation, type Outcome, type Runner, type SudoBackend } from "../src/process.js";
import type { Run0Shell } from "../src/run0-process.js";
import { fakeClock } from "./clock.js";
import type { CallClock } from "../src/render.js";
import type { Clock } from "../src/sudo.js";
import { Container, CURSOR_MARKER, KeybindingsManager, TUI_KEYBINDINGS, TuiMainScreen, TuiAltScreen, getKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import type { Component, Terminal, TUI, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { InteractiveMode } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/interactive-mode.js";
import { initTheme } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { createChatViewport } from "../node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/chat-viewport.js";
import { renderLayoutFrame } from "../node_modules/@earendil-works/pi-tui/dist/layout.js";


const ok: Outcome = {
	code: 0,
	stdout: "",
	stderr: "",
	cancelled: false,
	timedOut: false,
	truncated: false,
};
function fixture(
	options: {
		mode?: string;
		run0?: () => Run0Shell;
		tty?: boolean;
		confirm?: () => Promise<boolean>;
		customUI?: ExtensionUIContext["custom"];
		approvalKeys?: string[];
		approvalMouse?: boolean;
		invalidateApprovalBeforeInput?: boolean;
		focusApproval?: boolean;
		run?: Runner;
		restoreFails?: boolean;
		tui?: TUI;
		missingHandoff?: boolean;
		stopFails?: boolean;
		columns?: number;
		rows?: number;
		inspectApproval?: boolean;
		resizeApproval?: { columns: number; rows: number }[];
		resizeBeforeInput?: { columns: number; rows: number };
		bindings?: Record<string, string[]>;
		realBindings?: boolean;
		dockFooterRows?: number;
		belowWidgetRows?: number;
		host?: () => void;
		askpass?: () => string | undefined;
		resolveAskpass?: (value: string | undefined) => string;
		clock?: Clock;
		callClock?: CallClock;
		backend?: () => SudoBackend;
		waitForIdle?: () => Promise<void>;
	} = {},
) {
	const calls: Invocation[] = [];
	const events: string[] = [];
	const messages: string[] = [];
	const notices: { message: string; type: string }[] = [];
	const warnings: string[] = [];
	const customOptions: Parameters<ExtensionUIContext["custom"]>[1][] = [];
	const approvalScreens: string[][] = [];
	const approvalFrames: string[][] = [];
	const approvalDockFrames: string[][] = [];
	const statuses: { color: string; text: string }[] = [];
	const boldLabels: string[] = [];
	let command!: (args: string, ctx: ExtensionCommandContext) => Promise<void>;
	let startup!: (event: { type: "session_start" }, ctx: ExtensionContext) => void;
	let shutdown!: (
		event: { type: "session_shutdown" },
		ctx: ExtensionContext,
	) => Promise<void>;
	let tool!: ToolDefinition;
	const pi = {
		registerCommand: (_name: string, options: { handler: typeof command }) => {
			command = options.handler;
		},
		registerTool: (value: typeof tool) => {
			tool = value;
		},
		on: (name: string, handler: typeof shutdown) => {
			if (name === "session_shutdown") shutdown = handler;
			if (name === "session_start") startup = handler as unknown as typeof startup;
			return () => {};
		},
	} as unknown as ExtensionAPI;
	if (options.run0) run0Extension(pi, options.run0, () => options.tty ?? true, options.host ?? (() => {}), undefined, options.clock);
	else extension(
		pi,
		async (invocation) => {
			calls.push(invocation);
			if (invocation.args[0] === "-v" && !options.tui) expect(events.at(-1)).toBe("stop");
			return options.run ? options.run(invocation) : ok;
		},
		() => options.tty ?? true,
		options.host ?? (() => {}),
		options.askpass ?? (() => undefined),
		options.resolveAskpass ?? (() => "/trusted/helper"),
		options.clock,
		options.clock,
		options.backend ?? (() => ({ selectedPath: "/usr/bin/sudo", path: "/usr/bin/sudo", identity: "fake-classic" })),
		options.callClock,
	);
	const ctx = {
		mode: options.mode ?? "tui",
		hasUI: options.mode === undefined || options.mode === "tui",
		cwd: "/tmp",
		tools: [],
		executeTool: async () => { throw new Error("sudo_exec must not orchestrate nested tools"); },
		waitForIdle: async () => {
			events.push("idle");
			await options.waitForIdle?.();
		},
		ui: {
			theme: {
				fg: (color: string, text: string) => JSON.stringify({ color, text }),
				bold: (text: string) => { boldLabels.push(text); return text; },
			},
			notify: (message: string, type: string) => {
				messages.push(message);
				notices.push({ message, type });
			},
			setStatus: (_key: string, text: string | undefined) => {
				statuses.push(text === undefined ? { color: "clear", text: "" } : JSON.parse(text));
			},
			custom: async (factory: (...args: any[]) => unknown, customOpts: Parameters<ExtensionUIContext["custom"]>[1]) => {
				customOptions.push(customOpts);
				let resolve!: (value: unknown) => void;
				const result = new Promise<unknown>((done) => { resolve = done; });
				const tui = options.tui ?? {
					mode: "regular",
					children: [new Container()],
					terminal: { write: (_data: string) => {}, columns: options.columns ?? 80, rows: options.rows ?? 24 },
					...options.missingHandoff ? {} : {
						captureRenderState: () => ({ previousLines: [], previousWidth: 0, previousHeight: 0,
							cursorRow: 0, hardwareCursorRow: 0, maxLinesRendered: 0, previousViewportTop: 0 }),
						restoreRenderState: (_state: unknown) => {},
					},
					stop: (args: unknown) => {
						if (args !== undefined) throw new Error("regular stop must not preserve screen");
						events.push("stop");
						if (options.stopFails) throw new Error("stop failure");
					},
					start: () => {
						events.push("start");
						if (options.restoreFails) throw new Error("restore failure");
					},
					renderNow: () => {},
					requestRender: () => {},
				};
				const bindings = options.bindings ?? {};
				const defaults: Record<string, string[]> = { "tui.select.up": ["up"], "tui.select.down": ["down"],
					"tui.select.confirm": ["enter"], "tui.select.cancel": ["escape", "ctrl+c"] };
				const raw: Record<string, string> = { up: "\u001b[A", down: "\u001b[B", enter: "\r", escape: "\u001b", "ctrl+c": "\u0003", "ctrl+y": "\u0019", "ctrl+j": "\n", "1": "1", "2": "2" };
				const keybindings = {
					getKeys: (name: string) => bindings[name] ?? defaults[name] ?? [],
					matches: (data: string, name: string) => (bindings[name] ?? defaults[name] ?? []).some(key => raw[key] === data),
				};
				const component = factory(tui, {
					fg: (color: string, text: string) => options.inspectApproval ? `\x1b[${{ accent: 31, text: 32, muted: 33, dim: 34, warning: 35, toolTitle: 36 }[color] ?? 39}m${text}\x1b[0m` : text,
					bold: (text: string) => text,
				}, options.realBindings ? getKeybindings() : keybindings, resolve,
				) as { render: (width: number) => string[]; invalidate: () => void; focused?: boolean; handleInput?: (key: string) => void; handleMouse?: (event: TuiMouseEvent) => TuiMouseEventResult | undefined };
				if (component.handleInput) {
					let dockRoot: ReturnType<typeof createChatViewport>["root"] | undefined;
					// The real Pi host mounts custom() in its editor container before dispatching input.
					if (options.tui && options.dockFooterRows !== undefined) {
						const document = new Container();
						document.addChild({ render: () => Array(40).fill("transcript"), invalidate() {} });
						const editor = new Container();
						editor.addChild(component);
						const footer = new Container();
						footer.addChild({ render: () => Array(options.dockFooterRows).fill("footer"), invalidate() {} });
						const pendingMessages = new Container(), status = new Container();
						const widgetsAbove = new Container(), widgetsBelow = new Container();
						widgetsBelow.addChild({ render: () => Array(options.belowWidgetRows ?? 0).fill("widget"), invalidate() {} });
						// Match InteractiveMode.mountInteractiveTui and its fullscreen root.
						for (const child of [document, pendingMessages, status, widgetsAbove, editor, widgetsBelow, footer])
							options.tui.addChild(child);
						if (options.tui instanceof TuiAltScreen) {
							dockRoot = createChatViewport({ document, editor, footer,
								pendingMessages, status, widgetsAbove, widgetsBelow }).root;
							options.tui.setLayoutRoot(dockRoot);
						}
					} else if (options.tui) options.tui.addChild(component);
					else tui.children.push(component as any);
					events.push("confirm");
					if (options.focusApproval) component.focused = true;
					const sizes = [{ columns: tui.terminal.columns, rows: tui.terminal.rows }, ...options.resizeApproval ?? []];
					for (const size of sizes) {
						Object.assign(tui.terminal, size);
						options.tui?.renderNow();
						approvalFrames.push(component.render(size.columns));
						if (dockRoot) {
							approvalDockFrames.push(renderLayoutFrame(dockRoot, size.columns, size.rows, () => {}).lines.map(stripVTControlCharacters));
						} else if (options.tui instanceof TuiMainScreen) {
							approvalDockFrames.push(options.tui.captureRenderState().previousLines.slice(-size.rows).map(stripVTControlCharacters));
						}
					}
					const warning = approvalFrames.at(-1)!.join("\n");
					warnings.push(warning);
					approvalScreens.push(component.render(20));
					component.render(tui.terminal.columns);
					if (options.resizeBeforeInput) Object.assign(tui.terminal, options.resizeBeforeInput);
					if (options.invalidateApprovalBeforeInput) component.invalidate();
					void (async () => {
						if (options.approvalMouse) {
							const y = approvalFrames.at(-1)!.findIndex(line => line.includes("2. YES"));
							const mouse = (type: "press" | "click"): TuiMouseEvent => ({
								type, button: "left", x: 6, y, screenX: 6, screenY: y,
								width: tui.terminal.columns, height: tui.terminal.rows,
								shift: false, alt: false, ctrl: false,
							});
							component.handleMouse?.(mouse("press"));
							component.handleMouse?.(mouse("click"));
						}
						const keys = options.approvalKeys ?? (options.approvalMouse ? [] : [(options.confirm ? await options.confirm() : true) ? "2" : "1", "\r"]);
						for (const key of keys) component.handleInput!(key);
					})();
				}

				return result;
			},
		},
	} as unknown as ExtensionCommandContext & ExtensionToolContext;
	if (options.customUI) ctx.ui.custom = options.customUI;
	return {
		calls,
		events,
		messages,
		notices,
		warnings,
		approvalScreens,
		customOptions,
		validateArgs: (args: unknown) => validateToolArguments(tool, { type: "toolCall", id: "validation", name: tool.name, arguments: args as Parameters<typeof validateToolArguments>[1]["arguments"] }),
		approvalFrames,
		approvalDockFrames,
		statuses,
		boldLabels,
		startup: () => startup({ type: "session_start" }, ctx),
		command: (args: string) => command(args, ctx),
		exposure: tool.exposure,
		renderCall: tool.renderCall!,
		exec: (signal?: AbortSignal, onUpdate?: Parameters<ToolDefinition["execute"]>[3], id = "id", params = { executable: "/usr/bin/id", args: [] as string[] }) =>
			tool.execute(
				id,
				params,
				signal,
				onUpdate,
				ctx,
			),
		shutdown: () => shutdown({ type: "session_shutdown" }, ctx),
	};
}

test("sudo_exec is model-only and unavailable to nested tool callers", () => {
	expect(fixture().exposure).toBe("model-only");
});

class RecordingTerminal implements Terminal {
	writes: string[] = [];
	columns = 80;
	rows = 12;
	kittyProtocolActive = false;
	start() {}
	stop() {}
	drainInput = async () => {};
	write(data: string) { this.writes.push(data); }
	moveBy(_lines: number) {}
	hideCursor() { this.write("\x1b[?25l"); }
	showCursor() { this.write("\x1b[?25h"); }
	clearLine() { this.write("\x1b[2K"); }
	clearFromCursor() { this.write("\x1b[J"); }
	clearScreen() { this.write("\x1b[2J"); }
	setTitle(_title: string) {}
	setProgress(_active: boolean) {}
	setProgramStatus(_status: Parameters<Terminal["setProgramStatus"]>[0]) {}
}

// Exercise the installed host's dialog methods on a minimal scaffold with a fake
// terminal/editor, without constructing a session or loading user/provider state.
function inlineDialogHost(tui: TUI, keybindings = getKeybindings()) {
	initTheme("dark", false); // Built-in theme only; no user themes or watcher.
	let editorText = "draft";
	const editor = {
		render: () => [editorText], invalidate() {},
		getText: () => editorText, setText: (value: string) => { editorText = value; },
	};
	const editorContainer = new Container();
	editorContainer.addChild(editor);
	const document = new Container(), pendingMessages = new Container(), status = new Container();
	const widgetsAbove = new Container(), widgetsBelow = new Container(), footer = new Container();
	document.addChild({ render: () => ["transcript"], invalidate() {} });
	footer.addChild({ render: () => ["footer"], invalidate() {} });
	for (const child of [document, pendingMessages, status, widgetsAbove, editorContainer, widgetsBelow, footer])
		tui.addChild(child);
	if (tui instanceof TuiAltScreen) tui.setLayoutRoot(createChatViewport({
		document, pendingMessages, status, widgetsAbove, editor: editorContainer, widgetsBelow, footer,
	}).root);
	type Blocked = NonNullable<Parameters<ExtensionUIContext["custom"]>[1]>["blocked"];
	const blocked: { source: string; value: Blocked }[] = [];
	const host = Object.assign(Object.create(InteractiveMode.prototype), {
		ui: tui, editor, editorContainer, keybindings,
		extensionDialogs: [], programStatus: {
			setBlocked(source: string, value: Blocked) { blocked.push({ source, value }); },
		},
	}) as { showExtensionCustom: ExtensionUIContext["custom"] };
	return { custom: host.showExtensionCustom.bind(host), editor, editorContainer, blocked };
}

test("host inline stack removes revoked hidden consent without closing the newer dialog", async () => {
	for (const Screen of [TuiMainScreen, TuiAltScreen]) {
		for (const transition of ["lock", "shutdown"] as const) {
			const terminal = new RecordingTerminal();
			terminal.rows = 24;
			const tui = new Screen(terminal);
			const host = inlineDialogHost(tui);
			const f = fixture({ tui, customUI: host.custom, askpass: () => "/trusted/helper" });
			tui.start();
			try {
				const attempt = f.command("unlock");
				await Promise.resolve();
				tui.renderNow();
				const consent = tui.getFocusedComponent()!;
				expect(consent.render(80).join("\n")).toContain("2. YES");
				expect(host.blocked.at(-1)).toEqual({ source: "extension-dialog", value: { kind: "permission", message: "Approve sudo access" } });
				let closeOther!: (value: string) => void;
				let disposed = 0;
				const other: Component & { dispose(): void } = {
					render: () => ["unrelated dialog"], invalidate() {}, dispose() { disposed++; },
				};
				const otherResult = host.custom<string>((_tui, _theme, _keys, done) => {
					closeOther = done;
					return other;
				}, { blocked: { kind: "question", message: "Other question" } });
				await Promise.resolve();
				tui.renderNow();
				expect(tui.getFocusedComponent()).toBe(other);
				expect(host.blocked.at(-1)?.value).toEqual({ kind: "question", message: "Other question" });
				const blockedCount = host.blocked.length;
				// A stale event cannot authorize a component no longer in the dock.
				consent.handleInput?.("2");
				expect(f.calls).toHaveLength(0);
				await (transition === "lock" ? f.command("lock") : f.shutdown());
				await attempt; // hidden custom() must settle without its own input
				expect(host.blocked).toHaveLength(blockedCount);
				expect(tui.getFocusedComponent()).toBe(other);
				expect(host.editorContainer.children).toEqual([other]);
				expect(disposed).toBe(0);
				expect(f.calls.some(call => call.args.includes("-v"))).toBe(false);
				await expect(f.exec()).rejects.toThrow("locked");
				consent.handleInput?.("2");
				closeOther("other result");
				expect(await otherResult).toBe("other result");
				expect(disposed).toBe(1);
				expect(host.editorContainer.children).toEqual([host.editor]);
				expect(host.editor.getText()).toBe("draft");
				if (transition === "lock") {
					const next = f.command("unlock");
					await Promise.resolve();
					tui.renderNow();
					const current = tui.getFocusedComponent()!;
					expect(current).not.toBe(consent);
					consent.handleInput?.("2");
					expect(tui.getFocusedComponent()).toBe(current);
					current.handleInput?.("1");
					await next;
					expect(f.calls.some(call => call.args.includes("-v"))).toBe(false);
				}
			} finally { await f.shutdown(); tui.stop({ preserveScreen: true }); }
		}
	}
});

// Resize is an independent guard: same-size restoration must not reuse a frame
// painted before another dialog covered it. Exercise each submission path without
// multiplying every input by every geometry (mouse is component-level synthetic input).
for (const Screen of [TuiMainScreen, TuiAltScreen]) {
	for (const scenario of ["same-size numeric YES", "resized numeric YES", "same-size configured confirm", "same-size mouse YES"] as const) {
		test(`host restored consent needs a fresh frame: ${Screen.name}, ${scenario}`, async () => {
			const terminal = new RecordingTerminal();
			terminal.rows = 24;
			const tui = new Screen(terminal);
			const bindings = new KeybindingsManager(TUI_KEYBINDINGS, { "tui.select.confirm": ["ctrl+y"] });
			const host = inlineDialogHost(tui, bindings);
			const f = fixture({ tui, customUI: host.custom, askpass: () => "/trusted/helper" });
			tui.start();
			const attempt = f.command("unlock");
			try {
				await Promise.resolve();
				const consent = tui.getFocusedComponent()!;
				const render = consent.render.bind(consent);
				const frames: (readonly string[])[] = [];
				consent.render = width => {
					const lines = render(width);
					frames.push(lines);
					return lines;
				};
				if (scenario === "same-size configured confirm") consent.handleInput?.("\u001b[B");
				tui.renderNow();
				const initialFrame = frames.at(-1)!;
				const yesRow = initialFrame.findIndex(line => line.includes("2. YES"));
				expect(yesRow).toBeGreaterThan(0);
				expect(stripVTControlCharacters(terminal.writes.join(""))).toContain("2. YES");
				const initialRenderCount = frames.length;
				expect(host.blocked.at(-1)?.value).toEqual({ kind: "permission", message: "Approve sudo access" });

				let closeOther!: () => void;
				const otherResult = host.custom<void>((_tui, _theme, _keys, done) => {
					closeOther = () => done();
					return { render: () => ["UNRELATED-COVER-DIALOG"], invalidate() {} };
				});
				await Promise.resolve();
				terminal.writes = [];
				tui.renderNow(); // The cover must actually replace the visible consent.
				const coverPaint = stripVTControlCharacters(terminal.writes.join(""));
				expect(coverPaint).toContain("UNRELATED-COVER-DIALOG");
				expect(coverPaint).not.toContain("2. YES");
				expect(host.blocked.at(-1)?.value).toBeUndefined();
				expect(frames).toHaveLength(initialRenderCount);
				if (scenario === "resized numeric YES") terminal.rows = 30;
				closeOther();
				await otherResult; // Microtasks restore focus, but do not paint the queued frame.
				expect(host.blocked.at(-1)?.value).toEqual({ kind: "permission", message: "Approve sudo access" });
				expect(tui.getFocusedComponent()).toBe(consent);
				expect(host.editorContainer.children).toEqual([consent]);
				expect(frames).toHaveLength(initialRenderCount);
				terminal.writes = [];

				const submitYes = () => {
					if (scenario === "same-size mouse YES") {
						for (const type of ["press", "click"] as const) consent.handleMouse?.({
							type, button: "left", x: 6, y: yesRow, screenX: 6, screenY: yesRow,
							width: terminal.columns, height: terminal.rows, shift: false, alt: false, ctrl: false,
						});
					} else consent.handleInput?.(scenario === "same-size configured confirm" ? "\u0019" : "2");
				};
				submitYes();
				// Allow an erroneously accepted YES to reach the fake runner, not a timer/render.
				for (let tick = 0; tick < 8; tick++) await Promise.resolve();
				expect(terminal.writes).toHaveLength(0);
				expect(frames).toHaveLength(initialRenderCount);
				expect(f.calls).toHaveLength(0);
				expect(tui.getFocusedComponent()).toBe(consent);
				expect(f.messages.at(-1)).toContain("consent is clipped");

				tui.renderNow(); // Only a real wrapper render may restore the visibility token.
				expect(frames.length).toBeGreaterThan(initialRenderCount);
				expect(stripVTControlCharacters(terminal.writes.join(""))).toContain("2. YES");
				submitYes();
				await attempt;
				expect(f.calls.slice(0, 3).map(call => call.args)).toEqual([
					["-k"], ["-A", "-v"], ["-n", "--", "/usr/bin/true"],
				]);
				expect(f.messages.at(-1)).toContain("sudo_exec · Ready");
				expect(host.editorContainer.children).toEqual([host.editor]);
				expect(host.blocked.at(-1)?.value).toBeUndefined();
			} finally { await f.shutdown(); await attempt; tui.stop({ preserveScreen: true }); }
		});
	}
}

test("authentication resumes rendering after a request queued while TUI was stopped", async () => {
	for (const Screen of [TuiMainScreen, TuiAltScreen]) {
		for (const code of [0, 1]) {
			const terminal = new RecordingTerminal();
			terminal.rows = 24;
			const tui = new Screen(terminal);
			tui.addChild({ render: () => ["RESTORED-TRANSCRIPT"], invalidate() {} });
			tui.start();
			tui.renderNow();
			const f = fixture({ tui, run: async call => {
				if (call.args[0] === "-v") {
					// The host mounts the blank auth component and requests a frame
					// after the factory has stopped TUI. Let that queued request run.
					tui.requestRender();
					await new Promise(resolve => setTimeout(resolve, 30));
					terminal.writes = [];
					return { ...ok, code };
				}
				return ok;
			} });
			try {
				await f.command("unlock");
				await new Promise(resolve => setTimeout(resolve, 60));
				// No test-only renderNow: restoration must restart the real scheduler.
				expect(terminal.writes.join("")).toContain("RESTORED-TRANSCRIPT");
				if (Screen === TuiMainScreen) expect(terminal.writes.join("")).not.toContain("\x1b[3J");
			} finally { await f.shutdown(); tui.stop({ preserveScreen: true }); }
		}
	}
});

test("real regular/fullscreen TUI handoff keeps regular scrollback and fullscreen transcript private", async () => {
	for (const mode of ["regular", "fullscreen"] as const) {
		for (const outcome of ["success", "failure", "cancel"] as const) {
			const terminal = new RecordingTerminal();
			terminal.rows = 24;
			const tui = mode === "regular" ? new TuiMainScreen(terminal) : new TuiAltScreen(terminal);
			tui.addChild({ render: () => ["TRANSCRIPT-CANARY", `EDITOR${CURSOR_MARKER}`, "FOOTER-CANARY"], invalidate() {} });
			tui.start();
			tui.renderNow();
			terminal.writes = [];
			const f = fixture({ tui, run: async (call) => {
				if (call.args[0] === "-v") {
					terminal.write("sudo output\r\n".repeat(30)); // scroll beyond the old UI coordinates
					terminal.write("PARTIAL-PROMPT"); // a killed child need not finish its last line
					return outcome === "success" ? ok : { ...ok, code: 1, cancelled: outcome === "cancel" };
				}
				return ok;
			} });
			await f.command("unlock");
			tui.renderNow();
			const output = terminal.writes.join("");
			expect(output).not.toContain("Enter your sudo password");
			const noticeAt = output.indexOf("sudo output\r\n");
			expect(noticeAt).toBeGreaterThanOrEqual(0);
			if (mode === "regular") {
				// Public regular stop moves past the old footer before sudo's own output.
				expect(output.slice(0, noticeAt)).toMatch(/\x1b\[\d+B\r\n/);
				expect(output).not.toContain("\x1b[3J");
				expect(output).not.toContain("\x1b[2J");
				expect(output).toContain("PARTIAL-PROMPT\r\n");
				expect(output.slice(noticeAt)).toContain("FOOTER-CANARY"); // one fresh redraw
			} else {
				const handoff = output.slice(0, noticeAt);
				expect(handoff).toContain("\x1b[?1049l");
				expect(handoff).not.toContain("TRANSCRIPT-CANARY");
			}
			if (outcome === "success") expect(f.messages.at(-1)).toContain("sudo_exec · Ready");
			else {
				expect(f.messages.at(-1)).not.toContain("sudo_exec · Ready");
				await expect(f.exec()).rejects.toThrow("locked");
			}
			await f.shutdown();
			tui.stop({ preserveScreen: true });
		}
	}
});

test("OS SIGINT to Pi during non-detached auth cancels the child, restores TUI and removes handler", async () => {
	const listeners = process.listenerCount("SIGINT");
	let childResult: Outcome | undefined;
	const f = fixture({ run: async (call) => {
		if (call.args[0] !== "-v") return ok;
		const child = runProcess({ ...call, executable: process.execPath,
			args: ["-e", "setTimeout(() => {}, 5000)"], timeoutMs: 3000 });
		setTimeout(() => process.kill(process.pid, "SIGINT"), 70);
		childResult = await child;
		return childResult;
	} });
	try {
		await f.command("unlock");
		expect(childResult?.cancelled).toBe(true);
		expect(f.calls.map(call => call.args)).toContainEqual(["-v"]);
		expect(f.events.at(-1)).toBe("start");
		expect(f.messages.at(-1)).not.toContain("sudo_exec · Ready");
		await expect(f.exec()).rejects.toThrow("locked");
		await f.command("status");
		expect(f.messages.at(-1)).toBe("sudo · Locked");
	} finally {
		expect(process.listenerCount("SIGINT")).toBe(listeners);
	}
});

test("SIGINT in initial invalidation or probe also fails closed and removes handler", async () => {
	for (const stage of ["-k", "-n"]) {
		const before = process.listenerCount("SIGINT");
		let sent = false;
		const f = fixture({ run: async (call) => {
			if (call.args[0] === stage && !sent) {
				sent = true;
				await new Promise<void>(resolve => setTimeout(() => { process.emit("SIGINT"); resolve(); }, 0));
			}
			return ok;
		} });
		await f.command("unlock");
		expect(f.events.at(-1)).toBe("start");
		expect(f.messages.at(-1)).not.toContain("sudo_exec · Ready");
		await expect(f.exec()).rejects.toThrow("locked");
		expect(process.listenerCount("SIGINT")).toBe(before);
	}
});

test("inline consent fits real regular/fullscreen editor slots or fails closed after resize", async () => {
	for (const Screen of [TuiMainScreen, TuiAltScreen]) {
		const terminal = new RecordingTerminal();
		terminal.columns = 80;
		terminal.rows = 24;
		const tui = new Screen(terminal);
		tui.addChild({ render: () => ["transcript"], invalidate() {} });
		tui.start();
		try {
			const f = fixture({ tui, resizeApproval: [{ columns: 30, rows: 10 }, { columns: 80, rows: 24 }], approvalKeys: ["\u001b"] });
			await f.command("unlock");
			expect(f.approvalFrames[0].join(" ")).toContain("2. YES");
			expect(f.approvalFrames[1].join(" ")).toContain("Resize / Esc");
			for (const [i, size] of [{ columns: 80, rows: 24 }, { columns: 30, rows: 10 }, { columns: 80, rows: 24 }].entries()) {
				expect(f.approvalFrames[i].length).toBeLessThanOrEqual(size.rows - 5);
				expect(f.approvalFrames[i].every(line => visibleWidth(line) <= size.columns)).toBe(true);
			}
			expect(f.calls).toHaveLength(0);
		} finally { tui.stop({ preserveScreen: true }); }
	}
});

test("approval uses the public ask-user questionnaire layout with full disclosure", async () => {
	const f = fixture({ inspectApproval: true, approvalKeys: ["1"] });
	await f.command("unlock 1");
	const lines = f.approvalFrames[0];
	expect(lines[0]).toMatch(/^\x1b\[31m─/);
	expect(lines.at(-1)).toMatch(/^\x1b\[31m─/);
	expect(lines[1]).toContain("\x1b[36mQuestionnaire\x1b[0m • \x1b[31mSelect one\x1b[0m");
	expect(lines[1]).toContain("1/1");
	expect(lines[2]).toContain("Allow sudo_exec to run as administrator for up to 1 minute?");
	expect(lines[3]).toContain("Authenticate in this terminal");
	for (const warning of ["The model can run any sudo-policy command", "Untrusted text may influence",
		"Lock cannot undo changes", "This terminal's sudo cache may be shared"]) {
		expect(lines.join("\n")).toContain(warning);
	}
	const no = lines.findIndex(line => line.includes("1. NO"));
	expect(lines[no - 1]).toBe("");
	expect(lines[no]).toContain("1. NO (default)");
	expect(lines[no + 1]).toContain("2. YES");
	expect(lines.at(-2)).toContain("Enter select");
	const helper = fixture({ inspectApproval: true, askpass: () => "/trusted/helper", approvalKeys: ["1"] });
	await helper.command("unlock");
	expect(helper.approvalFrames[0].join("\n")).toContain("Authenticate with OS askpass (/trusted/helper)");
});

test("released questionnaire header participates in the exact-height consent boundary", async () => {
	const measured = fixture({ approvalKeys: ["1"] });
	await measured.command("unlock 1");
	const fullFrame = measured.approvalFrames[0];
	expect(fullFrame[1]).toContain("Questionnaire • Select one • 1/1");
	expect(fullFrame.join("\n")).toContain("2. YES");
	// The added header must count as a real row, not fit in the previous release's budget.
	for (const Screen of [TuiMainScreen, TuiAltScreen]) {
		for (const spareRows of [4, 5]) {
			for (const approvalMouse of [false, true]) {
				const terminal = new RecordingTerminal();
				terminal.rows = fullFrame.length + spareRows;
				const tui = new Screen(terminal);
				tui.start();
				const f = fixture({ tui, dockFooterRows: 2, approvalMouse, focusApproval: true,
					approvalKeys: approvalMouse ? ["\u001b"] : ["2", "\r", "\u001b"] });
				try {
					await f.command("unlock 1");
					const dock = f.approvalDockFrames[0];
					if (spareRows === 5) {
						expect(f.approvalFrames[0]).toEqual(fullFrame);
						for (const line of fullFrame) expect(dock).toContain(line);
						expect(f.calls.slice(0, 3).map(call => call.args)).toEqual([
							["-k"], ["-v"], ["-n", "--", "/usr/bin/true"],
						]);
					} else {
						expect(dock.join("\n")).toContain("Resize / Esc to cancel");
						expect(dock.join("\n")).not.toContain("2. YES");
						expect(f.calls).toHaveLength(0);
					}
				} finally { await f.shutdown(); tui.stop({ preserveScreen: true }); }
			}
		}
	}
});

test("actual dock geometry preserves every new-component row before keyboard or mouse YES", async () => {
	for (const Screen of [TuiMainScreen, TuiAltScreen]) {
		for (const footerRows of [2, 24]) {
			for (const approvalMouse of [false, true]) {
				const terminal = new RecordingTerminal();
				terminal.rows = 24;
				const tui = new Screen(terminal);
				tui.start();
				const f = fixture({ tui, dockFooterRows: footerRows, approvalMouse, focusApproval: true,
					approvalKeys: approvalMouse ? ["\u001b"] : ["2", "\r", "\u001b"] });
				try {
					await f.command("unlock 1");
					const frame = f.approvalFrames[0];
					const dock = f.approvalDockFrames[0];
					expect(frame[1]).toContain("Questionnaire • Select one • 1/1");
					expect(frame.join("\n")).toContain("1. NO (default)");
					expect(frame.join("\n")).toContain("2. YES");
					if (footerRows === 2) {
						for (const line of frame) expect(dock).toContain(line);
						expect(f.calls[1]?.args).toEqual(["-v"]);
					} else {
						// This is a clipped real Pi frame, not a fixture-supplied visibility flag.
						expect(frame.filter(line => line.trim()).some(line => !dock.includes(line))).toBe(true);
						expect(f.calls).toHaveLength(0);
						expect(f.messages.some(message => message.includes("consent is clipped"))).toBe(true);
					}
				} finally { await f.shutdown(); tui.stop({ preserveScreen: true }); }
			}
		}
	}
});

test("resize followed by batched YES and Enter cannot approve before new consent renders", async () => {
	for (const Screen of [TuiMainScreen, TuiAltScreen]) {
		for (const initialRows of [10, 24]) {
			const terminal = new RecordingTerminal();
			terminal.rows = initialRows;
			const tui = new Screen(terminal);
			tui.addChild({ render: () => ["transcript"], invalidate() {} });
			tui.start();
			try {
				const f = fixture({ tui, resizeBeforeInput: { columns: 80, rows: 30 },
					approvalKeys: ["2", "\r", "\u001b"] });
				await f.command("unlock");
				expect(f.calls).toHaveLength(0);
			} finally { tui.stop({ preserveScreen: true }); }
		}
	}
});

test("long helper wraps entirely in a tall editor without hiding warnings or choices", async () => {
	const helper = `/trusted/${"long-helper-".repeat(10)}`;
	const f = fixture({ columns: 48, rows: 38, askpass: () => helper, resolveAskpass: () => helper,
		approvalKeys: ["\u001b"] });
	await f.command("unlock");
	const frame = f.approvalFrames[0];
	expect(frame.length).toBeLessThanOrEqual(33);
	expect(frame.every(line => visibleWidth(line) <= 48)).toBe(true);
	expect(frame.join("\n")).toContain("2. YES");
	expect(frame.filter(line => /^\s*• /.test(line))).toHaveLength(4);
	expect(f.calls).toHaveLength(0);
});

test("NO remains available on a tiny screen without showing the disclosures", async () => {
	const f = fixture({ columns: 32, rows: 8, approvalKeys: ["1"] });
	await f.command("unlock");
	expect(f.approvalFrames[0].join(" ")).toContain("Resize / Esc");
	expect(f.calls).toHaveLength(0);
	expect(f.events).toEqual(["confirm"]);
});

test("a resize before numeric YES cannot confirm hidden consent", async () => {
	const f = fixture({ resizeApproval: [{ columns: 32, rows: 8 }], approvalKeys: ["2", "\r", "\u001b"] });
	await f.command("unlock");
	expect(f.calls).toHaveLength(0);
	expect(f.approvalFrames.at(-1)!.join(" ")).toContain("Resize / Esc");
});

test("unseen consent never approves with numeric YES, including long helper and resized narrow screen", async () => {
	const f = fixture({ columns: 38, rows: 14, askpass: () => "/trusted/helper", resolveAskpass: () => "/trusted/" + "x".repeat(300),
		approvalKeys: ["2", "\r", "\u001b"] });
	await f.command("unlock");
	expect(f.calls).toHaveLength(0);
	expect(f.warnings[0]).toContain("Resize / Esc");
});

test("oversized askpass disclosure is rejected rather than truncating warnings", async () => {
	const helper = `/trusted/${"x".repeat(1100)}`;
	const f = fixture({ askpass: () => helper, resolveAskpass: () => helper });
	await f.command("unlock");
	expect(f.calls).toHaveLength(0);
	expect(f.events).toEqual([]);
	expect(f.messages.at(-1)).toContain("disclosure cannot be shown intact");
});

test("shared UI mouse approvals obey the same visibility gate and cancellation remains available", async () => {
	for (const clipped of [false, true]) {
		const terminal = new RecordingTerminal();
		terminal.rows = 24;
		const tui = new TuiAltScreen(terminal);
		tui.start();
		const f = fixture({ tui, dockFooterRows: clipped ? 24 : 2,
			approvalMouse: true, approvalKeys: clipped ? ["\u001b"] : [], focusApproval: true });
		try {
			await f.command("unlock");
			expect(f.calls.some(call => call.args[0] === "-v")).toBe(!clipped);
			if (clipped) expect(f.messages.some(message => message.includes("consent is clipped"))).toBe(true);
		} finally { await f.shutdown(); tui.stop({ preserveScreen: true }); }
	}
});

test("invalidated frame cannot approve before a fresh render", async () => {
	const f = fixture({ invalidateApprovalBeforeInput: true, approvalKeys: ["2", "\u001b"] });
	await f.command("unlock");
	expect(f.calls).toHaveLength(0);
	expect(f.messages.some(message => message.includes("consent is clipped"))).toBe(true);
});

test("installed Pi select bindings navigate and confirm YES", async () => {
	const f = fixture({ realBindings: true, approvalKeys: ["\u001b[B", "\r"] });
	await f.command("unlock");
	expect(f.calls[1]?.args).toEqual(["-v"]);
});

test("native keybinding collisions cannot turn a NO selection into YES", async () => {
	for (const key of ["1", "2"]) {
		const f = fixture({ bindings: { "tui.select.confirm": [key] }, approvalKeys: [key] });
		await f.command("unlock");
		expect(f.calls).toHaveLength(0);
		expect(f.events.filter(event => event === "confirm")).toHaveLength(1);
	}
});

test("real fullscreen dock admits visible consent but rejects consent clipped by a competing footer", async () => {
	for (const footerRows of [2, 24]) {
		const terminal = new RecordingTerminal();
		terminal.rows = 24;
		const tui = new TuiAltScreen(terminal);
		tui.start();
		const f = fixture({ tui, dockFooterRows: footerRows, approvalKeys: ["2", "\r", "\u001b"] });
		try {
			await f.command("unlock");
			if (footerRows === 2) expect(f.calls[1]?.args).toEqual(["-v"]);
			else {
				expect(f.calls).toHaveLength(0);
				expect(f.messages.some(message => message.includes("consent is clipped"))).toBe(true);
			}
		} finally { await f.shutdown(); tui.stop({ preserveScreen: true }); }
	}
});

test("below-editor widgets cannot push consent disclosures off-screen in either mode", async () => {
	for (const Screen of [TuiMainScreen, TuiAltScreen]) {
		for (const belowWidgetRows of [0, 12, 24]) {
			const terminal = new RecordingTerminal();
			terminal.rows = 24;
			const tui = new Screen(terminal);
			tui.start();
			const f = fixture({ tui, dockFooterRows: 2, belowWidgetRows, approvalKeys: ["2", "\r", "\u001b"] });
			try {
				await f.command("unlock");
				if (belowWidgetRows === 0) expect(f.calls[1]?.args).toEqual(["-v"]);
				else {
					expect(f.calls).toHaveLength(0);
					expect(f.messages.some(message => message.includes("consent is clipped"))).toBe(true);
				}
			} finally { await f.shutdown(); tui.stop({ preserveScreen: true }); }
		}
	}
});

test("configured Pi select bindings drive navigation and confirmation; digits act directly", async () => {
	const bindings = { "tui.select.confirm": ["ctrl+y"], "tui.select.cancel": ["ctrl+c"],
		"tui.select.up": ["ctrl+j"], "tui.select.down": ["down"] };
	for (const keys of [["\r", "\u0003"], ["\u001b[B", "\r", "\u0003"], ["1", "2"]]) {
		const f = fixture({ bindings, approvalKeys: keys });
		await f.command("unlock");
		expect(f.calls).toHaveLength(0);
		expect(f.warnings[0]).toContain("Ctrl+Y select");
	}
	for (const keys of [["2"], ["\u001b[B", "\u0019"]]) {
		const f = fixture({ bindings, approvalKeys: keys });
		await f.command("unlock");
		expect(f.calls[1]?.args).toEqual(["-v"]);
	}
});

test("missing regular render-state capability fails closed before sudo", async () => {
	const f = fixture({ missingHandoff: true });
	await f.command("unlock");
	expect(f.calls).toHaveLength(0);
	expect(f.messages.at(-1)).toContain("safe terminal authentication handoff");
	await expect(f.exec()).rejects.toThrow("locked");
	await f.shutdown();
	expect(f.calls).toHaveLength(0);
});

test("non-TUI and non-TTY unlock fail before any sudo; locked tools fail", async () => {
	for (const options of [{ mode: "print" }, { mode: "rpc" }, { tty: false }]) {
		const f = fixture(options);
		await f.command("unlock 1");
		expect(f.messages.at(-1)).toContain("TUI");
		await f.command("status");
		expect(f.messages.at(-1)).toBe("sudo · Locked");
		await expect(f.exec()).rejects.toThrow("locked");
		await f.shutdown();
		expect(f.calls).toHaveLength(0);
	}
});

test("confirmation, TUI restore, current cwd, shutdown and idempotent cleanup", async () => {
	const f = fixture();
	await f.command("unlock 1");
	expect(f.warnings[0]).toContain("up to 1 minute?\n Authenticate in this terminal");
	expect(f.events).toEqual(["confirm", "idle", "stop", "start"]);
	expect(f.calls.slice(0, 3).map((call) => call.args)).toEqual([
		["-k"],
		["-v"],
		["-n", "--", "/usr/bin/true"],
	]);
	expect(f.messages.at(-1)).toContain("sudo_exec · Ready");
	const progress: unknown[] = [];
	await f.exec(undefined, (update) => progress.push(update.content));
	expect(progress).toEqual([[{ type: "text", text: "Checking access and running command…" }]]);
	expect(f.calls.at(-1)?.cwd).toBe("/tmp");
	await f.shutdown();
	expect(f.calls.at(-1)?.args).toEqual(["-k"]);
	const count = f.calls.length;
	await f.shutdown();
	expect(f.calls).toHaveLength(count);
	await expect(f.exec()).rejects.toThrow("locked");
});

test("only authorized execution forwards bounded partial output, without changing final result", async () => {
	const f = fixture({ run: async (call) => {
		if (call.args[2] === "/usr/bin/id") {
			call.onOutput?.({ stdout: "live", stderr: "\x1b[2J" + "x".repeat(80000), truncated: true });
			return { ...ok, stdout: "live", stderr: "done" };
		}
		expect(call.onOutput).toBeUndefined();
		return ok;
	} });
	await expect(f.exec()).rejects.toThrow("locked");
	await f.command("unlock");
	const updates: unknown[] = [];
	const final = await f.exec(undefined, (update) => updates.push(update));
	expect(updates).toHaveLength(2);
	expect(updates[1]).toMatchObject({ details: { streaming: true, truncated: true } });
	expect(Buffer.byteLength((updates[1] as { content: { text: string }[] }).content[0].text)).toBeLessThanOrEqual(48 * 1024);
	expect(final).toMatchObject({ content: [{ text: "exit=0, cancelled=false, timedOut=false, truncated=false\nlive\ndone" }] });
	await f.shutdown();
});

test("mixed pipes preserve model prefixes and ordered display metadata on success and failure", async () => {
	let fail = false;
	const f = fixture({ run: async (call) => {
		if (call.args[2] !== "/usr/bin/id") return ok;
		call.onOutput?.({ stdout: "stdout prefix", stderr: "stderr prefix", truncated: false,
			displayOutput: "err-first\nout-last", displayTruncated: false });
		return { ...ok, code: fail ? 3 : 0, stdout: "stdout prefix", stderr: "stderr prefix",
			displayOutput: "err-first\nout-last", displayTruncated: false };
	} });
	await f.command("unlock");
	const updates: unknown[] = [];
	const success = await f.exec(undefined, (update) => updates.push(update));
	expect(updates[1]).toMatchObject({ content: [{ text: "err-first\nout-last" }], details: { displayOutput: "err-first\nout-last" } });
	expect(success).toMatchObject({ content: [{ text: "exit=0, cancelled=false, timedOut=false, truncated=false\nstdout prefix\nstderr prefix" }],
		details: { displayOutput: "err-first\nout-last" } });
	fail = true;
	expect(await f.exec()).toMatchObject({
		isError: true,
		content: [{ text: "exit=3, cancelled=false, timedOut=false, truncated=false\nstdout prefix\nstderr prefix" }],
		details: { code: 3, cancelled: false, timedOut: false, truncated: false,
			displayOutput: "err-first\nout-last", displayTruncated: false },
	});
	expect(await f.exec()).toMatchObject({ isError: true, details: { code: 3 } });
	await f.shutdown();
});

test("thrown transport error keeps the last ordered streamed tail without details", async () => {
	const f = fixture({ run: async (call) => {
		if (call.args[2] !== "/usr/bin/id") return ok;
		call.onOutput?.({ stdout: "out", stderr: "err", truncated: false,
			displayOutput: "err-before\nout-after", displayTruncated: false });
		throw new Error("transport failed");
	} });
	await f.command("unlock");
	const updates: unknown[] = [];
	await expect(f.exec(undefined, (update) => updates.push(update))).rejects.toThrow("transport failed\nerr-before\nout-after");
	expect(updates.at(-1)).toMatchObject({ details: { displayOutput: "err-before\nout-after" } });
	await expect(f.exec()).rejects.toThrow("locked");
	await f.shutdown();
});

test("approval defaults NO; one-key numeric choices, arrows and cancel settle immediately", async () => {
	for (const keys of [["\r"], ["1"], ["\u001b[A", "\r"], ["\u001b"], ["\u0003"]]) {
		const f = fixture({ approvalKeys: keys });
		await f.command("unlock 180");
		expect(f.calls).toHaveLength(0);
		expect(f.warnings[0]).toContain("up to 180 minutes");
		expect(f.approvalScreens[0].every((line) => visibleWidth(line) <= 20)).toBe(true);
	}
	for (const keys of [["2"], ["\u001b[B", "\r"]]) {
		const f = fixture({ approvalKeys: keys });
		await f.command("unlock 180");
		expect(f.calls[1]?.args).toEqual(["-v"]);
		await f.command("lock");
	}
});

test("malformed duration rejects before approval or sudo", async () => {
	for (const arg of ["0", "181", "01", "1.5", "+1", "180x", "Infinity"]) {
		const f = fixture();
		await f.command(`unlock ${arg}`);
		expect(f.warnings).toHaveLength(0);
		expect(f.calls).toHaveLength(0);
		expect(f.messages.at(-1)).toContain("1 to 180");
	}
});

test("declined confirmation invokes no sudo", async () => {
	const f = fixture({ confirm: async () => false });
	await f.command("unlock");
	expect(f.calls).toHaveLength(0);
	expect(f.events).toEqual(["confirm"]);
	await expect(f.exec()).rejects.toThrow("locked");
});

test("late confirmation cannot unlock after lock or shutdown; concurrent unlock rejected", async () => {
	for (const transition of ["lock", "shutdown"]) {
		let release!: (value: boolean) => void;
		const f = fixture({
			confirm: () =>
				new Promise((resolve) => {
					release = resolve;
				}),
		});
		const pending = f.command("unlock");
		await new Promise((resolve) => setTimeout(resolve, 0));
		await f.command("unlock");
		expect(f.messages.at(-1)).toContain("pending");
		if (transition === "lock") await f.command("lock");
		else await f.shutdown();
		release(true);
		await pending;
		expect(f.calls.some((call) => call.args[0] === "-v")).toBe(false);
		await expect(f.exec()).rejects.toThrow("locked");
	}
});

test("approval appears before idle; YES waits without authenticating, NO never waits", async () => {
	for (const askpass of [false, true]) {
		let releaseIdle!: () => void;
		const f = fixture({ askpass: askpass ? () => "/trusted/helper" : undefined,
			waitForIdle: () => new Promise(resolve => { releaseIdle = resolve; }) });
		const pending = f.command("unlock");
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(f.events).toEqual(["confirm", "idle"]);
		expect(f.calls).toHaveLength(0);
		releaseIdle();
		await pending;
		expect(f.calls.some(call => call.args[0] === (askpass ? "-A" : "-v"))).toBe(true);
		await f.shutdown();
	}
	const no = fixture({ approvalKeys: ["1"], waitForIdle: () => { throw Error("idle must not be reached"); } });
	await no.command("unlock");
	expect(no.events).toEqual(["confirm"]);
	expect(no.calls).toHaveLength(0);
});

test("lock or shutdown while waiting for idle releases ownership and cannot authenticate later", async () => {
	for (const transition of ["lock", "shutdown"] as const) {
		let releaseIdle!: () => void;
		let waits = 0;
		const f = fixture({ askpass: () => "/trusted/helper", waitForIdle: () => ++waits === 1
			? new Promise(resolve => { releaseIdle = resolve; }) : Promise.resolve() });
		const stale = f.command("unlock");
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(f.events).toEqual(["confirm", "idle"]);
		await (transition === "lock" ? f.command("lock") : f.shutdown());
		await stale; // must settle even though waitForIdle is still outstanding
		expect(f.calls.some(call => call.args.includes("-v"))).toBe(false);
		if (transition === "lock") {
			await f.command("unlock");
			expect(f.calls.filter(call => call.args.includes("-v"))).toHaveLength(1);
			releaseIdle();
			await Promise.resolve();
			expect(f.calls.filter(call => call.args.includes("-v"))).toHaveLength(1);
			await f.shutdown();
		} else {
			releaseIdle();
			await Promise.resolve();
			expect(f.calls.some(call => call.args.includes("-v"))).toBe(false);
		}
	}
});

test("lock dismisses pending approval; late input cannot authorize the next attempt", async () => {
	let release!: (approved: boolean) => void;
	let count = 0;
	const f = fixture({ confirm: () => ++count === 1 ? new Promise(resolve => { release = resolve; }) : Promise.resolve(true) });
	const stale = f.command("unlock");
	await new Promise(resolve => setTimeout(resolve, 0));
	await f.command("lock");
	await stale; // no need to wait for input on the revoked dialog
	const current = f.command("unlock");
	await new Promise(resolve => setTimeout(resolve, 0));
	// Old fixture input may resolve late, but it cannot authorize or clear the new attempt.
	release(true);
	await current;
	expect(f.calls.filter(call => call.args[0] === "-v")).toHaveLength(1);
	await f.shutdown();
});

test("auth failure and spawn failure restore TUI and leave access locked", async () => {
	for (const throws of [false, true]) {
		const f = fixture({
			run: async (invocation) => {
				if (invocation.interactive) {
					if (throws) throw new Error("spawn failure");
					return { ...ok, code: 1 };
				}
				return ok;
			},
		});
		await f.command("unlock");
		expect(f.events.at(-1)).toBe("start");
		expect(f.calls.at(-1)?.args).toEqual(["-k"]);
		await expect(f.exec()).rejects.toThrow("locked");
	}
});

test("stop failure attempts restoration and revokes without authentication", async () => {
	const f = fixture({ stopFails: true });
	await f.command("unlock");
	expect(f.events).toEqual(["confirm", "idle", "stop", "start"]);
	expect(f.calls).toHaveLength(0);
	expect(f.messages.at(-1)).toContain("stop failure");
	await expect(f.exec()).rejects.toThrow("locked");
});

test("TUI restoration failure revokes successful authentication", async () => {
	const f = fixture({ restoreFails: true });
	await f.command("unlock");
	expect(f.messages.at(-1)).toContain("restore failure");
	expect(f.calls.at(-1)?.args).toEqual(["-k"]);
	await expect(f.exec()).rejects.toThrow("locked");
});

test("completed nonzero tool outcome remains a Pi tool error without revoking or renewing", async () => {
	const clock = fakeClock();
	let executions = 0;
	const f = fixture({ clock: clock.scheduler, run: async (invocation) => {
		if (invocation.args[2] !== "/usr/bin/id") return ok;
		invocation.onOutput?.({ stdout: "", stderr: "denied", truncated: false });
		return ++executions === 1 ? { ...ok, code: 2, stderr: "denied" } : ok;
	} });
	await f.command("unlock 1");
	clock.advance(10_000);
	const updates: unknown[] = [];
	expect(await f.exec(undefined, update => updates.push(update))).toMatchObject({
		isError: true, details: { code: 2, cancelled: false, timedOut: false },
		content: [{ text: "exit=2, cancelled=false, timedOut=false, truncated=false\ndenied" }],
	});
	expect(updates).toHaveLength(2);
	expect(updates[1]).toMatchObject({ content: [{ text: "denied" }] });
	expect(f.calls.filter(call => call.args[0] === "-k")).toHaveLength(1);
	expect(f.statuses.at(-1)?.text).toBe("⚡ sudo · unlocked 0:50");
	await f.exec();
	expect(executions).toBe(2);
	expect(f.statuses.at(-1)?.text).toBe("⚡ sudo · unlocked 0:50");
	await f.shutdown();
});

test("configured askpass is automatic for both backends, stays in TUI, and uses only auth invocation", async () => {
	for (const path of ["/usr/bin/sudo", "/usr/bin/sudo-rs"]) {
		const backend = () => ({ selectedPath: path, path, identity: path });
		const f = fixture({ backend, askpass: () => "/trusted/helper" });
		await f.command("unlock");
		expect(f.events).toEqual(["confirm", "idle"]);
		expect(f.warnings[0]).toContain("Authenticate with OS askpass (/trusted/helper)");
		expect(f.calls.map((call) => call.args)).toEqual([
			["-k"], ["-A", "-v"], ["-n", "--", "/usr/bin/true"],
		]);
		expect(f.calls[1]).toMatchObject({ askpass: "/trusted/helper", interactive: false });
		await f.exec();
		await f.command("lock");
		expect(f.calls.filter((call) => call.askpass)).toHaveLength(1);
		expect(f.calls.every(call => call.executable === path)).toBe(true);
		const defaultMode = fixture({ backend });
		await defaultMode.command("unlock");
		expect(defaultMode.calls[1].args).toEqual(["-v"]);
		expect(defaultMode.calls[1].askpass).toBeUndefined();
		await defaultMode.shutdown();
	}
});

test("askpass helper controls and bidi are escaped only in the approval screen", async () => {
	const helper = "/trusted/helper\u001b[2J\u202e\n";
	const f = fixture({ askpass: () => helper, resolveAskpass: (value) => value! });
	await f.command("unlock 1");
	expect(f.warnings[0]).toContain("/trusted/helper\\u001b[2J\\u202e\\u000a");
	expect(f.warnings[0]).not.toContain("\u001b");
	expect(f.warnings[0]).not.toContain("\u202e");
	expect(f.calls[1]?.askpass).toBe(helper);
	await f.shutdown();
});

test("retained --askpass alias requires SUDO_ASKPASS without terminal fallback", async () => {
	for (const command of ["unlock --askpass", "unlock 1 --askpass"]) {
		const absent = fixture();
		await absent.command(command);
		expect(absent.messages.at(-1)).toContain("--askpass requires SUDO_ASKPASS");
		expect(absent.events).toEqual([]);
		expect(absent.warnings).toEqual([]);
		expect(absent.calls).toEqual([]);
		await expect(absent.exec()).rejects.toThrow("locked");

		const configured = fixture({ askpass: () => "/trusted/helper" });
		await configured.command(command);
		expect(configured.events).toEqual(["confirm", "idle"]);
		expect(configured.warnings[0]).toContain("Authenticate with OS askpass (/trusted/helper)");
		expect(configured.calls.map((call) => call.args)).toEqual([
			["-k"], ["-A", "-v"], ["-n", "--", "/usr/bin/true"],
		]);
	}
	const empty = fixture({
		askpass: () => "",
		resolveAskpass: () => { throw Error("invalid helper"); },
	});
	await empty.command("unlock --askpass");
	expect(empty.messages.at(-1)).toContain("invalid helper");
	expect(empty.events).toEqual([]);
	expect(empty.warnings).toEqual([]);
	expect(empty.calls).toEqual([]);

	const normal = fixture();
	await normal.command("unlock");
	expect(normal.warnings[0]).toContain("Authenticate in this terminal");
	expect(normal.events).toEqual(["confirm", "idle", "stop", "start"]);
	expect(normal.calls[1]?.args).toEqual(["-v"]);
});

test("askpass gating, refusal, recheck, failure and lock during authentication", async () => {
	for (const options of [{ mode: "rpc" }, { tty: false }]) {
		const f = fixture({ ...options, askpass: () => "/trusted/helper" });
		await f.command("unlock");
		expect(f.calls).toHaveLength(0);
	}
	const absent = fixture({
		askpass: () => undefined,
		resolveAskpass: () => {
			throw Error("missing helper");
		},
	});
	await absent.command("unlock");
	expect(absent.calls[1]?.args).toEqual(["-v"]);
	const invalid = fixture({
		askpass: () => "relative/helper",
		resolveAskpass: () => { throw Error("untrusted helper"); },
	});
	await invalid.command("unlock");
	expect(invalid.calls).toHaveLength(0);
	expect(invalid.warnings).toHaveLength(0);
	expect(invalid.messages.at(-1)).toContain("untrusted helper");
	const refused = fixture({
		askpass: () => "/trusted/helper",
		confirm: async () => false,
	});
	await refused.command("unlock 2");
	expect(refused.warnings[0]).toContain("up to 2 minutes?\n Authenticate with OS askpass (/trusted/helper)");
	expect(refused.calls).toHaveLength(0);
	let checks = 0;
	const changed = fixture({
		askpass: () => "/trusted/helper",
		resolveAskpass: () => {
			if (++checks === 2) throw Error("changed helper");
			return "/trusted/helper";
		},
	});
	await changed.command("unlock");
	expect(changed.messages.at(-1)).toContain("changed helper");
	expect(changed.calls.some((call) => call.args.includes("-A"))).toBe(false);
	await expect(changed.exec()).rejects.toThrow("locked");
	let release!: (value: Outcome) => void;
	const pending = fixture({
		askpass: () => "/trusted/helper",
		run: (call) =>
			call.args[0] === "-A"
				? new Promise((resolve) => {
						release = resolve;
					})
				: Promise.resolve(ok),
	});
	const attempt = pending.command("unlock");
	await new Promise((resolve) => setTimeout(resolve, 0));
	const locking = pending.command("lock");
	expect(pending.calls[1].signal?.aborted).toBe(true);
	release(ok);
	await Promise.all([attempt, locking]);
	await expect(pending.exec()).rejects.toThrow("locked");
});

test("temporary host failure revokes grant without spawning unsafe cleanup", async () => {
	let valid = true;
	const f = fixture({
		host: () => {
			if (!valid) throw Error("host unavailable");
		},
	});
	await f.command("unlock");
	valid = false;
	await f.command("lock");
	expect(f.messages.at(-1)).toContain("host unavailable");
	valid = true;
	await expect(f.exec()).rejects.toThrow("locked");
	expect(f.calls).toHaveLength(3);
});

test("cancelled tool error preserves command result and bounded cleanup warning", async () => {
	let invalidate = 0;
	const f = fixture({
		run: async (call) => {
			if (call.args[0] === "-k" && ++invalidate > 1) return { ...ok, code: 1 };
			return call.args[2] === "/usr/bin/id"
				? { ...ok, code: null, cancelled: true, stderr: "failure" }
				: ok;
		},
	});
	await f.command("unlock");
	const result = await f.exec();
	expect(result).toMatchObject({ isError: true, details: { code: null, cancelled: true, timedOut: false } });
	expect(result.content[0]).toMatchObject({ text: expect.stringMatching(/exit=null[\s\S]*cleanup failed[\s\S]*failure/) });
	await expect(f.exec()).rejects.toThrow("locked");
	await f.shutdown();
});

test("askpass failure and helper substitution never grant or fall back", async () => {
	const failed = fixture({
		askpass: () => "/trusted/helper",
		run: async (call) =>
			call.args[0] === "-A" ? { ...ok, code: 1, stderr: "PRIVATE-CANARY" } : ok,
	});
	await failed.command("unlock");
	expect(failed.messages.join(" ")).not.toContain("PRIVATE-CANARY");
	expect(failed.calls.at(-1)?.args).toEqual(["-k"]);
	await expect(failed.exec()).rejects.toThrow("locked");
	let helper = "/trusted/helper";
	// The second resolution cannot silently substitute another trusted helper.
	const swapped = fixture({
		askpass: () => helper,
		resolveAskpass: () => {
			const result = helper;
			helper = "/trusted/other";
			return result;
		},
	});
	await swapped.command("unlock");
	expect(swapped.calls.some((call) => call.args.includes("-A"))).toBe(false);
	await expect(swapped.exec()).rejects.toThrow("locked");
	let env = "/trusted/helper";
	// Confirmation is the boundary between selection and authentication.
	const rechecked = fixture({ askpass: () => env, resolveAskpass: (value) => {
		if (!value) throw Error("invalid helper");
		return value;
	}, confirm: async () => { env = ""; return true; } });
	await rechecked.command("unlock");
	expect(rechecked.calls.some((call) => call.args.includes("-A"))).toBe(false);
	await expect(rechecked.exec()).rejects.toThrow("locked");
});

test("locked status stays hidden, pending is not a grant, duplicate unlock cannot mask a grant", async () => {
	const clock = fakeClock();
	let release!: (approved: boolean) => void;
	const f = fixture({ clock: clock.scheduler, confirm: () => new Promise((resolve) => { release = resolve; }) });
	f.startup();
	expect(f.statuses.at(-1)).toEqual({ color: "clear", text: "" });
	const pending = f.command("unlock 1");
	await Promise.resolve();
	expect(f.statuses.at(-1)).toEqual({ color: "warning", text: "⏳ sudo · confirmation" });
	release(false);
	await pending;
	expect(f.statuses.at(-1)?.text).toBe("");
	const unlock = f.command("unlock 1");
	await new Promise((resolve) => setTimeout(resolve, 0));
	release(true);
	await unlock;
	expect(f.statuses.at(-1)).toEqual({ color: "warning", text: "⚡ sudo · unlocked 1:00" });
	const count = f.calls.length;
	await f.command("unlock 1");
	expect(f.messages.at(-1)).toContain("Already unlocked");
	expect(f.statuses.at(-1)?.text).toBe("⚡ sudo · unlocked 1:00");
	expect(f.statuses.at(-1)?.text).toBe("⚡ sudo · unlocked 1:00");
	expect(f.calls).toHaveLength(count);
	clock.advance(29_000);
	expect(f.statuses.at(-1)?.text).toBe("⚡ sudo · unlocked 0:31");
	clock.advance(1_000);
	expect(f.statuses.at(-1)).toEqual({ color: "warning", text: "⚡ sudo · unlocked 0:30" });
	expect(f.boldLabels.at(-1)).toBe("⚡ sudo · unlocked 0:30");
	expect(f.calls).toHaveLength(count);
	await f.command("lock");
	expect(f.statuses.at(-1)?.text).toBe("");
	expect(clock.count()).toBe(0);
	await f.shutdown();
	expect(f.statuses.at(-1)?.color).toBe("clear");
});

test("revocation and shutdown fence pending UI and leave no refresh", async () => {
	for (const transition of ["lock", "shutdown"]) {
		const clock = fakeClock();
		let release!: (approved: boolean) => void;
		const f = fixture({ clock: clock.scheduler, confirm: () => new Promise((resolve) => { release = resolve; }) });
		f.startup();
		const unlock = f.command("unlock");
		await Promise.resolve();
		expect(f.statuses.at(-1)?.text).toBe("⏳ sudo · confirmation");
		await (transition === "lock" ? f.command("lock") : f.shutdown());
		release(true);
		await unlock;
		expect(f.statuses.at(-1)?.text).toBe("");
		expect(clock.count()).toBe(0);
	}
});

test("cache cleanup warning persists through status until successful lock", async () => {
	const clock = fakeClock();
	let invalidations = 0;
	const f = fixture({ clock: clock.scheduler, run: async (call) => {
		if (call.args[0] === "-k" && ++invalidations === 2) return { ...ok, code: 1 };
		return call.args[2] === "/usr/bin/id" ? { ...ok, code: null, timedOut: true } : ok;
	} });
	f.startup();
	await f.command("unlock 1");
	const result = await f.exec();
	expect(result).toMatchObject({ isError: true, details: { code: null, timedOut: true } });
	expect(result.content[0]).toMatchObject({ text: expect.stringContaining("cleanup failed") });
	await expect(f.exec()).rejects.toThrow("locked");
	expect(f.statuses.at(-1)).toEqual({ color: "error", text: "⚠ sudo · cache uncertain" });
	await f.command("status");
	expect(f.statuses.at(-1)?.text).toBe("⚠ sudo · cache uncertain");
	await f.command("lock");
	expect(f.statuses.at(-1)).toEqual({ color: "clear", text: "" });
	await f.shutdown();
});

test("expiry stops lightning and failed expiry invalidation shows warning", async () => {
	const clock = fakeClock();
	let invalidations = 0;
	const f = fixture({ clock: clock.scheduler, run: async (call) =>
		call.args[0] === "-k" && ++invalidations === 2 ? { ...ok, code: 1 } : ok });
	f.startup();
	await f.command("unlock 1");
	clock.advance(60_000);
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(f.statuses.at(-1)).toEqual({ color: "error", text: "⚠ sudo · cache uncertain" });
	expect(f.statuses.some(({ text }) => text === "⚡ sudo · unlocked 0:00")).toBe(false);
	expect(clock.count()).toBe(0);
	await f.shutdown();
});

test("failed unlock cleanup and lock/host invalidation expose cache warning, not success", async () => {
	const failedAuth = fixture({ run: async (call) => {
		if (call.args[0] === "-k") return call.interactive ? ok : { ...ok, code: 1 };
		return ok;
	} });
	failedAuth.startup();
	await failedAuth.command("unlock");
	expect(failedAuth.statuses.at(-1)).toEqual({ color: "error", text: "⚠ sudo · cache uncertain" });
	await failedAuth.command("status");
	expect(failedAuth.statuses.at(-1)?.text).toBe("⚠ sudo · cache uncertain");
	await failedAuth.shutdown();

	let hostValid = true;
	const host = fixture({ host: () => { if (!hostValid) throw Error("host unavailable"); } });
	host.startup();
	await host.command("unlock");
	hostValid = false;
	await host.command("lock");
	expect(host.statuses.at(-1)).toEqual({ color: "error", text: "⚠ sudo · cache uncertain" });
	await host.shutdown();
});

test("thrown execution cleanup error shows warning and no lingering grant", async () => {
	let invalidations = 0;
	const f = fixture({ run: async (call) => {
		if (call.args[0] === "-k") return ++invalidations === 2 ? { ...ok, code: 1 } : ok;
		if (call.args[2] === "/usr/bin/id") throw Error("spawn failure");
		return ok;
	} });
	f.startup();
	await f.command("unlock");
	await expect(f.exec()).rejects.toThrow("cleanup failed");
	expect(f.statuses.at(-1)).toEqual({ color: "error", text: "⚠ sudo · cache uncertain" });
	await f.shutdown();
});

test("initial invalidation spawn failure and restoration cleanup failure warn", async () => {
	const initial = fixture({ run: async () => { throw Error("spawn failure"); } });
	initial.startup();
	await initial.command("unlock");
	expect(initial.statuses.at(-1)?.text).toBe("⚠ sudo · cache uncertain");
	await initial.shutdown();
	let invalidations = 0;
	const restore = fixture({ restoreFails: true, run: async (call) => {
		if (call.args[0] === "-k" && ++invalidations === 2) throw Error("cleanup spawn failure");
		return ok;
	} });
	restore.startup();
	await restore.command("unlock");
	expect(restore.statuses.at(-1)?.text).toBe("⚠ sudo · cache uncertain");
	expect(restore.messages.at(-1)).toContain("cleanup spawn failure");
	await restore.shutdown();
});

test("print executions leave no spinner IDs; live cancellation and shutdown stop timers", async () => {
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Parameters<NonNullable<ToolDefinition["renderCall"]>>[1];
	const clock = fakeClock();
	let ticks = 0;
	const context = (id: string) => ({ cwd: "/tmp", toolCallId: id, executionStarted: true, isPartial: true, expanded: false, invalidate: () => { ticks++; } }) as Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
	const print = fixture({ mode: "print", callClock: clock.scheduler });
	for (let i = 0; i < 30; i++) {
		await expect(print.exec(undefined, undefined, `print-${i}`)).rejects.toThrow("locked");
		expect(print.renderCall({}, theme, context(`print-${i}`)).render(80)).toEqual(["# …"]);
	}
	await print.shutdown();
	let release!: (outcome: Outcome) => void;
	const live = fixture({ callClock: clock.scheduler, run: async (call) => call.args[2] === "/usr/bin/id" ? new Promise(resolve => { release = resolve; }) : ok });
	await live.command("unlock");
	const controller = new AbortController();
	const executing = live.exec(controller.signal);
	await Promise.resolve();
	const active = live.renderCall({}, theme, context("id"));
	expect(active.render(80).join(" ")).toContain("⠋");
	clock.advance(1_000);
	expect(ticks).toBe(2);
	controller.abort();
	expect(live.renderCall({}, theme, context("id")).render(80)).toEqual(["# …"]);
	release({ ...ok, cancelled: true });
	expect(await executing).toMatchObject({ isError: true, details: { cancelled: true } });
	const before = ticks;
	expect(clock.count()).toBe(0);
	clock.advance(5_000);
	expect(ticks).toBe(before);
	await live.shutdown();
});

test("shutdown stops an in-flight spinner and a replacement runtime cannot inherit it", async () => {
	const clock = fakeClock();
	let release!: (outcome: Outcome) => void;
	const f = fixture({ callClock: clock.scheduler, run: async (call) => call.args[2] === "/usr/bin/id" ? new Promise(resolve => { release = resolve; }) : ok });
	await f.command("unlock");
	const executing = f.exec();
	await Promise.resolve();
	let ticks = 0;
	const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as Parameters<NonNullable<ToolDefinition["renderCall"]>>[1];
	const context = { cwd: "/tmp", toolCallId: "id", executionStarted: true, isPartial: true, expanded: false, invalidate: () => { ticks++; } } as Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];
	expect(f.renderCall({}, theme, context).render(80).join(" ")).toContain("⠋");
	const closing = f.shutdown();
	expect(f.renderCall({}, theme, context).render(80)).toEqual(["# …"]);
	const replacement = fixture({ callClock: clock.scheduler });
	expect(replacement.renderCall({}, theme, context).render(80)).toEqual(["# …"]);
	release({ ...ok, cancelled: true });
	await Promise.allSettled([executing, closing]);
	expect(clock.count()).toBe(0);
	clock.advance(5_000);
	expect(ticks).toBe(0);
	await replacement.shutdown();
});

test("shutdown clears lightning before waiting for cleanup", async () => {
	let release!: () => void;
	let invalidations = 0;
	const f = fixture({ run: async (call) => {
		if (call.args[0] === "-k" && ++invalidations === 2) await new Promise<void>(resolve => { release = resolve; });
		return ok;
	} });
	f.startup();
	await f.command("unlock");
	const closing = f.shutdown();
	expect(f.statuses.at(-1)?.color).toBe("clear");
	release();
	await closing;
	expect(f.statuses.at(-1)?.color).toBe("clear");
});

test("reauth revokes before confirmation, keeps original window across confirmation and auth", async () => {
	const clock = fakeClock();
	let approve!: (value: boolean) => void;
	let count = 0;
	const f = fixture({ clock: clock.scheduler, confirm: () => ++count === 1 ? Promise.resolve(true) : new Promise(resolve => { approve = resolve; }),
		run: async call => { if (count > 1 && call.args[0] === "-v") clock.advance(5_000); return ok; } });
	await f.command("unlock 1");
	clock.advance(10_000);
	const pending = f.command("reauth");
	await new Promise(resolve => setTimeout(resolve, 0));
	expect(f.warnings.at(-1)).toContain("Reauthenticate sudo_exec");
	await expect(f.exec()).rejects.toThrow("locked");
	await f.command("unlock");
	expect(f.messages.at(-1)).toContain("pending");
	clock.advance(10_000);
	approve(true);
	await pending;
	expect(f.calls.filter(call => call.args[0] === "-v")).toHaveLength(2);
	expect(f.statuses.at(-1)?.text).toBe("⚡ sudo · unlocked 0:35");
	clock.advance(35_000);
	await new Promise(resolve => setTimeout(resolve, 0));
	await expect(f.exec()).rejects.toThrow("locked");
});

test("reauth NO skips idle; an expired YES waiting for idle cannot extend the original window", async () => {
	const clock = fakeClock();
	let releaseIdle!: () => void;
	let waits = 0;
	let approvals = 0;
	const f = fixture({ clock: clock.scheduler,
		confirm: async () => ++approvals !== 2,
		waitForIdle: () => ++waits === 3 ? new Promise(resolve => { releaseIdle = resolve; }) : Promise.resolve() });
	await f.command("unlock 1");
	await f.command("reauth"); // NO: no idle wait
	expect(waits).toBe(1);
	await f.command("unlock 1");
	const stale = f.command("reauth");
	await new Promise(resolve => setTimeout(resolve, 0));
	expect(waits).toBe(3); // the second unlock waited; reauth is now waiting
	clock.advance(60_000);
	releaseIdle();
	await stale;
	expect(f.calls.filter(call => call.args[0] === "-v")).toHaveLength(2);
	await expect(f.exec()).rejects.toThrow("locked");
});

test("lock and shutdown while reauth waits for idle clear pending without reviving its deadline", async () => {
	for (const transition of ["lock", "shutdown"] as const) {
		const clock = fakeClock();
		let releaseIdle!: () => void;
		let waits = 0;
		const f = fixture({ clock: clock.scheduler, askpass: () => "/trusted/helper",
			waitForIdle: () => ++waits === 2
				? new Promise(resolve => { releaseIdle = resolve; }) : Promise.resolve() });
		await f.command("unlock 1");
		clock.advance(10_000);
		const stale = f.command("reauth");
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(f.events.slice(-2)).toEqual(["confirm", "idle"]);
		expect(f.calls.filter(call => call.args[0] === "-A")).toHaveLength(1);
		await expect(f.exec()).rejects.toThrow("locked");
		await (transition === "lock" ? f.command("lock") : f.shutdown());
		await stale; // the original waitForIdle has not settled
		expect(f.calls.filter(call => call.args[0] === "-A")).toHaveLength(1);
		expect(clock.count()).toBe(0);
		await expect(f.exec()).rejects.toThrow("locked");
		if (transition === "lock") {
			await f.command("unlock 1"); // the revoked reauth no longer owns pending
			expect(f.calls.filter(call => call.args[0] === "-A")).toHaveLength(2);
			expect(f.statuses.at(-1)?.text).toBe("⚡ sudo · unlocked 1:00");
		}
		releaseIdle();
		await Promise.resolve();
		expect(f.calls.filter(call => call.args[0] === "-A")).toHaveLength(transition === "lock" ? 2 : 1);
		if (transition === "lock") {
			expect(f.statuses.at(-1)?.text).toBe("⚡ sudo · unlocked 1:00");
			clock.advance(60_000);
			await new Promise(resolve => setTimeout(resolve, 0));
			await expect(f.exec()).rejects.toThrow("locked");
			await f.shutdown();
		} else {
			clock.advance(60_000);
			expect(clock.count()).toBe(0);
			await expect(f.exec()).rejects.toThrow("locked");
		}
	}
});

test("reauth denial, lock and shutdown while confirmation pending never revive access", async () => {
	for (const transition of ["deny", "lock", "shutdown"]) {
		let approve!: (value: boolean) => void;
		let count = 0;
		const f = fixture({ confirm: () => ++count === 1 ? Promise.resolve(true) : new Promise(resolve => { approve = resolve; }) });
		await f.command("unlock");
		const pending = f.command("reauth");
		await new Promise(resolve => setTimeout(resolve, 0));
		if (transition === "lock") await f.command("lock");
		if (transition === "shutdown") await f.shutdown();
		approve(transition !== "deny");
		await pending;
		await expect(f.exec()).rejects.toThrow("locked");
		expect(f.calls.filter(call => call.args[0] === "-v")).toHaveLength(1);
	}
});

test("reauth rejects locked, non-TUI and non-TTY without opening confirmation", async () => {
	for (const options of [{}, { mode: "rpc" }, { tty: false }]) {
		const f = fixture(options);
		await f.command("reauth");
		expect(f.calls).toHaveLength(0);
		expect(f.warnings).toHaveLength(0);
	}
	let second = false;
	const f = fixture({ askpass: () => "/trusted/helper", run: async call => call.args[0] === "-A" && second ? { ...ok, code: 1 } : ok });
	await f.command("unlock");
	second = true;
	await f.command("reauth");
	expect(f.events.filter(event => event === "stop")).toHaveLength(0);
	expect(f.calls.filter(call => call.args[0] === "-A")).toHaveLength(2);
	await expect(f.exec()).rejects.toThrow("locked");
});

test("reauth expiry during consent prevents auth, and late auth after shutdown cannot reopen", async () => {
	const clock = fakeClock();
	let approve!: (value: boolean) => void;
	let confirmations = 0;
	const expiring = fixture({ clock: clock.scheduler,
		confirm: () => ++confirmations === 1 ? Promise.resolve(true) : new Promise(resolve => { approve = resolve; }) });
	await expiring.command("unlock 1");
	const waiting = expiring.command("reauth");
	await new Promise(resolve => setTimeout(resolve, 0));
	clock.advance(60_000);
	approve(true);
	await waiting;
	expect(expiring.calls.filter(call => call.args[0] === "-v")).toHaveLength(1);
	await expect(expiring.exec()).rejects.toThrow("locked");

	let release!: (outcome: Outcome) => void;
	let auths = 0;
	const racing = fixture({ askpass: () => "/trusted/helper", run: call => {
		if (call.args[0] === "-A" && ++auths === 2) return new Promise(resolve => { release = resolve; });
		return Promise.resolve(ok);
	} });
	await racing.command("unlock");
	const pending = racing.command("reauth");
	await new Promise(resolve => setTimeout(resolve, 0));
	const shutdown = racing.shutdown();
	expect(racing.calls.at(-1)?.signal?.aborted).toBe(true);
	release(ok);
	await Promise.all([pending, shutdown]);
	await expect(racing.exec()).rejects.toThrow("locked");
});

test("non-TTY reauth request revokes a live grant without confirmation or authentication", async () => {
	const options = { tty: true };
	const f = fixture(options);
	await f.command("unlock");
	options.tty = false;
	await f.command("reauth");
	expect(f.calls.filter(call => call.args[0] === "-v")).toHaveLength(1);
	expect(f.calls.at(-1)?.args).toEqual(["-k"]);
	await expect(f.exec()).rejects.toThrow("locked");
});

test("completed error outcomes retain bounded model text, details, and revoked admission where required", async () => {
	for (const outcome of [
		{ code: 7, cancelled: false, timedOut: false },
		{ code: null, cancelled: false, timedOut: false },
		{ code: 0, cancelled: true, timedOut: false },
		{ code: 0, cancelled: false, timedOut: true },
	]) {
		const f = fixture({ run: async call => call.args[2] === "/usr/bin/id"
			? { ...ok, ...outcome, stdout: "한글\n".repeat(20_000), stderr: "late stderr",
				displayOutput: "arrival-ordered tail", displayTruncated: true }
			: ok });
		await f.command("unlock");
		const result = await f.exec();
		expect(result).toMatchObject({ isError: true, details: { ...outcome,
			truncated: true, displayOutput: "arrival-ordered tail", displayTruncated: true } });
		const text = (result.content[0] as { text: string }).text;
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(48 * 1024);
		expect(text.split("\n").length).toBeLessThanOrEqual(2000);
		expect(text).toContain("truncated=true\n한글");
		expect(text).not.toContain("arrival-ordered tail");
		if (outcome.code === null || outcome.cancelled || outcome.timedOut)
			await expect(f.exec()).rejects.toThrow("locked");
		await f.shutdown();
	}
});

test("standalone sudo-rs keeps askpass gating, revalidation and unsupported failure without fallback", async () => {
	const path = "/usr/bin/sudo-rs";
	const backend = () => ({ selectedPath: path, path, identity: "fake-rs" });
	for (const options of [{ tty: false }, { mode: "rpc" }, { confirm: async () => false }]) {
		const f = fixture({ backend, askpass: () => "/trusted/helper", ...options });
		await f.command("unlock"); expect(f.calls).toHaveLength(0);
	}
	let resolutions = 0;
	const changed = fixture({ backend, askpass: () => "/trusted/helper", resolveAskpass: () => {
		if (++resolutions === 2) throw Error("changed helper");
		return "/trusted/helper";
	} });
	await changed.command("unlock");
	expect(resolutions).toBe(2);
	expect(changed.messages.at(-1)).toContain("changed helper");
	expect(changed.calls.map(call => call.args)).toEqual([["-k"], ["-k"]]);
	const unsupported = fixture({ backend, askpass: () => "/trusted/helper", run: async call =>
		call.args[0] === "-A" ? { ...ok, code: 1, stderr: "PRIVATE-CANARY" } : ok });
	await unsupported.command("unlock");
	expect(unsupported.messages.at(-1)).toContain("must support askpass (-A)");
	expect(unsupported.messages.join(" ")).not.toContain("PRIVATE-CANARY");
	expect(unsupported.calls.map(call => call.args)).toEqual([["-k"], ["-A", "-v"], ["-k"]]);
	expect(unsupported.events).not.toContain("stop");
	expect(unsupported.calls.every(call => call.executable === path)).toBe(true);
	await expect(unsupported.exec()).rejects.toThrow("locked");
});

test("reauth backend rejection revokes access and preserves residual-cache warning without any replacement child", async () => {
	for (const unavailable of [false, true]) {
		let changed = false;
		const f = fixture({ backend: () => {
			if (changed && unavailable) throw new Error("backend disappeared");
			return { selectedPath: "/usr/bin/sudo-rs", path: "/usr/bin/sudo-rs", identity: changed ? "replaced" : "original" };
		} });
		f.startup();
		try {
			await f.command("unlock 1");
			expect(f.calls).toHaveLength(3);
			changed = true;
			await f.command("reauth");
			expect(f.calls).toHaveLength(3);
			expect(f.messages.at(-1)).toContain("credential cache may remain valid");
			expect(f.messages.at(-1)).toContain("explicit /sudo unlock");
			await expect(f.exec()).rejects.toThrow("locked");
			expect(f.statuses.at(-1)).toEqual({ color: "error", text: "⚠ sudo · cache uncertain" });
			await f.command("status");
			expect(f.statuses.at(-1)).toEqual({ color: "error", text: "⚠ sudo · cache uncertain" });
			expect(f.calls).toHaveLength(3);
		} finally {
			await f.shutdown();
		}
	}
});

test("backend selection is lazy; an identity change revokes adapter access without child fallback", async () => {
	let identity = "original", selections = 0;
	const f = fixture({ backend: () => {
		selections++;
		return { selectedPath: "/usr/bin/sudo", path: "/usr/bin/sudo", identity };
	} });
	expect(selections).toBe(0);
	await f.command("status"); expect(selections).toBe(0);
	await f.command("unlock 1"); identity = "replaced";
	await expect(f.exec()).rejects.toThrow("explicit /sudo unlock");
	expect(f.calls).toHaveLength(3);
	await f.command("status"); expect(f.messages.at(-1)).toContain("OS credential cache may remain valid");
	await f.command("unlock 1");
	expect(f.messages.at(-1)).toContain("sudo_exec · Ready");
	await f.shutdown();
});

test("help is read-only, status names pending phases and auth method without granting access", async () => {
	for (const askpass of [undefined, "/trusted/helper"]) {
		let releaseIdle!: () => void;
		let releaseAuth!: () => void;
		const f = fixture({ askpass: () => askpass,
			waitForIdle: () => new Promise(resolve => { releaseIdle = resolve; }),
			run: async call => {
				if (call.args.includes("-v")) await new Promise<void>(resolve => { releaseAuth = resolve; });
				return ok;
			} });
		for (const command of ["", "help"]) {
			await f.command(command);
			expect(f.notices.at(-1)).toMatchObject({ type: "info", message: expect.stringContaining("sudo · Help") });
			expect(f.messages.at(-1)).toContain("default 5");
			expect(f.messages.at(-1)).toContain("SUDO_ASKPASS");
		}
		expect(f.calls).toHaveLength(0);
		expect(f.warnings).toHaveLength(0);
		const pending = f.command("unlock 1");
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(f.statuses.at(-1)?.text).toBe("⏳ sudo · waiting for idle");
		await f.command("status");
		expect(f.messages.at(-1)).toBe("⏳ sudo · waiting for idle; sudo_exec is locked");
		expect(f.calls).toHaveLength(0);
		releaseIdle();
		await new Promise(resolve => setTimeout(resolve, 0));
		expect(f.statuses.at(-1)?.text).toBe(`⏳ sudo · authenticating · ${askpass ? "askpass" : "terminal"}`);
		await expect(f.exec()).rejects.toThrow("locked");
		releaseAuth();
		await pending;
		expect(f.messages.at(-1)).toContain("✓ sudo_exec · Ready");
		await f.shutdown();
	}
});

test("notices keep cache uncertainty, raw failure evidence and safe terminal text distinct", async () => {
	const f = fixture({ host: () => { throw new Error("host unavailable\x1b[2J\u202e"); } });
	await f.command("unlock");
	expect(f.notices.at(-1)?.type).toBe("error");
	expect(f.messages.at(-1)).toContain("✗ sudo · Request failed\nError: host unavailable\\u001b[2J\\u202e");
	expect(f.messages.at(-1)).not.toContain("\x1b");
	expect(f.calls).toHaveLength(0);
	const cache = fixture({ run: async () => ({ ...ok, code: 1 }) });
	await cache.command("lock");
	await cache.command("status");
	expect(cache.notices.at(-1)).toMatchObject({ type: "warning", message: expect.stringContaining("OS credential cache may remain valid") });
	expect(cache.messages.at(-1)).toContain("/sudo lock");
	await cache.shutdown();
});

test("declined reauth reports locked access; successful reauth names unchanged deadline", async () => {
	let approve = true;
	const f = fixture({ confirm: async () => approve });
	await f.command("unlock 1");
	await f.command("reauth");
	expect(f.messages.at(-1)).toContain("original deadline unchanged");
	approve = false;
	await f.command("reauth");
	expect(f.messages.at(-1)).toBe("sudo · Reauthentication declined; access remains locked");
	await expect(f.exec()).rejects.toThrow("locked");
	await f.shutdown();
});

test("Pi 1.5 validates the registered TypeBox arguments without executing sudo", () => {
	const f = fixture();
	const args = { executable: "/usr/bin/id", args: ["-u"], cwd: "/tmp" };
	expect(f.validateArgs(args)).toEqual(args);
	expect(f.validateArgs(args)).not.toBe(args);
	// Host coercion is JSON Schema behavior, not an authorization grant.
	expect(f.validateArgs({ executable: "/usr/bin/id", args: "-u", cwd: null }))
		.toEqual({ executable: "/usr/bin/id", args: ["-u"] });
	expect(() => f.validateArgs({ executable: "/usr/bin/id" })).toThrow("args: missing");
	expect(() => f.validateArgs({ args: [] })).toThrow("executable: missing");
	expect(() => f.validateArgs({ executable: {}, args: [] })).toThrow("executable: expected string");
	expect(() => f.validateArgs({ executable: "/usr/bin/id", args: [{}] })).toThrow("args.0: expected string");
	expect(f.calls).toHaveLength(0);
});

test("consent advertises permission blocking and terminal auth advertises auth blocking", async () => {
	for (const askpass of [undefined, "/trusted/private-helper-canary"]) {
		const f = fixture({ askpass: () => askpass, resolveAskpass: value => value ?? "/trusted/helper" });
		try {
			await f.command("unlock 2");
			expect(f.customOptions[0]).toEqual({ blocked: { kind: "permission", message: "Approve sudo access" } });
			expect(JSON.stringify(f.customOptions)).not.toContain("private-helper-canary");
			expect(f.customOptions).toHaveLength(askpass ? 1 : 2);
			if (!askpass) expect(f.customOptions[1]).toEqual({ blocked: { kind: "auth", message: "Waiting for authentication" } });
		} finally { await f.shutdown(); }
	}
	const fake = fakeRun0();
	const run0 = fixture({ run0: fake.open, approvalKeys: ["2"] });
	try {
		await run0.exec();
		expect(run0.customOptions[0]).toEqual({ blocked: { kind: "permission", message: "Approve sudo access" } });
		expect(run0.customOptions[1]).toEqual({ blocked: { kind: "auth", message: "Waiting for authentication" } });
	} finally { await run0.shutdown(); }
});

function fakeRun0() {
	let valid = false;
	let authOK = true;
	let authCode: number | undefined;
	let opens = 0;
	let closes = 0;
	const calls: Invocation[] = [];
	return {
		calls,
		get opens() { return opens; },
		get closes() { return closes; },
		expire: () => { valid = false; },
		cancelAuth: () => { authOK = false; valid = false; },
		failAuth: () => { authOK = false; valid = false; authCode = 1; },
		open: (): Run0Shell => {
			opens++;
			valid = false;
			return {
				close: async () => { closes++; valid = false; },
				run: async (request) => {
					calls.push(request);
					if (request.args[0] === "-k") { valid = false; return ok; }
					if (request.interactive) {
						valid = authOK;
						return authOK ? ok : authCode !== undefined ? { ...ok, code: authCode } : { ...ok, code: null, cancelled: true };
					}
					if (!valid) return { ...ok, code: 1 };
					return request.captureDisplay ? { ...ok, stdout: "0\n" } : ok;
				},
			};
		},
	};
}

test("run0 approval and auth cover different commands until the polkit cache expires", async () => {
	const fake = fakeRun0();
	const f = fixture({ run0: fake.open, approvalKeys: ["2"] });
	const args = ["-u", "a;b", "\x1b[2J", "\n"];
	await f.exec(undefined, undefined, "first", { executable: "/usr/bin/id", args });
	const second = await f.exec(undefined, undefined, "second", { executable: "/usr/bin/true", args: [] });
	expect(second.details).toMatchObject({ code: 0 });
	expect(f.events).toEqual(["confirm", "stop", "start"]);
	expect(fake.opens).toBe(1);
	expect(fake.calls.map(request => request.args)).toEqual([
		["-n", "-v"], ["-v"], ["-n", "-v"], ["-n", "--pipe", "--", "/usr/bin/id", ...args],
		["-n", "-v"], ["-n", "--pipe", "--", "/usr/bin/true"],
	]);
	expect(fake.calls[3]?.cwd).toBe("/tmp");
	expect(f.warnings[0]).toContain('Arguments: ["-u","a;b","\\u001b[2J","\\n"]');
	expect(f.warnings[0]).toContain('Working directory: "/tmp"');
	expect(f.warnings[0]).toContain("without asking again");
	fake.expire();
	await f.exec();
	expect(f.events.filter(x => x === "confirm")).toHaveLength(2);
	expect(fake.calls.filter(x => x.interactive)).toHaveLength(2);
	await f.shutdown();
	expect(fake.closes).toBe(2);
	await expect(f.exec()).rejects.toThrow("unavailable");
	const next = fixture({ run0: fake.open, approvalKeys: ["2"] });
	await next.exec();
	expect(fake.opens).toBe(3);
	expect(fake.calls.filter(x => x.interactive)).toHaveLength(3);
	await next.shutdown();
});

test("run0 consent states where authentication happens from the terminal-agent decision", async () => {
	const fake = fakeRun0();
	const keys = ["SSH_CONNECTION", "SSH_TTY", "DISPLAY", "WAYLAND_DISPLAY", "HC_TERMINAL_ID", "HC_TERMINAL_SOCKET"] as const;
	const saved = Object.fromEntries(keys.map(key => [key, process.env[key]]));
	const setEnv = (values: Partial<Record<(typeof keys)[number], string>>) => {
		for (const key of keys) {
			const value = values[key];
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	};
	try {
		// Graphical session without a herdr Core pane: the desktop/session
		// agent will be selected, so the consent must not claim terminal auth.
		setEnv({ DISPLAY: ":0" });
		const desktop = fixture({ run0: fake.open, approvalKeys: ["2"] });
		await desktop.exec();
		expect(desktop.warnings[0]).toContain("Authenticate with the session (desktop) polkit agent");
		expect(desktop.warnings[0]).not.toContain("Authenticate in this terminal");
		await desktop.shutdown();
		// A herdr Core pane wins over the inherited graphical session.
		setEnv({ DISPLAY: ":0", HC_TERMINAL_ID: "pane-1" });
		const core = fixture({ run0: fake.open, approvalKeys: ["2"] });
		await core.exec();
		expect(core.warnings[0]).toContain("Authenticate in this terminal");
		expect(core.warnings[0]).not.toContain("session (desktop) polkit agent");
		await core.shutdown();
	} finally {
		setEnv(saved);
	}
});

test("run0 Enter defaults to NO, and expiry or lock never carries approval forward", async () => {
	const fake = fakeRun0();
	const no = fixture({ run0: fake.open, approvalKeys: ["\r"] });
	await expect(no.exec()).rejects.toThrow("declined");
	// The shell is created before the dialog (so its PTY ages during it)
	// and disposed again when approval is declined.
	expect(fake.opens).toBe(1);
	expect(fake.closes).toBe(1);
	let approve = true;
	const f = fixture({ run0: fake.open, confirm: async () => approve });
	await f.exec();
	await f.command("lock");
	expect(fake.calls.at(-1)?.args).toEqual(["-k"]);
	expect(fake.closes).toBe(2);
	approve = false;
	const afterLock = fake.calls.length;
	await expect(f.exec()).rejects.toThrow("declined");
	expect(fake.calls).toHaveLength(afterLock);
	approve = true;
	await f.exec();
	const afterApproval = fake.calls.length;
	fake.expire();
	approve = false;
	await expect(f.exec()).rejects.toThrow("declined");
	expect(fake.calls.slice(afterApproval).map(call => call.args)).toEqual([["-n", "-v"]]);
	expect(fake.closes).toBe(5);
});

test("run0 auth cancellation closes the shell and never executes the target", async () => {
	const fake = fakeRun0();
	fake.cancelAuth();
	const f = fixture({ run0: fake.open, approvalKeys: ["2"] });
	await expect(f.exec()).rejects.toThrow("authentication cancelled; command not run");
	expect(fake.calls.map(call => call.args)).toEqual([["-n", "-v"], ["-v"]]);
	expect(fake.closes).toBe(1);
	expect(f.events).toEqual(["confirm", "stop", "start"]);
});

test("run0 auth failure reports the exit code, distinct from cancellation", async () => {
	const fake = fakeRun0();
	fake.failAuth();
	const f = fixture({ run0: fake.open, approvalKeys: ["2"] });
	await expect(f.exec()).rejects.toThrow("authentication failed (exit 1); command not run");
	expect(fake.calls.map(call => call.args)).toEqual([["-n", "-v"], ["-v"]]);
	expect(fake.closes).toBe(1);
});

test("run0 serializes confirmation and fences approval on shutdown", async () => {
	const fake = fakeRun0();
	let approve!: (value: boolean) => void;
	const f = fixture({ run0: fake.open, confirm: () => new Promise(resolve => { approve = resolve; }) });
	const request = f.exec();
	const cancelled = request.catch((error: unknown) => error);
	await expect(f.exec(undefined, undefined, "parallel")).rejects.toThrow("busy");
	await f.shutdown();
	approve(true);
	expect(String(await cancelled)).toContain("cancelled");
	// Created when the dialog opened, disposed by the shutdown fence.
	expect(fake.opens).toBe(1);
	expect(fake.closes).toBe(1);
});

test("run0 rejects non-TUI requests without opening a shell", async () => {
	const fake = fakeRun0();
	await expect(fixture({ run0: fake.open, mode: "print" }).exec()).rejects.toThrow("requires Pi TUI");
	expect(fake.opens).toBe(0);
});

test("run0 distinguishes initial check, interactive and post-auth timeouts without executing", async () => {
	for (const [step, reason] of [[1, "initial verification"], [2, "interactive authentication"], [3, "post-auth verification"]] as const) {
		const fake = fakeRun0();
		const f = fixture({ run0: () => {
			const shell = fake.open();
			return { ...shell, async run(request) {
				const result = await shell.run(request);
				return fake.calls.length === step ? { ...result, timedOut: true, cancelled: true, code: null } : result;
			} };
		}, approvalKeys: ["2"] });
		await expect(f.exec()).rejects.toThrow(`${reason} timed out`);
		expect(fake.calls).toHaveLength(step);
		expect(fake.closes).toBe(1);
	}
});

test("run0 never executes without a successful noninteractive check after authentication", async () => {
	const fake = fakeRun0();
	const f = fixture({ run0: () => {
		const shell = fake.open();
		return { ...shell, authPtyMarginMs: -42, async run(request) {
			const result = await shell.run(request);
			if (request.interactive) fake.expire();
			return result;
		} };
	}, approvalKeys: ["2"] });
	await expect(f.exec()).rejects.toThrow(/run0 -v succeeded but -n -v failed.*exit 1;.*-42ms.*command not run/);
	expect(fake.calls.map(call => call.args)).toEqual([["-n", "-v"], ["-v"], ["-n", "-v"]]);
	expect(fake.closes).toBe(1);
});

test("run0 does not retry an ordinary nonzero exit or infer that authorization expired", async () => {
	const fake = fakeRun0();
	const f = fixture({ run0: () => {
		const shell = fake.open();
		return { ...shell, async run(request) {
			const result = await shell.run(request);
			return request.captureDisplay ? { ...result, code: 1 } : result;
		} };
	}, approvalKeys: ["2"] });
	await f.exec();
	expect(fake.calls.filter(call => call.captureDisplay)).toHaveLength(1);
	expect(fake.calls.filter(call => call.interactive)).toHaveLength(1);
	expect(fake.closes).toBe(0);
	await f.shutdown();
	expect(fake.closes).toBe(1);
});

test("run0 approval preserves argument whitespace at terminal wrap boundaries", async () => {
	const fake = fakeRun0();
	const f = fixture({ run0: fake.open, columns: 42, rows: 42, approvalKeys: ["2"] });
	const argument = "prefix-".repeat(4) + "   trailing-value  ";
	await f.exec(undefined, undefined, "wrap", { executable: "/usr/bin/id", args: [argument] });
	const disclosure = f.approvalFrames[0]!.map(line => line.trim()).join("");
	expect(disclosure).toContain(`"${argument.replaceAll(" ", "\\u0020")}"`);
	expect(fake.calls.at(-1)?.args.at(-1)).toBe(argument);
	await f.shutdown();
});


test("run0 session consent expires even when polkit remains authorized", async () => {
	const fake = fakeRun0();
	let approve = true;
	const f = fixture({ run0: fake.open, confirm: async () => approve });
	await f.exec();
	const original = Date.now;
	const later = original() + 5 * 60_000;
	try {
		Date.now = () => later;
		approve = false;
		await expect(f.exec()).rejects.toThrow("declined");
	} finally {
		Date.now = original;
		await f.shutdown();
	}
	expect(fake.calls.filter(x => x.captureDisplay)).toHaveLength(1);
	// One close for the expired shell, one for the declined re-approval.
	expect(fake.closes).toBe(2);
});


test("time spent authenticating counts against the run0 approval limit", async () => {
	const fake = fakeRun0();
	const now = Date.now;
	let wall = now();
	const f = fixture({ run0: () => {
		const shell = fake.open();
		return { ...shell, async run(request) {
			const result = await shell.run(request);
			if (request.interactive) wall += 5 * 60_000;
			return result;
		} };
	}, approvalKeys: ["2"] });
	try {
		Date.now = () => wall;
		await expect(f.exec()).rejects.toThrow("session approval expired");
	} finally {
		Date.now = now;
		await f.shutdown();
	}
	expect(fake.calls.filter(x => x.captureDisplay)).toHaveLength(0);
	expect(fake.closes).toBe(1);
});

test("run0 /sudo unlock 60 keeps explicit consent through earlier polkit expiry without renewal", async () => {
	const fake = fakeRun0();
	let allow = true;
	const f = fixture({ run0: fake.open, confirm: async () => allow });
	const original = Date.now;
	let wall = original();
	try {
		Date.now = () => wall;
		await f.command("unlock 60");
		expect(f.events).toEqual(["confirm", "idle", "stop", "start"]);
		expect(f.warnings[0]).toContain("up to 60 minutes");
		expect(fake.calls.filter(x => x.captureDisplay)).toHaveLength(0);
		await f.command("status");
		expect(f.messages.at(-1)).toMatch(/up to (3600|3599)s left/);
		await f.exec();
		wall += 10 * 60_000;
		fake.expire();
		await f.exec();
		expect(f.events.filter(x => x === "confirm")).toHaveLength(1);
		expect(fake.calls.filter(x => x.interactive)).toHaveLength(2);
		expect(fake.opens).toBe(1);
		await f.command("unlock 60");
		expect(f.messages.at(-1)).toContain("Already unlocked");
		wall += 50 * 60_000;
		await f.command("status");
		expect(f.messages.at(-1)).toBe("run0 · Locked");
		allow = false;
		await expect(f.exec()).rejects.toThrow("declined");
		expect(fake.calls.filter(x => x.captureDisplay)).toHaveLength(2);
	} finally {
		Date.now = original;
		await f.shutdown();
	}
});

test("run0 explicit unlock rejects invalid durations and is revoked by lock while waiting for idle", async () => {
	const fake = fakeRun0();
	let idleStarted!: () => void;
	const waiting = new Promise<void>(resolve => { idleStarted = resolve; });
	const f = fixture({ run0: fake.open, approvalKeys: ["2"], waitForIdle: async () => {
		idleStarted();
		await new Promise(() => {});
	} });
	await f.command("unlock 181");
	expect(f.messages.at(-1)).toContain("1 to 180");
	expect(fake.opens).toBe(0);
	const unlocking = f.command("unlock 60");
	await waiting;
	await f.command("lock");
	await unlocking;
	expect(fake.calls).toHaveLength(0);
	// The shell was created for the approval dialog, then revoked by lock.
	expect(fake.opens).toBe(1);
	expect(fake.closes).toBe(1);
	await f.command("status");
	expect(f.messages.at(-1)).toBe("run0 · Locked");
	await f.shutdown();
});


test("run0 shares the sudo status countdown, and clears it on lock, expiry and shutdown", async () => {
	const fake = fakeRun0();
	const time = fakeClock();
	const f = fixture({ run0: fake.open, clock: time.scheduler, approvalKeys: ["2"] });
	await f.command("unlock 60");
	expect(f.statuses.at(-1)?.text).toBe("⚡ run0 · unlocked 60:00");
	expect(time.count()).toBe(1);
	time.advance(1000);
	expect(f.statuses.at(-1)?.text).toBe("⚡ run0 · unlocked 59:59");
	await f.command("lock");
	expect(f.statuses.at(-1)?.text).toBe("");
	expect(time.count()).toBe(0);

	await f.command("unlock 1");
	time.advance(30_000);
	expect(f.statuses.at(-1)?.text).toBe("⚡ run0 · unlocked 0:30");
	expect(f.boldLabels.at(-1)).toBe("⚡ run0 · unlocked 0:30");
	time.advance(30_000);
	expect(f.statuses.at(-1)?.text).toBe("");
	expect(time.count()).toBe(0);
	await f.command("lock"); // Await the same in-flight expiry cleanup.
	expect(fake.calls.at(-1)?.args).toEqual(["-k"]);
	expect(fake.closes).toBe(2);

	await f.exec();
	expect(f.statuses.at(-1)?.text).toBe("⚡ run0 · unlocked 5:00");
	await f.shutdown();
	expect(f.statuses.at(-1)?.text).toBe("");
	expect(time.count()).toBe(0);
	expect(fake.closes).toBe(3);
});


test("run0 countdown expiry during a probe still allows fresh approval", async () => {
	const fake = fakeRun0();
	const time = fakeClock();
	let expireDuringProbe = false;
	const f = fixture({ clock: time.scheduler, approvalKeys: ["2"], run0: () => {
		const shell = fake.open();
		return { ...shell, async run(request) {
			if (expireDuringProbe && request.args[0] === "-n" && request.args[1] === "-v") {
				expireDuringProbe = false;
				time.advance(1000);
				expect(request.signal?.aborted).toBe(false);
			}
			return shell.run(request);
		} };
	} });
	await f.command("unlock 1");
	time.advance(59_000);
	expireDuringProbe = true;
	await f.exec();
	expect(f.events.filter(event => event === "confirm")).toHaveLength(2);
	expect(fake.opens).toBe(2);
	await f.shutdown();
});

test("run0 waits for idle expiry cleanup before asking for fresh approval", async () => {
	const fake = fakeRun0();
	const time = fakeClock();
	let finishCleanup!: () => void;
	const cleanup = new Promise<void>(resolve => { finishCleanup = resolve; });
	const f = fixture({ clock: time.scheduler, approvalKeys: ["2"], run0: () => {
		const shell = fake.open();
		return { ...shell, async run(request) {
			if (request.args[0] === "-k") await cleanup;
			return shell.run(request);
		} };
	} });
	await f.command("unlock 1");
	time.advance(60_000);
	const next = f.exec();
	expect(f.events.filter(event => event === "confirm")).toHaveLength(1);
	finishCleanup();
	await next;
	expect(f.events.filter(event => event === "confirm")).toHaveLength(2);
	expect(fake.opens).toBe(2);
	await f.shutdown();
});

test("run0 lock reports cleanup failure from a cancelled in-flight request", async () => {
	const fake = fakeRun0();
	let started!: () => void;
	const running = new Promise<void>(resolve => { started = resolve; });
	const f = fixture({ approvalKeys: ["2"], run0: () => {
		const shell = fake.open();
		return {
			async run(request) {
				if (!request.captureDisplay) return shell.run(request);
				started();
				await new Promise<void>(resolve => request.signal!.addEventListener("abort", () => resolve(), { once: true }));
				return { ...ok, code: null, cancelled: true };
			},
			async close() { throw new Error("run0 shell termination could not be confirmed"); },
		};
	} });
	const execution = f.exec().catch((error: unknown) => error);
	await running;
	await f.command("lock");
	expect(String(await execution)).toContain("termination could not be confirmed");
	expect(f.messages.at(-1)).toContain("termination could not be confirmed");
	await f.command("status");
	expect(f.messages.at(-1)).toBe("run0 · Unavailable until Pi restarts");
	await f.shutdown();
});

test("run0 lock revokes requests already waiting for idle expiry cleanup", async () => {
	const fake = fakeRun0();
	const time = fakeClock();
	let complete!: () => void;
	const cleanup = new Promise<void>(resolve => { complete = resolve; });
	const f = fixture({ clock: time.scheduler, approvalKeys: ["2"], run0: () => {
		const shell = fake.open();
		return { ...shell, async run(invocation) {
			if (invocation.args[0] === "-k") await cleanup;
			return shell.run(invocation);
		} };
	} });
	await f.command("unlock 1");
	time.advance(60_000);
	const result = f.exec().catch((error: unknown) => error);
	const locked = f.command("lock");
	complete();
	await locked;
	expect(String(await result)).toContain("cancelled by lock");
	expect(f.events.filter(event => event === "confirm")).toHaveLength(1);
	expect(fake.opens).toBe(1);
	await f.shutdown();
});

test("run0 reauth rotates the shell without extending the original approval", async () => {
	const fake = fakeRun0();
	const time = fakeClock();
	const f = fixture({ run0: fake.open, clock: time.scheduler, approvalKeys: ["2"] });
	await f.command("reauth");
	expect(f.messages.at(-1)).toContain("Locked");
	await f.command("unlock 1");
	time.advance(20_000);
	await f.command("reauth 60");
	expect(f.messages.at(-1)).toContain("Usage");
	await f.command("reauth");
	expect(f.warnings.at(-1)).toContain("no extension");
	expect(fake.opens).toBe(2);
	expect(fake.closes).toBe(1);
	expect(fake.calls.map(call => call.args)).toEqual([
		["-n", "-v"], ["-v"], ["-n", "-v"], ["-n", "-v"], ["-v"], ["-n", "-v"],
	]);
	expect(f.statuses.at(-1)?.text).toContain("0:40");
	time.advance(40_000);
	await f.command("status");
	expect(f.messages.at(-1)).toBe("run0 · Locked");
	await f.shutdown();
});

test("run0 reauth revokes before prompting and fails closed on denial, expiry or host loss", async () => {
	for (const reason of ["deny", "expire", "host"]) {
		const fake = fakeRun0();
		const time = fakeClock();
		let reauth = false;
		const f = fixture({ run0: fake.open, clock: time.scheduler,
			host: () => { if (reauth && reason === "host") throw new Error("unsupported"); },
			confirm: async () => {
				if (!reauth) return true;
				expect(fake.closes).toBe(1);
				if (reason === "expire") time.advance(60_000);
				return reason !== "deny";
			},
		});
		await f.command("unlock 1");
		reauth = true;
		await f.command("reauth");
		// One shell per approval dialog (unlock, then reauth after dispose);
		// host loss fails before the reauth dialog, so only the unlock shell existed.
		expect(fake.opens).toBe(reason === "host" ? 1 : 2);
		expect(fake.closes).toBe(reason === "host" ? 1 : 2);
		await f.command("status");
		expect(f.messages.at(-1)).toBe("run0 · Locked");
		await f.shutdown();
	}
});

test("run0 reauth does not promote implicit approval to automatic refresh", async () => {
	const fake = fakeRun0();
	let allow = true;
	const f = fixture({ run0: fake.open, confirm: async () => allow });
	await f.exec();
	await f.command("reauth");
	expect(fake.opens).toBe(2);
	fake.expire();
	allow = false;
	await expect(f.exec()).rejects.toThrow("declined");
	expect(fake.calls.filter(x => x.captureDisplay)).toHaveLength(1);
	await f.shutdown();
});
