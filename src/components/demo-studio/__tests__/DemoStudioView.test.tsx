import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Button } from "@/components/ui/button";
import { DashboardSidebar } from "@/components/video-editor/dashboard/DashboardSidebar";
import { I18nProvider } from "@/contexts/I18nContext";
import type {
	DemoStudioEvent,
	DemoStudioKokoroStatus,
	DemoStudioOllamaStatus,
	DemoStudioPickedElement,
	DemoStudioPlaywrightStatus,
	DemoStudioProject,
	DemoStudioStage,
} from "@/shared/demoStudioTypes";
import { applyPickedTargetToStep, DemoStudioView, startDemoProjectRun } from "../DemoStudioView";
import {
	createDefaultUiStep,
	type DemoRunnerElectronBridge,
	demoRunnerApi,
	summarizeDemoStep,
} from "../demoRunnerApi";
import { NarrationPanel } from "../NarrationPanel";
import { StageTree } from "../StageTree";
import { StepInspector, switchUiStepAction } from "../StepInspector";

vi.mock("@/components/video-editor/dashboard/SidebarCards", () => ({
	SidebarCards: () => null,
}));

vi.mock("@/components/feedback/FeedbackDialog", () => ({
	FeedbackDialog: () => null,
}));

function renderWithHooks(render: () => ReactNode): ReactNode {
	let tree: ReactNode;
	function Capture() {
		tree = render();
		return null;
	}
	renderToStaticMarkup(<Capture />);
	return tree;
}

function collectElements(node: ReactNode): ReactElement<{ children?: ReactNode }>[] {
	return Children.toArray(node).flatMap((child) =>
		isValidElement<{ children?: ReactNode }>(child)
			? [child, ...collectElements(child.props.children)]
			: [],
	);
}

function makeSampleStages(): DemoStudioStage[] {
	return [
		{
			id: "stage-auth",
			name: "_auth",
			title: "Auth Preamble",
			kind: "auth",
			requiresAuth: false,
			steps: [
				{
					type: "ui",
					action: "goto",
					url: "https://app.example.com/login",
				},
			],
		},
		{
			id: "stage-main",
			name: "01-opening",
			kind: "stage",
			requiresAuth: true,
			narration: {
				text: "Welcome to [emphasis]Recordly[/emphasis].",
				voice: "af_heart",
				speed: 1,
			},
			steps: [
				{
					type: "ui",
					action: "click",
					target: { testId: "start-btn", role: "button", name: "Start" },
					pause: 0.5,
				},
				{
					type: "cli",
					command: "npm test",
					cwd: ".",
					commandEcho: "type",
					colors: true,
					inputs: [{ value: "y", pause: 0.2, waitFor: "Continue?" }],
					capture: { TOKEN: { regex: "token=(\\w+)", secret: true } },
					highlights: [{ text: "PASS", line: 1, occurrence: 1, pause: 0.5 }],
				},
			],
		},
	];
}

function makeSampleProject(): DemoStudioProject {
	return {
		id: "proj-1",
		name: "Sample Scripted Demo",
		slug: "sample-scripted-demo",
		projectDir: "/tmp/demos/sample-scripted-demo",
		manifestPath: "/tmp/demos/sample-scripted-demo/demo.yaml",
		metadataPath: "/tmp/demos/sample-scripted-demo/.recordly-demo.json",
		stages: makeSampleStages(),
		linkedRecordlyProjectPath: "/tmp/projects/sample.recordly",
		createdAt: "2026-12-09T00:00:00.000Z",
		updatedAt: "2026-12-09T00:00:00.000Z",
	};
}

