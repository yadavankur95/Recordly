import { execFile } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { getFfprobeBinaryPath } from "../../ipc/ffmpeg/binary";
import {
	configureKokoroVoicesDir,
	defaultKokoroCacheDir,
	defaultKokoroVoicesDir,
	ensureVoiceBinOnDisk,
	isKokoroModelCached,
	isKokoroVoiceCached,
	KOKORO_MODEL_ID,
	KOKORO_VOICE_IDS,
	kokoroModelOnnxPath,
	resolveKokoroPackageRoot,
} from "./kokoroAssets";
import type {
	AudioFile,
	PcmAudio,
	TTSOptions,
	TTSProvider,
	TTSProviderStatus,
	Voice,
} from "./types";

const DEFAULT_VOICE = "af_heart";
const nodeRequire = createRequire(import.meta.url);
const execFileAsync = promisify(execFile);

interface KokoroVoiceMeta {
	name: string;
	language: string;
	gender: string;
}

/** Static Kokoro voice catalog — avoids loading the model just to populate the UI. */
export const KOKORO_VOICE_CATALOG: Record<string, KokoroVoiceMeta> = {
	af_heart: { name: "Heart", language: "en-us", gender: "Female" },
	af_alloy: { name: "Alloy", language: "en-us", gender: "Female" },
	af_aoede: { name: "Aoede", language: "en-us", gender: "Female" },
	af_bella: { name: "Bella", language: "en-us", gender: "Female" },
	af_jessica: { name: "Jessica", language: "en-us", gender: "Female" },
	af_kore: { name: "Kore", language: "en-us", gender: "Female" },
	af_nicole: { name: "Nicole", language: "en-us", gender: "Female" },
	af_nova: { name: "Nova", language: "en-us", gender: "Female" },
	af_river: { name: "River", language: "en-us", gender: "Female" },
	af_sarah: { name: "Sarah", language: "en-us", gender: "Female" },
	af_sky: { name: "Sky", language: "en-us", gender: "Female" },
	am_adam: { name: "Adam", language: "en-us", gender: "Male" },
	am_echo: { name: "Echo", language: "en-us", gender: "Male" },
	am_eric: { name: "Eric", language: "en-us", gender: "Male" },
	am_fenrir: { name: "Fenrir", language: "en-us", gender: "Male" },
	am_liam: { name: "Liam", language: "en-us", gender: "Male" },
	am_michael: { name: "Michael", language: "en-us", gender: "Male" },
	am_onyx: { name: "Onyx", language: "en-us", gender: "Male" },
	am_puck: { name: "Puck", language: "en-us", gender: "Male" },
	am_santa: { name: "Santa", language: "en-us", gender: "Male" },
	bf_alice: { name: "Alice", language: "en-gb", gender: "Female" },
	bf_emma: { name: "Emma", language: "en-gb", gender: "Female" },
	bf_isabella: { name: "Isabella", language: "en-gb", gender: "Female" },
	bf_lily: { name: "Lily", language: "en-gb", gender: "Female" },
	bm_daniel: { name: "Daniel", language: "en-gb", gender: "Male" },
	bm_fable: { name: "Fable", language: "en-gb", gender: "Male" },
	bm_george: { name: "George", language: "en-gb", gender: "Male" },
	bm_lewis: { name: "Lewis", language: "en-gb", gender: "Male" },
};

export interface KokoroLoadProgress {
	status?: string;
	file?: string;
	progress?: number;
	loaded?: number;
	total?: number;
}

export interface KokoroStatus {
	ready: boolean;
	packageAvailable: boolean;
	modelCached: boolean;
	modelPath: string;
	cacheDir: string;
	voicesDir: string;
	cachedVoices: string[];
	missingVoices: string[];
}

export interface KokoroSetupProgress {
	phase: "model" | "voices" | "done";
	file?: string;
	voiceId?: string;
	completedVoices?: number;
	totalVoices?: number;
	loadedBytes?: number;
	totalBytes?: number;
	progress?: number;
	status?: string;
}

type KokoroModule = {
	KokoroTTS: {
		from_pretrained(
			modelId: string,
			options?: {
				dtype?: string;
				device?: string;
				progress_callback?: (progress: KokoroLoadProgress) => void;
			},
		): Promise<KokoroInstance>;
	};
};

interface KokoroInstance {
	generate(
		text: string,
		options?: { voice?: string; speed?: number },
	): Promise<{ audio: Float32Array; sampling_rate: number; save(path: string): Promise<void> }>;
}

