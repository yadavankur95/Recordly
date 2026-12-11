const DEFAULT_OLLAMA_URL = "http://localhost:11434";
const DEFAULT_MODEL = "llama3.2";

/** Model families that write usable prose, best first. Used only to auto-pick. */
const PREFERRED_FAMILIES = ["llama", "qwen", "gemma", "mistral", "phi", "granite", "deepseek"];

export function ollamaBaseUrl(): string {
	return process.env.OLLAMA_URL ?? DEFAULT_OLLAMA_URL;
}

export async function isOllamaAvailable(): Promise<boolean> {
	try {
		const response = await fetch(`${ollamaBaseUrl()}/api/tags`);
		return response.ok;
	} catch {
		return false;
	}
}

export interface OllamaModel {
	name: string;
	/** Reported by Ollama, e.g. ['completion', 'tools']. Empty on older versions. */
	capabilities: string[];
}

export interface OllamaStatus {
	available: boolean;
	baseUrl: string;
	models: OllamaModel[];
	recommendedModel?: string;
	error?: string;
}

function normalizeBaseUrl(baseUrl?: string): string {
	return (baseUrl ?? ollamaBaseUrl()).replace(/\/+$/, "");
}

function parseTagsModels(data: {
	models?: Array<{ name?: string; model?: string; capabilities?: string[] }>;
}): OllamaModel[] {
	return (data.models ?? []).flatMap((entry) => {
		const name = entry.name ?? entry.model;
		return name ? [{ name, capabilities: entry.capabilities ?? [] }] : [];
	});
}

async function fetchOllamaModels(baseUrl: string, signal?: AbortSignal): Promise<OllamaModel[]> {
	const response = await fetch(`${baseUrl}/api/tags`, { signal });
	if (!response.ok) {
		throw new Error(`Ollama request failed: ${response.status}`);
	}
	const data = (await response.json()) as {
		models?: Array<{ name?: string; model?: string; capabilities?: string[] }>;
	};
	return parseTagsModels(data);
}

/** Models installed on the local Ollama. Throws when Ollama cannot be reached. */
export async function listOllamaModels(signal?: AbortSignal): Promise<OllamaModel[]> {
	return fetchOllamaModels(normalizeBaseUrl(), signal);
}

/** Check Ollama reachability, installed models, and recommended narration model. */
export async function checkOllamaStatus(
	baseUrl?: string,
	signal?: AbortSignal,
): Promise<OllamaStatus> {
	const resolvedUrl = normalizeBaseUrl(baseUrl);
	try {
		const models = await fetchOllamaModels(resolvedUrl, signal);
		let recommendedModel: string | undefined;
		try {
			recommendedModel = pickNarrationModel(models);
		} catch {
			recommendedModel = undefined;
		}
		return {
			available: true,
			baseUrl: resolvedUrl,
			models,
			recommendedModel,
		};
	} catch (error) {
		return {
			available: false,
			baseUrl: resolvedUrl,
			models: [],
			error: error instanceof Error ? error.message : String(error),
		};
	}
}

/** Ollama reports `llama3.2:latest`; a script asking for `llama3.2` means the same model. */
function sameModel(a: string, b: string): boolean {
	const normalise = (value: string): string => value.replace(/:latest$/i, "").toLowerCase();
	return normalise(a) === normalise(b);
}

/** Embedding models are installed like any other but cannot produce narration. */
function canGenerate(model: OllamaModel): boolean {
	if (model.capabilities.length === 0) return true; // older Ollama: assume generative
	return model.capabilities.includes("completion");
}

function familyRank(name: string): number {
	const lowered = name.toLowerCase();
	const index = PREFERRED_FAMILIES.findIndex((family) => lowered.includes(family));
	return index === -1 ? PREFERRED_FAMILIES.length : index;
}

function describeInstalled(models: OllamaModel[]): string {
	return models.length > 0
		? `Installed models that can generate text: ${models.map((model) => model.name).join(", ")}.`
		: "No installed model can generate text.";
}

/**
 * Decide which model to narrate with (pure, for tests).
 *
 * An explicitly configured model is never substituted — being handed a
 * different voice than the one you asked for is worse than an error. Without
 * one, the built-in default is a guess, so any installed text model beats
 * failing with "llama3.2 not found" on a machine that has three other models.
 */
