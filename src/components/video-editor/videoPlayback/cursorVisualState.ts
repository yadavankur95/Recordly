import { type CursorClickEffectStyle, type CursorStyle, type CursorTelemetryPoint } from "../types";
import { getCursorPressState } from "./cursorPress";
import { resolvePixelGlovePose } from "./pixelGloveMotion";

export function findLatestSample(samples: CursorTelemetryPoint[], timeMs: number) {
	if (samples.length === 0) return null;

	let lo = 0;
	let hi = samples.length - 1;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (samples[mid].timeMs <= timeMs) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}

	return samples[lo]?.timeMs <= timeMs ? samples[lo] : null;
}

export function findLatestStableCursorType(samples: CursorTelemetryPoint[], timeMs: number) {
	// Binary search to find position at timeMs, then scan backwards
	let lo = 0;
	let hi = samples.length - 1;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (samples[mid].timeMs <= timeMs) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}

	// Scan backwards from the position to find a sample with cursorType
	// Skip click pulses only (keep hover and mouseup) to avoid transient re-type during clicks
	for (let index = lo; index >= 0; index -= 1) {
		const sample = samples[index];
		if (sample.timeMs > timeMs) {
			continue;
		}

		if (!sample.cursorType) {
			continue;
		}

		if (
			sample.interactionType === "click" ||
			sample.interactionType === "double-click" ||
			sample.interactionType === "right-click" ||
			sample.interactionType === "middle-click"
		) {
			continue;
		}

		return sample.cursorType;
	}

	return findLatestSample(samples, timeMs)?.cursorType ?? "arrow";
}

const HOVER_FADE_IN_MS = 150;
const HOVER_FADE_OUT_MS = 200;
const DEFAULT_HOVER_DURATION_MS = 1200;
const MIN_HOVER_DURATION_MS = 600;

export interface ActiveHoverState {
	sample: CursorTelemetryPoint;
	alpha: number;
	startMs: number;
	endMs: number;
}

function smoothstep01(value: number) {
	const t = Math.min(1, Math.max(0, value));
	return t * t * (3 - 2 * t);
}

export function getActiveHoverState(
	samples: CursorTelemetryPoint[],
	timeMs: number,
): ActiveHoverState | null {
	if (samples.length === 0 || !Number.isFinite(timeMs)) {
		return null;
	}

	let lo = 0;
	let hi = samples.length - 1;
	while (lo < hi) {
		const mid = Math.ceil((lo + hi) / 2);
		if (samples[mid].timeMs <= timeMs) {
			lo = mid;
		} else {
			hi = mid - 1;
		}
	}

	if (samples[lo].timeMs > timeMs) {
		return null;
	}

	for (let index = lo; index >= 0; index -= 1) {
		const sample = samples[index];
		if (sample.timeMs > timeMs || sample.interactionType !== "hover") {
			continue;
		}

		const startMs = sample.timeMs;
		const rawEndMs =
			typeof sample.hoverEndMs === "number" && Number.isFinite(sample.hoverEndMs)
				? sample.hoverEndMs
				: startMs + DEFAULT_HOVER_DURATION_MS;
		const endMs = Math.max(startMs + MIN_HOVER_DURATION_MS, rawEndMs);

		if (timeMs < startMs || timeMs > endMs) {
			continue;
		}

		const fadeIn = smoothstep01((timeMs - startMs) / HOVER_FADE_IN_MS);
		const fadeOut = smoothstep01((endMs - timeMs) / HOVER_FADE_OUT_MS);
		return {
			sample,
			alpha: Math.min(fadeIn, fadeOut),
			startMs,
			endMs,
		};
	}

	return null;
}

export function getCursorVisualState(
	samples: CursorTelemetryPoint[],
	timeMs: number,
	clickBounceDuration: number,
	clickEffectDurationMs: number,
	style?: CursorStyle,
	clickBounce = 1,
	clickEffect: CursorClickEffectStyle = "none",
) {
	const press = getCursorPressState(samples, timeMs, clickBounceDuration);
	const clickEffectAgeMs = press.ageMs - clickBounceDuration * 0.5;
	let clickProgress = press.pressed
		? 0.75
		: press.releaseAgeMs !== null
			? 0.75 * Math.max(0, 1 - press.releaseAgeMs / clickEffectDurationMs)
			: clickEffectAgeMs >= 0
				? Math.max(0, 1 - clickEffectAgeMs / clickEffectDurationMs)
				: 0;
	if ((clickEffect === "ripple" || clickEffect === "burst") && press.sample) {
		// Each click is a short expanding pulse that fades completely, even
		// when the mouse remains held. Time-based progress also supports seeking.
		clickProgress = Math.max(0, 1 - press.ageMs / (clickEffectDurationMs * 0.5));
	}
	return {
		cursorType: resolvePixelGlovePose(
			style,
			findLatestStableCursorType(samples, timeMs),
			press.pressed ? 0 : press.ageMs,
			clickBounceDuration,
			clickBounce,
		),
		clickSample: clickEffect === "burst" ? press.downSample : press.sample,
		isPressed: press.pressed,
		clickBounceProgress: press.bounceProgress,
		clickProgress,
	};
}
