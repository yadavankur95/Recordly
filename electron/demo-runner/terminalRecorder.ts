import fs from "node:fs";
import path from "node:path";
import { exportCastToMp4, type ProgressReporter } from "./terminalRenderer";

type CastEvent = [number, "o" | "i", string];

export interface Recorder {
	start(): Promise<void>;
	stop(): Promise<void>;
	pause(): Promise<void>;
	finalize(): Promise<string>;
}

export interface TerminalRecorderOptions {
	outputDir: string;
	filename?: string;
	cols?: number;
	rows?: number;
	shell?: string;
	term?: string;
	/** Also render terminal.mp4 from the cast (requires ffmpeg). Default true. */
	exportMp4?: boolean;
	/** Optional custom output path for the rendered MP4 file. */
	mp4OutputPath?: string;
	/** MP4 frame width (default 1920). */
	width?: number;
	/** MP4 frame height (default 1080). */
	height?: number;
	/** MP4 FPS override. */
	fps?: number;
	/** Extra seconds to hold the final MP4 frame. */
	tailPadding?: number;
	/** MP4 font size override. */
	fontSize?: number;
	/** MP4 frame background (default #1a1a1a). */
	backgroundColor?: string;
	/** MP4 default text color (default #e6e6e6). */
	foregroundColor?: string;
	/** Soft-wrap long lines at terminal width in MP4 frames (default true). */
	wordWrap?: boolean;
	/** Optional path to managed Chromium executable for headless MP4 rendering. */
	executablePath?: string;
	onProgress?: ProgressReporter;
}

/**
 * Records PTY output as an asciinema v2 cast file.
 * Attach via {@link writeOutput} / {@link writeInput} while CLI steps run.
 */
export class TerminalRecorder implements Recorder {
	private readonly outputPath: string;
	private readonly cols: number;
	private readonly rows: number;
	private readonly shell: string;
	private readonly term: string;
	private readonly exportMp4: boolean;

	private started = false;
	private stopped = false;
	private paused = false;
	private headerWritten = false;
	private startTime = 0;
	private lastEventTime = 0;

	constructor(private readonly options: TerminalRecorderOptions) {
		this.outputPath = path.join(options.outputDir, options.filename ?? "terminal.cast");
		this.cols = options.cols ?? 120;
		this.rows = options.rows ?? 35;
		this.shell = options.shell ?? process.env.SHELL ?? "/bin/bash";
		this.term = options.term ?? "xterm-256color";
		this.exportMp4 = options.exportMp4 ?? true;
	}

	/** Record PTY stdout/stderr output. */
	writeOutput(data: string): void {
		if (!this.started || this.stopped) return;
		this.appendEvent("o", data);
	}

	/** Record user input sent to the PTY. */
	writeInput(data: string): void {
		if (!this.started || this.stopped) return;
		this.appendEvent("i", data);
	}

	async start(): Promise<void> {
		if (this.started) return;
		this.started = true;
		this.startTime = Date.now();
		this.lastEventTime = this.startTime;
		this.ensureHeaderWritten();
	}

	async stop(): Promise<void> {
		this.stopped = true;
	}

	async pause(): Promise<void> {
		this.paused = true;
	}

	async finalize(): Promise<string> {
		this.options.onProgress?.("Writing terminal.cast...");
		this.ensureHeaderWritten();

		if (this.exportMp4) {
			try {
				await exportCastToMp4(this.outputPath, {
					width: this.options.width,
					height: this.options.height,
					fps: this.options.fps,
					tailPadding: this.options.tailPadding,
					fontSize: this.options.fontSize,
					backgroundColor: this.options.backgroundColor,
					foregroundColor: this.options.foregroundColor,
					wordWrap: this.options.wordWrap,
					outputPath: this.options.mp4OutputPath,
					executablePath: this.options.executablePath,
					onProgress: this.options.onProgress,
				});
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				process.stderr.write(
					`[demo-runner] Warning: could not render terminal.mp4: ${message}\n`,
				);
			}
		}

		return this.options.outputDir;
	}

	getCastPath(): string {
		return this.outputPath;
	}

	isPaused(): boolean {
		return this.paused;
	}

	isStarted(): boolean {
		return this.started;
	}

	isStopped(): boolean {
		return this.stopped;
	}

	private ensureHeaderWritten(): void {
		if (this.headerWritten) return;

		const header = {
			version: 2,
			width: this.cols,
			height: this.rows,
			timestamp: Math.floor((this.startTime || Date.now()) / 1_000),
			env: {
				SHELL: this.shell,
				TERM: this.term,
			},
		};

		fs.mkdirSync(this.options.outputDir, { recursive: true });
		fs.writeFileSync(this.outputPath, `${JSON.stringify(header)}\n`, "utf8");
		this.headerWritten = true;
	}

	private appendEvent(type: "o" | "i", data: string): void {
		this.ensureHeaderWritten();
		const now = Date.now();
		const delta = (now - this.lastEventTime) / 1_000;
		this.lastEventTime = now;
		const event: CastEvent = [delta, type, data];
		fs.appendFileSync(this.outputPath, `${JSON.stringify(event)}\n`, "utf8");
	}
}
