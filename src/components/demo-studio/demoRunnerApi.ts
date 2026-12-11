import type {
	DemoStudioCliStep,
	DemoStudioEvent,
	DemoStudioKokoroStatus,
	DemoStudioKokoroVoice,
	DemoStudioOllamaStatus,
	DemoStudioPlaywrightStatus,
	DemoStudioProject,
	DemoStudioProjectSummary,
	DemoStudioSessionState,
	DemoStudioSettings,
	DemoStudioStage,
	DemoStudioStep,
	DemoStudioUiAction,
	DemoStudioUiStep,
} from "@/shared/demoStudioTypes";

export type DemoRunnerElectronBridge = Window["electronAPI"]["demoRunner"];

export interface DemoStudioSaveResult {
	project: DemoStudioProject;
	warnings: string[];
}

export type DemoStudioCreateProjectInput = Parameters<DemoRunnerElectronBridge["createProject"]>[0];

export interface DemoStudioExportFolderResult {
	targetDir?: string;
	files?: string[];
	warnings?: string[];
	canceled?: boolean;
}

export interface DemoStudioExportZipResult {
	zipPath?: string;
	warnings?: string[];
	canceled?: boolean;
}

export type DemoStudioRunOptions = Parameters<DemoRunnerElectronBridge["runProject"]>[0];

export interface DemoStudioRunResult {
	runId: string;
}

export interface DemoStudioParseStageResult {
	stage?: DemoStudioStage;
	steps?: DemoStudioStep[];
	narration?: DemoStudioStage["narration"];
	requiresAuth?: boolean;
	defaults?: Record<string, string>;
}

export interface DemoStudioKokoroPreviewResult {
	audioBase64: string;
	mimeType?: string;
	durationMs?: number;
	warnings?: string[];
}

export interface DemoStudioOllamaSuggestOptions {
	requestId?: string;
	model?: string;
	baseUrl?: string;
	steps: DemoStudioStep[];
	stageName?: string;
	projectName?: string;
	existingText?: string;
	priorScripts?: string[];
	tone?: string;
	stepIndex?: number;
}

export interface DemoStudioOllamaSuggestResult {
	requestId?: string;
	text: string;
	canceled?: boolean;
}

/** Static 28-voice Kokoro catalog used until `kokoroStatus()` returns live cache metadata. */
export const KOKORO_VOICES_FALLBACK: DemoStudioKokoroVoice[] = [
	{ id: "af_heart", name: "Heart", language: "en-us", gender: "Female", cached: false },
	{ id: "af_alloy", name: "Alloy", language: "en-us", gender: "Female", cached: false },
	{ id: "af_aoede", name: "Aoede", language: "en-us", gender: "Female", cached: false },
	{ id: "af_bella", name: "Bella", language: "en-us", gender: "Female", cached: false },
	{ id: "af_jessica", name: "Jessica", language: "en-us", gender: "Female", cached: false },
	{ id: "af_kore", name: "Kore", language: "en-us", gender: "Female", cached: false },
	{ id: "af_nicole", name: "Nicole", language: "en-us", gender: "Female", cached: false },
	{ id: "af_nova", name: "Nova", language: "en-us", gender: "Female", cached: false },
	{ id: "af_river", name: "River", language: "en-us", gender: "Female", cached: false },
	{ id: "af_sarah", name: "Sarah", language: "en-us", gender: "Female", cached: false },
	{ id: "af_sky", name: "Sky", language: "en-us", gender: "Female", cached: false },
	{ id: "am_adam", name: "Adam", language: "en-us", gender: "Male", cached: false },
	{ id: "am_echo", name: "Echo", language: "en-us", gender: "Male", cached: false },
	{ id: "am_eric", name: "Eric", language: "en-us", gender: "Male", cached: false },
	{ id: "am_fenrir", name: "Fenrir", language: "en-us", gender: "Male", cached: false },
	{ id: "am_liam", name: "Liam", language: "en-us", gender: "Male", cached: false },
	{ id: "am_michael", name: "Michael", language: "en-us", gender: "Male", cached: false },
	{ id: "am_onyx", name: "Onyx", language: "en-us", gender: "Male", cached: false },
	{ id: "am_puck", name: "Puck", language: "en-us", gender: "Male", cached: false },
	{ id: "am_santa", name: "Santa", language: "en-us", gender: "Male", cached: false },
	{ id: "bf_alice", name: "Alice", language: "en-gb", gender: "Female", cached: false },
	{ id: "bf_emma", name: "Emma", language: "en-gb", gender: "Female", cached: false },
	{ id: "bf_isabella", name: "Isabella", language: "en-gb", gender: "Female", cached: false },
	{ id: "bf_lily", name: "Lily", language: "en-gb", gender: "Female", cached: false },
	{ id: "bm_daniel", name: "Daniel", language: "en-gb", gender: "Male", cached: false },
	{ id: "bm_fable", name: "Fable", language: "en-gb", gender: "Male", cached: false },
	{ id: "bm_george", name: "George", language: "en-gb", gender: "Male", cached: false },
	{ id: "bm_lewis", name: "Lewis", language: "en-gb", gender: "Male", cached: false },
];

