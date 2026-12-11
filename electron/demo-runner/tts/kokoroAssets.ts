import fs from "node:fs";
import type { ClientRequest, IncomingHttpHeaders } from "node:http";
import http from "node:http";
import https from "node:https";
import { createRequire } from "node:module";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { USER_DATA_PATH } from "../../appPaths";

export const KOKORO_MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 30_000;

let configuredVoicesDir: string | undefined;

export interface DownloadProgress {
	url: string;
	destPath: string;
	loadedBytes: number;
	totalBytes?: number;
	/** Normalized 0..1 progress when Content-Length is known. */
	progress?: number;
}

export interface DownloadFileOptions {
	onProgress?: (progress: DownloadProgress) => void;
	signal?: AbortSignal;
	timeoutMs?: number;
}

export interface EnsureVoiceOptions extends DownloadFileOptions {
	voicesDir?: string;
}

export interface EnsureModelOptions extends DownloadFileOptions {
	modelId?: string;
}

export const KOKORO_VOICE_IDS = [
	"af_heart",
	"af_alloy",
	"af_aoede",
	"af_bella",
	"af_jessica",
	"af_kore",
	"af_nicole",
	"af_nova",
	"af_river",
	"af_sarah",
	"af_sky",
	"am_adam",
	"am_echo",
	"am_eric",
	"am_fenrir",
	"am_liam",
	"am_michael",
	"am_onyx",
	"am_puck",
	"am_santa",
	"bf_alice",
	"bf_emma",
	"bf_isabella",
	"bf_lily",
	"bm_daniel",
	"bm_fable",
	"bm_george",
	"bm_lewis",
] as const;

export function kokoroVoiceUrl(voiceId: string): string {
	return `https://huggingface.co/${KOKORO_MODEL_ID}/resolve/main/voices/${voiceId}.bin`;
}

export function kokoroModelUrl(
	modelId: string = process.env.KOKORO_MODEL ?? KOKORO_MODEL_ID,
): string {
	return `https://huggingface.co/${modelId}/resolve/main/onnx/model_quantized.onnx`;
}

/** Shared cache location under Recordly userData for Kokoro ONNX model and voices. */
export function defaultKokoroCacheDir(): string {
	if (process.env.KOKORO_CACHE_DIR) return process.env.KOKORO_CACHE_DIR;
	return path.join(USER_DATA_PATH, "models/kokoro");
}

/** Configure a writable directory for Kokoro voice profiles (e.g. Electron userData). */
export function configureKokoroVoicesDir(voicesDir?: string): void {
	configuredVoicesDir = voicesDir;
	if (voicesDir) {
		fs.mkdirSync(voicesDir, { recursive: true });
	}
}

export function explicitKokoroVoicesDir(overrideDir?: string): string | undefined {
	return (
		overrideDir ??
		process.env.RECORDLY_KOKORO_VOICES_DIR ??
		process.env.DEMO_RECORDER_KOKORO_VOICES_DIR ??
		configuredVoicesDir
	);
}

export function defaultKokoroVoicesDir(cacheDir: string = defaultKokoroCacheDir()): string {
	return explicitKokoroVoicesDir() ?? path.join(cacheDir, "voices");
}

export function kokoroModelOnnxPath(
	cacheDir: string,
	modelId: string = process.env.KOKORO_MODEL ?? KOKORO_MODEL_ID,
): string {
	const [org, name] = modelId.split("/");
	return path.join(cacheDir, org, name, "onnx", "model_quantized.onnx");
}

export function isKokoroModelCached(cacheDir: string, modelId?: string): boolean {
	return fs.existsSync(kokoroModelOnnxPath(cacheDir, modelId));
}

export function resolveKokoroPackageRoot(): string {
	const require = createRequire(import.meta.url);
	const entry = require.resolve("kokoro-js");
	// `kokoro-js` resolves to dist/kokoro.{js,cjs}; voices live beside dist/.
	return path.dirname(path.dirname(entry));
}

export function kokoroVoiceDestPath(voiceId: string, voicesDir?: string): string {
	const customDir = explicitKokoroVoicesDir(voicesDir);
	if (customDir) {
		return path.join(customDir, `${voiceId}.bin`);
	}
	return path.join(resolveKokoroPackageRoot(), "voices", `${voiceId}.bin`);
}

export function isKokoroVoiceCached(
	voiceId: string,
	cacheDir: string = defaultKokoroCacheDir(),
	voicesDir?: string,
): boolean {
	const customDir = explicitKokoroVoicesDir(voicesDir);
	if (customDir) {
		return fs.existsSync(path.join(customDir, `${voiceId}.bin`));
	}
	if (fs.existsSync(path.join(cacheDir, "voices", `${voiceId}.bin`))) {
		return true;
	}
	try {
		return fs.existsSync(kokoroVoiceDestPath(voiceId));
	} catch {
		return false;
	}
}

function getTransport(url: string): typeof http | typeof https {
	return url.startsWith("http://") ? http : https;
}

function request(
	url: string,
	redirectCount = 0,
): Promise<{ statusCode: number; headers: IncomingHttpHeaders }> {
	return new Promise((resolve, reject) => {
		getTransport(url)
			.get(url, { headers: { "User-Agent": "recordly/2.0" } }, (response) => {
				const status = response.statusCode ?? 0;
				if ([301, 302, 303, 307, 308].includes(status) && response.headers.location) {
					response.resume();
					if (redirectCount >= 8) {
						reject(new Error(`Too many redirects while downloading ${url}`));
						return;
					}
					const next = new URL(response.headers.location, url).toString();
					resolve(request(next, redirectCount + 1));
					return;
				}
				resolve({ statusCode: status, headers: response.headers });
				response.resume();
			})
			.on("error", reject);
	});
}

