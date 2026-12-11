/** Escape a path or argument for single-quoted POSIX shell execution on macOS/Linux. */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Run a command from {@link cwd} and persist the resulting directory to {@link cwdFile}.
 * Uses newline-separated statements so multi-line commands with `\` continuations are safe.
 * Skips pwd capture when the command uses `exec` (shell is replaced).
 */
export function wrapCommandWithCwd(command: string, cwd: string, cwdFile: string): string {
	const quotedCwd = shellQuote(cwd);
	const quotedFile = shellQuote(cwdFile);

	// Match shell builtin `exec` only at command/statement start, not subcommands like `kubectl exec`.
	if (/^\s*exec\b|[;&|\n]\s*exec\b/.test(command)) {
		return `cd ${quotedCwd} && ${command}`;
	}

	return `cd ${quotedCwd} || exit 1\n${command}\npwd > ${quotedFile}`;
}