export function getDemoRunnerBridge(): DemoRunnerElectronBridge | undefined {
	if (typeof window === "undefined") return undefined;
	return window.electronAPI?.demoRunner;
}

function requireBridge(): DemoRunnerElectronBridge {
	const bridge = getDemoRunnerBridge();
	if (!bridge) {
		throw new Error("Demo Studio bridge is unavailable in this environment.");
	}
	return bridge;
}

function unwrapIpcSuccess<
	T extends { success: true } | { success: false; canceled?: boolean; error?: string },
>(value: T): Extract<T, { success: true }> {
	if (!value.success) {
		throw new Error(value.error ?? "Demo Studio request failed.");
	}
	return value as Extract<T, { success: true }>;
}

export const demoRunnerApi = {
	isAvailable: (): boolean => Boolean(getDemoRunnerBridge()),

	listProjects: async (): Promise<DemoStudioProjectSummary[]> =>
		unwrapIpcSuccess(await requireBridge().listProjects()).projects,

	createProject: async (input: DemoStudioCreateProjectInput): Promise<DemoStudioSaveResult> => {
		const result = unwrapIpcSuccess(await requireBridge().createProject(input));
		return { project: result.project, warnings: result.warnings };
	},

	loadProject: async (projectDirOrManifestPath: string): Promise<DemoStudioProject> =>
		unwrapIpcSuccess(await requireBridge().loadProject(projectDirOrManifestPath)).project,

	saveProject: async (project: DemoStudioProject): Promise<DemoStudioSaveResult> => {
		const result = unwrapIpcSuccess(await requireBridge().saveProject(project));
		return { project: result.project, warnings: result.warnings };
	},

	deleteProject: async (projectDir: string): Promise<void> => {
		unwrapIpcSuccess(await requireBridge().deleteProject(projectDir));
	},

	importYaml: async (
		filePath?: string,
		options?: { name?: string; linkedRecordlyProjectPath?: string },
	): Promise<DemoStudioSaveResult | null> => {
		const bridge = requireBridge();
		let targetPath = filePath;
		if (!targetPath) {
			const picked = await bridge.pickImportFolder();
			if (!picked.success) {
				if (picked.canceled) return null;
				throw new Error(picked.error ?? "Failed to pick import folder.");
			}
			targetPath = picked.path;
		}
		const result = unwrapIpcSuccess(await bridge.importProject(targetPath, options));
		return { project: result.project, warnings: result.warnings };
	},

	exportFolder: async (
		projectOrDir: string | DemoStudioProject,
		targetDir?: string,
		options?: { includeMetadata?: boolean },
	): Promise<DemoStudioExportFolderResult> => {
		const bridge = requireBridge();
		let resolvedDir = targetDir;
		if (!resolvedDir) {
			const picked = await bridge.pickExportFolder();
			if (!picked.success) {
				if (picked.canceled) return { canceled: true };
				throw new Error(picked.error ?? "Failed to pick export folder.");
			}
			resolvedDir = picked.path;
		}
		const result = unwrapIpcSuccess(
			await bridge.exportFolder(projectOrDir, resolvedDir, options),
		);
		return {
			targetDir: result.targetDir,
			files: result.files,
			warnings: result.warnings,
		};
	},

	exportZip: async (
		projectOrDir: string | DemoStudioProject,
		targetZipPath?: string,
		options?: { includeMetadata?: boolean; rootFolderName?: string },
	): Promise<DemoStudioExportZipResult> => {
		const bridge = requireBridge();
		let resolvedZipPath = targetZipPath;
		if (!resolvedZipPath) {
			const defaultName =
				typeof projectOrDir === "string"
					? undefined
					: projectOrDir.slug || projectOrDir.name;
			const picked = await bridge.pickExportZip(defaultName);
			if (!picked.success) {
				if (picked.canceled) return { canceled: true };
				throw new Error(picked.error ?? "Failed to pick export ZIP path.");
			}
			resolvedZipPath = picked.path;
		}
		const result = unwrapIpcSuccess(
			await bridge.exportZip(projectOrDir, resolvedZipPath, options),
		);
		return {
			zipPath: result.zipPath,
			warnings: result.warnings,
		};
	},

	pickElectronApp: async (): Promise<string | null> => {
		const picked = await requireBridge().pickElectronApp();
		if (!picked.success) {
			if (picked.canceled) return null;
			throw new Error(picked.error ?? "Failed to select Electron application.");
		}
		return picked.path;
	},

	serializeStage: async (stage: DemoStudioStage): Promise<string> =>
		unwrapIpcSuccess(await requireBridge().serializeStageYaml(stage)).yaml,

	parseStage: async (
		yamlText: string,
		stageContext?: Partial<DemoStudioStage>,
	): Promise<DemoStudioParseStageResult> => {
		const parsed = unwrapIpcSuccess(await requireBridge().parseStageYaml(yamlText)).stage;
		const isAuth = stageContext?.kind === "auth" || parsed.name === "_auth";
		const stage: DemoStudioStage = {
			id: stageContext?.id ?? crypto.randomUUID(),
			name: parsed.name,
			title: stageContext?.title,
			kind: isAuth ? "auth" : "stage",
			requiresAuth: isAuth ? false : (parsed.requiresAuth ?? false),
			collapsed: stageContext?.collapsed,
			narration: parsed.narration,
			defaults: parsed.defaults,
			steps: parsed.steps,
		};
		return {
			stage,
			steps: parsed.steps,
			narration: parsed.narration,
			requiresAuth: parsed.requiresAuth,
			defaults: parsed.defaults,
		};
	},

	runProject: async (options: DemoStudioRunOptions): Promise<DemoStudioRunResult> => {
		const result = unwrapIpcSuccess(await requireBridge().runProject(options));
		return { runId: result.runId };
	},

	cancelRun: async (runId?: string): Promise<boolean> =>
		unwrapIpcSuccess(await requireBridge().cancelRun(runId)).canceled,

	sessionLaunch: async (config?: {
		url?: string;
		browserSettings?: DemoStudioSettings["browser"];
	}): Promise<DemoStudioSessionState> =>
		unwrapIpcSuccess(await requireBridge().launchSession(config)).state,

	sessionClose: async (): Promise<DemoStudioSessionState> =>
		unwrapIpcSuccess(await requireBridge().closeSession()).state,

	getSessionState: async (): Promise<DemoStudioSessionState> =>
		unwrapIpcSuccess(await requireBridge().getSessionState()).state,

	sessionSetMode: async (modes: {
		pickMode?: boolean;
		recordMode?: boolean;
	}): Promise<DemoStudioSessionState> =>
		unwrapIpcSuccess(await requireBridge().setSessionMode(modes)).state,

	sessionGoto: async (url: string): Promise<DemoStudioSessionState> =>
		unwrapIpcSuccess(await requireBridge().gotoUrl(url)).state,

	sessionReplayStep: async (
		step: DemoStudioStep,
		options?: { defaults?: Record<string, string>; vars?: Record<string, string> },
	): Promise<{ ok: boolean; state?: DemoStudioSessionState; error?: string }> => {
		const result = await requireBridge().replayStep(step, options);
		if (!result.success) {
			return { ok: false, error: result.error };
		}
		return { ok: true, state: result.state };
	},

	replayStage: async (
		steps: DemoStudioStep[],
		options?: { defaults?: Record<string, string>; vars?: Record<string, string> },
	): Promise<DemoStudioSessionState> =>
		unwrapIpcSuccess(await requireBridge().replayStage(steps, options)).state,

	playwrightStatus: async (): Promise<DemoStudioPlaywrightStatus> =>
		unwrapIpcSuccess(await requireBridge().getPlaywrightStatus()).status,

	playwrightInstall: async (): Promise<DemoStudioPlaywrightStatus> =>
		unwrapIpcSuccess(await requireBridge().installPlaywrightChromium()).status,

	kokoroStatus: async (): Promise<DemoStudioKokoroStatus> =>
		unwrapIpcSuccess(await requireBridge().getKokoroStatus()).status,

	kokoroInstall: async (): Promise<DemoStudioKokoroStatus> =>
		unwrapIpcSuccess(await requireBridge().ensureKokoroSetup()).status,

	kokoroPreview: async (options: {
		text: string;
		voice?: string;
		speed?: number;
	}): Promise<DemoStudioKokoroPreviewResult> => {
		const result = unwrapIpcSuccess(await requireBridge().previewNarration(options));
		return {
			audioBase64: result.audioBase64,
			mimeType: "audio/wav",
			durationMs: result.durationMs,
			warnings: result.warnings,
		};
	},

	ollamaStatus: async (
		baseUrl?: string,
		requestedModel?: string,
	): Promise<DemoStudioOllamaStatus> =>
		unwrapIpcSuccess(await requireBridge().getOllamaStatus(baseUrl, requestedModel)).status,

	ollamaSuggest: async (
		options: DemoStudioOllamaSuggestOptions,
	): Promise<DemoStudioOllamaSuggestResult> => {
		const steps = options.steps.map((step) => {
			const summary = summarizeDemoStep(step);
			const description = summary.subtitle
				? `${summary.title}: ${summary.subtitle}`
				: summary.title;
			return {
				description,
				...(step.type === "ui" ? { action: step.action } : { command: step.command }),
				...(step.pause !== undefined ? { durationMs: Math.round(step.pause * 1000) } : {}),
			};
		});
		const result = unwrapIpcSuccess(
			await requireBridge().streamNarration({
				requestId: options.requestId,
				steps,
				stepIndex: options.stepIndex,
				demoName: options.projectName,
				stageName: options.stageName,
				priorScripts: options.priorScripts,
				tone: options.tone,
				instructions: options.existingText
					? `Current stage script for context (refine or replace): ${options.existingText}`
					: undefined,
				model: options.model,
				baseUrl: options.baseUrl,
			}),
		);
		return {
			requestId: result.requestId,
			text: result.text,
			canceled: result.canceled,
		};
	},

	cancelOllamaStream: async (requestId?: string): Promise<boolean> =>
		unwrapIpcSuccess(await requireBridge().cancelOllamaStream(requestId)).canceled,

	subscribeEvents: (listener: (event: DemoStudioEvent) => void): (() => void) => {
		const bridge = getDemoRunnerBridge();
		if (!bridge) return () => undefined;
		return bridge.onEvent(listener);
	},
};

