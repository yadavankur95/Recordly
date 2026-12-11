import fs from "node:fs";
import path from "node:path";
import yaml from "js-yaml";
import {
	AUTH_STAGE_NAME,
	DEFAULT_AUTH_PREAMBLE,
	type DemoConfig,
	type DemoStep,
	type StageNarrationConfig,
	validateDemoConfig,
} from "./schema";

export interface LoadedStage {
	includePath: string;
	stageName: string;
	steps: DemoStep[];
	/** When false, --stage runs skip the auth preamble. Default true. */
	requiresAuth: boolean;
	/** Optional defaults declared in the stage YAML. */
	defaults?: Record<string, string>;
	/** Optional stage-level narration script declared in the stage YAML. */
	narration?: StageNarrationConfig;
}

export interface ResolvedDemoConfig extends DemoConfig {
	steps: DemoStep[];
	/** Original manifest path used for resolution */
	sourcePath: string;
	/** Stages loaded from includes, in order */
	stages: LoadedStage[];
}

export class YamlLoadError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "YamlLoadError";
	}
}

function parseYamlFile(filePath: string): unknown {
	const content = fs.readFileSync(filePath, "utf8");
	try {
		return yaml.load(content);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new YamlLoadError(`Failed to parse YAML at ${filePath}: ${message}`);
	}
}

function stageNameFromInclude(includePath: string): string {
	return path.basename(includePath, path.extname(includePath));
}

function loadStageSteps(includePath: string, baseDir: string): LoadedStage {
	const resolvedPath = path.resolve(baseDir, includePath);

	if (!fs.existsSync(resolvedPath)) {
		throw new YamlLoadError(
			`Include file not found: ${includePath} (resolved to ${resolvedPath})`,
		);
	}

	const raw = parseYamlFile(resolvedPath);
	const validation = validateDemoConfig(raw);

	if (!validation.success || !validation.config) {
		const details = validation.errors.join("; ");
		throw new YamlLoadError(`Invalid stage file ${includePath}: ${details}`);
	}

	const stageConfig = validation.config;
	const steps = stageConfig.steps ?? [];

	if (steps.length === 0) {
		throw new YamlLoadError(`Stage file ${includePath} contains no steps.`);
	}

	return {
		includePath,
		stageName: stageNameFromInclude(includePath),
		steps,
		requiresAuth: stageConfig.requiresAuth ?? true,
		...(stageConfig.defaults ? { defaults: stageConfig.defaults } : {}),
		...(stageConfig.narration ? { narration: stageConfig.narration } : {}),
	};
}

export function resolveAuthPreambleStage(
	config: Pick<DemoConfig, "settings">,
	baseDir: string,
): LoadedStage | null {
	const authPath = config.settings?.auth?.preamble ?? DEFAULT_AUTH_PREAMBLE;
	const resolvedAuth = path.resolve(baseDir, authPath);
	if (!fs.existsSync(resolvedAuth)) {
		return null;
	}
	return loadStageSteps(authPath, baseDir);
}

export function loadDemoYaml(manifestPath: string): ResolvedDemoConfig {
	const absolutePath = path.resolve(manifestPath);
	const baseDir = path.dirname(absolutePath);

	if (!fs.existsSync(absolutePath)) {
		throw new YamlLoadError(`Demo file not found: ${manifestPath}`);
	}

	const raw = parseYamlFile(absolutePath);
	const validation = validateDemoConfig(raw);

	if (!validation.success || !validation.config) {
		const details = validation.errors.join("; ");
		throw new YamlLoadError(`Invalid demo manifest ${manifestPath}: ${details}`);
	}

	const manifest = validation.config;
	const stages: LoadedStage[] = [];
	let mergedSteps: DemoStep[] = [...(manifest.steps ?? [])];
	let mergedDefaults: Record<string, string> = {};

	if (manifest.includes && manifest.includes.length > 0) {
		for (const includePath of manifest.includes) {
			// Reserved `_auth` preamble is excluded from regular stage includes;
			// it is prepended dynamically for `--stage` runs with `requiresAuth: true`.
			if (stageNameFromInclude(includePath) === AUTH_STAGE_NAME) {
				continue;
			}
			const stage = loadStageSteps(includePath, baseDir);
			stages.push(stage);
			if (stage.defaults) {
				mergedDefaults = { ...mergedDefaults, ...stage.defaults };
			}
			mergedSteps = mergedSteps.concat(stage.steps);
		}
	}

	if (manifest.defaults) {
		mergedDefaults = { ...mergedDefaults, ...manifest.defaults };
	}

	const defaults = Object.keys(mergedDefaults).length > 0 ? mergedDefaults : manifest.defaults;

	return {
		...manifest,
		defaults,
		steps: mergedSteps,
		sourcePath: absolutePath,
		stages,
	};
}

export function filterDemoByStage(
	config: ResolvedDemoConfig,
	stageFilter: string,
): ResolvedDemoConfig {
	const normalized = stageFilter.replace(/\.yaml$/, "");

	const matchingStage = config.stages.find(
		(stage) =>
			stage.stageName === normalized ||
			stage.includePath === stageFilter ||
			stage.includePath === `${stageFilter}.yaml` ||
			path.basename(stage.includePath, path.extname(stage.includePath)) === normalized,
	);

	if (!matchingStage) {
		const available = config.stages.map((s) => s.stageName).join(", ") || "(none)";
		throw new YamlLoadError(`Stage "${stageFilter}" not found. Available stages: ${available}`);
	}

	const baseDir = path.dirname(config.sourcePath);
	const needsAuth = matchingStage.requiresAuth;

	let steps = [...matchingStage.steps];
	let stages: LoadedStage[] = [matchingStage];
	let defaults = config.defaults;

	if (needsAuth) {
		const authStage = resolveAuthPreambleStage(config, baseDir);
		if (authStage) {
			steps = [...authStage.steps, ...steps];
			stages = [authStage, matchingStage];
			if (authStage.defaults) {
				defaults = { ...authStage.defaults, ...(config.defaults ?? {}) };
			}
		}
	}

	return {
		...config,
		defaults,
		steps,
		stages,
		...(matchingStage.narration ? { narration: matchingStage.narration } : {}),
	};
}
