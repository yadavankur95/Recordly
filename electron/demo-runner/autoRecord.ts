import { describeAmbiguity, type TargetCounter, verifyCandidates } from "./candidateVerifier";
import type { AutoRecordEvent } from "./elementPicker";
import type { DemoStep, UiTarget } from "./schema";
import { generateTargetCandidates } from "./selectorGenerator";
import { buildUiStep } from "./stepBuilder";
import type { PickedElementPayload, TargetCandidate } from "./studioTypes";

export interface AutoRecordHandler {
	addStep: (step: DemoStep) => void;
	log: (message: string) => void;
	/** Reported when a step is recorded with a locator that replay will reject. */
	warn?: (message: string) => void;
	/**
	 * Counts how many elements each candidate locator matches on the live page.
	 * Without it, recording cannot tell a unique locator from an ambiguous one.
	 */
	countTargets?: TargetCounter;
	/**
	 * Called with the raw recorder event that produced the step, after `addStep`.
	 * Lets the caller persist the original event alongside the generated step so a
	 * recording can be traced back to what the user actually did.
	 */
	recordEvent?: (event: AutoRecordEvent) => void;
}

const DEBOUNCE_MS = 400;

/**
 * Turn recorder events into steps, debouncing rapid duplicates (double-firing
 * clicks) and keeping them in the order the user produced them.
 */
export function createAutoRecordProcessor(handler: AutoRecordHandler) {
	let lastSignature = "";
	let lastAt = 0;

	const process = async (event: AutoRecordEvent): Promise<void> => {
		const signature = JSON.stringify(event);
		const now = Date.now();
		if (signature === lastSignature && now - lastAt < DEBOUNCE_MS) {
			return;
		}
		lastSignature = signature;
		lastAt = now;

		// Persist the originating event next to the generated step.
		const emit = (step: DemoStep): void => {
			handler.addStep(step);
			handler.recordEvent?.(event);
		};

		if (event.kind === "goto") {
			emit(buildUiStep({ action: "goto", url: event.url, pause: 1 }));
			handler.log(`Auto-record: goto ${event.url}`);
			return;
		}

		if (event.kind === "press") {
			emit(buildUiStep({ action: "press", value: event.key, pause: 0.5 }));
			handler.log(`Auto-record: press ${event.key}`);
			return;
		}

		// Verify against the live page first so ambiguous locators are avoided or flagged.
		const candidates = await verifyCandidates(
			generateTargetCandidates(event.element as PickedElementPayload),
			handler.countTargets,
		);

		const best: TargetCandidate | undefined = candidates[0];
		const target = best?.target as UiTarget | undefined;
		if (!target) {
			handler.log("Auto-record: skipped — no locator for element");
			return;
		}

		const ambiguity = describeAmbiguity(best);
		if (ambiguity) {
			handler.warn?.(`Auto-record: ${ambiguity}`);
		}

		if (event.kind === "click") {
			emit(
				buildUiStep({
					action: "click",
					target,
					pause: 1,
					...(event.button ? { button: event.button } : {}),
				}),
			);
			handler.log(
				`Auto-record: ${event.button === "right" ? "right-click" : "click"} ${best.label}`,
			);
			return;
		}

		if (event.kind === "doubleClick") {
			emit(buildUiStep({ action: "doubleClick", target, pause: 1 }));
			handler.log(`Auto-record: doubleClick ${best.label}`);
			return;
		}

		if (event.kind === "select") {
			emit(buildUiStep({ action: "select", target, value: event.value, pause: 1 }));
			handler.log(`Auto-record: select "${event.value.slice(0, 40)}"`);
			return;
		}

		if (event.kind === "type") {
			emit(buildUiStep({ action: "type", target, value: event.value, pause: 1 }));
			handler.log(`Auto-record: type "${event.value.slice(0, 40)}"`);
		}
	};

	/**
	 * Each event arrives as its own page binding call, so they are handled
	 * concurrently. Serialising the processing keeps recorded steps in arrival order.
	 */
	let queue: Promise<void> = Promise.resolve();

	return (event: AutoRecordEvent): Promise<void> => {
		const run = queue.then(() => process(event));
		queue = run.catch(() => undefined);
		return run;
	};
}
