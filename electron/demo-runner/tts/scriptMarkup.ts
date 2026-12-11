/**
 * Inline directives for narration scripts.
 *
 * A script is plain text the voice reads out. Anything in square brackets is a
 * directive that changes *how* the next words are spoken instead of being read
 * aloud:
 *
 *   Open the dashboard. [pause 1s] Now look at [emphasis]this[/emphasis] row.
 *   [slow]Read the warning carefully.[/slow] [pitch +2]Done![/pitch]
 *
 * The parser is deliberately forgiving: an unknown or unbalanced directive is
 * reported as a warning and dropped rather than spoken, so a typo never ends up
 * in the exported video as "bracket pauze bracket".
 */

/** How a run of words should be spoken, relative to the stage voice settings. */
export interface NarrationStyle {
	/** Speaking rate multiplier applied on top of the stage speed (1 = unchanged). */
	rate: number;
	/** Pitch shift in semitones (0 = unchanged). */
	semitones: number;
	/** Voice id for this run, when the script switches voice mid-script. */
	voice?: string;
}

export type NarrationSegment =
	| ({ kind: "speech"; text: string } & NarrationStyle)
	| { kind: "pause"; ms: number };

export interface ParsedNarration {
	segments: NarrationSegment[];
	/** Problems worth showing the author; never fatal. */
	warnings: string[];
	/** The script with directives removed — exactly the words that get spoken. */
	spokenText: string;
}

export interface ParseNarrationOptions {
	/** Known voice ids; when supplied, `[voice <id>]` tags are validated against this list. */
	knownVoices?: readonly string[];
}

const DEFAULT_PAUSE_MS = 500;
const NAMED_PAUSES: Record<string, number> = { short: 250, medium: 500, long: 1_000 };

const RATE_LIMITS = { min: 0.5, max: 2 };
const SEMITONE_LIMITS = { min: -12, max: 12 };
const MAX_PAUSE_MS = 10_000;

/** Block directives that change style until their closing tag. */
const STYLE_BLOCKS: Record<
	string,
	(value: string | undefined) => Partial<NarrationStyle> | string
> = {
	emphasis: () => ({ rate: 0.9, semitones: 1.5 }),
	strong: () => ({ rate: 0.9, semitones: 1.5 }),
	slow: (value) => (value ? parseRatePatch(value) : { rate: 0.85 }),
	fast: (value) => (value ? parseRatePatch(value) : { rate: 1.15 }),
	rate: (value) => (value ? parseRatePatch(value) : "needs a value, e.g. [rate 0.8]"),
	speed: (value) => (value ? parseRatePatch(value) : "needs a value, e.g. [speed 1.2]"),
	pitch: (value) => (value ? parsePitch(value) : "needs a value, e.g. [pitch +2]"),
	voice: (value) => (value ? { voice: value } : "needs a voice id, e.g. [voice am_adam]"),
};

const PAUSE_NAMES = new Set(["pause", "break", "wait"]);

const clamp = (value: number, min: number, max: number): number =>
	Math.min(max, Math.max(min, value));

function parseRatePatch(value: string): Partial<NarrationStyle> | string {
	const parsed = Number.parseFloat(value.replace(/[x%]/gi, ""));
	if (!Number.isFinite(parsed) || parsed <= 0) {
		return "expects a positive number, e.g. [rate 0.8]";
	}
	// "[rate 120%]" and "[rate 1.2]" mean the same thing.
	const ratio = /%/.test(value) ? parsed / 100 : parsed;
	return { rate: clamp(ratio, RATE_LIMITS.min, RATE_LIMITS.max) };
}

function parseSubAlias(value: string | undefined): string | null {
	if (!value) return null;
	const trimmed = value.trim();
	if (!trimmed) return null;
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		const inner = trimmed.slice(1, -1).trim();
		return inner.length > 0 ? inner : null;
	}
	return trimmed;
}

