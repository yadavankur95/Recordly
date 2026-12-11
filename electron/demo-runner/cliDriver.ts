import { spawn as childSpawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as pty from "node-pty";
import { wrapCommandWithCwd } from "./cliCwd";
import type { Logger } from "./logger";
import { extractCapturesFromOutput, type RuntimeContext } from "./runtimeContext";
import type { CliStep } from "./schema";
import { buildHighlightRefresh, type TerminalHighlightSpec } from "./terminalHighlight";
import { emitCommandLine, type TerminalStyleOptions } from "./terminalStyle";
import { redactSecrets, redactValue, type VariableContext } from "./variables";

export type CliWaitFor = NonNullable<CliStep["waitFor"]>;

export type CliInputSpec = Omit<NonNullable<CliStep["inputs"]>[number], "waitFor"> & {
	waitFor?: string | CliWaitFor;
};

export type ExecutableCliStep = Omit<CliStep, "inputs"> & {
	inputs?: CliInputSpec[];
	timeout?: number;
};

export interface CliDriverOptions {
	cols?: number;
	rows?: number;
	logger?: Logger;
	variableContext?: VariableContext;
	runtimeContext?: RuntimeContext;
	logSecrets?: boolean;
	terminalStyle?: TerminalStyleOptions;
	/** Called for each PTY output chunk (e.g. terminal recorder). */
	onOutput?: (data: string) => void;
	/** Called when input is sent to the PTY (e.g. terminal recorder). */
	onInput?: (data: string) => void;
	/** Default timeout for waitFor and step execution in milliseconds. */
	defaultTimeout?: number;
	/** Alias for defaultTimeout (e.g. settings.terminal.timeout). */
	timeout?: number;
	/** Default pause between interactive inputs in seconds. */
	defaultInputPause?: number;
	shell?: string;
	forceSpawnFallback?: boolean;
	/** Starting cwd for the demo run (default process.cwd()). */
	initialCwd?: string;
}

export interface CliDriverResult {
	captures: Record<string, string>;
	output: string;
	exitCode: number | null;
}

export interface CliDriver {
	execute(step: ExecutableCliStep, stepLabel?: string): Promise<CliDriverResult>;
	getCurrentCwd(): string;
	/** Kill any CLI steps started with background: true that are still running. */
	cleanupBackgroundProcesses(): void;
}

interface CliProcessHandle {
	write(data: string): void;
	kill(): void;
	onOutput(cb: (data: string) => void): void;
	onExit(cb: (code: number | null) => void): void;
}

function sleepSeconds(seconds: number): Promise<void> {
	if (seconds <= 0) {
		return Promise.resolve();
	}
	return new Promise((resolve) => {
		setTimeout(resolve, seconds * 1_000);
	});
}

function normalizeWaitFor(waitFor: string | CliWaitFor | undefined): CliWaitFor | undefined {
	if (waitFor === undefined) return undefined;
	if (typeof waitFor === "string") {
		return { text: waitFor };
	}
	return waitFor;
}

function resolveDefaultShell(): string {
	const envShell = process.env.SHELL?.trim();
	if (envShell) return envShell;
	return process.platform === "darwin" ? "/bin/zsh" : "/bin/bash";
}

function buildSpawnEnv(term = "xterm-256color"): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env, TERM: term, COLORTERM: "truecolor" };
	delete env.CI;
	return env;
}

function buildPtyEnv(term = "xterm-256color"): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) {
			env[key] = value;
		}
	}
	env.TERM = term;
	env.COLORTERM = "truecolor";
	delete env.CI;
	return env;
}

let ptyAvailable: boolean | undefined;

export function isPtyAvailable(): boolean {
	if (ptyAvailable !== undefined) {
		return ptyAvailable;
	}

	try {
		const probe = pty.spawn("/bin/sh", ["-c", "exit 0"], {
			name: "xterm-256color",
			cols: 80,
			rows: 24,
			cwd: process.cwd(),
			env: buildPtyEnv(),
		});
		probe.kill();
		ptyAvailable = true;
	} catch {
		ptyAvailable = false;
	}

	return ptyAvailable;
}

export function resetPtyAvailabilityCache(assumeAvailable?: boolean): void {
	ptyAvailable = assumeAvailable ? true : undefined;
}

