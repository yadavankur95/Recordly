import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { USER_DATA_PATH } from "../appPaths";

export interface SystemBrowserInfo {
	id: string;
	name: string;
	executablePath: string;
	channel?: string;
}

export interface PlaywrightStatus {
	installed: boolean;
	browsersDir: string;
	expectedChromiumExecutablePath: string | null;
	chromiumExecutablePath: string | null;
	chromiumRevision: string | null;
	chromiumVersion: string | null;
	systemBrowsers: SystemBrowserInfo[];
	preferredSystemBrowser: SystemBrowserInfo | null;
	resolvedExecutablePath: string | null;
	source: "playwright" | "system" | "none";
}

export interface PlaywrightInstallProgress {
	phase: "starting" | "downloading" | "installing" | "complete";
	percent: number | null;
	message: string;
	downloadedText?: string;
}

export interface ResolveExecutableOptions {
	allowSystemFallback?: boolean;
	browsersDir?: string;
}

interface BrowserDescriptor {
	name: string;
	revision: string;
	browserVersion?: string;
	revisionOverrides?: Record<string, string>;
}

interface BrowsersManifest {
	browsers: BrowserDescriptor[];
}

const nodeRequire = createRequire(import.meta.url);

export function getPlaywrightBrowsersDir(): string {
	return path.join(USER_DATA_PATH, "playwright-browsers");
}

export function ensurePlaywrightBrowsersPathEnv(browsersDir = getPlaywrightBrowsersDir()): string {
	if (!process.env.PLAYWRIGHT_BROWSERS_PATH) {
		process.env.PLAYWRIGHT_BROWSERS_PATH = browsersDir;
	}
	return browsersDir;
}

function getPlaywrightCoreDir(): string {
	const pkgJsonPath = nodeRequire.resolve("playwright-core/package.json");
	return path.dirname(pkgJsonPath);
}

function readChromiumDescriptor(): BrowserDescriptor | null {
	try {
		const browsersJsonPath = path.join(getPlaywrightCoreDir(), "browsers.json");
		const raw = fs.readFileSync(browsersJsonPath, "utf8");
		const parsed = JSON.parse(raw) as BrowsersManifest;
		return parsed.browsers.find((entry) => entry.name === "chromium") ?? null;
	} catch {
		return null;
	}
}

function getChromiumExecutableSegments(
	platform = process.platform,
	arch = process.arch,
): string[] | null {
	if (platform === "darwin") {
		const folder = arch === "arm64" ? "chrome-mac-arm64" : "chrome-mac-x64";
		return [
			folder,
			"Google Chrome for Testing.app",
			"Contents",
			"MacOS",
			"Google Chrome for Testing",
		];
	}
	if (platform === "linux") {
		const folder = arch === "arm64" ? "chrome-linux-arm64" : "chrome-linux64";
		return [folder, "chrome"];
	}
	if (platform === "win32") {
		return ["chrome-win64", "chrome.exe"];
	}
	return null;
}

function isExecutableFile(filePath: string | null | undefined): filePath is string {
	if (!filePath) return false;
	try {
		const stat = fs.statSync(filePath);
		if (!stat.isFile()) return false;
		if (process.platform !== "win32") {
			fs.accessSync(filePath, fs.constants.X_OK);
		}
		return true;
	} catch {
		return false;
	}
}

function getPlaywrightNativeChromiumPath(browsersDir: string): string | null {
	try {
		// Playwright caches its registryDirectory the first time playwright-core loads.
		process.env.PLAYWRIGHT_BROWSERS_PATH = browsersDir;
		const pw = nodeRequire("playwright-core") as {
			chromium?: { executablePath: () => string };
		};
		const candidate = pw.chromium?.executablePath();
		if (!candidate) return null;
		const resolvedDir = path.resolve(browsersDir);
		const resolvedCandidate = path.resolve(candidate);
		if (
			resolvedCandidate === resolvedDir ||
			resolvedCandidate.startsWith(`${resolvedDir}${path.sep}`)
		) {
			return resolvedCandidate;
		}
		return null;
	} catch {
		return null;
	}
}

export function getExpectedChromiumExecutablePath(
	browsersDir = getPlaywrightBrowsersDir(),
): string | null {
	const nativePath = getPlaywrightNativeChromiumPath(browsersDir);
	if (nativePath) return nativePath;

	const descriptor = readChromiumDescriptor();
	const segments = getChromiumExecutableSegments();
	if (!descriptor || !segments) return null;

	return path.join(browsersDir, `chromium-${descriptor.revision}`, ...segments);
}