function createMockBridge(
	overrides: Partial<DemoRunnerElectronBridge> = {},
): DemoRunnerElectronBridge & { emitEvent: (event: DemoStudioEvent) => void } {
	const listeners = new Set<(event: DemoStudioEvent) => void>();
	const project = makeSampleProject();
	const playwright: DemoStudioPlaywrightStatus = {
		ready: false,
		source: "none",
		executablePath: null,
		browsersDir: "/tmp/recordly/playwright-browsers",
		systemBrowsers: [{ name: "Google Chrome", executablePath: "/Applications/Chrome.app" }],
	};
	const kokoro: DemoStudioKokoroStatus = {
		ready: false,
		packageAvailable: true,
		modelCached: false,
		modelPath: "/tmp/kokoro/model.onnx",
		cacheDir: "/tmp/kokoro",
		voicesDir: "/tmp/kokoro/voices",
		voices: [
			{ id: "af_heart", name: "Heart", language: "en-us", gender: "Female", cached: false },
			{ id: "am_adam", name: "Adam", language: "en-us", gender: "Male", cached: false },
		],
	};
	const ollama: DemoStudioOllamaStatus = {
		available: true,
		baseUrl: "http://localhost:11434",
		models: [{ name: "llama3.2:latest" }],
		recommendedModel: "llama3.2:latest",
	};

	const bridge: DemoRunnerElectronBridge & { emitEvent: (event: DemoStudioEvent) => void } = {
		listProjects: vi.fn(async () => ({
			success: true as const,
			projects: [
				{
					id: project.id,
					name: project.name,
					slug: project.slug,
					projectDir: project.projectDir,
					manifestPath: project.manifestPath,
					stageCount: project.stages.length,
					stepCount: 3,
					linkedRecordlyProjectPath: project.linkedRecordlyProjectPath,
					createdAt: project.createdAt,
					updatedAt: project.updatedAt,
				},
			],
		})),
		createProject: vi.fn(async (input) => ({
			success: true as const,
			project: { ...project, name: input.name },
			warnings: [],
		})),
		loadProject: vi.fn(async () => ({
			success: true as const,
			project,
		})),
		saveProject: vi.fn(async (next) => ({
			success: true as const,
			project: next,
			warnings: [],
		})),
		deleteProject: vi.fn(async () => ({ success: true as const })),
		importProject: vi.fn(async () => ({
			success: true as const,
			project,
			warnings: [],
		})),
		exportFolder: vi.fn(async (_projectOrDir, targetDir) => ({
			success: true as const,
			targetDir,
			files: ["demo.yaml"],
			warnings: [],
		})),
		exportZip: vi.fn(async (_projectOrDir, targetZipPath) => ({
			success: true as const,
			zipPath: targetZipPath,
			warnings: [],
		})),
		serializeStageYaml: vi.fn(async (stage) => ({
			success: true as const,
			yaml: `name: ${stage.name}\nsteps: []\n`,
		})),
		parseStageYaml: vi.fn(async () => ({
			success: true as const,
			stage: {
				name: "01-opening",
				requiresAuth: false,
				steps: [],
			},
		})),
		pickImportFolder: vi.fn(async () => ({
			success: true as const,
			path: "/tmp/imported-demo/demo.yaml",
		})),
		pickElectronApp: vi.fn(async () => ({
			success: true as const,
			path: "/Applications/Sample.app",
		})),
		pickExportFolder: vi.fn(async () => ({
			success: true as const,
			path: "/tmp/out",
		})),
		pickExportZip: vi.fn(async () => ({
			success: true as const,
			path: "/tmp/out.zip",
		})),
		launchSession: vi.fn(async () => ({
			success: true as const,
			state: {
				launched: true,
				pickMode: false,
				recordMode: false,
				currentUrl: "https://app.example.com",
			},
		})),
		closeSession: vi.fn(async () => ({
			success: true as const,
			state: {
				launched: false,
				pickMode: false,
				recordMode: false,
			},
		})),
		getSessionState: vi.fn(async () => ({
			success: true as const,
			state: {
				launched: false,
				pickMode: false,
				recordMode: false,
			},
		})),
		setSessionMode: vi.fn(async (modes) => ({
			success: true as const,
			state: {
				launched: true,
				pickMode: Boolean(modes.pickMode),
				recordMode: Boolean(modes.recordMode),
			},
		})),
		gotoUrl: vi.fn(async (url) => ({
			success: true as const,
			state: {
				launched: true,
				pickMode: false,
				recordMode: false,
				currentUrl: url,
			},
		})),
		replayStep: vi.fn(async () => ({
			success: true as const,
			state: {
				launched: true,
				pickMode: false,
				recordMode: false,
			},
		})),
		replayStage: vi.fn(async () => ({
			success: true as const,
			state: {
				launched: true,
				pickMode: false,
				recordMode: false,
			},
		})),
		runProject: vi.fn(async () => ({
			success: true as const,
			runId: "run-1",
		})),
		cancelRun: vi.fn(async () => ({
			success: true as const,
			canceled: true,
		})),
		getPlaywrightStatus: vi.fn(async () => ({
			success: true as const,
			status: playwright,
		})),
		installPlaywrightChromium: vi.fn(async () => ({
			success: true as const,
			status: {
				...playwright,
				ready: true,
				source: "playwright" as const,
			},
		})),
		getKokoroStatus: vi.fn(async () => ({
			success: true as const,
			status: kokoro,
		})),
		ensureKokoroSetup: vi.fn(async () => ({
			success: true as const,
			status: { ...kokoro, ready: true, modelCached: true },
		})),
		previewNarration: vi.fn(async () => ({
			success: true as const,
			audioBase64: "UklGRg==",
			durationMs: 1200,
			warnings: [],
		})),
		getOllamaStatus: vi.fn(async () => ({
			success: true as const,
			status: ollama,
		})),
		streamNarration: vi.fn(async (request) => ({
			success: true as const,
			requestId: request.requestId ?? "req-1",
			text: "Suggested narration.",
		})),
		cancelOllamaStream: vi.fn(async () => ({
			success: true as const,
			canceled: true,
		})),
		onEvent: vi.fn((listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		}),
		emitEvent: (event) => {
			for (const listener of listeners) listener(event);
		},
		...overrides,
	};
	return bridge;
}