abstract class BaseCliDriver implements CliDriver {
	protected readonly logger?: Logger;
	protected readonly variableContext?: VariableContext;
	protected readonly runtimeContext?: RuntimeContext;
	protected readonly logSecrets: boolean;
	protected readonly terminalStyle: TerminalStyleOptions;
	protected readonly onOutput?: (data: string) => void;
	protected readonly onInput?: (data: string) => void;
	protected readonly defaultTimeout: number;
	protected readonly defaultInputPause: number;
	protected readonly shell: string;
	protected currentCwd: string;
	private readonly backgroundProcesses: CliProcessHandle[] = [];

	constructor(options: CliDriverOptions = {}) {
		this.logger = options.logger;
		this.variableContext = options.variableContext;
		this.runtimeContext = options.runtimeContext;
		this.logSecrets = options.logSecrets ?? false;
		this.currentCwd = options.initialCwd ?? process.cwd();
		this.terminalStyle = {
			colors: options.terminalStyle?.colors ?? true,
			commandEcho: options.terminalStyle?.commandEcho ?? "print",
			typeDelay: options.terminalStyle?.typeDelay ?? 35,
			prompt: options.terminalStyle?.prompt ?? "$ ",
		};
		this.onOutput = options.onOutput;
		this.onInput = options.onInput;
		this.defaultTimeout = options.defaultTimeout ?? options.timeout ?? 30_000;
		this.defaultInputPause = options.defaultInputPause ?? 0;
		this.shell = options.shell ?? resolveDefaultShell();
	}

	getCurrentCwd(): string {
		return this.currentCwd;
	}

	cleanupBackgroundProcesses(): void {
		for (const processHandle of [...this.backgroundProcesses]) {
			try {
				processHandle.kill();
			} catch {
				// Best-effort cleanup at demo end.
			}
		}
		this.backgroundProcesses.length = 0;
	}

	protected trackBackgroundProcess(processHandle: CliProcessHandle): void {
		this.backgroundProcesses.push(processHandle);
	}

	protected untrackBackgroundProcess(processHandle: CliProcessHandle): void {
		const index = this.backgroundProcesses.indexOf(processHandle);
		if (index !== -1) {
			this.backgroundProcesses.splice(index, 1);
		}
	}

	protected resolveStepCwd(step: ExecutableCliStep): string {
		return step.cwd ?? this.currentCwd;
	}

	protected createCwdTrackingFile(): string {
		return path.join(os.tmpdir(), `recordly-cwd-${process.pid}-${randomUUID()}.txt`);
	}

	protected updateCwdFromFile(cwdFile: string): void {
		try {
			if (!fs.existsSync(cwdFile)) {
				return;
			}
			const next = fs.readFileSync(cwdFile, "utf8").trim();
			if (next) {
				this.currentCwd = next;
			}
			fs.unlinkSync(cwdFile);
		} catch {
			// Best-effort cwd tracking — ignore read/delete failures.
		}
	}

	protected cleanupCwdFile(cwdFile: string): void {
		try {
			if (fs.existsSync(cwdFile)) {
				fs.unlinkSync(cwdFile);
			}
		} catch {
			// Best-effort cleanup of temp cwd file.
		}
	}

	protected publishDemoCwd(): void {
		this.runtimeContext?.set("DEMO_CWD", this.currentCwd);
	}

	protected abstract createProcess(command: string, cwd: string): CliProcessHandle;

	protected redactionContext(): VariableContext | undefined {
		if (!this.variableContext) {
			return undefined;
		}
		return this.runtimeContext
			? this.runtimeContext.mergeWith(this.variableContext)
			: this.variableContext;
	}

	/** Write to terminal recording / logs — not the waitFor/capture buffer. */
	protected emitTerminal(chunk: string, recordInBuffer = false, outputBuffer?: string[]): void {
		if (recordInBuffer && outputBuffer) {
			outputBuffer.push(chunk);
		}
		this.onOutput?.(chunk);

		const redactionCtx = this.redactionContext();
		if (this.logger && redactionCtx) {
			const safe = redactValue(chunk, redactionCtx, this.logSecrets);
			if (safe.trim()) {
				this.logger.debug(safe.trimEnd());
			}
		}
	}

