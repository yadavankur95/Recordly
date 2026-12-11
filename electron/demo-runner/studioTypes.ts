export interface UiTargetBaseSpec {
	text?: string;
	role?: string;
	name?: string;
	testId?: string;
	css?: string;
	label?: string;
	placeholder?: string;
	first?: boolean;
	nth?: number;
	exact?: boolean;
	frameSelectors?: string[];
}

export interface UiTargetSpec extends UiTargetBaseSpec {
	fallbacks?: UiTargetSpec[];
}

/** Metadata collected by the in-page element picker. */
export interface ElementMetadata {
	testId?: string;
	role?: string;
	name?: string;
	label?: string;
	placeholder?: string;
	css?: string;
	text?: string;
	tagName?: string;
	roleCount?: number;
}

export interface ElementRect {
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface PickedElementPayload extends ElementMetadata {
	rect?: ElementRect;
}

export interface TargetCandidate {
	target: UiTargetSpec;
	score: number;
	label: string;
	/**
	 * How many elements this locator matches on the live page at record time.
	 *
	 * `1` is safe. `0` means the locator does not work at all, and anything above
	 * `1` is a Playwright strict mode violation waiting to happen at replay.
	 * Undefined when the page could not be queried.
	 */
	matches?: number;
}

export interface PickerModes {
	pickMode: boolean;
	recordMode: boolean;
}

export type AutoRecordEvent =
	| { kind: "click"; element: PickedElementPayload; button?: "left" | "right" | "middle" }
	| { kind: "doubleClick"; element: PickedElementPayload }
	| { kind: "type"; element: PickedElementPayload; value: string }
	| { kind: "select"; element: PickedElementPayload; value: string }
	| { kind: "press"; key: string }
	| { kind: "goto"; url: string };

export interface ElementPickedPayload {
	element: PickedElementPayload;
	candidates: TargetCandidate[];
}

export interface StudioSessionState {
	launched: boolean;
	pickMode: boolean;
	recordMode: boolean;
	currentUrl?: string;
}

/** What the recorder/replay engine is currently doing, surfaced in the UI. */
export type StudioMode = "idle" | "recording" | "picking" | "replaying";