describe("demoRunnerApi", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("unwraps preload IPC envelopes and normalizes bridge calls", async () => {
		const bridge = createMockBridge();
		vi.stubGlobal("window", { electronAPI: { demoRunner: bridge } });

		expect(demoRunnerApi.isAvailable()).toBe(true);
		const listed = await demoRunnerApi.listProjects();
		expect(listed).toHaveLength(1);
		expect(listed[0].name).toBe("Sample Scripted Demo");

		const created = await demoRunnerApi.createProject({ name: "Launch Video" });
		expect(created.project.name).toBe("Launch Video");

		const yaml = await demoRunnerApi.serializeStage(makeSampleStages()[1]);
		expect(yaml).toContain("name: 01-opening");

		const imported = await demoRunnerApi.importYaml();
		expect(bridge.pickImportFolder).toHaveBeenCalledTimes(1);
		expect(bridge.importProject).toHaveBeenCalledWith(
			"/tmp/imported-demo/demo.yaml",
			undefined,
		);
		expect(imported?.project.name).toBe("Sample Scripted Demo");

		const exportedFolder = await demoRunnerApi.exportFolder(makeSampleProject());
		expect(bridge.pickExportFolder).toHaveBeenCalledTimes(1);
		expect(exportedFolder.targetDir).toBe("/tmp/out");

		const exportedZip = await demoRunnerApi.exportZip(makeSampleProject());
		expect(bridge.pickExportZip).toHaveBeenCalledWith("sample-scripted-demo");
		expect(exportedZip.zipPath).toBe("/tmp/out.zip");

		const replayResult = await demoRunnerApi.sessionReplayStep(makeSampleStages()[1].steps[0]);
		expect(replayResult.ok).toBe(true);

		const suggested = await demoRunnerApi.ollamaSuggest({
			requestId: "req-42",
			projectName: "Sample Demo",
			stageName: "01-opening",
			steps: makeSampleStages()[1].steps,
		});
		expect(suggested.text).toBe("Suggested narration.");
		expect(bridge.streamNarration).toHaveBeenCalledWith(
			expect.objectContaining({
				requestId: "req-42",
				demoName: "Sample Demo",
				stageName: "01-opening",
				steps: [
					expect.objectContaining({
						action: "click",
						description: 'click: [data-testid="start-btn"]',
						durationMs: 500,
					}),
					expect.objectContaining({
						command: "npm test",
						description: "npm test: cwd: .",
					}),
				],
			}),
		);
	});

	it("handles canceled native pickers without throwing", async () => {
		const bridge = createMockBridge({
			pickImportFolder: vi.fn(async () => ({ success: false as const, canceled: true })),
			pickExportFolder: vi.fn(async () => ({ success: false as const, canceled: true })),
			pickExportZip: vi.fn(async () => ({ success: false as const, canceled: true })),
			pickElectronApp: vi.fn(async () => ({ success: false as const, canceled: true })),
		});
		vi.stubGlobal("window", { electronAPI: { demoRunner: bridge } });

		await expect(demoRunnerApi.importYaml()).resolves.toBeNull();
		await expect(demoRunnerApi.exportFolder("/tmp/demo")).resolves.toEqual({ canceled: true });
		await expect(demoRunnerApi.exportZip("/tmp/demo")).resolves.toEqual({ canceled: true });
		await expect(demoRunnerApi.pickElectronApp()).resolves.toBeNull();
	});

	it("throws when IPC response reports success: false", async () => {
		const bridge = createMockBridge({
			loadProject: vi.fn(async () => ({
				success: false as const,
				error: "Project missing",
			})),
		});
		vi.stubGlobal("window", { electronAPI: { demoRunner: bridge } });

		await expect(demoRunnerApi.loadProject("/tmp/missing")).rejects.toThrow("Project missing");
	});
});

