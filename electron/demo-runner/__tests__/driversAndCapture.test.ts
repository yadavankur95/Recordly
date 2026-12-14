import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Locator, type Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";

const { mockUserDataDir } = vi.hoisted(() => ({
	mockUserDataDir: "/tmp/recordly-demo-runner-drivers-test",
}));

vi.mock("electron", () => ({
	app: {
		getPath: vi.fn((name: string) => {
			if (name === "userData") return mockUserDataDir;
			return "/tmp/recordly-test-other";
		}),
		setPath: vi.fn(),
		once: vi.fn(),
	},
}));

import { createAutoRecordProcessor } from "../autoRecord";
import { CaptureSession } from "../captureSession";
import { createCliDriver } from "../cliDriver";
import { humanType } from "../humanType";
import { createLogger } from "../logger";
import { RuntimeContext } from "../runtimeContext";
import type { DemoStep } from "../schema";
import {
	CursorTelemetryCollector,
	PlaywrightUiDriver,
	resolveElectronLaunchConfig,
	resolveMacAppExecutable,
	resolveStepTimeoutMs,
} from "../uiDriver";
import { buildVariableContext } from "../variables";

const tempDirs: string[] = [];

function makeTempDir(prefix = "recordly-cli-test-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	}
});

interface MockLocatorHandle {
	locator: Locator;
	click: ReturnType<typeof vi.fn>;
	dblclick: ReturnType<typeof vi.fn>;
	fill: ReturnType<typeof vi.fn>;
	clear: ReturnType<typeof vi.fn>;
	pressSequentially: ReturnType<typeof vi.fn>;
	selectOption: ReturnType<typeof vi.fn>;
	dispatchEvent: ReturnType<typeof vi.fn>;
	scrollIntoViewIfNeeded: ReturnType<typeof vi.fn>;
	waitFor: ReturnType<typeof vi.fn>;
	boundingBox: ReturnType<typeof vi.fn>;
	count: ReturnType<typeof vi.fn>;
	evaluate: ReturnType<typeof vi.fn>;
}

function createMockLocator(
	box: { x: number; y: number; width: number; height: number } | null = {
		x: 100,
		y: 200,
		width: 80,
		height: 40,
	},
): MockLocatorHandle {
	const click = vi.fn().mockResolvedValue(undefined);
	const dblclick = vi.fn().mockResolvedValue(undefined);
	const fill = vi.fn().mockResolvedValue(undefined);
	const clear = vi.fn().mockResolvedValue(undefined);
	const pressSequentially = vi.fn().mockResolvedValue(undefined);
	const selectOption = vi.fn().mockResolvedValue(["us"]);
	const dispatchEvent = vi.fn().mockResolvedValue(undefined);
	const scrollIntoViewIfNeeded = vi.fn().mockResolvedValue(undefined);
	const waitFor = vi.fn().mockResolvedValue(undefined);
	const boundingBox = vi.fn().mockResolvedValue(box);
	const count = vi.fn().mockResolvedValue(1);
	const evaluate = vi.fn().mockResolvedValue(false);

	const locator = {
		click,
		dblclick,
		fill,
		clear,
		pressSequentially,
		selectOption,
		press: vi.fn().mockResolvedValue(undefined),
		dispatchEvent,
		scrollIntoViewIfNeeded,
		waitFor,
		boundingBox,
		count,
		evaluate,
		first: vi.fn(),
		nth: vi.fn(),
		filter: vi.fn(),
	} as unknown as Locator & {
		first: ReturnType<typeof vi.fn>;
		nth: ReturnType<typeof vi.fn>;
		filter: ReturnType<typeof vi.fn>;
	};

	locator.first.mockReturnValue(locator);
	locator.nth.mockReturnValue(locator);
	locator.filter.mockReturnValue(locator);

	return {
		locator,
		click,
		dblclick,
		fill,
		clear,
		pressSequentially,
		selectOption,
		dispatchEvent,
		scrollIntoViewIfNeeded,
		waitFor,
		boundingBox,
		count,
		evaluate,
	};
}

