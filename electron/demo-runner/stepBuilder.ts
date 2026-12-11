import type { CliStep, DemoStep, UiStep, UiTarget } from "./schema";

/** Fields a step editor may change. Omitted keys are preserved; keys explicitly set to `undefined` are cleared. */
export interface StepPatch {
	action?: UiStep["action"];
	target?: UiTarget;
	container?: UiTarget;
	pause?: number;
	value?: string;
	url?: string;
	script?: string;
	waitFor?: UiStep["waitFor"] | CliStep["waitFor"];
	condition?: UiStep["condition"];
	button?: UiStep["button"];
	typeDelay?: number;
	clear?: boolean;
	secret?: boolean;
	timeout?: number;
	command?: string;
	inputs?: CliStep["inputs"];
	capture?: CliStep["capture"];
	highlights?: CliStep["highlights"];
	cwd?: string;
	allowFailure?: boolean;
	commandEcho?: "print" | "type";
	colors?: boolean;
	background?: boolean;
	narration?: DemoStep["narration"];
}

function pickPatch<K extends keyof StepPatch>(
	patch: StepPatch,
	key: K,
	fallback: StepPatch[K],
): StepPatch[K] {
	return key in patch ? patch[key] : fallback;
}

/**
 * Merge an editor patch into an existing step and rebuild it through the
 * builders, so the result is always a well-formed `DemoStep`.
 *
 * A step's `type` is immutable: patching a CLI step only touches CLI fields.
 */
export function applyStepPatch(current: DemoStep, patch: StepPatch): DemoStep {
	if (current.type === "cli") {
		return buildCliStep({
			command: patch.command ?? current.command,
			inputs: pickPatch(patch, "inputs", current.inputs),
			waitFor: pickPatch(patch, "waitFor", current.waitFor) as CliStep["waitFor"],
			capture: pickPatch(patch, "capture", current.capture),
			pause: pickPatch(patch, "pause", current.pause),
			cwd: pickPatch(patch, "cwd", current.cwd),
			allowFailure: pickPatch(patch, "allowFailure", current.allowFailure),
			commandEcho: pickPatch(patch, "commandEcho", current.commandEcho),
			typeDelay: pickPatch(patch, "typeDelay", current.typeDelay),
			colors: pickPatch(patch, "colors", current.colors),
			highlights: pickPatch(patch, "highlights", current.highlights),
			background: pickPatch(patch, "background", current.background),
			timeout: pickPatch(patch, "timeout", current.timeout),
			narration: pickPatch(patch, "narration", current.narration),
		});
	}

	return buildUiStep({
		action: patch.action ?? current.action,
		target: pickPatch(patch, "target", current.target),
		container: pickPatch(patch, "container", current.container),
		pause: pickPatch(patch, "pause", current.pause),
		value: pickPatch(patch, "value", current.value),
		url: pickPatch(patch, "url", current.url),
		script: pickPatch(patch, "script", current.script),
		waitFor: pickPatch(patch, "waitFor", current.waitFor) as UiStep["waitFor"],
		condition: pickPatch(patch, "condition", current.condition),
		button: pickPatch(patch, "button", current.button),
		typeDelay: pickPatch(patch, "typeDelay", current.typeDelay),
		clear: pickPatch(patch, "clear", current.clear),
		secret: pickPatch(patch, "secret", current.secret),
		timeout: pickPatch(patch, "timeout", current.timeout),
		narration: pickPatch(patch, "narration", current.narration),
	});
}

export interface BuildUiStepOptions {
	action: UiStep["action"];
	target?: UiTarget;
	container?: UiTarget;
	pause?: number;
	value?: string;
	url?: string;
	waitFor?: UiStep["waitFor"];
	button?: UiStep["button"];
	script?: string;
	typeDelay?: number;
	clear?: boolean;
	secret?: boolean;
	timeout?: number;
	condition?: UiStep["condition"];
	narration?: UiStep["narration"];
}

export interface BuildCliStepOptions {
	command: string;
	inputs?: CliStep["inputs"];
	waitFor?: CliStep["waitFor"];
	capture?: CliStep["capture"];
	pause?: number;
	cwd?: string;
	allowFailure?: boolean;
	commandEcho?: "print" | "type";
	typeDelay?: number;
	colors?: boolean;
	highlights?: CliStep["highlights"];
	background?: boolean;
	timeout?: number;
	narration?: CliStep["narration"];
}

export function buildUiStep(options: BuildUiStepOptions): UiStep {
	const step: UiStep = {
		type: "ui",
		action: options.action,
	};

	if (options.target !== undefined) step.target = options.target;
	if (options.container !== undefined) step.container = options.container;
	if (options.pause !== undefined) step.pause = options.pause;
	if (options.value !== undefined) step.value = options.value;
	if (options.url !== undefined) step.url = options.url;
	if (options.waitFor !== undefined) step.waitFor = options.waitFor;
	if (options.button !== undefined) step.button = options.button;
	if (options.script !== undefined) step.script = options.script;
	if (options.typeDelay !== undefined) step.typeDelay = options.typeDelay;
	if (options.clear !== undefined) step.clear = options.clear;
	if (options.secret !== undefined) step.secret = options.secret;
	if (options.timeout !== undefined) step.timeout = options.timeout;
	if (options.condition !== undefined) step.condition = options.condition;
	if (options.narration !== undefined) step.narration = options.narration;

	return step;
}

export function buildCliStep(options: BuildCliStepOptions): CliStep {
	const step: CliStep = {
		type: "cli",
		command: options.command,
	};

	if (options.inputs !== undefined) step.inputs = options.inputs;
	if (options.waitFor !== undefined) step.waitFor = options.waitFor;
	if (options.capture !== undefined) step.capture = options.capture;
	if (options.pause !== undefined) step.pause = options.pause;
	if (options.cwd !== undefined) step.cwd = options.cwd;
	if (options.allowFailure !== undefined) step.allowFailure = options.allowFailure;
	if (options.commandEcho !== undefined) step.commandEcho = options.commandEcho;
	if (options.typeDelay !== undefined) step.typeDelay = options.typeDelay;
	if (options.colors !== undefined) step.colors = options.colors;
	if (options.highlights !== undefined) step.highlights = options.highlights;
	if (options.background !== undefined) step.background = options.background;
	if (options.timeout !== undefined) step.timeout = options.timeout;
	if (options.narration !== undefined) step.narration = options.narration;

	return step;
}
