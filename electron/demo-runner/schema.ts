import { z } from "zod";

/**
 * Reserved stage name for the authentication preamble. A stage with this name is
 * excluded from `includes` and is instead prepended to any stage whose
 * `requiresAuth` is true. Single source of truth for the `_auth` convention.
 */
export const AUTH_STAGE_NAME = "_auth";

/** Path used for the auth preamble when `settings.auth.preamble` is unset. */
export const DEFAULT_AUTH_PREAMBLE = `stages/${AUTH_STAGE_NAME}.yaml`;

const baseTargetFields = {
	text: z.string().optional(),
	role: z.string().optional(),
	name: z.string().optional(),
	testId: z.string().optional(),
	css: z.string().optional(),
	label: z.string().optional(),
	/** Match by placeholder attribute (inputs). */
	placeholder: z.string().optional(),
	/** When multiple elements match, use the first one (Playwright .first()). */
	first: z.boolean().optional(),
	/** When multiple elements match, use the nth match (Playwright .nth(), 0-based). */
	nth: z.number().int().nonnegative().optional(),
	/** Exact text/name matching for Playwright locators. */
	exact: z.boolean().optional(),
	/** Ordered iframe CSS selectors to traverse before resolving the target. */
	frameSelectors: z.array(z.string()).optional(),
};

const fallbackTargetSchema = z.object(baseTargetFields).strict();

export const targetSchema = z
	.object({
		...baseTargetFields,
		/** Fallback target locators tried if the primary target does not match. */
		fallbacks: z.array(fallbackTargetSchema).optional(),
	})
	.strict();

export const narrationSchema = z
	.object({
		text: z.string(),
		voice: z.string().optional(),
		speed: z.number().optional(),
		timing: z.enum(["before_action", "after_action"]).optional(),
		waitForCompletion: z.boolean().optional(),
	})
	.strict();

export const stageNarrationSchema = z
	.object({
		text: z.string(),
		voice: z.string().optional(),
		speed: z.number().optional(),
	})
	.strict();

const waitConditionSchema = z
	.object({
		type: z.literal("visible"),
		target: targetSchema,
		timeout: z.number().optional(),
	})
	.strict();

const cliWaitForSchema = z
	.object({
		text: z.string().optional(),
		regex: z.string().optional(),
		timeout: z.number().optional(),
	})
	.strict();

const cliInputSchema = z
	.object({
		value: z.string(),
		pause: z.number().optional(),
		secret: z.boolean().optional(),
		waitFor: z.union([z.string(), cliWaitForSchema]).optional(),
	})
	.strict();

const cliHighlightSchema = z
	.object({
		/** Seconds to wait before applying this highlight. */
		pause: z.number().optional(),
		/** Substring to highlight in the output. */
		text: z.string().optional(),
		/** 1-based line number to highlight entirely. */
		line: z.number().int().positive().optional(),
		/** Which match of `text` to highlight (1-based, default 1). */
		occurrence: z.number().int().positive().optional(),
	})
	.strict();

const uiWaitForSchema = z
	.object({
		text: z.string().optional(),
		selector: z.string().optional(),
		url: z.string().optional(),
		timeout: z.number().optional(),
	})
	.strict();

export const cliStepSchema = z
	.object({
		type: z.literal("cli"),
		command: z.string(),
		inputs: z.array(cliInputSchema).optional(),
		waitFor: cliWaitForSchema.optional(),
		capture: z
			.record(
				z.string(),
				z.object({ regex: z.string(), secret: z.boolean().optional() }).strict(),
			)
			.optional(),
		pause: z.number().optional(),
		/** print = show full command line at once; type = char-by-char (default from settings). */
		commandEcho: z.enum(["print", "type"]).optional(),
		/** ms per character when commandEcho is type. */
		typeDelay: z.number().optional(),
		/** Override settings.terminal.colors for this step's command line. */
		colors: z.boolean().optional(),
		/** Sequential text/line highlights in command output (for narration). */
		highlights: z.array(cliHighlightSchema).optional(),
		/** Working directory for this step (default: tracked cwd / settings.terminal.cwd). */
		cwd: z.string().optional(),
		/** When true, non-zero exit codes do not fail the demo (for narrating expected failures). */
		allowFailure: z.boolean().optional(),
		/**
		 * When true, start the command and continue without waiting for it to exit.
		 * The process is killed automatically when the demo ends.
		 */
		background: z.boolean().optional(),
		timeout: z.number().optional(),
		narration: narrationSchema.optional(),
	})
	.strict();

