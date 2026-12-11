export type DemoStudioBrowserKind = "chromium" | "firefox" | "webkit" | "electron";

export type DemoStudioMode = "idle" | "recording" | "picking" | "replaying" | "running";

export interface DemoStudioTargetBase {
	text?: string;
	role?: string;
	name?: string;
	testId?: string;
	css?: string;
	label?: string;
	placeholder?: string;
	first?: boolean;
	nth?: number;
	exact?: boolean;
	frameSelectors?: string[];
}

export interface DemoStudioTarget extends DemoStudioTargetBase {
	fallbacks?: DemoStudioTargetBase[];
}

export type DemoStudioUiAction =
	| "goto"
	| "click"
	| "doubleClick"
	| "hover"
	| "scroll"
	| "type"
	| "press"
	| "select"
	| "fill"
	| "spaNavigate"
	| "evaluate"
	| "pause"
	| "wait";

export interface DemoStudioStepNarration {
	text: string;
	voice?: string;
	speed?: number;
	timing?: "before_action" | "after_action";
	waitForCompletion?: boolean;
}

export interface DemoStudioStageNarration {
	text: string;
	voice?: string;
	speed?: number;
}

export interface DemoStudioCliInput {
	value: string;
	pause?: number;
	secret?: boolean;
	waitFor?:
		| string
		| {
				text?: string;
				regex?: string;
				timeout?: number;
		  };
}

export interface DemoStudioCliHighlight {
	pause?: number;
	text?: string;
	line?: number;
	occurrence?: number;
}

export interface DemoStudioCliStep {
	type: "cli";
	command: string;
	inputs?: DemoStudioCliInput[];
	waitFor?: {
		text?: string;
		regex?: string;
		timeout?: number;
	};
	capture?: Record<string, { regex: string; secret?: boolean }>;
	pause?: number;
	commandEcho?: "print" | "type";
	typeDelay?: number;
	colors?: boolean;
	highlights?: DemoStudioCliHighlight[];
	cwd?: string;
	allowFailure?: boolean;
	background?: boolean;
	timeout?: number;
	narration?: DemoStudioStepNarration;
}

export interface DemoStudioUiStep {
	type: "ui";
	action: DemoStudioUiAction;
	url?: string;
	target?: DemoStudioTarget;
	container?: DemoStudioTarget;
	button?: "left" | "right" | "middle";
	value?: string;
	script?: string;
	waitFor?: {
		text?: string;
		selector?: string;
		url?: string;
		timeout?: number;
	};
	pause?: number;
	typeDelay?: number;
	clear?: boolean;
	secret?: boolean;
	timeout?: number;
	condition?: {
		type: "visible";
		target: DemoStudioTarget;
		timeout?: number;
	};
	narration?: DemoStudioStepNarration;
}

export type DemoStudioStep = DemoStudioCliStep | DemoStudioUiStep;

export interface DemoStudioSettings {
	output?: string;
	defaultPause?: number;
	browser?: {
		headless?: boolean;
		width?: number;
		height?: number;
		browser?: DemoStudioBrowserKind;
		url?: string;
		highlights?: boolean;
		typeDelay?: number;
		timeout?: number;
		electron?: {
			app?: string;
			args?: string[];
			executablePath?: string;
			cwd?: string;
			env?: Record<string, string>;
			fullscreen?: boolean;
			display?: "internal" | "primary";
		};
	};
	terminal?: {
		cols?: number;
		rows?: number;
		colors?: boolean;
		commandEcho?: "print" | "type";
		typeDelay?: number;
		prompt?: string;
		cwd?: string;
		backgroundColor?: string;
		foregroundColor?: string;
		allowFailure?: boolean;
		wordWrap?: boolean;
		timeout?: number;
	};
	recording?: {
		browser?: boolean;
		terminal?: boolean;
		terminalVideo?: boolean;
	};
	auth?: {
		preamble?: string;
	};
	strictVariables?: boolean;
	logSecrets?: boolean;
}

