/**
 * True for errors that only mean "the page moved on".
 *
 * A navigation tears down the execution context while an `evaluate` is in
 * flight, and a closed popup does the same. These are expected during recording
 * and replay (a click that signs in navigates immediately) and must never be
 * reported as a failure of the step that happened to be running.
 */
export function isTransientPageError(error: unknown): boolean {
	const message = error instanceof Error ? error.message : String(error);
	return (
		message.includes("Execution context was destroyed") ||
		message.includes("Target closed") ||
		message.includes("Target crashed") ||
		message.includes("has been closed") ||
		message.includes("Cannot find context with specified id") ||
		message.includes("frame was detached")
	);
}

/** Turn raw Playwright launch failures into actionable messages for the UI. */
export function formatPlaywrightError(error: unknown): string {
	const message = error instanceof Error ? error.message : String(error);

	if (
		message.includes("Executable doesn't exist") ||
		message.includes("playwright install") ||
		message.includes("chrome-headless-shell")
	) {
		return "Playwright Chromium is not installed. Install Playwright Chromium from Demo Studio or use a detected system browser, then try again.";
	}

	const firstLine = message.split("\n")[0]?.trim() ?? message;
	return firstLine.replace(/^browserType\.launch:\s*/i, "").replace(/^electron\.launch:\s*/i, "");
}
