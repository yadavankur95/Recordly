import fs from "node:fs";
import path from "node:path";
import {
	type Browser,
	type BrowserContext,
	chromium,
	type ElectronApplication,
	_electron as electron,
	firefox,
	type Locator,
	type Page,
	webkit,
} from "playwright";
import type { CursorInteractionType, CursorTelemetryPoint, CursorVisualType } from "../ipc/types";
import { DEFAULT_TYPE_DELAY_MS, humanType } from "./humanType";
import { resolveLocatorWithFallback } from "./locators";
import type { Logger } from "./logger";
import { resolveChromiumExecutablePath } from "./playwrightManager";
import type { BrowserSettings, ElectronSettings, UiStep } from "./schema";

export type { BrowserSettings, ElectronSettings };

export interface UiDriverBrowserSettings extends BrowserSettings {
	/** Optional custom browser executable path override. */
	executablePath?: string;
}

export interface UiDriverLaunchOptions {
	recordVideo?: { dir: string; size: { width: number; height: number } };
	/** Optional custom browser executable path override. */
	executablePath?: string;
}

export interface UiDriverOptions {
	browserSettings?: UiDriverBrowserSettings;
	logger?: Logger;
	/** Optional monotonic clock override (defaults to `performance.now`). */
	now?: () => number;
}

export interface CursorTargetBounds {
	cx: number;
	cy: number;
	width: number;
	height: number;
}

export type DemoCursorInteractionType = CursorInteractionType | "hover";

export type DemoCursorTelemetryPoint = Omit<CursorTelemetryPoint, "interactionType"> & {
	interactionType?: DemoCursorInteractionType;
	hoverEndMs?: number;
	targetBounds?: CursorTargetBounds;
};

export interface UiDriver {
	launch(options?: UiDriverLaunchOptions): Promise<void>;
	close(): Promise<void>;
	getPage(): Page;
	execute(step: UiStep, stepLabel?: string): Promise<void>;
	resetMousePosition(): void;
	startTelemetry(startedAtMs?: number): void;
	getRecordingStartedAtMs(): number | null;
	extendLastHoverBy?(extraMs: number): void;
	getTelemetrySamples(): DemoCursorTelemetryPoint[];
}

/** Mouse steps for the first hover in a run (instant jump). */
export const INSTANT_HOVER_STEPS = 1;
/** Mouse steps between subsequent hovers (smooth movement). */
export const SMOOTH_HOVER_STEPS = Number(process.env.DEMO_HOVER_STEPS ?? 60);

const DEFAULT_WIDTH = 1920;
const DEFAULT_HEIGHT = 1080;
const DEFAULT_TIMEOUT = 30_000;

/** Minimum interval between sampled `move` telemetry points (~30Hz). */
const MOVE_SAMPLE_INTERVAL_MS = 33;

/** Scrolling is bounded separately: a scroll that cannot land should fail fast. */
const SCROLL_TIMEOUT_MS = 15_000;
/** How far to advance a container per attempt when hunting for a target. */
const SCROLL_INCREMENT_PX = 400;
/** Time for a virtualised list to render newly revealed rows. */
const SCROLL_SETTLE_MS = 120;

export function resolveStepTimeoutMs(
	timeoutSeconds?: number,
	fallbackMs = DEFAULT_TIMEOUT,
): number {
	return timeoutSeconds && timeoutSeconds > 0 ? timeoutSeconds * 1000 : fallbackMs;
}

export interface ViewportDimensions {
	width: number;
	height: number;
}

function clampUnit(value: number): number {
	if (!Number.isFinite(value)) return 0;
	return Math.max(0, Math.min(1, value));
}

function normalizeCoords(
	x: number,
	y: number,
	viewport: ViewportDimensions,
): { cx: number; cy: number } {
	return {
		cx: viewport.width > 0 ? clampUnit(x / viewport.width) : 0,
		cy: viewport.height > 0 ? clampUnit(y / viewport.height) : 0,
	};
}

function toMouseButton(button: UiStep["button"]): 1 | 2 | 3 {
	switch (button) {
		case "right":
			return 2;
		case "middle":
			return 3;
		default:
			return 1;
	}
}

function toClickInteractionType(
	button: UiStep["button"],
	isDoubleClick: boolean,
): CursorInteractionType {
	if (button === "right") return "right-click";
	if (button === "middle") return "middle-click";
	return isDoubleClick ? "double-click" : "click";
}

/**
 * Collects normalized `[0..1]` cursor telemetry samples anchored to a monotonic
 * recording start timestamp for Recordly's cursor overlay and auto-zoom pipeline.
 */
export class CursorTelemetryCollector {
	private samples: DemoCursorTelemetryPoint[] = [];
	private startedAtMs: number | null = null;
	private lastMoveSampleAtMs = Number.NEGATIVE_INFINITY;
	private lastHoverIndex: number | null = null;
	private readonly customNow?: () => number;
	private useWallClock = false;

	constructor(now?: () => number) {
		this.customNow = now;
	}

	private readClock(): number {
		if (this.customNow) {
			return this.customNow();
		}
		return this.useWallClock ? Date.now() : performance.now();
	}

