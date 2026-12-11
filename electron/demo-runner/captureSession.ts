import {
	type Browser,
	type BrowserContext,
	chromium,
	type ElectronApplication,
	_electron as electron,
	type Frame,
	firefox,
	type Page,
	webkit,
} from "playwright";
import {
	type AutoRecordEvent,
	ensurePickerOnPage,
	installPicker,
	type PickerHandlers,
	setPagePickMode,
	setPageRecordMode,
} from "./elementPicker";
import { countMatches, type Target } from "./locators";
import { isTransientPageError } from "./playwrightErrors";
import { resolveChromiumExecutablePath } from "./playwrightManager";
import type { ElectronSettings, UiStep } from "./schema";
import type { PickedElementPayload, StudioSessionState } from "./studioTypes";
import {
	applyElectronWindowSettings,
	PlaywrightUiDriver,
	resolveElectronLaunchConfig,
	type UiDriverBrowserSettings,
} from "./uiDriver";

const DEFAULT_WIDTH = 1920;
const DEFAULT_HEIGHT = 1080;

export interface StudioLaunchConfig {
	url?: string;
	browserSettings?: UiDriverBrowserSettings;
}

export type PickHandler = (payload: PickedElementPayload) => void | Promise<void>;
export type AutoEventHandler = (event: AutoRecordEvent) => void | Promise<void>;

export class CaptureSession {
	private browser: Browser | null = null;
	private electronApp: ElectronApplication | null = null;
	private context: BrowserContext | null = null;
	private page: Page | null = null;
	private pickMode = false;
	private recordMode = false;
	private lastNavUrl = "";
	private onPick?: PickHandler;
	private onAutoEvent?: AutoEventHandler;
	/** Every page we track, oldest first; the last open one is the active page. */
	private readonly pages: Page[] = [];
	private readonly navigationListeners = new Map<Page, (frame: Frame) => void>();
	private pickerHandlers: PickerHandlers | null = null;

	private headless: boolean;
	private width: number;
	private height: number;
	private browserType: "chromium" | "firefox" | "webkit" | "electron";
	private executablePath?: string;
	private electronSettings: ElectronSettings;

	constructor(browserSettings: UiDriverBrowserSettings = {}) {
		this.headless = browserSettings.headless ?? false;
		this.width = browserSettings.width ?? DEFAULT_WIDTH;
		this.height = browserSettings.height ?? DEFAULT_HEIGHT;
		this.browserType = browserSettings.browser ?? "chromium";
		this.executablePath = browserSettings.executablePath;
		this.electronSettings = browserSettings.electron ?? {};
	}

	async launch(config: StudioLaunchConfig = {}): Promise<void> {
		if (config.browserSettings) {
			this.headless = config.browserSettings.headless ?? this.headless;
			this.width = config.browserSettings.width ?? this.width;
			this.height = config.browserSettings.height ?? this.height;
			this.browserType = config.browserSettings.browser ?? this.browserType;
			this.executablePath = config.browserSettings.executablePath ?? this.executablePath;
			this.electronSettings = config.browserSettings.electron ?? this.electronSettings;
		}

		if (this.browserType === "electron") {
			await this.launchElectron();
		} else {
			await this.launchBrowser();
		}

		const page = this.getPage();
		this.pickerHandlers = {
			onPick: (payload) => this.handlePick(payload),
			onAutoEvent: (event) => this.handleAutoEvent(event),
			getModes: () => ({ pickMode: this.pickMode, recordMode: this.recordMode }),
		};

		// Installed on the context, not the page: a sign-in flow that opens a popup
		// or a new tab must keep recording instead of dropping every later action.
		try {
			await installPicker(this.context ?? page, this.pickerHandlers);
		} catch {
			// Electron's context exposes only a subset of the API — fall back to the page.
			await installPicker(page, this.pickerHandlers);
		}
		await ensurePickerOnPage(page);
		this.trackPage(page);
		this.watchForNewPages();

		if (config.url) {
			await this.goto(config.url);
			this.lastNavUrl = config.url;
		}
	}

	/** Follow popups and new tabs so the recording does not stop at a redirect. */
	private watchForNewPages(): void {
		const onNewPage = (page: Page): void => {
			void this.adoptPage(page);
		};
		this.context?.on("page", onNewPage);
		this.electronApp?.on("window", onNewPage);
	}

	private async adoptPage(page: Page): Promise<void> {
		if (this.pages.includes(page)) return;
		this.trackPage(page);
		await page.waitForLoadState("domcontentloaded").catch(() => {
			/* Page may already be closing or navigating. */
		});
		if (this.pickerHandlers) {
			// No-op when the bindings already came from the context.
			await installPicker(page, this.pickerHandlers).catch(() => {
				/* Context bindings already active or page closed. */
			});
		}
		await ensurePickerOnPage(page);
		await this.syncModes(page);
		await this.handleNavigation(page.url());
	}

	private trackPage(page: Page): void {
		this.pages.push(page);
		this.page = page;

		const onNavigated = (frame: Frame): void => {
			if (frame !== page.mainFrame()) return;
			if (this.page !== page) return;
			void this.handleNavigation(frame.url());
		};
		page.on("framenavigated", onNavigated);
		this.navigationListeners.set(page, onNavigated);

		page.once("close", () => {
			this.untrackPage(page);
		});
	}

