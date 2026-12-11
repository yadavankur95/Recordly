import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { chromium, type Page } from "playwright";
import { getFfmpegBinaryPath } from "../ipc/ffmpeg/binary";
import {
	applyTerminalChunk,
	createTerminalReplayState,
	type TerminalReplayOptions,
	terminalStateToSnapshot,
} from "./terminalReplay";

const execFileAsync = promisify(execFile);

const ESC = "\u001b";
const BEL = "\u0007";
const ANSI_CSI_RE = new RegExp(`${ESC}\\[[0-9;?]*[ -/]*[@-~]`, "g");
const ANSI_OSC_RE = new RegExp(`${ESC}\\][^${BEL}]*(?:${BEL}|${ESC}\\\\)`, "g");
const ANSI_SINGLE_RE = new RegExp(`${ESC}[@-Z\\\\-_]`, "g");

export type CastEvent = [number, "o" | "i", string];

export interface CastHeader {
	version: number;
	width: number;
	height: number;
}

export interface CastSnapshot {
	time: number;
	text: string;
	html: string;
}

export interface CastSegment {
	text: string;
	html: string;
	duration: number;
}

export type ProgressReporter = (message: string) => void;

export interface CastToMp4Options {
	width?: number;
	height?: number;
	fps?: number;
	/** Extra seconds to hold the final frame. */
	tailPadding?: number;
	fontSize?: number;
	backgroundColor?: string;
	/** Default text color for non-ANSI content (default #e6e6e6). */
	foregroundColor?: string;
	/** Soft-wrap long lines at terminal width when rendering frames (default true). */
	wordWrap?: boolean;
	/** Optional custom output path for the rendered MP4 file. */
	outputPath?: string;
	/** Optional path to Playwright / managed Chromium executable for headless rendering. */
	executablePath?: string;
	/** Optional callback for long-running render progress (stdout/UI). */
	onProgress?: ProgressReporter;
}

let ffmpegAvailable: boolean | undefined;

async function resolveFfmpegPath(): Promise<string | null> {
	try {
		return await getFfmpegBinaryPath();
	} catch {
		return null;
	}
}

export async function isFfmpegAvailable(): Promise<boolean> {
	if (ffmpegAvailable !== undefined) {
		return ffmpegAvailable;
	}

	const binaryPath = await resolveFfmpegPath();
	ffmpegAvailable = binaryPath !== null;
	return ffmpegAvailable;
}

export function resetFfmpegAvailabilityCache(): void {
	ffmpegAvailable = undefined;
}

export function parseCastFile(content: string): { header: CastHeader; events: CastEvent[] } {
	const lines = content.trim().split("\n").filter(Boolean);
	if (lines.length === 0) {
		throw new Error("Cast file is empty");
	}

	const header = JSON.parse(lines[0]) as CastHeader;
	const events = lines.slice(1).map((line) => JSON.parse(line) as CastEvent);
	return { header, events };
}

/** Strip common ANSI escape sequences from terminal output. */
export function stripAnsi(text: string): string {
	return text.replace(ANSI_CSI_RE, "").replace(ANSI_OSC_RE, "").replace(ANSI_SINGLE_RE, "");
}

/** Replay cast output events into timed terminal text snapshots, coalescing rapid bursts (<40ms). */
export function replayCastSnapshots(
	events: CastEvent[],
	maxRows: number,
	replayOptions: TerminalReplayOptions = {},
): CastSnapshot[] {
	const state = createTerminalReplayState();
	const coalesceSec = (replayOptions.coalesceMs ?? 40) / 1_000;
	let time = 0;
	const snapshots: CastSnapshot[] = [];

	for (const [delta, type, data] of events) {
		time += delta;
		if (type !== "o") {
			continue;
		}

		applyTerminalChunk(state, data, replayOptions);
		const snapshot = terminalStateToSnapshot(state);
		const text = trimToRows(snapshot.plain, maxRows);
		const html = trimToRows(snapshot.html, maxRows);
		const last = snapshots[snapshots.length - 1];

		if (last && coalesceSec > 0 && time - last.time < coalesceSec) {
			last.text = text;
			last.html = html;
		} else {
			snapshots.push({ time, text, html });
		}
	}

	if (snapshots.length === 0) {
		snapshots.push({ time: 0, text: "", html: "" });
	}

	return snapshots;
}

