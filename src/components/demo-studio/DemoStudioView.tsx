import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import {
	ArrowSquareOut,
	CaretDown,
	CaretUpIcon,
	CheckCircleIcon,
	Cursor,
	Disk,
	DownloadSimple,
	FilmSlate,
	FolderOpen,
	GearSix,
	Pause,
	Play,
	Plus,
	Trash,
	UploadSimple,
	VideoCamera,
	WarningCircleIcon,
	X,
} from "@/components/ui/icons";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import type {
	DemoStudioBrowserKind,
	DemoStudioEvent,
	DemoStudioKokoroStatus,
	DemoStudioLogEntry,
	DemoStudioOllamaStatus,
	DemoStudioPickedElement,
	DemoStudioPlaywrightStatus,
	DemoStudioProject,
	DemoStudioProjectSummary,
	DemoStudioRunProgress,
	DemoStudioSessionState,
	DemoStudioSettings,
	DemoStudioStage,
	DemoStudioStep,
	DemoStudioTarget,
} from "@/shared/demoStudioTypes";
import { createDefaultStage, demoRunnerApi } from "./demoRunnerApi";
import { type KokoroInstallProgressState, NarrationPanel } from "./NarrationPanel";
import { StageTree } from "./StageTree";
import { StepInspector } from "./StepInspector";

export interface DemoStudioViewProps {
	onOpenRecordlyProject: (projectPath: string) => Promise<unknown>;
}

const DEFAULT_STUDIO_SETTINGS: DemoStudioSettings = {
	browser: {
		browser: "chromium",
		url: "https://example.com",
		width: 1920,
		height: 1080,
		headless: false,
	},
	terminal: {
		cols: 100,
		rows: 30,
		colors: true,
		commandEcho: "type",
		backgroundColor: "#0f172a",
		foregroundColor: "#e2e8f0",
		wordWrap: true,
	},
};

const TARGETLESS_UI_ACTIONS = new Set(["goto", "spaNavigate", "evaluate", "pause"]);

/**
 * Apply a picked target locator to a UI step when its target slot is empty.
 * `wait` steps store their locator under `condition.target` instead of `target`.
 */
export function applyPickedTargetToStep(
	step: DemoStudioStep,
	target: DemoStudioTarget,
): DemoStudioStep {
	if (step.type !== "ui" || TARGETLESS_UI_ACTIONS.has(step.action)) {
		return step;
	}
	if (step.action === "wait") {
		const hasConditionTarget =
			step.condition?.target && Object.keys(step.condition.target).length > 0;
		if (hasConditionTarget) return step;
		return {
			...step,
			condition: {
				type: "visible",
				target,
				...(step.condition?.timeout !== undefined
					? { timeout: step.condition.timeout }
					: {}),
			},
		};
	}
	const hasTarget = step.target && Object.keys(step.target).length > 0;
	if (hasTarget) return step;
	return { ...step, target };
}

export interface StartDemoProjectRunParams {
	activeProject: DemoStudioProject | null;
	dirty: boolean;
	isRunning: boolean;
	stageName?: string;
	persistProject: (project: DemoStudioProject) => Promise<DemoStudioProject>;
	runProject?: (options: {
		projectDir?: string;
		stageName?: string;
	}) => Promise<{ runId: string }>;
	setLogsOpen: (open: boolean) => void;
	setRunProgress: (
		updater:
			| DemoStudioRunProgress
			| null
			| ((current: DemoStudioRunProgress | null) => DemoStudioRunProgress | null),
	) => void;
	onError: (message: string) => void;
}

/**
 * Persist unsaved edits (if dirty) and start a full or single-stage demo recording run.
 */
export async function startDemoProjectRun({
	activeProject,
	dirty,
	isRunning,
	stageName,
	persistProject,
	runProject = demoRunnerApi.runProject,
	setLogsOpen,
	setRunProgress,
	onError,
}: StartDemoProjectRunParams): Promise<boolean> {
	if (!activeProject || isRunning) return false;
	try {
		const saved = dirty ? await persistProject(activeProject) : activeProject;
		setLogsOpen(true);
		setRunProgress({
			runId: "pending",
			status: "preparing",
			...(stageName ? { stageName } : {}),
			message: stageName ? `Preparing stage "${stageName}" run…` : "Preparing demo run…",
		});
		const result = await runProject({
			projectDir: saved.projectDir,
			...(stageName ? { stageName } : {}),
		});
		setRunProgress((current) =>
			current?.runId === "pending" ? { ...current, runId: result.runId } : current,
		);
		return true;
	} catch (error) {
		setRunProgress(null);
		onError(error instanceof Error ? error.message : String(error));
		return false;
	}
}

function mergeProjectSettings(settings?: DemoStudioSettings): DemoStudioSettings {
	return {
		...DEFAULT_STUDIO_SETTINGS,
		...settings,
		browser: {
			...DEFAULT_STUDIO_SETTINGS.browser,
			...settings?.browser,
			electron: {
				...settings?.browser?.electron,
			},
		},
		terminal: {
			...DEFAULT_STUDIO_SETTINGS.terminal,
			...settings?.terminal,
		},
	};
}

