import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type {
	DemoStudioLogEntry,
	DemoStudioProject,
	DemoStudioRunProgress,
	DemoStudioStep,
} from "../../src/shared/demoStudioTypes";
import { getFfmpegBinaryPath } from "../ipc/ffmpeg/binary";
import { type NativeVideoMetadataProbe, probeNativeVideoMetadata } from "../ipc/ffmpeg/metadata";
import { getRecordingsDirPath } from "../ipc/utils";
import {
	type CliDriver,
	type CliDriverOptions,
	createCliDriver,
	type ExecutableCliStep,
	isPtyAvailable,
	NodePtyCliDriver,
} from "./cliDriver";
import { type DemoProject, saveDemoProject } from "./demoProjectStore";
import { createLogger, type LogEntry, type Logger } from "./logger";
import { resolveChromiumExecutablePath } from "./playwrightManager";
import {
	type BuildDemoProjectInput,
	type BuildDemoProjectOptions,
	type BuildDemoProjectResult,
	buildRecordlyProjectFromDemo,
	type DemoProjectCursorTelemetryPoint,
	type DemoProjectNarrationInput,
	type DemoProjectSegmentInput,
} from "./projectBuilder";
import { RuntimeContext } from "./runtimeContext";
import {
	AUTH_STAGE_NAME,
	type CliStep,
	type DemoSettings,
	type DemoStep,
	type StageNarrationConfig,
	type StepNarrationConfig,
	type UiStep,
} from "./schema";
import { TerminalRecorder, type TerminalRecorderOptions } from "./terminalRecorder";
import { type CastToMp4Options, exportCastToMp4 } from "./terminalRenderer";
import { getKokoroStatus, type KokoroStatus } from "./tts/kokoro";
import { renderNarration } from "./tts/narrationAudio";
import type { NarrationAudioResult, TTSOptions } from "./tts/types";
import {
	type DemoCursorTelemetryPoint,
	PlaywrightUiDriver,
	type UiDriver,
	type UiDriverOptions,
} from "./uiDriver";
import {
	buildVariableContext,
	collectSecretValuesFromSteps,
	collectSecretVarNamesFromSteps,
	markSecretVariable,
	substituteDeep,
	type VariableContext,
} from "./variables";
import { filterDemoByStage, type ResolvedDemoConfig, resolveAuthPreambleStage } from "./yamlLoader";

const execFileAsync = promisify(execFile);

const DEFAULT_WIDTH = 1920;
const DEFAULT_HEIGHT = 1080;
const FFMPEG_SLICE_TIMEOUT_MS = 10 * 60 * 1000;
const FFMPEG_MAX_BUFFER_BYTES = 4 * 1024 * 1024;

export type DemoRunInput = DemoProject | DemoStudioProject | ResolvedDemoConfig;

export interface BlockStepEntry<TStep extends DemoStep = DemoStep> {
	step: TStep;
	globalIndex: number;
	stageIndex: number;
	stageName: string;
	isStageStart: boolean;
	stageNarration?: StageNarrationConfig;
}

export type SegmentBlock =
	| {
			kind: "ui";
			index: number;
			steps: BlockStepEntry<UiStep>[];
			startOffsetMs: number;
			endOffsetMs: number;
	  }
	| {
			kind: "cli";
			index: number;
			steps: BlockStepEntry<CliStep>[];
			castPath: string;
			mp4Path: string;
			startOffsetMs: number;
			endOffsetMs: number;
	  };

export interface OrchestratorDependencies {
	createUiDriver?: (options: UiDriverOptions) => UiDriver;
	createCliDriver?: (options: CliDriverOptions) => CliDriver;
	createTerminalRecorder?: (options: TerminalRecorderOptions) => TerminalRecorder;
	exportCastToMp4?: (castPath: string, options?: CastToMp4Options) => Promise<string | null>;
	getKokoroStatus?: () => KokoroStatus;
	renderNarration?: (script: string, options?: TTSOptions) => Promise<NarrationAudioResult>;
	buildRecordlyProjectFromDemo?: (
		input: BuildDemoProjectInput,
		signal?: AbortSignal,
	) => Promise<BuildDemoProjectResult>;
	saveDemoProject?: (
		project: DemoProject,
	) => Promise<{ project: DemoProject; warnings: string[] }>;
	getFfmpegBinaryPath?: () => Promise<string>;
	resolveChromiumExecutablePath?: () => Promise<string | null>;
	probeVideoMetadata?: (
		ffmpegPath: string,
		inputPath: string,
		signal?: AbortSignal,
	) => Promise<NativeVideoMetadataProbe>;
	sliceVideo?: (params: {
		ffmpegPath: string;
		inputPath: string;
		outputPath: string;
		startMs: number;
		durationMs: number;
		signal?: AbortSignal;
	}) => Promise<void>;
	getRecordingsDirPath?: () => Promise<string>;
	now?: () => number;
}

export interface RunDemoOptions {
	runId?: string;
	stageName?: string;
	vars?: Record<string, string>;
	env?: NodeJS.ProcessEnv;
	buildOptions?: BuildDemoProjectOptions;
	signal?: AbortSignal;
	silentLogs?: boolean;
	onProgress?: (progress: DemoStudioRunProgress) => void;
	onLog?: (entry: DemoStudioLogEntry) => void;
	deps?: OrchestratorDependencies;
}

export interface RunDemoResult {
	runId: string;
	recordlyProjectPath: string;
	videoPath: string;
	telemetryPath: string;
	projectId: string;
	totalDurationMs: number;
	segments: DemoProjectSegmentInput[];
	narrations: DemoProjectNarrationInput[];
	updatedProject?: DemoProject;
}

interface ExecutionStage {
	stageName: string;
	steps: DemoStep[];
	defaults?: Record<string, string>;
	narration?: StageNarrationConfig;
}

interface ExecutionPlan {
	title: string;
	projectDir: string;
	sourcePath?: string;
	demoWorkspaceId?: string;
	defaults: Record<string, string>;
	settings: DemoSettings;
	stages: ExecutionStage[];
	demoProject?: DemoProject;
}