type TransformersEnv = {
	cacheDir: string;
	allowRemoteModels: boolean;
	useBrowserCache: boolean;
	useFS: boolean;
	useFSCache: boolean;
};

type TransformersModule = { env: TransformersEnv };

let configuredCacheDir: string | undefined;
let loadPromise: Promise<KokoroInstance> | undefined;
let transformersEnvPromise: Promise<TransformersEnv> | undefined;
const loadProgressListeners = new Set<(progress: KokoroLoadProgress) => void>();

export { configureKokoroVoicesDir, defaultKokoroCacheDir, defaultKokoroVoicesDir };

/** Probe audio duration with Recordly's ffprobe binary; fall back to an estimate. */
export async function probeDurationMs(filePath: string, fallbackMs: number): Promise<number> {
	try {
		const ffprobePath = await getFfprobeBinaryPath();
		const { stdout } = await execFileAsync(ffprobePath, [
			"-v",
			"error",
			"-show_entries",
			"format=duration",
			"-of",
			"csv=p=0",
			filePath,
		]);
		const seconds = Number.parseFloat(stdout.trim());
		return Number.isFinite(seconds) ? Math.round(seconds * 1000) : fallbackMs;
	} catch {
		return fallbackMs;
	}
}

/** Rough duration estimate (~60ms per character) when no probe is available. */
export function estimateDurationMs(text: string): number {
	return Math.max(300, Math.round(text.length * 60));
}

/** Scratch directory for generated speech that is not written to a demo folder. */
export function ttsOutputDir(): string {
	return path.join(os.tmpdir(), "recordly-tts");
}

/** Override the default cache directory (tests only — app and setup share `defaultKokoroCacheDir`). */
export function configureKokoroCache(cacheDir: string): void {
	configuredCacheDir = cacheDir;
	fs.mkdirSync(cacheDir, { recursive: true });
	loadPromise = undefined;
	transformersEnvPromise = undefined;
}

function resolveCacheDir(): string {
	return configuredCacheDir ?? defaultKokoroCacheDir();
}

function canResolveKokoroPackage(): boolean {
	try {
		resolveKokoroPackageRoot();
		return true;
	} catch {
		return false;
	}
}

/** Report Kokoro model and voice cache readiness on disk. */
export function getKokoroStatus(): KokoroStatus {
	const cacheDir = resolveCacheDir();
	const voicesDir = defaultKokoroVoicesDir(cacheDir);
	const modelPath = kokoroModelOnnxPath(cacheDir);
	const modelCached = isKokoroModelCached(cacheDir);
	const packageAvailable = canResolveKokoroPackage();

	const cachedVoices: string[] = [];
	const missingVoices: string[] = [];
	for (const voiceId of KOKORO_VOICE_IDS) {
		if (isKokoroVoiceCached(voiceId, cacheDir)) {
			cachedVoices.push(voiceId);
		} else {
			missingVoices.push(voiceId);
		}
	}

	return {
		ready: packageAvailable && modelCached && missingVoices.length === 0,
		packageAvailable,
		modelCached,
		modelPath,
		cacheDir,
		voicesDir,
		cachedVoices,
		missingVoices,
	};
}

/**
 * Load the Node build of Transformers.js.
 * Electron's ESM resolver can pick the browser bundle from dynamic import(), which breaks TTS.
 */
function loadTransformersModule(): TransformersModule {
	return nodeRequire("@huggingface/transformers") as TransformersModule;
}

function loadKokoroModule(): KokoroModule {
	return nodeRequire("kokoro-js") as KokoroModule;
}

function configureTransformersEnv(cacheDir: string): TransformersEnv {
	const transformers = loadTransformersModule();
	fs.mkdirSync(cacheDir, { recursive: true });
	transformers.env.cacheDir = cacheDir;
	transformers.env.allowRemoteModels = !isKokoroModelCached(cacheDir);
	transformers.env.useBrowserCache = false;
	transformers.env.useFS = true;
	transformers.env.useFSCache = true;
	return transformers.env;
}

async function loadTransformersEnv(): Promise<TransformersEnv> {
	if (!transformersEnvPromise) {
		transformersEnvPromise = Promise.resolve(configureTransformersEnv(resolveCacheDir()));
	}
	return transformersEnvPromise;
}