	start(startedAtMs?: number): void {
		this.samples = [];
		this.lastMoveSampleAtMs = Number.NEGATIVE_INFINITY;
		this.lastHoverIndex = null;
		if (startedAtMs !== undefined) {
			this.useWallClock = !this.customNow && startedAtMs > 1e11 && performance.now() < 1e9;
			this.startedAtMs = startedAtMs;
			return;
		}
		this.useWallClock = false;
		this.startedAtMs = this.readClock();
	}

	nowElapsedMs(): number {
		if (this.startedAtMs === null) {
			this.startedAtMs = this.readClock();
		}
		return Math.max(0, Math.round(this.readClock() - this.startedAtMs));
	}

	getSamples(): DemoCursorTelemetryPoint[] {
		return this.samples.map((sample) => ({
			...sample,
			...(sample.targetBounds ? { targetBounds: { ...sample.targetBounds } } : {}),
		}));
	}

	recordMove(
		x: number,
		y: number,
		viewport: ViewportDimensions,
		cursorType: CursorVisualType = "arrow",
		timeMs = this.nowElapsedMs(),
		cursorVisible?: boolean,
	): void {
		const { cx, cy } = normalizeCoords(x, y, viewport);
		const normalizedTime = Math.max(0, Math.round(timeMs));
		this.samples.push({
			timeMs: normalizedTime,
			cx,
			cy,
			interactionType: "move",
			cursorType,
			...(cursorVisible !== undefined ? { cursorVisible } : {}),
		});
		this.lastMoveSampleAtMs = normalizedTime;
	}

	recordInterpolatedMove(
		from: { x: number; y: number } | null,
		to: { x: number; y: number },
		steps: number,
		startMs: number,
		endMs: number,
		viewport: ViewportDimensions,
		cursorType: CursorVisualType = "arrow",
	): void {
		const totalSteps = Math.max(1, Math.round(steps));
		if (!from || totalSteps <= 1 || Math.hypot(to.x - from.x, to.y - from.y) < 0.5) {
			this.recordMove(to.x, to.y, viewport, cursorType, endMs);
			return;
		}

		for (let step = 1; step <= totalSteps; step++) {
			const progress = step / totalSteps;
			const px = from.x + (to.x - from.x) * progress;
			const py = from.y + (to.y - from.y) * progress;
			const sampleTime = Math.round(startMs + (endMs - startMs) * progress);

			const isFinal = step === totalSteps;
			if (isFinal || sampleTime - this.lastMoveSampleAtMs >= MOVE_SAMPLE_INTERVAL_MS) {
				this.recordMove(px, py, viewport, cursorType, sampleTime);
			}
		}
	}

	recordInteraction(params: {
		x: number;
		y: number;
		viewport: ViewportDimensions;
		interactionType: DemoCursorInteractionType;
		mouseButton?: 1 | 2 | 3;
		cursorType?: CursorVisualType;
		timeMs?: number;
		hoverEndMs?: number;
		targetBounds?: CursorTargetBounds;
		cursorVisible?: boolean;
	}): void {
		const { cx, cy } = normalizeCoords(params.x, params.y, params.viewport);
		const sample: DemoCursorTelemetryPoint = {
			timeMs: Math.max(0, Math.round(params.timeMs ?? this.nowElapsedMs())),
			cx,
			cy,
			interactionType: params.interactionType,
			...(params.mouseButton !== undefined ? { mouseButton: params.mouseButton } : {}),
			...(params.cursorType !== undefined ? { cursorType: params.cursorType } : {}),
			...(params.hoverEndMs !== undefined
				? { hoverEndMs: Math.max(0, Math.round(params.hoverEndMs)) }
				: {}),
			...(params.targetBounds !== undefined ? { targetBounds: params.targetBounds } : {}),
			...(params.cursorVisible !== undefined ? { cursorVisible: params.cursorVisible } : {}),
		};
		this.samples.push(sample);
		if (params.interactionType === "hover") {
			this.lastHoverIndex = this.samples.length - 1;
		}
	}

	extendLastHoverBy(extraMs: number): void {
		if (!Number.isFinite(extraMs) || extraMs <= 0 || this.lastHoverIndex === null) {
			return;
		}
		const sample = this.samples[this.lastHoverIndex];
		if (!sample || sample.interactionType !== "hover") {
			return;
		}
		const baseEndMs = sample.hoverEndMs ?? sample.timeMs;
		sample.hoverEndMs = Math.max(sample.timeMs, Math.round(baseEndMs + extraMs));
	}
}