export function trimToRows(text: string, rows: number): string {
	const lines = text.replace(/\r/g, "").split("\n");
	if (lines.length <= rows) {
		return lines.join("\n");
	}
	return lines.slice(-rows).join("\n");
}

const DEFAULT_FRAME_PADDING = 48;
const DEFAULT_LINE_HEIGHT_RATIO = 1.45;
const DEFAULT_FONT_SIZE = 28;
const MONOSPACE_CHAR_WIDTH_RATIO = 0.62;

export function computeTerminalLineHeight(
	fontSize: number,
	lineHeightRatio = DEFAULT_LINE_HEIGHT_RATIO,
): number {
	return fontSize * lineHeightRatio;
}

/** Font size that fits the recorded terminal width inside the MP4 frame. */
export function computeTerminalFontSize(
	terminalCols: number,
	videoWidth: number,
	padding = DEFAULT_FRAME_PADDING,
	maxFontSize = DEFAULT_FONT_SIZE,
): number {
	const contentWidth = videoWidth - padding * 2;
	const fitSize = Math.floor(contentWidth / (terminalCols * MONOSPACE_CHAR_WIDTH_RATIO));
	return Math.max(10, Math.min(maxFontSize, fitSize));
}

/** Rows that fit in the MP4 frame at the given font size (matches renderTerminalFrame CSS). */
export function computeVisibleTerminalRows(
	videoHeight: number,
	fontSize: number,
	padding = DEFAULT_FRAME_PADDING,
	lineHeightRatio = DEFAULT_LINE_HEIGHT_RATIO,
): number {
	const lineHeight = computeTerminalLineHeight(fontSize, lineHeightRatio);
	const available = videoHeight - padding * 2;
	// Keep one line of vertical slack so the last row is never partially clipped.
	return Math.max(1, Math.floor(available / lineHeight) - 1);
}

/** Convert snapshots into timed segments for ffmpeg concat. */
export function buildCastSegments(
	snapshots: CastSnapshot[],
	tailPadding: number,
	minDuration = 0.04,
): CastSegment[] {
	return snapshots.map((snapshot, index) => {
		const duration =
			index + 1 < snapshots.length ? snapshots[index + 1].time - snapshot.time : tailPadding;
		return {
			text: snapshot.text,
			html: snapshot.html,
			duration: Math.max(duration, minDuration),
		};
	});
}

async function initTerminalScreen(
	page: Page,
	options: {
		fontSize: number;
		lineHeightPx: number;
		displayRows: number;
		backgroundColor: string;
		foregroundColor: string;
		wordWrap: boolean;
	},
): Promise<void> {
	const screenHeight = Math.round(options.displayRows * options.lineHeightPx);
	const whiteSpace = options.wordWrap ? "pre-wrap" : "pre";
	const wrapRules = options.wordWrap ? "overflow-wrap: anywhere; word-break: break-word;" : "";
	const pageHtml = `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8" />
  <style>
    html, body {
      margin: 0;
      width: 100%;
      height: 100%;
      background: ${options.backgroundColor};
      color: ${options.foregroundColor};
      box-sizing: border-box;
      overflow: hidden;
    }
    body {
      padding: ${DEFAULT_FRAME_PADDING}px;
      overflow: hidden;
    }
    .terminal-screen {
      width: 100%;
      max-height: ${screenHeight}px;
      overflow: hidden;
      white-space: ${whiteSpace};
      ${wrapRules}
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: ${options.fontSize}px;
      line-height: ${options.lineHeightPx}px;
    }
  </style>
</head>
<body><div class="terminal-screen"></div></body>
</html>`;

	await page.setContent(pageHtml, { waitUntil: "load" });
}

async function updateTerminalScreen(page: Page, html: string): Promise<void> {
	await page.evaluate((content) => {
		const screen = document.querySelector(".terminal-screen");
		if (screen) {
			screen.innerHTML = content;
		}
	}, html || " ");
}

/**
 * Render an asciinema v2 cast file to terminal.mp4 via Playwright PNG frames + ffmpeg concat.
 * Works without libass/drawtext (Homebrew ffmpeg often omits those filters).
 */