export function createDefaultUiStep(action: DemoStudioUiAction = "click"): DemoStudioUiStep {
	if (action === "pause") {
		return { type: "ui", action, pause: 1.5 };
	}
	if (action === "wait") {
		return { type: "ui", action, pause: 1 };
	}
	if (action === "goto" || action === "spaNavigate") {
		return { type: "ui", action, url: "https://example.com", pause: 0.5 };
	}
	if (action === "type" || action === "fill") {
		return { type: "ui", action, target: { role: "textbox" }, value: "", pause: 0.3 };
	}
	if (action === "select") {
		return { type: "ui", action, target: { role: "combobox" }, value: "", pause: 0.3 };
	}
	if (action === "press") {
		return { type: "ui", action, value: "Enter", pause: 0.3 };
	}
	if (action === "scroll") {
		return { type: "ui", action, value: "400", pause: 0.4 };
	}
	if (action === "evaluate") {
		return { type: "ui", action, script: "() => {}", pause: 0.3 };
	}
	return { type: "ui", action, target: {}, pause: 0.3 };
}

export function createDefaultCliStep(): DemoStudioCliStep {
	return {
		type: "cli",
		command: "echo 'Hello Recordly'",
		commandEcho: "type",
		colors: true,
		pause: 0.5,
	};
}