function isExecutableFile(filePath: string): boolean {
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

/**
 * Resolve a macOS `.app` bundle path (e.g. `/Applications/MyApp.app`) to its
 * inner executable at `Contents/MacOS/<Executable>`. Returns the input unchanged
 * when the path is not an existing `.app` bundle directory.
 */
export function resolveMacAppExecutable(candidatePath: string): string {
	const trimmed = candidatePath.replace(/\/+$/, "");
	if (!trimmed.toLowerCase().endsWith(".app")) {
		return candidatePath;
	}

	try {
		if (!fs.existsSync(trimmed) || !fs.statSync(trimmed).isDirectory()) {
			return candidatePath;
		}
	} catch {
		return candidatePath;
	}

	const macOsDir = path.join(trimmed, "Contents", "MacOS");
	if (!fs.existsSync(macOsDir)) {
		return candidatePath;
	}

	const infoPlistPath = path.join(trimmed, "Contents", "Info.plist");
	try {
		const plist = fs.readFileSync(infoPlistPath, "utf8");
		const match = plist.match(
			/<key>\s*CFBundleExecutable\s*<\/key>\s*<string>\s*([^<]+?)\s*<\/string>/i,
		);
		if (match?.[1]) {
			const plistBinary = path.join(macOsDir, match[1].trim());
			if (isExecutableFile(plistBinary)) {
				return plistBinary;
			}
		}
	} catch {
		// Binary plist or unreadable file — fall through to bundle basename / directory scan.
	}

	const bundleName = path.basename(trimmed, path.extname(trimmed));
	const namedBinary = path.join(macOsDir, bundleName);
	if (isExecutableFile(namedBinary)) {
		return namedBinary;
	}

	try {
		const entries = fs.readdirSync(macOsDir, { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			const fullPath = path.join(macOsDir, entry.name);
			if (isExecutableFile(fullPath)) {
				return fullPath;
			}
		}
	} catch {
		// Ignore directory read failure and return original path.
	}

	return candidatePath;
}

export interface ResolvedElectronLaunchConfig {
	args: string[];
	executablePath?: string;
	cwd?: string;
	env: Record<string, string>;
}

/** Resolve Playwright `_electron.launch` arguments, `.app` bundle executable, and sanitized env. */
export function resolveElectronLaunchConfig(
	electronSettings: ElectronSettings,
): ResolvedElectronLaunchConfig {
	const extraArgs = electronSettings.args ?? [];
	let executablePath = electronSettings.executablePath
		? resolveMacAppExecutable(electronSettings.executablePath)
		: undefined;
	let appEntry = electronSettings.app;

	// If `app` points to a packaged macOS `.app` bundle and no `executablePath` was
	// supplied, launch its inner binary as `executablePath` rather than a JS entry arg.
	if (!executablePath && appEntry) {
		const resolvedFromApp = resolveMacAppExecutable(appEntry);
		if (resolvedFromApp !== appEntry) {
			executablePath = resolvedFromApp;
			appEntry = undefined;
		}
	}

	const args = [...(appEntry ? [appEntry] : []), ...extraArgs];
	if (args.length === 0 && !executablePath) {
		throw new Error(
			"settings.browser.electron.app (or .args) is required to launch an Electron app.",
		);
	}

	const launchEnv: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value !== undefined) {
			launchEnv[key] = value;
		}
	}
	if (electronSettings.env) {
		Object.assign(launchEnv, electronSettings.env);
	}
	// IDE shells often set ELECTRON_RUN_AS_NODE=1, which disables Electron app APIs.
	delete launchEnv.ELECTRON_RUN_AS_NODE;

	return {
		args,
		...(executablePath ? { executablePath } : {}),
		...(electronSettings.cwd ? { cwd: electronSettings.cwd } : {}),
		env: launchEnv,
	};
}

/** Apply `display` placement and `fullscreen` settings to all windows of a launched Electron app. */
export async function applyElectronWindowSettings(
	electronApp: ElectronApplication,
	electronSettings: ElectronSettings,
): Promise<void> {
	if (electronSettings.display) {
		await electronApp.evaluate(({ BrowserWindow, screen }, wantInternal) => {
			const displays = screen.getAllDisplays();
			const primary = screen.getPrimaryDisplay();
			const target =
				(wantInternal
					? displays.find((d) => d.internal)
					: displays.find((d) => d.id === primary.id)) ?? primary;
			for (const win of BrowserWindow.getAllWindows()) {
				const { width, height } = win.getBounds();
				win.setBounds({
					x:
						target.workArea.x +
						Math.max(0, Math.round((target.workArea.width - width) / 2)),
					y:
						target.workArea.y +
						Math.max(0, Math.round((target.workArea.height - height) / 2)),
					width,
					height,
				});
			}
		}, electronSettings.display === "internal");
	}

	if (electronSettings.fullscreen) {
		await electronApp.evaluate(({ BrowserWindow }) => {
			for (const win of BrowserWindow.getAllWindows()) {
				win.setFullScreen(true);
			}
		});
	}
}

/** Render a target as the locator strategy the user wrote, for error messages. */
function describeTarget(target: UiStep["target"]): string {
	if (!target) return "the target";
	const parts = Object.entries(target).map(([key, value]) => `${key}=${String(value)}`);
	return parts.length > 0 ? parts.join(" ") : "the target";
}

function describeLocatorFailure(step: UiStep, error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);
	const target = describeTarget(step.target);

	if (/has been closed/i.test(message)) {
		return (
			`the browser closed while waiting for ${target}. ` +
			"The element never appeared, so the step was still waiting when the run ended. " +
			"Check the locator, or name the scroll container if the element lives in a scrollable panel."
		);
	}

	if (/Timeout/i.test(message)) {
		return (
			`timed out waiting for ${target}. ` +
			"If it sits inside a scrollable panel or a virtualised list, set `container` so replay " +
			"scrolls that element instead of the page."
		);
	}

	return message;
}

