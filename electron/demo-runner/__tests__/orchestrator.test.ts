import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => {
	const mockUserDataDir = path.join(os.tmpdir(), "recordly-orchestrator-test-userdata");
	return {
		app: {
			isPackaged: false,
			getAppPath: () => mockUserDataDir,
			getPath: (name: string) => path.join(mockUserDataDir, name),
			setPath: () => undefined,
			once: () => undefined,
		},
	};
});

import type {
	DemoStudioLogEntry,
	DemoStudioRunProgress,
} from "../../../src/shared/demoStudioTypes";
import type { CursorTelemetryPoint } from "../../ipc/types";
import type { CliDriver, ExecutableCliStep } from "../cliDriver";
import type { DemoProject } from "../demoProjectStore";
import {
	type OrchestratorDependencies,
	resolveExecutionPlan,
	runDemo,
	sliceCursorSamplesForRange,
	splitIntoSegmentBlocks,
} from "../orchestrator";
import type {
	BuildDemoProjectInput,
	BuildDemoProjectResult,
	DemoEditorProjectData,
} from "../projectBuilder";
import { AUTH_STAGE_NAME, DEFAULT_AUTH_PREAMBLE, type UiStep } from "../schema";
import { TerminalRecorder } from "../terminalRecorder";
import type { KokoroStatus } from "../tts/kokoro";
import type { DemoCursorTelemetryPoint, UiDriver } from "../uiDriver";
import { loadDemoYaml } from "../yamlLoader";
import { serializeDemo } from "../yamlSerializer";

const tempDirs: string[] = [];

function makeTempDir(prefix = "recordly-orch-test-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.restoreAllMocks();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
});

function createBaseProject(projectDir: string, stages: DemoProject["stages"]): DemoProject {
	const now = "2026-01-01T00:00:00.000Z";
	return {
		id: "demo-1",
		name: "Sample Demo",
		slug: "sample-demo",
		projectDir,
		manifestPath: path.join(projectDir, "demo.yaml"),
		metadataPath: path.join(projectDir, ".recordly-demo.json"),
		settings: {
			browser: {
				browser: "chromium",
				width: 1280,
				height: 720,
			},
			terminal: {
				cols: 100,
				rows: 30,
			},
		},
		stages,
		createdAt: now,
		updatedAt: now,
	};
}

function createReadyKokoroStatus(): KokoroStatus {
	return {
		ready: true,
		packageAvailable: true,
		modelCached: true,
		modelPath: "/tmp/model.onnx",
		cacheDir: "/tmp/cache",
		voicesDir: "/tmp/voices",
		cachedVoices: ["af_heart"],
		missingVoices: [],
	};
}

function createUninstalledKokoroStatus(): KokoroStatus {
	return {
		ready: false,
		packageAvailable: false,
		modelCached: false,
		modelPath: "/tmp/model.onnx",
		cacheDir: "/tmp/cache",
		voicesDir: "/tmp/voices",
		cachedVoices: [],
		missingVoices: ["af_heart"],
	};
}