const uiActionSchema = z.enum([
	"goto",
	"click",
	"doubleClick",
	"hover",
	"scroll",
	"type",
	"press",
	"select",
	"fill",
	"spaNavigate",
	"evaluate",
	"pause",
	"wait",
]);

export const uiStepSchema = z
	.object({
		type: z.literal("ui"),
		action: uiActionSchema,
		url: z.string().optional(),
		target: targetSchema.optional(),
		/**
		 * Which scroll container to scroll (scroll action only).
		 *
		 * Pages often have several scrollers — a page scroller plus scrollable
		 * panels. Without this, scrolling acts on the target's nearest scrollable
		 * ancestor, which may not be the one that needs to move. Naming the
		 * container also lets replay scroll a virtualised list until a row that is
		 * not yet in the DOM appears.
		 */
		container: targetSchema.optional(),
		button: z.enum(["left", "right", "middle"]).optional(),
		value: z.string().optional(),
		script: z.string().optional(),
		waitFor: uiWaitForSchema.optional(),
		pause: z.number().optional(),
		/** ms between keystrokes for type action (default 80). */
		typeDelay: z.number().optional(),
		/** When true, clear the field's existing value before typing (default false). */
		clear: z.boolean().optional(),
		/** When true, mask the typed/filled value in logs and recordings. */
		secret: z.boolean().optional(),
		timeout: z.number().optional(),
		/** Conditional wait: wait until the target is visible instead of a fixed pause. */
		condition: waitConditionSchema.optional(),
		narration: narrationSchema.optional(),
	})
	.strict();

export const stepSchema = z.discriminatedUnion("type", [cliStepSchema, uiStepSchema]);

const electronSettingsSchema = z
	.object({
		/** Path to the app's main entry script, e.g. "main.js" or "." for the app root. */
		app: z.string().optional(),
		/** Additional CLI args passed to the Electron app. */
		args: z.array(z.string()).optional(),
		/** Override the Electron binary (defaults to node_modules/.bin/electron). */
		executablePath: z.string().optional(),
		/** Working directory to launch the app from. */
		cwd: z.string().optional(),
		/** Extra environment variables visible to the Electron process. */
		env: z.record(z.string(), z.string()).optional(),
		/** Force all windows into native fullscreen right after launch (default false). */
		fullscreen: z.boolean().optional(),
		/**
		 * Move all windows onto this display before applying fullscreen (default:
		 * leave windows wherever Electron places them). 'internal' targets the
		 * built-in laptop display; 'primary' targets the OS primary display.
		 */
		display: z.enum(["internal", "primary"]).optional(),
	})
	.strict()
	.optional();

const browserSettingsSchema = z
	.object({
		headless: z.boolean().optional(),
		width: z.number().optional(),
		height: z.number().optional(),
		browser: z.enum(["chromium", "firefox", "webkit", "electron"]).optional(),
		/** Initial URL to open on launch (ignored for Electron targets). */
		url: z.string().optional(),
		highlights: z.boolean().optional(),
		/** ms between keystrokes for type action (default 80). */
		typeDelay: z.number().optional(),
		timeout: z.number().optional(),
		/** Electron app launch config, used when browser: electron. */
		electron: electronSettingsSchema,
	})
	.strict()
	.optional();

const terminalSettingsSchema = z
	.object({
		cols: z.number().optional(),
		rows: z.number().optional(),
		/** ANSI colors for prompt and command line (default true). */
		colors: z.boolean().optional(),
		/** print = full command line at once; type = char-by-char before execution. */
		commandEcho: z.enum(["print", "type"]).optional(),
		/** ms per character when commandEcho is type (default 35). */
		typeDelay: z.number().optional(),
		prompt: z.string().optional(),
		/** Initial working directory for CLI steps (supports ${VAR}). */
		cwd: z.string().optional(),
		/** Terminal MP4 background color (default #1a1a1a). Use #ffffff for white. */
		backgroundColor: z.string().optional(),
		/** Terminal MP4 default text color when ANSI is stripped (default #e6e6e6). */
		foregroundColor: z.string().optional(),
		/** When true, CLI steps with non-zero exit codes do not fail the demo. */
		allowFailure: z.boolean().optional(),
		/** Soft-wrap long lines at terminal width in terminal.mp4 (default true). */
		wordWrap: z.boolean().optional(),
		timeout: z.number().optional(),
	})
	.strict()
	.optional();