function createMockPage(
	options: {
		viewport?: { width: number; height: number } | null;
		locatorHandle?: MockLocatorHandle;
		onMouseMove?: () => void;
	} = {},
) {
	const handle = options.locatorHandle ?? createMockLocator();
	const mouseMove = vi.fn().mockImplementation(async () => {
		options.onMouseMove?.();
	});

	const page = {
		goto: vi.fn().mockResolvedValue(undefined),
		evaluate: vi.fn().mockResolvedValue(undefined),
		waitForURL: vi.fn().mockResolvedValue(undefined),
		waitForSelector: vi.fn().mockResolvedValue(undefined),
		waitForTimeout: vi.fn().mockResolvedValue(undefined),
		viewportSize: vi
			.fn()
			.mockReturnValue(
				options.viewport === undefined ? { width: 1000, height: 500 } : options.viewport,
			),
		getByText: vi.fn().mockReturnValue(handle.locator),
		getByTestId: vi.fn().mockReturnValue(handle.locator),
		locator: vi.fn().mockReturnValue(handle.locator),
		getByLabel: vi.fn().mockReturnValue(handle.locator),
		getByPlaceholder: vi.fn().mockReturnValue(handle.locator),
		getByRole: vi.fn().mockReturnValue(handle.locator),
		mouse: { move: mouseMove },
		keyboard: { press: vi.fn().mockResolvedValue(undefined) },
		url: vi.fn().mockReturnValue("https://example.com/app"),
		isClosed: vi.fn().mockReturnValue(false),
		on: vi.fn(),
		off: vi.fn(),
		context: vi.fn().mockReturnValue(null),
	} as unknown as Page;

	return { page, handle, mouseMove };
}

describe("humanType", () => {
	it("clicks, optionally clears, and types sequentially when delay > 0", async () => {
		const { locator, click, clear, pressSequentially, fill } = createMockLocator();

		await humanType(locator, "hello", 25, true);

		expect(click).toHaveBeenCalledTimes(1);
		expect(clear).toHaveBeenCalledTimes(1);
		expect(pressSequentially).toHaveBeenCalledWith("hello", { delay: 25 });
		expect(fill).not.toHaveBeenCalled();
	});

	it("uses fill when delay <= 0", async () => {
		const { locator, click, fill, pressSequentially } = createMockLocator();

		await humanType(locator, "instant", 0, false);

		expect(click).toHaveBeenCalledTimes(1);
		expect(fill).toHaveBeenCalledWith("instant");
		expect(pressSequentially).not.toHaveBeenCalled();
	});
});

