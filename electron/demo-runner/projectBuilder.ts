import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import {
	createProjectData,
	MACOS_DEFAULT_BORDER_RADIUS_PERCENT,
} from "../../src/components/video-editor/projectPersistence";
import type {
	EditorProjectData,
	ProjectEditorState,
} from "../../src/components/video-editor/projectPersistenceTypes";
import { buildInteractionZoomSuggestions } from "../../src/components/video-editor/timeline/zoomSuggestionUtils";
import {
	type AudioRegion,
	type CaptionCue,
	type ClipRegion,
	type CursorClickEffectStyle,
	type CursorStyle,
	type CursorTelemetryPoint,
	clampFocusToDepth,
	DEFAULT_AUTO_CAPTION_SETTINGS,
	DEFAULT_CURSOR_STYLE,
	DEFAULT_SHADOW_INTENSITY,
	DEFAULT_ZOOM_MOTION_BLUR,
	normalizeCursorClickEffectStyle,
	type ZoomRegion,
} from "../../src/components/video-editor/types";
import { DEFAULT_WALLPAPER_PATH } from "../../src/lib/wallpapers";
import { PROJECT_FILE_EXTENSION } from "../ipc/constants";
import { normalizeCursorTelemetrySamples, writeCursorTelemetry } from "../ipc/cursor/telemetry";
import { getFfmpegBinaryPath } from "../ipc/ffmpeg/binary";
import { type NativeVideoMetadataProbe, probeNativeVideoMetadata } from "../ipc/ffmpeg/metadata";
import { writeProjectFileAtomically } from "../ipc/project/atomicSave";
import {
	getProjectsDirPath,
	rememberApprovedLocalReadPath,
	rememberRecentProject,
} from "../ipc/project/manager";
import { isLibrarySequenceSource } from "../ipc/recording/sequenceSource";
import { getRecordingsDirPath, getTelemetryPathForVideo } from "../ipc/utils";

const execFileAsync = promisify(execFile);

const DEFAULT_PADDING_PERCENT = 25;
const DEFAULT_ZOOM_DEPTH = 2 as const;
const DEFAULT_FPS = 30;
const FFMPEG_TIMEOUT_MS = 60 * 60 * 1000;
const FFMPEG_MAX_BUFFER_BYTES = 1024 * 1024;

export type DemoSegmentKind = "browser" | "terminal";

export interface DemoCursorTargetBounds {
	cx: number;
	cy: number;
	width: number;
	height: number;
}

export type DemoProjectCursorTelemetryPoint = Omit<CursorTelemetryPoint, "interactionType"> & {
	interactionType?: CursorTelemetryPoint["interactionType"] | "hover";
	hoverEndMs?: number;
	targetBounds?: DemoCursorTargetBounds;
};

export interface DemoProjectSegmentInput {
	id: string;
	kind: DemoSegmentKind;
	videoPath: string;
	durationMs?: number;
	cursorSamples?: DemoProjectCursorTelemetryPoint[];
}

export interface DemoNarrationSegmentTiming {
	text: string;
	startMs: number;
	endMs: number;
}

export interface DemoProjectNarrationInput {
	id: string;
	startMs: number;
	durationMs: number;
	audioPath: string;
	text?: string;
	segmentTimings?: DemoNarrationSegmentTiming[];
	/** Optional owning segment id so FFmpeg frame-rounding shifts keep narration aligned. */
	segmentId?: string;
}

export interface BuildDemoProjectOptions {
	width?: number;
	height?: number;
	fps?: number;
	autoZoom?: boolean;
	populateCaptions?: boolean;
	cursorStyle?: string;
	cursorClickEffect?: string;
	padding?: number;
	borderRadius?: number;
	wallpaper?: string;
	demoWorkspaceId?: string;
	demoYamlPath?: string;
}

export interface BuildDemoProjectInput {
	title: string;
	segments: DemoProjectSegmentInput[];
	narrations: DemoProjectNarrationInput[];
	options?: BuildDemoProjectOptions;
}

export interface BuildEditorProjectDataInput {
	videoPath: string;
	projectId?: string;
	segments: DemoProjectSegmentInput[];
	narrations: DemoProjectNarrationInput[];
	options?: BuildDemoProjectOptions;
	mergedCursorSamples?: DemoProjectCursorTelemetryPoint[];
}

export type DemoEditorProjectData = EditorProjectData & {
	demoWorkspaceId?: string;
	demoYamlPath?: string;
};

export interface BuildDemoProjectResult {
	projectId: string;
	projectPath: string;
	videoPath: string;
	telemetryPath: string;
	projectData: DemoEditorProjectData;
	totalDurationMs: number;
}

