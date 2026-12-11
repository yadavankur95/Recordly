import { BrowserWindow, dialog, type IpcMainInvokeEvent, ipcMain } from "electron";
import type {
	DemoStudioEvent,
	DemoStudioProject,
	DemoStudioSettings,
	DemoStudioStage,
	DemoStudioStep,
} from "../../../src/shared/demoStudioTypes";
import type { CreateDemoProjectInput } from "../../demo-runner/demoProjectStore";
import {
	type DemoStudioOllamaStreamRequest,
	type DemoStudioPreviewNarrationInput,
	type DemoStudioReplayOptions,
	type DemoStudioRunRequest,
	demoStudioService,
} from "../../demo-runner/studioService";
import { isTrustedRenderer } from "../../trustedRenderer";

let unsubscribeEvents: (() => void) | null = null;

function broadcastDemoEvent(event: DemoStudioEvent): void {
	for (const win of BrowserWindow.getAllWindows()) {
		if (win.isDestroyed() || win.webContents.isDestroyed()) continue;
		try {
			win.webContents.send("demo-runner:event", event);
		} catch (error) {
			console.warn("[demo-runner] Failed to deliver IPC event:", error);
		}
	}
}

export function registerDemoRunnerHandlers(): void {
	if (unsubscribeEvents) {
		unsubscribeEvents();
	}
	unsubscribeEvents = demoStudioService.onEvent(broadcastDemoEvent);

	const handle = <TArgs extends unknown[], TResult>(
		channel: string,
		listener: (event: IpcMainInvokeEvent, ...args: TArgs) => Promise<TResult> | TResult,
	) => {
		ipcMain.handle(channel, async (event, ...args) => {
			if (!isTrustedRenderer(event)) {
				return { success: false, error: "Untrusted renderer" };
			}
			try {
				return await listener(event, ...(args as TArgs));
			} catch (error) {
				return {
					success: false,
					error: error instanceof Error ? error.message : String(error),
				};
			}
		});
	};

	// Project CRUD & Stage YAML
	handle("demo-runner:list-projects", async () => {
		const projects = await demoStudioService.listDemoProjects();
		return { success: true, projects };
	});

	handle("demo-runner:create-project", async (_, input: CreateDemoProjectInput) => {
		const result = await demoStudioService.createDemoProject(input);
		return { success: true, ...result };
	});

	handle("demo-runner:load-project", async (_, projectDirOrManifestPath: string) => {
		const project = await demoStudioService.loadDemoProject(projectDirOrManifestPath);
		return { success: true, project };
	});

	handle("demo-runner:save-project", async (_, project: DemoStudioProject) => {
		const result = await demoStudioService.saveDemoProject(project);
		return { success: true, ...result };
	});

	handle("demo-runner:delete-project", async (_, projectDir: string) => {
		await demoStudioService.deleteDemoProject(projectDir);
		return { success: true };
	});

	handle(
		"demo-runner:import-project",
		async (
			_,
			sourceDirOrManifestPath: string,
			options?: { name?: string; linkedRecordlyProjectPath?: string },
		) => {
			const result = await demoStudioService.importDemoProject(
				sourceDirOrManifestPath,
				options,
			);
			return { success: true, ...result };
		},
	);

	handle(
		"demo-runner:export-folder",
		async (
			_,
			projectOrDir: string | DemoStudioProject,
			targetDir: string,
			options?: { includeMetadata?: boolean },
		) => {
			const result = await demoStudioService.exportDemoProjectToFolder(
				projectOrDir,
				targetDir,
				options,
			);
			return { success: true, ...result };
		},
	);

	handle(
		"demo-runner:export-zip",
		async (
			_,
			projectOrDir: string | DemoStudioProject,
			targetZipPath: string,
			options?: { includeMetadata?: boolean; rootFolderName?: string },
		) => {
			const result = await demoStudioService.exportDemoProjectToZip(
				projectOrDir,
				targetZipPath,
				options,
			);
			return { success: true, ...result };
		},
	);

	handle("demo-runner:serialize-stage-yaml", (_, stage: DemoStudioStage) => {
		const yaml = demoStudioService.serializeStageYaml(stage);
		return { success: true, yaml };
	});

	handle("demo-runner:parse-stage-yaml", (_, yamlSource: string) => {
		const stage = demoStudioService.parseStageYaml(yamlSource);
		return { success: true, stage };
	});

	// Native Dialogs
	handle("demo-runner:pick-import-folder", async () => {
		const result = await dialog.showOpenDialog({
			title: "Import Demo Folder or demo.yaml",
			properties:
				process.platform === "darwin" ? ["openDirectory", "openFile"] : ["openDirectory"],
			filters: [
				{ name: "Demo Manifest", extensions: ["yaml", "yml"] },
				{ name: "All Files", extensions: ["*"] },
			],
		});
		if (result.canceled || result.filePaths.length === 0) {
			return { success: false, canceled: true };
		}
		return { success: true, path: result.filePaths[0] };
	});

	handle("demo-runner:pick-electron-app", async () => {
		const result = await dialog.showOpenDialog({
			title: "Select Electron Application or Executable",
			properties: ["openFile"],
			filters: [
				{
					name: "Applications / Executables",
					extensions:
						process.platform === "darwin"
							? ["app", "*"]
							: process.platform === "win32"
								? ["exe", "cmd", "bat"]
								: ["*"],
				},
				{ name: "All Files", extensions: ["*"] },
			],
		});
		if (result.canceled || result.filePaths.length === 0) {
			return { success: false, canceled: true };
		}
		return { success: true, path: result.filePaths[0] };
	});

	handle("demo-runner:pick-export-folder", async () => {
		const result = await dialog.showOpenDialog({
			title: "Export Demo YAML Folder",
			properties: ["openDirectory", "createDirectory", "promptToCreate"],
		});
		if (result.canceled || result.filePaths.length === 0) {
			return { success: false, canceled: true };
		}
		return { success: true, path: result.filePaths[0] };
	});

	handle("demo-runner:pick-export-zip", async (_, defaultName?: string) => {
		const safeName = (defaultName?.trim() || "demo-project").replace(/\.zip$/i, "");
		const result = await dialog.showSaveDialog({
			title: "Export Demo ZIP",
			defaultPath: `${safeName}.zip`,
			filters: [{ name: "ZIP Archive", extensions: ["zip"] }],
			properties: ["createDirectory", "showOverwriteConfirmation"],
		});
		if (result.canceled || !result.filePath) {
			return { success: false, canceled: true };
		}
		return { success: true, path: result.filePath };
	});

	// Interactive CaptureSession
	handle(
		"demo-runner:session-launch",
		async (_, config?: { url?: string; browserSettings?: DemoStudioSettings["browser"] }) => {
			const state = await demoStudioService.launchSession(config);
			return { success: true, state };
		},
	);

	handle("demo-runner:session-close", async () => {
		const state = await demoStudioService.closeSession();
		return { success: true, state };
	});

	handle("demo-runner:session-state", () => {
		const state = demoStudioService.getSessionState();
		return { success: true, state };
	});

	handle(
		"demo-runner:session-set-mode",
		async (_, modes: { pickMode?: boolean; recordMode?: boolean }) => {
			const state = await demoStudioService.setSessionMode(modes);
			return { success: true, state };
		},
	);

	handle("demo-runner:session-goto", async (_, url: string) => {
		const state = await demoStudioService.gotoUrl(url);
		return { success: true, state };
	});

	handle(
		"demo-runner:replay-step",
		async (_, step: DemoStudioStep, options?: DemoStudioReplayOptions) => {
			const state = await demoStudioService.replayStep(step, options);
			return { success: true, state };
		},
	);

	handle(
		"demo-runner:replay-stage",
		async (_, steps: DemoStudioStep[], options?: DemoStudioReplayOptions) => {
			const state = await demoStudioService.replayStage(steps, options);
			return { success: true, state };
		},
	);

	// Background Run & Cancellation
	handle("demo-runner:run-project", async (_, request: DemoStudioRunRequest) => {
		const result = await demoStudioService.runDemoProject(request);
		return { success: true, ...result };
	});

	handle("demo-runner:cancel-run", (_, runId?: string) => {
		const canceled = demoStudioService.cancelRun(runId);
		return { success: true, canceled };
	});

	// Playwright Management
	handle("demo-runner:playwright-status", async () => {
		const status = await demoStudioService.getPlaywrightStatus();
		return { success: true, status };
	});

	handle("demo-runner:playwright-install", async () => {
		const status = await demoStudioService.installPlaywrightChromium();
		return { success: true, status };
	});

	// Kokoro TTS
	handle("demo-runner:kokoro-status", () => {
		const status = demoStudioService.getKokoroStatus();
		return { success: true, status };
	});

	handle("demo-runner:kokoro-setup", async () => {
		const status = await demoStudioService.ensureKokoroSetup();
		return { success: true, status };
	});

	handle("demo-runner:preview-narration", async (_, input: DemoStudioPreviewNarrationInput) => {
		const result = await demoStudioService.previewNarration(input);
		return { success: true, ...result };
	});

	// Ollama AI Narration
	handle("demo-runner:ollama-status", async (_, baseUrl?: string, requestedModel?: string) => {
		const status = await demoStudioService.getOllamaStatus(baseUrl, requestedModel);
		return { success: true, status };
	});

	handle("demo-runner:ollama-stream", async (_, request: DemoStudioOllamaStreamRequest) => {
		const result = await demoStudioService.streamNarration(request);
		return { success: true, ...result };
	});

	handle("demo-runner:ollama-cancel", (_, requestId?: string) => {
		const canceled = demoStudioService.cancelOllamaStream(requestId);
		return { success: true, canceled };
	});
}

export function cleanupDemoStudio(): Promise<void> | null {
	if (unsubscribeEvents) {
		unsubscribeEvents();
		unsubscribeEvents = null;
	}
	if (!demoStudioService.hasActiveWork()) {
		return null;
	}
	return demoStudioService.dispose();
}
