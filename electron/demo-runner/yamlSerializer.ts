import yaml from "js-yaml";
import { type DemoConfig, demoConfigSchema, validateDemoConfig } from "./schema";

export class YamlSerializeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "YamlSerializeError";
	}
}

function dumpDemo(config: DemoConfig): string {
	return yaml.dump(config, {
		lineWidth: 100,
		noRefs: true,
		sortKeys: false,
		quotingType: '"',
		forceQuotes: false,
	});
}

export function serializeDemo(config: DemoConfig, options?: { strict?: boolean }): string {
	const strict = options?.strict ?? true;

	if (strict) {
		const validation = validateDemoConfig(config);
		if (!validation.success) {
			throw new YamlSerializeError(validation.errors.join("; "));
		}
	} else {
		const parsed = demoConfigSchema.safeParse(config);
		if (!parsed.success) {
			throw new YamlSerializeError(
				parsed.error.issues.map((issue) => issue.message).join("; "),
			);
		}
	}

	return dumpDemo(config);
}

export function parseDemoYaml(source: string): DemoConfig {
	let raw: unknown;
	try {
		raw = yaml.load(source);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new YamlSerializeError(`Failed to parse YAML: ${message}`);
	}

	const validation = validateDemoConfig(raw);
	if (!validation.success || !validation.config) {
		throw new YamlSerializeError(validation.errors.join("; "));
	}

	return validation.config;
}

/** Parse without semantic validation — useful for in-progress studio drafts. */
export function parseDemoYamlLoose(source: string): DemoConfig {
	let raw: unknown;
	try {
		raw = yaml.load(source);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new YamlSerializeError(`Failed to parse YAML: ${message}`);
	}

	const parsed = demoConfigSchema.safeParse(raw);
	if (!parsed.success) {
		throw new YamlSerializeError(parsed.error.issues.map((issue) => issue.message).join("; "));
	}

	return parsed.data;
}