export function createDefaultStage(
	name: string,
	kind: "stage" | "auth" = "stage",
): DemoStudioStage {
	return {
		id: crypto.randomUUID(),
		name,
		title: kind === "auth" ? "Auth Preamble" : undefined,
		kind,
		requiresAuth: false,
		steps: [],
	};
}

export function summarizeDemoStep(step: DemoStudioStep): {
	badge: string;
	title: string;
	subtitle?: string;
} {
	if (step.type === "cli") {
		return {
			badge: "CLI",
			title: step.command.trim() || "(empty command)",
			subtitle: step.cwd ? `cwd: ${step.cwd}` : undefined,
		};
	}

	if (step.action === "pause" || step.action === "wait") {
		const conditionLabel = step.condition?.target
			? formatTargetSummary(step.condition.target)
			: step.waitFor?.text || step.waitFor?.selector || step.waitFor?.url;
		return {
			badge: "WAIT",
			title: `${step.pause ?? 1}s${conditionLabel ? ` · ${conditionLabel}` : ""}`,
		};
	}

	const targetLabel = step.target ? formatTargetSummary(step.target) : undefined;
	const legacyStep = step as DemoStudioUiStep & { text?: string; key?: string };
	const rawValue = step.value ?? legacyStep.text ?? legacyStep.key;
	const valueLabel = step.secret ? "••••••" : rawValue || undefined;
	const detail = step.url ?? valueLabel ?? targetLabel ?? (step.script?.trim() || undefined);
	return {
		badge: "UI",
		title: step.action,
		subtitle: detail || undefined,
	};
}

export function formatTargetSummary(target: NonNullable<DemoStudioUiStep["target"]>): string {
	if (target.testId) return `[data-testid="${target.testId}"]`;
	if (target.role && target.name) return `${target.role} "${target.name}"`;
	if (target.role) return `role=${target.role}`;
	if (target.label) return `label="${target.label}"`;
	if (target.placeholder) return `placeholder="${target.placeholder}"`;
	if (target.text) return `text="${target.text}"`;
	if (target.css) return target.css;
	return "untargeted";
}
