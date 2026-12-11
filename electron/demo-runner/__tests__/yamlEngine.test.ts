import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shellQuote, wrapCommandWithCwd } from "../cliCwd";
import {
	buildRunnableDemoConfig,
	createDemoProject,
	deleteDemoProject,
	exportDemoProjectToFolder,
	exportDemoProjectToZip,
	getDemoProjectsDirPath,
	importDemoProject,
	listDemoProjects,
	loadDemoProject,
	saveDemoProject,
} from "../demoProjectStore";
import { createLogger, type LogEntry } from "../logger";
import { formatDryRunSuccess, prepareDemo } from "../prepareDemo";
import { RuntimeContext } from "../runtimeContext";
import {
	AUTH_STAGE_NAME,
	DEFAULT_AUTH_PREAMBLE,
	type DemoConfig,
	validateDemoConfig,
} from "../schema";
import { applyStepPatch, buildCliStep, buildUiStep } from "../stepBuilder";
import {
	buildVariableContext,
	collectSecretValuesFromSteps,
	collectSecretVarNamesFromSteps,
	redactSecrets,
	redactValue,
	substituteDeep,
} from "../variables";
import { filterDemoByStage, loadDemoYaml, YamlLoadError } from "../yamlLoader";
import {
	parseDemoYaml,
	parseDemoYamlLoose,
	serializeDemo,
	YamlSerializeError,
} from "../yamlSerializer";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "recordly-demo-runner-"): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	vi.restoreAllMocks();
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			await fs.rm(dir, { recursive: true, force: true });
		}
	}
});

describe("schema validation", () => {
	it("validates a demo with stage narration, step narration, ui actions, and cli steps", () => {
		const config: DemoConfig = {
			name: "Product Walkthrough",
			narration: {
				text: "Welcome to the walkthrough.",
				voice: "af_heart",
				speed: 1.05,
			},
			settings: {
				defaultPause: 1.5,
				browser: {
					browser: "chromium",
					width: 1280,
					height: 720,
					highlights: true,
				},
				terminal: {
					cols: 100,
					rows: 30,
					commandEcho: "type",
				},
			},
			steps: [
				{
					type: "ui",
					action: "goto",
					url: "https://example.com",
					narration: {
						text: "Open the app",
						timing: "before_action",
						waitForCompletion: true,
					},
				},
				{
					type: "ui",
					action: "fill",
					target: { testId: "email-input", fallbacks: [{ label: "Email" }] },
					value: "user@example.com",
				},
				{
					type: "ui",
					action: "click",
					target: { role: "button", name: "Continue", first: true },
				},
				{
					type: "ui",
					action: "wait",
					condition: { type: "visible", target: { text: "Dashboard" }, timeout: 5000 },
				},
				{
					type: "cli",
					command: "echo hello",
					capture: { GREETING: { regex: "hello" } },
					highlights: [{ text: "hello", pause: 0.2 }],
				},
			],
		};

		const result = validateDemoConfig(config);
		expect(result.success).toBe(true);
		expect(result.errors).toEqual([]);
	});

	it("rejects semantic errors and unknown strict fields", () => {
		const missingTarget = validateDemoConfig({
			name: "Bad Click",
			steps: [{ type: "ui", action: "click" }],
		});
		expect(missingTarget.success).toBe(false);
		expect(missingTarget.errors[0]).toContain("requires a target");

		const bothDisambiguators = validateDemoConfig({
			name: "Bad Target",
			steps: [
				{
					type: "ui",
					action: "click",
					target: { text: "Save", first: true, nth: 0 },
				},
			],
		});
		expect(bothDisambiguators.success).toBe(false);
		expect(bothDisambiguators.errors[0]).toContain("cannot set both first and nth");

		const unknownField = validateDemoConfig({
			name: "Strict",
			steps: [{ type: "ui", action: "pause", pause: 1 }],
			unexpectedKey: true,
		});
		expect(unknownField.success).toBe(false);
	});
});