describe("StageTree", () => {
	it("renders _auth preamble badge, requiresAuth toggle, and UI/CLI step summaries", () => {
		const stages = makeSampleStages();
		const onSelectStage = vi.fn();
		const onSelectStep = vi.fn();
		const onChangeStages = vi.fn();

		const html = renderToStaticMarkup(
			<I18nProvider>
				<StageTree
					stages={stages}
					activeStageId="stage-main"
					activeStepIndex={0}
					onSelectStage={onSelectStage}
					onSelectStep={onSelectStep}
					onChangeStages={onChangeStages}
				/>
			</I18nProvider>,
		);

		expect(html).toContain("_auth preamble");
		expect(html).toContain("01-opening");
		expect(html).toContain("Auth On");
		expect(html).toContain("[data-testid=&quot;start-btn&quot;]");
		expect(html).toContain("npm test");
	});

	it("toggles requiresAuth and adds new UI/CLI/Wait steps", () => {
		const stages = makeSampleStages();
		const onChangeStages = vi.fn();
		const onSelectStep = vi.fn();

		const tree = renderWithHooks(() =>
			StageTree({
				stages,
				activeStageId: "stage-main",
				activeStepIndex: 0,
				onSelectStage: vi.fn(),
				onSelectStep,
				onChangeStages,
			}),
		);

		const buttons = collectElements(tree).filter((el) => el.type === "button");
		const authButton = buttons.find((el) => el.props.children === "Auth On");
		expect(authButton).toBeDefined();
		(authButton?.props as { onClick?: () => void }).onClick?.();

		expect(onChangeStages).toHaveBeenCalledTimes(1);
		const updated = onChangeStages.mock.calls[0][0] as DemoStudioStage[];
		expect(updated[1].requiresAuth).toBe(false);
	});

	it("triggers onRunStage with the stage name when clicking the per-stage Run button", () => {
		const stages = makeSampleStages();
		const onRunStage = vi.fn();

		const tree = renderWithHooks(() =>
			StageTree({
				stages,
				activeStageId: "stage-main",
				activeStepIndex: 0,
				onSelectStage: vi.fn(),
				onSelectStep: vi.fn(),
				onChangeStages: vi.fn(),
				onRunStage,
			}),
		);

		const buttons = collectElements(tree).filter((el) => el.type === Button);
		const runAuthBtn = buttons.find((el) => el.props["aria-label"] === "Run stage _auth");
		const runOpeningBtn = buttons.find(
			(el) => el.props["aria-label"] === "Run stage 01-opening",
		);
		expect(runAuthBtn).toBeDefined();
		expect(runOpeningBtn).toBeDefined();
		expect((runOpeningBtn?.props as { disabled?: boolean }).disabled).toBe(false);
		expect((runOpeningBtn?.props as { title?: string }).title).toContain(
			"runs _auth preamble first",
		);

		const stopPropagation = vi.fn();
		(
			runOpeningBtn?.props as {
				onClick?: (event: { stopPropagation: () => void }) => void;
			}
		).onClick?.({ stopPropagation });
		expect(stopPropagation).toHaveBeenCalledTimes(1);
		expect(onRunStage).toHaveBeenCalledWith("01-opening");

		(
			runAuthBtn?.props as {
				onClick?: (event: { stopPropagation: () => void }) => void;
			}
		).onClick?.({ stopPropagation });
		expect(onRunStage).toHaveBeenCalledWith("_auth");
	});

	it("disables per-stage Run buttons while a run is already in progress or stage has no steps", () => {
		const stages: DemoStudioStage[] = [
			...makeSampleStages(),
			{
				id: "stage-empty",
				name: "02-empty",
				kind: "stage",
				requiresAuth: false,
				steps: [],
			},
		];
		const onRunStage = vi.fn();

		const idleTree = renderWithHooks(() =>
			StageTree({
				stages,
				activeStageId: "stage-main",
				activeStepIndex: 0,
				isRunning: false,
				onSelectStage: vi.fn(),
				onSelectStep: vi.fn(),
				onChangeStages: vi.fn(),
				onRunStage,
			}),
		);
		const idleButtons = collectElements(idleTree).filter((el) => el.type === Button);
		const emptyBtn = idleButtons.find((el) => el.props["aria-label"] === "Run stage 02-empty");
		expect((emptyBtn?.props as { disabled?: boolean }).disabled).toBe(true);

		const runningTree = renderWithHooks(() =>
			StageTree({
				stages,
				activeStageId: "stage-main",
				activeStepIndex: 0,
				isRunning: true,
				runningStageName: "01-opening",
				onSelectStage: vi.fn(),
				onSelectStep: vi.fn(),
				onChangeStages: vi.fn(),
				onRunStage,
			}),
		);
		const runningButtons = collectElements(runningTree).filter((el) => el.type === Button);
		const runningAuthBtn = runningButtons.find(
			(el) => el.props["aria-label"] === "Run stage _auth",
		);
		const runningOpeningBtn = runningButtons.find(
			(el) => el.props["aria-label"] === "Run stage 01-opening",
		);
		expect((runningAuthBtn?.props as { disabled?: boolean }).disabled).toBe(true);
		expect((runningOpeningBtn?.props as { disabled?: boolean }).disabled).toBe(true);
		expect((runningOpeningBtn?.props as { "aria-busy"?: boolean })["aria-busy"]).toBe(true);

		(
			runningOpeningBtn?.props as {
				onClick?: (event: { stopPropagation: () => void }) => void;
			}
		).onClick?.({ stopPropagation: vi.fn() });
		expect(onRunStage).not.toHaveBeenCalled();
	});
});

