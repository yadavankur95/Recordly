import type { TargetCandidate } from "./studioTypes";

export type TargetCounter = (targets: TargetCandidate["target"][]) => Promise<number[]>;

/**
 * Annotate locator candidates with how many elements they match right now, and
 * re-rank them so the ones that actually work come first.
 *
 * The static score in `generateTargetCandidates` only encodes how *robust* a
 * strategy is in principle — it cannot know that `text: "values.yaml"` happens
 * to match five nav links on this particular page. Without this step the
 * recorder happily stores an ambiguous locator and the failure only surfaces
 * much later, as a Playwright strict mode violation mid-replay.
 *
 * Ordering: unique matches first (best static score wins ties), then ambiguous
 * ones (fewest matches first), then locators that match nothing.
 */
export async function verifyCandidates(
	candidates: TargetCandidate[],
	count: TargetCounter | undefined,
): Promise<TargetCandidate[]> {
	if (!count || candidates.length === 0) return candidates;

	let counts: number[];
	try {
		counts = await count(candidates.map((candidate) => candidate.target));
	} catch {
		// Verification is an improvement, never a prerequisite: if the page cannot
		// be queried (navigating, closed) fall back to the unverified ranking.
		return candidates;
	}

	const verified = candidates.map((candidate, index) => ({
		...candidate,
		matches: counts[index],
	}));

	return verified.sort((a, b) => rank(a) - rank(b) || b.score - a.score);
}

/** Lower is better: 0 = unique, 1 = ambiguous, 2 = matches nothing. */
function rank(candidate: TargetCandidate): number {
	if (candidate.matches === 1) return 0;
	if (candidate.matches === undefined) return 1;
	if (candidate.matches > 1) return 1;
	return 2;
}

/** The best candidate that matches exactly one element, if there is one. */
export function firstUnique(candidates: TargetCandidate[]): TargetCandidate | undefined {
	return candidates.find((candidate) => candidate.matches === 1);
}

/**
 * Narrow an ambiguous locator to a single element by index.
 *
 * Playwright's strict mode rejects a locator that matches several elements, but
 * the same locator plus `nth` is unambiguous, so a recording can still be saved
 * when no unique locator exists.
 */
export function disambiguate(candidate: TargetCandidate, index: number): TargetCandidate {
	return {
		...candidate,
		target: { ...candidate.target, nth: index },
		label: `${candidate.label} (match ${index + 1})`,
		matches: 1,
	};
}

/** A human explanation of why a locator is risky, or undefined when it is fine. */
export function describeAmbiguity(candidate: TargetCandidate | undefined): string | undefined {
	if (!candidate || candidate.matches === undefined || candidate.matches === 1) return undefined;
	if (candidate.matches === 0) {
		return "This locator does not match anything on the page right now, so replay will time out waiting for it.";
	}
	return `This locator matches ${candidate.matches} elements. Replay fails on ambiguous locators — choose a different locator, or pick which match to use.`;
}