function wrapKokoroError(error: unknown, phase: string): Error {
	const cause = error instanceof Error ? error.message : String(error);
	const cacheDir = resolveCacheDir();
	const offlineHint =
		cause.includes("fetch failed") ||
		cause.includes("Download failed") ||
		cause.includes("ENOTFOUND")
			? isKokoroModelCached(cacheDir)
				? ` Kokoro files are present under ${cacheDir}; restart the app after rebuilding.`
				: ` Download Kokoro assets while online (cache: ${cacheDir}).`
			: "";
	const wrapped = new Error(`Kokoro ${phase} failed: ${cause}.${offlineHint}`);
	if (error instanceof Error) {
		Object.assign(wrapped, { cause: error });
	}
	return wrapped;
}

async function loadModel(
	onProgress?: (progress: KokoroLoadProgress) => void,
): Promise<KokoroInstance> {
	if (onProgress) {
		loadProgressListeners.add(onProgress);
	}
	try {
		if (!loadPromise) {
			loadPromise = (async () => {
				try {
					await loadTransformersEnv();
					const { KokoroTTS } = loadKokoroModule();
					const dtype = (process.env.KOKORO_DTYPE ?? "q8") as
						| "fp32"
						| "fp16"
						| "q8"
						| "q4"
						| "q4f16";
					return await KokoroTTS.from_pretrained(
						process.env.KOKORO_MODEL ?? KOKORO_MODEL_ID,
						{
							dtype,
							device: "cpu",
							progress_callback: (progress) => {
								for (const listener of loadProgressListeners) {
									listener(progress);
								}
							},
						},
					);
				} catch (error) {
					loadPromise = undefined;
					throw wrapKokoroError(error, "model load");
				}
			})();
		}
		return await loadPromise;
	} finally {
		if (onProgress) {
			loadProgressListeners.delete(onProgress);
		}
	}
}

/** Ensure the Kokoro model and all voice profiles are downloaded and ready on disk. */
export async function ensureKokoroSetup(
	onProgress?: (event: KokoroSetupProgress) => void,
	signal?: AbortSignal,
): Promise<KokoroStatus> {
	if (signal?.aborted) {
		throw new DOMException("Kokoro setup was aborted.", "AbortError");
	}

	const cacheDir = resolveCacheDir();
	const voicesDir = defaultKokoroVoicesDir(cacheDir);
	fs.mkdirSync(cacheDir, { recursive: true });
	fs.mkdirSync(voicesDir, { recursive: true });

	await loadModel((progress) => {
		onProgress?.({
			phase: "model",
			file: progress.file,
			status: progress.status,
			loadedBytes: progress.loaded,
			totalBytes: progress.total,
			progress: progress.progress,
		});
	});

	if (signal?.aborted) {
		throw new DOMException("Kokoro setup was aborted.", "AbortError");
	}

	const totalVoices = KOKORO_VOICE_IDS.length;
	let completedVoices = 0;
	for (const voiceId of KOKORO_VOICE_IDS) {
		if (signal?.aborted) {
			throw new DOMException("Kokoro setup was aborted.", "AbortError");
		}
		await ensureVoiceBinOnDisk(voiceId, cacheDir, {
			voicesDir,
			signal,
			onProgress: (dl) => {
				onProgress?.({
					phase: "voices",
					voiceId,
					completedVoices,
					totalVoices,
					loadedBytes: dl.loadedBytes,
					totalBytes: dl.totalBytes,
					progress: dl.progress,
				});
			},
		});
		completedVoices += 1;
		onProgress?.({
			phase: "voices",
			voiceId,
			completedVoices,
			totalVoices,
			progress: completedVoices / totalVoices,
		});
	}

	onProgress?.({
		phase: "done",
		completedVoices: totalVoices,
		totalVoices,
		progress: 1,
	});

	return getKokoroStatus();
}

/** Map Kokoro voice metadata to the shared Voice shape (pure, for tests). */
export function mapKokoroVoices(voices: Record<string, KokoroVoiceMeta>): Voice[] {
	return Object.entries(voices).map(([id, meta]) => ({
		id,
		name: meta.name,
		language: meta.language,
		gender: meta.gender.toLowerCase().startsWith("f")
			? "female"
			: meta.gender.toLowerCase().startsWith("m")
				? "male"
				: "neutral",
		engine: "kokoro",
	}));
}

function durationFromRawAudio(audio: { audio: Float32Array; sampling_rate: number }): number {
	if (audio.sampling_rate > 0 && audio.audio.length > 0) {
		return Math.round((audio.audio.length / audio.sampling_rate) * 1000);
	}
	return 0;
}