describe("yamlSerializer round-trip", () => {
	it("round-trips stage and step narration cleanly", () => {
		const input: DemoConfig = {
			name: "01-intro",
			requiresAuth: false,
			narration: {
				text: "In this stage we sign in and create a workspace.",
				voice: "af_bella",
				speed: 1.0,
			},
			steps: [
				buildUiStep({
					action: "goto",
					url: "https://app.example.com",
					narration: {
						text: "Navigate to the login page.",
						timing: "before_action",
					},
				}),
				buildCliStep({
					command: "npm run seed",
					cwd: "/tmp/project",
					narration: {
						text: "Seed sample data.",
						timing: "after_action",
						waitForCompletion: false,
					},
				}),
			],
		};

		const yamlText = serializeDemo(input);
		const parsed = parseDemoYaml(yamlText);
		expect(parsed).toEqual(input);
	});

	it("allows empty steps in parseDemoYamlLoose but rejects them in strict parseDemoYaml", () => {
		const draft: DemoConfig = {
			name: "Draft Stage",
			narration: { text: "Draft narration" },
			steps: [],
		};

		const yamlText = serializeDemo(draft, { strict: false });
		expect(parseDemoYamlLoose(yamlText)).toEqual(draft);
		expect(() => parseDemoYaml(yamlText)).toThrow(YamlSerializeError);
	});
});

describe("stepBuilder", () => {
	it("builds and patches UI and CLI steps while clearing explicitly undefined keys", () => {
		const ui = buildUiStep({
			action: "type",
			target: { label: "Username" },
			value: "alice",
			typeDelay: 50,
			clear: true,
		});

		const patchedUi = applyStepPatch(ui, {
			value: "bob",
			clear: undefined,
			narration: { text: "Type Bob" },
		});
		expect(patchedUi).toEqual({
			type: "ui",
			action: "type",
			target: { label: "Username" },
			value: "bob",
			typeDelay: 50,
			narration: { text: "Type Bob" },
		});

		const cli = buildCliStep({
			command: "ls -la",
			cwd: "/tmp",
			allowFailure: true,
		});
		const patchedCli = applyStepPatch(cli, {
			command: "pwd",
			allowFailure: undefined,
		});
		expect(patchedCli).toEqual({
			type: "cli",
			command: "pwd",
			cwd: "/tmp",
		});
	});
});

describe("yamlLoader includes and _auth filtering", () => {
	it("loads includes, skips _auth in full run, prepends _auth when requiresAuth is true, and preserves stage narration", async () => {
		const dir = await makeTempDir();
		await fs.mkdir(path.join(dir, "stages"), { recursive: true });

		const manifestPath = path.join(dir, "demo.yaml");
		await fs.writeFile(
			manifestPath,
			serializeDemo({
				name: "Multi Stage Demo",
				defaults: { BASE_URL: "https://demo.local" },
				settings: {
					auth: { preamble: DEFAULT_AUTH_PREAMBLE },
				},
				includes: [
					`stages/${AUTH_STAGE_NAME}.yaml`,
					"stages/01-login.yaml",
					"stages/02-dashboard.yaml",
				],
			}),
			"utf8",
		);

		await fs.writeFile(
			path.join(dir, "stages", `${AUTH_STAGE_NAME}.yaml`),
			serializeDemo({
				name: AUTH_STAGE_NAME,
				requiresAuth: false,
				narration: { text: "Auth preamble narration" },
				steps: [{ type: "ui", action: "goto", url: "${BASE_URL}/login" }],
			}),
			"utf8",
		);

		await fs.writeFile(
			path.join(dir, "stages", "01-login.yaml"),
			serializeDemo({
				name: "01-login",
				requiresAuth: false,
				narration: { text: "Opening login screen", voice: "af_heart" },
				steps: [{ type: "ui", action: "pause", pause: 1 }],
			}),
			"utf8",
		);

		await fs.writeFile(
			path.join(dir, "stages", "02-dashboard.yaml"),
			serializeDemo({
				name: "02-dashboard",
				requiresAuth: true,
				narration: { text: "Explore dashboard metrics", speed: 1.1 },
				steps: [
					{
						type: "ui",
						action: "click",
						target: { text: "Metrics" },
					},
				],
			}),
			"utf8",
		);

		const full = loadDemoYaml(manifestPath);
		expect(full.stages.map((s) => s.stageName)).toEqual(["01-login", "02-dashboard"]);
		expect(full.steps).toHaveLength(2);
		expect(full.stages[0].narration).toEqual({
			text: "Opening login screen",
			voice: "af_heart",
		});
		expect(full.stages[1].narration).toEqual({ text: "Explore dashboard metrics", speed: 1.1 });

		const stage1 = filterDemoByStage(full, "01-login");
		expect(stage1.stages.map((s) => s.stageName)).toEqual(["01-login"]);
		expect(stage1.steps).toHaveLength(1);
		expect(stage1.narration).toEqual({ text: "Opening login screen", voice: "af_heart" });

		const stage2 = filterDemoByStage(full, "stages/02-dashboard.yaml");
		expect(stage2.stages.map((s) => s.stageName)).toEqual([AUTH_STAGE_NAME, "02-dashboard"]);
		expect(stage2.steps).toHaveLength(2);
		expect(stage2.stages[0].narration).toEqual({ text: "Auth preamble narration" });
		expect(stage2.stages[1].narration).toEqual({
			text: "Explore dashboard metrics",
			speed: 1.1,
		});

		expect(() => filterDemoByStage(full, "missing-stage")).toThrow(YamlLoadError);
	});
});

