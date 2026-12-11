import { substituteString, type VariableContext } from "./variables";

export interface CaptureConfig {
	regex: string;
	secret?: boolean;
}

export interface CaptureLogger {
	warn(message: string): void;
}

/** Extract regex captures from CLI output, falling back to full match if no group is defined. */
export function extractCapturesFromOutput(
	output: string,
	captureConfig?: Record<string, CaptureConfig>,
	logger?: CaptureLogger,
): Record<string, string> {
	const captures: Record<string, string> = {};
	if (!captureConfig) {
		return captures;
	}

	for (const [name, config] of Object.entries(captureConfig)) {
		const match = output.match(new RegExp(config.regex));
		if (!match) {
			const message = `Capture "${name}" regex did not match output: ${config.regex}`;
			if (logger) {
				logger.warn(message);
			} else {
				console.warn(message);
			}
			continue;
		}

		captures[name] = match[1] !== undefined ? match[1] : match[0];
	}

	return captures;
}

/**
 * Holds values captured at runtime (e.g. CLI regex captures) for cross-step interpolation.
 * Resolution priority (lowest → highest): YAML defaults, runtime captures, env, CLI vars.
 */
export class RuntimeContext {
	private readonly values: Record<string, string> = {};
	private readonly secrets = new Set<string>();

	set(key: string, value: string, options?: { secret?: boolean }): void {
		this.values[key] = value;
		if (options?.secret) {
			this.secrets.add(key);
		}
	}

	get(key: string): string | undefined {
		return this.values[key];
	}

	getAll(): Record<string, string> {
		return { ...this.values };
	}

	isSecret(key: string): boolean {
		return this.secrets.has(key);
	}

	/** Merge runtime values into a variable context for substitution (defaults < runtime < env < cliVars). */
	mergeWith(base: VariableContext): VariableContext {
		const mergedSecrets = new Set(base.secrets);

		for (const key of this.secrets) {
			mergedSecrets.add(key);
			const value = this.values[key];
			if (value) {
				mergedSecrets.add(`__value__:${value}`);
			}
		}

		const values = base.overrides
			? { ...base.values, ...this.values, ...base.overrides }
			: { ...this.values, ...base.values };

		return {
			values,
			secrets: mergedSecrets,
			...(base.overrides ? { overrides: base.overrides } : {}),
		};
	}

	applyToString(template: string, variableContext: VariableContext): string {
		return substituteString(template, this.mergeWith(variableContext));
	}

	/** Apply regex capture patterns to CLI output and store matches in context. */
	applyCaptures(
		output: string,
		captureConfig?: Record<string, CaptureConfig>,
		logger?: CaptureLogger,
	): Record<string, string> {
		const captures = extractCapturesFromOutput(output, captureConfig, logger);
		if (!captureConfig) {
			return captures;
		}

		for (const [name, value] of Object.entries(captures)) {
			this.set(name, value, { secret: captureConfig[name]?.secret });
		}

		return captures;
	}
}