interface StageSpan {
	stageIndex: number;
	startOffsetMs: number;
	endOffsetMs: number;
}

interface PendingNarration {
	id: string;
	kind: "stage" | "step";
	blockIndex: number;
	stageIndex: number;
	relativeOffsetMs: number;
	text: string;
	voice?: string;
	speed?: number;
}

interface SynthesizedNarration {
	pending: PendingNarration;
	rendered: NarrationAudioResult;
}

interface RawBlockMedia {
	block: SegmentBlock;
	rawVideoPath: string;
	rawDurationMs: number;
	rawCursorSamples?: DemoProjectCursorTelemetryPoint[];
	stageSpans: StageSpan[];
}

interface BlockSubRange {
	startOffsetMs: number;
	endOffsetMs: number;
	narrations: SynthesizedNarration[];
}

function createAbortError(message = "Demo run was canceled."): Error {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
}

function isAbortError(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.name === "AbortError" || error.message.toLowerCase().includes("abort"))
	);
}

function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw createAbortError();
	}
}

async function sleepSecondsAbortable(seconds: number, signal?: AbortSignal): Promise<void> {
	if (seconds <= 0) {
		return;
	}
	throwIfAborted(signal);
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, seconds * 1000);

		const onAbort = () => {
			clearTimeout(timer);
			reject(createAbortError());
		};

		if (signal) {
			signal.addEventListener("abort", onAbort, { once: true });
		}
	});
}

function isDemoProjectInput(input: DemoRunInput): input is DemoProject | DemoStudioProject {
	return "projectDir" in input && Array.isArray(input.stages);
}

function normalizeStep(step: DemoStep | DemoStudioStep): DemoStep {
	if (step.type === "cli") {
		return step as CliStep;
	}
	return step as UiStep;
}

export function resolveExecutionPlan(input: DemoRunInput, stageName?: string): ExecutionPlan {
	if (isDemoProjectInput(input)) {
		const authStage = input.stages.find(
			(stage) => stage.kind === "auth" || stage.name === AUTH_STAGE_NAME,
		);
		const regularStages = input.stages.filter((stage) => stage !== authStage);

		let selectedStages: typeof input.stages;
		if (stageName) {
			const normalized = stageName.replace(/\.ya?ml$/i, "");
			const match = input.stages.find(
				(stage) =>
					stage.name === stageName || stage.name === normalized || stage.id === stageName,
			);
			if (!match) {
				const available = input.stages.map((s) => s.name).join(", ") || "(none)";
				throw new Error(`Stage "${stageName}" not found. Available stages: ${available}`);
			}
			const needsAuth = match.requiresAuth && authStage && authStage !== match;
			selectedStages = needsAuth ? [authStage, match] : [match];
		} else {
			const nonEmptyRegularStages = regularStages.filter((stage) => stage.steps.length > 0);
			const firstAuthIndex = nonEmptyRegularStages.findIndex((stage) => stage.requiresAuth);
			selectedStages =
				firstAuthIndex !== -1 && authStage && authStage.steps.length > 0
					? [
							...nonEmptyRegularStages.slice(0, firstAuthIndex),
							authStage,
							...nonEmptyRegularStages.slice(firstAuthIndex),
						]
					: nonEmptyRegularStages;
		}

		const mergedDefaults: Record<string, string> = {};
		for (const stage of selectedStages) {
			if (stage.defaults) {
				Object.assign(mergedDefaults, stage.defaults);
			}
		}
		if (input.defaults) {
			Object.assign(mergedDefaults, input.defaults);
		}

		return {
			title: input.name,
			projectDir: input.projectDir,
			sourcePath: input.manifestPath,
			demoWorkspaceId: input.id,
			defaults: mergedDefaults,
			settings: input.settings ?? input.replaySettings ?? {},
			stages: selectedStages.map((stage) => ({
				stageName: stage.name,
				steps: stage.steps.map(normalizeStep),
				defaults: stage.defaults,
				narration: stage.narration,
			})),
			demoProject: input as DemoProject,
		};
	}

	const filtered = stageName ? filterDemoByStage(input, stageName) : input;
	let stages: ExecutionStage[] =
		filtered.stages.length > 0
			? filtered.stages.map((stage) => ({
					stageName: stage.stageName,
					steps: stage.steps,
					defaults: stage.defaults,
					narration: stage.narration,
				}))
			: [
					{
						stageName: filtered.name,
						steps: filtered.steps,
						defaults: filtered.defaults,
						narration: filtered.narration,
					},
				];
	let defaults = filtered.defaults ?? {};

	if (
		!stageName &&
		!stages.some((stage) => stage.stageName === AUTH_STAGE_NAME) &&
		filtered.stages.some((stage) => stage.requiresAuth)
	) {
		const firstAuthIndex = filtered.stages.findIndex((stage) => stage.requiresAuth);
		const authStage = resolveAuthPreambleStage(filtered, path.dirname(filtered.sourcePath));
		if (authStage && authStage.steps.length > 0 && firstAuthIndex !== -1) {
			const authExecutionStage: ExecutionStage = {
				stageName: authStage.stageName,
				steps: authStage.steps,
				defaults: authStage.defaults,
				narration: authStage.narration,
			};
			stages = [
				...stages.slice(0, firstAuthIndex),
				authExecutionStage,
				...stages.slice(firstAuthIndex),
			];
			if (authStage.defaults) {
				defaults = { ...authStage.defaults, ...defaults };
			}
		}
	}

	return {
		title: filtered.name,
		projectDir: path.dirname(filtered.sourcePath),
		sourcePath: filtered.sourcePath,
		defaults,
		settings: filtered.settings ?? {},
		stages,
	};
}