export class PlaywrightUiDriver implements UiDriver {
	private browser: Browser | null = null;
	private electronApp: ElectronApplication | null = null;
	private context: BrowserContext | null = null;
	private page: Page | null = null;
	private pages: Page[] = [];
	private trackedContext: BrowserContext | null = null;
	/** Page owned elsewhere (studio capture session) — do not close the browser. */
	private externalPage = false;
	private lastMouseX: number | null = null;
	private lastMouseY: number | null = null;
	private recordingStartedAtMs: number | null = null;
	private readonly now: () => number;
	private readonly telemetry: CursorTelemetryCollector;

	private readonly onContextPage = (newPage: Page): void => {
		this.trackPage(newPage);
		this.resetMousePosition();
	};

	private readonly headless: boolean;
	private readonly width: number;
	private readonly height: number;
	private readonly url?: string;
	private readonly browserType: "chromium" | "firefox" | "webkit" | "electron";
	private readonly executablePath?: string;
	private readonly electronSettings: ElectronSettings;
	private readonly typeDelay: number;
	private readonly logger?: Logger;

	constructor(options: UiDriverOptions = {}) {
		const settings = options.browserSettings ?? {};
		this.headless = settings.headless ?? false;
		this.width = settings.width ?? DEFAULT_WIDTH;
		this.height = settings.height ?? DEFAULT_HEIGHT;
		this.url = settings.url;
		this.browserType = settings.browser ?? "chromium";
		this.executablePath = settings.executablePath;
		this.electronSettings = settings.electron ?? {};
		this.typeDelay = settings.typeDelay ?? DEFAULT_TYPE_DELAY_MS;
		this.logger = options.logger;
		this.now = options.now ?? (() => performance.now());
		this.telemetry = new CursorTelemetryCollector(this.now);
	}

	/**
	 * Run replay steps against a page the studio already owns.
	 * launch/close are no-ops so the capture session keeps the browser open.
	 */
	static forExistingPage(page: Page, options: UiDriverOptions = {}): PlaywrightUiDriver {
		const driver = new PlaywrightUiDriver(options);
		driver.trackPage(page);
		driver.externalPage = true;
		const context = typeof page.context === "function" ? page.context() : null;
		if (context) {
			driver.attachPopupTracking(context);
		}
		return driver;
	}

	startTelemetry(startedAtMs?: number): void {
		this.telemetry.start(startedAtMs);
	}

	getRecordingStartedAtMs(): number | null {
		return this.recordingStartedAtMs;
	}

	extendLastHoverBy(extraMs: number): void {
		this.telemetry.extendLastHoverBy(extraMs);
	}

	getTelemetrySamples(): DemoCursorTelemetryPoint[] {
		return this.telemetry.getSamples();
	}

	private initRecordingTelemetry(): void {
		this.recordingStartedAtMs = this.now();
		this.telemetry.start(this.recordingStartedAtMs);
		this.telemetry.recordMove(
			this.width / 2,
			this.height / 2,
			{ width: this.width, height: this.height },
			"arrow",
			0,
			true,
		);
	}

	private trackPage(page: Page): void {
		if (!this.pages.includes(page)) {
			this.pages.push(page);
			if (typeof page.on === "function") {
				page.on("close", () => {
					const index = this.pages.indexOf(page);
					if (index !== -1) {
						this.pages.splice(index, 1);
					}
					if (this.page === page) {
						this.page = this.findFallbackPage();
						this.resetMousePosition();
					}
				});
			}
		}
		this.page = page;
	}

	private findFallbackPage(): Page | null {
		for (let i = this.pages.length - 1; i >= 0; i--) {
			const candidate = this.pages[i];
			if (!candidate.isClosed?.()) {
				return candidate;
			}
		}
		return this.pages[this.pages.length - 1] ?? null;
	}

	private attachPopupTracking(context: BrowserContext): void {
		if (typeof context.on !== "function" || context === this.trackedContext) {
			return;
		}
		this.detachPopupTracking();
		this.trackedContext = context;
		context.on("page", this.onContextPage);
	}

	private detachPopupTracking(): void {
		if (this.trackedContext && typeof this.trackedContext.off === "function") {
			this.trackedContext.off("page", this.onContextPage);
		}
		this.trackedContext = null;
	}

	async launch(options: UiDriverLaunchOptions = {}): Promise<void> {
		if (this.externalPage) return;
		if (this.browserType === "electron") {
			await this.launchElectron(options);
			return;
		}

		const launcher = this.resolveBrowserLauncher();
		let executablePath = options.executablePath ?? this.executablePath;
		if (!executablePath && this.browserType === "chromium") {
			executablePath = (await resolveChromiumExecutablePath()) ?? undefined;
		}

		this.browser = await launcher.launch({
			headless: this.headless,
			...(executablePath ? { executablePath } : {}),
		});

		const contextOptions: Parameters<Browser["newContext"]>[0] = {
			viewport: { width: this.width, height: this.height },
		};

		if (options.recordVideo) {
			contextOptions.recordVideo = options.recordVideo;
		}

		this.context = await this.browser.newContext(contextOptions);

		const initialPage = await this.context.newPage();
		this.trackPage(initialPage);
		this.attachPopupTracking(this.context);
		this.initRecordingTelemetry();

		if (this.url) {
			await this.getPage().goto(this.url, { waitUntil: "domcontentloaded" });
		}

		this.logger?.info("Browser launched.");
	}