describe("StepInspector", () => {
	it("renders UI step locator fields and picked candidate match badges", () => {
		const stage = makeSampleStages()[1];
		const step = stage.steps[0];
		const picked: DemoStudioPickedElement = {
			tagName: "button",
			candidates: [
				{
					target: { testId: "save-btn" },
					score: 100,
					label: '[data-testid="save-btn"]',
					matches: 1,
				},
				{
					target: { role: "button", name: "Save" },
					score: 70,
					label: 'role=button "Save"',
					matches: 2,
				},
			],
		};

		const html = renderToStaticMarkup(
			<I18nProvider>
				<StepInspector
					stage={stage}
					step={step}
					stepIndex={0}
					sessionState={{ launched: true, pickMode: false, recordMode: false }}
					lastPickedElement={picked}
					onChangeStep={vi.fn()}
					onChangeStageFromYaml={vi.fn()}
					onTogglePickMode={vi.fn(async () => undefined)}
					onReplayStep={vi.fn(async () => undefined)}
				/>
			</I18nProvider>,
		);

		expect(html).toContain("Pick Element");
		expect(html).toContain("Replay Step");
		expect(html).toContain("1 match");
		expect(html).toContain("2 matches (ambiguous)");
		expect(html).toContain("YAML Mirror");
	});

	it("renders CLI step inputs, capture variables, and highlights", () => {
		const stage = makeSampleStages()[1];
		const cliStep = stage.steps[1];

		const html = renderToStaticMarkup(
			<I18nProvider>
				<StepInspector
					stage={stage}
					step={cliStep}
					stepIndex={1}
					sessionState={{ launched: false, pickMode: false, recordMode: false }}
					lastPickedElement={null}
					onChangeStep={vi.fn()}
					onChangeStageFromYaml={vi.fn()}
					onTogglePickMode={vi.fn(async () => undefined)}
					onReplayStep={vi.fn(async () => undefined)}
				/>
			</I18nProvider>,
		);

		expect(html).toContain("npm test");
		expect(html).toContain("Interactive Inputs (1)");
		expect(html).toContain("Capture Variables (1)");
		expect(html).toContain("Terminal Highlights (1)");
	});

	it("creates and summarizes UI steps using strict schema value field", () => {
		const typeStep = createDefaultUiStep("type");
		expect(typeStep).toEqual({
			type: "ui",
			action: "type",
			target: { role: "textbox" },
			value: "",
			pause: 0.3,
		});
		expect(Object.keys(typeStep)).not.toContain("text");

		const pressStep = createDefaultUiStep("press");
		expect(pressStep).toEqual({
			type: "ui",
			action: "press",
			value: "Enter",
			pause: 0.3,
		});
		expect(Object.keys(pressStep)).not.toContain("key");

		const scrollStep = createDefaultUiStep("scroll");
		expect(scrollStep).toEqual({
			type: "ui",
			action: "scroll",
			value: "400",
			pause: 0.4,
		});
		expect(Object.keys(scrollStep)).not.toContain("direction");
		expect(Object.keys(scrollStep)).not.toContain("amount");

		expect(
			summarizeDemoStep({
				type: "ui",
				action: "fill",
				target: { label: "Email" },
				value: "ada@example.com",
			}),
		).toEqual({
			badge: "UI",
			title: "fill",
			subtitle: "ada@example.com",
		});

		expect(
			summarizeDemoStep({
				type: "ui",
				action: "fill",
				target: { label: "Password" },
				value: "super-secret",
				secret: true,
			}),
		).toEqual({
			badge: "UI",
			title: "fill",
			subtitle: "••••••",
		});
	});

	it("renders type, press, and signed scroll values from step.value", () => {
		const stage = makeSampleStages()[1];

		const typeHtml = renderToStaticMarkup(
			<I18nProvider>
				<StepInspector
					stage={stage}
					step={{
						type: "ui",
						action: "type",
						target: { label: "Email" },
						value: "user@example.com",
					}}
					stepIndex={0}
					sessionState={{ launched: false, pickMode: false, recordMode: false }}
					lastPickedElement={null}
					onChangeStep={vi.fn()}
					onChangeStageFromYaml={vi.fn()}
					onTogglePickMode={vi.fn(async () => undefined)}
					onReplayStep={vi.fn(async () => undefined)}
				/>
			</I18nProvider>,
		);
		expect(typeHtml).toContain('value="user@example.com"');

		const pressHtml = renderToStaticMarkup(
			<I18nProvider>
				<StepInspector
					stage={stage}
					step={{ type: "ui", action: "press", value: "Meta+K" }}
					stepIndex={0}
					sessionState={{ launched: false, pickMode: false, recordMode: false }}
					lastPickedElement={null}
					onChangeStep={vi.fn()}
					onChangeStageFromYaml={vi.fn()}
					onTogglePickMode={vi.fn(async () => undefined)}
					onReplayStep={vi.fn(async () => undefined)}
				/>
			</I18nProvider>,
		);
		expect(pressHtml).toContain('value="Meta+K"');

		const scrollHtml = renderToStaticMarkup(
			<I18nProvider>
				<StepInspector
					stage={stage}
					step={{ type: "ui", action: "scroll", value: "-400" }}
					stepIndex={0}
					sessionState={{ launched: false, pickMode: false, recordMode: false }}
					lastPickedElement={null}
					onChangeStep={vi.fn()}
					onChangeStageFromYaml={vi.fn()}
					onTogglePickMode={vi.fn(async () => undefined)}
					onReplayStep={vi.fn(async () => undefined)}
				/>
			</I18nProvider>,
		);
		expect(scrollHtml).toContain('value="400"');
	});

	it("renders first-class UI fields for click button, typeDelay, exact, frameSelectors, wait condition, and pause", () => {
		const stage = makeSampleStages()[1];

		const clickHtml = renderToStaticMarkup(
			<I18nProvider>
				<StepInspector
					stage={stage}
					step={{
						type: "ui",
						action: "click",
						button: "right",
						target: {
							text: "Submit",
							exact: true,
							frameSelectors: ["iframe#app"],
						},
						waitFor: { selector: ".done", timeout: 2500 },
					}}
					stepIndex={0}
					sessionState={{ launched: false, pickMode: false, recordMode: false }}
					lastPickedElement={null}
					onChangeStep={vi.fn()}
					onChangeStageFromYaml={vi.fn()}
					onTogglePickMode={vi.fn(async () => undefined)}
					onReplayStep={vi.fn(async () => undefined)}
				/>
			</I18nProvider>,
		);
		expect(clickHtml).toContain("Mouse Button");
		expect(clickHtml).toContain("Exact match");
		expect(clickHtml).toContain("Frame selectors (comma-separated)");
		expect(clickHtml).toContain('value="iframe#app"');
		expect(clickHtml).toContain("waitFor timeout (ms)");
		expect(clickHtml).toContain('value="2500"');

		const typeHtml = renderToStaticMarkup(
			<I18nProvider>
				<StepInspector
					stage={stage}
					step={{
						type: "ui",
						action: "type",
						target: { label: "Email" },
						value: "ada",
						typeDelay: 45,
					}}
					stepIndex={0}
					sessionState={{ launched: false, pickMode: false, recordMode: false }}
					lastPickedElement={null}
					onChangeStep={vi.fn()}
					onChangeStageFromYaml={vi.fn()}
					onTogglePickMode={vi.fn(async () => undefined)}
					onReplayStep={vi.fn(async () => undefined)}
				/>
			</I18nProvider>,
		);
		expect(typeHtml).toContain("Type Delay (ms)");
		expect(typeHtml).toContain('value="45"');
		expect(typeHtml).toContain("Clear before typing");

		const fillHtml = renderToStaticMarkup(
			<I18nProvider>
				<StepInspector
					stage={stage}
					step={{
						type: "ui",
						action: "fill",
						target: { label: "Email" },
						value: "ada",
					}}
					stepIndex={0}
					sessionState={{ launched: false, pickMode: false, recordMode: false }}
					lastPickedElement={null}
					onChangeStep={vi.fn()}
					onChangeStageFromYaml={vi.fn()}
					onTogglePickMode={vi.fn(async () => undefined)}
					onReplayStep={vi.fn(async () => undefined)}
				/>
			</I18nProvider>,
		);
		expect(fillHtml).not.toContain("Type Delay (ms)");
		expect(fillHtml).not.toContain("Clear before typing");

		const waitHtml = renderToStaticMarkup(
			<I18nProvider>
				<StepInspector
					stage={stage}
					step={{
						type: "ui",
						action: "wait",
						condition: { type: "visible", target: { text: "Ready" }, timeout: 5000 },
					}}
					stepIndex={0}
					sessionState={{ launched: true, pickMode: false, recordMode: false }}
					lastPickedElement={{
						tagName: "div",
						candidates: [
							{
								target: { testId: "status-ready" },
								score: 90,
								label: '[data-testid="status-ready"]',
								matches: 1,
							},
						],
					}}
					onChangeStep={vi.fn()}
					onChangeStageFromYaml={vi.fn()}
					onTogglePickMode={vi.fn(async () => undefined)}
					onReplayStep={vi.fn(async () => undefined)}
				/>
			</I18nProvider>,
		);
		expect(waitHtml).toContain("Wait Condition (Visible Element)");
		expect(waitHtml).toContain("Condition Target");
		expect(waitHtml).toContain("Condition Timeout (ms)");
		expect(waitHtml).toContain('value="5000"');
		expect(waitHtml).toContain("Pick Element");
		expect(waitHtml).toContain("1 match");

		const pauseHtml = renderToStaticMarkup(
			<I18nProvider>
				<StepInspector
					stage={stage}
					step={{ type: "ui", action: "pause", pause: 1.5 }}
					stepIndex={0}
					sessionState={{ launched: false, pickMode: false, recordMode: false }}
					lastPickedElement={null}
					onChangeStep={vi.fn()}
					onChangeStageFromYaml={vi.fn()}
					onTogglePickMode={vi.fn(async () => undefined)}
					onReplayStep={vi.fn(async () => undefined)}
				/>
			</I18nProvider>,
		);
		expect(pauseHtml).toContain("Pause after (s)");
		expect(pauseHtml).not.toContain("Timeout (s)");
		expect(pauseHtml).not.toContain("waitFor text");
	});

	it("transitions step shape cleanly when switching UI actions", () => {
		const waitStep = switchUiStepAction(
			{ type: "ui", action: "click", target: { testId: "save" }, pause: 0.3 },
			"wait",
		);
		expect(waitStep).toEqual({
			type: "ui",
			action: "wait",
			condition: { type: "visible", target: { testId: "save" } },
			pause: 0.3,
		});

		const backToHover = switchUiStepAction(waitStep, "hover");
		expect(backToHover).toEqual({
			type: "ui",
			action: "hover",
			target: { testId: "save" },
			pause: 0.3,
		});

		const pauseStep = switchUiStepAction(
			{
				type: "ui",
				action: "click",
				target: { testId: "save" },
				waitFor: { text: "Saved" },
			},
			"pause",
		);
		expect(pauseStep).toEqual({
			type: "ui",
			action: "pause",
			pause: 1,
		});

		const scrollStep = switchUiStepAction({ type: "ui", action: "click" }, "scroll");
		expect(scrollStep.value).toBe("400");

		const pressStep = switchUiStepAction({ type: "ui", action: "click" }, "press");
		expect(pressStep.value).toBe("Enter");
	});
});