export function splitIntoSegmentBlocks(stages: ExecutionStage[]): SegmentBlock[] {
	const blocks: SegmentBlock[] = [];
	let globalIndex = 0;

	for (let stageIndex = 0; stageIndex < stages.length; stageIndex++) {
		const stage = stages[stageIndex];
		for (let localIndex = 0; localIndex < stage.steps.length; localIndex++) {
			const step = stage.steps[localIndex];
			const isStageStart = localIndex === 0;
			const entryBase = {
				globalIndex,
				stageIndex,
				stageName: stage.stageName,
				isStageStart,
				...(isStageStart && stage.narration ? { stageNarration: stage.narration } : {}),
			};

			const prev = blocks[blocks.length - 1];
			if (step.type === "ui") {
				if (prev && prev.kind === "ui") {
					prev.steps.push({ ...entryBase, step });
				} else {
					blocks.push({
						kind: "ui",
						index: blocks.length,
						steps: [{ ...entryBase, step }],
						startOffsetMs: 0,
						endOffsetMs: 0,
					});
				}
			} else if (prev && prev.kind === "cli") {
				prev.steps.push({ ...entryBase, step });
			} else {
				blocks.push({
					kind: "cli",
					index: blocks.length,
					steps: [{ ...entryBase, step }],
					castPath: "",
					mp4Path: "",
					startOffsetMs: 0,
					endOffsetMs: 0,
				});
			}

			globalIndex += 1;
		}
	}

	return blocks;
}

export function sliceCursorSamplesForRange(
	samples: DemoCursorTelemetryPoint[],
	startOffsetMs: number,
	endOffsetMs: number,
): DemoProjectCursorTelemetryPoint[] {
	const rangeDurationMs = Math.max(0, Math.round(endOffsetMs - startOffsetMs));
	return samples
		.filter((sample) => sample.timeMs >= startOffsetMs && sample.timeMs <= endOffsetMs)
		.map((sample) => {
			const timeMs = Math.max(0, Math.round(sample.timeMs - startOffsetMs));
			const hoverEndMs =
				typeof sample.hoverEndMs === "number" && Number.isFinite(sample.hoverEndMs)
					? Math.max(
							timeMs,
							Math.min(
								rangeDurationMs,
								Math.round(sample.hoverEndMs - startOffsetMs),
							),
						)
					: undefined;
			return {
				...sample,
				interactionType:
					sample.interactionType === "manual-zoom" ? undefined : sample.interactionType,
				timeMs,
				...(hoverEndMs !== undefined ? { hoverEndMs } : {}),
			};
		});
}

function toProjectCursorSamples(
	samples: DemoCursorTelemetryPoint[],
): DemoProjectCursorTelemetryPoint[] {
	return samples.map((sample) => ({
		...sample,
		interactionType:
			sample.interactionType === "manual-zoom" ? undefined : sample.interactionType,
	}));
}

async function defaultSliceVideo(params: {
	ffmpegPath: string;
	inputPath: string;
	outputPath: string;
	startMs: number;
	durationMs: number;
	signal?: AbortSignal;
}): Promise<void> {
	const startSec = Math.max(0, params.startMs / 1000);
	const durationSec = Math.max(0.05, params.durationMs / 1000);

	await execFileAsync(
		params.ffmpegPath,
		[
			"-hide_banner",
			"-loglevel",
			"error",
			"-nostdin",
			"-y",
			"-ss",
			startSec.toFixed(3),
			"-i",
			params.inputPath,
			"-t",
			durationSec.toFixed(3),
			"-c:v",
			"libx264",
			"-preset",
			"fast",
			"-crf",
			"18",
			"-pix_fmt",
			"yuv420p",
			"-an",
			params.outputPath,
		],
		{
			signal: params.signal,
			timeout: FFMPEG_SLICE_TIMEOUT_MS,
			maxBuffer: FFMPEG_MAX_BUFFER_BYTES,
			windowsHide: true,
		},
	);
}

async function findBrowserVideoFile(driver: UiDriver, videoDir: string): Promise<string | null> {
	try {
		const page = driver.getPage();
		const video = typeof page.video === "function" ? page.video() : null;
		if (video) {
			return await video.path();
		}
	} catch {
		// Fall back to scanning videoDir below.
	}

	try {
		const entries = await fs.readdir(videoDir);
		const webm = entries.find((entry) => entry.endsWith(".webm"));
		return webm ? path.join(videoDir, webm) : null;
	} catch {
		return null;
	}
}

async function captureFailureScreenshot(
	driver: UiDriver | null,
	destinationDir: string,
	logger: Logger,
): Promise<string | null> {
	if (!driver) return null;
	try {
		const page = driver.getPage();
		if (typeof page.screenshot !== "function") return null;
		await fs.mkdir(destinationDir, { recursive: true });
		const screenshotPath = path.join(destinationDir, "failure-screenshot.png");
		await page.screenshot({ path: screenshotPath });
		logger.error(`Captured failure screenshot: ${screenshotPath}`);
		return screenshotPath;
	} catch {
		return null;
	}
}

function computeBlockSubRanges(
	stageSpans: StageSpan[],
	rawDurationMs: number,
	blockNarrations: SynthesizedNarration[],
): BlockSubRange[] {
	if (stageSpans.length <= 1 || blockNarrations.length === 0) {
		return [
			{
				startOffsetMs: 0,
				endOffsetMs: rawDurationMs,
				narrations: blockNarrations,
			},
		];
	}

	const narrationsByStage = new Map<number, SynthesizedNarration[]>();
	for (const item of blockNarrations) {
		const list = narrationsByStage.get(item.pending.stageIndex) ?? [];
		list.push(item);
		narrationsByStage.set(item.pending.stageIndex, list);
	}

	const ranges: BlockSubRange[] = [];
	let currentStartOffsetMs = 0;
	let currentNarrations: SynthesizedNarration[] = [];

	for (let i = 0; i < stageSpans.length; i++) {
		const span = stageSpans[i];
		const isLast = i === stageSpans.length - 1;
		const spanEndMs = isLast ? Math.max(span.endOffsetMs, rawDurationMs) : span.endOffsetMs;
		const stageItems = narrationsByStage.get(span.stageIndex) ?? [];
		currentNarrations.push(...stageItems);

		if (!isLast) {
			const maxEndInGroupMs = currentNarrations.reduce(
				(max, item) =>
					Math.max(
						max,
						Math.max(0, Math.round(item.pending.relativeOffsetMs)) +
							item.rendered.durationMs,
					),
				0,
			);
			if (maxEndInGroupMs > spanEndMs) {
				ranges.push({
					startOffsetMs: currentStartOffsetMs,
					endOffsetMs: spanEndMs,
					narrations: currentNarrations,
				});
				currentStartOffsetMs = spanEndMs;
				currentNarrations = [];
			}
		}
	}

	ranges.push({
		startOffsetMs: currentStartOffsetMs,
		endOffsetMs: Math.max(currentStartOffsetMs, rawDurationMs),
		narrations: currentNarrations,
	});

	return ranges;
}

