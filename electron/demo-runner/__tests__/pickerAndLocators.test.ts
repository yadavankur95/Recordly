import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import type { Locator, Page } from "playwright";
import { afterEach, describe, expect, it, vi } from "vitest";

const { mockUserDataDir } = vi.hoisted(() => ({
	mockUserDataDir: "/tmp/recordly-test-user-data",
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

import {
	describeAmbiguity,
	disambiguate,
	firstUnique,
	verifyCandidates,
} from "../candidateVerifier";
import { PICKER_SCRIPT, setPagePickMode, setPageRecordMode } from "../elementPicker";
import {
	countMatches,
	LocatorResolutionError,
	resolveLocator,
	resolveLocatorWithFallback,
	validateTarget,
} from "../locators";
import { formatPlaywrightError, isTransientPageError } from "../playwrightErrors";
import {
	getPlaywrightBrowsersDir,
	getPlaywrightStatus,
	parsePlaywrightInstallProgress,
	resolveChromiumExecutablePath,
} from "../playwrightManager";
import { generateTargetCandidates } from "../selectorGenerator";
import type { TargetCandidate } from "../studioTypes";

function makeCandidate(
	label: string,
	target: TargetCandidate["target"],
	score: number,
): TargetCandidate {
	return { label, target, score };
}

type MockLocator = Locator & {
	count: ReturnType<typeof vi.fn>;
	first: ReturnType<typeof vi.fn>;
	nth: ReturnType<typeof vi.fn>;
};

interface MockRoot {
	getByTestId: ReturnType<typeof vi.fn>;
	locator: ReturnType<typeof vi.fn>;
	getByLabel: ReturnType<typeof vi.fn>;
	getByPlaceholder: ReturnType<typeof vi.fn>;
	getByRole: ReturnType<typeof vi.fn>;
	getByText: ReturnType<typeof vi.fn>;
	frameLocator: ReturnType<typeof vi.fn>;
}

function createMockPage(): Page & MockRoot {
	const chain = (): MockLocator => {
		const locator = {
			click: vi.fn(),
			dblclick: vi.fn(),
			fill: vi.fn(),
			press: vi.fn(),
			scrollIntoViewIfNeeded: vi.fn(),
			waitFor: vi.fn(),
			boundingBox: vi.fn(),
			count: vi.fn().mockResolvedValue(1),
			first: vi.fn(),
			nth: vi.fn(),
		} as unknown as MockLocator;

		locator.first.mockReturnValue(locator);
		locator.nth.mockReturnValue(locator);
		return locator;
	};

	const rootMethods = (): Omit<MockRoot, "frameLocator"> => ({
		getByTestId: vi.fn(() => chain()),
		locator: vi.fn(() => chain()),
		getByLabel: vi.fn(() => chain()),
		getByPlaceholder: vi.fn(() => chain()),
		getByRole: vi.fn(() => chain()),
		getByText: vi.fn(() => chain()),
	});

	const makeFrameLocator = (): MockRoot => {
		const fl: MockRoot = {
			...rootMethods(),
			frameLocator: vi.fn(),
		};
		fl.frameLocator.mockImplementation(() => makeFrameLocator());
		return fl;
	};

	return {
		...rootMethods(),
		frameLocator: vi.fn(() => makeFrameLocator()),
	} as unknown as Page & MockRoot;
}

const DOM_PRELUDE = `
  var window = globalThis;
  var Node = class {};
  Node.ELEMENT_NODE = 1;
  var Element = class extends Node {
    constructor(props = {}) {
      super();
      this.attributes = props.attributes || {};
      this.tagName = (props.tagName || 'div').toUpperCase();
      this.id = props.id || '';
      this.textContent = props.textContent || '';
      this.value = props.value || '';
      this.style = {};
      this.dataset = {};
      this.nodeType = 1;
    }
    getAttribute(name) { return this.attributes[name] === undefined ? null : this.attributes[name]; }
    hasAttribute(name) { return this.attributes[name] !== undefined; }
    getBoundingClientRect() { return { x: 0, y: 0, width: 10, height: 10 }; }
    closest() { return null; }
    get parentElement() { return null; }
  };
  var HTMLInputElement = class extends Element {};
  var HTMLTextAreaElement = class extends Element {};
  var HTMLSelectElement = class extends Element {};
  var CSS = { escape: (value) => value };
  var listeners = {};
  var document = {
    addEventListener(type, handler) {
      (listeners[type] = listeners[type] || []).push(handler);
    },
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    body: new Element({ tagName: 'body' }),
  };
  var dispatch = (type, event) => {
    for (const handler of listeners[type] || []) handler(event);
  };
`;

interface PickerSandbox {
	dispatch: (type: string, event: Record<string, unknown>) => void;
	makeInput: (props: Record<string, unknown>) => unknown;
	makeElement: (props: Record<string, unknown>) => unknown;
	events: Array<Record<string, unknown>>;
	setRecordMode: (enabled: boolean) => void;
}

function createPickerSandbox(modes?: { pickMode: boolean; recordMode: boolean }): PickerSandbox {
	const context = vm.createContext({});
	vm.runInContext(DOM_PRELUDE, context);

	const events: Array<Record<string, unknown>> = [];
	(context as Record<string, unknown>).__collect = (event: Record<string, unknown>) => {
		events.push(event);
	};
	vm.runInContext("window.__demoRecorderAutoEvent = (event) => __collect(event);", context);

	if (modes) {
		(context as Record<string, unknown>).__modes = modes;
		vm.runInContext(
			"window.__demoRecorderQueryModes = () => Promise.resolve(__modes);",
			context,
		);
	}

	vm.runInContext(PICKER_SCRIPT, context);

	const ctx = context as Record<string, unknown> & {
		dispatch: (type: string, event: Record<string, unknown>) => void;
		HTMLInputElement: new (props: Record<string, unknown>) => unknown;
		Element: new (props: Record<string, unknown>) => unknown;
		window: { __demoRecorderSetRecordMode: (enabled: boolean) => void };
	};

	return {
		dispatch: ctx.dispatch,
		makeInput: (props) => new ctx.HTMLInputElement(props),
		makeElement: (props) => new ctx.Element(props),
		events,
		setRecordMode: (enabled) => ctx.window.__demoRecorderSetRecordMode(enabled),
	};
}

describe("generateTargetCandidates", () => {
	it("returns empty array when metadata has no locator strategies", () => {
		expect(generateTargetCandidates({ tagName: "div" })).toEqual([]);
	});

	it("prioritizes testId over other strategies", () => {
		const candidates = generateTargetCandidates({
			testId: "submit-btn",
			label: "Submit",
			role: "button",
			name: "Submit",
			css: "#submit",
			text: "Submit",
		});

		expect(candidates[0]).toMatchObject({
			score: 100,
			target: { testId: "submit-btn" },
			label: "testId: submit-btn",
		});
		expect(candidates.map((c) => c.score)).toEqual([100, 90, 80, 70, 60, 50]);
	});

	it("orders candidates by priority including placeholder", () => {
		const candidates = generateTargetCandidates({
			label: "Email",
			placeholder: "you@example.com",
			role: "textbox",
			name: "Email address",
			css: 'input[name="email"]',
			text: "Enter email",
		});

		expect(candidates.map((c) => c.label)).toEqual([
			"label: Email",
			"placeholder: you@example.com",
			"role: textbox, name: Email address",
			"role: textbox",
			'css: input[name="email"]',
			"text: Enter email",
		]);
	});

	it("skips empty or whitespace-only values", () => {
		const candidates = generateTargetCandidates({
			testId: "  ",
			label: "",
			role: "link",
			name: "   ",
			css: "a.home",
			text: "Home",
		});

		expect(candidates.map((c) => c.label)).toEqual(["role: link", "css: a.home", "text: Home"]);
	});

	it("skips role-only candidate when role matches multiple elements", () => {
		const candidates = generateTargetCandidates({
			role: "button",
			css: "button.submit",
			roleCount: 18,
		});

		expect(candidates.map((c) => c.label)).toEqual(["css: button.submit"]);
	});

	it("keeps role-only candidate when role matches exactly one element", () => {
		const candidates = generateTargetCandidates({ role: "button", roleCount: 1 });
		expect(candidates).toHaveLength(1);
		expect(candidates[0]).toMatchObject({ target: { role: "button" }, score: 70 });
	});

	it("does not emit role+name candidate when only name is present", () => {
		expect(generateTargetCandidates({ name: "Dashboard" })).toEqual([]);
	});
});

describe("candidateVerifier", () => {
	const NAV_LINK = makeCandidate("css: a.nav-link.active", { css: "a.nav-link.active" }, 60);
	const TEXT = makeCandidate("text: values.yaml", { text: "values.yaml" }, 50);

	it("demotes an ambiguous text locator below a unique one", async () => {
		const count = vi.fn().mockResolvedValue([1, 5]);
		const ranked = await verifyCandidates([NAV_LINK, TEXT], count);

		expect(ranked[0]).toMatchObject({ label: NAV_LINK.label, matches: 1 });
		expect(ranked[1]).toMatchObject({ label: TEXT.label, matches: 5 });
	});

	it("prefers a unique locator even when a higher-scoring one matches nothing", async () => {
		const testId = makeCandidate("testId: row", { testId: "row" }, 100);
		const count = vi.fn().mockResolvedValue([0, 1]);

		const ranked = await verifyCandidates([testId, TEXT], count);

		expect(ranked[0]).toMatchObject({ label: TEXT.label, matches: 1 });
		expect(ranked[1]).toMatchObject({ label: testId.label, matches: 0 });
	});

	it("breaks ties between unique locators by static score", async () => {
		const a = makeCandidate("testId: save", { testId: "save" }, 100);
		const b = makeCandidate("text: Save", { text: "Save" }, 50);
		const count = vi.fn().mockResolvedValue([1, 1]);

		const ranked = await verifyCandidates([b, a], count);
		expect(ranked.map((entry) => entry.label)).toEqual([a.label, b.label]);
	});

	it("leaves candidates untouched when the counter throws or is omitted", async () => {
		const count = vi.fn().mockRejectedValue(new Error("page closed"));
		expect(await verifyCandidates([NAV_LINK, TEXT], count)).toEqual([NAV_LINK, TEXT]);
		expect(await verifyCandidates([TEXT], undefined)).toEqual([TEXT]);
	});

	it("explains ambiguity, narrows with nth, and finds firstUnique", () => {
		expect(describeAmbiguity({ ...TEXT, matches: 5 })).toMatch(/matches 5 elements/i);
		expect(describeAmbiguity({ ...TEXT, matches: 0 })).toMatch(/does not match anything/i);
		expect(describeAmbiguity({ ...TEXT, matches: 1 })).toBeUndefined();
		expect(describeAmbiguity(TEXT)).toBeUndefined();

		const narrowed = disambiguate({ ...TEXT, matches: 5 }, 2);
		expect(narrowed.target).toEqual({ text: "values.yaml", nth: 2 });
		expect(narrowed.matches).toBe(1);
		expect(narrowed.label).toContain("match 3");

		const candidates = [
			{ ...TEXT, matches: 5 },
			{ ...NAV_LINK, matches: 1 },
		];
		expect(firstUnique(candidates)?.label).toBe(NAV_LINK.label);
		expect(firstUnique([{ ...TEXT, matches: 5 }])).toBeUndefined();
	});
});

describe("locators", () => {
	it("resolves all supported strategies in priority order", () => {
		const page = createMockPage();

		resolveLocator(page, { testId: "run-pipeline", css: "#fallback" });
		expect(page.getByTestId).toHaveBeenCalledWith("run-pipeline");
		expect(page.locator).not.toHaveBeenCalled();

		resolveLocator(page, { css: "[data-testid='run']" });
		expect(page.locator).toHaveBeenCalledWith("[data-testid='run']");

		resolveLocator(page, { label: "Username", exact: false });
		expect(page.getByLabel).toHaveBeenCalledWith("Username", { exact: false });

		resolveLocator(page, { placeholder: "Search...", exact: true });
		expect(page.getByPlaceholder).toHaveBeenCalledWith("Search...", { exact: true });

		resolveLocator(page, { role: "button", name: "Run", exact: true });
		expect(page.getByRole).toHaveBeenCalledWith("button", { name: "Run", exact: true });

		resolveLocator(page, { role: "button" });
		expect(page.getByRole).toHaveBeenCalledWith("button");

		resolveLocator(page, { text: "Pipelines", exact: true });
		expect(page.getByText).toHaveBeenCalledWith("Pipelines", { exact: true });

		resolveLocator(page, { name: "Exact Name" });
		expect(page.getByText).toHaveBeenCalledWith("Exact Name");
	});

	it("throws LocatorResolutionError when no strategy is provided", () => {
		const page = createMockPage();
		expect(() => resolveLocator(page, {})).toThrow(LocatorResolutionError);
	});

	it("applies nth over first and chains frameSelectors", () => {
		const page = createMockPage();
		const locator = resolveLocator(page, {
			role: "button",
			name: "Run",
			first: true,
			nth: 2,
		}) as MockLocator;
		expect(locator.nth).toHaveBeenCalledWith(2);
		expect(locator.first).not.toHaveBeenCalled();

		const firstOnly = resolveLocator(page, { text: "Item", first: true }) as MockLocator;
		expect(firstOnly.first).toHaveBeenCalled();

		resolveLocator(page, {
			frameSelectors: ["iframe#outer", "iframe.inner"],
			testId: "inside-frame",
		});
		expect(page.frameLocator).toHaveBeenCalledWith("iframe#outer");
		const outerFrame = page.frameLocator.mock.results[0].value as MockRoot;
		expect(outerFrame.frameLocator).toHaveBeenCalledWith("iframe.inner");
		const innerFrame = outerFrame.frameLocator.mock.results[0].value as MockRoot;
		expect(innerFrame.getByTestId).toHaveBeenCalledWith("inside-frame");
	});

	it("resolves fallbacks and validates target counts", async () => {
		const page = createMockPage();
		const outerFrame = page.frameLocator("iframe#app") as MockRoot;
		page.frameLocator.mockReturnValue(outerFrame);

		const primary = outerFrame.getByTestId("missing") as MockLocator;
		primary.count.mockResolvedValue(0);
		outerFrame.getByTestId.mockReturnValue(primary);

		const fallback = outerFrame.getByText("Save") as MockLocator;
		fallback.count.mockResolvedValue(2);
		outerFrame.getByText.mockReturnValue(fallback);

		const resolved = await resolveLocatorWithFallback(page, {
			frameSelectors: ["iframe#app"],
			testId: "missing",
			fallbacks: [{ text: "Save" }],
		});
		expect(outerFrame.getByText).toHaveBeenCalledWith("Save");
		expect(resolved).toBe(fallback);

		await expect(
			validateTarget(page, {
				frameSelectors: ["iframe#app"],
				testId: "missing",
				fallbacks: [{ text: "Save" }],
			}),
		).resolves.toEqual({ missing: false, ambiguous: true, count: 2 });

		await expect(countMatches(page, {})).resolves.toBe(0);
	});
});

describe("elementPicker", () => {
	it("records typed value before Tab key and restores modes after navigation", async () => {
		const sandbox = createPickerSandbox();
		sandbox.setRecordMode(true);

		const input = sandbox.makeInput({
			tagName: "input",
			id: "search",
			attributes: { type: "text" },
		}) as { value: string };

		sandbox.dispatch("focusin", { target: input });
		input.value = "clusters";
		sandbox.dispatch("input", { target: input });
		sandbox.dispatch("keydown", { key: "Tab", target: input });

		expect(sandbox.events.map((event) => event.kind)).toEqual(["type", "press"]);
		expect(sandbox.events[0]).toMatchObject({ value: "clusters" });
		expect(sandbox.events[1]).toMatchObject({ key: "Tab" });

		const navSandbox = createPickerSandbox({ pickMode: false, recordMode: true });
		await new Promise((resolve) => setImmediate(resolve));

		navSandbox.dispatch("click", {
			target: navSandbox.makeElement({
				tagName: "button",
				attributes: { "data-testid": "sign-in" },
				textContent: "Sign in",
			}),
		});
		expect(navSandbox.events).toHaveLength(1);
		expect(navSandbox.events[0]).toMatchObject({ kind: "click" });
	});

	it("treats transient navigation errors as no-ops while propagating real errors", async () => {
		const transientPage = {
			evaluate: async () => {
				throw new Error("page.evaluate: Execution context was destroyed");
			},
		} as unknown as Page;

		await expect(setPageRecordMode(transientPage, true)).resolves.toBeUndefined();
		await expect(setPagePickMode(transientPage, true)).resolves.toBeUndefined();

		const brokenPage = {
			evaluate: async () => {
				throw new Error("ReferenceError: boom is not defined");
			},
		} as unknown as Page;

		await expect(setPageRecordMode(brokenPage, true)).rejects.toThrow(/boom/);
	});
});

describe("playwrightErrors", () => {
	it("classifies transient page errors accurately", () => {
		expect(isTransientPageError(new Error("Execution context was destroyed"))).toBe(true);
		expect(isTransientPageError(new Error("Target closed"))).toBe(true);
		expect(isTransientPageError(new Error("Target crashed"))).toBe(true);
		expect(isTransientPageError(new Error("Page has been closed"))).toBe(true);
		expect(isTransientPageError(new Error("Cannot find context with specified id"))).toBe(true);
		expect(isTransientPageError(new Error("frame was detached"))).toBe(true);
		expect(isTransientPageError(new Error("locator resolved to 3 elements"))).toBe(false);
	});

	it("formats missing executable and launch prefix errors for the UI", () => {
		expect(
			formatPlaywrightError(
				new Error("browserType.launch: Executable doesn't exist at /path/to/chrome"),
			),
		).toMatch(/Playwright Chromium is not installed/i);
		expect(formatPlaywrightError(new Error("Please run playwright install"))).toMatch(
			/Playwright Chromium is not installed/i,
		);
		expect(
			formatPlaywrightError(new Error("browserType.launch: Failed to launch\nstack line")),
		).toBe("Failed to launch");
		expect(formatPlaywrightError(new Error("electron.launch: App crashed\ndetails"))).toBe(
			"App crashed",
		);
	});
});

describe("playwrightManager", () => {
	const tempDirs: string[] = [];

	afterEach(() => {
		for (const dir of tempDirs.splice(0)) {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("derives the managed browsers directory from USER_DATA_PATH", () => {
		expect(getPlaywrightBrowsersDir()).toBe(path.join(mockUserDataDir, "playwright-browsers"));
	});

	it("reports uninstalled status in an empty browsers directory", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "recordly-pw-empty-"));
		tempDirs.push(tempDir);

		const status = await getPlaywrightStatus(tempDir);
		expect(status.installed).toBe(false);
		expect(status.browsersDir).toBe(tempDir);
		expect(status.chromiumExecutablePath).toBeNull();
		expect(status.expectedChromiumExecutablePath).toBeTruthy();
		expect(status.expectedChromiumExecutablePath?.startsWith(tempDir)).toBe(true);
		expect(status.chromiumRevision).toBeTruthy();
		expect(status.chromiumVersion).toBeTruthy();
		expect(Array.isArray(status.systemBrowsers)).toBe(true);
		expect(status.source).toBe(status.preferredSystemBrowser ? "system" : "none");

		if (!status.preferredSystemBrowser) {
			await expect(
				resolveChromiumExecutablePath({ browsersDir: tempDir }),
			).resolves.toBeNull();
		}
		await expect(
			resolveChromiumExecutablePath({ browsersDir: tempDir, allowSystemFallback: false }),
		).resolves.toBeNull();
	});

	it("detects an installed Playwright Chromium executable in the managed directory", async () => {
		const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "recordly-pw-installed-"));
		tempDirs.push(tempDir);

		const initialStatus = await getPlaywrightStatus(tempDir);
		const expectedPath = initialStatus.expectedChromiumExecutablePath;
		expect(expectedPath).toBeTruthy();
		if (!expectedPath) return;

		fs.mkdirSync(path.dirname(expectedPath), { recursive: true });
		fs.writeFileSync(expectedPath, "#!/bin/sh\nexit 0\n");
		if (process.platform !== "win32") {
			fs.chmodSync(expectedPath, 0o755);
		}

		const status = await getPlaywrightStatus(tempDir);
		expect(status.installed).toBe(true);
		expect(status.chromiumExecutablePath).toBe(expectedPath);
		expect(status.resolvedExecutablePath).toBe(expectedPath);
		expect(status.source).toBe("playwright");
		await expect(resolveChromiumExecutablePath({ browsersDir: tempDir })).resolves.toBe(
			expectedPath,
		);
	});

	it("parses Playwright CLI download progress lines", () => {
		expect(
			parsePlaywrightInstallProgress(
				"Downloading Chrome for Testing 153.0.8010.12 (playwright chromium v1243) from https://cdn.playwright.dev/...",
			),
		).toMatchObject({ phase: "downloading", percent: 0 });

		expect(
			parsePlaywrightInstallProgress(
				"|■■■■■■■■■■■■■■■■                                                                |  20% of 150.2 MiB",
			),
		).toEqual({
			phase: "downloading",
			percent: 20,
			message: "Downloading Chromium (20% of 150.2 MiB)",
			downloadedText: "150.2 MiB",
		});

		expect(
			parsePlaywrightInstallProgress(
				"Chrome for Testing 153.0.8010.12 downloaded to /tmp/chromium-1243",
			),
		).toMatchObject({ phase: "installing", percent: 100 });
	});
});
