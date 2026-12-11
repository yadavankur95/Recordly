import { ANSI } from "./terminalStyle";

export interface TerminalHighlightSpec {
	pause?: number;
	/** Substring to highlight (first match by default). */
	text?: string;
	/** 1-based line number to highlight entirely. */
	line?: number;
	/** Which match of `text` to highlight (1-based, default 1). */
	occurrence?: number;
}

interface HighlightRange {
	start: number;
	end: number;
}

interface LineHighlightRanges {
	ranges: HighlightRange[];
}

const HIGHLIGHT_START = `${ANSI.bold}${ANSI.yellow}`;
const HIGHLIGHT_END = ANSI.reset;

const ESC = "\u001b";
const BEL = "\u0007";

const ANSI_SEQUENCE_PATTERN = new RegExp(
	`(${ESC}\\[[0-9;?]*[ -/]*[@-~]|${ESC}\\][^${BEL}]*(?:${BEL}|${ESC}\\\\)|${ESC}[@-Z\\\\-_])`,
	"g",
);
const SGR_SEQUENCE_PATTERN = new RegExp(`^${ESC}\\[[0-9;]*m$`);
const SGR_RESET_PATTERN = new RegExp(`^${ESC}\\[0*m$`);

function stripAnsiSequences(text: string): string {
	return text.replace(ANSI_SEQUENCE_PATTERN, "");
}

/** Split command output into display lines (drops one trailing empty line from newline). */
export function splitOutputLines(output: string): string[] {
	const normalized = output.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
	const lines = normalized.split("\n");
	if (lines.length > 0 && lines[lines.length - 1] === "") {
		lines.pop();
	}
	return lines;
}

function addRange(
	lineRanges: LineHighlightRanges[],
	lineIndex: number,
	start: number,
	end: number,
): void {
	if (lineIndex < 0 || lineIndex >= lineRanges.length || start >= end) {
		return;
	}
	lineRanges[lineIndex].ranges.push({ start, end });
}

function addTextRange(
	plainLines: string[],
	lineRanges: LineHighlightRanges[],
	text: string,
	occurrence: number,
): void {
	let matchCount = 0;
	for (let lineIndex = 0; lineIndex < plainLines.length; lineIndex++) {
		let searchFrom = 0;
		while (searchFrom < plainLines[lineIndex].length) {
			const index = plainLines[lineIndex].indexOf(text, searchFrom);
			if (index === -1) {
				break;
			}
			matchCount += 1;
			if (matchCount === occurrence) {
				addRange(lineRanges, lineIndex, index, index + text.length);
				return;
			}
			searchFrom = index + text.length;
		}
	}
}

/** Build per-line highlight ranges from cumulative highlight specs (against ANSI-stripped text). */
export function buildHighlightRanges(
	lines: string[],
	specs: TerminalHighlightSpec[],
): LineHighlightRanges[] {
	const plainLines = lines.map(stripAnsiSequences);
	const lineRanges = lines.map(() => ({ ranges: [] as HighlightRange[] }));

	for (const spec of specs) {
		if (spec.line !== undefined) {
			const lineIndex = spec.line - 1;
			if (lineIndex >= 0 && lineIndex < plainLines.length) {
				addRange(lineRanges, lineIndex, 0, plainLines[lineIndex].length);
			}
			continue;
		}

		if (spec.text) {
			addTextRange(plainLines, lineRanges, spec.text, spec.occurrence ?? 1);
		}
	}

	return lineRanges;
}

function mergeRanges(ranges: HighlightRange[]): HighlightRange[] {
	const sorted = [...ranges]
		.filter((range) => range.start < range.end)
		.sort((a, b) => a.start - b.start || a.end - b.end);

	const merged: HighlightRange[] = [];
	for (const range of sorted) {
		const prev = merged[merged.length - 1];
		if (prev && range.start <= prev.end) {
			prev.end = Math.max(prev.end, range.end);
		} else {
			merged.push({ ...range });
		}
	}
	return merged;
}

function updateActiveSgr(activeSgr: string[], sequence: string): void {
	if (!SGR_SEQUENCE_PATTERN.test(sequence)) {
		return;
	}
	if (SGR_RESET_PATTERN.test(sequence)) {
		activeSgr.length = 0;
		return;
	}
	activeSgr.push(sequence);
}

function renderLine(line: string, ranges: HighlightRange[]): string {
	if (ranges.length === 0) {
		return line;
	}

	const merged = mergeRanges(ranges);
	if (merged.length === 0) {
		return line;
	}

	let result = "";
	let plainIndex = 0;
	let rangeIndex = 0;
	let inHighlight = false;
	const activeSgr: string[] = [];

	const parts = line.split(ANSI_SEQUENCE_PATTERN);
	for (let partIndex = 0; partIndex < parts.length; partIndex++) {
		const part = parts[partIndex];
		if (!part) continue;

		// Odd indices from split(capturingGroup) are matched ANSI escape sequences.
		if (partIndex % 2 === 1) {
			updateActiveSgr(activeSgr, part);
			if (!inHighlight) {
				result += part;
			}
			continue;
		}

		for (const ch of part) {
			if (
				!inHighlight &&
				rangeIndex < merged.length &&
				plainIndex === merged[rangeIndex].start
			) {
				result += HIGHLIGHT_START;
				inHighlight = true;
			}

			result += ch;
			plainIndex += 1;

			if (inHighlight && plainIndex === merged[rangeIndex].end) {
				result += HIGHLIGHT_END + activeSgr.join("");
				inHighlight = false;
				rangeIndex += 1;
			}
		}
	}

	if (inHighlight) {
		result += HIGHLIGHT_END;
	}

	return result;
}

/** Render output lines with cumulative highlight specs applied. */
export function renderHighlightedLines(lines: string[], specs: TerminalHighlightSpec[]): string[] {
	const lineRanges = buildHighlightRanges(lines, specs);
	return lines.map((line, index) => renderLine(line, lineRanges[index].ranges));
}

/**
 * ANSI sequence that moves up and rewrites output lines (for terminal recordings).
 * Clears each line before rewriting to avoid leftover characters.
 */
export function buildHighlightRefresh(output: string, specs: TerminalHighlightSpec[]): string {
	const lines = splitOutputLines(output);
	if (lines.length === 0 || specs.length === 0) {
		return "";
	}

	const highlighted = renderHighlightedLines(lines, specs);
	let sequence = `\x1b[${lines.length}A`;

	for (const line of highlighted) {
		sequence += `\x1b[2K${line}\n`;
	}

	return sequence;
}