function levenshtein(a: string, b: string): number {
	const rows = a.length + 1;
	const cols = b.length + 1;
	const dp: number[][] = Array.from({ length: rows }, () => Array<number>(cols).fill(0));
	for (let i = 0; i < rows; i += 1) dp[i][0] = i;
	for (let j = 0; j < cols; j += 1) dp[0][j] = j;
	for (let i = 1; i < rows; i += 1) {
		for (let j = 1; j < cols; j += 1) {
			const cost = a[i - 1] === b[j - 1] ? 0 : 1;
			dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
		}
	}
	return dp[a.length][b.length];
}

function suggestClosestVoice(voiceId: string, knownVoices: readonly string[]): string | undefined {
	const target = voiceId.toLowerCase();
	let best: string | undefined;
	let bestDistance = Number.POSITIVE_INFINITY;
	for (const candidate of knownVoices) {
		const distance = levenshtein(target, candidate.toLowerCase());
		if (distance < bestDistance) {
			bestDistance = distance;
			best = candidate;
		}
	}
	return bestDistance <= Math.max(2, Math.floor(voiceId.length / 3)) ? best : undefined;
}

function formatUnknownVoiceWarning(
	voiceId: string,
	knownVoices: readonly string[],
	tag?: string,
): string {
	const suggestion = suggestClosestVoice(voiceId, knownVoices);
	const location = tag ? ` in "${tag}"` : "";
	const hint = suggestion ? ` — did you mean "${suggestion}"?` : "";
	return `Unknown voice "${voiceId}"${location}${hint}`;
}

/** Validate `[voice <id>]` usages in a script or parsed narration against known voice ids. */
export function validateNarrationVoices(
	scriptOrParsed: string | ParsedNarration,
	knownVoices: readonly string[],
): string[] {
	const parsed =
		typeof scriptOrParsed === "string" ? parseNarrationScript(scriptOrParsed) : scriptOrParsed;
	const known = new Set(knownVoices);
	const seen = new Set<string>();
	const warnings: string[] = [];

	for (const segment of parsed.segments) {
		if (segment.kind !== "speech" || !segment.voice) continue;
		if (!known.has(segment.voice) && !seen.has(segment.voice)) {
			seen.add(segment.voice);
			warnings.push(formatUnknownVoiceWarning(segment.voice, knownVoices));
		}
	}
	return warnings;
}

function parsePitch(value: string): Partial<NarrationStyle> | string {
	const named: Record<string, number> = {
		high: 2,
		up: 2,
		low: -2,
		down: -2,
		reset: 0,
		normal: 0,
	};
	const lowered = value.toLowerCase();
	if (lowered in named) return { semitones: named[lowered] };
	const parsed = Number.parseFloat(value);
	if (!Number.isFinite(parsed)) {
		return "expects semitones or high/low, e.g. [pitch +2]";
	}
	return { semitones: clamp(parsed, SEMITONE_LIMITS.min, SEMITONE_LIMITS.max) };
}

/** `[pause]`, `[pause 1.5s]`, `[pause 800ms]`, `[pause long]`. */
function parsePauseMs(value: string | undefined): number | string {
	if (!value) return DEFAULT_PAUSE_MS;
	const named = NAMED_PAUSES[value.toLowerCase()];
	if (named !== undefined) return named;

	const match = /^(-?\d+(?:\.\d+)?)\s*(ms|s|sec|secs|seconds?)?$/i.exec(value);
	if (!match) return `expects a duration, e.g. [pause 1.5s] (got "${value}")`;
	const amount = Number.parseFloat(match[1]);
	const unit = (match[2] ?? "s").toLowerCase();
	const ms = unit.startsWith("ms") ? amount : amount * 1_000;
	if (!Number.isFinite(ms) || ms < 0) return `expects a positive duration (got "${value}")`;
	return Math.min(ms, MAX_PAUSE_MS);
}