export function pickNarrationModel(installed: OllamaModel[], requested?: string): string {
	const generative = installed.filter(canGenerate);

	if (requested) {
		const match = installed.find((model) => sameModel(model.name, requested));
		if (!match) {
			throw new Error(
				`Ollama model "${requested}" is not installed. Run \`ollama pull ${requested}\`, ` +
					`or set OLLAMA_MODEL to one you have. ${describeInstalled(generative)}`,
			);
		}
		if (!canGenerate(match)) {
			throw new Error(
				`Ollama model "${match.name}" cannot generate text — it only produces embeddings. ` +
					describeInstalled(generative),
			);
		}
		return match.name;
	}

	if (generative.length === 0) {
		throw new Error(
			`No Ollama model that can generate text is installed. Run \`ollama pull ${DEFAULT_MODEL}\`.`,
		);
	}

	const preferred = generative.find((model) => sameModel(model.name, DEFAULT_MODEL));
	if (preferred) return preferred.name;

	// Cloud models need an account, so keep them as the last resort.
	const ranked = [...generative].sort((a, b) => {
		const cloud = Number(/-cloud\b/.test(a.name)) - Number(/-cloud\b/.test(b.name));
		if (cloud !== 0) return cloud;
		const rank = familyRank(a.name) - familyRank(b.name);
		if (rank !== 0) return rank;
		return a.name.localeCompare(b.name);
	});
	return ranked[0].name;
}

export interface OllamaPromptContext {
	stepIndex?: number;
	demoName?: string;
	stageName?: string;
	priorScripts?: string[];
	tone?: string;
	instructions?: string;
}

export interface OllamaSuggestOptions extends OllamaPromptContext {
	model?: string;
	baseUrl?: string;
	/** Stops the request in flight. A cancelled suggestion is not a failure. */
	signal?: AbortSignal;
}

export interface OllamaStreamOptions extends OllamaSuggestOptions {
	steps: OllamaStepLike[];
}

export interface OllamaStepLike {
	description: string;
	action?: string;
	command?: string;
	durationMs?: number;
}

function resolvePromptContext(
	stepIndexOrContext?: number | OllamaPromptContext,
): OllamaPromptContext {
	if (typeof stepIndexOrContext === "number") {
		return { stepIndex: stepIndexOrContext };
	}
	return stepIndexOrContext ?? {};
}

function formatStepLine(step: OllamaStepLike, index: number): string {
	const details: string[] = [];
	if (step.action) details.push(`action: ${step.action}`);
	if (step.command) details.push(`command: ${step.command}`);
	if (step.durationMs !== undefined && Number.isFinite(step.durationMs)) {
		details.push(`duration: ${step.durationMs}ms`);
	}
	const suffix = details.length > 0 ? ` (${details.join(", ")})` : "";
	return `${index + 1}. ${step.description}${suffix}`;
}

/** Build the narration prompt (pure, for tests). */
export function buildPrompt(
	steps: OllamaStepLike[],
	stepIndexOrContext?: number | OllamaPromptContext,
): string {
	const context = resolvePromptContext(stepIndexOrContext);
	const list = steps.map(formatStepLine).join("\n");
	const target =
		context.stepIndex !== undefined ? `step ${context.stepIndex + 1}` : "the whole demo";
	const contextLines: string[] = [];
	if (context.demoName) contextLines.push(`Demo: ${context.demoName}`);
	if (context.stageName) contextLines.push(`Stage: ${context.stageName}`);
	if (context.tone) contextLines.push(`Tone: ${context.tone}`);
	if (context.instructions) contextLines.push(`Additional instructions: ${context.instructions}`);

	const priorScripts = (context.priorScripts ?? [])
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);

	return [
		"You are writing narration for a software demo video.",
		`Write concise, natural narration text (1-2 sentences) for ${target}.`,
		'Use these tags for delivery: [pause 1s], [pause], [pause 800ms], or [pause long] for silence; [emphasis]text[/emphasis] for stress (slower and higher); [slow]text[/slow] or [fast]text[/fast] for speed; [rate 0.8]text[/rate] for exact speaking rate; [pitch +2]text[/pitch], [pitch high]text[/pitch], or [pitch low]text[/pitch] for pitch shifts; [sub "spoken"]written[/sub] for pronunciation aliases; and [voice am_adam]text[/voice] to switch voices.',
		"Do not include markdown, quotes, or step numbers.",
		...(contextLines.length > 0 ? ["", ...contextLines] : []),
		...(priorScripts.length > 0
			? [
					"",
					"Prior narration (maintain continuity, avoid repetition):",
					...priorScripts.map((line) => `- ${line}`),
				]
			: []),
		"",
		"Demo steps:",
		list,
	].join("\n");
}