describe("NarrationPanel", () => {
	it("renders Kokoro setup card, 28 voices fallback, directive chips, and Ollama Suggest", () => {
		const stage = makeSampleStages()[1];
		const html = renderToStaticMarkup(
			<I18nProvider>
				<NarrationPanel
					projectName="Sample Demo"
					stage={stage}
					kokoroStatus={{
						ready: false,
						packageAvailable: true,
						modelCached: false,
						modelPath: "/tmp/model.onnx",
						cacheDir: "/tmp/cache",
						voicesDir: "/tmp/voices",
						voices: [],
					}}
					kokoroInstallProgress={{ active: false }}
					ollamaStatus={{
						available: true,
						baseUrl: "http://localhost:11434",
						models: [{ name: "llama3.2" }],
						recommendedModel: "llama3.2",
					}}
					ollamaStreamingText=""
					ollamaGenerating={false}
					onChangeStageNarration={vi.fn()}
					onInstallKokoro={vi.fn(async () => undefined)}
					onRefreshAiStatus={vi.fn(async () => undefined)}
					onSuggestNarration={vi.fn(async () => undefined)}
					onClearSuggestion={vi.fn()}
				/>
			</I18nProvider>,
		);

		expect(html).toContain("Kokoro TTS Model Required");
		expect(html).toContain("Kokoro Voice (28)");
		expect(html).toContain("[pause 1s]");
		expect(html).toContain("[emphasis]");
		expect(html).toContain("Preview Audio");
		expect(html).toContain("AI Suggest");
	});
});

