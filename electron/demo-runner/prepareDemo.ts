import path from "node:path";
import { createLogger, type LogEntry, type Logger } from "./logger";
import { formatValidationErrors, validateDemoConfig } from "./schema";
import {
	buildVariableContext,
	collectSecretValuesFromSteps,
	collectSecretVarNamesFromSteps,
	findUnresolvedInContext,
	markSecretVariable,
	substituteDeep,
	type VariableContext,
} from "./variables";
import {
	filterDemoByStage,
	loadDemoYaml,
	type ResolvedDemoConfig,
	YamlLoadError,
} from "./yamlLoader";

export interface PrepareDemoOptions {
	stage?: string;
	vars: Record<string, string>;
	/** Override process.env for tests */
	env?: NodeJS.ProcessEnv;
	/** Optional log entry listener for Studio UI streaming */
	onEntry?: (entry: LogEntry) => void;
	/** Suppress console output during preparation */
	silent?: boolean;
}

export interface PreparedDemo {
	config: ResolvedDemoConfig;
	variableContext: VariableContext;
	logger: Logger;
	stepCount: number;
	includeCount: number;
	unresolvedVariables: string[];
}

export type PrepareDemoResult =
	| { ok: true; demo: PreparedDemo }
	| { ok: false; exitCode: number; message: string };

function findUnresolvedInSteps(steps: ResolvedDemoConfig["steps"], ctx: VariableContext): string[] {
	const capturedVars = new Set<string>();
	const unresolved = new Set<string>();

	for (const step of steps) {
		for (const varName of findUnresolvedInContext(step, ctx, capturedVars)) {
			unresolved.add(varName);
		}

		if (step.type === "cli" && step.capture) {
			for (const captureName of Object.keys(step.capture)) {
				capturedVars.add(captureName);
			}
		}
	}

	return [...unresolved].sort();
}

export function prepareDemo(demoPath: string, options: PrepareDemoOptions): PrepareDemoResult {
	let config: ResolvedDemoConfig;

	try {
		config = loadDemoYaml(demoPath);
	} catch (error) {
		if (error instanceof YamlLoadError) {
			return { ok: false, exitCode: 1, message: error.message };
		}
		throw error;
	}

	if (options.stage) {
		try {
			config = filterDemoByStage(config, options.stage);
		} catch (error) {
			if (error instanceof YamlLoadError) {
				return { ok: false, exitCode: 1, message: error.message };
			}
			throw error;
		}
	}

	const secretVarNames = collectSecretVarNamesFromSteps(config.steps);
	const secretValues = collectSecretValuesFromSteps(config.steps);

	const variableContext = buildVariableContext({
		cliVars: options.vars,
		defaults: config.defaults,
		secretVars: secretVarNames,
		secretValues,
		env: options.env,
	});

	for (const secretName of secretVarNames) {
		markSecretVariable(variableContext, secretName);
	}

	// Keep raw step templates so replay can apply runtime captures over defaults.
	const resolvedMetadata = substituteDeep(
		{ ...config, steps: [] as ResolvedDemoConfig["steps"] },
		variableContext,
	);
	const resolvedConfig: ResolvedDemoConfig = {
		...resolvedMetadata,
		steps: config.steps,
	};
	const { sourcePath: _sourcePath, stages: _stages, ...configForValidation } = resolvedConfig;
	const validation = validateDemoConfig(configForValidation);

	if (!validation.success) {
		return {
			ok: false,
			exitCode: 1,
			message: formatValidationErrors(demoPath, validation.errors),
		};
	}

	const strictVariables = config.settings?.strictVariables ?? false;
	const logSecrets = config.settings?.logSecrets ?? false;
	const logger = createLogger(variableContext, {
		logSecrets,
		onEntry: options.onEntry,
		silent: options.silent,
	});

	const unresolved = findUnresolvedInSteps(resolvedConfig.steps, variableContext);
	if (unresolved.length > 0) {
		const message = `Unresolved variables: ${unresolved.join(", ")}`;
		if (strictVariables) {
			return { ok: false, exitCode: 1, message };
		}
		logger.warn(message);
	}

	return {
		ok: true,
		demo: {
			config: resolvedConfig,
			variableContext,
			logger,
			stepCount: resolvedConfig.steps.length,
			includeCount: resolvedConfig.stages.length,
			unresolvedVariables: unresolved,
		},
	};
}

export function formatDryRunSuccess(demo: PreparedDemo, demoPath: string): string[] {
	const messages: string[] = [];

	if (demo.includeCount > 0) {
		messages.push(`✓ ${demo.includeCount} include file(s) found`);
	}

	messages.push(`✓ ${demo.stepCount} step(s) validated`);
	messages.push(`Dry run complete — ${path.basename(demoPath)} validated without execution.`);
	return messages;
}