function stepToSentence(step: OllamaStepLike): string {
	const raw = step.description.trim();
	const base = raw
		? raw
		: step.command
			? `Run ${step.command}`
			: step.action
				? `Perform ${step.action}`
				: "";
	if (!base) return "";
	const capitalized = base.replace(/^([a-z])/, (_m, ch: string) => ch.toUpperCase());
	return /[.!?]$/.test(capitalized) ? capitalized : `${capitalized}.`;
}

/** Deterministic offline narration fallback when Ollama is unreachable. */
export function buildOfflineNarration(
	steps: OllamaStepLike[],
	context?: number | OllamaPromptContext,
): string {
	const resolved = resolvePromptContext(context);
	if (resolved.stepIndex !== undefined) {
		const target = steps[resolved.stepIndex];
		return target ? stepToSentence(target) : "";
	}

	const sentences = steps.map(stepToSentence).filter((line) => line.length > 0);
	if (sentences.length === 0) return "";

	const body = sentences.join(" ");
	if (resolved.stageName) {
		return `In ${resolved.stageName}, ${body}`;
	}
	if (resolved.demoName) {
		return `${resolved.demoName}: ${body}`;
	}
	return body;
}

/** Reasoning models emit their scratchpad inline; it is not narration. */
export function stripThinking(text: string): string {
	return text.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
}

/** Ollama explains itself in the response body; a bare status code does not. */
async function describeFailure(response: Response): Promise<string> {
	try {
		const body = await response.text();
		const detail = (JSON.parse(body) as { error?: string }).error ?? body;
		return detail.trim() ? ` — ${detail.trim()}` : "";
	} catch {
		return "";
	}
}

async function resolveNarrationRequest(
	steps: OllamaStepLike[],
	options: OllamaSuggestOptions,
	signal?: AbortSignal,
): Promise<{ baseUrl: string; model: string; prompt: string }> {
	const baseUrl = normalizeBaseUrl(options.baseUrl);
	let installed: OllamaModel[];
	try {
		installed = await fetchOllamaModels(baseUrl, signal);
	} catch (error) {
		// Cancelling mid-lookup must not be reported as an unreachable Ollama.
		if (signal?.aborted) throw error;
		throw new Error(`Ollama is not available at ${baseUrl}`);
	}

	const model = pickNarrationModel(installed, options.model ?? process.env.OLLAMA_MODEL);
	const prompt = buildPrompt(steps, options);
	return { baseUrl, model, prompt };
}

/** Ask Ollama for narration text. Throws when Ollama is unavailable. */
export async function suggestNarration(
	steps: OllamaStepLike[],
	options: OllamaSuggestOptions = {},
): Promise<string> {
	const { baseUrl, model, prompt } = await resolveNarrationRequest(
		steps,
		options,
		options.signal,
	);

	const response = await fetch(`${baseUrl}/api/generate`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ model, prompt, stream: false }),
		signal: options.signal,
	});

	if (!response.ok) {
		throw new Error(
			`Ollama request failed: ${response.status} (model "${model}")${await describeFailure(response)}`,
		);
	}

	const data = (await response.json()) as { response?: string };
	return stripThinking(data.response ?? "");
}

function trailingTagPrefixLength(text: string, tag: string): number {
	const lowered = text.toLowerCase();
	const maxPrefix = Math.min(text.length, tag.length - 1);
	for (let len = maxPrefix; len > 0; len -= 1) {
		if (lowered.endsWith(tag.slice(0, len))) {
			return len;
		}
	}
	return 0;
}

/** Filters `<think>...</think>` reasoning blocks out of streamed token chunks. */
class ThinkingStreamFilter {
	private inThink = false;
	private pending = "";

