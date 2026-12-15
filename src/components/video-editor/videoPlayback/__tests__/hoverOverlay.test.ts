import { describe, expect, it, vi } from "vitest";

vi.mock("electron", () => ({
	app: {
		getPath: vi.fn(() => "/tmp/recordly-hover-test"),
		setPath: vi.fn(),
		once: vi.fn(),
		isReady: vi.fn(() => false),
	},
}));

import { normalizeCursorTelemetrySamples } from "../../../../../electron/ipc/cursor/telemetry";
import { normalizeCursorTelemetry } from "../../timeline/zoomSuggestionUtils";
import type { CursorTelemetryPoint } from "../../types";
import { projectHoverBoundsToViewport } from "../cursorClickEffects";
import { getCursorIdleIntervals, getCursorIdleOpacity } from "../cursorIdleVisibility";
import { interpolateCursorPosition, isRecordedCursorVisible } from "../cursorPosition";
import { findLatestStableCursorType, getActiveHoverState } from "../cursorVisualState";

const point = (
	timeMs: number,
	overrides: Partial<CursorTelemetryPoint> = {},
): CursorTelemetryPoint => ({
	timeMs,
	cx: 0.5,
	cy: 0.5,
	...overrides,
});

describe("hover overlay support", () => {
	describe("getActiveHoverState", () => {
		it("evaluates fade-in, steady, fade-out, and inactive intervals", () => {
			const samples: CursorTelemetryPoint[] = [
				point(0, { interactionType: "move" }),
				point(1000, {
					interactionType: "hover",
					hoverEndMs: 2500,
					targetBounds: { cx: 0.5, cy: 0.5, width: 0.2, height: 0.1 },
				}),
			];

			expect(getActiveHoverState(samples, 999)).toBeNull();

			const atStart = getActiveHoverState(samples, 1000);
			expect(atStart).not.toBeNull();
			expect(atStart?.startMs).toBe(1000);
			expect(atStart?.endMs).toBe(2500);
			expect(atStart?.alpha).toBe(0);

			const atFadeInMid = getActiveHoverState(samples, 1075);
			expect(atFadeInMid?.alpha).toBeCloseTo(0.5);

			const atSteady = getActiveHoverState(samples, 1500);
			expect(atSteady?.alpha).toBe(1);

			const atFadeOutMid = getActiveHoverState(samples, 2400);
			expect(atFadeOutMid?.alpha).toBeCloseTo(0.5);

			const atEnd = getActiveHoverState(samples, 2500);
			expect(atEnd?.alpha).toBe(0);

			expect(getActiveHoverState(samples, 2501)).toBeNull();
		});

		it("applies default 1200ms duration and minimum 600ms clamp", () => {
			const samples: CursorTelemetryPoint[] = [
				point(500, { interactionType: "hover" }),
				point(3000, { interactionType: "hover", hoverEndMs: 3150 }),
			];

			const defaultHover = getActiveHoverState(samples, 1000);
			expect(defaultHover?.startMs).toBe(500);
			expect(defaultHover?.endMs).toBe(1700);
			expect(defaultHover?.alpha).toBe(1);
			expect(getActiveHoverState(samples, 1701)).toBeNull();

			const clampedHover = getActiveHoverState(samples, 3400);
			expect(clampedHover?.startMs).toBe(3000);
			expect(clampedHover?.endMs).toBe(3600);
			expect(clampedHover?.alpha).toBe(1);
			expect(getActiveHoverState(samples, 3601)).toBeNull();
		});
	});

	describe("findLatestStableCursorType", () => {
		it("preserves hover cursorType and skips transient click pulses", () => {
			const samples: CursorTelemetryPoint[] = [
				point(0, { interactionType: "move", cursorType: "arrow" }),
				point(500, { interactionType: "hover", cursorType: "pointer" }),
				point(800, { interactionType: "click", cursorType: "arrow" }),
			];

			expect(findLatestStableCursorType(samples, 600)).toBe("pointer");
			expect(findLatestStableCursorType(samples, 900)).toBe("pointer");
		});
	});

	describe("getCursorIdleIntervals", () => {
		it("keeps cursor visible across hoverEndMs even when idle hide is enabled", () => {
			const samples: CursorTelemetryPoint[] = [
				point(0),
				point(1000, { interactionType: "hover", hoverEndMs: 5000 }),
				point(6500),
				point(9000),
			];

			const intervals = getCursorIdleIntervals(samples);
			expect(intervals).toEqual([{ startMs: 5000, endMs: Infinity }]);
			expect(getCursorIdleOpacity(samples, 4000)).toBe(1);
			expect(getCursorIdleOpacity(samples, 5000)).toBe(1);
			expect(getCursorIdleOpacity(samples, 5800)).toBe(0);
		});

		it("does not allow intermediate samples during hover to start idle early", () => {
			const samples: CursorTelemetryPoint[] = [
				point(0),
				point(1000, { interactionType: "hover", hoverEndMs: 5000 }),
				point(2000, { cx: 0.55, interactionType: "move" }),
				point(7500, { cx: 0.55 }),
			];

			const intervals = getCursorIdleIntervals(samples);
			expect(intervals).toEqual([{ startMs: 5000, endMs: Infinity }]);
			expect(getCursorIdleOpacity(samples, 4500)).toBe(1);
		});
	});

	describe("normalizeCursorTelemetrySamples", () => {
		it("preserves hover interactionType, non-negative hoverEndMs, and clamped targetBounds", () => {
			const normalized = normalizeCursorTelemetrySamples([
				{
					timeMs: 1200,
					cx: 0.4,
					cy: 0.6,
					interactionType: "hover",
					hoverEndMs: 2800,
					targetBounds: { cx: -0.2, cy: 1.4, width: 0.25, height: 1.8 },
				},
				{
					timeMs: 2000,
					cx: 0.5,
					cy: 0.5,
					interactionType: "hover",
					hoverEndMs: -50,
					targetBounds: { cx: 0.5, cy: 0.5, width: Number.NaN, height: 0.2 },
				},
			]);

			expect(normalized).toEqual([
				{
					timeMs: 1200,
					cx: 0.4,
					cy: 0.6,
					interactionType: "hover",
					cursorType: undefined,
					hoverEndMs: 2800,
					targetBounds: { cx: 0, cy: 1, width: 0.25, height: 1 },
				},
				{
					timeMs: 2000,
					cx: 0.5,
					cy: 0.5,
					interactionType: "hover",
					cursorType: undefined,
				},
			]);
		});
	});

	describe("projectHoverBoundsToViewport", () => {
		it("projects normalized targetBounds through sourceCrop into viewport pixels", () => {
			const rect = projectHoverBoundsToViewport(
				{ cx: 0.5, cy: 0.5, width: 0.2, height: 0.1 },
				{
					x: 100,
					y: 50,
					width: 1000,
					height: 500,
					sourceCrop: { x: 0.25, y: 0.25, width: 0.5, height: 0.5 },
				},
			);

			expect(rect).not.toBeNull();
			expect(rect?.x).toBeCloseTo(400);
			expect(rect?.y).toBeCloseTo(250);
			expect(rect?.width).toBeCloseTo(400);
			expect(rect?.height).toBeCloseTo(100);
		});
	});

	describe("isRecordedCursorVisible", () => {
		it("treats cursor as visible before a later cursorVisible: false transition and hidden during terminal spans", () => {
			const samples: CursorTelemetryPoint[] = [
				point(510, { interactionType: "move", cursorType: "pointer" }),
				point(29000, { cursorVisible: false }),
				point(29920, { cursorVisible: true }),
			];

			expect(isRecordedCursorVisible(samples, 0)).toBe(true);
			expect(isRecordedCursorVisible(samples, 510)).toBe(true);
			expect(isRecordedCursorVisible(samples, 28999)).toBe(true);
			expect(isRecordedCursorVisible(samples, 29000)).toBe(false);
			expect(isRecordedCursorVisible(samples, 29500)).toBe(false);
			expect(isRecordedCursorVisible(samples, 29920)).toBe(true);
			expect(interpolateCursorPosition(samples, 510)).toEqual({ cx: 0.5, cy: 0.5 });
		});

		it("treats cursor as hidden before a leading cursorVisible: true transition", () => {
			const samples: CursorTelemetryPoint[] = [point(500, { cursorVisible: true })];
			expect(isRecordedCursorVisible(samples, 0)).toBe(false);
			expect(isRecordedCursorVisible(samples, 499)).toBe(false);
			expect(isRecordedCursorVisible(samples, 500)).toBe(true);
		});
	});

	describe("normalizeCursorTelemetry", () => {
		it("preserves hoverEndMs and clamped targetBounds so preview and export render target boxes", () => {
			const normalized = normalizeCursorTelemetry(
				[
					point(1000, {
						interactionType: "hover",
						cursorType: "pointer",
						hoverEndMs: 3200,
						targetBounds: { cx: 0.25, cy: 0.5, width: 0.12, height: 0.06 },
					}),
					point(4000, {
						interactionType: "hover",
						hoverEndMs: 9000,
						targetBounds: { cx: -0.5, cy: 1.5, width: 0.2, height: 2 },
					}),
				],
				5000,
			);

			expect(normalized[0].hoverEndMs).toBe(3200);
			expect(normalized[0].targetBounds).toEqual({
				cx: 0.25,
				cy: 0.5,
				width: 0.12,
				height: 0.06,
			});
			expect(normalized[1].hoverEndMs).toBe(5000);
			expect(normalized[1].targetBounds).toEqual({
				cx: 0,
				cy: 1,
				width: 0.2,
				height: 1,
			});
		});
	});
});
