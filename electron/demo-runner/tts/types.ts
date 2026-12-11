export interface Voice {
	id: string;
	name: string;
	language?: string;
	gender?: "male" | "female" | "neutral";
	engine: string;
}

export interface TTSOptions {
	voice?: string;
	speed?: number;
	format?: "wav" | "mp3";
	/** When set, write audio to this path instead of a temp file. */
	outputPath?: string;
}

export interface AudioFile {
	path: string;
	durationMs: number;
	format: string;
	warnings?: string[];
}

export interface NarrationSegmentTiming {
	text: string;
	startMs: number;
	endMs: number;
	voice?: string;
	rate: number;
	semitones: number;
}

export interface NarrationAudioResult extends AudioFile {
	segments: NarrationSegmentTiming[];
	spokenText: string;
}

export interface TTSProviderStatus {
	available: boolean;
	ready: boolean;
	reason?: string;
	details?: Record<string, unknown>;
}

/** Raw mono audio, used to stitch narration passages together before encoding. */
export interface PcmAudio {
	samples: Float32Array;
	sampleRate: number;
}

export interface TTSProvider {
	readonly id: string;
	isAvailable(): boolean;
	status?(): TTSProviderStatus;
	listVoices(): Promise<Voice[]>;
	generateAudio(text: string, options: TTSOptions): Promise<AudioFile>;
	/**
	 * Synthesise without encoding a file, so narration directives (pauses, pitch,
	 * per-passage rate) can be assembled from several passages into one track.
	 */
	generateSamples(text: string, options: TTSOptions): Promise<PcmAudio>;
}