	async execute(step: ExecutableCliStep, stepLabel?: string): Promise<CliDriverResult> {
		const label = stepLabel ?? step.command;
		this.logger?.debug(`CLI start: ${label}`);

		const outputBuffer: string[] = [];
		let exitCode: number | null = null;
		let exited = false;

		const redactionCtx = this.redactionContext();
		await emitCommandLine(step.command, (chunk) => this.emitTerminal(chunk), {
			...this.terminalStyle,
			colors: step.colors ?? this.terminalStyle.colors,
			commandEcho: step.commandEcho ?? this.terminalStyle.commandEcho,
			typeDelay: step.typeDelay ?? this.terminalStyle.typeDelay,
			...(redactionCtx
				? { redact: (value: string) => redactSecrets(value, redactionCtx, this.logSecrets) }
				: {}),
			logSecrets: this.logSecrets,
		});

		const stepTimeout = step.timeout ?? this.defaultTimeout;
		const maxInputWaitTimeout = (step.inputs ?? []).reduce((max, input) => {
			const wait = normalizeWaitFor(input.waitFor);
			return Math.max(max, wait?.timeout ?? 0);
		}, 0);
		const executionTimeout = Math.max(
			stepTimeout,
			step.waitFor?.timeout ?? 0,
			maxInputWaitTimeout,
		);

		const stepCwd = this.resolveStepCwd(step);
		const cwdFile = this.createCwdTrackingFile();
		const wrappedCommand = wrapCommandWithCwd(step.command, stepCwd, cwdFile);

		const processHandle = this.createProcess(wrappedCommand, stepCwd);

		processHandle.onOutput((data) => {
			outputBuffer.push(data);
			this.emitTerminal(data, false);
		});

		const exitPromise = new Promise<number | null>((resolve) => {
			processHandle.onExit((code) => {
				exited = true;
				exitCode = code;
				this.untrackBackgroundProcess(processHandle);
				resolve(exitCode);
			});
		});

		try {
			if (step.inputs?.length) {
				if (step.waitFor) {
					await this.waitForOutput(
						outputBuffer,
						step.waitFor,
						() => exited,
						stepTimeout,
						0,
					);
				}

				let inputSearchOffset = 0;
				for (const input of step.inputs) {
					const inputWait = normalizeWaitFor(input.waitFor);
					if (inputWait) {
						await this.waitForOutput(
							outputBuffer,
							inputWait,
							() => exited,
							stepTimeout,
							inputSearchOffset,
						);
					}

					const pauseSeconds = input.pause ?? this.defaultInputPause;
					if (pauseSeconds > 0) {
						await sleepSeconds(pauseSeconds);
					}

					const payload =
						input.value.endsWith("\n") || input.value.endsWith("\r")
							? input.value
							: `${input.value}\n`;

					if (input.secret) {
						this.logger?.debug("Sending secret input");
					} else {
						this.logger?.logValue("Input", input.value);
					}

					inputSearchOffset = outputBuffer.join("").length;
					processHandle.write(payload);
					this.onInput?.(payload);
				}
			} else if (step.waitFor) {
				await this.waitForOutput(outputBuffer, step.waitFor, () => exited, stepTimeout, 0);
			}

			if (step.background) {
				if (!exited) {
					this.trackBackgroundProcess(processHandle);
					exitCode = null;
					this.logger?.debug("CLI background step — continuing without waiting for exit");
				} else {
					exitCode = await exitPromise;
				}
			} else if (!exited) {
				const waitResult = await Promise.race([
					exitPromise.then((code) => ({ kind: "exit" as const, code })),
					sleepSeconds(executionTimeout / 1_000).then(() => ({
						kind: "timeout" as const,
					})),
				]);

				if (waitResult.kind === "timeout") {
					processHandle.kill();
					throw new Error(
						`CLI command timed out after ${executionTimeout}ms: ${step.command}`,
					);
				}
				exitCode = waitResult.code;
			} else {
				exitCode = await exitPromise;
			}

			const output = outputBuffer.join("");
			this.updateCwdFromFile(cwdFile);
			this.publishDemoCwd();
			const captures = this.extractCaptures(output, step.capture);

			if (step.highlights?.length) {
				await this.applyOutputHighlights(output, step.highlights);
			}

			for (const [name, value] of Object.entries(captures)) {
				const secret = step.capture?.[name]?.secret;
				if (secret) {
					this.logger?.debug(`Captured secret ${name}`);
				} else {
					this.logger?.logValue(`Captured ${name}`, value);
				}
			}

			this.logger?.debug(`CLI end: ${label}`);
			return { captures, output, exitCode };
		} catch (error) {
			if (!exited) {
				try {
					processHandle.kill();
				} catch {
					// Best-effort process cleanup on wait/timeout errors.
				}
			}
			throw error;
		} finally {
			this.cleanupCwdFile(cwdFile);
		}
	}

