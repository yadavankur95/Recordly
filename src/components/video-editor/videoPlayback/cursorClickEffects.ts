import { Graphics } from "pixi.js";
import {
	type CursorClickEffectStyle,
	type CursorTelemetryPoint,
	DEFAULT_CURSOR_CLICK_EFFECT_COLOR,
	normalizeCursorClickEffectColor,
} from "../types";
import { type CursorViewportRect, projectCursorPositionToViewport } from "./cursorViewport";

export const DEFAULT_HOVER_HIGHLIGHT_COLOR = "#F59E0B";

export interface HoverHighlightRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export function getClickEffectColor(clickEffectColor: string) {
	const normalized = normalizeCursorClickEffectColor(clickEffectColor);
	return Number.parseInt(normalized.slice(1), 16);
}

export function getRippleMetrics(
	cursorSize: number,
	clickProgress: number,
	effectScale: number,
	effectOpacity: number,
) {
	const eased = 1 - Math.pow(clickProgress, 3);

	return {
		radius: Math.max(0.5, eased * cursorSize * 1.95 * effectScale),
		alpha: Math.max(0, Math.min(1, clickProgress * 0.35 * effectOpacity)),
	};
}

export function getBurstRays(cursorSize: number, clickProgress: number, effectScale: number) {
	const radius = Math.max(12, cursorSize * effectScale);
	const phase = Math.max(0, Math.min(1, 1 - clickProgress));
	const easeOut = (value: number) => 1 - (1 - value) ** 3;
	// Heads shoot out immediately; delayed tails follow so each ray stretches
	// from the click point, then contracts as it fades.
	const startRadius = Math.max(6, radius * 0.2);
	const headTravel = easeOut(phase);
	const tailTravel = easeOut(Math.max(0, (phase - 0.18) / 0.82));
	const inner = startRadius + radius * 1.7 * tailTravel;
	const outer = startRadius + radius * (0.12 + 1.7 * headTravel);
	return Array.from({ length: 10 }, (_, index) => {
		const angle = -Math.PI / 2 + (index * Math.PI * 2) / 10;
		return {
			x1: Math.cos(angle) * inner,
			y1: Math.sin(angle) * inner,
			x2: Math.cos(angle) * outer,
			y2: Math.sin(angle) * outer,
		};
	});
}

export function drawClickEffectGraphics(
	graphics: Graphics,
	effect: CursorClickEffectStyle,
	px: number,
	py: number,
	cursorSize: number,
	clickProgress: number,
	effectScale: number,
	effectOpacity: number,
	effectColor: string = DEFAULT_CURSOR_CLICK_EFFECT_COLOR,
) {
	graphics.clear();
	if (effect === "none" || clickProgress <= 0) {
		return;
	}

	const reveal = 1 - clickProgress;
	const alpha = clickProgress * effectOpacity;
	const color = getClickEffectColor(effectColor);
	const baseRadius = Math.max(12, cursorSize * 0.55 * effectScale);
	const strokeWidth = Math.max(2, cursorSize * 0.08);

	if (effect === "burst") {
		for (const ray of getBurstRays(cursorSize, clickProgress, effectScale)) {
			const dx = ray.x2 - ray.x1;
			const dy = ray.y2 - ray.y1;
			const length = Math.hypot(dx, dy);
			// Filled capsules avoid overlapping stroke-cap triangles in Pixi,
			// which otherwise become brighter than the Canvas export while fading.
			graphics.context
				.save()
				.transform(
					dx / length,
					dy / length,
					-dy / length,
					dx / length,
					px + ray.x1,
					py + ray.y1,
				)
				.beginPath()
				.roundRect(
					-strokeWidth / 2,
					-strokeWidth / 2,
					length + strokeWidth,
					strokeWidth,
					strokeWidth / 2,
				)
				.fill({ color, alpha })
				.restore();
		}
		return;
	}

	if (effect === "ripple") {
		const ripple = getRippleMetrics(cursorSize, clickProgress, effectScale, effectOpacity);
		graphics.circle(px, py, ripple.radius);
		graphics.fill({ color, alpha: ripple.alpha });
		return;
	}

	if (effect === "spotlight") {
		const glowRadius = baseRadius + reveal * cursorSize * effectScale;
		const innerRadius = Math.max(baseRadius * 0.72, glowRadius * 0.76);
		graphics.circle(px, py, glowRadius);
		graphics.stroke({ width: Math.max(1.25, strokeWidth * 0.68), color, alpha: alpha * 0.28 });
		graphics.circle(px, py, innerRadius);
		graphics.stroke({ width: Math.max(1.5, strokeWidth * 0.75), color, alpha: alpha * 0.5 });
		return;
	}

	const echoOuterRadius = baseRadius + reveal * cursorSize * 1.22 * effectScale;
	const echoInnerRadius = Math.max(baseRadius * 0.58, echoOuterRadius * 0.62);
	graphics.circle(px, py, echoOuterRadius);
	graphics.stroke({ width: strokeWidth, color, alpha: alpha * 0.72 });
	graphics.circle(px, py, echoInnerRadius);
	graphics.stroke({ width: Math.max(1.4, strokeWidth * 0.72), color, alpha: alpha * 0.42 });
	graphics.circle(px, py, Math.max(3, baseRadius * 0.18));
	graphics.fill({ color, alpha: alpha * 0.14 });
}

