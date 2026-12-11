import type { FrameLocator, Locator, Page } from "playwright";
import type { UiTargetSpec } from "./studioTypes";

export type Target = UiTargetSpec;

export class LocatorResolutionError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LocatorResolutionError";
	}
}

type LocatorRoot = Page | FrameLocator;

function resolveRoot(page: Page, frameSelectors?: string[]): LocatorRoot {
	let root: LocatorRoot = page;
	if (frameSelectors) {
		for (const selector of frameSelectors) {
			root = root.frameLocator(selector);
		}
	}
	return root;
}

/**
 * Resolve a target definition to a Playwright locator.
 * Priority: testId -> css -> label -> placeholder -> role+name -> role -> text -> name-only.
 */
export function resolveLocator(page: Page, target: Target): Locator {
	const root = resolveRoot(page, target.frameSelectors);
	const exactOption = target.exact !== undefined ? { exact: target.exact } : undefined;

	if (target.testId) {
		return applyDisambiguation(root.getByTestId(target.testId), target);
	}

	if (target.css) {
		return applyDisambiguation(root.locator(target.css), target);
	}

	if (target.label) {
		const locator = exactOption
			? root.getByLabel(target.label, exactOption)
			: root.getByLabel(target.label);
		return applyDisambiguation(locator, target);
	}

	if (target.placeholder) {
		const locator = exactOption
			? root.getByPlaceholder(target.placeholder, exactOption)
			: root.getByPlaceholder(target.placeholder);
		return applyDisambiguation(locator, target);
	}

	if (target.role && target.name) {
		const roleOptions = exactOption
			? { name: target.name, ...exactOption }
			: { name: target.name };
		return applyDisambiguation(
			root.getByRole(target.role as Parameters<Page["getByRole"]>[0], roleOptions),
			target,
		);
	}

	if (target.role) {
		return applyDisambiguation(
			root.getByRole(target.role as Parameters<Page["getByRole"]>[0]),
			target,
		);
	}

	if (target.text) {
		const locator = exactOption
			? root.getByText(target.text, exactOption)
			: root.getByText(target.text);
		return applyDisambiguation(locator, target);
	}

	if (target.name) {
		const locator = exactOption
			? root.getByText(target.name, exactOption)
			: root.getByText(target.name);
		return applyDisambiguation(locator, target);
	}

	throw new LocatorResolutionError(
		"Target must include at least one locator strategy (text, role, name, testId, css, label, or placeholder).",
	);
}

/**
 * Resolve a target locator, trying `target.fallbacks` in order if the primary
 * locator matches zero elements (`count === 0`). Returns the primary locator if
 * no fallback matches so callers report the primary target on failure.
 */
export async function resolveLocatorWithFallback(page: Page, target: Target): Promise<Locator> {
	const primary = resolveLocator(page, target);
	if (!target.fallbacks || target.fallbacks.length === 0) {
		return primary;
	}

	if ((await primary.count()) > 0) {
		return primary;
	}

	for (const fallback of target.fallbacks) {
		const candidateTarget: Target =
			fallback.frameSelectors !== undefined || target.frameSelectors === undefined
				? fallback
				: { ...fallback, frameSelectors: target.frameSelectors };
		const candidate = resolveLocator(page, candidateTarget);
		if ((await candidate.count()) > 0) {
			return candidate;
		}
	}

	return primary;
}

function applyDisambiguation(locator: Locator, target: Target): Locator {
	if (target.nth !== undefined) {
		return locator.nth(target.nth);
	}
	if (target.first) {
		return locator.first();
	}
	return locator;
}

/** Count how many elements a target resolves to on the live page. */
export async function countMatches(page: Page, target: Target): Promise<number> {
	try {
		const locator = await resolveLocatorWithFallback(page, target);
		return await locator.count();
	} catch {
		return 0;
	}
}

export interface TargetValidation {
	missing: boolean;
	ambiguous: boolean;
	count: number;
}

/** Validate a recorded target against the live page. */
export async function validateTarget(page: Page, target: Target): Promise<TargetValidation> {
	const count = await countMatches(page, target);
	return {
		missing: count === 0,
		ambiguous: count > 1,
		count,
	};
}
