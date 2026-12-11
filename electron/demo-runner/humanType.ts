import type { Locator } from "playwright";

/** Default inter-key delay in milliseconds. */
export const DEFAULT_TYPE_DELAY_MS = 80;

/** Click a field then type character-by-character like a human. */
export async function humanType(
	locator: Locator,
	text: string,
	delay = DEFAULT_TYPE_DELAY_MS,
	clear = false,
): Promise<void> {
	await locator.click();
	if (clear) {
		await locator.clear();
	}
	if (delay <= 0) {
		await locator.fill(text);
		return;
	}
	await locator.pressSequentially(text, { delay });
}