export function drawClickEffectOnCanvas(
	ctx: CanvasRenderingContext2D,
	effect: CursorClickEffectStyle,
	px: number,
	py: number,
	cursorSize: number,
	clickProgress: number,
	effectScale: number,
	effectOpacity: number,
	effectColor: string = DEFAULT_CURSOR_CLICK_EFFECT_COLOR,
) {
	if (effect === "none" || clickProgress <= 0) {
		return;
	}

	const reveal = 1 - clickProgress;
	const alpha = clickProgress * effectOpacity;
	const color = getClickEffectColor(effectColor);
	const strokeColor = `rgba(${(color >> 16) & 255}, ${(color >> 8) & 255}, ${color & 255}, `;
	const baseRadius = Math.max(12, cursorSize * 0.55 * effectScale);
	const strokeWidth = Math.max(2, cursorSize * 0.08);

	ctx.save();

	if (effect === "burst") {
		ctx.lineWidth = strokeWidth;
		ctx.lineCap = "round";
		ctx.strokeStyle = `${strokeColor}${alpha.toFixed(3)})`;
		ctx.beginPath();
		for (const ray of getBurstRays(cursorSize, clickProgress, effectScale)) {
			ctx.moveTo(px + ray.x1, py + ray.y1);
			ctx.lineTo(px + ray.x2, py + ray.y2);
		}
		ctx.stroke();
		ctx.restore();
		return;
	}

	if (effect === "ripple") {
		const ripple = getRippleMetrics(cursorSize, clickProgress, effectScale, effectOpacity);
		ctx.fillStyle = `${strokeColor}${ripple.alpha.toFixed(3)})`;
		ctx.beginPath();
		ctx.arc(px, py, ripple.radius, 0, Math.PI * 2);
		ctx.fill();
		ctx.restore();
		return;
	}

	if (effect === "spotlight") {
		const glowRadius = baseRadius + reveal * cursorSize * effectScale;
		const innerRadius = Math.max(baseRadius * 0.72, glowRadius * 0.76);
		ctx.lineWidth = Math.max(1.25, strokeWidth * 0.68);
		ctx.strokeStyle = `${strokeColor}${(alpha * 0.28).toFixed(3)})`;
		ctx.beginPath();
		ctx.arc(px, py, glowRadius, 0, Math.PI * 2);
		ctx.stroke();
		ctx.lineWidth = Math.max(1.5, strokeWidth * 0.75);
		ctx.strokeStyle = `${strokeColor}${(alpha * 0.5).toFixed(3)})`;
		ctx.beginPath();
		ctx.arc(px, py, innerRadius, 0, Math.PI * 2);
		ctx.stroke();
		ctx.restore();
		return;
	}

	const echoOuterRadius = baseRadius + reveal * cursorSize * 1.22 * effectScale;
	const echoInnerRadius = Math.max(baseRadius * 0.58, echoOuterRadius * 0.62);
	ctx.lineWidth = strokeWidth;
	ctx.strokeStyle = `${strokeColor}${(alpha * 0.72).toFixed(3)})`;
	ctx.beginPath();
	ctx.arc(px, py, echoOuterRadius, 0, Math.PI * 2);
	ctx.stroke();
	ctx.lineWidth = Math.max(1.4, strokeWidth * 0.72);
	ctx.strokeStyle = `${strokeColor}${(alpha * 0.42).toFixed(3)})`;
	ctx.beginPath();
	ctx.arc(px, py, echoInnerRadius, 0, Math.PI * 2);
	ctx.stroke();
	ctx.fillStyle = `${strokeColor}${(alpha * 0.14).toFixed(3)})`;
	ctx.beginPath();
	ctx.arc(px, py, Math.max(3, baseRadius * 0.18), 0, Math.PI * 2);
	ctx.fill();
	ctx.restore();
}

