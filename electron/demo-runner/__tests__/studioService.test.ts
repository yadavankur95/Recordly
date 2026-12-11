import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("electron", () => {
	const mockUserDataDir = path.join(os.tmpdir(), "recordly-studio-service-test-userdata");
	return {
		BrowserWindow: {
			getAllWindows: () => [],
		},
		dialog: {
			showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
			showSaveDialog: vi.fn(async () => ({ canceled: true })),
		},
		ipcMain: {
			handle: vi.fn(),
		},
		app: {
			isPackaged: false,
			getAppPath: () => mockUserDataDir,
			getPath: (name: string) => path.join(mockUserDataDir, name),
			setPath: () => undefined,
			once: () => undefined,
		},
	};
});

import { cleanupDemoStudio } from "../../ipc/register/demoRunner";
import { DemoStudioService, demoStudioService } from "../studioService";

describe("DemoStudioService lifecycle", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		vi.unstubAllGlobals();
	});

	it("returns null from cleanupDemoStudio when idle", () => {
		expect(demoStudioService.hasActiveWork()).toBe(false);
		expect(cleanupDemoStudio()).toBeNull();
	});

	it("aborts in-flight Ollama streams and clears listeners on dispose", async () => {
		const service = new DemoStudioService();
		const events: string[] = [];
		service.onEvent((event) => {
			events.push(event.type);
		});

		let observedAbort = false;
		vi.stubGlobal(
			"fetch",
			vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith("/api/tags")) {
					return new Response(
						JSON.stringify({
							models: [{ name: "llama3.2", capabilities: ["completion"] }],
						}),
						{ status: 200 },
					);
				}
				return new Promise<Response>((_resolve, reject) => {
					const signal = init?.signal;
					if (signal?.aborted) {
						observedAbort = true;
						reject(new DOMException("Aborted", "AbortError"));
						return;
					}
					signal?.addEventListener(
						"abort",
						() => {
							observedAbort = true;
							reject(new DOMException("Aborted", "AbortError"));
						},
						{ once: true },
					);
				});
			}),
		);

		const streamPromise = service.streamNarration({
			requestId: "req-dispose",
			steps: [{ description: "Click button", action: "click" }],
		});

		// Wait until fetch for /api/generate is active and registered.
		await new Promise((resolve) => setTimeout(resolve, 25));
		expect(service.hasActiveWork()).toBe(true);

		await service.dispose();
		const result = await streamPromise;

		expect(observedAbort).toBe(true);
		expect(result).toEqual({ requestId: "req-dispose", text: "", canceled: true });
		expect(service.hasActiveWork()).toBe(false);
		expect(events).toEqual([]);
	});
});