	push(chunk: string, emit: (token: string) => void): void {
		this.pending += chunk;
		while (this.pending.length > 0) {
			if (this.inThink) {
				const closeMatch = /<\/think>/i.exec(this.pending);
				if (closeMatch) {
					this.pending = this.pending.slice(closeMatch.index + closeMatch[0].length);
					this.inThink = false;
					continue;
				}
				const hold = trailingTagPrefixLength(this.pending, "</think>");
				this.pending = hold > 0 ? this.pending.slice(-hold) : "";
				break;
			}

			const openMatch = /<think>/i.exec(this.pending);
			if (openMatch) {
				const before = this.pending.slice(0, openMatch.index);
				if (before) emit(before);
				this.pending = this.pending.slice(openMatch.index + openMatch[0].length);
				this.inThink = true;
				continue;
			}

			const hold = trailingTagPrefixLength(this.pending, "<think>");
			const safe = hold > 0 ? this.pending.slice(0, -hold) : this.pending;
			if (safe) emit(safe);
			this.pending = hold > 0 ? this.pending.slice(-hold) : "";
			break;
		}
	}

	flush(emit: (token: string) => void): void {
		if (!this.inThink && this.pending) {
			emit(this.pending);
		}
		this.pending = "";
	}
}

/** Stream narration tokens from Ollama `/api/generate` with `stream: true`. */
export async function streamNarration(
	options: OllamaStreamOptions,
	onToken: (token: string) => void,
	signal?: AbortSignal,
): Promise<string> {
	const effectiveSignal = signal ?? options.signal;
	const { baseUrl, model, prompt } = await resolveNarrationRequest(
		options.steps,
		options,
		effectiveSignal,
	);

	const response = await fetch(`${baseUrl}/api/generate`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ model, prompt, stream: true }),
		signal: effectiveSignal,
	});

	if (!response.ok) {
		throw new Error(
			`Ollama request failed: ${response.status} (model "${model}")${await describeFailure(response)}`,
		);
	}

	const filter = new ThinkingStreamFilter();
	let accumulated = "";
	let emitted = "";
	const emit = (token: string): void => {
		if (!token) return;
		// Trim leading whitespace if nothing spoken has been emitted yet (e.g. after `</think>\n`).
		const normalized = emitted.length === 0 ? token.replace(/^\s+/, "") : token;
		if (!normalized) return;
		emitted += normalized;
		onToken(normalized);
	};

	const processLine = (rawLine: string): void => {
		const trimmed = rawLine.trim();
		if (!trimmed) return;
		const chunk = JSON.parse(trimmed) as { response?: string; error?: string };
		if (chunk.error) {
			throw new Error(`Ollama stream error: ${chunk.error}`);
		}
		if (chunk.response) {
			accumulated += chunk.response;
			filter.push(chunk.response, emit);
		}
	};

	if (response.body) {
		const reader = response.body.getReader();
		const decoder = new TextDecoder();
		let buffer = "";
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			buffer += decoder.decode(value, { stream: true });
			let newlineIndex = buffer.indexOf("\n");
			while (newlineIndex !== -1) {
				processLine(buffer.slice(0, newlineIndex));
				buffer = buffer.slice(newlineIndex + 1);
				newlineIndex = buffer.indexOf("\n");
			}
		}
		buffer += decoder.decode();
		if (buffer.trim()) {
			processLine(buffer);
		}
	} else {
		const text = await response.text();
		for (const line of text.split("\n")) {
			processLine(line);
		}
	}

	filter.flush(emit);
	return stripThinking(accumulated);
}

/**
 * Runs suggestions one at a time and lets the caller stop the one in flight.
 *
 * A model can take tens of seconds, so the UI must be able to give up. Starting
 * a second suggestion cancels the first: only the newest answer is wanted, and
 * a stale one arriving later would overwrite the script behind the user's back.
 * A cancelled request resolves empty rather than throwing — the user asked for
 * it, so there is nothing to report.
 */
export class NarrationSuggester {
	private current: AbortController | null = null;

	async suggest(steps: OllamaStepLike[], options: OllamaSuggestOptions = {}): Promise<string> {
		this.current?.abort();
		const request = new AbortController();
		this.current = request;
		try {
			return await suggestNarration(steps, { ...options, signal: request.signal });
		} catch (error) {
			if (request.signal.aborted) return "";
			throw error;
		} finally {
			if (this.current === request) this.current = null;
		}
	}

	/** True when a request was actually stopped. */
	cancel(): boolean {
		if (!this.current) return false;
		this.current.abort();
		return true;
	}
}