/** Split `pause 1.5s`, `pause=1.5s` and `pause:1.5s` into name and value. */
function splitDirective(body: string): { name: string; value?: string } {
	const match = /^\s*([a-z/][a-z-]*)\s*(?:[=:\s]\s*(.*?))?\s*$/i.exec(body);
	if (!match) return { name: "" };
	const value = match[2]?.trim();
	return { name: match[1].toLowerCase(), value: value ? value : undefined };
}

export function parseNarrationScript(
	script: string,
	options?: ParseNarrationOptions,
): ParsedNarration {
	const segments: NarrationSegment[] = [];
	const warnings: string[] = [];
	const knownVoices = options?.knownVoices;
	const knownVoiceSet = knownVoices ? new Set(knownVoices) : undefined;

	// A stack so [slow]…[emphasis]…[/emphasis]…[/slow] nests the way it reads.
	const stack: Array<{ name: string; style: NarrationStyle; subAlias?: string }> = [];
	const base: NarrationStyle = { rate: 1, semitones: 0 };
	const current = (): NarrationStyle => stack[stack.length - 1]?.style ?? base;
	const insideSub = (): boolean => stack.some((entry) => entry.subAlias !== undefined);
	let lastTrailingSpace = false;

	const sameStyle = (a: NarrationStyle, b: NarrationStyle): boolean =>
		a.rate === b.rate && a.semitones === b.semitones && a.voice === b.voice;

	const emitSpeech = (
		rawText: string,
		style: NarrationStyle,
		opts?: { forceLeadingSpace?: boolean; trailingSpace?: boolean },
	): void => {
		const cleaned = rawText.replace(/\s+/g, " ").trim();
		if (!cleaned) {
			if (/^\s+$/.test(rawText)) lastTrailingSpace = true;
			return;
		}
		const leadingSpace = opts?.forceLeadingSpace ?? /^\s/.test(rawText);
		const trailingSpace = opts?.trailingSpace ?? /\s$/.test(rawText);
		const prev = segments[segments.length - 1];
		if (prev && prev.kind === "speech" && sameStyle(prev, style)) {
			const separator = lastTrailingSpace || leadingSpace ? " " : "";
			prev.text = `${prev.text}${separator}${cleaned}`;
		} else {
			segments.push({
				kind: "speech",
				text: cleaned,
				rate: style.rate,
				semitones: style.semitones,
				voice: style.voice,
			});
		}
		lastTrailingSpace = trailingSpace;
	};

	const pushSpeech = (rawText: string): void => {
		if (insideSub()) return;
		emitSpeech(rawText, current());
	};

	const pattern = /\[([^[\]]*)\]/g;
	let lastIndex = 0;
	let match = pattern.exec(script);

	while (match !== null) {
		const { name, value } = splitDirective(match[1]);
		const known =
			PAUSE_NAMES.has(name) ||
			name === "sub" ||
			name in STYLE_BLOCKS ||
			(name.startsWith("/") && (name.slice(1) === "sub" || name.slice(1) in STYLE_BLOCKS));

		if (!known) {
			// Leave the text untouched so "[1] see docs" still reads naturally.
			warnings.push(
				`Unknown narration directive "${match[0]}" — it will be read out as written.`,
			);
			match = pattern.exec(script);
			continue;
		}

		pushSpeech(script.slice(lastIndex, match.index));
		lastIndex = pattern.lastIndex;

		if (PAUSE_NAMES.has(name)) {
			const ms = parsePauseMs(value);
			if (typeof ms === "string") {
				warnings.push(`"${match[0]}" ${ms}.`);
			} else if (ms > 0) {
				segments.push({ kind: "pause", ms });
				lastTrailingSpace = false;
			}
			match = pattern.exec(script);
			continue;
		}

		if (name.startsWith("/")) {
			const closing = name.slice(1);
			const openIndex = stack.map((entry) => entry.name).lastIndexOf(closing);
			if (openIndex === -1) {
				warnings.push(`"${match[0]}" closes a directive that was never opened.`);
			} else {
				const closed = stack.splice(openIndex);
				for (const entry of closed) {
					if (entry.subAlias !== undefined) {
						emitSpeech(entry.subAlias, entry.style, {
							forceLeadingSpace: lastTrailingSpace,
							trailingSpace: false,
						});
					}
				}
			}
			match = pattern.exec(script);
			continue;
		}

		if (name === "sub") {
			const alias = parseSubAlias(value);
			if (!alias) {
				warnings.push(
					`"${match[0]}" needs a spoken replacement, e.g. [sub "sequel"]SQL[/sub].`,
				);
				// Push an inert marker so the matching [/sub] closes without a spurious warning.
				stack.push({ name: "sub", style: current() });
			} else {
				stack.push({ name: "sub", style: current(), subAlias: alias });
			}
			match = pattern.exec(script);
			continue;
		}

		const patch = STYLE_BLOCKS[name](value);
		if (typeof patch === "string") {
			warnings.push(`"${match[0]}" ${patch}.`);
			match = pattern.exec(script);
			continue;
		}

		if (
			name === "voice" &&
			patch.voice &&
			knownVoiceSet &&
			knownVoices &&
			!knownVoiceSet.has(patch.voice)
		) {
			warnings.push(formatUnknownVoiceWarning(patch.voice, knownVoices, match[0]));
		}

		stack.push({
			name,
			style: {
				...current(),
				...patch,
				// Nested rates multiply: [slow] inside [rate 0.9] is slower still.
				rate: clamp(current().rate * (patch.rate ?? 1), RATE_LIMITS.min, RATE_LIMITS.max),
				semitones: clamp(
					current().semitones + (patch.semitones ?? 0),
					SEMITONE_LIMITS.min,
					SEMITONE_LIMITS.max,
				),
			},
		});
		match = pattern.exec(script);
	}

	pushSpeech(script.slice(lastIndex));

	for (const entry of stack) {
		if (entry.subAlias !== undefined) {
			emitSpeech(entry.subAlias, entry.style, {
				forceLeadingSpace: lastTrailingSpace,
				trailingSpace: false,
			});
		}
	}

	for (const unclosed of new Set(stack.map((entry) => entry.name))) {
		warnings.push(`"[${unclosed}]" was never closed — it applies to the rest of the script.`);
	}

	const spokenText = segments
		.filter(
			(segment): segment is Extract<NarrationSegment, { kind: "speech" }> =>
				segment.kind === "speech",
		)
		.map((segment) => segment.text)
		.join(" ");

	return { segments, warnings, spokenText };
}