function resolveOutputPath(options: TTSOptions): string {
	if (options.outputPath) {
		fs.mkdirSync(path.dirname(options.outputPath), { recursive: true });
		return options.outputPath;
	}
	fs.mkdirSync(ttsOutputDir(), { recursive: true });
	return path.join(ttsOutputDir(), `kokoro-${Date.now()}.wav`);
}

type RawKokoroAudio = Awaited<ReturnType<KokoroInstance["generate"]>>;

async function synthesize(text: string, options: TTSOptions): Promise<RawKokoroAudio> {
	const voice = options.voice ?? DEFAULT_VOICE;
	if (!(KOKORO_VOICE_IDS as readonly string[]).includes(voice)) {
		throw new Error(`Unknown Kokoro voice: ${voice}`);
	}

	try {
		await ensureVoiceBinOnDisk(voice, resolveCacheDir());
	} catch (error) {
		throw wrapKokoroError(error, "voice download");
	}

	const model = await loadModel();
	try {
		return await model.generate(text, {
			voice: voice as keyof typeof KOKORO_VOICE_CATALOG,
			speed: options.speed ?? 1,
		});
	} catch (error) {
		throw wrapKokoroError(error, "speech synthesis");
	}
}

/** Bundled Kokoro 82M provider (Apache 2.0). Model downloads on first use. */
export function createKokoroProvider(): TTSProvider {
	return {
		id: "kokoro",
		isAvailable(): boolean {
			return canResolveKokoroPackage();
		},
		status(): TTSProviderStatus {
			const status = getKokoroStatus();
			return {
				available: status.packageAvailable,
				ready: status.ready,
				reason: status.ready
					? undefined
					: !status.packageAvailable
						? "kokoro-js package is not installed"
						: !status.modelCached
							? `Kokoro model not cached in ${status.cacheDir}`
							: `${status.missingVoices.length} Kokoro voice profile(s) missing`,
				details: { ...status },
			};
		},
		async listVoices(): Promise<Voice[]> {
			return mapKokoroVoices(KOKORO_VOICE_CATALOG);
		},
		async generateAudio(text: string, options: TTSOptions): Promise<AudioFile> {
			const raw = await synthesize(text, options);
			const outPath = resolveOutputPath(options);
			await raw.save(outPath);
			const probed = await probeDurationMs(outPath, durationFromRawAudio(raw));
			return { path: outPath, durationMs: probed, format: "wav" };
		},
		async generateSamples(text: string, options: TTSOptions): Promise<PcmAudio> {
			const raw = await synthesize(text, options);
			return { samples: raw.audio, sampleRate: raw.sampling_rate };
		},
	};
}

const providers: TTSProvider[] = [createKokoroProvider()];
const cachedVoices = new Map<string, Voice[]>();

export function listTtsProviders(): string[] {
	return providers.map((provider) => provider.id);
}

/** Register or replace a TTS provider by id. */
export function registerTtsProvider(provider: TTSProvider): void {
	const existingIndex = providers.findIndex((entry) => entry.id === provider.id);
	if (existingIndex >= 0) {
		providers[existingIndex] = provider;
	} else {
		providers.push(provider);
	}
	cachedVoices.delete(provider.id);
}

/** Remove a registered TTS provider by id (primarily for test isolation). */
export function unregisterTtsProvider(id: string): boolean {
	const index = providers.findIndex((entry) => entry.id === id);
	if (index === -1) return false;
	providers.splice(index, 1);
	cachedVoices.delete(id);
	return true;
}

export function getTtsProvider(id?: string): TTSProvider {
	const requested = id ?? process.env.RECORDLY_TTS_PROVIDER ?? process.env.DEMO_TTS_PROVIDER;
	if (requested) {
		const found = providers.find((provider) => provider.id === requested);
		if (!found) {
			throw new Error(
				`Unknown TTS provider: ${requested}. Supported: ${providers.map((p) => p.id).join(", ")}.`,
			);
		}
		return found;
	}
	const available = providers.find((provider) => provider.isAvailable());
	if (!available) {
		throw new Error("No TTS provider available — Kokoro TTS package is unavailable.");
	}
	return available;
}

/** List voices from the selected provider, cached per provider id. */
export async function listVoices(providerId?: string): Promise<Voice[]> {
	const provider = getTtsProvider(providerId);
	const cached = cachedVoices.get(provider.id);
	if (cached) {
		return cached;
	}
	const voices = await provider.listVoices();
	cachedVoices.set(provider.id, voices);
	return voices;
}

export function resetVoiceCache(providerId?: string): void {
	if (providerId) {
		cachedVoices.delete(providerId);
	} else {
		cachedVoices.clear();
	}
}
