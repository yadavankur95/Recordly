import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../appPaths", () => ({
	USER_DATA_PATH: "/tmp/recordly-demo-runner-test",
}));

vi.mock("../../ipc/ffmpeg/binary", () => ({
	getFfmpegBinaryPath: vi.fn(async () => "ffmpeg"),
	getFfprobeBinaryPath: vi.fn(async () => "ffprobe"),
}));

import {
	buildHighlightRanges,
	buildHighlightRefresh,
	renderHighlightedLines,
	splitOutputLines,
} from "../terminalHighlight";
import {
	buildCastSegments,
	parseCastFile,
	replayCastSnapshots,
	stripAnsi,
	trimToRows,
} from "../terminalRenderer";
import {
	applyTerminalChunk,
	createTerminalReplayState,
	terminalStateToSnapshot,
} from "../terminalReplay";
import { ANSI, formatCommandLine } from "../terminalStyle";
import { defaultKokoroCacheDir, KOKORO_VOICE_IDS } from "../tts/kokoroAssets";
import { renderNarration } from "../tts/narrationAudio";
import { concatSamples, encodeWav, pcmDurationMs, shiftPitch } from "../tts/pcm";
import {
	isPlainNarration,
	parseNarrationScript,
	validateNarrationVoices,
} from "../tts/scriptMarkup";
import type { AudioFile, PcmAudio, TTSOptions, TTSProvider, Voice } from "../tts/types";

describe("terminalStyle", () => {
	it("redacts secrets via SecretRedactor callback unless logSecrets is true", () => {
		const cmd = "curl -H 'Authorization: Bearer tok_123'";
		const redact = (value: string) => value.replace("tok_123", "***");

		expect(formatCommandLine(cmd, { redact })).toBe("$ curl -H 'Authorization: Bearer ***'\n");
		expect(formatCommandLine(cmd, { redact, logSecrets: true })).toBe(
			"$ curl -H 'Authorization: Bearer tok_123'\n",
		);
	});
});

describe("terminalReplay", () => {
	it("replays text, cursor movement, line clear, and SGR colors into plain + html snapshots", () => {
		const state = createTerminalReplayState();
		applyTerminalChunk(state, "hello world\r\n");
		applyTerminalChunk(state, "\x1b[32mOK\x1b[0m\tready\r");
		applyTerminalChunk(state, "GO\x1b[K");

		const snap = terminalStateToSnapshot(state);
		expect(snap.plain).toBe("hello world\nGO");
		expect(snap.html).toContain("hello world");
	});

	it("renders SGR colors, bold, underline, inverse, and HTML-escapes special characters", () => {
		const state = createTerminalReplayState();
		applyTerminalChunk(state, "\x1b[1;31m<err>\x1b[0m & \x1b[7minv\x1b[0m");

		const snap = terminalStateToSnapshot(state);
		expect(snap.plain).toBe("<err> & inv");
		expect(snap.html).toContain("&lt;err&gt;");
		expect(snap.html).toContain("&amp;");
		expect(snap.html).toContain("font-weight:700");
		expect(snap.html).toContain("color:#f87171");
		expect(snap.html).toContain("background-color:#e6e6e6");
	});

	it("supports soft word wrapping when wordWrap and cols are specified", () => {
		const state = createTerminalReplayState();
		applyTerminalChunk(state, "abcdef", { wordWrap: true, cols: 4 });

		const snap = terminalStateToSnapshot(state);
		expect(snap.plain).toBe("abcd\nef");
	});
});

describe("terminalHighlight", () => {
	it("computes ranges against ANSI-stripped lines and restores active SGR after highlight", () => {
		const lines = [`${ANSI.green}status: ok${ANSI.reset}`, "status: ok again"];
		const ranges = buildHighlightRanges(lines, [{ text: "ok", occurrence: 2 }, { line: 1 }]);
		expect(ranges[0].ranges).toEqual([{ start: 0, end: 10 }]);
		expect(ranges[1].ranges).toEqual([{ start: 8, end: 10 }]);

		const highlighted = renderHighlightedLines(
			[`${ANSI.cyan}hello world${ANSI.reset}`],
			[{ text: "hello" }],
		);
		expect(highlighted[0]).toContain(
			`${ANSI.bold}${ANSI.yellow}hello${ANSI.reset}${ANSI.cyan}`,
		);
	});

	it("splits output lines and builds cursor-up refresh sequence", () => {
		expect(splitOutputLines("a\r\nb\n")).toEqual(["a", "b"]);
		const refresh = buildHighlightRefresh("line1\nline2\n", [{ line: 2 }]);
		expect(refresh.startsWith("\x1b[2A")).toBe(true);
		expect(refresh).toContain(`\x1b[2K${ANSI.bold}${ANSI.yellow}line2${ANSI.reset}\n`);
	});
});