describe("orchestrator", () => {
	describe("splitIntoSegmentBlocks & sliceCursorSamplesForRange", () => {
		it("groups contiguous ui and cli steps across stages while marking stage starts", () => {
			const blocks = splitIntoSegmentBlocks([
				{
					stageName: "01-open",
					narration: { text: "Open the dashboard." },
					steps: [
						{ type: "ui", action: "goto", url: "https://example.com" },
						{ type: "ui", action: "click", target: { testId: "btn" } },
					],
				},
				{
					stageName: "02-continue-ui-then-cli",
					narration: { text: "Second stage." },
					steps: [
						{ type: "ui", action: "hover", target: { testId: "menu" } },
						{ type: "cli", command: "echo ok" },
					],
				},
				{
					stageName: "03-finish-ui",
					steps: [{ type: "ui", action: "click", target: { testId: "done" } }],
				},
			]);

			expect(blocks).toHaveLength(3);
			expect(blocks.map((b) => b.kind)).toEqual(["ui", "cli", "ui"]);
			expect(blocks[0].steps).toHaveLength(3);
			expect(blocks[0].steps[0]).toMatchObject({
				globalIndex: 0,
				stageName: "01-open",
				isStageStart: true,
				stageNarration: { text: "Open the dashboard." },
			});
			expect(blocks[0].steps[2]).toMatchObject({
				globalIndex: 2,
				stageName: "02-continue-ui-then-cli",
				isStageStart: true,
				stageNarration: { text: "Second stage." },
			});
			expect(blocks[1].steps).toHaveLength(1);
			expect(blocks[2].steps).toHaveLength(1);
		});

		it("slices and shifts cursor telemetry samples into [0..duration], preserving hover, targetBounds, and shifted hoverEndMs", () => {
			const samples: DemoCursorTelemetryPoint[] = [
				{ timeMs: 200, cx: 0.1, cy: 0.1, interactionType: "move" },
				{ timeMs: 2500, cx: 0.5, cy: 0.5, interactionType: "click", mouseButton: 1 },
				{
					timeMs: 2800,
					cx: 0.4,
					cy: 0.6,
					interactionType: "hover",
					cursorType: "pointer",
					hoverEndMs: 4200,
					targetBounds: { cx: 0.4, cy: 0.6, width: 0.2, height: 0.1 },
				},
				{ timeMs: 3200, cx: 0.6, cy: 0.6, interactionType: "mouseup", mouseButton: 1 },
				{ timeMs: 5000, cx: 0.9, cy: 0.9, interactionType: "move" },
			];

			const sliced = sliceCursorSamplesForRange(samples, 2000, 4000);
			expect(sliced).toEqual([
				{ timeMs: 500, cx: 0.5, cy: 0.5, interactionType: "click", mouseButton: 1 },
				{
					timeMs: 800,
					cx: 0.4,
					cy: 0.6,
					interactionType: "hover",
					cursorType: "pointer",
					hoverEndMs: 2000,
					targetBounds: { cx: 0.4, cy: 0.6, width: 0.2, height: 0.1 },
				},
				{ timeMs: 1200, cx: 0.6, cy: 0.6, interactionType: "mouseup", mouseButton: 1 },
			]);
		});
	});

	describe("resolveExecutionPlan", () => {
		it("prepends _auth preamble when filtering to a stage with requiresAuth: true", () => {
			const dir = makeTempDir();
			const project = createBaseProject(dir, [
				{
					id: "auth",
					name: "_auth",
					kind: "auth",
					requiresAuth: false,
					steps: [{ type: "ui", action: "goto", url: "https://example.com/login" }],
				},
				{
					id: "s1",
					name: "01-public",
					kind: "stage",
					requiresAuth: false,
					steps: [{ type: "cli", command: "echo public" }],
				},
				{
					id: "s2",
					name: "02-authed",
					kind: "stage",
					requiresAuth: true,
					steps: [{ type: "ui", action: "click", target: { testId: "profile" } }],
				},
			]);

			const authedPlan = resolveExecutionPlan(project, "02-authed");
			expect(authedPlan.stages.map((s) => s.stageName)).toEqual(["_auth", "02-authed"]);

			const publicPlan = resolveExecutionPlan(project, "01-public");
			expect(publicPlan.stages.map((s) => s.stageName)).toEqual(["01-public"]);
		});

		it("inserts _auth right before the first requiresAuth stage in a full run (DemoProject)", () => {
			const dir = makeTempDir();
			const project = createBaseProject(dir, [
				{
					id: "auth",
					name: "_auth",
					kind: "auth",
					requiresAuth: false,
					defaults: { AUTH_URL: "https://example.com/login" },
					steps: [{ type: "ui", action: "goto", url: "${AUTH_URL}" }],
				},
				{
					id: "s1",
					name: "01-public",
					kind: "stage",
					requiresAuth: false,
					steps: [{ type: "cli", command: "echo public" }],
				},
				{
					id: "s2",
					name: "02-authed",
					kind: "stage",
					requiresAuth: true,
					steps: [{ type: "ui", action: "click", target: { testId: "profile" } }],
				},
				{
					id: "s3",
					name: "03-more-authed",
					kind: "stage",
					requiresAuth: true,
					steps: [{ type: "ui", action: "click", target: { testId: "settings" } }],
				},
			]);

			const fullPlan = resolveExecutionPlan(project);
			expect(fullPlan.stages.map((s) => s.stageName)).toEqual([
				"01-public",
				"_auth",
				"02-authed",
				"03-more-authed",
			]);
			expect(fullPlan.defaults.AUTH_URL).toBe("https://example.com/login");
		});

		it("skips _auth in a full run when all regular stages have requiresAuth: false", () => {
			const dir = makeTempDir();
			const project = createBaseProject(dir, [
				{
					id: "auth",
					name: "_auth",
					kind: "auth",
					requiresAuth: false,
					steps: [{ type: "ui", action: "goto", url: "https://example.com/login" }],
				},
				{
					id: "s1",
					name: "01-public",
					kind: "stage",
					requiresAuth: false,
					steps: [{ type: "cli", command: "echo public" }],
				},
				{
					id: "s2",
					name: "02-also-public",
					kind: "stage",
					requiresAuth: false,
					steps: [{ type: "ui", action: "pause", pause: 0.5 }],
				},
			]);

			const fullPlan = resolveExecutionPlan(project);
			expect(fullPlan.stages.map((s) => s.stageName)).toEqual([
				"01-public",
				"02-also-public",
			]);
		});

		it("inserts _auth before the first requiresAuth stage for ResolvedDemoConfig full runs and skips when none require auth", () => {
			const dir = makeTempDir();
			fs.mkdirSync(path.join(dir, "stages"), { recursive: true });
			const manifestPath = path.join(dir, "demo.yaml");

			fs.writeFileSync(
				path.join(dir, "stages", `${AUTH_STAGE_NAME}.yaml`),
				serializeDemo({
					name: AUTH_STAGE_NAME,
					requiresAuth: false,
					defaults: { AUTH_VAR: "from-auth", OVERRIDDEN: "auth-default" },
					steps: [{ type: "ui", action: "goto", url: "https://example.com/login" }],
				}),
				"utf8",
			);
			fs.writeFileSync(
				path.join(dir, "stages", "01-public.yaml"),
				serializeDemo({
					name: "01-public",
					requiresAuth: false,
					steps: [{ type: "ui", action: "pause", pause: 0.5 }],
				}),
				"utf8",
			);
			fs.writeFileSync(
				path.join(dir, "stages", "02-authed.yaml"),
				serializeDemo({
					name: "02-authed",
					requiresAuth: true,
					steps: [{ type: "ui", action: "click", target: { testId: "dash" } }],
				}),
				"utf8",
			);
			fs.writeFileSync(
				manifestPath,
				serializeDemo({
					name: "YAML Auth Full Run",
					defaults: { OVERRIDDEN: "manifest-wins" },
					settings: { auth: { preamble: DEFAULT_AUTH_PREAMBLE } },
					includes: ["stages/01-public.yaml", "stages/02-authed.yaml"],
				}),
				"utf8",
			);

			const loaded = loadDemoYaml(manifestPath);
			const fullPlan = resolveExecutionPlan(loaded);
			expect(fullPlan.stages.map((s) => s.stageName)).toEqual([
				"01-public",
				AUTH_STAGE_NAME,
				"02-authed",
			]);
			expect(fullPlan.defaults).toEqual({
				AUTH_VAR: "from-auth",
				OVERRIDDEN: "manifest-wins",
			});

			// Now verify skipping _auth when no stage requiresAuth
			fs.writeFileSync(
				manifestPath,
				serializeDemo({
					name: "YAML Public Full Run",
					settings: { auth: { preamble: DEFAULT_AUTH_PREAMBLE } },
					includes: ["stages/01-public.yaml"],
				}),
				"utf8",
			);
			const publicLoaded = loadDemoYaml(manifestPath);
			const publicPlan = resolveExecutionPlan(publicLoaded);
			expect(publicPlan.stages.map((s) => s.stageName)).toEqual(["01-public"]);
		});
	});

	describe("runDemo", () => {
		it("keeps browser open across cli steps, slices ui->cli->ui segments, shifts telemetry, and stitches in chronological order", async () => {
			const projectDir = makeTempDir();
			const recordingsDir = makeTempDir("recordly-recs-");
			let clock = 1000;

			const executedUiSteps: UiStep[] = [];
			const executedCliSteps: ExecutableCliStep[] = [];
			const sliceCalls: Array<{ startMs: number; durationMs: number; outputPath: string }> =
				[];
			let buildInput: BuildDemoProjectInput | null = null;
			let savedProjectArg: DemoProject | null = null;

			const launchMock = vi.fn(async (opts?: { recordVideo?: { dir: string } }) => {
				if (opts?.recordVideo?.dir) {
					fs.mkdirSync(opts.recordVideo.dir, { recursive: true });
					fs.writeFileSync(path.join(opts.recordVideo.dir, "browser.webm"), "webm-data");
				}
			});
			const closeMock = vi.fn(async () => undefined);

			const telemetrySamples: CursorTelemetryPoint[] = [];
			let telemetryOrigin = 0;

			const mockUiDriver: UiDriver = {
				launch: launchMock,
				close: closeMock,
				getPage: () =>
					({
						video: () => null,
						screenshot: vi.fn(async () => undefined),
					}) as unknown as Page,
				execute: vi.fn(async (step: UiStep) => {
					executedUiSteps.push(step);
					clock += 1000;
					telemetrySamples.push({
						timeMs: clock - telemetryOrigin,
						cx: executedUiSteps.length === 1 ? 0.2 : 0.8,
						cy: 0.5,
						interactionType: "click",
						mouseButton: 1,
					});
				}),
				resetMousePosition: vi.fn(),
				startTelemetry: vi.fn((startedAt?: number) => {
					telemetryOrigin = startedAt ?? clock;
				}),
				getRecordingStartedAtMs: () => null,
				getTelemetrySamples: () => [...telemetrySamples],
			};

			let cliOnOutput: ((chunk: string) => void) | undefined;
			const cleanupBackgroundMock = vi.fn();

			const project = createBaseProject(projectDir, [
				{
					id: "s1",
					name: "01-mixed",
					kind: "stage",
					requiresAuth: false,
					narration: { text: "Starting mixed flow." },
					steps: [
						{
							type: "ui",
							action: "click",
							target: { testId: "start-btn" },
							narration: { text: "Before first click.", timing: "before_action" },
						},
						{
							type: "cli",
							command: "echo JOB=job-99",
							capture: { JOB_ID: { regex: "JOB=([a-z0-9-]+)" } },
							narration: { text: "After CLI step.", timing: "after_action" },
						},
						{
							type: "ui",
							action: "fill",
							target: { testId: "job-input" },
							value: "${JOB_ID}",
							narration: { text: "Fill captured job." },
						},
					],
				},
			]);

			const progressEvents: DemoStudioRunProgress[] = [];

			const deps: OrchestratorDependencies = {
				now: () => clock,
				createUiDriver: () => mockUiDriver,
				createCliDriver: (opts) => {
					cliOnOutput = opts.onOutput;
					const driver: CliDriver = {
						execute: vi.fn(async (step: ExecutableCliStep) => {
							executedCliSteps.push(step);
							cliOnOutput?.(`$ ${step.command}\nJOB=job-99\n`);
							clock += 2000;
							const captures = opts.runtimeContext
								? opts.runtimeContext.applyCaptures("JOB=job-99", step.capture)
								: {};
							return { captures, output: "JOB=job-99", exitCode: 0 };
						}),
						getCurrentCwd: () => projectDir,
						cleanupBackgroundProcesses: cleanupBackgroundMock,
					};
					return driver;
				},
				createTerminalRecorder: (opts) => new TerminalRecorder(opts),
				exportCastToMp4: vi.fn(async (castPath, opts) => {
					expect(fs.existsSync(castPath)).toBe(true);
					const mp4 = opts?.outputPath ?? castPath.replace(/\.cast$/, ".mp4");
					fs.writeFileSync(mp4, "mp4-data");
					return mp4;
				}),
				getFfmpegBinaryPath: async () => "/usr/bin/ffmpeg",
				resolveChromiumExecutablePath: async () => "/usr/bin/chromium",
				sliceVideo: vi.fn(async (params) => {
					sliceCalls.push({
						startMs: params.startMs,
						durationMs: params.durationMs,
						outputPath: params.outputPath,
					});
					fs.writeFileSync(params.outputPath, "sliced-mp4");
				}),
				probeVideoMetadata: vi.fn(async (_ffmpeg, videoPath) => {
					if (videoPath.includes("browser-seg-0")) {
						return {
							width: 1280,
							height: 720,
							duration: 1.0,
							frameRate: 30,
							codec: "h264",
							hasAudio: false,
						};
					}
					if (videoPath.includes("terminal-seg-1")) {
						return {
							width: 1280,
							height: 720,
							duration: 2.0,
							frameRate: 30,
							codec: "h264",
							hasAudio: false,
						};
					}
					return {
						width: 1280,
						height: 720,
						duration: 1.0,
						frameRate: 30,
						codec: "h264",
						hasAudio: false,
					};
				}),
				getKokoroStatus: createReadyKokoroStatus,
				renderNarration: vi.fn(async (text, opts) => {
					const outPath = opts?.outputPath ?? path.join(recordingsDir, "narration.wav");
					fs.mkdirSync(path.dirname(outPath), { recursive: true });
					fs.writeFileSync(outPath, "wav");
					return {
						path: outPath,
						durationMs: 800,
						format: "wav",
						spokenText: text,
						segments: [{ text, startMs: 0, endMs: 800, rate: 1, semitones: 0 }],
					};
				}),
				getRecordingsDirPath: async () => recordingsDir,
				buildRecordlyProjectFromDemo: vi.fn(async (input) => {
					buildInput = input;
					return {
						projectId: "rec-proj-1",
						projectPath: path.join(recordingsDir, "Sample Demo.recordly"),
						videoPath: path.join(recordingsDir, "stitched.mp4"),
						telemetryPath: path.join(recordingsDir, "stitched.cursor.json"),
						projectData: {} as DemoEditorProjectData,
						totalDurationMs: 4000,
					};
				}),
				saveDemoProject: vi.fn(async (proj) => {
					savedProjectArg = proj;
					return { project: proj, warnings: [] };
				}),
			};

			const result = await runDemo(project, {
				silentLogs: true,
				onProgress: (p) => progressEvents.push(p),
				deps,
			});

			// Browser stayed open across intervening CLI step
			expect(launchMock).toHaveBeenCalledTimes(1);
			expect(closeMock).toHaveBeenCalledTimes(1);
			expect(cleanupBackgroundMock).toHaveBeenCalledTimes(1);

			// Runtime capture substituted into second UI step
			expect(executedCliSteps).toHaveLength(1);
			expect(executedUiSteps).toHaveLength(2);
			expect(executedUiSteps[1].value).toBe("job-99");

			// Browser video sliced per UI block (0..1000 and 3000..4000)
			expect(sliceCalls).toEqual([
				{
					startMs: 0,
					durationMs: 1000,
					outputPath: expect.stringContaining("browser-seg-0.mp4"),
				},
				{
					startMs: 3000,
					durationMs: 1000,
					outputPath: expect.stringContaining("browser-seg-2.mp4"),
				},
			]);

			// Chronological segments: browser -> terminal -> browser with shifted cursor samples
			expect(buildInput).not.toBeNull();
			const built = buildInput as unknown as BuildDemoProjectInput;
			expect(built.segments.map((s) => s.kind)).toEqual(["browser", "terminal", "browser"]);
			expect(built.segments[0].cursorSamples).toEqual([
				{ timeMs: 1000, cx: 0.2, cy: 0.5, interactionType: "click", mouseButton: 1 },
			]);
			expect(built.segments[2].cursorSamples).toEqual([
				{ timeMs: 1000, cx: 0.8, cy: 0.5, interactionType: "click", mouseButton: 1 },
			]);

			// Narration timeline offsets:
			// seg-0 (browser): [0..1000], stage start = 0, step 0 before_action = 0
			// seg-1 (terminal): [1000..3000], step 1 after_action = 1000 + 2000 = 3000
			// seg-2 (browser): [3000..4000], step 2 before_action = 3000 + 0 = 3000
			expect(built.narrations.map((n) => ({ text: n.text, startMs: n.startMs }))).toEqual([
				{ text: "Starting mixed flow.", startMs: 0 },
				{ text: "Before first click.", startMs: 0 },
				{ text: "After CLI step.", startMs: 3000 },
				{ text: "Fill captured job.", startMs: 3000 },
			]);

			// DemoProject.linkedRecordlyProjectPath persisted
			expect(savedProjectArg?.linkedRecordlyProjectPath).toBe(result.recordlyProjectPath);
			expect(progressEvents.map((p) => p.status)).toEqual([
				"preparing",
				"running",
				"running",
				"running",
				"rendering-terminal",
				"synthesizing-tts",
				"stitching",
				"completed",
			]);
		});

		it("passes browser.webm directly without slicing when there is only 1 UI block, and skips TTS cleanly when Kokoro is not ready", async () => {
			const projectDir = makeTempDir();
			const sliceVideoMock = vi.fn();
			let buildInput: BuildDemoProjectInput | null = null;
			const logs: DemoStudioLogEntry[] = [];

			const mockUiDriver: UiDriver = {
				launch: vi.fn(async (opts?: { recordVideo?: { dir: string } }) => {
					if (opts?.recordVideo?.dir) {
						fs.writeFileSync(path.join(opts.recordVideo.dir, "browser.webm"), "webm");
					}
				}),
				close: vi.fn(async () => undefined),
				getPage: () => ({ video: () => null }) as unknown as Page,
				execute: vi.fn(async () => undefined),
				resetMousePosition: vi.fn(),
				startTelemetry: vi.fn(),
				getRecordingStartedAtMs: () => null,
				getTelemetrySamples: () => [],
			};

			const project = createBaseProject(projectDir, [
				{
					id: "s1",
					name: "01-ui-only",
					kind: "stage",
					requiresAuth: false,
					narration: { text: "Skipped narration." },
					steps: [{ type: "ui", action: "goto", url: "https://example.com" }],
				},
			]);

			await runDemo(project, {
				silentLogs: true,
				onLog: (entry) => logs.push(entry),
				deps: {
					createUiDriver: () => mockUiDriver,
					getFfmpegBinaryPath: async () => "/usr/bin/ffmpeg",
					sliceVideo: sliceVideoMock,
					probeVideoMetadata: async () => ({
						width: 1280,
						height: 720,
						duration: 1.5,
						frameRate: 30,
						codec: "vp8",
						hasAudio: false,
					}),
					getKokoroStatus: createUninstalledKokoroStatus,
					buildRecordlyProjectFromDemo: async (input) => {
						buildInput = input;
						return {
							projectId: "p1",
							projectPath: path.join(projectDir, "out.recordly"),
							videoPath: path.join(projectDir, "out.mp4"),
							telemetryPath: path.join(projectDir, "out.cursor.json"),
							projectData: {} as DemoEditorProjectData,
							totalDurationMs: 1500,
						};
					},
					saveDemoProject: async (p) => ({ project: p, warnings: [] }),
				},
			});

			expect(sliceVideoMock).not.toHaveBeenCalled();
			const built = buildInput as unknown as BuildDemoProjectInput;
			expect(built.segments[0].videoPath.endsWith("browser.webm")).toBe(true);
			expect(built.narrations).toEqual([]);
			expect(
				logs.some(
					(entry) =>
						entry.level === "warn" &&
						entry.message.includes("Kokoro TTS is not installed/ready"),
				),
			).toBe(true);
		});

		it("cleans up browser, PTY background processes, and emits canceled on AbortSignal", async () => {
			const projectDir = makeTempDir();
			const abortController = new AbortController();
			const progressEvents: DemoStudioRunProgress[] = [];
			const closeMock = vi.fn(async () => undefined);
			const cleanupBackgroundMock = vi.fn();

			const mockUiDriver: UiDriver = {
				launch: vi.fn(async () => undefined),
				close: closeMock,
				getPage: () => ({ video: () => null }) as unknown as Page,
				execute: vi.fn(async () => {
					abortController.abort();
				}),
				resetMousePosition: vi.fn(),
				startTelemetry: vi.fn(),
				getRecordingStartedAtMs: () => null,
				getTelemetrySamples: () => [],
			};

			const project = createBaseProject(projectDir, [
				{
					id: "s1",
					name: "01-abort",
					kind: "stage",
					requiresAuth: false,
					steps: [
						{ type: "cli", command: "sleep 10", background: true },
						{ type: "ui", action: "click", target: { testId: "btn" } },
						{ type: "ui", action: "click", target: { testId: "never-reached" } },
					],
				},
			]);

			await expect(
				runDemo(project, {
					signal: abortController.signal,
					silentLogs: true,
					onProgress: (p) => progressEvents.push(p),
					deps: {
						createUiDriver: () => mockUiDriver,
						createCliDriver: () => ({
							execute: vi.fn(async () => ({
								captures: {},
								output: "",
								exitCode: null,
							})),
							getCurrentCwd: () => projectDir,
							cleanupBackgroundProcesses: cleanupBackgroundMock,
						}),
						createTerminalRecorder: (opts) => new TerminalRecorder(opts),
					},
				}),
			).rejects.toThrow(/cancel/i);

			expect(closeMock).toHaveBeenCalled();
			expect(cleanupBackgroundMock).toHaveBeenCalled();
			expect(progressEvents[progressEvents.length - 1]?.status).toBe("canceled");
		});

		it("captures failure-screenshot.png on UI error, cleans up, and emits failed progress", async () => {
			const projectDir = makeTempDir();
			const progressEvents: DemoStudioRunProgress[] = [];
			const screenshotPaths: string[] = [];
			const closeMock = vi.fn(async () => undefined);

			const mockUiDriver: UiDriver = {
				launch: vi.fn(async () => undefined),
				close: closeMock,
				getPage: () =>
					({
						video: () => null,
						screenshot: vi.fn(async (opts: { path: string }) => {
							screenshotPaths.push(opts.path);
							fs.writeFileSync(opts.path, "png-data");
						}),
					}) as unknown as Page,
				execute: vi.fn(async () => {
					throw new Error("Target button not found");
				}),
				resetMousePosition: vi.fn(),
				startTelemetry: vi.fn(),
				getRecordingStartedAtMs: () => null,
				getTelemetrySamples: () => [],
			};

			const project = createBaseProject(projectDir, [
				{
					id: "s1",
					name: "01-fail",
					kind: "stage",
					requiresAuth: false,
					steps: [{ type: "ui", action: "click", target: { testId: "missing" } }],
				},
			]);

			await expect(
				runDemo(project, {
					silentLogs: true,
					onProgress: (p) => progressEvents.push(p),
					deps: {
						createUiDriver: () => mockUiDriver,
					},
				}),
			).rejects.toThrow("Target button not found");

			expect(closeMock).toHaveBeenCalled();
			expect(screenshotPaths).toEqual([path.join(projectDir, "failure-screenshot.png")]);
			expect(fs.existsSync(path.join(projectDir, "failure-screenshot.png"))).toBe(true);
			expect(progressEvents[progressEvents.length - 1]).toMatchObject({
				status: "failed",
				error: "Target button not found",
			});
		});

		it("fails on non-zero CLI exit code unless allowFailure is true", async () => {
			const projectDir = makeTempDir();
			const project = createBaseProject(projectDir, [
				{
					id: "s1",
					name: "01-cli-fail",
					kind: "stage",
					requiresAuth: false,
					steps: [{ type: "cli", command: "false" }],
				},
			]);

			await expect(
				runDemo(project, {
					silentLogs: true,
					deps: {
						createCliDriver: () => ({
							execute: vi.fn(async () => ({
								captures: {},
								output: "err",
								exitCode: 2,
							})),
							getCurrentCwd: () => projectDir,
							cleanupBackgroundProcesses: vi.fn(),
						}),
						createTerminalRecorder: (opts) => new TerminalRecorder(opts),
					},
				}),
			).rejects.toThrow(/exit code 2/i);
		});

		it("uses driver.getRecordingStartedAtMs() without resetting telemetry and extends hoverEndMs across hover and subsequent pause steps", async () => {
			const projectDir = makeTempDir();
			let clock = 1000;
			const startTelemetryMock = vi.fn();
			const extendLastHoverByMock = vi.fn();
			let buildInput: BuildDemoProjectInput | null = null;
			const samples: DemoCursorTelemetryPoint[] = [
				{
					timeMs: 0,
					cx: 0.5,
					cy: 0.5,
					interactionType: "move",
					cursorType: "arrow",
					cursorVisible: true,
				},
			];

			const mockUiDriver: UiDriver = {
				launch: vi.fn(async (opts?: { recordVideo?: { dir: string } }) => {
					// Simulate goto() taking 350ms after page creation at t=1000.
					clock += 350;
					if (opts?.recordVideo?.dir) {
						fs.writeFileSync(path.join(opts.recordVideo.dir, "browser.webm"), "webm");
					}
				}),
				close: vi.fn(async () => undefined),
				getPage: () => ({ video: () => null }) as unknown as Page,
				execute: vi.fn(async (step: UiStep) => {
					if (step.action === "hover") {
						clock += 200;
						samples.push({
							timeMs: clock - 1000,
							cx: 0.3,
							cy: 0.4,
							interactionType: "hover",
							cursorType: "pointer",
							hoverEndMs: clock - 1000,
						});
					} else if (step.action === "click") {
						clock += 100;
					}
				}),
				resetMousePosition: vi.fn(),
				startTelemetry: startTelemetryMock,
				getRecordingStartedAtMs: () => 1000,
				extendLastHoverBy: (extraMs: number) => {
					extendLastHoverByMock(extraMs);
					const last = samples[samples.length - 1];
					if (last && last.interactionType === "hover") {
						last.hoverEndMs = (last.hoverEndMs ?? last.timeMs) + extraMs;
					}
				},
				getTelemetrySamples: () => [...samples],
			};

			const project = createBaseProject(projectDir, [
				{
					id: "s1",
					name: "01-hover-pause",
					kind: "stage",
					requiresAuth: false,
					steps: [
						{ type: "ui", action: "hover", target: { testId: "field" }, pause: 0.02 },
						{ type: "ui", action: "pause", pause: 0.03 },
						{ type: "ui", action: "click", target: { testId: "btn" }, pause: 0.01 },
						{ type: "ui", action: "pause", pause: 0.01 },
					],
				},
			]);

			await runDemo(project, {
				silentLogs: true,
				deps: {
					now: () => clock,
					createUiDriver: () => mockUiDriver,
					getFfmpegBinaryPath: async () => "/usr/bin/ffmpeg",
					probeVideoMetadata: async () => ({
						width: 1280,
						height: 720,
						duration: 1.0,
						frameRate: 30,
						codec: "vp8",
						hasAudio: false,
					}),
					getKokoroStatus: createUninstalledKokoroStatus,
					buildRecordlyProjectFromDemo: async (input) => {
						buildInput = input;
						return {
							projectId: "p-hover",
							projectPath: path.join(projectDir, "out.recordly"),
							videoPath: path.join(projectDir, "out.mp4"),
							telemetryPath: path.join(projectDir, "out.cursor.json"),
							projectData: {} as DemoEditorProjectData,
							totalDurationMs: 1000,
						};
					},
					saveDemoProject: async (p) => ({ project: p, warnings: [] }),
				},
			});

			expect(startTelemetryMock).not.toHaveBeenCalled();
			expect(extendLastHoverByMock.mock.calls).toEqual([[20], [30]]);
			const built = buildInput as unknown as BuildDemoProjectInput;
			// Single UI block preserves t=0 anchor sample and extended hoverEndMs without shifting by goto delay.
			expect(built.segments[0].cursorSamples).toEqual([
				{
					timeMs: 0,
					cx: 0.5,
					cy: 0.5,
					interactionType: "move",
					cursorType: "arrow",
					cursorVisible: true,
				},
				{
					timeMs: 550,
					cx: 0.3,
					cy: 0.4,
					interactionType: "hover",
					cursorType: "pointer",
					hoverEndMs: 600,
				},
			]);
		});
	});
});