describe("variables, runtimeContext, logger, and prepareDemo", () => {
	it("resolves defaults < runtime < env < cliVars and redacts secrets in logs", () => {
		const steps = [
			buildUiStep({
				action: "fill",
				target: { label: "Password" },
				value: "${USER_PASS}",
				secret: true,
			}),
			buildUiStep({
				action: "type",
				target: { label: "Pin" },
				value: "9876",
				secret: true,
			}),
		];

		const secretVars = collectSecretVarNamesFromSteps(steps);
		const secretValues = collectSecretValuesFromSteps(steps);
		expect([...secretVars]).toEqual(["USER_PASS"]);
		expect([...secretValues]).toEqual(["9876"]);

		const ctx = buildVariableContext({
			defaults: { HOST: "default.local", TOKEN: "def", USER_PASS: "s3cr3t" },
			env: { HOST: "env.local", TOKEN: "env-tok" },
			cliVars: { HOST: "cli.local" },
			secretVars,
			secretValues,
		});

		const runtime = new RuntimeContext();
		runtime.set("TOKEN", "captured-tok", { secret: true });
		runtime.set("HOST", "runtime.local");
		const merged = runtime.mergeWith(ctx);

		expect(merged.values.HOST).toBe("cli.local");
		expect(merged.values.TOKEN).toBe("env-tok");
		expect(substituteDeep({ url: "https://${HOST}?p=${USER_PASS}" }, merged)).toEqual({
			url: "https://cli.local?p=s3cr3t",
		});

		expect(redactSecrets("pass=s3cr3t pin=9876 tok=captured-tok", merged)).toBe(
			"pass=*** pin=*** tok=***",
		);
		expect(redactValue("9876", merged)).toBe("***");

		const entries: LogEntry[] = [];
		const logger = createLogger(merged, {
			silent: true,
			onEntry: (entry) => entries.push(entry),
		});
		logger.info("Connecting with s3cr3t");
		logger.logValue("Pin", "9876");
		logger.success("Done with 9876");

		expect(entries.map((e) => [e.level, e.message])).toEqual([
			["info", "Connecting with ***"],
			["info", "Pin: ***"],
			["success", "Done with ***"],
		]);
	});

	it("extracts regex captures into RuntimeContext", () => {
		const runtime = new RuntimeContext();
		const captured = runtime.applyCaptures("Session ID: sess_42\n", {
			SESSION_ID: { regex: "Session ID: (\\S+)", secret: true },
		});
		expect(captured).toEqual({ SESSION_ID: "sess_42" });
		expect(runtime.get("SESSION_ID")).toBe("sess_42");
		expect(runtime.isSecret("SESSION_ID")).toBe(true);
	});

	it("prepares a demo, respects captured variables, and enforces strictVariables", async () => {
		const dir = await makeTempDir();
		const demoPath = path.join(dir, "demo.yaml");

		await fs.writeFile(
			demoPath,
			serializeDemo({
				name: "Prepare Test",
				defaults: { URL: "https://example.com" },
				settings: { strictVariables: true },
				steps: [
					{
						type: "cli",
						command: "echo token=abc",
						capture: { API_TOKEN: { regex: "token=(\\S+)" } },
					},
					{
						type: "ui",
						action: "goto",
						url: "${URL}?token=${API_TOKEN}&missing=${MISSING_VAR}",
					},
				],
			}),
			"utf8",
		);

		const strictFail = prepareDemo(demoPath, { vars: {}, env: {}, silent: true });
		expect(strictFail.ok).toBe(false);
		if (!strictFail.ok) {
			expect(strictFail.message).toBe("Unresolved variables: MISSING_VAR");
		}

		const strictPass = prepareDemo(demoPath, {
			vars: { MISSING_VAR: "ok" },
			env: {},
			silent: true,
		});
		expect(strictPass.ok).toBe(true);
		if (strictPass.ok) {
			expect(strictPass.demo.unresolvedVariables).toEqual([]);
			const summary = formatDryRunSuccess(strictPass.demo, demoPath);
			expect(summary[0]).toContain("2 step(s) validated");
		}
	});
});

