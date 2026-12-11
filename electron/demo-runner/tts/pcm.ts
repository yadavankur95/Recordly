import fs from "node:fs";
import path from "node:path";
import type { PcmAudio } from "./types";

/** Duration of a mono PCM buffer, in milliseconds. */
export function pcmDurationMs(audio: PcmAudio): number {
	if (audio.sampleRate <= 0) return 0;
	return Math.round((audio.samples.length / audio.sampleRate) * 1000);
}

export function silence(ms: number, sampleRate: number): Float32Array {
	return new Float32Array(Math.max(0, Math.round((ms / 1000) * sampleRate)));
}

const DEFAULT_SAMPLE_RATE = 24_000;
const DEFAULT_BOUNDARY_FADE_MS = 5;

export interface ConcatSamplesOptions {
	sampleRate?: number;
	/** Duration of boundary fade-out/fade-in in milliseconds to prevent clicks (~5ms). */
	fadeMs?: number;
}

export function concatSamples(
	chunks: Float32Array[],
	options: ConcatSamplesOptions = {},
): Float32Array {
	const nonEmpty = chunks.filter((chunk) => chunk.length > 0);
	const total = nonEmpty.reduce((sum, chunk) => sum + chunk.length, 0);
	const merged = new Float32Array(total);
	const sampleRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;
	const fadeMs = options.fadeMs ?? DEFAULT_BOUNDARY_FADE_MS;
	const targetFadeSamples =
		sampleRate > 0 && fadeMs > 0 ? Math.round((fadeMs / 1000) * sampleRate) : 0;

	let offset = 0;
	for (let index = 0; index < nonEmpty.length; index += 1) {
		const chunk = nonEmpty[index];
		merged.set(chunk, offset);

		if (targetFadeSamples > 0) {
			const fadeSamples = Math.min(targetFadeSamples, Math.floor(chunk.length / 4));
			if (fadeSamples > 0) {
				if (index > 0) {
					for (let i = 0; i < fadeSamples; i += 1) {
						merged[offset + i] *= i / fadeSamples;
					}
				}
				if (index < nonEmpty.length - 1) {
					const end = offset + chunk.length;
					for (let i = 0; i < fadeSamples; i += 1) {
						merged[end - 1 - i] *= i / fadeSamples;
					}
				}
			}
		}

		offset += chunk.length;
	}
	return merged;
}

/**
 * Shift pitch by resampling: playing samples back faster raises every frequency
 * by the same factor. It also shortens the audio, which the caller compensates
 * for by synthesising that passage proportionally slower.
 */
export function shiftPitch(samples: Float32Array, factor: number): Float32Array {
	if (!Number.isFinite(factor) || factor <= 0 || factor === 1 || samples.length === 0) {
		return samples;
	}
	const length = Math.max(1, Math.round(samples.length / factor));
	const shifted = new Float32Array(length);
	for (let i = 0; i < length; i += 1) {
		const source = i * factor;
		const index = Math.floor(source);
		const next = Math.min(index + 1, samples.length - 1);
		const fraction = source - index;
		// Linear interpolation: cheap, and inaudible at the ±12 semitones we allow.
		shifted[i] = samples[index] * (1 - fraction) + samples[next] * fraction;
	}
	return shifted;
}

/** Encode mono float samples as a 16-bit PCM WAV file. */
export function encodeWav(audio: PcmAudio): Buffer {
	const bytesPerSample = 2;
	const dataLength = audio.samples.length * bytesPerSample;
	const buffer = Buffer.alloc(44 + dataLength);

	buffer.write("RIFF", 0);
	buffer.writeUInt32LE(36 + dataLength, 4);
	buffer.write("WAVE", 8);
	buffer.write("fmt ", 12);
	buffer.writeUInt32LE(16, 16); // PCM header size
	buffer.writeUInt16LE(1, 20); // PCM format
	buffer.writeUInt16LE(1, 22); // mono
	buffer.writeUInt32LE(audio.sampleRate, 24);
	buffer.writeUInt32LE(audio.sampleRate * bytesPerSample, 28); // byte rate
	buffer.writeUInt16LE(bytesPerSample, 32); // block align
	buffer.writeUInt16LE(16, 34); // bits per sample
	buffer.write("data", 36);
	buffer.writeUInt32LE(dataLength, 40);

	for (let i = 0; i < audio.samples.length; i += 1) {
		const clamped = Math.max(-1, Math.min(1, audio.samples[i]));
		buffer.writeInt16LE(Math.round(clamped * 32767), 44 + i * bytesPerSample);
	}
	return buffer;
}

export function writeWavFile(filePath: string, audio: PcmAudio): void {
	fs.mkdirSync(path.dirname(filePath), { recursive: true });
	fs.writeFileSync(filePath, encodeWav(audio));
}