export async function exportCastToMp4(
	castPath: string,
	options: CastToMp4Options = {},
): Promise<string | null> {
	if (!(await isFfmpegAvailable())) {
		return null;
	}

	const ffmpegPath = await resolveFfmpegPath();
	if (!ffmpegPath) {
		return null;
	}

	const castContent = fs.readFileSync(castPath, "utf8");
	const { header, events } = parseCastFile(castContent);

	const videoWidth = options.width ?? 1920;
	const videoHeight = options.height ?? 1080;
	const backgroundColor = options.backgroundColor ?? "#1a1a1a";
	const foregroundColor = options.foregroundColor ?? "#e6e6e6";
	const wordWrap = options.wordWrap ?? true;
	const fontSize = options.fontSize ?? computeTerminalFontSize(header.width ?? 120, videoWidth);
	const lineHeightPx = computeTerminalLineHeight(fontSize);

	const visibleRows = computeVisibleTerminalRows(videoHeight, fontSize);
	const displayRows = Math.min(header.height ?? 35, visibleRows);
	const snapshots = replayCastSnapshots(events, displayRows, {
		wordWrap,
		cols: header.width ?? 120,
	});

	const tailPadding = options.tailPadding ?? 2;
	const segments = buildCastSegments(snapshots, tailPadding);

	const outputDir = path.dirname(castPath);
	const mp4Path = options.outputPath
		? path.resolve(options.outputPath)
		: path.join(outputDir, "terminal.mp4");
	fs.mkdirSync(path.dirname(mp4Path), { recursive: true });
	const framesDir = path.join(outputDir, ".terminal-frames");
	fs.mkdirSync(framesDir, { recursive: true });

	const executablePath =
		options.executablePath ??
		process.env.RECORDLY_CHROMIUM_PATH ??
		process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH;
	const browser = await chromium.launch({
		headless: true,
		...(executablePath ? { executablePath } : {}),
	});
	const page = await browser.newPage({
		viewport: { width: videoWidth, height: videoHeight },
	});

	const concatLines = ["ffconcat version 1.0"];
	const frameNames: string[] = [];
	const onProgress = options.onProgress;
	const totalFrames = segments.length;
	const progressInterval = Math.max(1, Math.floor(totalFrames / 4));

	onProgress?.(`Rendering terminal video (${totalFrames} frames)...`);

	try {
		await initTerminalScreen(page, {
			fontSize,
			lineHeightPx,
			displayRows,
			backgroundColor,
			foregroundColor,
			wordWrap,
		});

		let prevHtml: string | undefined;
		for (let index = 0; index < segments.length; index++) {
			const frameName = `frame-${String(index).padStart(4, "0")}.png`;
			const framePath = path.join(framesDir, frameName);
			const segmentHtml = segments[index].html;
			if (index === 0 || segmentHtml !== prevHtml) {
				await updateTerminalScreen(page, segmentHtml);
				prevHtml = segmentHtml;
			}
			await page.screenshot({ path: framePath, type: "png" });
			frameNames.push(frameName);
			concatLines.push(`file '${frameName}'`);
			concatLines.push(`duration ${segments[index].duration.toFixed(3)}`);

			const frameNumber = index + 1;
			if (
				frameNumber === 1 ||
				frameNumber === totalFrames ||
				frameNumber % progressInterval === 0
			) {
				onProgress?.(`Rendering terminal video: ${frameNumber}/${totalFrames} frames...`);
			}
		}

		concatLines.push(`file '${frameNames[frameNames.length - 1]}'`);

		const concatPath = path.join(framesDir, "concat.txt");
		fs.writeFileSync(concatPath, `${concatLines.join("\n")}\n`, "utf8");

		onProgress?.("Encoding terminal.mp4 with ffmpeg...");

		const ffmpegArgs = [
			"-y",
			"-f",
			"concat",
			"-safe",
			"0",
			"-i",
			"concat.txt",
			"-c:v",
			"libx264",
			"-pix_fmt",
			"yuv420p",
			"-movflags",
			"+faststart",
			...(options.fps ? ["-r", String(options.fps)] : []),
			mp4Path,
		];

		await execFileAsync(ffmpegPath, ffmpegArgs, { cwd: framesDir });

		onProgress?.(`Terminal video saved: ${path.basename(mp4Path)}`);
	} finally {
		await browser.close();
		fs.rmSync(framesDir, { recursive: true, force: true });
	}

	return mp4Path;
}
