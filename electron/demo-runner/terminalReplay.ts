/** Minimal terminal emulator for replaying cast output into MP4 frames. */

const ESC = "\u001b";
const BEL = "\u0007";

const CSI_PATTERN = new RegExp(`^${ESC}\\[[\\x30-\\x3F]*[\\x20-\\x2F]*[\\x40-\\x7E]`);
const CHARSET_PATTERN = new RegExp(`^${ESC}\\([0-9B0-9A-Za-z]`);
const SINGLE_ESC_PATTERN = new RegExp(`^${ESC}[78DEHM=>c%]`);
const OSC_PATTERN = new RegExp(`^${ESC}\\][^${BEL}]*(?:${BEL}|${ESC}\\\\)`);

const STANDARD_PALETTE = [
	"#4b5563",
	"#f87171",
	"#4ade80",
	"#facc15",
	"#60a5fa",
	"#c084fc",
	"#22d3ee",
	"#e5e7eb",
] as const;

const BRIGHT_PALETTE = [
	"#9ca3af",
	"#fca5a5",
	"#86efac",
	"#fde047",
	"#93c5fd",
	"#d8b4fe",
	"#67e8f9",
	"#ffffff",
] as const;

const DEFAULT_INVERSE_FG = "#1a1a1a";
const DEFAULT_INVERSE_BG = "#e6e6e6";

export interface TerminalReplayOptions {
	/** Soft-wrap when a line reaches terminal width (for MP4 rendering). */
	wordWrap?: boolean;
	cols?: number;
	/** Coalesce rapid snapshots within this window in ms (default 40). */
	coalesceMs?: number;
}

export interface TerminalSnapshot {
	plain: string;
	html: string;
}

export interface CellStyle {
	bold: boolean;
	dim: boolean;
	underline: boolean;
	inverse: boolean;
	fg: string | null;
	bg: string | null;
}

export interface TerminalCell {
	ch: string;
	style: CellStyle;
}

export interface TerminalState {
	rows: TerminalCell[][];
	row: number;
	col: number;
	style: CellStyle;
}

const DEFAULT_STYLE: CellStyle = {
	bold: false,
	dim: false,
	underline: false,
	inverse: false,
	fg: null,
	bg: null,
};

export function createTerminalReplayState(): TerminalState {
	return {
		rows: [[]],
		row: 0,
		col: 0,
		style: DEFAULT_STYLE,
	};
}

function clampByte(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(255, Math.round(value)));
}