	private async launchElectron(options: UiDriverLaunchOptions): Promise<void> {
		const launchConfig = resolveElectronLaunchConfig(this.electronSettings);

		this.electronApp = await electron.launch({
			args: launchConfig.args,
			executablePath: launchConfig.executablePath,
			cwd: launchConfig.cwd,
			env: launchConfig.env,
			recordVideo: options.recordVideo,
		});

		this.context = this.electronApp.context();

		const firstPage = await this.electronApp.firstWindow();
		this.trackPage(firstPage);
		this.attachPopupTracking(this.context);
		this.initRecordingTelemetry();

		this.electronApp.on("window", (windowPage) => {
			this.trackPage(windowPage);
		});

		await applyElectronWindowSettings(this.electronApp, this.electronSettings);
		this.logger?.info("Electron app launched.");
	}

	async close(): Promise<void> {
		this.detachPopupTracking();
		if (this.externalPage) return;
		if (this.electronApp) {
			await this.electronApp.close();
			this.electronApp = null;
			this.context = null;
			this.page = null;
			this.pages = [];
			return;
		}
		if (this.context) {
			await this.context.close();
			this.context = null;
		}
		if (this.browser) {
			await this.browser.close();
			this.browser = null;
		}
		this.page = null;
		this.pages = [];
	}

	getPage(): Page {
		if (this.page?.isClosed?.()) {
			this.page = this.findFallbackPage();
		}
		if (!this.page) {
			throw new Error("UI driver not launched — call launch() first.");
		}
		return this.page;
	}

	resetMousePosition(): void {
		this.lastMouseX = null;
		this.lastMouseY = null;
	}

	async execute(step: UiStep, stepLabel?: string): Promise<void> {
		const page = this.getPage();
		const label = stepLabel ?? step.action;
		this.logger?.debug(`UI start: ${label}`);

		switch (step.action) {
			case "goto":
				if (!step.url) throw new Error("UI goto requires a url.");
				await this.goto(page, step.url, step.timeout);
				break;
			case "spaNavigate":
				if (!step.url) throw new Error("UI spaNavigate requires a url.");
				await this.spaNavigate(page, step.url, step.timeout);
				break;
			case "click":
				await this.click(page, step);
				break;
			case "doubleClick":
				await this.doubleClick(page, step);
				break;
			case "hover":
				await this.hover(page, step);
				break;
			case "scroll":
				await this.scroll(page, step);
				break;
			case "type":
				await this.type(page, step);
				break;
			case "fill":
				await this.fill(page, step);
				break;
			case "select":
				await this.select(page, step);
				break;
			case "press":
				await this.press(page, step);
				break;
			case "evaluate":
				if (!step.script) throw new Error("UI evaluate requires a script.");
				await this.evaluateScript(page, step.script);
				break;
			case "pause":
				break;
			case "wait":
				if (step.condition) {
					await this.waitForCondition(page, step.condition, step.timeout);
				}
				break;
			default:
				throw new Error(`Unsupported UI action: ${String((step as UiStep).action)}`);
		}

		if (step.waitFor && step.action !== "pause" && step.action !== "wait") {
			await this.waitFor(page, step.waitFor, step.timeout);
		}

		this.logger?.debug(`UI end: ${label}`);
	}

	private resolveViewport(page: Page): ViewportDimensions {
		const viewport = typeof page.viewportSize === "function" ? page.viewportSize() : null;
		if (viewport && viewport.width > 0 && viewport.height > 0) {
			return viewport;
		}
		return { width: this.width, height: this.height };
	}

	private async evaluateScript(page: Page, script: string): Promise<void> {
		const trimmed = script.trim();
		const source =
			trimmed.startsWith("(") || trimmed.startsWith("async")
				? trimmed
				: `(() => { ${script} })()`;
		await page.evaluate(source);
	}

	private resolveBrowserLauncher(): typeof chromium {
		switch (this.browserType) {
			case "firefox":
				return firefox;
			case "webkit":
				return webkit;
			default:
				return chromium;
		}
	}

	private async goto(page: Page, url: string, timeoutSeconds?: number): Promise<void> {
		this.resetMousePosition();
		const timeout = resolveStepTimeoutMs(timeoutSeconds);
		await page.goto(url, { waitUntil: "domcontentloaded", timeout });
	}

	private async spaNavigate(page: Page, url: string, timeoutSeconds?: number): Promise<void> {
		this.resetMousePosition();
		await page.evaluate((targetUrl) => {
			history.pushState({}, "", targetUrl);
			window.dispatchEvent(new PopStateEvent("popstate", {}));
		}, url);

		const parsed = new URL(url, page.url());
		const routePart = `${parsed.pathname}${parsed.search}`;
		const escaped = routePart.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/\//g, "\\/");
		const timeout = resolveStepTimeoutMs(timeoutSeconds, 15_000);
		await page.waitForURL(new RegExp(escaped), { timeout });
	}

