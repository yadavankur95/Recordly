import { redactSecrets, redactValue, type VariableContext } from "./variables";

export type LogLevel = "info" | "warn" | "error" | "debug" | "success";

export interface LogEntry {
	level: LogLevel;
	message: string;
	timestamp: string;
}

export interface LoggerOptions {
	logSecrets?: boolean;
	/** Optional hook called with each secret-redacted log entry for Studio UI streaming. */
	onEntry?: (entry: LogEntry) => void;
	/** Suppress console output (useful in unit tests). */
	silent?: boolean;
}

export class Logger {
	private readonly logSecrets: boolean;
	private readonly onEntry?: (entry: LogEntry) => void;
	private readonly silent: boolean;

	constructor(
		private readonly variableContext: VariableContext,
		options: LoggerOptions = {},
	) {
		this.logSecrets = options.logSecrets ?? false;
		this.onEntry = options.onEntry;
		this.silent = options.silent ?? false;
	}

	private formatMessage(message: string): string {
		return redactSecrets(message, this.variableContext, this.logSecrets);
	}

	private emit(level: LogLevel, message: string): void {
		this.onEntry?.({
			level,
			message,
			timestamp: new Date().toISOString(),
		});
	}

	info(message: string): void {
		const formatted = this.formatMessage(message);
		if (!this.silent) console.log(formatted);
		this.emit("info", formatted);
	}

	warn(message: string): void {
		const formatted = this.formatMessage(message);
		if (!this.silent) console.warn(formatted);
		this.emit("warn", formatted);
	}

	error(message: string): void {
		const formatted = this.formatMessage(message);
		if (!this.silent) console.error(formatted);
		this.emit("error", formatted);
	}

	debug(message: string): void {
		const formatted = this.formatMessage(message);
		if (!this.silent) console.debug(formatted);
		this.emit("debug", formatted);
	}

	logValue(label: string, value: string): void {
		const safeValue = redactValue(value, this.variableContext, this.logSecrets);
		this.info(`${label}: ${safeValue}`);
	}

	success(message: string): void {
		const formatted = this.formatMessage(message);
		if (!this.silent) console.log(`✓ ${formatted}`);
		this.emit("success", formatted);
	}
}

export function createLogger(
	variableContext: VariableContext,
	options: LoggerOptions = {},
): Logger {
	return new Logger(variableContext, options);
}
