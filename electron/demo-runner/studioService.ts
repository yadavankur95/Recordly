import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import type {
	DemoStudioBrowserKind,
	DemoStudioEvent,
	DemoStudioKokoroStatus,
	DemoStudioLogEntry,
	DemoStudioOllamaStatus,
	DemoStudioPickedElement,
	DemoStudioPlaywrightStatus,
	DemoStudioProject,
	DemoStudioProjectSummary,
	DemoStudioSessionState,
	DemoStudioSettings,
	DemoStudioStage,
	DemoStudioStep,
} from "../../src/shared/demoStudioTypes";
import { createAutoRecordProcessor } from "./autoRecord";
import { verifyCandidates } from "./candidateVerifier";
import { CaptureSession } from "./captureSession";
import {
	type CreateDemoProjectInput,
	createDemoProject,
	type DemoProject,
	deleteDemoProject,
	exportDemoProjectToFolder,
	exportDemoProjectToZip,
	importDemoProject,
	listDemoProjects,
	loadDemoProject,
	saveDemoProject,
} from "./demoProjectStore";
import { runDemo } from "./orchestrator";
import { getPlaywrightStatus, installPlaywrightChromium } from "./playwrightManager";
import type { BuildDemoProjectOptions } from "./projectBuilder";
import { AUTH_STAGE_NAME, type DemoConfig, type UiStep } from "./schema";
import { generateTargetCandidates } from "./selectorGenerator";
import type { PickedElementPayload } from "./studioTypes";
import { getKokoroStatus, KOKORO_VOICE_CATALOG } from "./tts/kokoro";
import { renderNarration } from "./tts/narrationAudio";
import {
	checkOllamaStatus,
	type OllamaStreamOptions,
	pickNarrationModel,
	streamNarration as streamOllamaNarration,
} from "./tts/ollama";
import { PlaywrightUiDriver } from "./uiDriver";
import { buildVariableContext, substituteDeep } from "./variables";
import { parseDemoYamlLoose, serializeDemo } from "./yamlSerializer";

export interface DemoStudioRunRequest {
	projectDir?: string;
	project?: DemoStudioProject;
	stageName?: string;
	vars?: Record<string, string>;
	buildOptions?: BuildDemoProjectOptions;
}

export interface DemoStudioPreviewNarrationInput {
	text: string;
	voice?: string;
	speed?: number;
}

export interface DemoStudioPreviewNarrationResult {
	audioBase64: string;
	durationMs: number;
	warnings: string[];
}

export interface DemoStudioOllamaStreamRequest extends Omit<OllamaStreamOptions, "signal"> {
	requestId?: string;
}

export interface DemoStudioOllamaStreamResult {
	requestId: string;
	text: string;
	canceled?: boolean;
}

export interface DemoStudioLaunchSessionOptions {
	url?: string;
	browserSettings?: DemoStudioSettings["browser"];
}

export interface DemoStudioReplayOptions {
	defaults?: Record<string, string>;
	vars?: Record<string, string>;
}