describe("terminalRenderer cast parsing & replay", () => {
	it("parses asciinema v2 cast files and replays coalesced snapshots", () => {
		const rawCast = [
			JSON.stringify({ version: 2, width: 80, height: 24 }),
			JSON.stringify([0.01, "o", "first "]),
			JSON.stringify([0.01, "o", "burst"]),
			JSON.stringify([0.2, "o", "\r\nsecond line"]),
			JSON.stringify([0.05, "i", "ignored input"]),
		].join("\n");

		const { header, events } = parseCastFile(rawCast);
		expect(header).toEqual({ version: 2, width: 80, height: 24 });
		expect(events).toHaveLength(4);

		const snapshots = replayCastSnapshots(events, 10, { coalesceMs: 40 });
		expect(snapshots).toHaveLength(2);
		expect(snapshots[0].text).toBe("first burst");
		expect(snapshots[1].text).toBe("first burst\nsecond line");

		const segments = buildCastSegments(snapshots, 2);
		expect(segments).toHaveLength(2);
		expect(segments[0].duration).toBeCloseTo(0.21, 5);
		expect(segments[1].duration).toBe(2);
	});

	it("strips ANSI and trims output to max rows", () => {
		expect(stripAnsi("\x1b[32mhello\x1b[0m")).toBe("hello");
		expect(trimToRows("1\n2\n3\n4", 2)).toBe("3\n4");
	});
});

describe("scriptMarkup", () => {
	it("parses pauses, nested rate/pitch, sub aliases, and voice switches", () => {
		const script =
			'Open [emphasis]now[/emphasis]. [pause 1.5s] Use [sub "sequel"]SQL[/sub] with [voice am_adam][slow]care[/slow][/voice].';
		const parsed = parseNarrationScript(script, { knownVoices: KOKORO_VOICE_IDS });

		expect(parsed.warnings).toEqual([]);
		expect(isPlainNarration(parsed)).toBe(false);
		expect(parsed.spokenText).toBe("Open now . Use sequel with care .");
		expect(parsed.segments).toEqual([
			{ kind: "speech", text: "Open", rate: 1, semitones: 0, voice: undefined },
			{ kind: "speech", text: "now", rate: 0.9, semitones: 1.5, voice: undefined },
			{ kind: "speech", text: ".", rate: 1, semitones: 0, voice: undefined },
			{ kind: "pause", ms: 1500 },
			{ kind: "speech", text: "Use sequel with", rate: 1, semitones: 0, voice: undefined },
			{ kind: "speech", text: "care", rate: 0.85, semitones: 0, voice: "am_adam" },
			{ kind: "speech", text: ".", rate: 1, semitones: 0, voice: undefined },
		]);
	});

	it("warns on unknown directives and unknown voice ids", () => {
		const parsed = parseNarrationScript("See [1] and [voice am_adma]hi[/voice].");
		expect(parsed.warnings.length).toBeGreaterThanOrEqual(1);
		const voiceWarnings = validateNarrationVoices(parsed, KOKORO_VOICE_IDS);
		expect(voiceWarnings[0]).toContain("am_adam");
	});
});

describe("pcm", () => {
	it("resamples audio in shiftPitch and calculates duration", () => {
		const samples = new Float32Array([0, 0.5, 1, 0.5, 0, -0.5, -1, -0.5]);
		const up = shiftPitch(samples, 2);
		expect(up.length).toBe(4);
		expect(shiftPitch(samples, 1)).toBe(samples);
		expect(pcmDurationMs({ samples: new Float32Array(24_000), sampleRate: 24_000 })).toBe(1000);
	});

	it("concatenates chunks with boundary fades and drops empty chunks", () => {
		const a = new Float32Array(400).fill(1);
		const b = new Float32Array(400).fill(0.5);
		const merged = concatSamples([a, new Float32Array(0), b], {
			sampleRate: 24_000,
			fadeMs: 5,
		});

		expect(merged.length).toBe(800);
		// Boundary between a and b should fade smoothly toward 0.
		expect(merged[399]).toBe(0);
		expect(merged[400]).toBe(0);
		// Middle of chunks stays untouched.
		expect(merged[200]).toBe(1);
		expect(merged[600]).toBe(0.5);
	});

	it("encodes valid 16-bit mono PCM WAV header and clamped samples", () => {
		const wav = encodeWav({
			samples: new Float32Array([0, 1.5, -1.5]),
			sampleRate: 24_000,
		});

		expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
		expect(wav.toString("ascii", 8, 12)).toBe("WAVE");
		expect(wav.toString("ascii", 12, 16)).toBe("fmt ");
		expect(wav.readUInt16LE(22)).toBe(1); // mono
		expect(wav.readUInt32LE(24)).toBe(24_000);
		expect(wav.readUInt16LE(34)).toBe(16); // bits per sample
		expect(wav.readUInt32LE(40)).toBe(6); // 3 * 2 bytes
		expect(wav.readInt16LE(44)).toBe(0);
		expect(wav.readInt16LE(46)).toBe(32767);
		expect(wav.readInt16LE(48)).toBe(-32767);
	});
});

