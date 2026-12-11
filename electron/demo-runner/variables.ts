const VAR_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;
const HAS_VAR_PATTERN = /\$\{[A-Za-z_][A-Za-z0-9_]*\}/;

export interface VariableContext {
	/** Resolved variable values */
	values: Record<string, string>;
	/** Variable names whose values must be redacted in logs */
	secrets: Set<string>;
	/** Values from env and cliVars (highest layers, above runtime captures) */
	overrides?: Record<string, string>;
}

export interface VariableOptions {
	cliVars?: Record<string, string>;
	env?: NodeJS.ProcessEnv;
	defaults?: Record<string, string>;
	/** Variable names explicitly marked as secrets (e.g. from CLI --var with secret flag) */
	secretVars?: Iterable<string>;
	/** Values from inputs marked secret: true — redact literal values even if var name is unknown */
	secretValues?: Iterable<string>;
}

export function buildVariableContext(options: VariableOptions = {}): VariableContext {
	const env = options.env ?? process.env;
	const values: Record<string, string> = {};
	const overrides: Record<string, string> = {};
	const secrets = new Set<string>(options.secretVars ?? []);

	// Resolution order (lowest → highest priority): defaults,
	// runtime captures (via RuntimeContext.mergeWith), env, CLI.
	for (const [key, value] of Object.entries(options.defaults ?? {})) {
		if (value !== undefined) {
			values[key] = value;
		}
	}

	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined) {
			values[key] = value;
			overrides[key] = value;
		}
	}

	for (const [key, value] of Object.entries(options.cliVars ?? {})) {
		if (value !== undefined) {
			values[key] = value;
			overrides[key] = value;
		}
	}

	for (const secretValue of options.secretValues ?? []) {
		if (secretValue) {
			secrets.add(`__value__:${secretValue}`);
		}
	}

	return { values, secrets, overrides };
}

export function markSecretVariable(ctx: VariableContext, name: string): void {
	ctx.secrets.add(name);
}

function collectSecretInputs(steps: unknown[]): string[] {
	const values: string[] = [];

	for (const step of steps) {
		if (!step || typeof step !== "object") continue;
		const record = step as Record<string, unknown>;

		if (record.type === "cli" && Array.isArray(record.inputs)) {
			for (const input of record.inputs) {
				if (!input || typeof input !== "object") continue;
				const inputRecord = input as Record<string, unknown>;
				if (inputRecord.secret === true && typeof inputRecord.value === "string") {
					values.push(inputRecord.value);
				}
			}
			continue;
		}

		if (
			record.type === "ui" &&
			(record.action === "type" || record.action === "fill") &&
			record.secret === true &&
			typeof record.value === "string"
		) {
			values.push(record.value);
		}
	}

	return values;
}

export function collectSecretVarNamesFromSteps(steps: unknown[]): Set<string> {
	const secretVars = new Set<string>();

	for (const value of collectSecretInputs(steps)) {
		for (const match of value.matchAll(VAR_PATTERN)) {
			secretVars.add(match[1]);
		}
	}

	return secretVars;
}

export function collectSecretValuesFromSteps(steps: unknown[]): Set<string> {
	const secretValues = new Set<string>();

	for (const value of collectSecretInputs(steps)) {
		// Template placeholders like ${VAR} resolve at runtime and are tracked via secretVars.
		if (HAS_VAR_PATTERN.test(value)) {
			continue;
		}
		secretValues.add(value);
	}

	return secretValues;
}

export function substituteString(value: string, ctx: VariableContext): string {
	return value.replace(VAR_PATTERN, (match, varName: string) => {
		if (varName in ctx.values) {
			return ctx.values[varName];
		}
		return match;
	});
}

export function substituteDeep<T>(value: T, ctx: VariableContext): T {
	if (typeof value === "string") {
		return substituteString(value, ctx) as T;
	}

	if (Array.isArray(value)) {
		return value.map((item) => substituteDeep(item, ctx)) as T;
	}

	if (value !== null && typeof value === "object") {
		const result: Record<string, unknown> = {};
		for (const [key, nested] of Object.entries(value)) {
			result[key] = substituteDeep(nested, ctx);
		}
		return result as T;
	}

	return value;
}

export function findUnresolvedVariables(
	value: unknown,
	found: Set<string> = new Set(),
): Set<string> {
	if (typeof value === "string") {
		for (const match of value.matchAll(VAR_PATTERN)) {
			found.add(match[1]);
		}
		return found;
	}

	if (Array.isArray(value)) {
		for (const item of value) {
			findUnresolvedVariables(item, found);
		}
		return found;
	}

	if (value !== null && typeof value === "object") {
		for (const nested of Object.values(value)) {
			findUnresolvedVariables(nested, found);
		}
	}

	return found;
}

export function findUnresolvedInContext(
	value: unknown,
	ctx: VariableContext,
	knownVars?: Iterable<string>,
): string[] {
	const referenced = findUnresolvedVariables(value);
	const known = knownVars ? new Set(knownVars) : undefined;
	const unresolved: string[] = [];

	for (const varName of referenced) {
		if (!(varName in ctx.values) && !known?.has(varName)) {
			unresolved.push(varName);
		}
	}

	return unresolved.sort();
}

export function redactSecrets(text: string, ctx: VariableContext, logSecrets = false): string {
	if (logSecrets) {
		return text;
	}

	let redacted = text;

	for (const varName of ctx.secrets) {
		if (varName.startsWith("__value__:")) {
			const secretValue = varName.slice("__value__:".length);
			if (secretValue) {
				redacted = redacted.split(secretValue).join("***");
			}
			continue;
		}

		const secretValue = ctx.values[varName];
		if (secretValue) {
			redacted = redacted.split(secretValue).join("***");
		}
	}

	return redacted;
}

export function redactValue(value: string, ctx: VariableContext, logSecrets = false): string {
	if (logSecrets) {
		return value;
	}

	for (const varName of ctx.secrets) {
		if (varName.startsWith("__value__:")) {
			const secretValue = varName.slice("__value__:".length);
			if (secretValue && value === secretValue) {
				return "***";
			}
		}
	}

	return redactSecrets(value, ctx, logSecrets);
}