function abortError(): Error {
	return new DOMException("Download was aborted.", "AbortError");
}

/** Download a URL to disk using Node http/https with progress, timeout, abort, and temp-file cleanup. */
export async function downloadFile(
	url: string,
	destPath: string,
	options: DownloadFileOptions = {},
): Promise<void> {
	if (options.signal?.aborted) {
		throw abortError();
	}

	fs.mkdirSync(path.dirname(destPath), { recursive: true });
	const tmpPath = `${destPath}.download`;
	const timeoutMs = options.timeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;

	try {
		await new Promise<void>((resolve, reject) => {
			const file = fs.createWriteStream(tmpPath);
			let activeRequest: ClientRequest | null = null;
			let settled = false;

			const finish = (err?: unknown): void => {
				if (settled) return;
				settled = true;
				options.signal?.removeEventListener("abort", onAbort);
				if (err) {
					file.destroy();
					reject(err);
				} else {
					resolve();
				}
			};

			const onAbort = (): void => {
				const err = abortError();
				activeRequest?.destroy(err);
				finish(err);
			};

			options.signal?.addEventListener("abort", onAbort, { once: true });

			const start = (currentUrl: string, redirectCount = 0): void => {
				if (settled) return;
				const req = getTransport(currentUrl).get(
					currentUrl,
					{ headers: { "User-Agent": "recordly/2.0" } },
					(response) => {
						const status = response.statusCode ?? 0;
						if (
							[301, 302, 303, 307, 308].includes(status) &&
							response.headers.location
						) {
							response.resume();
							if (redirectCount >= 8) {
								finish(new Error(`Too many redirects while downloading ${url}`));
								return;
							}
							start(
								new URL(response.headers.location, currentUrl).toString(),
								redirectCount + 1,
							);
							return;
						}
						if (status < 200 || status >= 300) {
							response.resume();
							finish(new Error(`Download failed (${status}) for ${url}`));
							return;
						}

						const rawLength = response.headers["content-length"];
						const parsedLength = rawLength
							? Number.parseInt(
									Array.isArray(rawLength) ? rawLength[0] : rawLength,
									10,
								)
							: Number.NaN;
						const totalBytes =
							Number.isFinite(parsedLength) && parsedLength > 0
								? parsedLength
								: undefined;
						let loadedBytes = 0;

						response.on("data", (chunk: Buffer) => {
							loadedBytes += chunk.length;
							options.onProgress?.({
								url,
								destPath,
								loadedBytes,
								totalBytes,
								progress: totalBytes
									? Math.min(1, loadedBytes / totalBytes)
									: undefined,
							});
						});

						pipeline(response, file)
							.then(() => finish())
							.catch(finish);
					},
				);

				activeRequest = req;
				req.setTimeout(timeoutMs, () => {
					req.destroy(new Error(`Download timed out after ${timeoutMs}ms for ${url}`));
				});
				req.on("error", finish);
			};

			start(url);
		});

		fs.renameSync(tmpPath, destPath);
	} catch (error) {
		fs.rmSync(tmpPath, { force: true });
		throw error;
	}
}

export async function downloadVoiceBin(
	voiceId: string,
	destPath: string,
	options?: DownloadFileOptions,
): Promise<void> {
	await downloadFile(kokoroVoiceUrl(voiceId), destPath, options);
}

/** Ensure `model_quantized.onnx` is present on disk, downloading on demand if missing. */
export async function ensureKokoroModelOnDisk(
	cacheDir: string = defaultKokoroCacheDir(),
	options: EnsureModelOptions = {},
): Promise<string> {
	const modelPath = kokoroModelOnnxPath(cacheDir, options.modelId);
	if (fs.existsSync(modelPath)) {
		return modelPath;
	}
	await downloadFile(kokoroModelUrl(options.modelId), modelPath, options);
	return modelPath;
}

export async function ensureVoiceBinOnDisk(
	voiceId: string,
	cacheDir: string,
	options: EnsureVoiceOptions = {},
): Promise<string> {
	const customDir = explicitKokoroVoicesDir(options.voicesDir);
	if (customDir) {
		const destPath = path.join(customDir, `${voiceId}.bin`);
		if (fs.existsSync(destPath)) {
			return destPath;
		}
		const cachePath = path.join(cacheDir, "voices", `${voiceId}.bin`);
		if (fs.existsSync(cachePath)) {
			fs.mkdirSync(customDir, { recursive: true });
			fs.copyFileSync(cachePath, destPath);
			return destPath;
		}
		await downloadVoiceBin(voiceId, destPath, options);
		return destPath;
	}

	let packagePath: string | undefined;
	try {
		packagePath = kokoroVoiceDestPath(voiceId);
		if (fs.existsSync(packagePath)) {
			return packagePath;
		}
	} catch {
		packagePath = undefined;
	}

	const cachePath = path.join(cacheDir, "voices", `${voiceId}.bin`);
	if (!fs.existsSync(cachePath)) {
		await downloadVoiceBin(voiceId, cachePath, options);
	}

	if (packagePath) {
		try {
			fs.mkdirSync(path.dirname(packagePath), { recursive: true });
			fs.copyFileSync(cachePath, packagePath);
			return packagePath;
		} catch {
			// Packaged apps may have read-only node_modules/kokoro-js; keep using cachePath.
		}
	}
	return cachePath;
}

export async function probeUrl(url: string): Promise<number> {
	const { statusCode } = await request(url);
	return statusCode;
}