describe("kokoroAssets", () => {
	it("resolves default cache dir under Recordly USER_DATA_PATH/models/kokoro and includes 28 voices", () => {
		expect(defaultKokoroCacheDir()).toBe(
			path.join("/tmp/recordly-demo-runner-test", "models/kokoro"),
		);
		expect(KOKORO_VOICE_IDS).toHaveLength(28);
	});
});

describe("narrationAudio", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		while (tempDirs.length > 0) {
			const dir = tempDirs.pop();
			if (dir) {
				fs.rmSync(dir, { recursive: true, force: true });
			}
		}
	});

	function createMockProvider(): {
		provider: TTSProvider;
		audioCalls: Array<{ text: string; options: TTSOptions }>;
		sampleCalls: Array<{ text: string; options: TTSOptions }>;
	} {
		const audioCalls: Array<{ text: string; options: TTSOptions }> = [];
		const sampleCalls: Array<{ text: string; options: TTSOptions }> = [];

		const provider: TTSProvider = {
			id: "mock-tts",
			isAvailable: () => true,
			listVoices: async (): Promise<Voice[]> => [
				{ id: "af_heart", name: "Heart", engine: "mock" },
			],
			generateAudio: async (text: string, options: TTSOptions): Promise<AudioFile> => {
				audioCalls.push({ text, options });
				const outPath = options.outputPath ?? "/tmp/mock.wav";
				return { path: outPath, durationMs: 1200, format: "wav" };
			},
			generateSamples: async (text: string, options: TTSOptions): Promise<PcmAudio> => {
				sampleCalls.push({ text, options });
				// 500ms at 24kHz = 12,000 samples
				return {
					samples: new Float32Array(12_000).fill(0.25),
					sampleRate: 24_000,
				};
			},
		};

		return { provider, audioCalls, sampleCalls };
	}

	it("delegates plain narration directly to provider.generateAudio with single segment timing", async () => {
		const { provider, audioCalls, sampleCalls } = createMockProvider();
		const result = await renderNarration(
			"Welcome to Recordly.",
			{ voice: "af_heart", outputPath: "/tmp/plain-narration.wav" },
			provider,
		);

		expect(audioCalls).toHaveLength(1);
		expect(sampleCalls).toHaveLength(0);
		expect(result.path).toBe("/tmp/plain-narration.wav");
		expect(result.durationMs).toBe(1200);
		expect(result.spokenText).toBe("Welcome to Recordly.");
		expect(result.segments).toEqual([
			{
				text: "Welcome to Recordly.",
				startMs: 0,
				endMs: 1200,
				rate: 1,
				semitones: 0,
			},
		]);
	});

	it("renders marked-up narration with pauses, voice switches, and accurate segment timings", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recordly-narration-test-"));
		tempDirs.push(dir);
		const outPath = path.join(dir, "narration.wav");
		const { provider, sampleCalls } = createMockProvider();

		const result = await renderNarration(
			"First part. [pause 500ms] [voice am_adam]Second part.[/voice]",
			{ voice: "af_heart", outputPath: outPath },
			provider,
		);

		expect(fs.existsSync(outPath)).toBe(true);
		expect(sampleCalls).toHaveLength(2);
		expect(sampleCalls[0].options.voice).toBe("af_heart");
		expect(sampleCalls[1].options.voice).toBe("am_adam");
		expect(result.durationMs).toBe(1500);
		expect(result.spokenText).toBe("First part. Second part.");
		expect(result.segments).toEqual([
			{
				text: "First part.",
				startMs: 0,
				endMs: 500,
				rate: 1,
				semitones: 0,
			},
			{
				text: "Second part.",
				startMs: 1000,
				endMs: 1500,
				rate: 1,
				semitones: 0,
				voice: "am_adam",
			},
		]);
	});

	it("throws when narration contains only directives and no spoken words", async () => {
		const { provider } = createMockProvider();
		await expect(renderNarration("[pause 1s]", {}, provider)).rejects.toThrow(
			/no words to speak/i,
		);
	});
});
