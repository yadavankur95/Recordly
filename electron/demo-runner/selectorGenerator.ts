import type { ElementMetadata, TargetCandidate, UiTargetSpec } from "./studioTypes";

const SCORES = {
	testId: 100,
	label: 90,
	placeholder: 85,
	roleAndName: 80,
	role: 70,
	css: 60,
	text: 50,
} as const;

function trim(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function candidate(target: UiTargetSpec, score: number, label: string): TargetCandidate {
	return { target, score, label };
}

/**
 * Generate ranked target candidates from picker metadata.
 * Priority: testId -> label -> placeholder -> role+name -> role -> css -> text.
 */
export function generateTargetCandidates(metadata: ElementMetadata): TargetCandidate[] {
	const candidates: TargetCandidate[] = [];

	const testId = trim(metadata.testId);
	if (testId) {
		candidates.push(candidate({ testId }, SCORES.testId, `testId: ${testId}`));
	}

	const label = trim(metadata.label);
	if (label) {
		candidates.push(candidate({ label }, SCORES.label, `label: ${label}`));
	}

	const placeholder = trim(metadata.placeholder);
	if (placeholder) {
		candidates.push(
			candidate({ placeholder }, SCORES.placeholder, `placeholder: ${placeholder}`),
		);
	}

	const role = trim(metadata.role);
	const name = trim(metadata.name);
	if (role && name) {
		candidates.push(
			candidate({ role, name }, SCORES.roleAndName, `role: ${role}, name: ${name}`),
		);
	}

	if (role && (metadata.roleCount ?? 1) === 1) {
		candidates.push(candidate({ role }, SCORES.role, `role: ${role}`));
	}

	const css = trim(metadata.css);
	if (css) {
		candidates.push(candidate({ css }, SCORES.css, `css: ${css}`));
	}

	const text = trim(metadata.text);
	if (text) {
		candidates.push(candidate({ text }, SCORES.text, `text: ${text}`));
	}

	return candidates.sort((a, b) => b.score - a.score);
}