function SettingsPopover({
	settings,
	onChange,
	onPickElectronApp,
}: {
	settings: DemoStudioSettings;
	onChange: (next: DemoStudioSettings) => void;
	onPickElectronApp: () => Promise<void>;
}) {
	const browserCfg = settings.browser ?? {};
	const terminalCfg = settings.terminal ?? {};
	const browserKind: DemoStudioBrowserKind = browserCfg.browser ?? "chromium";

	const updateBrowser = (patch: Partial<NonNullable<DemoStudioSettings["browser"]>>) => {
		onChange({
			...settings,
			browser: { ...browserCfg, ...patch },
		});
	};

	const updateTerminal = (patch: Partial<NonNullable<DemoStudioSettings["terminal"]>>) => {
		onChange({
			...settings,
			terminal: { ...terminalCfg, ...patch },
		});
	};

	return (
		<Popover>
			<PopoverTrigger asChild>
				<Button variant="secondary" size="sm" className="h-8 gap-1.5 text-xs">
					<GearSix className="size-3.5" />
					Settings
				</Button>
			</PopoverTrigger>
			<PopoverContent align="end" className="w-[380px] space-y-3 p-4">
				<div className="space-y-2">
					<h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
						Browser / App Target
					</h3>
					<div className="grid grid-cols-2 gap-2">
						<div>
							<label className="mb-1 block text-[11px] text-muted-foreground">
								Runtime
							</label>
							<Select
								aria-label="Target browser runtime"
								value={browserKind}
								onValueChange={(value) =>
									updateBrowser({ browser: value as DemoStudioBrowserKind })
								}
							>
								<SelectTrigger className="h-8 text-xs">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									<SelectItem value="chromium">Chromium</SelectItem>
									<SelectItem value="firefox">Firefox</SelectItem>
									<SelectItem value="webkit">WebKit</SelectItem>
									<SelectItem value="electron">Electron App</SelectItem>
								</SelectContent>
							</Select>
						</div>
						<div className="grid grid-cols-2 gap-1.5">
							<div>
								<label className="mb-1 block text-[11px] text-muted-foreground">
									Width
								</label>
								<Input
									aria-label="Viewport width"
									type="number"
									value={String(browserCfg.width ?? 1920)}
									onChange={(event) => {
										const width = Number.parseInt(event.target.value, 10);
										updateBrowser({
											width: Number.isFinite(width) ? width : 1920,
										});
									}}
									className="h-8 text-xs"
								/>
							</div>
							<div>
								<label className="mb-1 block text-[11px] text-muted-foreground">
									Height
								</label>
								<Input
									aria-label="Viewport height"
									type="number"
									value={String(browserCfg.height ?? 1080)}
									onChange={(event) => {
										const height = Number.parseInt(event.target.value, 10);
										updateBrowser({
											height: Number.isFinite(height) ? height : 1080,
										});
									}}
									className="h-8 text-xs"
								/>
							</div>
						</div>
					</div>

					{browserKind === "electron" ? (
						<div className="space-y-1.5">
							<label className="block text-[11px] text-muted-foreground">
								Electron .app or Executable
							</label>
							<div className="flex items-center gap-1.5">
								<Input
									aria-label="Electron app path"
									value={
										browserCfg.electron?.app ??
										browserCfg.electron?.executablePath ??
										""
									}
									onChange={(event) =>
										updateBrowser({
											electron: {
												...browserCfg.electron,
												app: event.target.value || undefined,
											},
										})
									}
									placeholder="/Applications/MyApp.app"
									className="h-8 flex-1 font-mono text-xs"
								/>
								<Button
									variant="outline"
									size="sm"
									className="h-8 shrink-0 px-2.5 text-xs"
									onClick={() => void onPickElectronApp()}
								>
									Browse…
								</Button>
							</div>
						</div>
					) : (
						<div>
							<label className="mb-1 block text-[11px] text-muted-foreground">
								Start URL
							</label>
							<Input
								aria-label="Start URL"
								value={browserCfg.url ?? ""}
								onChange={(event) =>
									updateBrowser({ url: event.target.value || undefined })
								}
								placeholder="https://app.example.com"
								className="h-8 font-mono text-xs"
							/>
						</div>
					)}
				</div>

				<div className="space-y-2 border-t border-default/40 pt-3">
					<h3 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
						Terminal Renderer
					</h3>
					<div className="grid grid-cols-2 gap-2">
						<div>
							<label className="mb-1 block text-[11px] text-muted-foreground">
								Columns
							</label>
							<Input
								aria-label="Terminal cols"
								type="number"
								value={String(terminalCfg.cols ?? 100)}
								onChange={(event) => {
									const cols = Number.parseInt(event.target.value, 10);
									updateTerminal({ cols: Number.isFinite(cols) ? cols : 100 });
								}}
								className="h-8 text-xs"
							/>
						</div>
						<div>
							<label className="mb-1 block text-[11px] text-muted-foreground">
								Rows
							</label>
							<Input
								aria-label="Terminal rows"
								type="number"
								value={String(terminalCfg.rows ?? 30)}
								onChange={(event) => {
									const rows = Number.parseInt(event.target.value, 10);
									updateTerminal({ rows: Number.isFinite(rows) ? rows : 30 });
								}}
								className="h-8 text-xs"
							/>
						</div>
						<div>
							<label className="mb-1 block text-[11px] text-muted-foreground">
								Background
							</label>
							<Input
								aria-label="Terminal background color"
								value={terminalCfg.backgroundColor ?? "#0f172a"}
								onChange={(event) =>
									updateTerminal({ backgroundColor: event.target.value })
								}
								className="h-8 font-mono text-xs"
							/>
						</div>
						<div>
							<label className="mb-1 block text-[11px] text-muted-foreground">
								Foreground
							</label>
							<Input
								aria-label="Terminal foreground color"
								value={terminalCfg.foregroundColor ?? "#e2e8f0"}
								onChange={(event) =>
									updateTerminal({ foregroundColor: event.target.value })
								}
								className="h-8 font-mono text-xs"
							/>
						</div>
					</div>
					<div className="pt-1">
						<Switch
							checked={terminalCfg.wordWrap ?? true}
							onCheckedChange={(checked) => updateTerminal({ wordWrap: checked })}
						>
							<span className="text-xs">Word wrap terminal lines</span>
						</Switch>
					</div>
				</div>
			</PopoverContent>
		</Popover>
	);
}