	private async resolveStepLocator(page: Page, step: UiStep): Promise<Locator> {
		if (!step.target) {
			throw new Error(`UI ${step.action} requires a target.`);
		}
		return resolveLocatorWithFallback(page, step.target);
	}

	private async prepareLocatorForPointer(
		locator: Locator,
		timeoutMs = DEFAULT_TIMEOUT,
	): Promise<void> {
		if (typeof locator.waitFor === "function") {
			await locator.waitFor({
				state: "visible",
				timeout: timeoutMs,
			});
		}
		if (typeof locator.scrollIntoViewIfNeeded === "function") {
			await locator.scrollIntoViewIfNeeded();
		}
	}

	private async performPointerAction(
		page: Page,
		step: UiStep,
		options: {
			interactionType: CursorInteractionType;
			mouseButton: 1 | 2 | 3;
			cursorType: CursorVisualType;
			action: (locator: Locator, timeoutMs: number) => Promise<void>;
		},
	): Promise<void> {
		const locator = await this.resolveStepLocator(page, step);
		const timeoutMs = resolveStepTimeoutMs(step.timeout);
		await this.prepareLocatorForPointer(locator, timeoutMs);
		const center = await this.moveCursorToLocator(page, locator, undefined, options.cursorType);
		const viewport = this.resolveViewport(page);
		const clickTimeMs = this.telemetry.nowElapsedMs();

		if (center) {
			this.telemetry.recordInteraction({
				x: center.x,
				y: center.y,
				viewport,
				interactionType: options.interactionType,
				mouseButton: options.mouseButton,
				cursorType: options.cursorType,
				timeMs: clickTimeMs,
			});
		}

		await options.action(locator, timeoutMs);

		if (center) {
			this.telemetry.recordInteraction({
				x: center.x,
				y: center.y,
				viewport,
				interactionType: "mouseup",
				mouseButton: options.mouseButton,
				cursorType: options.cursorType,
				timeMs: Math.max(clickTimeMs + 30, this.telemetry.nowElapsedMs()),
			});
		}
	}

	private async click(page: Page, step: UiStep): Promise<void> {
		const button = step.button ?? "left";
		await this.performPointerAction(page, step, {
			interactionType: toClickInteractionType(button, false),
			mouseButton: toMouseButton(button),
			cursorType: "pointer",
			action: (locator, timeoutMs) => locator.click({ button, timeout: timeoutMs }),
		});
	}

	private async doubleClick(page: Page, step: UiStep): Promise<void> {
		const button = step.button ?? "left";
		await this.performPointerAction(page, step, {
			interactionType: toClickInteractionType(button, true),
			mouseButton: toMouseButton(button),
			cursorType: "pointer",
			action: (locator, timeoutMs) => locator.dblclick({ button, timeout: timeoutMs }),
		});
	}

	private async hover(page: Page, step: UiStep): Promise<void> {
		const locator = await this.resolveStepLocator(page, step);
		await this.smoothHover(page, locator, undefined, undefined, step.timeout);
	}

	private async scroll(page: Page, step: UiStep): Promise<void> {
		const timeoutMs = resolveStepTimeoutMs(step.timeout, SCROLL_TIMEOUT_MS);
		const container = await this.resolveScrollContainer(page, step);

		if (!step.target) {
			await this.scrollBy(page, container, step.value);
			return;
		}

		const locator = await this.resolveStepLocator(page, step);

		if (container) {
			await this.scrollContainerToTarget(page, container, locator, step, timeoutMs);
		} else {
			try {
				await locator.scrollIntoViewIfNeeded({ timeout: timeoutMs });
			} catch (error) {
				throw new Error(
					`scroll: could not bring the target into view — ${describeLocatorFailure(step, error)}`,
				);
			}
		}

		await this.moveCursorToLocator(page, locator, undefined, "arrow");
	}

	private async resolveScrollContainer(page: Page, step: UiStep): Promise<Locator | undefined> {
		if (!step.container) return undefined;

		const container = await resolveLocatorWithFallback(page, step.container);
		const count = await container.count();

		if (count === 0) {
			throw new Error(
				`scroll: no scroll container matches ${describeTarget(step.container)}.`,
			);
		}

		if (count > 1) {
			throw new Error(
				`scroll: the container ${describeTarget(step.container)} matches ${count} elements. ` +
					"Name a single scroller — add `first: true` or `nth` to the container, or use a " +
					"more specific locator.",
			);
		}

		return container;
	}

	private async scrollBy(
		page: Page,
		container: Locator | undefined,
		value: string | undefined,
	): Promise<void> {
		const amount = (value ?? "bottom").trim();

		if (container) {
			await container.evaluate((element, how) => {
				if (how === "top") element.scrollTop = 0;
				else if (how === "bottom") element.scrollTop = element.scrollHeight;
				else element.scrollTop += Number(how) || 0;
			}, amount);
			return;
		}

		await page.evaluate((how) => {
			if (how === "top") window.scrollTo(0, 0);
			else if (how === "bottom") window.scrollTo(0, document.body.scrollHeight);
			else window.scrollBy(0, Number(how) || 0);
		}, amount);
	}