/** True when the script is plain text that needs no segment-by-segment rendering. */
export function isPlainNarration(parsed: ParsedNarration): boolean {
	return (
		parsed.segments.length <= 1 &&
		parsed.segments.every(
			(segment) =>
				segment.kind === "speech" &&
				segment.rate === 1 &&
				segment.semitones === 0 &&
				segment.voice === undefined,
		)
	);
}

/** The directives offered in the editor, kept next to the parser that reads them. */
export const NARRATION_DIRECTIVES: Array<{ syntax: string; description: string }> = [
	{ syntax: "[pause 1s]", description: "Silence — also [pause], [pause 800ms], [pause long]" },
	{ syntax: "[emphasis]…[/emphasis]", description: "Stress the words: slower and higher" },
	{ syntax: "[slow]…[/slow]", description: "Slow this part down" },
	{ syntax: "[fast]…[/fast]", description: "Speed this part up" },
	{ syntax: "[rate 0.8]…[/rate]", description: "Exact speaking rate for a passage" },
	{ syntax: "[pitch +2]…[/pitch]", description: "Shift pitch in semitones, or [pitch high|low]" },
	{
		syntax: '[sub "spoken"]written[/sub]',
		description: "Speak a pronunciation alias instead of the written text",
	},
	{ syntax: "[voice am_adam]…[/voice]", description: "Switch voice for a passage" },
];