function PlaywrightSetupBanner({
	status,
	installing,
	progress,
	onInstall,
}: {
	status: DemoStudioPlaywrightStatus;
	installing: boolean;
	progress: { message: string; percent?: number } | null;
	onInstall: () => Promise<void>;
}) {
	if (status.ready) return null;

	return (
		<div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs">
			<div className="min-w-0 flex-1 space-y-1">
				<div className="flex items-center gap-1.5 font-semibold text-foreground">
					<WarningCircleIcon className="size-4 shrink-0 text-amber-500" />
					<span>Playwright Chromium is not installed in app data</span>
				</div>
				<p className="text-muted-foreground">
					Browsers directory: <code className="font-mono">{status.browsersDir}</code>
					{status.systemBrowsers.length > 0 && (
						<span>
							{" "}
							· Detected system browsers:{" "}
							{status.systemBrowsers.map((b) => b.name).join(", ")}
						</span>
					)}
				</p>
				{installing && progress && (
					<div className="space-y-1 pt-1">
						<div className="h-1.5 w-full max-w-md overflow-hidden rounded-full bg-default/40">
							<div
								className="h-full bg-primary transition-all"
								style={{
									width: `${Math.min(100, Math.max(8, progress.percent ?? 15))}%`,
								}}
							/>
						</div>
						<p className="text-[11px] text-muted-foreground">{progress.message}</p>
					</div>
				)}
			</div>
			<Button
				variant="default"
				size="sm"
				className="h-8 shrink-0 gap-1.5 text-xs"
				disabled={installing}
				onClick={() => void onInstall()}
			>
				<DownloadSimple className="size-3.5" />
				{installing ? "Downloading Chromium…" : "Download Chromium"}
			</Button>
		</div>
	);
}

function RunProgressAndLogs({
	runProgress,
	logs,
	logsOpen,
	onToggleLogs,
	onClearLogs,
	onOpenRecordlyProject,
}: {
	runProgress: DemoStudioRunProgress | null;
	logs: DemoStudioLogEntry[];
	logsOpen: boolean;
	onToggleLogs: () => void;
	onClearLogs: () => void;
	onOpenRecordlyProject: (projectPath: string) => void;
}) {
	if (!runProgress && logs.length === 0) return null;

	const isError = runProgress?.status === "failed";
	const isDone = runProgress?.status === "completed";

	return (
		<div className="shrink-0 space-y-1.5 border-t border-default/40 bg-surface-secondary/40 px-3 py-2">
			<div className="flex flex-wrap items-center justify-between gap-2 text-xs">
				<div className="flex min-w-0 items-center gap-2">
					{runProgress ? (
						<>
							{isError ? (
								<WarningCircleIcon className="size-4 shrink-0 text-danger" />
							) : isDone ? (
								<CheckCircleIcon className="size-4 shrink-0 text-emerald-500" />
							) : (
								<FilmSlate className="size-4 shrink-0 text-primary" />
							)}
							<span className="font-semibold capitalize">{runProgress.status}</span>
							{runProgress.stageName && (
								<span className="rounded bg-default/40 px-1.5 py-0.5 font-mono text-[11px]">
									{runProgress.stageName}
								</span>
							)}
							{runProgress.stepIndex !== undefined &&
								runProgress.totalSteps !== undefined && (
									<span className="text-muted-foreground">
										Step {runProgress.stepIndex + 1}/{runProgress.totalSteps}
									</span>
								)}
							<span className="truncate text-muted-foreground">
								{runProgress.error ?? runProgress.message}
							</span>
						</>
					) : (
						<span className="text-muted-foreground">Run logs ready</span>
					)}
				</div>

				<div className="flex items-center gap-1.5">
					{runProgress?.recordlyProjectPath && (
						<Button
							variant="default"
							size="sm"
							className="h-7 gap-1 px-2.5 text-xs"
							onClick={() => onOpenRecordlyProject(runProgress.recordlyProjectPath!)}
						>
							<ArrowSquareOut className="size-3.5" />
							Open in Editor
						</Button>
					)}
					<Button
						variant="ghost"
						size="sm"
						className="h-7 gap-1 px-2 text-xs"
						onClick={onToggleLogs}
					>
						{logsOpen ? (
							<CaretDown className="size-3.5" />
						) : (
							<CaretUpIcon className="size-3.5" />
						)}
						Logs ({logs.length})
					</Button>
				</div>
			</div>

			{logsOpen && (
				<div className="rounded-xl border border-default/40 bg-background/80 p-2">
					<div className="mb-1 flex items-center justify-between text-[11px] text-muted-foreground">
						<span>Secret-redacted runner output</span>
						<Button
							variant="ghost"
							size="sm"
							className="h-6 px-2 text-[11px]"
							onClick={onClearLogs}
						>
							Clear
						</Button>
					</div>
					<div className="custom-scrollbar max-h-36 space-y-0.5 overflow-y-auto font-mono text-[11px]">
						{logs.length === 0 ? (
							<p className="py-2 text-center text-muted-foreground">
								No log entries yet.
							</p>
						) : (
							logs.map((entry) => (
								<div
									key={entry.id}
									className={cn(
										"flex gap-2 break-all",
										entry.level === "error" && "text-danger",
										entry.level === "warn" && "text-amber-500",
										entry.level === "success" && "text-emerald-500",
									)}
								>
									<span className="shrink-0 text-muted-foreground">
										{entry.timestamp.slice(11, 19)}
									</span>
									<span className="w-12 shrink-0 uppercase">[{entry.level}]</span>
									<span className="min-w-0 flex-1">{entry.message}</span>
								</div>
							))
						)}
					</div>
				</div>
			)}
		</div>
	);
}