	private async scrollContainerToTarget(
		page: Page,
		container: Locator,
		target: Locator,
		step: UiStep,
		timeoutMs = SCROLL_TIMEOUT_MS,
	): Promise<void> {
		const deadline = Date.now() + timeoutMs;

		for (const delta of [SCROLL_INCREMENT_PX, -SCROLL_INCREMENT_PX]) {
			while (Date.now() < deadline) {
				if ((await target.count()) > 0) {
					await target.scrollIntoViewIfNeeded({ timeout: timeoutMs });
					return;
				}

				const moved = await container.evaluate((element, by) => {
					const before = element.scrollTop;
					element.scrollTop += by;
					return element.scrollTop !== before;
				}, delta);

				if (!moved) break;
				await page.waitForTimeout(SCROLL_SETTLE_MS);
			}
		}

		if ((await target.count()) > 0) {
			await target.scrollIntoViewIfNeeded({ timeout: timeoutMs });
			return;
		}

		throw new Error(
			`scroll: scanned the container top to bottom but never found ${describeTarget(step.target)}. ` +
				"Check the locator, or whether the row is behind a filter or another scroller.",
		);
	}

	private async focusTextTarget(
		page: Page,
		step: UiStep,
	): Promise<{ locator: Locator; timeoutMs: number }> {
		const locator = await this.resolveStepLocator(page, step);
		const timeoutMs = resolveStepTimeoutMs(step.timeout);
		await this.prepareLocatorForPointer(locator, timeoutMs);
		const center = await this.moveCursorToLocator(page, locator, undefined, "text");
		const viewport = this.resolveViewport(page);

		if (center) {
			const clickTimeMs = this.telemetry.nowElapsedMs();
			this.telemetry.recordInteraction({
				x: center.x,
				y: center.y,
				viewport,
				interactionType: "click",
				mouseButton: 1,
				cursorType: "text",
				timeMs: clickTimeMs,
			});
			this.telemetry.recordInteraction({
				x: center.x,
				y: center.y,
				viewport,
				interactionType: "mouseup",
				mouseButton: 1,
				cursorType: "text",
				timeMs: clickTimeMs + 35,
			});
		}

		return { locator, timeoutMs };
	}

	private async type(page: Page, step: UiStep): Promise<void> {
		const { locator } = await this.focusTextTarget(page, step);
		const delay = step.typeDelay ?? this.typeDelay;
		await humanType(locator, step.value ?? "", delay, step.clear);
	}

	private async fill(page: Page, step: UiStep): Promise<void> {
		const { locator, timeoutMs } = await this.focusTextTarget(page, step);
		await locator.fill(step.value ?? "", { timeout: timeoutMs });
	}

	private async select(page: Page, step: UiStep): Promise<void> {
		await this.performPointerAction(page, step, {
			interactionType: "click",
			mouseButton: 1,
			cursorType: "pointer",
			action: async (locator, timeoutMs) => {
				await locator.selectOption(step.value ?? "", { timeout: timeoutMs });
			},
		});
	}

	private async press(page: Page, step: UiStep): Promise<void> {
		const key = step.value ?? "";
		if (step.target) {
			const locator = await this.resolveStepLocator(page, step);
			const timeoutMs = resolveStepTimeoutMs(step.timeout);
			await locator.press(key, { timeout: timeoutMs });
		} else {
			await page.keyboard.press(key);
		}
	}

	private async smoothMoveMouse(
		page: Page,
		x: number,
		y: number,
		steps = SMOOTH_HOVER_STEPS,
		cursorType: CursorVisualType = "arrow",
	): Promise<void> {
		const viewport = this.resolveViewport(page);
		const wasUnpositioned = this.lastMouseX === null || this.lastMouseY === null;
		const start = wasUnpositioned
			? { x: viewport.width / 2, y: viewport.height / 2 }
			: { x: this.lastMouseX as number, y: this.lastMouseY as number };

		if (wasUnpositioned && typeof page.mouse?.move === "function") {
			await page.mouse.move(start.x, start.y);
		}

		const startMs = this.telemetry.nowElapsedMs();

		if (typeof page.mouse?.move === "function") {
			await page.mouse.move(x, y, { steps });
		}

		const endMs = this.telemetry.nowElapsedMs();
		this.lastMouseX = x;
		this.lastMouseY = y;

		this.telemetry.recordInterpolatedMove(
			start,
			{ x, y },
			steps,
			startMs,
			endMs,
			viewport,
			cursorType,
		);
	}

	private async moveCursorToLocator(
		page: Page,
		locator: Locator,
		steps?: number,
		cursorType: CursorVisualType = "arrow",
	): Promise<{
		x: number;
		y: number;
		box: { x: number; y: number; width: number; height: number };
	} | null> {
		if (typeof locator.scrollIntoViewIfNeeded === "function") {
			await locator.scrollIntoViewIfNeeded();
		}

		const box = typeof locator.boundingBox === "function" ? await locator.boundingBox() : null;
		if (!box) {
			return null;
		}

		const targetX = box.x + box.width / 2;
		const targetY = box.y + box.height / 2;
		const moveSteps = steps ?? SMOOTH_HOVER_STEPS;

		await this.smoothMoveMouse(page, targetX, targetY, moveSteps, cursorType);
		return { x: targetX, y: targetY, box };
	}