function toHex(r: number, g: number, b: number): string {
	const hex = (n: number) => clampByte(n).toString(16).padStart(2, "0");
	return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function xterm256ToHex(index: number): string {
	const n = clampByte(index);
	if (n < 8) {
		return STANDARD_PALETTE[n];
	}
	if (n < 16) {
		return BRIGHT_PALETTE[n - 8];
	}
	if (n < 232) {
		const cube = n - 16;
		const rIdx = Math.floor(cube / 36);
		const gIdx = Math.floor((cube % 36) / 6);
		const bIdx = cube % 6;
		const level = (v: number) => (v === 0 ? 0 : 55 + v * 40);
		return toHex(level(rIdx), level(gIdx), level(bIdx));
	}
	const gray = 8 + (n - 232) * 10;
	return toHex(gray, gray, gray);
}

function ensureRow(state: TerminalState, row: number): void {
	while (state.rows.length <= row) {
		state.rows.push([]);
	}
}

function clampCol(state: TerminalState): void {
	ensureRow(state, state.row);
	state.col = Math.max(0, Math.min(state.col, state.rows[state.row].length));
}

function clearCurrentLine(state: TerminalState, mode: number): void {
	ensureRow(state, state.row);
	const line = state.rows[state.row];

	if (mode === 0) {
		state.rows[state.row] = line.slice(0, state.col);
	} else if (mode === 1) {
		const clearEnd = Math.min(line.length, state.col + 1);
		for (let i = 0; i < clearEnd; i++) {
			line[i] = { ch: " ", style: DEFAULT_STYLE };
		}
	} else if (mode === 2) {
		state.rows[state.row] = [];
		state.col = 0;
	}
}

function applySgr(state: TerminalState, codes: number[]): void {
	const next: CellStyle = { ...state.style };

	for (let i = 0; i < codes.length; i++) {
		const code = codes[i];

		if (code === 0) {
			next.bold = false;
			next.dim = false;
			next.underline = false;
			next.inverse = false;
			next.fg = null;
			next.bg = null;
			continue;
		}
		if (code === 1) {
			next.bold = true;
			continue;
		}
		if (code === 2) {
			next.dim = true;
			continue;
		}
		if (code === 4) {
			next.underline = true;
			continue;
		}
		if (code === 7) {
			next.inverse = true;
			continue;
		}
		if (code === 22) {
			next.bold = false;
			next.dim = false;
			continue;
		}
		if (code === 24) {
			next.underline = false;
			continue;
		}
		if (code === 27) {
			next.inverse = false;
			continue;
		}
		if (code >= 30 && code <= 37) {
			next.fg = STANDARD_PALETTE[code - 30];
			continue;
		}
		if (code === 39) {
			next.fg = null;
			continue;
		}
		if (code >= 40 && code <= 47) {
			next.bg = STANDARD_PALETTE[code - 40];
			continue;
		}
		if (code === 49) {
			next.bg = null;
			continue;
		}
		if (code >= 90 && code <= 97) {
			next.fg = BRIGHT_PALETTE[code - 90];
			continue;
		}
		if (code >= 100 && code <= 107) {
			next.bg = BRIGHT_PALETTE[code - 100];
			continue;
		}

		if (code === 38 || code === 48) {
			const isFg = code === 38;
			const mode = codes[i + 1];
			if (mode === 5 && i + 2 < codes.length) {
				const color = xterm256ToHex(codes[i + 2]);
				if (isFg) next.fg = color;
				else next.bg = color;
				i += 2;
			} else if (mode === 2 && i + 4 < codes.length) {
				const color = toHex(codes[i + 2], codes[i + 3], codes[i + 4]);
				if (isFg) next.fg = color;
				else next.bg = color;
				i += 4;
			}
		}
	}

	state.style = next;
}

function resetScreen(state: TerminalState): void {
	state.rows = [[]];
	state.row = 0;
	state.col = 0;
	state.style = DEFAULT_STYLE;
}

function handleCsi(state: TerminalState, params: number[], command: string): void {
	const n = params[0] || 1;

	switch (command) {
		case "A":
			state.row = Math.max(0, state.row - n);
			clampCol(state);
			return;
		case "B":
			state.row += n;
			ensureRow(state, state.row);
			clampCol(state);
			return;
		case "C":
			state.col += n;
			clampCol(state);
			return;
		case "D":
			state.col = Math.max(0, state.col - n);
			return;
		case "G":
			state.col = Math.max(0, (params[0] || 1) - 1);
			clampCol(state);
			return;
		case "H":
		case "f": {
			state.row = Math.max(0, (params[0] || 1) - 1);
			state.col = Math.max(0, (params[1] || 1) - 1);
			ensureRow(state, state.row);
			clampCol(state);
			return;
		}
		case "K":
			clearCurrentLine(state, params[0] || 0);
			return;
		case "J": {
			const mode = params[0] || 0;
			if (mode === 2 || mode === 3) {
				resetScreen(state);
			}
			return;
		}
		case "m":
			applySgr(state, params.length === 0 ? [0] : params);
			return;
		case "h":
		case "l": {
			const set = command === "h";
			if (params.includes(1049) && set) {
				resetScreen(state);
			}
			return;
		}
		default:
			return;
	}
}

function maybeSoftWrapLine(state: TerminalState, options: TerminalReplayOptions): void {
	if (!options.wordWrap || !options.cols || options.cols <= 0 || state.col < options.cols) {
		return;
	}

	state.row += 1;
	state.col = 0;
	ensureRow(state, state.row);
}

function writeChar(state: TerminalState, char: string, options: TerminalReplayOptions = {}): void {
	maybeSoftWrapLine(state, options);
	ensureRow(state, state.row);

	const line = state.rows[state.row];
	while (line.length < state.col) {
		line.push({ ch: " ", style: DEFAULT_STYLE });
	}

	line[state.col] = { ch: char, style: state.style };
	state.col += 1;
}

function writeText(state: TerminalState, text: string, options: TerminalReplayOptions = {}): void {
	for (const char of text) {
		writeChar(state, char, options);
	}
}

function parseCsiParams(paramStr: string): number[] {
	if (paramStr === "") {
		return [0];
	}
	return paramStr.split(";").map((part) => (part === "" ? 0 : Number.parseInt(part, 10)));
}

function parseCsiBody(csiBody: string): { params: number[]; command: string } {
	let index = 0;
	while (
		index < csiBody.length &&
		csiBody.charCodeAt(index) >= 0x30 &&
		csiBody.charCodeAt(index) <= 0x3f
	) {
		index += 1;
	}
	while (
		index < csiBody.length &&
		csiBody.charCodeAt(index) >= 0x20 &&
		csiBody.charCodeAt(index) <= 0x2f
	) {
		index += 1;
	}
	const command = csiBody[index] ?? "";
	const paramStr = csiBody.slice(0, index).replace(/^[?><]/, "");
	return { params: parseCsiParams(paramStr), command };
}

/** Apply a PTY output chunk to terminal state (cursor control + text + SGR). */
export function applyTerminalChunk(
	state: TerminalState,
	data: string,
	options: TerminalReplayOptions = {},
): void {
	let index = 0;

	while (index < data.length) {
		const char = data[index];

		if (char === "\x1b") {
			const slice = data.slice(index);
			const csi = slice.match(CSI_PATTERN);
			if (csi) {
				const { params, command } = parseCsiBody(csi[0].slice(2));
				handleCsi(state, params, command);
				index += csi[0].length;
				continue;
			}

			const charset = slice.match(CHARSET_PATTERN);
			if (charset) {
				index += charset[0].length;
				continue;
			}

			const singleEsc = slice.match(SINGLE_ESC_PATTERN);
			if (singleEsc) {
				index += singleEsc[0].length;
				continue;
			}

			const osc = slice.match(OSC_PATTERN);
			if (osc) {
				index += osc[0].length;
				continue;
			}

			index += 1;
			continue;
		}

		if (char === "\n") {
			state.row += 1;
			state.col = 0;
			ensureRow(state, state.row);
			index += 1;
			continue;
		}

		if (char === "\r") {
			state.col = 0;
			index += 1;
			continue;
		}

		if (char === "\b") {
			state.col = Math.max(0, state.col - 1);
			index += 1;
			continue;
		}

		if (char === "\t") {
			const tabWidth = 8;
			const nextStop = state.col + (tabWidth - (state.col % tabWidth));
			writeText(state, " ".repeat(nextStop - state.col), options);
			index += 1;
			continue;
		}

		writeChar(state, char, options);
		index += 1;
	}
}

function styleToCss(style: CellStyle): string {
	const styles: string[] = [];
	if (style.bold) {
		styles.push("font-weight:700");
	}
	if (style.dim) {
		styles.push("opacity:0.75");
	}
	if (style.underline) {
		styles.push("text-decoration:underline");
	}

	const fg = style.inverse ? (style.bg ?? DEFAULT_INVERSE_FG) : style.fg;
	const bg = style.inverse ? (style.fg ?? DEFAULT_INVERSE_BG) : style.bg;

	if (fg) {
		styles.push(`color:${fg}`);
	}
	if (bg) {
		styles.push(`background-color:${bg}`);
	}

	return styles.join(";");
}

function renderRowHtml(cells: TerminalCell[]): string {
	if (cells.length === 0) {
		return "";
	}

	let html = "";
	let currentCss = styleToCss(cells[0].style);
	let runText = cells[0].ch;

	const flush = () => {
		const escaped = escapeHtml(runText);
		if (currentCss) {
			html += `<span style="${currentCss}">${escaped}</span>`;
		} else {
			html += escaped;
		}
	};

	for (let i = 1; i < cells.length; i++) {
		const nextCss = styleToCss(cells[i].style);
		if (nextCss === currentCss) {
			runText += cells[i].ch;
		} else {
			flush();
			currentCss = nextCss;
			runText = cells[i].ch;
		}
	}

	flush();
	return html;
}

export function terminalStateToSnapshot(state: TerminalState): TerminalSnapshot {
	const rendered = state.rows.map((cells) => ({
		plain: cells.map((cell) => cell.ch).join(""),
		html: renderRowHtml(cells),
	}));

	while (rendered.length > 0 && rendered[rendered.length - 1].plain === "") {
		rendered.pop();
	}

	return {
		plain: rendered.map((row) => row.plain).join("\n"),
		html: rendered.map((row) => row.html).join("\n"),
	};
}

export function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