export interface SegmentCursorMergeEntry {
	id: string;
	kind: DemoSegmentKind;
	startMs: number;
	durationMs: number;
	sourceWidth?: number;
	sourceHeight?: number;
	targetWidth?: number;
	targetHeight?: number;
	cursorSamples?: DemoProjectCursorTelemetryPoint[];
}

interface NormalizedSegmentLayout {
	segment: DemoProjectSegmentInput;
	startMs: number;
	durationMs: number;
}

function clamp(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, value));
}

function ensureEvenDimension(value: number): number {
	const rounded = Math.max(2, Math.round(value));
	return rounded % 2 === 0 ? rounded : rounded + 1;
}

function sanitizeProjectFileName(title: string): string {
	const trimmed = title.trim();
	if (!trimmed) {
		return "Demo Project";
	}

	const withoutExtension = trimmed.replace(new RegExp(`\\.${PROJECT_FILE_EXTENSION}$`, "i"), "");
	const withoutInvalidChars = withoutExtension.replace(/[<>:"/\\|?*]/g, "");
	const withoutControlChars = Array.from(withoutInvalidChars)
		.filter((char) => char.charCodeAt(0) > 31)
		.join("");
	const sanitized = withoutControlChars
		.replace(/\s+/g, " ")
		.replace(/[. ]+$/g, "")
		.trim();

	return sanitized || "Demo Project";
}

function resolveSegmentLayouts(segments: DemoProjectSegmentInput[]): NormalizedSegmentLayout[] {
	let cursorMs = 0;
	return segments.map((segment) => {
		const durationMs =
			typeof segment.durationMs === "number" &&
			Number.isFinite(segment.durationMs) &&
			segment.durationMs > 0
				? Math.round(segment.durationMs)
				: 1;
		const layout: NormalizedSegmentLayout = {
			segment,
			startMs: cursorMs,
			durationMs,
		};
		cursorMs += durationMs;
		return layout;
	});
}

function scaleCursorCoordinate(
	point: { cx: number; cy: number },
	sourceWidth?: number,
	sourceHeight?: number,
	targetWidth?: number,
	targetHeight?: number,
): { cx: number; cy: number } {
	if (
		typeof sourceWidth === "number" &&
		typeof sourceHeight === "number" &&
		typeof targetWidth === "number" &&
		typeof targetHeight === "number" &&
		sourceWidth > 0 &&
		sourceHeight > 0 &&
		targetWidth > 0 &&
		targetHeight > 0
	) {
		const scale = Math.min(targetWidth / sourceWidth, targetHeight / sourceHeight);
		const offsetX = (targetWidth - sourceWidth * scale) / 2;
		const offsetY = (targetHeight - sourceHeight * scale) / 2;
		return {
			cx: clamp((point.cx * sourceWidth * scale + offsetX) / targetWidth, 0, 1),
			cy: clamp((point.cy * sourceHeight * scale + offsetY) / targetHeight, 0, 1),
		};
	}

	return {
		cx: clamp(point.cx, 0, 1),
		cy: clamp(point.cy, 0, 1),
	};
}

function scaleTargetBounds(
	bounds: DemoCursorTargetBounds,
	sourceWidth?: number,
	sourceHeight?: number,
	targetWidth?: number,
	targetHeight?: number,
): DemoCursorTargetBounds {
	const scaledCenter = scaleCursorCoordinate(
		{ cx: bounds.cx, cy: bounds.cy },
		sourceWidth,
		sourceHeight,
		targetWidth,
		targetHeight,
	);

	if (
		typeof sourceWidth === "number" &&
		typeof sourceHeight === "number" &&
		typeof targetWidth === "number" &&
		typeof targetHeight === "number" &&
		sourceWidth > 0 &&
		sourceHeight > 0 &&
		targetWidth > 0 &&
		targetHeight > 0
	) {
		const scale = Math.min(targetWidth / sourceWidth, targetHeight / sourceHeight);
		return {
			cx: scaledCenter.cx,
			cy: scaledCenter.cy,
			width: clamp((bounds.width * sourceWidth * scale) / targetWidth, 0, 1),
			height: clamp((bounds.height * sourceHeight * scale) / targetHeight, 0, 1),
		};
	}

	return {
		cx: scaledCenter.cx,
		cy: scaledCenter.cy,
		width: clamp(bounds.width, 0, 1),
		height: clamp(bounds.height, 0, 1),
	};
}

/**
 * Merges cursor telemetry across browser and terminal segments, scaling coordinates
 * into the target canvas and inserting compositor visibility transitions at segment boundaries.
 */
export function mergeSegmentCursorTelemetry(
	entries: SegmentCursorMergeEntry[],
): DemoProjectCursorTelemetryPoint[] {
	const merged: DemoProjectCursorTelemetryPoint[] = [];
	let cursorVisibleState: boolean | null = null;
	const hasVisibilityTransitions = entries.some(
		(entry) =>
			entry.kind === "terminal" ||
			(Array.isArray(entry.cursorSamples) &&
				entry.cursorSamples.some((sample) => typeof sample.cursorVisible === "boolean")),
	);

	for (const entry of entries) {
		const segmentStartMs = Math.max(0, Math.round(entry.startMs));
		const durationMs = Math.max(0, Math.round(entry.durationMs));

		if (entry.kind === "terminal") {
			merged.push({
				timeMs: segmentStartMs,
				cx: 0.5,
				cy: 0.5,
				cursorVisible: false,
			});
			cursorVisibleState = false;
			continue;
		}

		const rawSamples = Array.isArray(entry.cursorSamples) ? entry.cursorSamples : [];
		const sorted = rawSamples
			.filter(
				(sample) =>
					Number.isFinite(sample.timeMs) &&
					Number.isFinite(sample.cx) &&
					Number.isFinite(sample.cy),
			)
			.slice()
			.sort((left, right) => left.timeMs - right.timeMs);

		const scaledPoints: DemoProjectCursorTelemetryPoint[] = sorted.map((sample) => {
			const localTimeMs =
				durationMs > 0 ? clamp(sample.timeMs, 0, durationMs) : Math.max(0, sample.timeMs);
			const scaled = scaleCursorCoordinate(
				sample,
				entry.sourceWidth,
				entry.sourceHeight,
				entry.targetWidth,
				entry.targetHeight,
			);
			const scaledHoverEndMs =
				typeof sample.hoverEndMs === "number" && Number.isFinite(sample.hoverEndMs)
					? Math.round(
							(durationMs > 0
								? clamp(sample.hoverEndMs, localTimeMs, durationMs)
								: Math.max(localTimeMs, sample.hoverEndMs)) + segmentStartMs,
						)
					: undefined;
			const scaledBounds = sample.targetBounds
				? scaleTargetBounds(
						sample.targetBounds,
						entry.sourceWidth,
						entry.sourceHeight,
						entry.targetWidth,
						entry.targetHeight,
					)
				: undefined;
			return {
				...sample,
				timeMs: Math.round(localTimeMs + segmentStartMs),
				cx: scaled.cx,
				cy: scaled.cy,
				...(scaledHoverEndMs !== undefined ? { hoverEndMs: scaledHoverEndMs } : {}),
				...(scaledBounds !== undefined ? { targetBounds: scaledBounds } : {}),
			};
		});

		const needsVisibilityAnchor =
			cursorVisibleState === false ||
			(cursorVisibleState === null && hasVisibilityTransitions);
		if (needsVisibilityAnchor) {
			if (scaledPoints.length === 0) {
				merged.push({
					timeMs: segmentStartMs,
					cx: 0.5,
					cy: 0.5,
					cursorVisible: true,
				});
				cursorVisibleState = true;
			} else if (scaledPoints[0].timeMs === segmentStartMs) {
				if (typeof scaledPoints[0].cursorVisible !== "boolean") {
					scaledPoints[0] = {
						...scaledPoints[0],
						cursorVisible: true,
					};
				}
			} else {
				merged.push({
					timeMs: segmentStartMs,
					cx: scaledPoints[0].cx,
					cy: scaledPoints[0].cy,
					cursorVisible: true,
				});
				cursorVisibleState = true;
			}
		}

		for (const point of scaledPoints) {
			if (typeof point.cursorVisible === "boolean") {
				cursorVisibleState = point.cursorVisible;
			}
		}

		merged.push(...scaledPoints);
	}

	return merged.sort((left, right) => left.timeMs - right.timeMs);
}

/**
 * Generates smooth auto-zoom regions strictly within browser segment clip bounds
 * using interaction telemetry.
 */
export function buildDemoZoomRegions(params: {
	cursorTelemetry: DemoProjectCursorTelemetryPoint[];
	clipRegions: ClipRegion[];
	segments: DemoProjectSegmentInput[];
	totalDurationMs: number;
}): ZoomRegion[] {
	const { cursorTelemetry, clipRegions, segments, totalDurationMs } = params;
	if (totalDurationMs <= 0 || cursorTelemetry.length === 0) {
		return [];
	}

	const browserSegmentIds = new Set(
		segments.filter((segment) => segment.kind === "browser").map((segment) => segment.id),
	);
	const browserClips = clipRegions.filter((clip) => browserSegmentIds.has(clip.id));
	if (browserClips.length === 0) {
		return [];
	}

	const result = buildInteractionZoomSuggestions({
		cursorTelemetry: cursorTelemetry as unknown as CursorTelemetryPoint[],
		clipRegions: browserClips,
		totalMs: totalDurationMs,
	});

	const clickZooms: ZoomRegion[] =
		result.status === "ok"
			? result.suggestions.map((suggestion, index) => ({
					id: `zoom-${index + 1}`,
					startMs: suggestion.start,
					endMs: suggestion.end,
					depth: DEFAULT_ZOOM_DEPTH,
					focus: clampFocusToDepth(suggestion.focus, DEFAULT_ZOOM_DEPTH),
					focusSpace: "source",
					mode: "auto",
				}))
			: [];

	const hoverSamples = cursorTelemetry
		.filter((sample) => sample.interactionType === "hover")
		.slice()
		.sort((left, right) => left.timeMs - right.timeMs);

	const combinedZooms: ZoomRegion[] = [...clickZooms];
	const clickZoomCount = clickZooms.length;

	for (const hover of hoverSamples) {
		const clip = browserClips.find(
			(candidate) => hover.timeMs >= candidate.startMs && hover.timeMs <= candidate.endMs,
		);
		if (!clip) {
			continue;
		}
		const clipStart = Math.max(0, clip.startMs);
		const clipEnd = Math.min(totalDurationMs, clip.endMs);

		let startMs = Math.max(clipStart, Math.round(hover.timeMs - 450));
		let endMs = Math.min(
			clipEnd,
			Math.round(
				Math.max(hover.timeMs + 1000, hover.hoverEndMs ?? hover.timeMs + 1200) + 300,
			),
		);
		if (endMs <= startMs) {
			continue;
		}

		let skip = false;
		for (let i = 0; i < combinedZooms.length; i++) {
			const existing = combinedZooms[i];
			const isClickZoom = i < clickZoomCount;
			if (startMs >= existing.endMs || endMs <= existing.startMs) {
				continue;
			}
			if (hover.timeMs >= existing.startMs && hover.timeMs <= existing.endMs) {
				if (isClickZoom || endMs <= existing.endMs + 300) {
					skip = true;
					break;
				}
				startMs = Math.max(startMs, existing.endMs);
			} else if (existing.endMs <= hover.timeMs) {
				startMs = Math.max(startMs, existing.endMs);
			} else if (existing.startMs >= hover.timeMs) {
				endMs = Math.min(endMs, existing.startMs);
			}
		}

		if (skip || endMs - startMs < 300) {
			continue;
		}

		combinedZooms.push({
			id: `zoom-${combinedZooms.length + 1}`,
			startMs,
			endMs,
			depth: DEFAULT_ZOOM_DEPTH,
			focus: clampFocusToDepth({ cx: hover.cx, cy: hover.cy }, DEFAULT_ZOOM_DEPTH),
			focusSpace: "source",
			mode: "auto",
		});
	}

	return combinedZooms
		.sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs)
		.map((region, index) => ({
			...region,
			id: `zoom-${index + 1}`,
		}));
}

/**
 * Maps narration tracks into timeline CaptionCues, preferring per-phrase segmentTimings
 * relative to narration.startMs with full-text fallback.
 */
export function buildDemoCaptionCues(narrations: DemoProjectNarrationInput[]): CaptionCue[] {
	const cues: CaptionCue[] = [];

	for (const narration of narrations) {
		const baseStartMs = Math.max(0, Math.round(narration.startMs));
		const narrationDurationMs = Math.max(1, Math.round(narration.durationMs));
		const narrationEndMs = baseStartMs + narrationDurationMs;

		const timings = Array.isArray(narration.segmentTimings)
			? narration.segmentTimings.filter((timing) => timing.text.trim().length > 0)
			: [];

		if (timings.length > 0) {
			for (const [index, timing] of timings.entries()) {
				const startMs = Math.max(0, baseStartMs + Math.round(timing.startMs));
				const endMs = Math.max(startMs + 1, baseStartMs + Math.round(timing.endMs));
				cues.push({
					id: `${narration.id}-caption-${index + 1}`,
					startMs,
					endMs,
					text: timing.text.trim(),
				});
			}
			continue;
		}

		const fallbackText = typeof narration.text === "string" ? narration.text.trim() : "";
		if (fallbackText.length > 0) {
			cues.push({
				id: `${narration.id}-caption-1`,
				startMs: baseStartMs,
				endMs: narrationEndMs,
				text: fallbackText,
			});
		}
	}

	return cues.sort((left, right) => left.startMs - right.startMs || left.endMs - right.endMs);
}

/**
 * Pure builder producing an EditorProjectData payload from demo segments,
 * narrations, and styling options without invoking FFmpeg or touching disk.
 */
export function buildEditorProjectData(input: BuildEditorProjectDataInput): DemoEditorProjectData {
	const layouts = resolveSegmentLayouts(input.segments);
	const clipRegions: ClipRegion[] = layouts.map(({ segment, startMs, durationMs }) => ({
		id: segment.id,
		startMs,
		endMs: startMs + durationMs,
		sourceStartMs: startMs,
		speed: 1,
	}));

	const totalDurationMs = layouts.reduce(
		(maxEnd, item) => Math.max(maxEnd, item.startMs + item.durationMs),
		0,
	);

	const mergedCursorSamples =
		input.mergedCursorSamples ??
		mergeSegmentCursorTelemetry(
			layouts.map(({ segment, startMs, durationMs }) => ({
				id: segment.id,
				kind: segment.kind,
				startMs,
				durationMs,
				targetWidth: input.options?.width,
				targetHeight: input.options?.height,
				cursorSamples: segment.cursorSamples,
			})),
		);

	const autoZoomEnabled = input.options?.autoZoom !== false;
	const zoomRegions = autoZoomEnabled
		? buildDemoZoomRegions({
				cursorTelemetry: mergedCursorSamples,
				clipRegions,
				segments: input.segments,
				totalDurationMs,
			})
		: [];

	const audioRegions: AudioRegion[] = input.narrations.map((narration) => {
		const startMs = Math.max(0, Math.round(narration.startMs));
		const durationMs = Math.max(1, Math.round(narration.durationMs));
		return {
			id: narration.id,
			startMs,
			endMs: startMs + durationMs,
			audioPath: narration.audioPath,
			volume: 1,
		};
	});

	const populateCaptions = input.options?.populateCaptions !== false;
	const autoCaptions = populateCaptions ? buildDemoCaptionCues(input.narrations) : [];

	const paddingValue =
		typeof input.options?.padding === "number" && Number.isFinite(input.options.padding)
			? clamp(input.options.padding, 0, 100)
			: DEFAULT_PADDING_PERCENT;

	const borderRadiusValue =
		typeof input.options?.borderRadius === "number" &&
		Number.isFinite(input.options.borderRadius)
			? clamp(input.options.borderRadius, 0, 50)
			: MACOS_DEFAULT_BORDER_RADIUS_PERCENT;

	const cursorStyle = (
		input.options?.cursorStyle?.trim() ? input.options.cursorStyle.trim() : DEFAULT_CURSOR_STYLE
	) as CursorStyle;

	const cursorClickEffect: CursorClickEffectStyle = normalizeCursorClickEffectStyle(
		input.options?.cursorClickEffect,
		"ripple",
	);

	const editor: Partial<ProjectEditorState> = {
		wallpaper: input.options?.wallpaper?.trim() || DEFAULT_WALLPAPER_PATH,
		padding: {
			top: paddingValue,
			bottom: paddingValue,
			left: paddingValue,
			right: paddingValue,
			linked: true,
		},
		borderRadius: borderRadiusValue,
		shadowIntensity: DEFAULT_SHADOW_INTENSITY,
		aspectRatio: "native",
		showCursor: true,
		cursorIdleHide: {
			enabled: false,
			idleThresholdMs: 2000,
			fadeDelayMs: 500,
			fadeDurationMs: 300,
			movementTolerancePx: 2,
		},
		cursorStyle,
		cursorClickEffect,
		connectZooms: true,
		zoomMotionBlur: DEFAULT_ZOOM_MOTION_BLUR,
		clipRegions,
		zoomRegions,
		audioRegions,
		autoCaptions,
		autoCaptionSettings: {
			...DEFAULT_AUTO_CAPTION_SETTINGS,
			enabled: autoCaptions.length > 0,
		},
	};

	const projectId = input.projectId?.trim() || randomUUID();
	const projectData = createProjectData(input.videoPath, editor, projectId);

	return {
		...projectData,
		...(input.options?.demoWorkspaceId
			? { demoWorkspaceId: input.options.demoWorkspaceId }
			: {}),
		...(input.options?.demoYamlPath ? { demoYamlPath: input.options.demoYamlPath } : {}),
	};
}

async function runFfmpeg(ffmpegPath: string, args: string[], signal?: AbortSignal): Promise<void> {
	await execFileAsync(
		ffmpegPath,
		["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args],
		{
			signal,
			timeout: FFMPEG_TIMEOUT_MS,
			maxBuffer: FFMPEG_MAX_BUFFER_BYTES,
			windowsHide: true,
		},
	);
}

export function resolveSegmentTargetDurationSec(
	metaDurationSec: number,
	requestedDurationMs?: number,
	fps = DEFAULT_FPS,
): number {
	const safeMetaSec =
		Number.isFinite(metaDurationSec) && metaDurationSec > 0 ? metaDurationSec : 0.05;
	if (
		typeof requestedDurationMs !== "number" ||
		!Number.isFinite(requestedDurationMs) ||
		requestedDurationMs <= 0
	) {
		return safeMetaSec;
	}
	const requestedSec = requestedDurationMs / 1000;
	if (requestedSec <= safeMetaSec + 0.01) {
		return safeMetaSec;
	}
	const safeFps = Number.isFinite(fps) && fps > 0 ? fps : DEFAULT_FPS;
	// Round up to a whole frame boundary so the padded video never falls a fraction of a frame short of narration end.
	return Math.ceil(requestedSec * safeFps - 1e-6) / safeFps;
}

export function buildNormalizeFilterArgs(
	inputPath: string,
	meta: NativeVideoMetadataProbe,
	format: { width: number; height: number; fps: number },
	requestedDurationMs?: number,
): { inputArgs: string[]; filterComplex: string; outputDurationSec: number } {
	const inputArgs = ["-i", inputPath];
	const outputDurationSec = resolveSegmentTargetDurationSec(
		meta.duration,
		requestedDurationMs,
		format.fps,
	);
	const padSec = Math.max(0, outputDurationSec - meta.duration);
	const tpadFilter =
		padSec > 0.01 ? `,tpad=stop_mode=clone:stop_duration=${(padSec + 0.25).toFixed(3)}` : "";

	const filters: string[] = [
		`[0:v:0]setpts=PTS-STARTPTS,scale=${format.width}:${format.height}:force_original_aspect_ratio=decrease,pad=${format.width}:${format.height}:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=${format.fps}${tpadFilter},format=yuv420p[v]`,
	];

	const durationStr = outputDurationSec.toFixed(3);
	if (meta.hasAudio) {
		filters.push(
			`[0:a:0]aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo,asetpts=PTS-STARTPTS,apad,atrim=duration=${durationStr}[a]`,
		);
	} else {
		inputArgs.push("-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo");
		filters.push(
			`[1:a:0]aresample=48000,aformat=sample_fmts=s16:channel_layouts=stereo,asetpts=PTS-STARTPTS,apad,atrim=duration=${durationStr}[a]`,
		);
	}

	return {
		inputArgs,
		filterComplex: filters.join(";"),
		outputDurationSec,
	};
}

/**
 * Re-anchors narrations that carry `segmentId` onto the actual FFmpeg-normalized segment
 * start offsets so frame-rounding never introduces audio/caption/clip drift.
 */
export function alignNarrationsToNormalizedSegments(
	narrations: DemoProjectNarrationInput[],
	plannedSegments: DemoProjectSegmentInput[],
	normalizedSegments: Array<{
		segment: DemoProjectSegmentInput;
		startMs: number;
		durationMs: number;
	}>,
): DemoProjectNarrationInput[] {
	if (narrations.length === 0) {
		return narrations;
	}
	const plannedById = new Map(
		resolveSegmentLayouts(plannedSegments).map((layout) => [layout.segment.id, layout]),
	);
	const actualById = new Map(normalizedSegments.map((item) => [item.segment.id, item]));

	return narrations.map((narration) => {
		if (!narration.segmentId) {
			return narration;
		}
		const planned = plannedById.get(narration.segmentId);
		const actual = actualById.get(narration.segmentId);
		if (!planned || !actual) {
			return narration;
		}
		const offsetInSegment = Math.max(0, Math.round(narration.startMs - planned.startMs));
		const alignedStartMs =
			actual.startMs + Math.min(offsetInSegment, Math.max(0, actual.durationMs));
		return alignedStartMs === narration.startMs
			? narration
			: { ...narration, startMs: alignedStartMs };
	});
}

async function readSegmentCursorSamples(
	segment: DemoProjectSegmentInput,
): Promise<DemoProjectCursorTelemetryPoint[] | undefined> {
	if (segment.cursorSamples !== undefined) {
		return segment.cursorSamples;
	}
	if (segment.kind !== "browser") {
		return undefined;
	}

	try {
		const raw = await fs.readFile(getTelemetryPathForVideo(segment.videoPath), "utf-8");
		return normalizeCursorTelemetrySamples(JSON.parse(raw)).map((point) => ({
			...point,
			interactionType:
				point.interactionType === "manual-zoom" ? undefined : point.interactionType,
		}));
	} catch {
		return undefined;
	}
}

async function findAvailableProjectPath(projectsDir: string, baseName: string): Promise<string> {
	for (let suffix = 0; ; suffix++) {
		const fileName = `${baseName}${suffix > 0 ? ` ${suffix}` : ""}.${PROJECT_FILE_EXTENSION}`;
		const candidatePath = path.join(projectsDir, fileName);
		try {
			await fs.lstat(candidatePath);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") {
				return candidatePath;
			}
			throw error;
		}
	}
}

/**
 * Normalizes and stitches demo segments into a single H.264/AAC MP4 under `.recordly-media`,
 * merges cursor telemetry with browser/terminal visibility transitions, and persists a
 * ready-to-edit `.recordly` project file.
 */
export async function buildRecordlyProjectFromDemo(
	input: BuildDemoProjectInput,
	signal?: AbortSignal,
): Promise<BuildDemoProjectResult> {
	if (input.segments.length === 0) {
		throw new Error("Cannot build a Recordly project without at least one segment.");
	}

	signal?.throwIfAborted();

	const ffmpegPath = await getFfmpegBinaryPath();
	const recordingsDir = await getRecordingsDirPath();
	const mediaRoot = path.join(recordingsDir, ".recordly-media");
	await fs.mkdir(mediaRoot, { recursive: true });

	const mediaId = randomUUID();
	const outputVideoPath = path.join(mediaRoot, `${mediaId}.mp4`);
	const telemetryPath = getTelemetryPathForVideo(outputVideoPath);
	const workDir = await fs.mkdtemp(path.join(mediaRoot, "demo-build-"));

	try {
		const probedSegments = await Promise.all(
			input.segments.map(async (segment) => ({
				segment,
				meta: await probeNativeVideoMetadata(ffmpegPath, segment.videoPath, signal),
				cursorSamples: await readSegmentCursorSamples(segment),
			})),
		);

		const firstMeta = probedSegments[0].meta;
		const targetFormat = {
			width: ensureEvenDimension(input.options?.width ?? firstMeta.width),
			height: ensureEvenDimension(input.options?.height ?? firstMeta.height),
			fps:
				typeof input.options?.fps === "number" &&
				Number.isFinite(input.options.fps) &&
				input.options.fps > 0
					? input.options.fps
					: firstMeta.frameRate > 0
						? firstMeta.frameRate
						: DEFAULT_FPS,
		};

		const normalizedSegments: Array<{
			segment: DemoProjectSegmentInput;
			sourceMeta: NativeVideoMetadataProbe;
			durationMs: number;
			startMs: number;
			cursorSamples?: DemoProjectCursorTelemetryPoint[];
		}> = [];

		let timelineOffsetMs = 0;

		if (probedSegments.length === 1) {
			const only = probedSegments[0];
			const needsPad =
				typeof only.segment.durationMs === "number" &&
				Number.isFinite(only.segment.durationMs) &&
				only.segment.durationMs / 1000 > only.meta.duration + 0.01;
			const canCopySequenceSource =
				!needsPad &&
				isLibrarySequenceSource(only.segment.videoPath) &&
				only.meta.width === targetFormat.width &&
				only.meta.height === targetFormat.height &&
				Math.abs(only.meta.frameRate - targetFormat.fps) < 0.05 &&
				only.meta.hasAudio;

			if (canCopySequenceSource) {
				await runFfmpeg(
					ffmpegPath,
					[
						"-i",
						only.segment.videoPath,
						"-map",
						"0:v:0",
						"-map",
						"0:a:0",
						"-c",
						"copy",
						"-movflags",
						"+faststart",
						outputVideoPath,
					],
					signal,
				);
			} else {
				const { inputArgs, filterComplex, outputDurationSec } = buildNormalizeFilterArgs(
					only.segment.videoPath,
					only.meta,
					targetFormat,
					only.segment.durationMs,
				);
				await runFfmpeg(
					ffmpegPath,
					[
						...inputArgs,
						"-filter_complex",
						filterComplex,
						"-map",
						"[v]",
						"-map",
						"[a]",
						"-c:v",
						"libx264",
						"-preset",
						"fast",
						"-crf",
						"18",
						"-pix_fmt",
						"yuv420p",
						"-c:a",
						"aac",
						"-b:a",
						"192k",
						"-movflags",
						"+faststart",
						"-t",
						outputDurationSec.toFixed(3),
						outputVideoPath,
					],
					signal,
				);
			}

			const outputMeta = await probeNativeVideoMetadata(ffmpegPath, outputVideoPath, signal);
			const durationMs = Math.max(
				1,
				Math.round(outputMeta.duration * 1000) || only.segment.durationMs || 1,
			);
			normalizedSegments.push({
				segment: { ...only.segment, durationMs, cursorSamples: only.cursorSamples },
				sourceMeta: only.meta,
				durationMs,
				startMs: 0,
				cursorSamples: only.cursorSamples,
			});
			timelineOffsetMs = durationMs;
		} else {
			const concatLines: string[] = [];

			for (const [index, entry] of probedSegments.entries()) {
				const intermediatePath = path.join(workDir, `seg-${index}.mkv`);
				const { inputArgs, filterComplex, outputDurationSec } = buildNormalizeFilterArgs(
					entry.segment.videoPath,
					entry.meta,
					targetFormat,
					entry.segment.durationMs,
				);
				await runFfmpeg(
					ffmpegPath,
					[
						...inputArgs,
						"-filter_complex",
						filterComplex,
						"-map",
						"[v]",
						"-map",
						"[a]",
						"-c:v",
						"libx264",
						"-preset",
						"fast",
						"-crf",
						"18",
						"-pix_fmt",
						"yuv420p",
						"-c:a",
						"pcm_s16le",
						"-t",
						outputDurationSec.toFixed(3),
						intermediatePath,
					],
					signal,
				);

				const normMeta = await probeNativeVideoMetadata(
					ffmpegPath,
					intermediatePath,
					signal,
				);
				const durationMs = Math.max(
					1,
					Math.round(normMeta.duration * 1000) || entry.segment.durationMs || 1,
				);
				normalizedSegments.push({
					segment: { ...entry.segment, durationMs, cursorSamples: entry.cursorSamples },
					sourceMeta: entry.meta,
					durationMs,
					startMs: timelineOffsetMs,
					cursorSamples: entry.cursorSamples,
				});
				timelineOffsetMs += durationMs;
				concatLines.push(`file 'seg-${index}.mkv'`);
			}

			const listPath = path.join(workDir, "list.txt");
			await fs.writeFile(listPath, `${concatLines.join("\n")}\n`, "utf-8");

			await runFfmpeg(
				ffmpegPath,
				[
					"-f",
					"concat",
					"-safe",
					"1",
					"-i",
					listPath,
					"-map",
					"0:v:0",
					"-map",
					"0:a:0",
					"-c:v",
					"copy",
					"-c:a",
					"aac",
					"-b:a",
					"192k",
					"-movflags",
					"+faststart",
					outputVideoPath,
				],
				signal,
			);
		}

		signal?.throwIfAborted();

		const mergedCursorSamples = mergeSegmentCursorTelemetry(
			normalizedSegments.map((item) => ({
				id: item.segment.id,
				kind: item.segment.kind,
				startMs: item.startMs,
				durationMs: item.durationMs,
				sourceWidth: item.sourceMeta.width,
				sourceHeight: item.sourceMeta.height,
				targetWidth: targetFormat.width,
				targetHeight: targetFormat.height,
				cursorSamples: item.cursorSamples,
			})),
		);

		await writeCursorTelemetry(outputVideoPath, mergedCursorSamples);

		const alignedNarrations = alignNarrationsToNormalizedSegments(
			input.narrations,
			input.segments,
			normalizedSegments,
		);

		const projectId = randomUUID();
		const projectData = buildEditorProjectData({
			projectId,
			videoPath: outputVideoPath,
			segments: normalizedSegments.map((item) => item.segment),
			narrations: alignedNarrations,
			options: {
				...input.options,
				width: targetFormat.width,
				height: targetFormat.height,
				fps: targetFormat.fps,
			},
			mergedCursorSamples,
		});

		const projectsDir = await getProjectsDirPath();
		await fs.mkdir(projectsDir, { recursive: true });
		const safeName = sanitizeProjectFileName(input.title);
		const projectPath = await findAvailableProjectPath(projectsDir, safeName);

		await writeProjectFileAtomically(projectPath, JSON.stringify(projectData, null, 2));

		await rememberApprovedLocalReadPath(outputVideoPath);
		const uniqueAudioPaths = new Set(input.narrations.map((narration) => narration.audioPath));
		for (const audioPath of uniqueAudioPaths) {
			await rememberApprovedLocalReadPath(audioPath);
		}
		await rememberRecentProject(projectPath);

		return {
			projectId,
			projectPath,
			videoPath: outputVideoPath,
			telemetryPath,
			projectData,
			totalDurationMs: timelineOffsetMs,
		};
	} catch (error) {
		await Promise.all([
			fs.rm(outputVideoPath, { force: true }).catch(() => undefined),
			fs.rm(telemetryPath, { force: true }).catch(() => undefined),
		]);
		throw error;
	} finally {
		await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
	}
}