const recordingSettingsSchema = z
	.object({
		browser: z.boolean().optional(),
		terminal: z.boolean().optional(),
		/** Render terminal.mp4 from cast on finalize (requires ffmpeg). Default true. */
		terminalVideo: z.boolean().optional(),
	})
	.strict()
	.optional();

const authSettingsSchema = z
	.object({
		/** Stage YAML prepended before --stage runs that require auth (default: stages/_auth.yaml). */
		preamble: z.string().optional(),
	})
	.strict()
	.optional();

export const settingsSchema = z
	.object({
		output: z.string().optional(),
		defaultPause: z.number().optional(),
		browser: browserSettingsSchema,
		terminal: terminalSettingsSchema,
		recording: recordingSettingsSchema,
		auth: authSettingsSchema,
		strictVariables: z.boolean().optional(),
		logSecrets: z.boolean().optional(),
	})
	.strict()
	.optional();

export const demoConfigSchema = z
	.object({
		name: z.string(),
		defaults: z.record(z.string(), z.string()).optional(),
		settings: settingsSchema,
		includes: z.array(z.string()).optional(),
		steps: z.array(stepSchema).optional(),
		/**
		 * When false, --stage runs skip the auth preamble (e.g. opening stages that log in).
		 * Defaults to true for stage files.
		 */
		requiresAuth: z.boolean().optional(),
		/** Stage-level narration script and voice configuration. */
		narration: stageNarrationSchema.optional(),
	})
	.strict();

export type DemoConfig = z.infer<typeof demoConfigSchema>;
export type DemoStep = z.infer<typeof stepSchema>;
export type CliStep = z.infer<typeof cliStepSchema>;
export type UiStep = z.infer<typeof uiStepSchema>;
export type UiTarget = z.infer<typeof targetSchema>;
export type StageNarrationConfig = z.infer<typeof stageNarrationSchema>;
export type StepNarrationConfig = z.infer<typeof narrationSchema>;
export type DemoSettings = NonNullable<z.infer<typeof settingsSchema>>;
export type BrowserSettings = NonNullable<z.infer<typeof browserSettingsSchema>>;
export type TerminalSettings = NonNullable<z.infer<typeof terminalSettingsSchema>>;
export type ElectronSettings = NonNullable<z.infer<typeof electronSettingsSchema>>;

const TARGET_REQUIRED_ACTIONS = new Set([
	"click",
	"doubleClick",
	"hover",
	"type",
	"select",
	"fill",
]);
const URL_REQUIRED_ACTIONS = new Set(["goto", "spaNavigate"]);
const SCRIPT_REQUIRED_ACTIONS = new Set(["evaluate"]);

function hasTargetStrategy(target: z.infer<typeof fallbackTargetSchema>): boolean {
	return Boolean(
		target.text ??
			target.role ??
			target.name ??
			target.testId ??
			target.css ??
			target.label ??
			target.placeholder,
	);
}

function validateTargetFields(
	target: z.infer<typeof fallbackTargetSchema>,
	label: string,
	stepNum: number,
	errors: string[],
): void {
	if (!hasTargetStrategy(target)) {
		errors.push(
			`Step ${stepNum}: ${label} must include at least one locator strategy (text, role, name, testId, css, placeholder, or label).`,
		);
	} else if (target.first === true && target.nth !== undefined) {
		errors.push(
			`Step ${stepNum}: ${label} cannot set both first and nth; use one disambiguation strategy.`,
		);
	}
}

function validateTarget(target: UiTarget, label: string, stepNum: number, errors: string[]): void {
	validateTargetFields(target, label, stepNum, errors);
	target.fallbacks?.forEach((fallback, fallbackIndex) => {
		validateTargetFields(fallback, `${label} fallback ${fallbackIndex + 1}`, stepNum, errors);
	});
}