	private async resolveHoverCursorType(locator: Locator): Promise<CursorVisualType> {
		if (typeof locator.evaluate !== "function") {
			return "arrow";
		}
		try {
			const resolved = await locator.evaluate((element) => {
				const el = element as HTMLElement;
				const tag = el.tagName?.toLowerCase() ?? "";
				if (tag === "textarea" || el.isContentEditable) {
					return "text";
				}
				if (tag === "input") {
					const inputType = ((el as HTMLInputElement).type || "text").toLowerCase();
					const nonTextTypes = new Set([
						"button",
						"submit",
						"reset",
						"checkbox",
						"radio",
						"range",
						"color",
						"file",
						"image",
						"hidden",
					]);
					return nonTextTypes.has(inputType) ? "pointer" : "text";
				}
				if (
					tag === "a" ||
					tag === "button" ||
					tag === "select" ||
					el.closest?.(
						'a, button, [role="button"], [role="link"], [role="tab"], [role="menuitem"], select',
					)
				) {
					return "pointer";
				}
				const computedCursor =
					typeof window !== "undefined" && typeof window.getComputedStyle === "function"
						? window.getComputedStyle(el).cursor
						: "";
				if (computedCursor === "pointer") {
					return "pointer";
				}
				if (computedCursor === "text") {
					return "text";
				}
				return "arrow";
			});
			return resolved === "text" || resolved === "pointer" ? resolved : "arrow";
		} catch {
			return "arrow";
		}
	}

	private async smoothHover(
		page: Page,
		locator: Locator,
		steps?: number,
		cursorType?: CursorVisualType,
		timeoutSeconds?: number,
		pauseAfterMs = 0,
	): Promise<void> {
		await locator.waitFor({
			state: "visible",
			timeout: resolveStepTimeoutMs(timeoutSeconds, 15_000),
		});
		if (typeof locator.scrollIntoViewIfNeeded === "function") {
			await locator.scrollIntoViewIfNeeded();
		}

		const resolvedCursorType = cursorType ?? (await this.resolveHoverCursorType(locator));
		const moved = await this.moveCursorToLocator(page, locator, steps, resolvedCursorType);
		if (!moved) {
			throw new Error("hover: element not visible or has no bounding box");
		}

		// Trigger the element's native :hover / mouseenter so app tooltips/styles appear.
		await locator.dispatchEvent("mouseover");
		await locator.dispatchEvent("mouseenter");

		const viewport = this.resolveViewport(page);
		const arrivalMs = this.telemetry.nowElapsedMs();
		const { cx, cy } = normalizeCoords(moved.x, moved.y, viewport);
		this.telemetry.recordInteraction({
			x: moved.x,
			y: moved.y,
			viewport,
			interactionType: "hover",
			cursorType: resolvedCursorType,
			timeMs: arrivalMs,
			hoverEndMs: arrivalMs + Math.max(0, Math.round(pauseAfterMs)),
			targetBounds: {
				cx,
				cy,
				width: viewport.width > 0 ? clampUnit(moved.box.width / viewport.width) : 0,
				height: viewport.height > 0 ? clampUnit(moved.box.height / viewport.height) : 0,
			},
		});
	}

	private async waitForCondition(
		page: Page,
		condition: NonNullable<UiStep["condition"]>,
		stepTimeoutSeconds?: number,
	): Promise<void> {
		const timeout = condition.timeout ?? resolveStepTimeoutMs(stepTimeoutSeconds);
		const locator = await resolveLocatorWithFallback(page, condition.target);
		await locator.waitFor({ state: "visible", timeout });
	}

	private async waitFor(
		page: Page,
		waitFor: NonNullable<UiStep["waitFor"]>,
		stepTimeoutSeconds?: number,
	): Promise<void> {
		const timeout =
			waitFor.timeout ?? resolveStepTimeoutMs(stepTimeoutSeconds, DEFAULT_TIMEOUT);

		if (waitFor.text !== undefined) {
			const visible = (loc: Locator): Locator =>
				typeof loc.filter === "function" ? loc.filter({ visible: true }) : loc;

			const heading = visible(page.getByRole("heading", { name: waitFor.text }));
			if (await heading.count()) {
				await heading.first().waitFor({ state: "visible", timeout });
				return;
			}
			await visible(page.getByText(waitFor.text))
				.first()
				.waitFor({ state: "visible", timeout });
			return;
		}

		if (waitFor.selector !== undefined) {
			await page.waitForSelector(waitFor.selector, { state: "visible", timeout });
			return;
		}

		if (waitFor.url !== undefined) {
			const urlPattern =
				waitFor.url.includes("*") || waitFor.url.startsWith("http")
					? waitFor.url
					: new RegExp(waitFor.url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
			await page.waitForURL(urlPattern, { timeout });
			return;
		}

		throw new Error("waitFor requires text, selector, or url");
	}
}

export function createUiDriver(options: UiDriverOptions = {}): UiDriver {
	return new PlaywrightUiDriver(options);
}
