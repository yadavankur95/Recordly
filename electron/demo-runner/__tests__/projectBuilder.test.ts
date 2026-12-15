import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => {
	const mockRoot = path.join(os.tmpdir(), "recordly-project-builder-test");
	return {
		app: {
			isPackaged: false,
			getAppPath: () => mockRoot,
			getPath: (name: string) => path.join(mockRoot, name),
			setPath: () => undefined,
			once: () => undefined,
		},
	};
});

import type { CursorTelemetryPoint } from "../../../src/components/video-editor/types";
import { isRecordedCursorVisible } from "../../../src/components/video-editor/videoPlayback/cursorPosition";
import { DEFAULT_WALLPAPER_PATH } from "../../../src/lib/wallpapers";
import { isLoadableProjectData } from "../../ipc/project/manager";
import {
	alignNarrationsToNormalizedSegments,
	buildDemoCaptionCues,
	buildDemoZoomRegions,
	buildEditorProjectData,
	buildNormalizeFilterArgs,
	mergeSegmentCursorTelemetry,
	resolveSegmentTargetDurationSec,
} from "../projectBuilder";

describe("projectBuilder", () => {
	describe("mergeSegmentCursorTelemetry", () => {
		it("shifts browser timestamps, scales letterboxed coordinates, and toggles cursor visibility across terminal segments", () => {
			const merged = mergeSegmentCursorTelemetry([
				{
					id: "seg-browser-1",
					kind: "browser",
					startMs: 0,
					durationMs: 4000,
					sourceWidth: 1000,
					sourceHeight: 1000,
					targetWidth: 1920,
					targetHeight: 1080,
					cursorSamples: [
						{ timeMs: 500, cx: 0, cy: 0, interactionType: "move" },
						{
							timeMs: 1500,
							cx: 0.5,
							cy: 0.5,
							interactionType: "click",
							mouseButton: 1,
						},
					],
				},
				{
					id: "seg-terminal-1",
					kind: "terminal",
					startMs: 4000,
					durationMs: 3000,
				},
				{
					id: "seg-browser-2",
					kind: "browser",
					startMs: 7000,
					durationMs: 5000,
					sourceWidth: 1920,
					sourceHeight: 1080,
					targetWidth: 1920,
					targetHeight: 1080,
					cursorSamples: [
						{
							timeMs: 400,
							cx: 0.25,
							cy: 0.75,
							interactionType: "click",
							mouseButton: 1,
						},
						{
							timeMs: 600,
							cx: 0.25,
							cy: 0.75,
							interactionType: "mouseup",
							mouseButton: 1,
						},
					],
				},
			]);

			// Initial browser segment gets cursorVisible: true at segmentStartMs = 0 when later segments toggle visibility
			expect(merged[0]).toMatchObject({
				timeMs: 0,
				cy: 0,
				cursorVisible: true,
			});
			expect(merged[0].cx).toBeCloseTo(420 / 1920, 6);

			// 1000x1000 into 1920x1080: scale = 1.08, scaled width = 1080, offsetX = 420 => cx=0 maps to 420/1920 = 0.21875
			expect(merged[1]).toMatchObject({
				timeMs: 500,
				cy: 0,
				interactionType: "move",
			});
			expect(merged[1].cx).toBeCloseTo(420 / 1920, 6);

			expect(merged[2]).toMatchObject({
				timeMs: 1500,
				interactionType: "click",
				mouseButton: 1,
			});
			expect(merged[2].cx).toBeCloseTo(0.5, 6);
			expect(merged[2].cy).toBeCloseTo(0.5, 6);

			// Terminal segment hides cursor at segmentStartMs = 4000
			expect(merged[3]).toEqual({
				timeMs: 4000,
				cx: 0.5,
				cy: 0.5,
				cursorVisible: false,
			});

			// Next browser segment restores cursorVisible: true at segmentStartMs = 7000
			expect(merged[4]).toEqual({
				timeMs: 7000,
				cx: 0.25,
				cy: 0.75,
				cursorVisible: true,
			});

			expect(merged[5]).toMatchObject({
				timeMs: 7400,
				cx: 0.25,
				cy: 0.75,
				interactionType: "click",
			});

			const playbackSamples = merged as unknown as CursorTelemetryPoint[];
			expect(isRecordedCursorVisible(playbackSamples, 0)).toBe(true);
			expect(isRecordedCursorVisible(playbackSamples, 500)).toBe(true);
			expect(isRecordedCursorVisible(playbackSamples, 3999)).toBe(true);
			expect(isRecordedCursorVisible(playbackSamples, 4000)).toBe(false);
			expect(isRecordedCursorVisible(playbackSamples, 6999)).toBe(false);
			expect(isRecordedCursorVisible(playbackSamples, 7000)).toBe(true);
		});

		it("sets cursorVisible: true directly on a browser sample at segmentStartMs and handles empty browser samples", () => {
			const merged = mergeSegmentCursorTelemetry([
				{
					id: "term-1",
					kind: "terminal",
					startMs: 0,
					durationMs: 2000,
				},
				{
					id: "browser-at-zero",
					kind: "browser",
					startMs: 2000,
					durationMs: 2000,
					cursorSamples: [{ timeMs: 0, cx: 0.3, cy: 0.4, interactionType: "move" }],
				},
				{
					id: "term-2",
					kind: "terminal",
					startMs: 4000,
					durationMs: 1500,
				},
				{
					id: "browser-empty",
					kind: "browser",
					startMs: 5500,
					durationMs: 2000,
					cursorSamples: [],
				},
			]);

			expect(merged).toEqual([
				{ timeMs: 0, cx: 0.5, cy: 0.5, cursorVisible: false },
				{ timeMs: 2000, cx: 0.3, cy: 0.4, interactionType: "move", cursorVisible: true },
				{ timeMs: 4000, cx: 0.5, cy: 0.5, cursorVisible: false },
				{ timeMs: 5500, cx: 0.5, cy: 0.5, cursorVisible: true },
			]);
		});

		it("scales hover targetBounds and shifts/clamps hoverEndMs by segmentStartMs and durationMs", () => {
			const merged = mergeSegmentCursorTelemetry([
				{
					id: "seg-term-0",
					kind: "terminal",
					startMs: 0,
					durationMs: 2000,
				},
				{
					id: "seg-browser-1",
					kind: "browser",
					startMs: 2000,
					durationMs: 4000,
					sourceWidth: 1000,
					sourceHeight: 1000,
					targetWidth: 1920,
					targetHeight: 1080,
					cursorSamples: [
						{
							timeMs: 1000,
							cx: 0,
							cy: 0.5,
							interactionType: "hover",
							cursorType: "pointer",
							hoverEndMs: 2500,
							targetBounds: { cx: 0, cy: 0.5, width: 0.5, height: 0.25 },
						},
						{
							timeMs: 3000,
							cx: 0.5,
							cy: 0.5,
							interactionType: "hover",
							cursorType: "text",
							hoverEndMs: 6000,
							targetBounds: { cx: 0.5, cy: 0.5, width: 0.2, height: 0.1 },
						},
					],
				},
			]);

			// merged[1] is the cursorVisible: true transition inserted at segmentStartMs = 2000.
			expect(merged[1]).toMatchObject({
				timeMs: 2000,
				cursorVisible: true,
			});

			// 1000x1000 -> 1920x1080: scale = 1.08, offsetX = 420 => cx=0 maps to 420/1920 = 0.21875,
			// width=0.5 maps to (0.5*1000*1.08)/1920 = 0.28125, height=0.25 maps to (0.25*1000*1.08)/1080 = 0.25.
			expect(merged[2]).toMatchObject({
				timeMs: 3000,
				hoverEndMs: 4500,
				interactionType: "hover",
				cursorType: "pointer",
			});
			expect(merged[2].cx).toBeCloseTo(420 / 1920, 6);
			expect(merged[2].targetBounds?.cx).toBeCloseTo(420 / 1920, 6);
			expect(merged[2].targetBounds?.cy).toBeCloseTo(0.5, 6);
			expect(merged[2].targetBounds?.width).toBeCloseTo(0.28125, 6);
			expect(merged[2].targetBounds?.height).toBeCloseTo(0.25, 6);

			// Second hover's hoverEndMs (6000) clamps to segment durationMs (4000) -> 2000 + 4000 = 6000.
			expect(merged[3]).toMatchObject({
				timeMs: 5000,
				hoverEndMs: 6000,
				interactionType: "hover",
				cursorType: "text",
			});
		});
	});

	describe("buildDemoCaptionCues", () => {
		it("offsets segmentTimings relative to narration.startMs and falls back to full text", () => {
			const cues = buildDemoCaptionCues([
				{
					id: "nar-1",
					startMs: 1000,
					durationMs: 4000,
					audioPath: "/tmp/nar-1.wav",
					text: "Welcome to the demo. Let us get started.",
					segmentTimings: [
						{ text: "Welcome to the demo.", startMs: 0, endMs: 1800 },
						{ text: "Let us get started.", startMs: 1900, endMs: 3900 },
					],
				},
				{
					id: "nar-2",
					startMs: 6000,
					durationMs: 2500,
					audioPath: "/tmp/nar-2.wav",
					text: "Now run the CLI command.",
				},
			]);

			expect(cues).toEqual([
				{
					id: "nar-1-caption-1",
					startMs: 1000,
					endMs: 2800,
					text: "Welcome to the demo.",
				},
				{
					id: "nar-1-caption-2",
					startMs: 2900,
					endMs: 4900,
					text: "Let us get started.",
				},
				{
					id: "nar-2-caption-1",
					startMs: 6000,
					endMs: 8500,
					text: "Now run the CLI command.",
				},
			]);
		});
	});

	describe("buildDemoZoomRegions", () => {
		it("generates depth-2 source-space auto zoom regions clamped to browser clips and excludes terminal clips", () => {
			const segments = [
				{
					id: "seg-b1",
					kind: "browser" as const,
					videoPath: "/tmp/b1.mp4",
					durationMs: 6000,
					cursorSamples: [
						{
							timeMs: 1200,
							cx: 0.2,
							cy: 0.3,
							interactionType: "click" as const,
							mouseButton: 1 as const,
						},
						{
							timeMs: 1320,
							cx: 0.2,
							cy: 0.3,
							interactionType: "mouseup" as const,
							mouseButton: 1 as const,
						},
					],
				},
				{
					id: "seg-t1",
					kind: "terminal" as const,
					videoPath: "/tmp/t1.mp4",
					durationMs: 4000,
				},
				{
					id: "seg-b2",
					kind: "browser" as const,
					videoPath: "/tmp/b2.mp4",
					durationMs: 6000,
					cursorSamples: [
						{
							timeMs: 2500,
							cx: 0.8,
							cy: 0.7,
							interactionType: "click" as const,
							mouseButton: 1 as const,
						},
						{
							timeMs: 2620,
							cx: 0.8,
							cy: 0.7,
							interactionType: "mouseup" as const,
							mouseButton: 1 as const,
						},
					],
				},
			];

			const merged = mergeSegmentCursorTelemetry([
				{
					id: "seg-b1",
					kind: "browser",
					startMs: 0,
					durationMs: 6000,
					cursorSamples: segments[0].cursorSamples,
				},
				{ id: "seg-t1", kind: "terminal", startMs: 6000, durationMs: 4000 },
				{
					id: "seg-b2",
					kind: "browser",
					startMs: 10000,
					durationMs: 6000,
					cursorSamples: segments[2].cursorSamples,
				},
			]);

			const clipRegions = [
				{ id: "seg-b1", startMs: 0, endMs: 6000, sourceStartMs: 0, speed: 1 },
				{ id: "seg-t1", startMs: 6000, endMs: 10000, sourceStartMs: 6000, speed: 1 },
				{ id: "seg-b2", startMs: 10000, endMs: 16000, sourceStartMs: 10000, speed: 1 },
			];

			const zooms = buildDemoZoomRegions({
				cursorTelemetry: merged,
				clipRegions,
				segments,
				totalDurationMs: 16000,
			});

			expect(zooms).toHaveLength(2);
			expect(zooms[0]).toMatchObject({
				id: "zoom-1",
				depth: 2,
				focus: { cx: 0.2, cy: 0.3 },
				focusSpace: "source",
				mode: "auto",
			});
			expect(zooms[0].startMs).toBeGreaterThanOrEqual(0);
			expect(zooms[0].endMs).toBeLessThanOrEqual(6000);

			expect(zooms[1]).toMatchObject({
				id: "zoom-2",
				depth: 2,
				focus: { cx: 0.8, cy: 0.7 },
				focusSpace: "source",
				mode: "auto",
			});
			expect(zooms[1].startMs).toBeGreaterThanOrEqual(10000);
			expect(zooms[1].endMs).toBeLessThanOrEqual(16000);
		});

		it("returns empty zoom regions when there are only terminal segments", () => {
			const zooms = buildDemoZoomRegions({
				cursorTelemetry: [{ timeMs: 0, cx: 0.5, cy: 0.5, cursorVisible: false }],
				clipRegions: [
					{ id: "term-only", startMs: 0, endMs: 3000, sourceStartMs: 0, speed: 1 },
				],
				segments: [
					{
						id: "term-only",
						kind: "terminal",
						videoPath: "/tmp/t.mp4",
						durationMs: 3000,
					},
				],
				totalDurationMs: 3000,
			});

			expect(zooms).toEqual([]);
		});

		it("generates depth-2 zoom regions for hover samples and skips/trims overlaps with click zooms", () => {
			const segments = [
				{
					id: "seg-b1",
					kind: "browser" as const,
					videoPath: "/tmp/b1.mp4",
					durationMs: 12000,
				},
			];
			const clipRegions = [
				{ id: "seg-b1", startMs: 0, endMs: 12000, sourceStartMs: 0, speed: 1 },
			];

			const zooms = buildDemoZoomRegions({
				cursorTelemetry: [
					// Standalone hover at 1000..2500 -> zoom [550, 2800]
					{
						timeMs: 1000,
						cx: 0.25,
						cy: 0.35,
						interactionType: "hover",
						cursorType: "text",
						hoverEndMs: 2500,
					},
					// Hover right before a click at 7500 (click zoom covers ~6000..9000) -> overlaps click zoom, skipped
					{
						timeMs: 7400,
						cx: 0.6,
						cy: 0.4,
						interactionType: "hover",
						cursorType: "pointer",
						hoverEndMs: 7450,
					},
					{
						timeMs: 7500,
						cx: 0.6,
						cy: 0.4,
						interactionType: "click",
						mouseButton: 1,
					},
					{
						timeMs: 7600,
						cx: 0.6,
						cy: 0.4,
						interactionType: "mouseup",
						mouseButton: 1,
					},
				],
				clipRegions,
				segments,
				totalDurationMs: 12000,
			});

			expect(zooms).toHaveLength(2);
			expect(zooms[0]).toEqual({
				id: "zoom-1",
				startMs: 550,
				endMs: 2800,
				depth: 2,
				focus: { cx: 0.25, cy: 0.35 },
				focusSpace: "source",
				mode: "auto",
			});
			expect(zooms[1]).toMatchObject({
				id: "zoom-2",
				depth: 2,
				focus: { cx: 0.6, cy: 0.4 },
				focusSpace: "source",
				mode: "auto",
			});
			expect(zooms[0].endMs).toBeLessThanOrEqual(zooms[1].startMs);
		});
	});

	describe("buildEditorProjectData", () => {
		it("builds valid loadable v2 EditorProjectData with clips, audio, captions, zooms, and polish defaults", () => {
			const project = buildEditorProjectData({
				projectId: "demo-project-123",
				videoPath: "/recordings/.recordly-media/abc.mp4",
				segments: [
					{
						id: "clip-browser",
						kind: "browser",
						videoPath: "/tmp/browser.mp4",
						durationMs: 5000,
						cursorSamples: [
							{
								timeMs: 1500,
								cx: 0.4,
								cy: 0.6,
								interactionType: "click",
								mouseButton: 1,
							},
							{
								timeMs: 1650,
								cx: 0.4,
								cy: 0.6,
								interactionType: "mouseup",
								mouseButton: 1,
							},
						],
					},
					{
						id: "clip-terminal",
						kind: "terminal",
						videoPath: "/tmp/terminal.mp4",
						durationMs: 3500,
					},
				],
				narrations: [
					{
						id: "narration-1",
						startMs: 500,
						durationMs: 3000,
						audioPath: "/tmp/narration-1.wav",
						text: "Click the deploy button.",
						segmentTimings: [{ text: "Click deploy.", startMs: 200, endMs: 1600 }],
					},
				],
				options: {
					demoWorkspaceId: "ws-42",
					demoYamlPath: "/workspace/demo.yaml",
				},
			});

			expect(isLoadableProjectData(project)).toBe(true);
			expect(project.version).toBe(2);
			expect(project.projectId).toBe("demo-project-123");
			expect(project.videoPath).toBe("/recordings/.recordly-media/abc.mp4");
			expect(project.demoWorkspaceId).toBe("ws-42");
			expect(project.demoYamlPath).toBe("/workspace/demo.yaml");

			expect(project.editor.clipRegions).toEqual([
				{ id: "clip-browser", startMs: 0, endMs: 5000, sourceStartMs: 0, speed: 1 },
				{ id: "clip-terminal", startMs: 5000, endMs: 8500, sourceStartMs: 5000, speed: 1 },
			]);
			expect(project.editor.audioRegions).toEqual([
				{
					id: "narration-1",
					startMs: 500,
					endMs: 3500,
					audioPath: "/tmp/narration-1.wav",
					volume: 1,
				},
			]);
			expect(project.editor.autoCaptions).toEqual([
				{
					id: "narration-1-caption-1",
					startMs: 700,
					endMs: 2100,
					text: "Click deploy.",
				},
			]);
			expect(project.editor.autoCaptionSettings?.enabled).toBe(true);
			expect(project.editor.zoomRegions).toHaveLength(1);
			expect(project.editor.zoomRegions?.[0]).toMatchObject({
				depth: 2,
				focus: { cx: 0.4, cy: 0.6 },
				focusSpace: "source",
				mode: "auto",
			});

			expect(project.editor.connectZooms).toBe(true);
			expect(project.editor.zoomMotionBlur).toBe(0.35);
			expect(project.editor.cursorIdleHide).toEqual({
				enabled: false,
				idleThresholdMs: 2000,
				fadeDelayMs: 500,
				fadeDurationMs: 300,
				movementTolerancePx: 2,
			});
			expect(project.editor.cursorClickEffect).toBe("ripple");
			expect(project.editor.padding).toEqual({
				top: 25,
				bottom: 25,
				left: 25,
				right: 25,
				linked: true,
			});
			expect(project.editor.borderRadius).toBe(4);
			expect(project.editor.shadowIntensity).toBe(0.5);
			expect(project.editor.wallpaper).toBe(DEFAULT_WALLPAPER_PATH);
		});

		it("respects autoZoom: false, populateCaptions: false, and custom styling options", () => {
			const project = buildEditorProjectData({
				videoPath: "/recordings/.recordly-media/custom.mp4",
				segments: [
					{
						id: "clip-1",
						kind: "browser",
						videoPath: "/tmp/b.mp4",
						durationMs: 4000,
						cursorSamples: [
							{
								timeMs: 1200,
								cx: 0.5,
								cy: 0.5,
								interactionType: "click",
								mouseButton: 1,
							},
						],
					},
				],
				narrations: [
					{
						id: "nar-1",
						startMs: 0,
						durationMs: 2000,
						audioPath: "/tmp/a.wav",
						text: "Ignored caption",
					},
				],
				options: {
					autoZoom: false,
					populateCaptions: false,
					cursorStyle: "macos",
					cursorClickEffect: "spotlight",
					padding: 40,
					borderRadius: 12,
					wallpaper: "/wallpapers/tahoe-dark.jpg",
				},
			});

			expect(isLoadableProjectData(project)).toBe(true);
			expect(project.editor.zoomRegions).toEqual([]);
			expect(project.editor.autoCaptions).toEqual([]);
			expect(project.editor.autoCaptionSettings?.enabled).toBe(false);
			expect(project.editor.cursorStyle).toBe("macos");
			expect(project.editor.cursorClickEffect).toBe("spotlight");
			expect(project.editor.padding).toEqual({
				top: 40,
				bottom: 40,
				left: 40,
				right: 40,
				linked: true,
			});
			expect(project.editor.borderRadius).toBe(12);
			expect(project.editor.wallpaper).toBe("/wallpapers/tahoe-dark.jpg");
		});
	});

	describe("padding & narration alignment helpers", () => {
		it("adds tpad stop_mode=clone when requestedDurationMs exceeds probed video duration and omits it otherwise", () => {
			const meta = {
				width: 1920,
				height: 1080,
				duration: 1.5,
				frameRate: 30,
				codec: "h264",
				hasAudio: false,
			};
			const format = { width: 1920, height: 1080, fps: 30 };

			const unpadded = buildNormalizeFilterArgs("/tmp/seg.mp4", meta, format, 1500);
			expect(unpadded.outputDurationSec).toBeCloseTo(1.5, 6);
			expect(unpadded.filterComplex).not.toContain("tpad");

			const padded = buildNormalizeFilterArgs("/tmp/seg.mp4", meta, format, 4210);
			// 4.21s at 30fps rounds up to 127 frames = 4.2333...s
			expect(padded.outputDurationSec).toBeGreaterThanOrEqual(4.21);
			expect(padded.filterComplex).toContain("tpad=stop_mode=clone:stop_duration=");
			expect(padded.filterComplex).toContain(
				`atrim=duration=${padded.outputDurationSec.toFixed(3)}`,
			);
			expect(resolveSegmentTargetDurationSec(1.5, 4200, 30)).toBeCloseTo(4.2, 6);
		});

		it("aligns narrations with segmentId onto normalized segment start times with zero drift", () => {
			const plannedSegments = [
				{
					id: "seg-0",
					kind: "browser" as const,
					videoPath: "/tmp/0.mp4",
					durationMs: 3500,
				},
				{
					id: "seg-1",
					kind: "terminal" as const,
					videoPath: "/tmp/1.mp4",
					durationMs: 2000,
				},
				{
					id: "seg-2",
					kind: "browser" as const,
					videoPath: "/tmp/2.mp4",
					durationMs: 1500,
				},
			];
			const normalizedSegments = [
				{ segment: plannedSegments[0], startMs: 0, durationMs: 3533 },
				{ segment: plannedSegments[1], startMs: 3533, durationMs: 2000 },
				{ segment: plannedSegments[2], startMs: 5533, durationMs: 1500 },
			];
			const aligned = alignNarrationsToNormalizedSegments(
				[
					{
						id: "n0",
						segmentId: "seg-0",
						startMs: 0,
						durationMs: 3500,
						audioPath: "/tmp/n0.wav",
					},
					{
						id: "n1",
						segmentId: "seg-1",
						startMs: 3500,
						durationMs: 1800,
						audioPath: "/tmp/n1.wav",
					},
					{
						id: "n2",
						segmentId: "seg-2",
						startMs: 5700,
						durationMs: 1000,
						audioPath: "/tmp/n2.wav",
					},
					{
						id: "manual",
						startMs: 400,
						durationMs: 500,
						audioPath: "/tmp/manual.wav",
					},
				],
				plannedSegments,
				normalizedSegments,
			);

			expect(aligned.map((n) => ({ id: n.id, startMs: n.startMs }))).toEqual([
				{ id: "n0", startMs: 0 },
				{ id: "n1", startMs: 3533 },
				{ id: "n2", startMs: 5733 },
				{ id: "manual", startMs: 400 },
			]);
		});
	});
});
