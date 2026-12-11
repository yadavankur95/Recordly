import path from "node:path";
import { getTtsProvider, ttsOutputDir } from "./kokoro";
import { concatSamples, pcmDurationMs, shiftPitch, silence, writeWavFile } from "./pcm";
import { isPlainNarration, type NarrationSegment, parseNarrationScript } from "./scriptMarkup";
import type {
	NarrationAudioResult,
	NarrationSegmentTiming,
	TTSOptions,
	TTSProvider,
} from "./types";

const DEFAULT_SAMPLE_RATE = 24_000;
const SPEED_LIMITS = { min: 0.5, max: 2 };

const clamp = (value: number, min: number, max: number): number =>
	Math.min(max, Math.max(min, value));

type SpeechSegment = Extract<NarrationSegment, { kind: "speech" }>;

type RenderedChunk =
	| { kind: "pause"; pauseMs: number }
	| { kind: "speech"; segment: SpeechSegment; samples: Float32Array };

/**
 * Render a narration script, honouring the inline directives in it.
 *
 * Each spoken passage is synthesised on its own so it can carry its own rate,
 * voice and pitch, `[pause]` becomes real silence, and the pieces are joined
 * into a single wav. Plain scripts skip all of that and go straight to the
 * provider, so the common case is unchanged.
 *
 * Returns `NarrationAudioResult` (`AudioFile` + per-segment start/end timings)
 * so callers can populate both timeline `AudioRegion[]` and `CaptionCue[]`.
 *
 * Pitch is applied by resampling, which also changes tempo, so the passage is
 * synthesised at the inverse speed to keep the requested pace.
 */
export async function renderNarration(
	script: string,
	options: TTSOptions = {},
	provider: TTSProvider = getTtsProvider(),
): Promise<NarrationAudioResult> {
	const parsed = parseNarrationScript(script);
	const spoken = parsed.segments.filter(
		(segment): segment is SpeechSegment => segment.kind === "speech",
	);

	if (spoken.length === 0) {
		throw new Error("This narration has no words to speak — only directives.");
	}

	if (isPlainNarration(parsed)) {
		const audio = await provider.generateAudio(spoken[0].text, options);
		const warnings = [...(audio.warnings ?? []), ...parsed.warnings];
		return {
			...audio,
			spokenText: parsed.spokenText,
			segments: [
				{
					text: spoken[0].text,
					startMs: 0,
					endMs: audio.durationMs,
					rate: spoken[0].rate,
					semitones: spoken[0].semitones,
					...(spoken[0].voice ? { voice: spoken[0].voice } : {}),
				},
			],
			...(warnings.length > 0 ? { warnings } : {}),
		};
	}

	const baseSpeed = options.speed ?? 1;
	const rendered: RenderedChunk[] = [];
	const warnings: string[] = [...parsed.warnings];
	let sampleRate = DEFAULT_SAMPLE_RATE;

	for (const segment of parsed.segments) {
		if (segment.kind === "pause") {
			rendered.push({ kind: "pause", pauseMs: segment.ms });
			continue;
		}

		const pitchFactor = 2 ** (segment.semitones / 12);
		const rawSpeed = (baseSpeed * segment.rate) / pitchFactor;
		const clampedSpeed = clamp(rawSpeed, SPEED_LIMITS.min, SPEED_LIMITS.max);
		if (clampedSpeed !== rawSpeed) {
			const warning =
				`Narration segment speed ${rawSpeed.toFixed(2)}x saturated to ${clampedSpeed}x ` +
				`(supported range [${SPEED_LIMITS.min}, ${SPEED_LIMITS.max}]) for "${segment.text}".`;
			warnings.push(warning);
			console.warn(warning);
		}

		const audio = await provider.generateSamples(segment.text, {
			...options,
			voice: segment.voice ?? options.voice,
			speed: clampedSpeed,
		});
		sampleRate = audio.sampleRate || sampleRate;
		rendered.push({
			kind: "speech",
			segment,
			samples: shiftPitch(audio.samples, pitchFactor),
		});
	}

	const pcmChunks: Float32Array[] = [];
	const segmentTimings: NarrationSegmentTiming[] = [];
	let sampleCursor = 0;

	for (const item of rendered) {
		if (item.kind === "pause") {
			const pauseChunk = silence(item.pauseMs, sampleRate);
			pcmChunks.push(pauseChunk);
			sampleCursor += pauseChunk.length;
			continue;
		}

		const startSample = sampleCursor;
		pcmChunks.push(item.samples);
		sampleCursor += item.samples.length;

		const startMs = Math.round((startSample / sampleRate) * 1000);
		const endMs = Math.round((sampleCursor / sampleRate) * 1000);
		segmentTimings.push({
			text: item.segment.text,
			startMs,
			endMs,
			rate: item.segment.rate,
			semitones: item.segment.semitones,
			...(item.segment.voice ? { voice: item.segment.voice } : {}),
		});
	}

	const samples = concatSamples(pcmChunks, { sampleRate });
	const outPath = options.outputPath ?? path.join(ttsOutputDir(), `narration-${Date.now()}.wav`);
	writeWavFile(outPath, { samples, sampleRate });

	return {
		path: outPath,
		durationMs: pcmDurationMs({ samples, sampleRate }),
		format: "wav",
		segments: segmentTimings,
		spokenText: parsed.spokenText,
		...(warnings.length > 0 ? { warnings } : {}),
	};
}