	private async applyOutputHighlights(
		output: string,
		highlights: TerminalHighlightSpec[],
	): Promise<void> {
		const active: TerminalHighlightSpec[] = [];

		for (const spec of highlights) {
			const pauseSeconds = spec.pause ?? 0;
			if (pauseSeconds > 0) {
				await sleepSeconds(pauseSeconds);
			}

			active.push({
				text: spec.text,
				line: spec.line,
				occurrence: spec.occurrence,
			});

			const refresh = buildHighlightRefresh(output, active);
			if (refresh) {
				this.emitTerminal(refresh);
			}
		}
	}

	private async waitForOutput(
		outputBuffer: string[],
		waitFor: CliWaitFor,
		hasExited: () => boolean,
		fallbackTimeout = this.defaultTimeout,
		searchFrom = 0,
	): Promise<void> {
		const timeout = waitFor.timeout ?? fallbackTimeout;
		const deadline = Date.now() + timeout;
		const matcher = this.buildMatcher(waitFor);
		const expected = waitFor.text ?? waitFor.regex ?? "condition";

		while (Date.now() < deadline) {
			const output = outputBuffer.join("").slice(searchFrom);
			if (matcher(output)) {
				return;
			}
			if (hasExited()) {
				// Allow trailing chunks around process exit to settle before failing fast.
				let prevLen = outputBuffer.length;
				for (let settle = 0; settle < 3; settle++) {
					await sleepSeconds(0.05);
					const settledOutput = outputBuffer.join("").slice(searchFrom);
					if (matcher(settledOutput)) {
						return;
					}
					if (outputBuffer.length === prevLen) {
						break;
					}
					prevLen = outputBuffer.length;
				}
				throw new Error(`Process exited before waitFor matched ${expected}`);
			}
			await sleepSeconds(0.05);
		}

		throw new Error(`waitFor timed out after ${timeout}ms waiting for ${expected}`);
	}

	private buildMatcher(waitFor: CliWaitFor): (output: string) => boolean {
		if (waitFor.text !== undefined) {
			const text = waitFor.text;
			return (output) => output.includes(text);
		}

		if (waitFor.regex !== undefined) {
			const regex = new RegExp(waitFor.regex);
			return (output) => regex.test(output);
		}

		throw new Error("waitFor requires text or regex");
	}

	private extractCaptures(
		output: string,
		captureConfig?: CliStep["capture"],
	): Record<string, string> {
		if (this.runtimeContext) {
			return this.runtimeContext.applyCaptures(output, captureConfig, this.logger);
		}

		return extractCapturesFromOutput(output, captureConfig, this.logger);
	}
}

export class NodePtyCliDriver extends BaseCliDriver {
	private readonly cols: number;
	private readonly rows: number;

	constructor(options: CliDriverOptions = {}) {
		super(options);
		this.cols = options.cols ?? 120;
		this.rows = options.rows ?? 35;
	}

	protected createProcess(command: string, cwd: string): CliProcessHandle {
		const term = "xterm-256color";
		const ptyProcess = pty.spawn(this.shell, ["-c", command], {
			name: term,
			cols: this.cols,
			rows: this.rows,
			cwd,
			env: buildPtyEnv(term),
		});

		return {
			write: (data) => ptyProcess.write(data),
			kill: () => ptyProcess.kill(),
			onOutput: (cb) => ptyProcess.onData(cb),
			onExit: (cb) => ptyProcess.onExit(({ exitCode }) => cb(exitCode ?? null)),
		};
	}
}

export class SpawnCliDriver extends BaseCliDriver {
	protected createProcess(command: string, cwd: string): CliProcessHandle {
		const useProcessGroup = process.platform !== "win32";
		const child = childSpawn(this.shell, ["-c", command], {
			cwd,
			env: buildSpawnEnv(),
			stdio: ["pipe", "pipe", "pipe"],
			detached: useProcessGroup,
		});

		return {
			write: (data) => {
				child.stdin?.write(data);
			},
			kill: () => {
				if (child.exitCode !== null || child.signalCode !== null) {
					return;
				}
				if (useProcessGroup && child.pid) {
					try {
						process.kill(-child.pid, "SIGTERM");
						return;
					} catch {
						// Fall back to direct child kill.
					}
				}
				child.kill();
			},
			onOutput: (cb) => {
				child.stdout?.on("data", (chunk: Buffer) => cb(chunk.toString()));
				child.stderr?.on("data", (chunk: Buffer) => cb(chunk.toString()));
			},
			onExit: (cb) => {
				child.on("close", (code) => cb(code));
			},
		};
	}
}

export function createCliDriver(options: CliDriverOptions = {}): CliDriver {
	if (!options.forceSpawnFallback && isPtyAvailable()) {
		return new NodePtyCliDriver(options);
	}
	return new SpawnCliDriver(options);
}