	private untrackPage(page: Page): void {
		const listener = this.navigationListeners.get(page);
		if (listener) {
			page.off("framenavigated", listener);
			this.navigationListeners.delete(page);
		}
		const index = this.pages.indexOf(page);
		if (index >= 0) this.pages.splice(index, 1);
		if (this.page === page) {
			// Closing a sign-in popup hands control back to the page that opened it.
			this.page = this.pages[this.pages.length - 1] ?? null;
			this.lastNavUrl = this.page?.url() ?? "";
		}
	}

	private async handleNavigation(url: string): Promise<void> {
		if (!this.recordMode || !url || url === "about:blank") return;
		if (url === this.lastNavUrl) return;
		this.lastNavUrl = url;
		await this.onAutoEvent?.({ kind: "goto", url });
	}

	/** Push the current modes into a page, tolerating an in-flight navigation. */
	private async syncModes(page: Page): Promise<void> {
		try {
			await setPageRecordMode(page, this.recordMode);
			await setPagePickMode(page, this.pickMode);
		} catch (error) {
			if (!isTransientPageError(error)) throw error;
		}
	}

	private async launchBrowser(): Promise<void> {
		const launcher = this.resolveBrowserLauncher();
		let executablePath = this.executablePath;
		if (!executablePath && this.browserType === "chromium") {
			executablePath = (await resolveChromiumExecutablePath()) ?? undefined;
		}
		this.browser = await launcher.launch({
			headless: this.headless,
			...(executablePath ? { executablePath } : {}),
		});
		this.context = await this.browser.newContext({
			viewport: { width: this.width, height: this.height },
		});
		this.page = await this.context.newPage();
	}

	private async launchElectron(): Promise<void> {
		const launchConfig = resolveElectronLaunchConfig(this.electronSettings);

		this.electronApp = await electron.launch({
			args: launchConfig.args,
			executablePath: launchConfig.executablePath,
			cwd: launchConfig.cwd,
			env: launchConfig.env,
		});

		this.context = this.electronApp.context();
		this.page = await this.electronApp.firstWindow();

		await applyElectronWindowSettings(this.electronApp, this.electronSettings);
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

	async close(): Promise<void> {
		for (const [page, listener] of this.navigationListeners) {
			page.off("framenavigated", listener);
		}
		this.navigationListeners.clear();
		this.pages.length = 0;
		if (this.electronApp) {
			await this.electronApp.close();
			this.electronApp = null;
			this.context = null;
			this.page = null;
			this.pickMode = false;
			this.recordMode = false;
			this.pickerHandlers = null;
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
		this.pickMode = false;
		this.recordMode = false;
		this.pickerHandlers = null;
	}

	getPage(): Page {
		if (!this.page) {
			throw new Error("Capture session not launched — call launch() first.");
		}
		return this.page;
	}

	isLaunched(): boolean {
		return this.page !== null;
	}

	getState(): StudioSessionState {
		return {
			launched: this.isLaunched(),
			pickMode: this.pickMode,
			recordMode: this.recordMode,
			currentUrl: this.page?.url(),
		};
	}

	setPickHandler(handler: PickHandler): void {
		this.onPick = handler;
	}

	setAutoEventHandler(handler: AutoEventHandler): void {
		this.onAutoEvent = handler;
	}

	async setPickMode(enabled: boolean): Promise<void> {
		this.pickMode = enabled;
		// Every tracked page, so a popup opened earlier honours the toggle too.
		await Promise.all(this.trackedPages().map((page) => setPagePickMode(page, enabled)));
	}

	async setRecordMode(enabled: boolean): Promise<void> {
		this.recordMode = enabled;
		await Promise.all(this.trackedPages().map((page) => setPageRecordMode(page, enabled)));
		if (enabled && this.page) {
			this.lastNavUrl = this.page.url();
		}
	}

	private trackedPages(): Page[] {
		if (this.pages.length > 0) return [...this.pages];
		return this.page ? [this.page] : [];
	}

	async goto(url: string): Promise<void> {
		const page = this.getPage();
		await page.goto(url, { waitUntil: "domcontentloaded" });
		this.lastNavUrl = url;
	}

	/**
	 * How many elements each target matches on the live page.
	 *
	 * Used while recording so an ambiguous locator is caught at the moment it is
	 * created, instead of failing much later as a Playwright strict mode
	 * violation during replay.
	 */
	async countTargets(targets: Target[]): Promise<number[]> {
		if (!this.page) return targets.map(() => 0);
		const page = this.page;
		return Promise.all(targets.map((target) => countMatches(page, target)));
	}

	/**
	 * Perform a UI step on the live page (used when saving from pick mode).
	 *
	 * Pick mode listens for click/dblclick in the capture phase; a Playwright
	 * click would re-trigger element picking and loop the pick panel. Record
	 * mode would also duplicate the step. Both are paused for the action only.
	 */
	async executeUiStep(step: UiStep): Promise<void> {
		const wasPicking = this.pickMode;
		const wasRecording = this.recordMode;

		try {
			if (wasPicking) await this.setPickMode(false);
			if (wasRecording) await this.setRecordMode(false);

			const driver = PlaywrightUiDriver.forExistingPage(this.getPage());
			await driver.execute(step);
		} finally {
			if (wasRecording) await this.setRecordMode(true);
			if (wasPicking) await this.setPickMode(true);
		}
	}

	private async handlePick(payload: PickedElementPayload): Promise<void> {
		if (!this.pickMode) {
			return;
		}
		await this.onPick?.(payload);
	}

	private async handleAutoEvent(event: AutoRecordEvent): Promise<void> {
		if (!this.recordMode) {
			return;
		}
		await this.onAutoEvent?.(event);
	}
}