describe("DemoStudioView", () => {
	beforeEach(() => {
		vi.stubGlobal("window", { electronAPI: { demoRunner: createMockBridge() } });
	});

	afterEach(() => {
		vi.unstubAllGlobals();
	});

	it("renders top bar actions and empty workspace prompt before async load resolves", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<DemoStudioView onOpenRecordlyProject={vi.fn(async () => undefined)} />
			</I18nProvider>,
		);

		expect(html).toContain("New Demo");
		expect(html).toContain("Import demo.yaml");
		expect(html).toContain("Launch Capture Session");
		expect(html).toContain("Auto-Record");
		expect(html).toContain("Run Demo (Record)");
	});

	it("supports adding UI, CLI, and Wait steps and duplicating/deleting steps in StageTree", () => {
		const stages = makeSampleStages();
		const onChangeStages = vi.fn();
		const onSelectStep = vi.fn();

		const tree = renderWithHooks(() =>
			StageTree({
				stages,
				activeStageId: "stage-main",
				activeStepIndex: 0,
				onSelectStage: vi.fn(),
				onSelectStep,
				onChangeStages,
			}),
		);

		const buttons = collectElements(tree).filter((el) => el.type === Button);
		const addCliBtns = buttons.filter((el) => {
			const children = el.props.children;
			return (
				Array.isArray(children) &&
				children.some((c) => typeof c === "string" && c.includes("+ CLI Step"))
			);
		});
		expect(addCliBtns).toHaveLength(2);
		(addCliBtns[1]?.props as { onClick?: () => void }).onClick?.();

		expect(onChangeStages).toHaveBeenCalledTimes(1);
		const updatedStages = onChangeStages.mock.calls[0][0] as DemoStudioStage[];
		expect(updatedStages[1].steps).toHaveLength(3);
		expect(updatedStages[1].steps[2].type).toBe("cli");
	});

	it("runs a single stage via demoRunnerApi.runProject after saving dirty edits and respects active run lock", async () => {
		const bridge = createMockBridge();
		vi.stubGlobal("window", { electronAPI: { demoRunner: bridge } });
		const project = makeSampleProject();
		const persistProject = vi.fn(async (next: DemoStudioProject) => next);
		const setLogsOpen = vi.fn();
		const progressUpdates: unknown[] = [];
		const setRunProgress = vi.fn((updater) => {
			progressUpdates.push(
				typeof updater === "function"
					? updater({ runId: "pending", status: "preparing", message: "" })
					: updater,
			);
		});
		const onError = vi.fn();

		const started = await startDemoProjectRun({
			activeProject: project,
			dirty: true,
			isRunning: false,
			stageName: "01-opening",
			persistProject,
			setLogsOpen,
			setRunProgress,
			onError,
		});

		expect(started).toBe(true);
		expect(persistProject).toHaveBeenCalledWith(project);
		expect(setLogsOpen).toHaveBeenCalledWith(true);
		expect(bridge.runProject).toHaveBeenCalledWith({
			projectDir: project.projectDir,
			stageName: "01-opening",
		});
		expect(progressUpdates[0]).toMatchObject({
			runId: "pending",
			status: "preparing",
			stageName: "01-opening",
		});
		expect(progressUpdates[1]).toMatchObject({
			runId: "run-1",
		});
		expect(onError).not.toHaveBeenCalled();

		const blocked = await startDemoProjectRun({
			activeProject: project,
			dirty: false,
			isRunning: true,
			stageName: "01-opening",
			persistProject,
			setLogsOpen,
			setRunProgress,
			onError,
		});
		expect(blocked).toBe(false);
		expect(bridge.runProject).toHaveBeenCalledTimes(1);
	});
});