export function projectHoverBoundsToViewport(
	targetBounds: CursorTelemetryPoint["targetBounds"] | undefined,
	viewport: CursorViewportRect,
): HoverHighlightRect | null {
	if (
		!targetBounds ||
		targetBounds.width <= 0 ||
		targetBounds.height <= 0 ||
		viewport.width <= 0 ||
		viewport.height <= 0
	) {
		return null;
	}

	if (
		viewport.sourceCrop &&
		(viewport.sourceCrop.width <= 0 || viewport.sourceCrop.height <= 0)
	) {
		return null;
	}

	const halfWidth = targetBounds.width / 2;
	const halfHeight = targetBounds.height / 2;
	const topLeft = projectCursorPositionToViewport(
		{ cx: targetBounds.cx - halfWidth, cy: targetBounds.cy - halfHeight },
		viewport.sourceCrop,
	);
	const bottomRight = projectCursorPositionToViewport(
		{ cx: targetBounds.cx + halfWidth, cy: targetBounds.cy + halfHeight },
		viewport.sourceCrop,
	);

	const x = viewport.x + topLeft.cx * viewport.width;
	const y = viewport.y + topLeft.cy * viewport.height;
	const width = (bottomRight.cx - topLeft.cx) * viewport.width;
	const height = (bottomRight.cy - topLeft.cy) * viewport.height;

	if (
		width <= 0 ||
		height <= 0 ||
		x + width < viewport.x ||
		x > viewport.x + viewport.width ||
		y + height < viewport.y ||
		y > viewport.y + viewport.height
	) {
		return null;
	}

	return { x, y, width, height };
}

function resolveHoverHighlightStyle(cursorSize: number, alpha: number, color: string) {
	const clampedAlpha = Math.max(0, Math.min(1, alpha));
	const normalized = normalizeCursorClickEffectColor(color, DEFAULT_HOVER_HIGHLIGHT_COLOR);
	const hexColor = Number.parseInt(normalized.slice(1), 16);
	const safeSize = Math.max(8, cursorSize);
	const strokeWidth = Math.max(1.5, Math.min(3, safeSize * 0.06));
	const pad = Math.max(4, Math.min(8, safeSize * 0.14));

	return {
		alpha: clampedAlpha,
		hexColor,
		rgbaPrefix: `rgba(${(hexColor >> 16) & 255}, ${(hexColor >> 8) & 255}, ${hexColor & 255}, `,
		strokeWidth,
		pad,
		outerRadius: Math.max(14, safeSize * 0.65),
		innerRadius: Math.max(10, safeSize * 0.45),
	};
}

function getPaddedHoverRect(hoverRect: HoverHighlightRect, pad: number) {
	const x = hoverRect.x - pad;
	const y = hoverRect.y - pad;
	const width = hoverRect.width + pad * 2;
	const height = hoverRect.height + pad * 2;
	const radius = Math.min(12, Math.max(4, Math.min(width, height) * 0.2));
	return { x, y, width, height, radius };
}

function traceRoundedRect(
	ctx: CanvasRenderingContext2D,
	x: number,
	y: number,
	width: number,
	height: number,
	radius: number,
) {
	const r = Math.max(0, Math.min(radius, width / 2, height / 2));
	ctx.beginPath();
	ctx.moveTo(x + r, y);
	ctx.lineTo(x + width - r, y);
	ctx.quadraticCurveTo(x + width, y, x + width, y + r);
	ctx.lineTo(x + width, y + height - r);
	ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
	ctx.lineTo(x + r, y + height);
	ctx.quadraticCurveTo(x, y + height, x, y + height - r);
	ctx.lineTo(x, y + r);
	ctx.quadraticCurveTo(x, y, x + r, y);
	ctx.closePath();
}