interface SystemBrowserCandidate {
	id: string;
	name: string;
	channel?: string;
	paths: string[];
}

function getSystemBrowserCandidates(platform = process.platform): SystemBrowserCandidate[] {
	if (platform === "darwin") {
		return [
			{
				id: "chrome",
				name: "Google Chrome",
				channel: "chrome",
				paths: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"],
			},
			{
				id: "chrome-canary",
				name: "Google Chrome Canary",
				channel: "chrome-canary",
				paths: [
					"/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
				],
			},
			{
				id: "msedge",
				name: "Microsoft Edge",
				channel: "msedge",
				paths: ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"],
			},
			{
				id: "chromium",
				name: "Chromium",
				paths: ["/Applications/Chromium.app/Contents/MacOS/Chromium"],
			},
			{
				id: "brave",
				name: "Brave Browser",
				paths: ["/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"],
			},
			{
				id: "arc",
				name: "Arc",
				paths: ["/Applications/Arc.app/Contents/MacOS/Arc"],
			},
		];
	}

	if (platform === "win32") {
		const prefixes = [
			process.env.LOCALAPPDATA,
			process.env.PROGRAMFILES,
			process.env["PROGRAMFILES(X86)"],
		].filter((value): value is string => Boolean(value));

		return [
			{
				id: "chrome",
				name: "Google Chrome",
				channel: "chrome",
				paths: prefixes.map((prefix) =>
					path.join(prefix, "Google", "Chrome", "Application", "chrome.exe"),
				),
			},
			{
				id: "msedge",
				name: "Microsoft Edge",
				channel: "msedge",
				paths: prefixes.map((prefix) =>
					path.join(prefix, "Microsoft", "Edge", "Application", "msedge.exe"),
				),
			},
		];
	}

	return [
		{
			id: "chrome",
			name: "Google Chrome",
			channel: "chrome",
			paths: ["/usr/bin/google-chrome", "/opt/google/chrome/chrome"],
		},
		{
			id: "chromium",
			name: "Chromium",
			paths: ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/snap/bin/chromium"],
		},
		{
			id: "msedge",
			name: "Microsoft Edge",
			channel: "msedge",
			paths: ["/usr/bin/microsoft-edge", "/opt/microsoft/msedge/msedge"],
		},
	];
}

export function detectSystemBrowsers(): SystemBrowserInfo[] {
	const detected: SystemBrowserInfo[] = [];
	for (const candidate of getSystemBrowserCandidates()) {
		const foundPath = candidate.paths.find((candidatePath) => isExecutableFile(candidatePath));
		if (foundPath) {
			detected.push({
				id: candidate.id,
				name: candidate.name,
				executablePath: foundPath,
				...(candidate.channel ? { channel: candidate.channel } : {}),
			});
		}
	}
	return detected;
}

export async function getPlaywrightStatus(
	browsersDir = getPlaywrightBrowsersDir(),
): Promise<PlaywrightStatus> {
	const descriptor = readChromiumDescriptor();
	const expectedChromiumExecutablePath = getExpectedChromiumExecutablePath(browsersDir);
	const installed = isExecutableFile(expectedChromiumExecutablePath);
	const chromiumExecutablePath = installed ? expectedChromiumExecutablePath : null;
	const systemBrowsers = detectSystemBrowsers();
	const preferredSystemBrowser = systemBrowsers[0] ?? null;
	const resolvedExecutablePath =
		chromiumExecutablePath ?? preferredSystemBrowser?.executablePath ?? null;
	const source: PlaywrightStatus["source"] = installed
		? "playwright"
		: preferredSystemBrowser
			? "system"
			: "none";

	return {
		installed,
		browsersDir,
		expectedChromiumExecutablePath,
		chromiumExecutablePath,
		chromiumRevision: descriptor?.revision ?? null,
		chromiumVersion: descriptor?.browserVersion ?? null,
		systemBrowsers,
		preferredSystemBrowser,
		resolvedExecutablePath,
		source,
	};
}

export async function resolveChromiumExecutablePath(
	options: ResolveExecutableOptions = {},
): Promise<string | null> {
	const browsersDir = options.browsersDir ?? getPlaywrightBrowsersDir();
	const status = await getPlaywrightStatus(browsersDir);
	if (status.chromiumExecutablePath) {
		return status.chromiumExecutablePath;
	}
	if (options.allowSystemFallback === false) {
		return null;
	}
	return status.preferredSystemBrowser?.executablePath ?? null;
}