export function DemoStudioView({ onOpenRecordlyProject }: DemoStudioViewProps) {
	const [projects, setProjects] = useState<DemoStudioProjectSummary[]>([]);
	const [activeProject, setActiveProject] = useState<DemoStudioProject | null>(null);
	const [activeStageId, setActiveStageId] = useState<string | null>(null);
	const [activeStepIndex, setActiveStepIndex] = useState<number | null>(null);
	const [dirty, setDirty] = useState(false);
	const [loading, setLoading] = useState(true);
	const [saving, setSaving] = useState(false);

	const [newDialogOpen, setNewDialogOpen] = useState(false);
	const [newProjectName, setNewProjectName] = useState("");
	const [newProjectUrl, setNewProjectUrl] = useState("https://example.com");

	const [sessionState, setSessionState] = useState<DemoStudioSessionState>({
		launched: false,
		pickMode: false,
		recordMode: false,
	});
	const [sessionUrlInput, setSessionUrlInput] = useState("");
	const [lastPickedElement, setLastPickedElement] = useState<DemoStudioPickedElement | null>(
		null,
	);

	const [playwrightStatus, setPlaywrightStatus] = useState<DemoStudioPlaywrightStatus | null>(
		null,
	);
	const [playwrightInstalling, setPlaywrightInstalling] = useState(false);
	const [playwrightProgress, setPlaywrightProgress] = useState<{
		message: string;
		percent?: number;
	} | null>(null);

	const [kokoroStatus, setKokoroStatus] = useState<DemoStudioKokoroStatus | null>(null);
	const [kokoroInstallProgress, setKokoroInstallProgress] = useState<KokoroInstallProgressState>({
		active: false,
	});

	const [ollamaStatus, setOllamaStatus] = useState<DemoStudioOllamaStatus | null>(null);
	const [ollamaStreamingText, setOllamaStreamingText] = useState("");
	const [ollamaGenerating, setOllamaGenerating] = useState(false);
	const activeOllamaRequestRef = useRef<string | null>(null);

	const [runProgress, setRunProgress] = useState<DemoStudioRunProgress | null>(null);
	const [logs, setLogs] = useState<DemoStudioLogEntry[]>([]);
	const [logsOpen, setLogsOpen] = useState(false);
	const runStartingRef = useRef(false);

	const isRunning = Boolean(
		runProgress &&
			runProgress.status !== "completed" &&
			runProgress.status !== "failed" &&
			runProgress.status !== "canceled",
	);

	const activeStage = useMemo<DemoStudioStage | null>(
		() => activeProject?.stages.find((s) => s.id === activeStageId) ?? null,
		[activeProject, activeStageId],
	);

	const activeStep = useMemo<DemoStudioStep | null>(() => {
		if (!activeStage || activeStepIndex === null) return null;
		return activeStage.steps[activeStepIndex] ?? null;
	}, [activeStage, activeStepIndex]);

	const selectProject = useCallback((project: DemoStudioProject) => {
		setActiveProject(project);
		const firstStage = project.stages[0] ?? null;
		setActiveStageId(firstStage?.id ?? null);
		setActiveStepIndex(firstStage && firstStage.steps.length > 0 ? 0 : null);
		setDirty(false);
		setSessionUrlInput(project.settings?.browser?.url ?? "https://example.com");
	}, []);

	const refreshProjectList = useCallback(
		async (selectDir?: string) => {
			const list = await demoRunnerApi.listProjects();
			setProjects(list);
			const targetDir = selectDir ?? list[0]?.projectDir;
			if (targetDir) {
				const loaded = await demoRunnerApi.loadProject(targetDir);
				selectProject(loaded);
			} else {
				setActiveProject(null);
				setActiveStageId(null);
				setActiveStepIndex(null);
			}
		},
		[selectProject],
	);

	const refreshToolingStatus = useCallback(async () => {
		const [pw, kokoro, ollama] = await Promise.allSettled([
			demoRunnerApi.playwrightStatus(),
			demoRunnerApi.kokoroStatus(),
			demoRunnerApi.ollamaStatus(),
		]);
		if (pw.status === "fulfilled") setPlaywrightStatus(pw.value);
		if (kokoro.status === "fulfilled") setKokoroStatus(kokoro.value);
		if (ollama.status === "fulfilled") setOllamaStatus(ollama.value);
	}, []);

	useEffect(() => {
		let mounted = true;
		if (!demoRunnerApi.isAvailable()) {
			setLoading(false);
			return;
		}
		void (async () => {
			try {
				await Promise.all([refreshProjectList(), refreshToolingStatus()]);
			} catch (error) {
				if (mounted) {
					toast.error(error instanceof Error ? error.message : String(error));
				}
			} finally {
				if (mounted) setLoading(false);
			}
		})();
		return () => {
			mounted = false;
		};
	}, [refreshProjectList, refreshToolingStatus]);

	const appendStepToActiveStage = useCallback(
		(step: DemoStudioStep) => {
			setActiveProject((current) => {
				if (!current) return current;
				const stages =
					current.stages.length > 0
						? current.stages
						: [createDefaultStage("01-stage", "stage")];
				const targetId = activeStageId ?? stages[0].id;
				const nextStages = stages.map((stage) =>
					stage.id === targetId
						? { ...stage, collapsed: false, steps: [...stage.steps, step] }
						: stage,
				);
				const updatedStage = nextStages.find((s) => s.id === targetId);
				setActiveStageId(targetId);
				if (updatedStage) {
					setActiveStepIndex(updatedStage.steps.length - 1);
				}
				return { ...current, stages: nextStages };
			});
			setDirty(true);
		},
		[activeStageId],
	);

	const applyPickedElement = useCallback(
		(payload: DemoStudioPickedElement) => {
			setLastPickedElement(payload);
			const topCandidate = payload.candidates[0];
			if (!topCandidate) return;

			let changed = false;
			setActiveProject((current) => {
				if (!current || !activeStageId || activeStepIndex === null) return current;
				return {
					...current,
					stages: current.stages.map((stage) => {
						if (stage.id !== activeStageId) return stage;
						const step = stage.steps[activeStepIndex];
						if (!step) return stage;
						const updated = applyPickedTargetToStep(step, topCandidate.target);
						if (updated === step) return stage;
						changed = true;
						const nextSteps = [...stage.steps];
						nextSteps[activeStepIndex] = updated;
						return { ...stage, steps: nextSteps };
					}),
				};
			});
			if (changed) {
				setDirty(true);
			}
		},
		[activeStageId, activeStepIndex],
	);

	useEffect(() => {
		return demoRunnerApi.subscribeEvents((event: DemoStudioEvent) => {
			switch (event.type) {
				case "session":
					setSessionState(event.state);
					if (event.state.currentUrl) {
						setSessionUrlInput(event.state.currentUrl);
					}
					break;
				case "picked":
					applyPickedElement(event.payload);
					break;
				case "auto-step":
					appendStepToActiveStage(event.step);
					if (event.warnings.length > 0) {
						toast.warning(event.warnings[0]);
					}
					break;
				case "log":
					setLogs((prev) => [...prev.slice(-299), event.entry]);
					break;
				case "run-progress":
					setRunProgress(event.progress);
					if (event.progress.recordlyProjectPath) {
						setActiveProject((current) =>
							current
								? {
										...current,
										linkedRecordlyProjectPath:
											event.progress.recordlyProjectPath,
									}
								: current,
						);
					}
					if (event.progress.status === "failed" && event.progress.error) {
						toast.error(event.progress.error);
					} else if (event.progress.status === "completed") {
						toast.success("Demo recording completed");
					}
					break;
				case "playwright-progress":
					setPlaywrightProgress({
						message: event.message,
						percent: event.percent,
					});
					break;
				case "kokoro-progress":
					setKokoroInstallProgress({
						active: event.phase !== "done",
						phase: event.phase,
						progress: event.progress,
						status: event.status,
					});
					if (event.phase === "done") {
						void demoRunnerApi
							.kokoroStatus()
							.then(setKokoroStatus)
							.catch(() => undefined);
					}
					break;
				case "ollama-token":
					if (
						activeOllamaRequestRef.current &&
						event.requestId !== activeOllamaRequestRef.current
					) {
						return;
					}
					setOllamaStreamingText((prev) => prev + event.token);
					if (event.done) {
						setOllamaGenerating(false);
					}
					break;
			}
		});
	}, [appendStepToActiveStage, applyPickedElement]);

	const persistProject = async (projectToSave: DemoStudioProject): Promise<DemoStudioProject> => {
		setSaving(true);
		try {
			const { project, warnings } = await demoRunnerApi.saveProject(projectToSave);
			setActiveProject(project);
			setDirty(false);
			const list = await demoRunnerApi.listProjects();
			setProjects(list);
			if (warnings.length > 0) {
				toast.warning(warnings[0]);
			}
			return project;
		} finally {
			setSaving(false);
		}
	};

	const handleCreateProject = async () => {
		const name = newProjectName.trim() || "Untitled Demo";
		try {
			const settings = mergeProjectSettings({
				browser: {
					...DEFAULT_STUDIO_SETTINGS.browser,
					url: newProjectUrl.trim() || "https://example.com",
				},
			});
			const { project } = await demoRunnerApi.createProject({
				name,
				settings,
				stages: [{ name: "01-opening", requiresAuth: false, steps: [] }],
			});
			setNewDialogOpen(false);
			setNewProjectName("");
			const list = await demoRunnerApi.listProjects();
			setProjects(list);
			selectProject(project);
			toast.success(`Created "${project.name}"`);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		}
	};

	const handleImportYaml = async () => {
		try {
			const result = await demoRunnerApi.importYaml();
			if (!result) return;
			const list = await demoRunnerApi.listProjects();
			setProjects(list);
			selectProject(result.project);
			toast.success(`Imported "${result.project.name}"`);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		}
	};

	const handleExportFolder = async () => {
		if (!activeProject) return;
		try {
			const saved = dirty ? await persistProject(activeProject) : activeProject;
			const result = await demoRunnerApi.exportFolder(saved);
			if (result.canceled) return;
			toast.success(`Exported ${result.files?.length ?? 0} files`);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		}
	};

	const handleExportZip = async () => {
		if (!activeProject) return;
		try {
			const saved = dirty ? await persistProject(activeProject) : activeProject;
			const result = await demoRunnerApi.exportZip(saved);
			if (result.canceled) return;
			toast.success(`Exported ZIP archive`);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		}
	};

	const handleDeleteActiveProject = async () => {
		if (!activeProject) return;
		try {
			await demoRunnerApi.deleteProject(activeProject.projectDir);
			toast.success(`Deleted "${activeProject.name}"`);
			await refreshProjectList();
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		}
	};

	const handleToggleSession = async () => {
		try {
			if (sessionState.launched) {
				await demoRunnerApi.sessionClose();
				setSessionState({ launched: false, pickMode: false, recordMode: false });
				return;
			}
			const browserSettings = activeProject?.settings?.browser;
			const state = await demoRunnerApi.sessionLaunch({
				url: browserSettings?.url,
				browserSettings,
			});
			setSessionState(state);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		}
	};

	const handleTogglePickMode = async () => {
		try {
			if (!sessionState.launched) {
				const browserSettings = activeProject?.settings?.browser;
				await demoRunnerApi.sessionLaunch({
					url: browserSettings?.url,
					browserSettings,
				});
			}
			const next = await demoRunnerApi.sessionSetMode({
				pickMode: !sessionState.pickMode,
				recordMode: false,
			});
			setSessionState(next);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		}
	};

	const handleToggleRecordMode = async () => {
		try {
			if (!sessionState.launched) {
				const browserSettings = activeProject?.settings?.browser;
				await demoRunnerApi.sessionLaunch({
					url: browserSettings?.url,
					browserSettings,
				});
			}
			const next = await demoRunnerApi.sessionSetMode({
				recordMode: !sessionState.recordMode,
				pickMode: false,
			});
			setSessionState(next);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		}
	};

	const startRun = async (stageName?: string) => {
		if (!activeProject || isRunning || runStartingRef.current) return;
		runStartingRef.current = true;
		try {
			await startDemoProjectRun({
				activeProject,
				dirty,
				isRunning,
				stageName,
				persistProject,
				setLogsOpen,
				setRunProgress,
				onError: (message) => toast.error(message),
			});
		} finally {
			runStartingRef.current = false;
		}
	};

	const handleRunDemo = async () => {
		if (!activeProject) return;
		if (isRunning) {
			try {
				await demoRunnerApi.cancelRun(runProgress?.runId);
			} catch (error) {
				toast.error(error instanceof Error ? error.message : String(error));
			}
			return;
		}
		await startRun();
	};

	const handleRunStage = async (stageName: string) => {
		await startRun(stageName);
	};

	const handleInstallPlaywright = async () => {
		setPlaywrightInstalling(true);
		try {
			const status = await demoRunnerApi.playwrightInstall();
			setPlaywrightStatus(status);
			toast.success("Playwright Chromium ready");
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		} finally {
			setPlaywrightInstalling(false);
		}
	};

	const handleInstallKokoro = async () => {
		setKokoroInstallProgress({ active: true, phase: "model", progress: 0 });
		try {
			const status = await demoRunnerApi.kokoroInstall();
			setKokoroStatus(status);
			setKokoroInstallProgress({ active: false, phase: "done", progress: 100 });
			toast.success("Kokoro TTS downloaded");
		} catch (error) {
			setKokoroInstallProgress({ active: false });
			toast.error(error instanceof Error ? error.message : String(error));
		}
	};

	const handleSuggestNarration = async (options: {
		requestId: string;
		model?: string;
		baseUrl?: string;
	}) => {
		if (!activeStage) return;
		activeOllamaRequestRef.current = options.requestId;
		setOllamaStreamingText("");
		setOllamaGenerating(true);
		try {
			const result = await demoRunnerApi.ollamaSuggest({
				...options,
				steps: activeStage.steps,
				stageName: activeStage.name,
				projectName: activeProject?.name,
				existingText: activeStage.narration?.text,
			});
			if (result.text) {
				setOllamaStreamingText(result.text);
			}
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		} finally {
			setOllamaGenerating(false);
		}
	};

	const currentSettings = mergeProjectSettings(activeProject?.settings);
	const openableRecordlyPath =
		runProgress?.recordlyProjectPath ?? activeProject?.linkedRecordlyProjectPath;

	const updateActiveStage = (updater: (stage: DemoStudioStage) => DemoStudioStage) => {
		if (!activeProject || !activeStageId) return;
		setActiveProject({
			...activeProject,
			stages: activeProject.stages.map((s) => (s.id === activeStageId ? updater(s) : s)),
		});
		setDirty(true);
	};

	return (
		<div className="flex h-full min-h-0 flex-col gap-2.5 p-4">
			{/* Top Studio Bar */}
			<header className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-default/40 bg-surface-secondary/50 px-3 py-2.5">
				<div className="flex flex-wrap items-center gap-2">
					<div className="min-w-48">
						<Select
							aria-label="Active demo project"
							value={activeProject?.projectDir ?? ""}
							disabled={projects.length === 0}
							onValueChange={(dir) => {
								if (!dir) return;
								void demoRunnerApi
									.loadProject(dir)
									.then(selectProject)
									.catch((error) =>
										toast.error(
											error instanceof Error ? error.message : String(error),
										),
									);
							}}
						>
							<SelectTrigger className="h-8 text-xs">
								<SelectValue placeholder="No demo projects" />
							</SelectTrigger>
							<SelectContent>
								{projects.map((proj) => (
									<SelectItem key={proj.projectDir} value={proj.projectDir}>
										{proj.name} ({proj.stageCount} stages)
									</SelectItem>
								))}
							</SelectContent>
						</Select>
					</div>

					<Button
						variant="default"
						size="sm"
						className="h-8 gap-1 px-2.5 text-xs"
						onClick={() => setNewDialogOpen(true)}
					>
						<Plus className="size-3.5" />
						New Demo
					</Button>

					<Button
						variant="secondary"
						size="sm"
						className="h-8 gap-1 px-2.5 text-xs"
						onClick={() => void handleImportYaml()}
					>
						<UploadSimple className="size-3.5" />
						Import demo.yaml
					</Button>

					{activeProject && (
						<>
							<Button
								variant="outline"
								size="sm"
								className="h-8 gap-1 px-2.5 text-xs"
								disabled={saving}
								onClick={() => void persistProject(activeProject)}
							>
								<Disk className="size-3.5" />
								{saving ? "Saving…" : dirty ? "Save*" : "Saved"}
							</Button>
							<Button
								variant="ghost"
								size="sm"
								className="h-8 gap-1 px-2 text-xs"
								onClick={() => void handleExportFolder()}
							>
								<FolderOpen className="size-3.5" />
								Export Folder
							</Button>
							<Button
								variant="ghost"
								size="sm"
								className="h-8 gap-1 px-2 text-xs"
								onClick={() => void handleExportZip()}
							>
								<DownloadSimple className="size-3.5" />
								Export .zip
							</Button>
							<Button
								variant="ghost"
								size="icon"
								className="size-8 min-w-8 text-danger hover:text-danger"
								title="Delete demo project"
								onClick={() => void handleDeleteActiveProject()}
							>
								<Trash className="size-3.5" />
							</Button>
						</>
					)}
				</div>

				<div className="flex flex-wrap items-center gap-1.5">
					{activeProject && (
						<SettingsPopover
							settings={currentSettings}
							onChange={(nextSettings) => {
								setActiveProject({
									...activeProject,
									settings: nextSettings,
									replaySettings: nextSettings,
								});
								setDirty(true);
							}}
							onPickElectronApp={async () => {
								try {
									const picked = await demoRunnerApi.pickElectronApp();
									if (!picked) return;
									const nextSettings = mergeProjectSettings({
										...currentSettings,
										browser: {
											...currentSettings.browser,
											browser: "electron",
											electron: {
												...currentSettings.browser?.electron,
												app: picked,
											},
										},
									});
									setActiveProject({
										...activeProject,
										settings: nextSettings,
										replaySettings: nextSettings,
									});
									setDirty(true);
								} catch (error) {
									toast.error(
										error instanceof Error ? error.message : String(error),
									);
								}
							}}
						/>
					)}

					<Button
						variant={sessionState.launched ? "outline" : "secondary"}
						size="sm"
						className="h-8 gap-1.5 px-2.5 text-xs"
						disabled={!activeProject}
						onClick={() => void handleToggleSession()}
					>
						<VideoCamera className="size-3.5" />
						{sessionState.launched ? "Close Session" : "Launch Capture Session"}
					</Button>

					<Button
						variant={sessionState.pickMode ? "default" : "ghost"}
						size="sm"
						className="h-8 gap-1 px-2 text-xs"
						aria-pressed={sessionState.pickMode}
						disabled={!activeProject}
						onClick={() => void handleTogglePickMode()}
					>
						<Cursor className="size-3.5" />
						Pick
					</Button>

					<Button
						variant={sessionState.recordMode ? "destructive" : "ghost"}
						size="sm"
						className="h-8 gap-1 px-2 text-xs"
						aria-pressed={sessionState.recordMode}
						disabled={!activeProject}
						onClick={() => void handleToggleRecordMode()}
					>
						<span
							className={cn(
								"size-2 rounded-full",
								sessionState.recordMode ? "bg-current animate-pulse" : "bg-danger",
							)}
						/>
						Auto-Record
					</Button>

					<Button
						variant={isRunning ? "destructive" : "default"}
						size="sm"
						className="h-8 gap-1.5 px-3 text-xs"
						disabled={!activeProject}
						onClick={() => void handleRunDemo()}
					>
						{isRunning ? (
							<>
								<Pause className="size-3.5" />
								Cancel
							</>
						) : (
							<>
								<Play className="size-3.5" />
								Run Demo (Record)
							</>
						)}
					</Button>

					{openableRecordlyPath && (
						<Button
							variant="secondary"
							size="sm"
							className="h-8 gap-1.5 px-2.5 text-xs"
							onClick={() => void onOpenRecordlyProject(openableRecordlyPath)}
						>
							<ArrowSquareOut className="size-3.5" />
							Open in Editor
						</Button>
					)}
				</div>
			</header>

			{/* Live session URL bar */}
			{sessionState.launched && currentSettings.browser?.browser !== "electron" && (
				<div className="flex items-center gap-2 rounded-xl border border-default/40 bg-surface-secondary/40 px-3 py-1.5">
					<span className="text-[11px] font-medium text-muted-foreground">
						Session URL
					</span>
					<Input
						aria-label="Capture session URL"
						value={sessionUrlInput}
						onChange={(event) => setSessionUrlInput(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Enter" && sessionUrlInput.trim()) {
								void demoRunnerApi
									.sessionGoto(sessionUrlInput.trim())
									.then(setSessionState)
									.catch((error) =>
										toast.error(
											error instanceof Error ? error.message : String(error),
										),
									);
							}
						}}
						className="h-7 flex-1 font-mono text-xs"
					/>
					<Button
						variant="secondary"
						size="sm"
						className="h-7 px-2.5 text-xs"
						onClick={() => {
							if (sessionUrlInput.trim()) {
								void demoRunnerApi
									.sessionGoto(sessionUrlInput.trim())
									.then(setSessionState)
									.catch((error) =>
										toast.error(
											error instanceof Error ? error.message : String(error),
										),
									);
							}
						}}
					>
						Go
					</Button>
				</div>
			)}

			{/* On-demand Playwright setup banner */}
			{playwrightStatus && !playwrightStatus.ready && (
				<PlaywrightSetupBanner
					status={playwrightStatus}
					installing={playwrightInstalling}
					progress={playwrightProgress}
					onInstall={handleInstallPlaywright}
				/>
			)}

			{/* Main 3-pane studio workspace */}
			{loading ? (
				<div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
					Loading Demo Studio…
				</div>
			) : !activeProject ? (
				<div className="flex flex-1 flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-default/60 p-8 text-center">
					<FilmSlate className="size-10 text-muted-foreground/50" />
					<div className="space-y-1">
						<h2 className="text-base font-semibold text-foreground">
							Scripted Demo Studio
						</h2>
						<p className="max-w-md text-xs text-muted-foreground">
							Build deterministic Playwright browser, Electron, and CLI terminal demos
							with Kokoro AI voiceover and export straight into Recordly.
						</p>
					</div>
					<div className="flex flex-wrap items-center gap-2">
						<Button
							variant="default"
							size="sm"
							className="gap-1.5"
							onClick={() => setNewDialogOpen(true)}
						>
							<Plus className="size-4" />
							New Demo Project
						</Button>
						<Button
							variant="secondary"
							size="sm"
							className="gap-1.5"
							onClick={() => void handleImportYaml()}
						>
							<UploadSimple className="size-4" />
							Import demo.yaml
						</Button>
					</div>
				</div>
			) : (
				<div className="grid min-h-0 flex-1 grid-cols-1 gap-3 lg:grid-cols-[290px_minmax(0,1fr)_320px]">
					<StageTree
						stages={activeProject.stages}
						activeStageId={activeStageId}
						activeStepIndex={activeStepIndex}
						isRunning={isRunning}
						runningStageName={isRunning ? (runProgress?.stageName ?? null) : null}
						onRunStage={(stageName) => void handleRunStage(stageName)}
						onSelectStage={(stageId) => {
							setActiveStageId(stageId);
							const stage = activeProject.stages.find((s) => s.id === stageId);
							setActiveStepIndex(stage && stage.steps.length > 0 ? 0 : null);
						}}
						onSelectStep={(stageId, stepIndex) => {
							setActiveStageId(stageId);
							setActiveStepIndex(stepIndex);
						}}
						onChangeStages={(stages) => {
							setActiveProject({ ...activeProject, stages });
							setDirty(true);
						}}
					/>

					<StepInspector
						stage={activeStage}
						step={activeStep}
						stepIndex={activeStepIndex}
						sessionState={sessionState}
						lastPickedElement={lastPickedElement}
						onChangeStep={(nextStep) => {
							if (activeStepIndex === null) return;
							updateActiveStage((stage) => ({
								...stage,
								steps: stage.steps.map((s, idx) =>
									idx === activeStepIndex ? nextStep : s,
								),
							}));
						}}
						onChangeStageFromYaml={(nextStage) => {
							updateActiveStage(() => nextStage);
							setActiveStepIndex(nextStage.steps.length > 0 ? 0 : null);
						}}
						onTogglePickMode={handleTogglePickMode}
						onReplayStep={async (step) => {
							try {
								const result = await demoRunnerApi.sessionReplayStep(step, {
									defaults: {
										...activeProject.defaults,
										...activeStage?.defaults,
									},
								});
								if (!result.ok) {
									toast.error(result.error ?? "Replay step failed");
								} else {
									if (result.state) {
										setSessionState(result.state);
									}
									toast.success("Replayed step");
								}
							} catch (error) {
								toast.error(error instanceof Error ? error.message : String(error));
							}
						}}
					/>

					<NarrationPanel
						projectName={activeProject.name}
						stage={activeStage}
						kokoroStatus={kokoroStatus}
						kokoroInstallProgress={kokoroInstallProgress}
						ollamaStatus={ollamaStatus}
						ollamaStreamingText={ollamaStreamingText}
						ollamaGenerating={ollamaGenerating}
						onChangeStageNarration={(narration) =>
							updateActiveStage((stage) => ({ ...stage, narration }))
						}
						onInstallKokoro={handleInstallKokoro}
						onRefreshAiStatus={async () => {
							try {
								const status = await demoRunnerApi.ollamaStatus();
								setOllamaStatus(status);
							} catch (error) {
								toast.error(error instanceof Error ? error.message : String(error));
							}
						}}
						onSuggestNarration={handleSuggestNarration}
						onClearSuggestion={() => setOllamaStreamingText("")}
					/>
				</div>
			)}

			<RunProgressAndLogs
				runProgress={runProgress}
				logs={logs}
				logsOpen={logsOpen}
				onToggleLogs={() => setLogsOpen((prev) => !prev)}
				onClearLogs={() => setLogs([])}
				onOpenRecordlyProject={(path) => void onOpenRecordlyProject(path)}
			/>

			<Dialog open={newDialogOpen} onOpenChange={setNewDialogOpen}>
				<DialogContent className="max-w-md">
					<DialogHeader>
						<DialogTitle>New Scripted Demo</DialogTitle>
						<DialogDescription>
							Create a multi-stage YAML demo project with browser, Electron, or CLI
							steps.
						</DialogDescription>
					</DialogHeader>
					<div className="space-y-3">
						<div>
							<label className="mb-1 block text-xs font-medium text-foreground">
								Project Name
							</label>
							<Input
								aria-label="New demo name"
								value={newProjectName}
								onChange={(event) => setNewProjectName(event.target.value)}
								placeholder="Product Launch Demo"
								autoFocus
							/>
						</div>
						<div>
							<label className="mb-1 block text-xs font-medium text-foreground">
								Start URL (optional)
							</label>
							<Input
								aria-label="New demo start URL"
								value={newProjectUrl}
								onChange={(event) => setNewProjectUrl(event.target.value)}
								placeholder="https://example.com"
								className="font-mono text-xs"
							/>
						</div>
					</div>
					<DialogFooter className="gap-2">
						<Button variant="ghost" onClick={() => setNewDialogOpen(false)}>
							<X className="size-4" />
							Cancel
						</Button>
						<Button variant="default" onClick={() => void handleCreateProject()}>
							Create Demo
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