function sleepMs(ms: number): Promise<void> {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAbortError(error: unknown): boolean {
	return (
		error instanceof Error &&
		(error.name === "AbortError" || error.message.toLowerCase().includes("abort"))
	);
}

export class DemoStudioService {
	private readonly listeners = new Set<(event: DemoStudioEvent) => void>();
	private session: CaptureSession | null = null;
	private sessionBrowser: DemoStudioBrowserKind | undefined;
	private activeRun: {
		runId: string;
		controller: AbortController;
		promise: Promise<void>;
	} | null = null;
	private playwrightInstallController: AbortController | null = null;
	private kokoroSetupController: AbortController | null = null;
	private readonly ollamaControllers = new Map<string, AbortController>();

	onEvent(listener: (event: DemoStudioEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	private emit(event: DemoStudioEvent): void {
		for (const listener of this.listeners) {
			try {
				listener(event);
			} catch (error) {
				console.warn("[demo-studio] Event listener error:", error);
			}
		}
	}

	private emitLog(level: DemoStudioLogEntry["level"], message: string): void {
		this.emit({
			type: "log",
			entry: {
				id: randomUUID(),
				timestamp: new Date().toISOString(),
				level,
				message,
			},
		});
	}

	// -------------------------------------------------------------------------
	// Demo Project Store CRUD & Stage YAML
	// -------------------------------------------------------------------------

	async listDemoProjects(): Promise<DemoStudioProjectSummary[]> {
		return listDemoProjects();
	}

	async createDemoProject(
		input: CreateDemoProjectInput,
	): Promise<{ project: DemoStudioProject; warnings: string[] }> {
		return createDemoProject(input);
	}

	async loadDemoProject(projectDirOrManifestPath: string): Promise<DemoStudioProject> {
		return loadDemoProject(projectDirOrManifestPath);
	}

	async saveDemoProject(
		project: DemoStudioProject,
	): Promise<{ project: DemoStudioProject; warnings: string[] }> {
		return saveDemoProject(project as DemoProject);
	}

	async deleteDemoProject(projectDir: string): Promise<void> {
		await deleteDemoProject(projectDir);
	}

	async importDemoProject(
		sourceDirOrManifestPath: string,
		options?: { name?: string; linkedRecordlyProjectPath?: string },
	): Promise<{ project: DemoStudioProject; warnings: string[] }> {
		return importDemoProject(sourceDirOrManifestPath, options);
	}

	async exportDemoProjectToFolder(
		projectOrDir: string | DemoStudioProject,
		targetDir: string,
		options?: { includeMetadata?: boolean },
	): Promise<{ targetDir: string; files: string[]; warnings: string[] }> {
		const target =
			typeof projectOrDir === "string" ? projectOrDir : (projectOrDir as DemoProject);
		return exportDemoProjectToFolder(target, targetDir, options);
	}

	async exportDemoProjectToZip(
		projectOrDir: string | DemoStudioProject,
		targetZipPath: string,
		options?: { includeMetadata?: boolean; rootFolderName?: string },
	): Promise<{ zipPath: string; warnings: string[] }> {
		const target =
			typeof projectOrDir === "string" ? projectOrDir : (projectOrDir as DemoProject);
		return exportDemoProjectToZip(target, targetZipPath, options);
	}

	serializeStageYaml(stage: DemoStudioStage): string {
		const isAuth = stage.kind === "auth" || stage.name === AUTH_STAGE_NAME;
		const config: DemoConfig = {
			name: stage.name,
			...(stage.defaults && Object.keys(stage.defaults).length > 0
				? { defaults: stage.defaults }
				: {}),
			...(stage.narration ? { narration: stage.narration } : {}),
			requiresAuth: isAuth ? false : stage.requiresAuth,
			steps: stage.steps as DemoConfig["steps"],
		};
		return serializeDemo(config, { strict: false });
	}

	parseStageYaml(yamlSource: string): {
		name: string;
		requiresAuth?: boolean;
		defaults?: Record<string, string>;
		narration?: DemoStudioStage["narration"];
		steps: DemoStudioStep[];
	} {
		const parsed = parseDemoYamlLoose(yamlSource);
		return {
			name: parsed.name,
			...(parsed.requiresAuth !== undefined ? { requiresAuth: parsed.requiresAuth } : {}),
			...(parsed.defaults ? { defaults: parsed.defaults } : {}),
			...(parsed.narration ? { narration: parsed.narration } : {}),
			steps: (parsed.steps ?? []) as DemoStudioStep[],
		};
	}

	// -------------------------------------------------------------------------
	// Interactive CaptureSession
	// -------------------------------------------------------------------------

	getSessionState(): DemoStudioSessionState {
		if (!this.session) {
			return {
				launched: false,
				pickMode: false,
				recordMode: false,
			};
		}
		return {
			...this.session.getState(),
			...(this.sessionBrowser ? { browser: this.sessionBrowser } : {}),
		};
	}

	async launchSession(
		config: DemoStudioLaunchSessionOptions = {},
	): Promise<DemoStudioSessionState> {
		if (this.session) {
			await this.closeSession();
		}

		const browserSettings = config.browserSettings ?? {};
		const browserKind: DemoStudioBrowserKind = browserSettings.browser ?? "chromium";
		const session = new CaptureSession(browserSettings);

		const pendingWarnings: string[] = [];
		const processAutoRecord = createAutoRecordProcessor({
			addStep: (step) => {
				const warnings = pendingWarnings.splice(0);
				this.emit({
					type: "auto-step",
					step: step as DemoStudioStep,
					warnings,
				});
			},
			log: (message) => this.emitLog("info", message),
			warn: (message) => {
				pendingWarnings.push(message);
				this.emitLog("warn", message);
			},
			countTargets: (targets) => session.countTargets(targets),
		});

		session.setPickHandler(async (picked: PickedElementPayload) => {
			const rawCandidates = generateTargetCandidates(picked);
			const candidates = await verifyCandidates(rawCandidates, (targets) =>
				session.countTargets(targets),
			);
			const payload: DemoStudioPickedElement = {
				...picked,
				candidates,
			};
			this.emit({ type: "picked", payload });
		});

		session.setAutoEventHandler(async (autoEvent) => {
			pendingWarnings.length = 0;
			await processAutoRecord(autoEvent);
		});

		this.session = session;
		this.sessionBrowser = browserKind;

		try {
			await session.launch({
				url: config.url ?? browserSettings.url,
				browserSettings,
			});
			const state = this.getSessionState();
			this.emit({ type: "session", state });
			this.emitLog("success", `Launched ${browserKind} capture session.`);
			return state;
		} catch (error) {
			await session.close().catch(() => undefined);
			this.session = null;
			this.sessionBrowser = undefined;
			const state = this.getSessionState();
			this.emit({ type: "session", state });
			throw error;
		}
	}

	async closeSession(): Promise<DemoStudioSessionState> {
		const session = this.session;
		this.session = null;
		this.sessionBrowser = undefined;
		if (session) {
			await session.close().catch(() => undefined);
		}
		const state = this.getSessionState();
		this.emit({ type: "session", state });
		this.emitLog("info", "Capture session closed.");
		return state;
	}

	async setSessionMode(modes: {
		pickMode?: boolean;
		recordMode?: boolean;
	}): Promise<DemoStudioSessionState> {
		const session = this.requireLaunchedSession();
		if (modes.pickMode !== undefined) {
			await session.setPickMode(modes.pickMode);
		}
		if (modes.recordMode !== undefined) {
			await session.setRecordMode(modes.recordMode);
		}
		const state = this.getSessionState();
		this.emit({ type: "session", state });
		return state;
	}

	async gotoUrl(url: string): Promise<DemoStudioSessionState> {
		const session = this.requireLaunchedSession();
		await session.goto(url);
		const state = this.getSessionState();
		this.emit({ type: "session", state });
		return state;
	}

	async replayStep(
		step: DemoStudioStep,
		options: DemoStudioReplayOptions = {},
	): Promise<DemoStudioSessionState> {
		const session = this.requireLaunchedSession();
		if (step.type !== "ui") {
			this.emitLog("warn", "Skipped CLI step during browser step replay.");
			return this.getSessionState();
		}

		const varCtx = buildVariableContext({
			defaults: options.defaults,
			cliVars: options.vars,
		});
		const resolvedStep = substituteDeep(step, varCtx) as UiStep;

		const wasPicking = session.getState().pickMode;
		const wasRecording = session.getState().recordMode;

		try {
			if (wasPicking) await session.setPickMode(false);
			if (wasRecording) await session.setRecordMode(false);

			const driver = PlaywrightUiDriver.forExistingPage(session.getPage());
			await driver.execute(resolvedStep, `Replay ${resolvedStep.action}`);
		} finally {
			if (wasRecording) await session.setRecordMode(true).catch(() => undefined);
			if (wasPicking) await session.setPickMode(true).catch(() => undefined);
		}

		const state = this.getSessionState();
		this.emit({ type: "session", state });
		return state;
	}

	async replayStage(
		steps: DemoStudioStep[],
		options: DemoStudioReplayOptions = {},
	): Promise<DemoStudioSessionState> {
		const session = this.requireLaunchedSession();
		const varCtx = buildVariableContext({
			defaults: options.defaults,
			cliVars: options.vars,
		});

		const wasPicking = session.getState().pickMode;
		const wasRecording = session.getState().recordMode;

		try {
			if (wasPicking) await session.setPickMode(false);
			if (wasRecording) await session.setRecordMode(false);

			const driver = PlaywrightUiDriver.forExistingPage(session.getPage());

			for (let index = 0; index < steps.length; index++) {
				const step = steps[index];
				if (step.type !== "ui") {
					this.emitLog("info", `Replay stage: skipped CLI step ${index + 1}.`);
					continue;
				}
				const resolvedStep = substituteDeep(step, varCtx) as UiStep;
				this.emitLog(
					"info",
					`Replaying step ${index + 1}/${steps.length}: ${resolvedStep.action}`,
				);
				await driver.execute(resolvedStep, `Step ${index + 1}: ${resolvedStep.action}`);
				if (resolvedStep.pause && resolvedStep.pause > 0) {
					await sleepMs(resolvedStep.pause * 1000);
				}
			}
		} finally {
			if (wasRecording) await session.setRecordMode(true).catch(() => undefined);
			if (wasPicking) await session.setPickMode(true).catch(() => undefined);
		}

		const state = this.getSessionState();
		this.emit({ type: "session", state });
		return state;
	}

	private requireLaunchedSession(): CaptureSession {
		if (!this.session || !this.session.isLaunched()) {
			throw new Error("Capture session is not launched.");
		}
		return this.session;
	}

	// -------------------------------------------------------------------------
	// Background Demo Execution
	// -------------------------------------------------------------------------

	async runDemoProject(request: DemoStudioRunRequest): Promise<{ runId: string }> {
		if (this.activeRun) {
			throw new Error("A demo run is already in progress.");
		}

		const project = request.project
			? request.project
			: request.projectDir
				? await loadDemoProject(request.projectDir)
				: null;

		if (!project) {
			throw new Error("Either project or projectDir is required to run a demo.");
		}

		const runId = randomUUID();
		const controller = new AbortController();
		const promise = runDemo(project, {
			runId,
			stageName: request.stageName,
			vars: request.vars,
			buildOptions: request.buildOptions,
			signal: controller.signal,
			silentLogs: true,
			onProgress: (progress) => {
				this.emit({ type: "run-progress", progress });
			},
			onLog: (entry) => {
				this.emit({ type: "log", entry });
			},
		})
			.then(() => undefined)
			.catch(() => {
				// runDemo already emits "failed" or "canceled" progress and logs before rejecting.
			})
			.finally(() => {
				if (this.activeRun?.runId === runId) {
					this.activeRun = null;
				}
			});
		this.activeRun = { runId, controller, promise };

		return { runId };
	}

	cancelRun(runId?: string): boolean {
		if (!this.activeRun) {
			return false;
		}
		if (runId && this.activeRun.runId !== runId) {
			return false;
		}
		this.activeRun.controller.abort();
		return true;
	}

	// -------------------------------------------------------------------------
	// Playwright Management
	// -------------------------------------------------------------------------

	async getPlaywrightStatus(): Promise<DemoStudioPlaywrightStatus> {
		const status = await getPlaywrightStatus();
		return {
			ready: status.resolvedExecutablePath !== null,
			source: status.source,
			executablePath: status.resolvedExecutablePath,
			browsersDir: status.browsersDir,
			systemBrowsers: status.systemBrowsers.map((browser) => ({
				name: browser.name,
				executablePath: browser.executablePath,
			})),
		};
	}

	async installPlaywrightChromium(): Promise<DemoStudioPlaywrightStatus> {
		if (this.playwrightInstallController) {
			throw new Error("Playwright Chromium installation is already in progress.");
		}
		const controller = new AbortController();
		this.playwrightInstallController = controller;
		try {
			await installPlaywrightChromium((progress) => {
				this.emit({
					type: "playwright-progress",
					message: progress.message,
					...(progress.percent !== null ? { percent: progress.percent } : {}),
				});
			}, controller.signal);
			return await this.getPlaywrightStatus();
		} finally {
			if (this.playwrightInstallController === controller) {
				this.playwrightInstallController = null;
			}
		}
	}

	// -------------------------------------------------------------------------
	// Kokoro TTS
	// -------------------------------------------------------------------------

	getKokoroStatus(): DemoStudioKokoroStatus {
		const status = getKokoroStatus();
		const cachedSet = new Set(status.cachedVoices);
		const voices = Object.entries(KOKORO_VOICE_CATALOG).map(([id, meta]) => ({
			id,
			name: meta.name,
			language: meta.language,
			gender: meta.gender,
			cached: cachedSet.has(id),
		}));

		return {
			ready: status.ready,
			packageAvailable: status.packageAvailable,
			modelCached: status.modelCached,
			modelPath: status.modelPath,
			cacheDir: status.cacheDir,
			voicesDir: status.voicesDir,
			voices,
		};
	}

	async ensureKokoroSetup(): Promise<DemoStudioKokoroStatus> {
		if (this.kokoroSetupController) {
			throw new Error("Kokoro setup is already in progress.");
		}
		const { ensureKokoroSetup } = await import("./tts/kokoro");
		const controller = new AbortController();
		this.kokoroSetupController = controller;
		try {
			await ensureKokoroSetup((progress) => {
				this.emit({
					type: "kokoro-progress",
					phase: progress.phase,
					...(progress.progress !== undefined ? { progress: progress.progress } : {}),
					...(progress.status !== undefined ? { status: progress.status } : {}),
				});
			}, controller.signal);
			return this.getKokoroStatus();
		} finally {
			if (this.kokoroSetupController === controller) {
				this.kokoroSetupController = null;
			}
		}
	}

	async previewNarration(
		input: DemoStudioPreviewNarrationInput,
	): Promise<DemoStudioPreviewNarrationResult> {
		const rendered = await renderNarration(input.text, {
			voice: input.voice,
			speed: input.speed,
		});
		try {
			const audioBuffer = await fs.readFile(rendered.path);
			return {
				audioBase64: audioBuffer.toString("base64"),
				durationMs: rendered.durationMs,
				warnings: rendered.warnings ?? [],
			};
		} finally {
			await fs.rm(rendered.path, { force: true }).catch(() => undefined);
		}
	}

	// -------------------------------------------------------------------------
	// Ollama AI Narration
	// -------------------------------------------------------------------------

	async getOllamaStatus(
		baseUrl?: string,
		requestedModel?: string,
	): Promise<DemoStudioOllamaStatus> {
		const status = await checkOllamaStatus(baseUrl);
		let recommendedModel: string | null = status.recommendedModel ?? null;

		if (status.available && status.models.length > 0) {
			try {
				recommendedModel = pickNarrationModel(status.models, requestedModel);
			} catch {
				// Keep fallback recommendation when requested model is absent or embedding-only.
			}
		}

		return {
			available: status.available,
			baseUrl: status.baseUrl,
			models: status.models.map((model) => ({
				name: model.name,
				capabilities: model.capabilities,
			})),
			recommendedModel,
		};
	}

	async streamNarration(
		request: DemoStudioOllamaStreamRequest,
	): Promise<DemoStudioOllamaStreamResult> {
		const requestId = request.requestId ?? randomUUID();
		const existing = this.ollamaControllers.get(requestId);
		if (existing) {
			existing.abort();
		}

		const controller = new AbortController();
		this.ollamaControllers.set(requestId, controller);

		try {
			const text = await streamOllamaNarration(
				request,
				(token) => {
					this.emit({
						type: "ollama-token",
						requestId,
						token,
						done: false,
					});
				},
				controller.signal,
			);
			return { requestId, text };
		} catch (error) {
			if (controller.signal.aborted || isAbortError(error)) {
				return { requestId, text: "", canceled: true };
			}
			throw error;
		} finally {
			this.ollamaControllers.delete(requestId);
			this.emit({
				type: "ollama-token",
				requestId,
				token: "",
				done: true,
			});
		}
	}

	cancelOllamaStream(requestId?: string): boolean {
		if (requestId) {
			const controller = this.ollamaControllers.get(requestId);
			if (!controller) return false;
			controller.abort();
			return true;
		}
		if (this.ollamaControllers.size === 0) return false;
		for (const controller of this.ollamaControllers.values()) {
			controller.abort();
		}
		return true;
	}

	hasActiveWork(): boolean {
		return Boolean(
			this.session ||
				this.activeRun ||
				this.playwrightInstallController ||
				this.kokoroSetupController ||
				this.ollamaControllers.size > 0,
		);
	}

	async dispose(): Promise<void> {
		const activeRunPromise = this.activeRun?.promise;
		this.cancelRun();
		this.playwrightInstallController?.abort();
		this.kokoroSetupController?.abort();
		this.cancelOllamaStream();
		await Promise.allSettled([
			this.session ? this.closeSession() : Promise.resolve(),
			activeRunPromise ?? Promise.resolve(),
		]);
		this.listeners.clear();
	}
}

export const demoStudioService = new DemoStudioService();