describe("cliCwd", () => {
	it("quotes POSIX arguments safely and tracks pwd except for shell exec", () => {
		expect(shellQuote("/tmp/my 'demo' dir")).toBe("'/tmp/my '\\''demo'\\'' dir'");
		expect(wrapCommandWithCwd("ls -la", "/tmp/work dir", "/tmp/cwd.txt")).toBe(
			"cd '/tmp/work dir' || exit 1\nls -la\npwd > '/tmp/cwd.txt'",
		);
		expect(wrapCommandWithCwd("kubectl exec pod -- ls", "/tmp", "/tmp/cwd.txt")).toContain(
			"pwd > '/tmp/cwd.txt'",
		);
		expect(wrapCommandWithCwd("exec zsh", "/tmp", "/tmp/cwd.txt")).toBe(
			"cd '/tmp' && exec zsh",
		);
	});
});

describe("demoProjectStore", () => {
	it("resolves default DemoProjects directory under getRecordingsDirPath", async () => {
		const fakeRecordings = path.join(os.tmpdir(), "recordly-recordings-test");
		vi.doMock("../../ipc/utils", () => ({
			getRecordingsDirPath: vi.fn().mockResolvedValue(fakeRecordings),
		}));

		const resolved = await getDemoProjectsDirPath();
		expect(resolved).toBe(path.join(fakeRecordings, "DemoProjects"));
		vi.doUnmock("../../ipc/utils");
	});

	it("creates, lists, loads, updates atomically, and deletes demo projects", async () => {
		const rootDir = await makeTempDir("demo-projects-root-");

		const created = await createDemoProject(
			{
				name: "Checkout Flow",
				description: "Scripted checkout demo",
				defaults: { APP_URL: "http://localhost:3000" },
				replaySettings: {
					defaultPause: 1.2,
					browser: { browser: "chromium", width: 1440, height: 900 },
				},
				linkedRecordlyProjectPath: "/tmp/recordings/checkout.recordly",
				stages: [
					{
						name: AUTH_STAGE_NAME,
						requiresAuth: false,
						steps: [buildUiStep({ action: "goto", url: "${APP_URL}/login" })],
					},
					{
						name: "01-browse",
						title: "Browse Catalog",
						requiresAuth: false,
						narration: { text: "Browse products", voice: "af_heart", speed: 1 },
						steps: [buildUiStep({ action: "goto", url: "${APP_URL}/shop" })],
					},
					{
						name: "02-cart",
						requiresAuth: true,
						narration: { text: "Review cart" },
						steps: [buildUiStep({ action: "click", target: { testId: "cart-btn" } })],
					},
				],
			},
			rootDir,
		);

		expect(created.warnings).toEqual([]);
		expect(created.project.slug).toBe("checkout-flow");

		const listed = await listDemoProjects(rootDir);
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({
			id: created.project.id,
			name: "Checkout Flow",
			stageCount: 3,
			stepCount: 3,
			linkedRecordlyProjectPath: "/tmp/recordings/checkout.recordly",
		});

		const loaded = await loadDemoProject(created.project.projectDir);
		expect(loaded.stages.map((s) => s.name)).toEqual([AUTH_STAGE_NAME, "01-browse", "02-cart"]);
		expect(loaded.stages[1].narration).toEqual({
			text: "Browse products",
			voice: "af_heart",
			speed: 1,
		});
		expect(loaded.stages[2].requiresAuth).toBe(true);
		expect(loaded.linkedRecordlyProjectPath).toBe("/tmp/recordings/checkout.recordly");
		expect(loaded.replaySettings?.defaultPause).toBe(1.2);

		// Reorder stages, remove a stage, and save atomically.
		const reordered = {
			...loaded,
			stages: [loaded.stages[2], loaded.stages[0]],
		};
		const saved = await saveDemoProject(reordered);
		expect(saved.warnings).toEqual([]);

		// Orphaned stage YAML should be removed.
		await expect(
			fs.access(path.join(loaded.projectDir, "stages", "01-browse.yaml")),
		).rejects.toThrow();

		const reloaded = await loadDemoProject(loaded.projectDir);
		expect(reloaded.stages.map((s) => s.name)).toEqual(["02-cart", AUTH_STAGE_NAME]);

		// Verify runnable config respects requiresAuth & _auth preamble.
		const runnableStage = buildRunnableDemoConfig(reloaded, { stageName: "02-cart" });
		expect(runnableStage.steps).toHaveLength(2);
		const runnableFull = buildRunnableDemoConfig(reloaded);
		expect(runnableFull.steps).toHaveLength(1);

		await deleteDemoProject(loaded.projectDir);
		expect(await listDemoProjects(rootDir)).toEqual([]);
	});

	it("imports an existing demo.yaml folder and exports to folder and zip", async () => {
		const workspaceRoot = await makeTempDir("demo-workspace-");
		const externalDir = await makeTempDir("external-demo-");
		const exportFolder = await makeTempDir("export-folder-");
		const exportZipDir = await makeTempDir("export-zip-");

		await fs.mkdir(path.join(externalDir, "stages"), { recursive: true });
		await fs.writeFile(
			path.join(externalDir, "demo.yaml"),
			serializeDemo({
				name: "Imported CLI Demo",
				settings: { auth: { preamble: DEFAULT_AUTH_PREAMBLE } },
				includes: ["stages/01-setup.yaml"],
			}),
			"utf8",
		);
		await fs.writeFile(
			path.join(externalDir, "stages", "_auth.yaml"),
			serializeDemo({
				name: "_auth",
				requiresAuth: false,
				steps: [buildCliStep({ command: "echo auth" })],
			}),
			"utf8",
		);
		await fs.writeFile(
			path.join(externalDir, "stages", "01-setup.yaml"),
			serializeDemo({
				name: "01-setup",
				requiresAuth: true,
				narration: { text: "Run setup command", voice: "am_adam" },
				steps: [buildCliStep({ command: "npm test" })],
			}),
			"utf8",
		);

		const imported = await importDemoProject(path.join(externalDir, "demo.yaml"), {
			rootDir: workspaceRoot,
		});
		expect(imported.project.name).toBe("Imported CLI Demo");
		expect(imported.project.stages.map((s) => s.name)).toEqual(["01-setup", "_auth"]);
		expect(imported.project.stages[0].narration).toEqual({
			text: "Run setup command",
			voice: "am_adam",
		});

		const folderExport = await exportDemoProjectToFolder(imported.project, exportFolder);
		expect(folderExport.files.sort()).toEqual([
			"demo.yaml",
			"stages/01-setup.yaml",
			"stages/_auth.yaml",
		]);

		// Exported folder must load cleanly via loadDemoYaml.
		const loadedFromExport = loadDemoYaml(path.join(exportFolder, "demo.yaml"));
		expect(loadedFromExport.stages).toHaveLength(1);
		expect(loadedFromExport.stages[0].narration).toEqual({
			text: "Run setup command",
			voice: "am_adam",
		});

		const zipPath = path.join(exportZipDir, "imported-cli-demo.zip");
		await exportDemoProjectToZip(imported.project, zipPath);
		const zipBuffer = await fs.readFile(zipPath);
		// Standard ZIP local file header magic bytes PK\x03\x04
		expect(zipBuffer.subarray(0, 4).toString("binary")).toBe("PK\x03\x04");

		if (process.platform === "darwin" || process.platform === "linux") {
			const listing = execFileSync("unzip", ["-l", zipPath], { encoding: "utf8" });
			expect(listing).toContain("imported-cli-demo/demo.yaml");
			expect(listing).toContain("imported-cli-demo/stages/01-setup.yaml");
			expect(listing).toContain("imported-cli-demo/stages/_auth.yaml");
		}
	});
});