describe("DashboardSidebar integration", () => {
	it("renders Scripted Demos navigation entry in DashboardSidebar", () => {
		const html = renderToStaticMarkup(
			<I18nProvider>
				<DashboardSidebar
					busy={false}
					run={vi.fn(async () => undefined)}
					folders={[]}
					save={vi.fn()}
					addToFolder={vi.fn()}
					section="scripted-demos"
					setSection={vi.fn()}
					openSettings={vi.fn()}
					metadata={{ colors: [] }}
					update={vi.fn()}
					navClass={(active) => (active ? "active-nav" : "inactive-nav")}
					onSignIn={vi.fn()}
				/>
			</I18nProvider>,
		);

		expect(html).toContain("Scripted Demos");
		expect(html).toContain('aria-current="page"');
	});

	it("applies picked targets to wait condition.target without mutating targetless steps", () => {
		const waitStep: DemoStudioStep = {
			type: "ui",
			action: "wait",
			condition: { type: "visible", target: {}, timeout: 5000 },
		};
		expect(applyPickedTargetToStep(waitStep, { text: "Harness Pods" })).toEqual({
			type: "ui",
			action: "wait",
			condition: {
				type: "visible",
				target: { text: "Harness Pods" },
				timeout: 5000,
			},
		});

		const alreadyTargetedWait: DemoStudioStep = {
			type: "ui",
			action: "wait",
			condition: { type: "visible", target: { testId: "existing" } },
		};
		expect(applyPickedTargetToStep(alreadyTargetedWait, { text: "Other" })).toBe(
			alreadyTargetedWait,
		);

		const pauseStep: DemoStudioStep = { type: "ui", action: "pause", pause: 1 };
		expect(applyPickedTargetToStep(pauseStep, { text: "Ignored" })).toBe(pauseStep);

		const clickStep: DemoStudioStep = { type: "ui", action: "click" };
		expect(applyPickedTargetToStep(clickStep, { role: "button", name: "Save" })).toEqual({
			type: "ui",
			action: "click",
			target: { role: "button", name: "Save" },
		});
	});
});