export function drawHoverHighlightGraphics(
	graphics: Graphics,
	hoverRect: HoverHighlightRect | null,
	cursorPx: { x: number; y: number },
	cursorSize: number,
	alpha: number,
	color: string = DEFAULT_HOVER_HIGHLIGHT_COLOR,
) {
	graphics.clear();
	if (!Number.isFinite(alpha) || alpha <= 0) {
		return;
	}

	const style = resolveHoverHighlightStyle(cursorSize, alpha, color);
	if (hoverRect && hoverRect.width > 0 && hoverRect.height > 0) {
		const rect = getPaddedHoverRect(hoverRect, style.pad);
		graphics.roundRect(rect.x, rect.y, rect.width, rect.height, rect.radius);
		graphics.fill({ color: style.hexColor, alpha: style.alpha * 0.12 });
		graphics.roundRect(rect.x, rect.y, rect.width, rect.height, rect.radius);
		graphics.stroke({
			width: style.strokeWidth * 2.2,
			color: style.hexColor,
			alpha: style.alpha * 0.2,
		});
		graphics.roundRect(rect.x, rect.y, rect.width, rect.height, rect.radius);
		graphics.stroke({
			width: style.strokeWidth,
			color: style.hexColor,
			alpha: style.alpha * 0.85,
		});
		return;
	}

	graphics.circle(cursorPx.x, cursorPx.y, style.outerRadius);
	graphics.fill({ color: style.hexColor, alpha: style.alpha * 0.08 });
	graphics.circle(cursorPx.x, cursorPx.y, style.outerRadius);
	graphics.stroke({
		width: style.strokeWidth * 1.6,
		color: style.hexColor,
		alpha: style.alpha * 0.24,
	});
	graphics.circle(cursorPx.x, cursorPx.y, style.innerRadius);
	graphics.stroke({
		width: style.strokeWidth,
		color: style.hexColor,
		alpha: style.alpha * 0.72,
	});
}

export function drawHoverHighlightOnCanvas(
	ctx: CanvasRenderingContext2D,
	hoverRect: HoverHighlightRect | null,
	cursorPx: { x: number; y: number },
	cursorSize: number,
	alpha: number,
	color: string = DEFAULT_HOVER_HIGHLIGHT_COLOR,
) {
	if (!Number.isFinite(alpha) || alpha <= 0) {
		return;
	}

	const style = resolveHoverHighlightStyle(cursorSize, alpha, color);
	ctx.save();

	if (hoverRect && hoverRect.width > 0 && hoverRect.height > 0) {
		const rect = getPaddedHoverRect(hoverRect, style.pad);
		traceRoundedRect(ctx, rect.x, rect.y, rect.width, rect.height, rect.radius);
		ctx.fillStyle = `${style.rgbaPrefix}${(style.alpha * 0.12).toFixed(3)})`;
		ctx.fill();

		ctx.lineWidth = style.strokeWidth * 2.2;
		ctx.strokeStyle = `${style.rgbaPrefix}${(style.alpha * 0.2).toFixed(3)})`;
		ctx.stroke();

		ctx.lineWidth = style.strokeWidth;
		ctx.strokeStyle = `${style.rgbaPrefix}${(style.alpha * 0.85).toFixed(3)})`;
		ctx.stroke();
		ctx.restore();
		return;
	}

	ctx.beginPath();
	ctx.arc(cursorPx.x, cursorPx.y, style.outerRadius, 0, Math.PI * 2);
	ctx.fillStyle = `${style.rgbaPrefix}${(style.alpha * 0.08).toFixed(3)})`;
	ctx.fill();
	ctx.lineWidth = style.strokeWidth * 1.6;
	ctx.strokeStyle = `${style.rgbaPrefix}${(style.alpha * 0.24).toFixed(3)})`;
	ctx.stroke();

	ctx.beginPath();
	ctx.arc(cursorPx.x, cursorPx.y, style.innerRadius, 0, Math.PI * 2);
	ctx.lineWidth = style.strokeWidth;
	ctx.strokeStyle = `${style.rgbaPrefix}${(style.alpha * 0.72).toFixed(3)})`;
	ctx.stroke();
	ctx.restore();
}