function validateStepSemantics(step: DemoStep, index: number): string[] {
	const stepNum = index + 1;
	const errors: string[] = [];

	if (step.type === "cli") {
		if (!step.command.trim()) {
			errors.push(`Step ${stepNum}: CLI step requires a command.`);
		}

		step.highlights?.forEach((highlight, highlightIndex) => {
			const hasText = highlight.text !== undefined && highlight.text.length > 0;
			const hasLine = highlight.line !== undefined;
			if (!hasText && !hasLine) {
				errors.push(
					`Step ${stepNum}: CLI highlight ${highlightIndex + 1} requires text or line.`,
				);
			}
		});

		return errors;
	}

	const { action } = step;

	if (URL_REQUIRED_ACTIONS.has(action) && !step.url) {
		errors.push(`Step ${stepNum}: UI ${action} requires a url.`);
	}

	if (SCRIPT_REQUIRED_ACTIONS.has(action) && !step.script) {
		errors.push(`Step ${stepNum}: UI evaluate requires a script.`);
	}

	if (TARGET_REQUIRED_ACTIONS.has(action)) {
		if (!step.target) {
			errors.push(`Step ${stepNum}: UI ${action} requires a target.`);
		} else {
			validateTarget(step.target, `UI ${action} target`, stepNum, errors);
		}
	} else if (step.target) {
		validateTarget(step.target, `UI ${action} target`, stepNum, errors);
	}

	if (step.container) {
		validateTarget(step.container, `UI ${action} container`, stepNum, errors);
	}

	if (action === "scroll") {
		const hasScrollValue = step.value !== undefined && step.value.trim().length > 0;
		if (!step.target && !step.container && !hasScrollValue) {
			errors.push(`Step ${stepNum}: UI scroll requires a target, container, or value.`);
		}
	}

	if (action === "type" && step.value === undefined) {
		errors.push(`Step ${stepNum}: UI type requires a value.`);
	}

	if ((action === "select" || action === "fill") && step.value === undefined) {
		errors.push(`Step ${stepNum}: UI ${action} requires a value.`);
	}

	if (action === "press" && step.value === undefined) {
		errors.push(`Step ${stepNum}: UI press requires a value.`);
	}

	if (action === "pause" && (step.pause === undefined || step.pause <= 0)) {
		errors.push(`Step ${stepNum}: UI pause requires a positive pause duration.`);
	}

	if (action === "wait") {
		const hasCondition = step.condition !== undefined;
		const hasPause = step.pause !== undefined && step.pause > 0;
		if (!hasCondition && !hasPause) {
			errors.push(`Step ${stepNum}: UI wait requires a positive pause or a condition.`);
		}
		if (step.condition) {
			validateTarget(step.condition.target, "UI wait condition target", stepNum, errors);
		}
	}

	return errors;
}

function formatZodPath(pathSegments: (string | number)[]): string {
	if (pathSegments.length === 0) {
		return "demo";
	}

	const parts: string[] = [];
	for (let i = 0; i < pathSegments.length; i++) {
		const segment = pathSegments[i];
		if (segment === "steps" && typeof pathSegments[i + 1] === "number") {
			parts.push(`Step ${(pathSegments[i + 1] as number) + 1}`);
			i += 1;
			continue;
		}
		if (typeof segment === "number") {
			parts.push(`[${segment}]`);
		} else {
			parts.push(String(segment));
		}
	}
	return parts.join(" → ");
}

function formatZodIssue(issue: z.ZodIssue): string {
	const location = formatZodPath(issue.path);
	return `${location}: ${issue.message}`;
}

export interface ValidationResult {
	success: boolean;
	config?: DemoConfig;
	errors: string[];
}

export function validateDemoConfig(raw: unknown): ValidationResult {
	const parsed = demoConfigSchema.safeParse(raw);

	if (!parsed.success) {
		return {
			success: false,
			errors: parsed.error.issues.map(formatZodIssue),
		};
	}

	const config = parsed.data;
	const semanticErrors: string[] = [];

	const steps = config.steps ?? [];
	if (steps.length === 0 && !(config.includes && config.includes.length > 0)) {
		semanticErrors.push("Demo must define steps or includes.");
	}

	steps.forEach((step, index) => {
		semanticErrors.push(...validateStepSemantics(step, index));
	});

	if (semanticErrors.length > 0) {
		return { success: false, errors: semanticErrors };
	}

	return { success: true, config, errors: [] };
}

export function formatValidationErrors(filePath: string, errors: string[]): string {
	const lines = [`Invalid ${filePath}`, ""];
	for (const error of errors) {
		lines.push(error);
	}
	return lines.join("\n");
}