describe("PlaywrightUiDriver & CursorTelemetryCollector", () => {
	it("normalizes coordinates against viewport and clamps out-of-bounds values", () => {
		let clock = 1000;
		const collector = new CursorTelemetryCollector(() => clock);
		collector.start(1000);

		clock = 1250;
		collector.recordMove(500, 250, { width: 1000, height: 500 }, "pointer");
		clock = 1500;
		collector.recordInteraction({
			x: 1500,
			y: -40,
			viewport: { width: 1000, height: 500 },
			interactionType: "click",
			mouseButton: 1,
			cursorType: "pointer",
		});

		expect(collector.getSamples()).toEqual([
			{
				timeMs: 250,
				cx: 0.5,
				cy: 0.5,
				interactionType: "move",
				cursorType: "pointer",
			},
			{
				timeMs: 500,
				cx: 1,
				cy: 0,
				interactionType: "click",
				mouseButton: 1,
				cursorType: "pointer",
			},
		]);
	});

	it("emits move + click/double-click/right-click + mouseup samples with pointer cursorType", async () => {
		let clock = 500;
		const handle = createMockLocator({ x: 200, y: 100, width: 100, height: 50 });
		const { page, mouseMove } = createMockPage({
			viewport: { width: 1000, height: 500 },
			locatorHandle: handle,
			onMouseMove: () => {
				clock += 40;
			},
		});

		const driver = PlaywrightUiDriver.forExistingPage(page, {
			now: () => clock,
		});
		driver.startTelemetry(500);

		// Center of { x: 200, y: 100, width: 100, height: 50 } is (250, 125) -> (0.25, 0.25)
		await driver.execute({
			type: "ui",
			action: "click",
			target: { testId: "save-btn" },
		});
		await driver.execute({
			type: "ui",
			action: "click",
			target: { testId: "row-menu" },
			button: "right",
		});
		await driver.execute({
			type: "ui",
			action: "doubleClick",
			target: { testId: "row-item" },
		});

		expect(mouseMove).toHaveBeenCalled();
		const samples = driver.getTelemetrySamples();

		const leftClick = samples.find((s) => s.interactionType === "click");
		expect(leftClick).toMatchObject({
			cx: 0.25,
			cy: 0.25,
			interactionType: "click",
			mouseButton: 1,
			cursorType: "pointer",
		});

		const rightClick = samples.find((s) => s.interactionType === "right-click");
		expect(rightClick).toMatchObject({
			cx: 0.25,
			cy: 0.25,
			interactionType: "right-click",
			mouseButton: 2,
			cursorType: "pointer",
		});

		const dblClick = samples.find((s) => s.interactionType === "double-click");
		expect(dblClick).toMatchObject({
			cx: 0.25,
			cy: 0.25,
			interactionType: "double-click",
			mouseButton: 1,
			cursorType: "pointer",
		});

		const mouseUps = samples.filter((s) => s.interactionType === "mouseup");
		expect(mouseUps).toHaveLength(3);
		expect(mouseUps.map((m) => m.mouseButton)).toEqual([1, 2, 1]);
	});

	it("throttles interpolated hover move samples to ~30Hz along the path", async () => {
		let clock = 0;
		const firstBox = createMockLocator({ x: 0, y: 0, width: 100, height: 100 });
		const secondBox = createMockLocator({ x: 900, y: 400, width: 100, height: 100 });

		const { page } = createMockPage({
			viewport: { width: 1000, height: 500 },
			locatorHandle: firstBox,
			onMouseMove: () => {
				clock += 300;
			},
		});

		page.getByTestId = vi.fn((id: string) =>
			id === "start" ? firstBox.locator : secondBox.locator,
		);

		const driver = PlaywrightUiDriver.forExistingPage(page, { now: () => clock });
		driver.startTelemetry(0);

		await driver.execute({ type: "ui", action: "hover", target: { testId: "start" } });
		expect(firstBox.waitFor).toHaveBeenCalledWith({ state: "visible", timeout: 15_000 });

		await driver.execute({
			type: "ui",
			action: "hover",
			target: { testId: "end" },
			timeout: 25,
		});
		expect(secondBox.waitFor).toHaveBeenCalledWith({ state: "visible", timeout: 25_000 });

		const samples = driver.getTelemetrySamples();
		const moveSamples = samples.filter((sample) => sample.interactionType === "move");

		// Both first hover (from viewport center) and second hover glide over 300ms at ~33ms throttle.
		expect(moveSamples.length).toBeGreaterThanOrEqual(16);
		expect(moveSamples.length).toBeLessThanOrEqual(24);
		expect(moveSamples[0].cx).toBeLessThan(0.5);
		expect(moveSamples[0].cy).toBeLessThan(0.5);
		expect(moveSamples[moveSamples.length - 1]).toMatchObject({
			cx: 0.95,
			cy: 0.9,
			cursorType: "arrow",
		});

		const secondHoverMoves = moveSamples.filter((sample) => sample.timeMs > 600);
		for (let i = 1; i < secondHoverMoves.length - 1; i++) {
			expect(
				secondHoverMoves[i].timeMs - secondHoverMoves[i - 1].timeMs,
			).toBeGreaterThanOrEqual(33);
		}
		expect(secondBox.dispatchEvent).toHaveBeenCalledWith("mouseover");
		expect(secondBox.dispatchEvent).toHaveBeenCalledWith("mouseenter");

		const hoverSamples = samples.filter((sample) => sample.interactionType === "hover");
		expect(hoverSamples).toHaveLength(2);
		expect(hoverSamples[0]).toMatchObject({
			cx: 0.05,
			cy: 0.1,
			interactionType: "hover",
			cursorType: "arrow",
			targetBounds: { cx: 0.05, cy: 0.1, width: 0.1, height: 0.2 },
		});
		expect(hoverSamples[1]).toMatchObject({
			cx: 0.95,
			cy: 0.9,
			interactionType: "hover",
			cursorType: "arrow",
			targetBounds: { cx: 0.95, cy: 0.9, width: 0.1, height: 0.2 },
		});
	});

	it("captures recordingStartedAtMs before goto(), emits t=0 anchor sample, and preserves goto delay in telemetry", async () => {
		let clock = 1000;
		const { page } = createMockPage({ viewport: { width: 1280, height: 720 } });
		(page.goto as ReturnType<typeof vi.fn>).mockImplementation(async () => {
			clock += 500;
		});

		const mockContext = {
			newPage: vi.fn().mockResolvedValue(page),
			on: vi.fn(),
			off: vi.fn(),
			close: vi.fn().mockResolvedValue(undefined),
		};
		const mockBrowser = {
			newContext: vi.fn().mockResolvedValue(mockContext),
			close: vi.fn().mockResolvedValue(undefined),
		};
		vi.spyOn(chromium, "launch").mockResolvedValue(
			mockBrowser as unknown as Awaited<ReturnType<typeof chromium.launch>>,
		);

		const driver = new PlaywrightUiDriver({
			browserSettings: {
				browser: "chromium",
				executablePath: "/usr/bin/chromium",
				url: "https://example.com/dashboard",
				width: 1280,
				height: 720,
			},
			now: () => clock,
		});

		await driver.launch();

		expect(driver.getRecordingStartedAtMs()).toBe(1000);
		expect(clock).toBe(1500);
		expect(driver.getTelemetrySamples()).toEqual([
			{
				timeMs: 0,
				cx: 0.5,
				cy: 0.5,
				interactionType: "move",
				cursorType: "arrow",
				cursorVisible: true,
			},
		]);

		await driver.execute({
			type: "ui",
			action: "click",
			target: { testId: "save-btn" },
		});
		const clickSample = driver
			.getTelemetrySamples()
			.find((sample) => sample.interactionType === "click");
		expect(clickSample?.timeMs).toBeGreaterThanOrEqual(500);

		await driver.close();
	});

	it("glides from viewport center on first hover, detects semantic pointer/text cursors, records targetBounds, and extends hoverEndMs", async () => {
		let clock = 0;
		const pointerBox = createMockLocator({ x: 100, y: 50, width: 200, height: 50 });
		pointerBox.evaluate.mockResolvedValue("pointer");
		const textBox = createMockLocator({ x: 600, y: 200, width: 300, height: 40 });
		textBox.evaluate.mockResolvedValue("text");

		const { page, mouseMove } = createMockPage({
			viewport: { width: 1000, height: 500 },
			locatorHandle: pointerBox,
			onMouseMove: () => {
				if (mouseMove.mock.calls.length > 1) {
					clock += 200;
				}
			},
		});
		page.getByTestId = vi.fn((id: string) =>
			id === "cta" ? pointerBox.locator : textBox.locator,
		);

		const driver = PlaywrightUiDriver.forExistingPage(page, { now: () => clock });
		driver.startTelemetry(0);

		await driver.execute({ type: "ui", action: "hover", target: { testId: "cta" } });
		expect(mouseMove.mock.calls[0]).toEqual([500, 250]);
		expect(mouseMove.mock.calls[1]).toEqual([200, 75, { steps: expect.any(Number) }]);

		driver.extendLastHoverBy(1500);

		await driver.execute({ type: "ui", action: "hover", target: { testId: "email" } });

		const hoverSamples = driver
			.getTelemetrySamples()
			.filter((sample) => sample.interactionType === "hover");
		expect(hoverSamples).toHaveLength(2);
		expect(hoverSamples[0]).toEqual({
			timeMs: 200,
			cx: 0.2,
			cy: 0.15,
			interactionType: "hover",
			cursorType: "pointer",
			hoverEndMs: 1700,
			targetBounds: { cx: 0.2, cy: 0.15, width: 0.2, height: 0.1 },
		});
		expect(hoverSamples[1]).toEqual({
			timeMs: 400,
			cx: 0.75,
			cy: 0.44,
			interactionType: "hover",
			cursorType: "text",
			hoverEndMs: 400,
			targetBounds: { cx: 0.75, cy: 0.44, width: 0.3, height: 0.08 },
		});
	});

	it("waits for visibility and scrolls before moving cursor on click", async () => {
		const callOrder: string[] = [];
		const handle = createMockLocator({ x: 100, y: 100, width: 80, height: 40 });
		handle.waitFor.mockImplementation(async () => {
			callOrder.push("waitFor");
		});
		handle.scrollIntoViewIfNeeded.mockImplementation(async () => {
			callOrder.push("scroll");
		});
		handle.click.mockImplementation(async () => {
			callOrder.push("click");
		});

		const { page, mouseMove } = createMockPage({
			viewport: { width: 1000, height: 500 },
			locatorHandle: handle,
			onMouseMove: () => {
				callOrder.push("mouseMove");
			},
		});

		const driver = PlaywrightUiDriver.forExistingPage(page);
		driver.startTelemetry(0);
		await driver.execute({ type: "ui", action: "click", target: { testId: "btn" } });

		expect(callOrder.indexOf("waitFor")).toBeLessThan(callOrder.indexOf("mouseMove"));
		expect(callOrder.indexOf("scroll")).toBeLessThan(callOrder.indexOf("mouseMove"));
		expect(callOrder.lastIndexOf("mouseMove")).toBeLessThan(callOrder.indexOf("click"));
		expect(mouseMove).toHaveBeenCalled();
	});

	it("emits move + click + mouseup with cursorType text on type and fill before typing starts", async () => {
		let clock = 100;
		const handle = createMockLocator({ x: 400, y: 200, width: 200, height: 100 });
		handle.pressSequentially.mockImplementation(async () => {
			clock += 1200;
		});
		const { page } = createMockPage({
			viewport: { width: 1000, height: 500 },
			locatorHandle: handle,
			onMouseMove: () => {
				clock += 20;
			},
		});

		const driver = PlaywrightUiDriver.forExistingPage(page, { now: () => clock });
		driver.startTelemetry(100);

		await driver.execute({
			type: "ui",
			action: "type",
			target: { label: "Email" },
			value: "ada@example.com",
			typeDelay: 80,
		});
		await driver.execute({
			type: "ui",
			action: "fill",
			target: { label: "Name" },
			value: "Ada",
		});

		const samples = driver.getTelemetrySamples();
		const textSamples = samples.filter((s) => s.cursorType === "text");
		expect(textSamples.length).toBe(6); // (move + click + mouseup) * 2
		expect(textSamples.every((s) => s.cx === 0.5 && s.cy === 0.5)).toBe(true);
		expect(textSamples.map((s) => s.interactionType)).toEqual([
			"move",
			"click",
			"mouseup",
			"move",
			"click",
			"mouseup",
		]);
		// Focus click releases mouseup after 35ms, before the 1200ms sequential typing runs.
		expect(textSamples[2].timeMs - textSamples[1].timeMs).toBe(35);
		expect(textSamples[3].timeMs).toBeGreaterThanOrEqual(textSamples[1].timeMs + 1200);
	});

	it("emits cursor move + click + mouseup telemetry on select and forwards step.timeout", async () => {
		let clock = 200;
		const handle = createMockLocator({ x: 300, y: 150, width: 200, height: 100 });
		const { page } = createMockPage({
			viewport: { width: 1000, height: 500 },
			locatorHandle: handle,
			onMouseMove: () => {
				clock += 15;
			},
		});

		const driver = PlaywrightUiDriver.forExistingPage(page, { now: () => clock });
		driver.startTelemetry(200);

		await driver.execute({
			type: "ui",
			action: "select",
			target: { label: "Region" },
			value: "eu-west",
			timeout: 4,
		});

		expect(handle.selectOption).toHaveBeenCalledWith("eu-west", { timeout: 4000 });
		const samples = driver.getTelemetrySamples();
		expect(samples.length).toBeGreaterThanOrEqual(3);
		expect(samples.slice(-2).map((s) => s.interactionType)).toEqual(["click", "mouseup"]);
		expect(samples.slice(0, -2).every((s) => s.interactionType === "move")).toBe(true);
		expect(samples.every((s) => s.cursorType === "pointer")).toBe(true);
		expect(samples[samples.length - 2]).toMatchObject({
			interactionType: "click",
			cursorType: "pointer",
			cx: 0.4,
			cy: 0.4,
		});
	});

	it("scrolls target into view with step.timeout and glides arrow cursor onto target", async () => {
		let clock = 50;
		const handle = createMockLocator({ x: 450, y: 200, width: 100, height: 100 });
		const { page } = createMockPage({
			viewport: { width: 1000, height: 500 },
			locatorHandle: handle,
			onMouseMove: () => {
				clock += 10;
			},
		});

		const driver = PlaywrightUiDriver.forExistingPage(page, { now: () => clock });
		driver.startTelemetry(50);

		await driver.execute({
			type: "ui",
			action: "scroll",
			target: { text: "Billing History" },
			timeout: 6,
		});

		expect(handle.scrollIntoViewIfNeeded).toHaveBeenCalledWith({ timeout: 6000 });
		const samples = driver.getTelemetrySamples();
		expect(samples).toEqual([
			expect.objectContaining({
				interactionType: "move",
				cursorType: "arrow",
				cx: 0.5,
				cy: 0.5,
			}),
		]);
	});

	it("resolves step timeouts and propagates them across goto, click, waitFor, and wait condition", async () => {
		expect(resolveStepTimeoutMs(undefined, 10_000)).toBe(10_000);
		expect(resolveStepTimeoutMs(0, 10_000)).toBe(10_000);
		expect(resolveStepTimeoutMs(-2, 10_000)).toBe(10_000);
		expect(resolveStepTimeoutMs(7.5, 10_000)).toBe(7500);

		const { page, handle } = createMockPage();
		const driver = PlaywrightUiDriver.forExistingPage(page);

		await driver.execute({
			type: "ui",
			action: "goto",
			url: "https://example.com/start",
			timeout: 12,
			waitFor: { url: "**/start" },
		});
		expect(page.goto).toHaveBeenCalledWith("https://example.com/start", {
			waitUntil: "domcontentloaded",
			timeout: 12_000,
		});
		expect(page.waitForURL).toHaveBeenCalledWith("**/start", { timeout: 12_000 });

		await driver.execute({
			type: "ui",
			action: "click",
			target: { testId: "menu" },
			button: "right",
			timeout: 5,
			waitFor: { selector: ".ready", timeout: 2500 },
		});
		expect(handle.click).toHaveBeenCalledWith({ button: "right", timeout: 5000 });
		expect(page.waitForSelector).toHaveBeenCalledWith(".ready", {
			state: "visible",
			timeout: 2500,
		});

		await driver.execute({
			type: "ui",
			action: "wait",
			timeout: 8,
			condition: { type: "visible", target: { text: "Done" } },
		});
		expect(handle.waitFor).toHaveBeenCalledWith({ state: "visible", timeout: 8000 });
	});

	it("resolves macOS .app bundle executable for Electron apps", () => {
		const tmp = makeTempDir("recordly-app-bundle-");
		const appBundle = path.join(tmp, "MyDemo.app");
		const macOsDir = path.join(appBundle, "Contents", "MacOS");
		fs.mkdirSync(macOsDir, { recursive: true });
		const binaryPath = path.join(macOsDir, "MyDemoBin");
		fs.writeFileSync(binaryPath, "#!/bin/sh\nexit 0\n");
		fs.chmodSync(binaryPath, 0o755);
		fs.writeFileSync(
			path.join(appBundle, "Contents", "Info.plist"),
			`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
	<key>CFBundleExecutable</key>
	<string>MyDemoBin</string>
</dict></plist>`,
		);

		expect(resolveMacAppExecutable(appBundle)).toBe(binaryPath);

		const resolvedConfig = resolveElectronLaunchConfig({
			app: appBundle,
			args: ["--demo"],
			env: { DEMO_FLAG: "1" },
		});
		expect(resolvedConfig.executablePath).toBe(binaryPath);
		expect(resolvedConfig.args).toEqual(["--demo"]);
		expect(resolvedConfig.env.DEMO_FLAG).toBe("1");
		expect(resolvedConfig.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
	});
});

describe("cliDriver (forceSpawnFallback: true)", () => {
	it("runs real shell commands, extracts regex captures, and persists cwd", async () => {
		const baseDir = makeTempDir();
		const subDir = path.join(baseDir, "nested");
		fs.mkdirSync(subDir);

		const varCtx = buildVariableContext({
			defaults: { API_TOKEN: "tok_secret_value" },
			secretVars: ["API_TOKEN"],
		});
		const runtimeContext = new RuntimeContext();
		const logs: string[] = [];
		const logger = createLogger(varCtx, {
			silent: true,
			onEntry: (entry) => logs.push(entry.message),
		});
		const outputs: string[] = [];

		const driver = createCliDriver({
			forceSpawnFallback: true,
			initialCwd: baseDir,
			variableContext: varCtx,
			runtimeContext,
			logger,
			terminalStyle: { colors: false, commandEcho: "print" },
			onOutput: (chunk) => outputs.push(chunk),
		});

		const step1 = await driver.execute({
			type: "cli",
			command: `cd ${JSON.stringify(subDir)} && echo "JOB_ID=job-42"`,
			capture: {
				jobId: { regex: "JOB_ID=([a-z0-9-]+)" },
			},
		});

		expect(step1.exitCode).toBe(0);
		expect(step1.captures).toEqual({ jobId: "job-42" });
		expect(runtimeContext.get("jobId")).toBe("job-42");
		expect(fs.realpathSync(driver.getCurrentCwd())).toBe(fs.realpathSync(subDir));

		const step2 = await driver.execute({
			type: "cli",
			command: "pwd",
		});

		expect(step2.exitCode).toBe(0);
		expect(fs.realpathSync(step2.output.trim())).toBe(fs.realpathSync(subDir));
		expect(outputs.join("")).toContain("$ pwd\n");
	});

	it("returns non-zero exitCode cleanly when allowFailure is set", async () => {
		const baseDir = makeTempDir();
		const driver = createCliDriver({
			forceSpawnFallback: true,
			initialCwd: baseDir,
		});

		const result = await driver.execute({
			type: "cli",
			command: 'echo "expected failure" && exit 7',
			allowFailure: true,
		});

		expect(result.exitCode).toBe(7);
		expect(result.output).toContain("expected failure");
	});

	it("returns immediately for background processes and cleans them up", async () => {
		const baseDir = makeTempDir();
		const driver = createCliDriver({
			forceSpawnFallback: true,
			initialCwd: baseDir,
			defaultTimeout: 5_000,
		});

		const result = await driver.execute({
			type: "cli",
			command: 'echo "READY" && sleep 30',
			background: true,
			waitFor: { text: "READY", timeout: 3_000 },
		});

		expect(result.exitCode).toBeNull();
		expect(result.output).toContain("READY");

		expect(() => driver.cleanupBackgroundProcesses()).not.toThrow();
	});
});

describe("autoRecord", () => {
	it("debounces identical events within 400ms and allows them after 400ms", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));

		const steps: DemoStep[] = [];
		const processor = createAutoRecordProcessor({
			addStep: (step) => steps.push(step),
			log: () => {},
		});

		const clickEvent = {
			kind: "click" as const,
			element: { testId: "submit-btn", tagName: "button" },
		};

		await processor(clickEvent);
		await vi.advanceTimersByTimeAsync(200);
		await processor(clickEvent);
		expect(steps).toHaveLength(1);

		await vi.advanceTimersByTimeAsync(250);
		await processor(clickEvent);
		expect(steps).toHaveLength(2);
	});

	it("serializes concurrent events via the promise queue in arrival order", async () => {
		const steps: DemoStep[] = [];
		const processor = createAutoRecordProcessor({
			addStep: (step) => steps.push(step),
			log: () => {},
			countTargets: async (targets) => {
				await new Promise((resolve) => setTimeout(resolve, 20));
				return targets.map(() => 1);
			},
		});

		const first = processor({
			kind: "type",
			element: { testId: "search-input", tagName: "input", role: "textbox" },
			value: "hello",
		});
		const second = processor({ kind: "press", key: "Tab" });

		await Promise.all([first, second]);

		expect(steps.map((s) => (s.type === "ui" ? s.action : s.type))).toEqual(["type", "press"]);
	});

	it("emits ambiguity warning when every candidate matches multiple elements", async () => {
		const steps: DemoStep[] = [];
		const warn = vi.fn();

		const processor = createAutoRecordProcessor({
			addStep: (step) => steps.push(step),
			log: () => {},
			warn,
			countTargets: async (targets) => targets.map(() => 4),
		});

		await processor({
			kind: "click",
			element: { text: "Details", tagName: "a", css: "a.details" },
		});

		expect(steps).toHaveLength(1);
		expect(warn).toHaveBeenCalledWith(expect.stringMatching(/matches 4 elements/i));
	});
});

describe("CaptureSession", () => {
	it("pauses pick and record mode during executeUiStep and restores them on error", async () => {
		const session = new CaptureSession();
		const { page, handle } = createMockPage();
		vi.spyOn(session, "getPage").mockReturnValue(page);
		const setPickMode = vi.spyOn(session, "setPickMode").mockResolvedValue(undefined);
		const setRecordMode = vi.spyOn(session, "setRecordMode").mockResolvedValue(undefined);

		(session as unknown as { pickMode: boolean }).pickMode = true;
		(session as unknown as { recordMode: boolean }).recordMode = true;

		await session.executeUiStep({
			type: "ui",
			action: "click",
			target: { testId: "save" },
		});

		expect(setPickMode.mock.calls).toEqual([[false], [true]]);
		expect(setRecordMode.mock.calls).toEqual([[false], [true]]);

		handle.click.mockRejectedValueOnce(new Error("Element detached"));
		await expect(
			session.executeUiStep({
				type: "ui",
				action: "click",
				target: { testId: "save" },
			}),
		).rejects.toThrow("Element detached");

		expect(setPickMode.mock.calls).toEqual([[false], [true], [false], [true]]);
		expect(setRecordMode.mock.calls).toEqual([[false], [true], [false], [true]]);
	});
});
