export type CommandEchoMode = "print" | "type";

export const ANSI = {
	reset: "\x1b[0m",
	bold: "\x1b[1m",
	dim: "\x1b[2m",
	green: "\x1b[32m",
	cyan: "\x1b[36m",
	yellow: "\x1b[33m",
	blue: "\x1b[34m",
	magenta: "\x1b[35m",
	gray: "\x1b[90m",
} as const;

export type SecretRedactor = (value: string) => string;

export interface TerminalStyleOptions {
	colors?: boolean;
	prompt?: string;
	commandEcho?: CommandEchoMode;
	/** Milliseconds between characters when commandEcho is type. */
	typeDelay?: number;
}

export interface CommandLineOptions extends TerminalStyleOptions {
	redact?: SecretRedactor;
	logSecrets?: boolean;
}

function sleepMs(ms: number): Promise<void> {
	if (ms <= 0) {
		return Promise.resolve();
	}
	return new Promise((resolve) => {
		setTimeout(resolve, ms);
	});
}

export function redactCommand(command: string, options: CommandLineOptions): string {
	if (options.logSecrets || !options.redact) {
		return command;
	}
	return options.redact(command);
}

/** Format a shell prompt + command line, optionally with ANSI colors. */
export function formatCommandLine(command: string, options: CommandLineOptions = {}): string {
	const prompt = options.prompt ?? "$ ";
	const safeCommand = redactCommand(command, options);

	if (!options.colors) {
		return `${prompt}${safeCommand}\n`;
	}

	return `${ANSI.bold}${ANSI.green}${prompt}${ANSI.reset}${ANSI.cyan}${safeCommand}${ANSI.reset}\n`;
}

/** Emit command line to terminal recording — print instantly or type char-by-char. */
export async function emitCommandLine(
	command: string,
	write: (chunk: string) => void,
	options: CommandLineOptions = {},
): Promise<void> {
	const mode = options.commandEcho ?? "print";
	const prompt = options.prompt ?? "$ ";
	const safeCommand = redactCommand(command, options);

	if (mode === "print") {
		write(formatCommandLine(command, options));
		return;
	}

	const typeDelayMs = options.typeDelay ?? 35;

	if (options.colors) {
		write(`${ANSI.bold}${ANSI.green}${prompt}${ANSI.reset}`);
	} else {
		write(prompt);
	}

	for (const char of safeCommand) {
		if (options.colors) {
			write(`${ANSI.cyan}${char}${ANSI.reset}`);
		} else {
			write(char);
		}
		if (typeDelayMs > 0) {
			await sleepMs(typeDelayMs);
		}
	}

	write("\n");
}

/** Wrap plain text output with a subtle color (for demo polish). */
export function colorizeOutputLine(line: string, color: keyof typeof ANSI = "gray"): string {
	const code = ANSI[color];
	if (code === ANSI.reset || code === ANSI.bold || code === ANSI.dim) {
		return `${line}\n`;
	}
	return `${code}${line}${ANSI.reset}\n`;
}