export function parsePlaywrightInstallProgress(line: string): PlaywrightInstallProgress | null {
	const trimmed = line.trim();
	if (!trimmed) return null;

	const percentMatch = trimmed.match(/(\d{1,3})%\s+of\s+([\d.]+\s+\w+)/i);
	if (percentMatch) {
		const percent = Math.min(100, Math.max(0, Number(percentMatch[1])));
		return {
			phase: percent >= 100 ? "installing" : "downloading",
			percent,
			message: `Downloading Chromium (${percent}% of ${percentMatch[2]})`,
			downloadedText: percentMatch[2],
		};
	}

	if (/^downloading\s+/i.test(trimmed)) {
		return {
			phase: "downloading",
			percent: 0,
			message: trimmed,
		};
	}

	if (/downloaded to\s+/i.test(trimmed)) {
		return {
			phase: "installing",
			percent: 100,
			message: trimmed,
		};
	}

	return null;
}

function createAbortError(message = "Playwright Chromium installation was cancelled."): Error {
	const error = new Error(message);
	error.name = "AbortError";
	return error;
}

export async function installPlaywrightChromium(
	onProgress?: (progress: PlaywrightInstallProgress) => void,
	signal?: AbortSignal,
	browsersDir = getPlaywrightBrowsersDir(),
): Promise<PlaywrightStatus> {
	if (signal?.aborted) {
		throw createAbortError();
	}

	fs.mkdirSync(browsersDir, { recursive: true });
	process.env.PLAYWRIGHT_BROWSERS_PATH = browsersDir;

	const cliPath = path.join(getPlaywrightCoreDir(), "cli.js");

	onProgress?.({
		phase: "starting",
		percent: 0,
		message: "Preparing Playwright Chromium download...",
	});

	await new Promise<void>((resolve, reject) => {
		const child = spawn(process.execPath, [cliPath, "install", "chromium"], {
			env: {
				...process.env,
				ELECTRON_RUN_AS_NODE: "1",
				PLAYWRIGHT_BROWSERS_PATH: browsersDir,
			},
			stdio: ["ignore", "pipe", "pipe"],
			windowsHide: true,
		});

		let settled = false;
		let stdoutBuffer = "";
		let stderrBuffer = "";
		const stderrLines: string[] = [];

		const cleanup = () => {
			if (signal) {
				signal.removeEventListener("abort", onAbort);
			}
		};

		const fail = (error: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(error);
		};

		const succeed = () => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve();
		};

		const onAbort = () => {
			child.kill("SIGTERM");
			const killTimer = setTimeout(() => {
				if (!child.killed) {
					child.kill("SIGKILL");
				}
			}, 3000);
			killTimer.unref();
			fail(createAbortError());
		};

		if (signal) {
			signal.addEventListener("abort", onAbort, { once: true });
		}

		const handleLine = (rawLine: string, isStderr: boolean) => {
			const trimmed = rawLine.trim();
			if (!trimmed) return;
			if (isStderr) {
				stderrLines.push(trimmed);
			}
			const parsed = parsePlaywrightInstallProgress(trimmed);
			if (parsed) {
				onProgress?.(parsed);
			}
		};

		child.stdout?.on("data", (chunk: Buffer) => {
			stdoutBuffer += chunk.toString("utf8");
			const lines = stdoutBuffer.split(/\r?\n/);
			stdoutBuffer = lines.pop() ?? "";
			for (const line of lines) {
				handleLine(line, false);
			}
		});

		child.stderr?.on("data", (chunk: Buffer) => {
			stderrBuffer += chunk.toString("utf8");
			const lines = stderrBuffer.split(/\r?\n/);
			stderrBuffer = lines.pop() ?? "";
			for (const line of lines) {
				handleLine(line, true);
			}
		});

		child.once("error", (error) => {
			fail(error instanceof Error ? error : new Error(String(error)));
		});

		child.once("close", (code, closeSignal) => {
			if (stdoutBuffer) handleLine(stdoutBuffer, false);
			if (stderrBuffer) handleLine(stderrBuffer, true);
			if (signal?.aborted) {
				fail(createAbortError());
				return;
			}
			if (code === 0) {
				succeed();
				return;
			}
			const detail = stderrLines.slice(-5).join("\n");
			const reason = closeSignal ? `signal ${closeSignal}` : `exit code ${code ?? "unknown"}`;
			fail(
				new Error(
					`Failed to install Playwright Chromium (${reason})${detail ? `: ${detail}` : ""}`,
				),
			);
		});
	});

	const status = await getPlaywrightStatus(browsersDir);
	onProgress?.({
		phase: "complete",
		percent: 100,
		message: status.installed
			? "Playwright Chromium installed."
			: "Playwright Chromium installer finished.",
	});
	return status;
}