export interface DemoStudioStage {
	id: string;
	name: string;
	title?: string;
	kind: "stage" | "auth";
	requiresAuth: boolean;
	collapsed?: boolean;
	narration?: DemoStudioStageNarration;
	defaults?: Record<string, string>;
	steps: DemoStudioStep[];
}

export interface DemoStudioProject {
	id: string;
	name: string;
	slug: string;
	description?: string;
	projectDir: string;
	manifestPath: string;
	metadataPath: string;
	defaults?: Record<string, string>;
	settings?: DemoStudioSettings;
	replaySettings?: DemoStudioSettings;
	linkedRecordlyProjectPath?: string;
	stages: DemoStudioStage[];
	createdAt: string;
	updatedAt: string;
}

export interface DemoStudioProjectSummary {
	id: string;
	name: string;
	slug: string;
	description?: string;
	projectDir: string;
	manifestPath: string;
	stageCount: number;
	stepCount: number;
	linkedRecordlyProjectPath?: string;
	createdAt: string;
	updatedAt: string;
}

export interface DemoStudioTargetCandidate {
	target: DemoStudioTarget;
	score: number;
	label: string;
	matches?: number;
}

export interface DemoStudioPickedElement {
	testId?: string;
	role?: string;
	name?: string;
	label?: string;
	placeholder?: string;
	css?: string;
	text?: string;
	tagName?: string;
	roleCount?: number;
	rect?: { x: number; y: number; width: number; height: number };
	candidates: DemoStudioTargetCandidate[];
}

export interface DemoStudioSessionState {
	launched: boolean;
	pickMode: boolean;
	recordMode: boolean;
	currentUrl?: string;
	browser?: DemoStudioBrowserKind;
}

export interface DemoStudioLogEntry {
	id: string;
	timestamp: string;
	level: "info" | "warn" | "error" | "debug" | "success";
	message: string;
}

export interface DemoStudioRunProgress {
	runId: string;
	status:
		| "preparing"
		| "running"
		| "rendering-terminal"
		| "synthesizing-tts"
		| "stitching"
		| "completed"
		| "failed"
		| "canceled";
	stepIndex?: number;
	totalSteps?: number;
	stageName?: string;
	message: string;
	recordlyProjectPath?: string;
	videoPath?: string;
	error?: string;
}

export interface DemoStudioPlaywrightStatus {
	ready: boolean;
	source: "playwright" | "system" | "none";
	executablePath: string | null;
	browsersDir: string;
	systemBrowsers: Array<{ name: string; executablePath: string }>;
}

export interface DemoStudioKokoroVoice {
	id: string;
	name: string;
	language: string;
	gender: string;
	cached: boolean;
}

export interface DemoStudioKokoroStatus {
	ready: boolean;
	packageAvailable: boolean;
	modelCached: boolean;
	modelPath: string;
	cacheDir: string;
	voicesDir: string;
	voices: DemoStudioKokoroVoice[];
}

export interface DemoStudioOllamaStatus {
	available: boolean;
	baseUrl: string;
	models: Array<{ name: string; size?: number; capabilities?: string[] }>;
	recommendedModel: string | null;
}

export type DemoStudioEvent =
	| { type: "session"; state: DemoStudioSessionState }
	| { type: "picked"; payload: DemoStudioPickedElement }
	| { type: "auto-step"; step: DemoStudioStep; warnings: string[] }
	| { type: "log"; entry: DemoStudioLogEntry }
	| { type: "run-progress"; progress: DemoStudioRunProgress }
	| { type: "playwright-progress"; message: string; percent?: number }
	| {
			type: "kokoro-progress";
			phase: "model" | "voices" | "done";
			progress?: number;
			status?: string;
	  }
	| { type: "ollama-token"; requestId: string; token: string; done: boolean };