export async function runDemo(
	input: DemoRunInput,
	options: RunDemoOptions = {},
): Promise<RunDemoResult> {
	const runId = options.runId ?? randomUUID();
	const deps = options.deps ?? {};
	const now = deps.now ?? (() => performance.now());
	const signal = options.signal;

	const emitProgress = (progress: Omit<DemoStudioRunProgress, "runId">): void => {
		options.onProgress?.({ runId, ...progress });
	};

	const emitLogEntry = (entry: LogEntry): void => {
		options.onLog?.({
			id: randomUUID(),
			timestamp: entry.timestamp,
			level: entry.level,
			message: entry.message,
		});
	};

	let plan: ExecutionPlan;
	try {
		throwIfAborted(signal);
		emitProgress({ status: "preparing", message: "Preparing demo configuration..." });
		plan = resolveExecutionPlan(input, options.stageName);
	} catch (error) {
		if (isAbortError(error)) {
			emitProgress({ status: "canceled", message: "Demo run canceled." });
			throw error;
		}
		const message = error instanceof Error ? error.message : String(error);
		emitProgress({ status: "failed", message: "Failed to prepare demo.", error: message });
		throw error;
	}

	const allSteps = plan.stages.flatMap((stage) => stage.steps);
	if (allSteps.length === 0) {
		const error = new Error("Demo has no steps to run.");
		emitProgress({ status: "failed", message: error.message, error: error.message });
		throw error;
	}

	const secretVarNames = collectSecretVarNamesFromSteps(allSteps);
	const secretValues = collectSecretValuesFromSteps(allSteps);
	const variableContext: VariableContext = buildVariableContext({
		cliVars: options.vars ?? {},
		defaults: plan.defaults,
		secretVars: secretVarNames,
		secretValues,
		env: options.env,
	});
	for (const secretName of secretVarNames) {
		markSecretVariable(variableContext, secretName);
	}

	const runtimeContext = new RuntimeContext();
	const resolvedSettings = substituteDeep(plan.settings, variableContext);
	const logger = createLogger(variableContext, {
		logSecrets: resolvedSettings.logSecrets ?? false,
		onEntry: emitLogEntry,
		silent: options.silentLogs ?? false,
	});

	const blocks = splitIntoSegmentBlocks(plan.stages);
	const totalSteps = allSteps.length;
	const uiBlocks = blocks.filter(
		(block): block is Extract<SegmentBlock, { kind: "ui" }> => block.kind === "ui",
	);
	const cliBlocks = blocks.filter(
		(block): block is Extract<SegmentBlock, { kind: "cli" }> => block.kind === "cli",
	);
	const lastUiBlockIndex = uiBlocks.length > 0 ? uiBlocks[uiBlocks.length - 1].index : -1;

	const workDir = await fs.mkdtemp(path.join(os.tmpdir(), `recordly-demo-run-${runId}-`));
	const browserVideoDir = path.join(workDir, "browser-video");
	await fs.mkdir(browserVideoDir, { recursive: true });

	let narrationDir: string | null = null;
	const createdNarrationFiles: string[] = [];

	const runtime: {
		uiDriver: UiDriver | null;
		cliDriver: CliDriver | null;
		activeRecorder: TerminalRecorder | null;
		browserRecordingOriginMs: number;
		browserWebmPath: string | null;
		browserVideoPromise: Promise<string | null> | null;
		allCursorSamples: DemoCursorTelemetryPoint[];
	} = {
		uiDriver: null,
		cliDriver: null,
		activeRecorder: null,
		browserRecordingOriginMs: 0,
		browserWebmPath: null,
		browserVideoPromise: null,
		allCursorSamples: [],
	};

	const closeUiDriverIfOpen = async (): Promise<void> => {
		if (!runtime.uiDriver) return;
		const driverToClose = runtime.uiDriver;
		runtime.uiDriver = null;
		runtime.allCursorSamples = driverToClose.getTelemetrySamples();
		const pendingVideoPath = findBrowserVideoFile(driverToClose, browserVideoDir);
		await driverToClose.close().catch(() => undefined);
		runtime.browserWebmPath = (await pendingVideoPath) ?? runtime.browserWebmPath;
		if (!runtime.browserWebmPath) {
			const entries = await fs.readdir(browserVideoDir).catch(() => []);
			const webm = entries.find((entry) => entry.endsWith(".webm"));
			if (webm) {
				runtime.browserWebmPath = path.join(browserVideoDir, webm);
			}
		}
	};

	try {
		throwIfAborted(signal);

		const width = resolvedSettings.browser?.width ?? DEFAULT_WIDTH;
		const height = resolvedSettings.browser?.height ?? DEFAULT_HEIGHT;
		const shouldRecordBrowser = resolvedSettings.recording?.browser !== false;
		const defaultPause = resolvedSettings.defaultPause ?? 0;

		const ensureUiDriverLaunched = async (): Promise<UiDriver> => {
			if (runtime.uiDriver) return runtime.uiDriver;
			const createUi =
				deps.createUiDriver ?? ((opts: UiDriverOptions) => new PlaywrightUiDriver(opts));
			const driver = createUi({
				browserSettings: resolvedSettings.browser,
				logger,
				now,
			});
			await driver.launch(
				shouldRecordBrowser
					? { recordVideo: { dir: browserVideoDir, size: { width, height } } }
					: {},
			);
			const recordedStartMs = driver.getRecordingStartedAtMs();
			runtime.browserRecordingOriginMs = recordedStartMs ?? now();
			if (recordedStartMs === null) {
				driver.startTelemetry(runtime.browserRecordingOriginMs);
			}
			runtime.uiDriver = driver;
			if (shouldRecordBrowser) {
				runtime.browserVideoPromise = findBrowserVideoFile(driver, browserVideoDir);
			}
			return driver;
		};

		const ensureCliDriver = (): CliDriver => {
			if (runtime.cliDriver) return runtime.cliDriver;
			const terminal = resolvedSettings.terminal ?? {};
			const createCli =
				deps.createCliDriver ??
				((opts: CliDriverOptions) =>
					isPtyAvailable() ? new NodePtyCliDriver(opts) : createCliDriver(opts));
			const created = createCli({
				cols: terminal.cols ?? 120,
				rows: terminal.rows ?? 35,
				logger,
				variableContext,
				runtimeContext,
				logSecrets: resolvedSettings.logSecrets ?? false,
				terminalStyle: {
					colors: terminal.colors ?? true,
					commandEcho: terminal.commandEcho ?? "print",
					typeDelay: terminal.typeDelay ?? 35,
					prompt: terminal.prompt ?? "$ ",
				},
				defaultTimeout: terminal.timeout,
				initialCwd: terminal.cwd,
				onOutput: (chunk) => runtime.activeRecorder?.writeOutput(chunk),
				onInput: (chunk) => runtime.activeRecorder?.writeInput(chunk),
			});
			runtime.cliDriver = created;
			return created;
		};

		const pendingNarrations: PendingNarration[] = [];
		const stageSpansByBlock = new Map<number, StageSpan[]>();

		for (const block of blocks) {
			throwIfAborted(signal);

			if (block.kind === "ui") {
				const driver = await ensureUiDriverLaunched();
				block.startOffsetMs = Math.max(
					0,
					Math.round(now() - runtime.browserRecordingOriginMs),
				);

				let inHoverPauseChain = false;
				const stageSpans: StageSpan[] = [];

				for (const entry of block.steps) {
					throwIfAborted(signal);
					emitProgress({
						status: "running",
						stepIndex: entry.globalIndex,
						totalSteps,
						stageName: entry.stageName,
						message: `Running step ${entry.globalIndex + 1}/${totalSteps}: UI ${entry.step.action}`,
					});

					const stepStartMs = now();
					const stepRelOffsetMs = Math.max(
						0,
						Math.round(
							stepStartMs - runtime.browserRecordingOriginMs - block.startOffsetMs,
						),
					);
					const prevSpan = stageSpans[stageSpans.length - 1];
					if (!prevSpan || prevSpan.stageIndex !== entry.stageIndex) {
						if (prevSpan) {
							prevSpan.endOffsetMs = Math.max(
								prevSpan.startOffsetMs,
								stepRelOffsetMs,
							);
						}
						stageSpans.push({
							stageIndex: entry.stageIndex,
							startOffsetMs: stepRelOffsetMs,
							endOffsetMs: stepRelOffsetMs,
						});
					}

					const mergedCtx = runtimeContext.mergeWith(variableContext);

					if (entry.isStageStart && entry.stageNarration?.text.trim()) {
						pendingNarrations.push({
							id: `narration-stage-${entry.stageIndex}-${randomUUID().slice(0, 8)}`,
							kind: "stage",
							blockIndex: block.index,
							stageIndex: entry.stageIndex,
							relativeOffsetMs: stepRelOffsetMs,
							text: substituteDeep(entry.stageNarration.text, mergedCtx),
							voice: entry.stageNarration.voice,
							speed: entry.stageNarration.speed,
						});
					}

					const resolvedStep = substituteDeep(entry.step, mergedCtx);
					const stepNarration: StepNarrationConfig | undefined = resolvedStep.narration;

					if (stepNarration?.text.trim() && stepNarration.timing !== "after_action") {
						pendingNarrations.push({
							id: `narration-step-${entry.globalIndex}-${randomUUID().slice(0, 8)}`,
							kind: "step",
							blockIndex: block.index,
							stageIndex: entry.stageIndex,
							relativeOffsetMs: stepRelOffsetMs,
							text: stepNarration.text,
							voice: stepNarration.voice,
							speed: stepNarration.speed,
						});
					}

					try {
						await driver.execute(
							resolvedStep,
							`Step ${entry.globalIndex + 1}: ${resolvedStep.action}`,
						);
					} catch (error) {
						await captureFailureScreenshot(driver, plan.projectDir, logger);
						throw error;
					}

					const actionEndMs = now();
					if (stepNarration?.text.trim() && stepNarration.timing === "after_action") {
						pendingNarrations.push({
							id: `narration-step-${entry.globalIndex}-${randomUUID().slice(0, 8)}`,
							kind: "step",
							blockIndex: block.index,
							stageIndex: entry.stageIndex,
							relativeOffsetMs: Math.max(
								0,
								Math.round(
									actionEndMs -
										runtime.browserRecordingOriginMs -
										block.startOffsetMs,
								),
							),
							text: stepNarration.text,
							voice: stepNarration.voice,
							speed: stepNarration.speed,
						});
					}

					if (resolvedStep.action === "hover") {
						inHoverPauseChain = true;
					} else if (resolvedStep.action !== "pause") {
						inHoverPauseChain = false;
					}

					const pauseSeconds = resolvedStep.pause ?? defaultPause;
					if (pauseSeconds > 0) {
						await sleepSecondsAbortable(pauseSeconds, signal);
						if (inHoverPauseChain) {
							driver.extendLastHoverBy?.(pauseSeconds * 1000);
						}
					}
				}

				block.endOffsetMs = Math.max(
					block.startOffsetMs,
					Math.round(now() - runtime.browserRecordingOriginMs),
				);
				if (stageSpans.length > 0) {
					const lastSpan = stageSpans[stageSpans.length - 1];
					lastSpan.endOffsetMs = Math.max(
						lastSpan.startOffsetMs,
						block.endOffsetMs - block.startOffsetMs,
					);
				}
				stageSpansByBlock.set(block.index, stageSpans);

				if (block.index === lastUiBlockIndex) {
					await closeUiDriverIfOpen();
				}
			} else {
				const driver = ensureCliDriver();
				const castFilename = `terminal-seg-${block.index}.cast`;
				block.castPath = path.join(workDir, castFilename);
				block.mp4Path = path.join(workDir, `terminal-seg-${block.index}.mp4`);

				const terminal = resolvedSettings.terminal ?? {};
				const createRecorder =
					deps.createTerminalRecorder ??
					((opts: TerminalRecorderOptions) => new TerminalRecorder(opts));
				const recorder = createRecorder({
					outputDir: workDir,
					filename: castFilename,
					cols: terminal.cols ?? 120,
					rows: terminal.rows ?? 35,
					exportMp4: false,
				});

				runtime.activeRecorder = recorder;
				await recorder.start();
				const cliBlockStartMs = now();
				block.startOffsetMs = 0;
				const stageSpans: StageSpan[] = [];

				try {
					for (const entry of block.steps) {
						throwIfAborted(signal);
						emitProgress({
							status: "running",
							stepIndex: entry.globalIndex,
							totalSteps,
							stageName: entry.stageName,
							message: `Running step ${entry.globalIndex + 1}/${totalSteps}: CLI`,
						});

						const stepStartMs = now();
						const stepRelOffsetMs = Math.max(
							0,
							Math.round(stepStartMs - cliBlockStartMs),
						);
						const prevSpan = stageSpans[stageSpans.length - 1];
						if (!prevSpan || prevSpan.stageIndex !== entry.stageIndex) {
							if (prevSpan) {
								prevSpan.endOffsetMs = Math.max(
									prevSpan.startOffsetMs,
									stepRelOffsetMs,
								);
							}
							stageSpans.push({
								stageIndex: entry.stageIndex,
								startOffsetMs: stepRelOffsetMs,
								endOffsetMs: stepRelOffsetMs,
							});
						}

						const mergedCtx = runtimeContext.mergeWith(variableContext);

						if (entry.isStageStart && entry.stageNarration?.text.trim()) {
							pendingNarrations.push({
								id: `narration-stage-${entry.stageIndex}-${randomUUID().slice(0, 8)}`,
								kind: "stage",
								blockIndex: block.index,
								stageIndex: entry.stageIndex,
								relativeOffsetMs: stepRelOffsetMs,
								text: substituteDeep(entry.stageNarration.text, mergedCtx),
								voice: entry.stageNarration.voice,
								speed: entry.stageNarration.speed,
							});
						}

						const resolvedStep = substituteDeep(
							entry.step,
							mergedCtx,
						) as ExecutableCliStep;
						const stepNarration: StepNarrationConfig | undefined =
							resolvedStep.narration;

						if (stepNarration?.text.trim() && stepNarration.timing !== "after_action") {
							pendingNarrations.push({
								id: `narration-step-${entry.globalIndex}-${randomUUID().slice(0, 8)}`,
								kind: "step",
								blockIndex: block.index,
								stageIndex: entry.stageIndex,
								relativeOffsetMs: stepRelOffsetMs,
								text: stepNarration.text,
								voice: stepNarration.voice,
								speed: stepNarration.speed,
							});
						}

						const result = await driver.execute(
							resolvedStep,
							`Step ${entry.globalIndex + 1}: ${resolvedStep.command}`,
						);

						const allowFailure =
							resolvedStep.allowFailure ?? terminal.allowFailure ?? false;
						if (
							!resolvedStep.background &&
							result.exitCode !== null &&
							result.exitCode !== 0 &&
							!allowFailure
						) {
							throw new Error(
								`CLI step ${entry.globalIndex + 1} failed with exit code ${result.exitCode}: ${resolvedStep.command}`,
							);
						}

						const actionEndMs = now();
						if (stepNarration?.text.trim() && stepNarration.timing === "after_action") {
							pendingNarrations.push({
								id: `narration-step-${entry.globalIndex}-${randomUUID().slice(0, 8)}`,
								kind: "step",
								blockIndex: block.index,
								stageIndex: entry.stageIndex,
								relativeOffsetMs: Math.max(
									0,
									Math.round(actionEndMs - cliBlockStartMs),
								),
								text: stepNarration.text,
								voice: stepNarration.voice,
								speed: stepNarration.speed,
							});
						}

						const pauseSeconds = resolvedStep.pause ?? defaultPause;
						if (pauseSeconds > 0) {
							await sleepSecondsAbortable(pauseSeconds, signal);
						}
					}
				} finally {
					await recorder.stop();
					runtime.activeRecorder = null;
				}

				block.endOffsetMs = Math.max(0, Math.round(now() - cliBlockStartMs));
				if (stageSpans.length > 0) {
					const lastSpan = stageSpans[stageSpans.length - 1];
					lastSpan.endOffsetMs = Math.max(lastSpan.startOffsetMs, block.endOffsetMs);
				}
				stageSpansByBlock.set(block.index, stageSpans);
				await recorder.finalize();
			}
		}

		await closeUiDriverIfOpen();
		if (!runtime.browserWebmPath && runtime.browserVideoPromise) {
			runtime.browserWebmPath = await runtime.browserVideoPromise.catch(() => null);
		}

		throwIfAborted(signal);

		const getFfmpeg = deps.getFfmpegBinaryPath ?? getFfmpegBinaryPath;
		const ffmpegPath = await getFfmpeg();

		if (cliBlocks.length > 0) {
			emitProgress({
				status: "rendering-terminal",
				totalSteps,
				message: `Rendering ${cliBlocks.length} terminal video segment(s)...`,
			});

			const resolveChromium =
				deps.resolveChromiumExecutablePath ?? resolveChromiumExecutablePath;
			const renderCast = deps.exportCastToMp4 ?? exportCastToMp4;
			const chromiumPath = (await resolveChromium()) ?? undefined;
			const terminalSettings = resolvedSettings.terminal ?? {};

			for (const cliBlock of cliBlocks) {
				throwIfAborted(signal);
				const renderedPath = await renderCast(cliBlock.castPath, {
					width,
					height,
					backgroundColor: terminalSettings.backgroundColor,
					foregroundColor: terminalSettings.foregroundColor,
					wordWrap: terminalSettings.wordWrap,
					outputPath: cliBlock.mp4Path,
					executablePath: chromiumPath,
					onProgress: (msg) => logger.info(msg),
				});
				if (!renderedPath) {
					throw new Error(
						`Failed to render terminal video segment for ${path.basename(cliBlock.castPath)}.`,
					);
				}
				cliBlock.mp4Path = renderedPath;
			}
		}

		throwIfAborted(signal);

		const probeMeta = deps.probeVideoMetadata ?? probeNativeVideoMetadata;
		const sliceVideoFn = deps.sliceVideo ?? defaultSliceVideo;

		const rawBlocks: RawBlockMedia[] = [];

		for (const block of blocks) {
			throwIfAborted(signal);
			const stageSpans = stageSpansByBlock.get(block.index) ?? [];
			if (block.kind === "ui") {
				if (!runtime.browserWebmPath) {
					throw new Error("Browser recording file (browser.webm) was not produced.");
				}

				let segmentVideoPath = runtime.browserWebmPath;
				let blockCursorSamples = toProjectCursorSamples(runtime.allCursorSamples);

				if (uiBlocks.length > 1) {
					const slicedPath = path.join(workDir, `browser-seg-${block.index}.mp4`);
					const sliceDurationMs = Math.max(50, block.endOffsetMs - block.startOffsetMs);
					await sliceVideoFn({
						ffmpegPath,
						inputPath: runtime.browserWebmPath,
						outputPath: slicedPath,
						startMs: block.startOffsetMs,
						durationMs: sliceDurationMs,
						signal,
					});
					segmentVideoPath = slicedPath;
					blockCursorSamples = sliceCursorSamplesForRange(
						runtime.allCursorSamples,
						block.startOffsetMs,
						block.endOffsetMs,
					);
				}

				const meta = await probeMeta(ffmpegPath, segmentVideoPath, signal);
				const durationMs = Math.max(
					1,
					Math.round(meta.duration * 1000) ||
						block.endOffsetMs - block.startOffsetMs ||
						1,
				);

				rawBlocks.push({
					block,
					rawVideoPath: segmentVideoPath,
					rawDurationMs: durationMs,
					rawCursorSamples: blockCursorSamples,
					stageSpans,
				});
			} else {
				const meta = await probeMeta(ffmpegPath, block.mp4Path, signal);
				const durationMs = Math.max(
					1,
					Math.round(meta.duration * 1000) || block.endOffsetMs || 1,
				);

				rawBlocks.push({
					block,
					rawVideoPath: block.mp4Path,
					rawDurationMs: durationMs,
					stageSpans,
				});
			}
		}

		throwIfAborted(signal);

		const synthesizedByBlock = new Map<number, SynthesizedNarration[]>();
		if (pendingNarrations.length > 0) {
			const kokoroStatusFn = deps.getKokoroStatus ?? getKokoroStatus;
			const kokoroStatus = kokoroStatusFn();

			if (!kokoroStatus.ready) {
				logger.warn(
					`Skipping ${pendingNarrations.length} narration(s) because Kokoro TTS is not installed/ready.`,
				);
			} else {
				emitProgress({
					status: "synthesizing-tts",
					totalSteps,
					message: `Synthesizing ${pendingNarrations.length} narration clip(s)...`,
				});

				const getRecDir = deps.getRecordingsDirPath ?? getRecordingsDirPath;
				const recordingsDir = await getRecDir();
				narrationDir = path.join(recordingsDir, ".recordly-media", "narrations", runId);
				await fs.mkdir(narrationDir, { recursive: true });

				const synthesize = deps.renderNarration ?? renderNarration;

				for (let index = 0; index < pendingNarrations.length; index++) {
					throwIfAborted(signal);
					const item = pendingNarrations[index];
					const audioPath = path.join(narrationDir, `narration-${index + 1}.wav`);
					const rendered = await synthesize(item.text, {
						voice: item.voice,
						speed: item.speed,
						outputPath: audioPath,
					});
					createdNarrationFiles.push(rendered.path);
					const blockList = synthesizedByBlock.get(item.blockIndex) ?? [];
					blockList.push({ pending: item, rendered });
					synthesizedByBlock.set(item.blockIndex, blockList);
				}
			}
		}

		throwIfAborted(signal);

		const segments: DemoProjectSegmentInput[] = [];
		const narrations: DemoProjectNarrationInput[] = [];
		let timelineCursorMs = 0;

		for (const rawBlock of rawBlocks) {
			throwIfAborted(signal);
			const blockNarrations = synthesizedByBlock.get(rawBlock.block.index) ?? [];
			const subRanges = computeBlockSubRanges(
				rawBlock.stageSpans,
				rawBlock.rawDurationMs,
				blockNarrations,
			);

			if (subRanges.length === 1) {
				const group = subRanges[0];
				const maxNarrationEndMs = group.narrations.reduce(
					(max, item) =>
						Math.max(
							max,
							Math.max(0, Math.round(item.pending.relativeOffsetMs)) +
								item.rendered.durationMs,
						),
					0,
				);
				const paddedDurationMs = Math.max(rawBlock.rawDurationMs, maxNarrationEndMs);
				const segmentKind = rawBlock.block.kind === "ui" ? "browser" : "terminal";
				const segmentId = `segment-${segmentKind}-${rawBlock.block.index}`;

				segments.push({
					id: segmentId,
					kind: segmentKind,
					videoPath: rawBlock.rawVideoPath,
					durationMs: paddedDurationMs,
					...(rawBlock.rawCursorSamples
						? { cursorSamples: rawBlock.rawCursorSamples }
						: {}),
				});

				for (const item of group.narrations) {
					const clampedOffset = Math.min(
						Math.max(0, Math.round(item.pending.relativeOffsetMs)),
						paddedDurationMs,
					);
					narrations.push({
						id: item.pending.id,
						startMs: timelineCursorMs + clampedOffset,
						durationMs: item.rendered.durationMs,
						audioPath: item.rendered.path,
						text: item.rendered.spokenText,
						segmentId,
						segmentTimings: item.rendered.segments.map((seg) => ({
							text: seg.text,
							startMs: seg.startMs,
							endMs: seg.endMs,
						})),
					});
				}

				timelineCursorMs += paddedDurationMs;
			} else {
				const segmentKind = rawBlock.block.kind === "ui" ? "browser" : "terminal";
				const sourceVideoPath =
					rawBlock.block.kind === "ui"
						? (runtime.browserWebmPath as string)
						: rawBlock.rawVideoPath;

				for (let subIndex = 0; subIndex < subRanges.length; subIndex++) {
					throwIfAborted(signal);
					const sub = subRanges[subIndex];
					const sourceStartMs =
						(rawBlock.block.kind === "ui" ? rawBlock.block.startOffsetMs : 0) +
						sub.startOffsetMs;
					const sliceDurationMs = Math.max(50, sub.endOffsetMs - sub.startOffsetMs);
					const partPath = path.join(
						workDir,
						`${segmentKind}-seg-${rawBlock.block.index}-part-${subIndex}.mp4`,
					);
					await sliceVideoFn({
						ffmpegPath,
						inputPath: sourceVideoPath,
						outputPath: partPath,
						startMs: sourceStartMs,
						durationMs: sliceDurationMs,
						signal,
					});

					const partMeta = await probeMeta(ffmpegPath, partPath, signal);
					const rawPartDurationMs = Math.max(
						1,
						Math.round(partMeta.duration * 1000) || sliceDurationMs,
					);
					const partCursorSamples =
						rawBlock.block.kind === "ui"
							? sliceCursorSamplesForRange(
									runtime.allCursorSamples,
									rawBlock.block.startOffsetMs + sub.startOffsetMs,
									rawBlock.block.startOffsetMs + sub.endOffsetMs,
								)
							: undefined;

					const maxNarrationEndMs = sub.narrations.reduce(
						(max, item) =>
							Math.max(
								max,
								Math.max(
									0,
									Math.round(item.pending.relativeOffsetMs - sub.startOffsetMs),
								) + item.rendered.durationMs,
							),
						0,
					);
					const paddedPartDurationMs = Math.max(rawPartDurationMs, maxNarrationEndMs);
					const segmentId = `segment-${segmentKind}-${rawBlock.block.index}-part-${subIndex}`;

					segments.push({
						id: segmentId,
						kind: segmentKind,
						videoPath: partPath,
						durationMs: paddedPartDurationMs,
						...(partCursorSamples ? { cursorSamples: partCursorSamples } : {}),
					});

					for (const item of sub.narrations) {
						const localOffset = Math.max(
							0,
							Math.round(item.pending.relativeOffsetMs - sub.startOffsetMs),
						);
						const clampedOffset = Math.min(localOffset, paddedPartDurationMs);
						narrations.push({
							id: item.pending.id,
							startMs: timelineCursorMs + clampedOffset,
							durationMs: item.rendered.durationMs,
							audioPath: item.rendered.path,
							text: item.rendered.spokenText,
							segmentId,
							segmentTimings: item.rendered.segments.map((seg) => ({
								text: seg.text,
								startMs: seg.startMs,
								endMs: seg.endMs,
							})),
						});
					}

					timelineCursorMs += paddedPartDurationMs;
				}
			}
		}

		throwIfAborted(signal);

		emitProgress({
			status: "stitching",
			totalSteps,
			message: "Building Recordly project...",
		});

		const buildProject = deps.buildRecordlyProjectFromDemo ?? buildRecordlyProjectFromDemo;
		const buildResult = await buildProject(
			{
				title: plan.title,
				segments,
				narrations,
				options: {
					width,
					height,
					demoWorkspaceId: plan.demoWorkspaceId,
					demoYamlPath: plan.sourcePath,
					...options.buildOptions,
				},
			},
			signal,
		);

		let updatedProject: DemoProject | undefined;
		if (plan.demoProject) {
			const saveProject = deps.saveDemoProject ?? saveDemoProject;
			const saved = await saveProject({
				...plan.demoProject,
				linkedRecordlyProjectPath: buildResult.projectPath,
			});
			updatedProject = saved.project;
		}

		logger.success(`Demo run completed: ${buildResult.projectPath}`);
		emitProgress({
			status: "completed",
			totalSteps,
			message: "Demo run completed.",
			recordlyProjectPath: buildResult.projectPath,
			videoPath: buildResult.videoPath,
		});

		return {
			runId,
			recordlyProjectPath: buildResult.projectPath,
			videoPath: buildResult.videoPath,
			telemetryPath: buildResult.telemetryPath,
			projectId: buildResult.projectId,
			totalDurationMs: buildResult.totalDurationMs,
			segments,
			narrations,
			...(updatedProject ? { updatedProject } : {}),
		};
	} catch (error) {
		for (const audioPath of createdNarrationFiles) {
			await fs.rm(audioPath, { force: true }).catch(() => undefined);
		}
		if (narrationDir) {
			await fs.rm(narrationDir, { recursive: true, force: true }).catch(() => undefined);
		}

		if (isAbortError(error) || signal?.aborted) {
			logger.warn("Demo run was canceled.");
			emitProgress({
				status: "canceled",
				totalSteps,
				message: "Demo run canceled.",
			});
			throw isAbortError(error) ? error : createAbortError();
		}

		const message = error instanceof Error ? error.message : String(error);
		logger.error(`Demo run failed: ${message}`);
		emitProgress({
			status: "failed",
			totalSteps,
			message: "Demo run failed.",
			error: message,
		});
		throw error;
	} finally {
		await closeUiDriverIfOpen();
		runtime.cliDriver?.cleanupBackgroundProcesses();
		await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
	}
}
