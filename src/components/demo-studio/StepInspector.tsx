import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { ArrowClockwise, Check, Cursor, Play, Plus, Trash } from "@/components/ui/icons";
import { Input, TextArea } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import type {
	DemoStudioCliHighlight,
	DemoStudioCliInput,
	DemoStudioCliStep,
	DemoStudioPickedElement,
	DemoStudioSessionState,
	DemoStudioStage,
	DemoStudioStep,
	DemoStudioStepNarration,
	DemoStudioTarget,
	DemoStudioTargetCandidate,
	DemoStudioUiAction,
	DemoStudioUiStep,
} from "@/shared/demoStudioTypes";
import { demoRunnerApi } from "./demoRunnerApi";

const UI_ACTIONS: DemoStudioUiAction[] = [
	"goto",
	"click",
	"doubleClick",
	"hover",
	"scroll",
	"type",
	"fill",
	"select",
	"press",
	"spaNavigate",
	"evaluate",
	"pause",
	"wait",
];

const SCROLL_DIRECTIONS = ["down", "up", "top", "bottom"] as const;
type ScrollDirection = (typeof SCROLL_DIRECTIONS)[number];

const TARGET_UI_ACTIONS = new Set<DemoStudioUiAction>([
	"click",
	"doubleClick",
	"hover",
	"scroll",
	"type",
	"fill",
	"select",
	"press",
]);

function switchUiStepAction(
	step: DemoStudioUiStep,
	nextAction: DemoStudioUiAction,
): DemoStudioUiStep {
	const next: DemoStudioUiStep = {
		...stripLegacyUiStepFields(step),
		action: nextAction,
	};

	if (nextAction === "wait") {
		if (!next.condition && next.target) {
			next.condition = { type: "visible", target: next.target };
		}
		delete next.target;
		return next;
	}

	if (nextAction === "pause") {
		next.pause = step.pause && step.pause > 0 ? step.pause : 1;
		delete next.target;
		delete next.condition;
		delete next.waitFor;
		return next;
	}

	if (step.action === "wait" && TARGET_UI_ACTIONS.has(nextAction)) {
		if (!next.target && step.condition?.target) {
			next.target = step.condition.target;
		}
		delete next.condition;
	} else if (next.condition) {
		delete next.condition;
	}

	if (nextAction === "scroll") {
		next.value = step.value ?? "400";
	} else if (nextAction === "press") {
		next.value = step.value ?? "Enter";
	}

	return next;
}

interface LegacyUiStepFields {
	text?: string;
	key?: string;
	direction?: ScrollDirection;
	amount?: number;
}

function stripLegacyUiStepFields(step: DemoStudioUiStep): DemoStudioUiStep {
	const {
		text: _text,
		key: _key,
		direction: _direction,
		amount: _amount,
		...rest
	} = step as DemoStudioUiStep & LegacyUiStepFields;
	return rest;
}

function getLegacyUiStepFields(step: DemoStudioUiStep): LegacyUiStepFields {
	return step as DemoStudioUiStep & LegacyUiStepFields;
}

function parseScrollValue(step: DemoStudioUiStep): {
	direction: ScrollDirection;
	amount: string;
} {
	const trimmed = step.value?.trim();
	if (trimmed === "top" || trimmed === "bottom") {
		return { direction: trimmed, amount: "" };
	}
	if (trimmed) {
		const num = Number(trimmed);
		if (Number.isFinite(num)) {
			return num < 0
				? { direction: "up", amount: String(Math.abs(num)) }
				: { direction: "down", amount: String(num) };
		}
	}
	const legacy = getLegacyUiStepFields(step);
	if (legacy.direction === "top" || legacy.direction === "bottom") {
		return { direction: legacy.direction, amount: "" };
	}
	if (legacy.direction === "up") {
		return {
			direction: "up",
			amount: legacy.amount !== undefined ? String(Math.abs(legacy.amount)) : "",
		};
	}
	if (legacy.amount !== undefined) {
		return { direction: "down", amount: String(Math.abs(legacy.amount)) };
	}
	return { direction: "down", amount: "" };
}

function formatScrollValue(direction: ScrollDirection, rawAmount: string): string | undefined {
	if (direction === "top" || direction === "bottom") {
		return direction;
	}
	const trimmed = rawAmount.trim();
	if (!trimmed) return undefined;
	const parsed = Number(trimmed);
	if (!Number.isFinite(parsed)) return undefined;
	const magnitude = Math.abs(parsed);
	if (magnitude === 0) return "0";
	return direction === "up" ? String(-magnitude) : String(magnitude);
}

export interface StepInspectorProps {
	stage: DemoStudioStage | null;
	step: DemoStudioStep | null;
	stepIndex: number | null;
	sessionState: DemoStudioSessionState;
	lastPickedElement: DemoStudioPickedElement | null;
	onChangeStep: (next: DemoStudioStep) => void;
	onChangeStageFromYaml: (next: DemoStudioStage) => void;
	onTogglePickMode: () => Promise<void>;
	onReplayStep: (step: DemoStudioStep) => Promise<void>;
}

function parseOptionalNumber(raw: string): number | undefined {
	if (!raw.trim()) return undefined;
	const parsed = Number(raw);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function parseOptionalInt(raw: string): number | undefined {
	if (!raw.trim()) return undefined;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) ? parsed : undefined;
}

function matchCountBadge(matches?: number): { label: string; className: string } {
	if (matches === undefined) {
		return { label: "unverified", className: "border-default/50 text-muted-foreground" };
	}
	if (matches === 1) {
		return {
			label: "1 match",
			className: "border-emerald-500/40 bg-emerald-500/15 text-emerald-500",
		};
	}
	if (matches === 0) {
		return {
			label: "0 matches",
			className: "border-danger/40 bg-danger/15 text-danger",
		};
	}
	return {
		label: `${matches} matches (ambiguous)`,
		className: "border-amber-500/40 bg-amber-500/15 text-amber-500",
	};
}

function StepNarrationFields({
	narration,
	onChange,
}: {
	narration?: DemoStudioStepNarration;
	onChange: (next?: DemoStudioStepNarration) => void;
}) {
	const enabled = narration !== undefined;

	return (
		<div className="space-y-2.5 rounded-xl border border-default/40 bg-surface-secondary/40 p-3">
			<div className="flex items-center justify-between gap-2">
				<span className="text-xs font-semibold text-foreground">Step Narration</span>
				<Switch
					checked={enabled}
					onCheckedChange={(checked) => {
						onChange(checked ? { text: "", timing: "before_action" } : undefined);
					}}
				>
					<span className="text-xs text-muted-foreground">Enabled</span>
				</Switch>
			</div>

			{narration && (
				<div className="space-y-2">
					<div>
						<label className="mb-1 block text-[11px] text-muted-foreground">
							Timing
						</label>
						<Select
							aria-label="Step narration timing"
							value={narration.timing ?? "before_action"}
							onValueChange={(value) =>
								onChange({
									...narration,
									timing: value as "before_action" | "after_action",
								})
							}
						>
							<SelectTrigger className="h-8 text-xs">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="before_action">Before action</SelectItem>
								<SelectItem value="after_action">After action</SelectItem>
							</SelectContent>
						</Select>
					</div>
					<div>
						<label className="mb-1 block text-[11px] text-muted-foreground">
							Narration text
						</label>
						<TextArea
							aria-label="Step narration text"
							value={narration.text}
							onChange={(event) =>
								onChange({ ...narration, text: event.target.value })
							}
							rows={2}
							placeholder="Optional voice-over specifically for this step..."
							className="w-full px-2.5 py-1.5 text-xs"
						/>
					</div>
				</div>
			)}
		</div>
	);
}

function TargetLocatorFields({
	label,
	target,
	onChange,
}: {
	label: string;
	target?: DemoStudioTarget;
	onChange: (next?: DemoStudioTarget) => void;
}) {
	const current = target ?? {};
	const serializedFrames = (current.frameSelectors ?? []).join(", ");
	const [frameDraft, setFrameDraft] = useState(serializedFrames);

	useEffect(() => {
		setFrameDraft((prev) => {
			const prevParsed = prev
				.split(",")
				.map((s) => s.trim())
				.filter(Boolean)
				.join(", ");
			return prevParsed === serializedFrames ? prev : serializedFrames;
		});
	}, [serializedFrames]);

	const updateField = <K extends keyof DemoStudioTarget>(key: K, value: DemoStudioTarget[K]) => {
		const updated: DemoStudioTarget = { ...current };
		if (value === undefined || value === "" || value === false) {
			delete updated[key];
		} else {
			updated[key] = value;
		}
		onChange(Object.keys(updated).length > 0 ? updated : undefined);
	};

	return (
		<div className="space-y-2 rounded-xl border border-default/40 bg-surface-secondary/30 p-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="text-xs font-semibold text-foreground">{label}</span>
				<div className="flex items-center gap-3">
					<Switch
						checked={Boolean(current.exact)}
						onCheckedChange={(checked) =>
							updateField("exact", checked ? true : undefined)
						}
					>
						<span className="text-[11px] text-muted-foreground">Exact match</span>
					</Switch>
					<Switch
						checked={Boolean(current.first)}
						onCheckedChange={(checked) =>
							updateField("first", checked ? true : undefined)
						}
					>
						<span className="text-[11px] text-muted-foreground">first</span>
					</Switch>
				</div>
			</div>

			<div className="grid grid-cols-2 gap-2">
				<div>
					<label className="mb-1 block text-[11px] text-muted-foreground">testId</label>
					<Input
						aria-label={`${label} testId`}
						value={current.testId ?? ""}
						onChange={(event) => updateField("testId", event.target.value)}
						placeholder="submit-btn"
						className="h-8 text-xs"
					/>
				</div>
				<div>
					<label className="mb-1 block text-[11px] text-muted-foreground">role</label>
					<Input
						aria-label={`${label} role`}
						value={current.role ?? ""}
						onChange={(event) => updateField("role", event.target.value)}
						placeholder="button"
						className="h-8 text-xs"
					/>
				</div>
				<div>
					<label className="mb-1 block text-[11px] text-muted-foreground">name</label>
					<Input
						aria-label={`${label} name`}
						value={current.name ?? ""}
						onChange={(event) => updateField("name", event.target.value)}
						placeholder="Save changes"
						className="h-8 text-xs"
					/>
				</div>
				<div>
					<label className="mb-1 block text-[11px] text-muted-foreground">label</label>
					<Input
						aria-label={`${label} label`}
						value={current.label ?? ""}
						onChange={(event) => updateField("label", event.target.value)}
						placeholder="Email address"
						className="h-8 text-xs"
					/>
				</div>
				<div>
					<label className="mb-1 block text-[11px] text-muted-foreground">
						placeholder
					</label>
					<Input
						aria-label={`${label} placeholder`}
						value={current.placeholder ?? ""}
						onChange={(event) => updateField("placeholder", event.target.value)}
						placeholder="Search..."
						className="h-8 text-xs"
					/>
				</div>
				<div>
					<label className="mb-1 block text-[11px] text-muted-foreground">text</label>
					<Input
						aria-label={`${label} text`}
						value={current.text ?? ""}
						onChange={(event) => updateField("text", event.target.value)}
						placeholder="Visible text"
						className="h-8 text-xs"
					/>
				</div>
				<div className="col-span-2 grid grid-cols-[1fr_90px] gap-2">
					<div>
						<label className="mb-1 block text-[11px] text-muted-foreground">css</label>
						<Input
							aria-label={`${label} css`}
							value={current.css ?? ""}
							onChange={(event) => updateField("css", event.target.value)}
							placeholder="button.primary"
							className="h-8 font-mono text-xs"
						/>
					</div>
					<div>
						<label className="mb-1 block text-[11px] text-muted-foreground">nth</label>
						<Input
							aria-label={`${label} nth`}
							type="number"
							min={0}
							value={current.nth !== undefined ? String(current.nth) : ""}
							onChange={(event) =>
								updateField("nth", parseOptionalInt(event.target.value))
							}
							placeholder="0"
							className="h-8 text-xs"
						/>
					</div>
				</div>
				<div className="col-span-2">
					<label className="mb-1 block text-[11px] text-muted-foreground">
						Frame selectors (comma-separated)
					</label>
					<Input
						aria-label={`${label} frameSelectors`}
						value={frameDraft}
						onChange={(event) => {
							const raw = event.target.value;
							setFrameDraft(raw);
							const parsed = raw
								.split(",")
								.map((s) => s.trim())
								.filter(Boolean);
							updateField("frameSelectors", parsed.length > 0 ? parsed : undefined);
						}}
						placeholder="iframe#app, iframe.nested"
						className="h-8 font-mono text-xs"
					/>
				</div>
			</div>
		</div>
	);
}

function PickedCandidateChips({
	pickedElement,
	onApplyCandidate,
}: {
	pickedElement: DemoStudioPickedElement;
	onApplyCandidate: (candidate: DemoStudioTargetCandidate) => void;
}) {
	if (!pickedElement.candidates.length) return null;

	return (
		<div className="space-y-1.5 rounded-xl border border-primary/30 bg-primary/5 p-2.5">
			<div className="flex items-center justify-between text-[11px]">
				<span className="font-semibold text-foreground">
					Picked {pickedElement.tagName ? `<${pickedElement.tagName}>` : "element"}{" "}
					candidates
				</span>
				<span className="text-muted-foreground">Click a candidate to apply</span>
			</div>
			<div className="flex flex-wrap gap-1.5">
				{pickedElement.candidates.map((candidate, index) => {
					const badge = matchCountBadge(candidate.matches);
					return (
						<button
							key={`${candidate.label}-${index}`}
							type="button"
							onClick={() => onApplyCandidate(candidate)}
							className="inline-flex items-center gap-1.5 rounded-lg border border-default/50 bg-surface px-2 py-1 text-left text-[11px] transition-colors hover:border-primary/60 hover:bg-primary/10"
						>
							<span className="max-w-52 truncate font-mono text-foreground">
								{candidate.label}
							</span>
							<span
								className={cn(
									"shrink-0 rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
									badge.className,
								)}
							>
								{badge.label}
							</span>
						</button>
					);
				})}
			</div>
		</div>
	);
}

function UiStepEditor({
	step,
	sessionState,
	lastPickedElement,
	onChange,
	onTogglePickMode,
	onReplayStep,
}: {
	step: DemoStudioUiStep;
	sessionState: DemoStudioSessionState;
	lastPickedElement: DemoStudioPickedElement | null;
	onChange: (next: DemoStudioUiStep) => void;
	onTogglePickMode: () => Promise<void>;
	onReplayStep: (step: DemoStudioStep) => Promise<void>;
}) {
	const needsUrl = step.action === "goto" || step.action === "spaNavigate";
	const needsMouseButton = step.action === "click" || step.action === "doubleClick";
	const needsText = step.action === "type" || step.action === "fill";
	const needsSelectValue = step.action === "select";
	const needsKey = step.action === "press";
	const needsScroll = step.action === "scroll";
	const needsScript = step.action === "evaluate";
	const needsWaitCondition = step.action === "wait";
	const showsTarget = !needsUrl && !needsScript && step.action !== "pause" && !needsWaitCondition;
	const canPickTarget = showsTarget || needsWaitCondition;
	const targetLabel =
		needsKey || needsScroll ? "Target Locator (optional)" : "Target Locator";
	const scrollState = needsScroll ? parseScrollValue(step) : null;

	const updateWaitFor = (patch: Partial<NonNullable<DemoStudioUiStep["waitFor"]>>) => {
		const next = { ...step.waitFor, ...patch };
		if (!next.text && !next.selector && !next.url && next.timeout === undefined) {
			onChange({ ...step, waitFor: undefined });
		} else {
			onChange({ ...step, waitFor: next });
		}
	};

	const updateWaitCondition = (
		target: DemoStudioTarget | undefined,
		timeout: number | undefined,
	) => {
		const hasTarget = target !== undefined && Object.keys(target).length > 0;
		if (!hasTarget && timeout === undefined) {
			onChange({ ...step, condition: undefined });
			return;
		}
		onChange({
			...step,
			condition: {
				type: "visible",
				target: target ?? {},
				...(timeout !== undefined ? { timeout } : {}),
			},
		});
	};

	return (
		<div className="space-y-3">
			<div className="flex flex-wrap items-end gap-2">
				<div className="min-w-36 flex-1">
					<label className="mb-1 block text-[11px] text-muted-foreground">
						UI Action
					</label>
					<Select
						aria-label="UI action"
						value={step.action}
						onValueChange={(value) =>
							onChange(switchUiStepAction(step, value as DemoStudioUiAction))
						}
					>
						<SelectTrigger className="h-9 text-xs">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							{UI_ACTIONS.map((action) => (
								<SelectItem key={action} value={action}>
									{action}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</div>

				{canPickTarget && (
					<Button
						variant={sessionState.pickMode ? "default" : "secondary"}
						size="sm"
						className="h-9 gap-1.5 text-xs"
						onClick={() => void onTogglePickMode()}
					>
						<Cursor className="size-3.5" />
						{sessionState.pickMode ? "Picking Element…" : "Pick Element"}
					</Button>
				)}

				<Button
					variant="outline"
					size="sm"
					className="h-9 gap-1.5 text-xs"
					disabled={!sessionState.launched}
					title={
						sessionState.launched
							? "Replay this step in the open browser session"
							: "Launch capture session first"
					}
					onClick={() => void onReplayStep(step)}
				>
					<Play className="size-3.5" />
					Replay Step
				</Button>
			</div>

			{canPickTarget && lastPickedElement && (
				<PickedCandidateChips
					pickedElement={lastPickedElement}
					onApplyCandidate={(candidate) => {
						if (needsWaitCondition) {
							onChange({
								...step,
								condition: {
									type: "visible",
									target: candidate.target,
									...(step.condition?.timeout
										? { timeout: step.condition.timeout }
										: {}),
								},
							});
						} else {
							onChange({ ...step, target: candidate.target });
						}
					}}
				/>
			)}

			{needsUrl && (
				<div>
					<label className="mb-1 block text-[11px] text-muted-foreground">URL</label>
					<Input
						aria-label="Step URL"
						value={step.url ?? ""}
						onChange={(event) =>
							onChange({ ...step, url: event.target.value || undefined })
						}
						placeholder="https://app.example.com/dashboard"
						className="h-8 font-mono text-xs"
					/>
				</div>
			)}

			{showsTarget && (
				<TargetLocatorFields
					label={targetLabel}
					target={step.target}
					onChange={(target) => onChange({ ...step, target })}
				/>
			)}

			{needsMouseButton && (
				<div>
					<label className="mb-1 block text-[11px] text-muted-foreground">
						Mouse Button
					</label>
					<Select
						aria-label="Mouse button"
						value={step.button ?? "left"}
						onValueChange={(value) =>
							onChange({
								...step,
								button:
									value === "left"
										? undefined
										: (value as "right" | "middle"),
							})
						}
					>
						<SelectTrigger className="h-8 text-xs">
							<SelectValue />
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="left">left</SelectItem>
							<SelectItem value="right">right</SelectItem>
							<SelectItem value="middle">middle</SelectItem>
						</SelectContent>
					</Select>
				</div>
			)}

			{needsWaitCondition && (
				<div className="space-y-2 rounded-xl border border-default/40 bg-surface-secondary/30 p-3">
					<span className="block text-xs font-semibold text-foreground">
						Wait Condition (Visible Element)
					</span>
					<TargetLocatorFields
						label="Condition Target"
						target={step.condition?.target}
						onChange={(target) => updateWaitCondition(target, step.condition?.timeout)}
					/>
					<div>
						<label className="mb-1 block text-[11px] text-muted-foreground">
							Condition Timeout (ms)
						</label>
						<Input
							aria-label="Condition timeout"
							type="number"
							min={0}
							value={
								step.condition?.timeout !== undefined
									? String(step.condition.timeout)
									: ""
							}
							onChange={(event) =>
								updateWaitCondition(
									step.condition?.target,
									parseOptionalNumber(event.target.value),
								)
							}
							placeholder="30000"
							className="h-8 text-xs"
						/>
					</div>
				</div>
			)}

			{needsText && (
				<div className="space-y-2 rounded-xl border border-default/40 bg-surface-secondary/30 p-3">
					<div>
						<label className="mb-1 block text-[11px] text-muted-foreground">Text</label>
						<Input
							aria-label="Step text"
							type={step.secret ? "password" : "text"}
							value={step.value ?? getLegacyUiStepFields(step).text ?? ""}
							onChange={(event) =>
								onChange({
									...stripLegacyUiStepFields(step),
									value: event.target.value,
								})
							}
							placeholder="Text or {{VARIABLE}}"
							className="h-8 text-xs"
						/>
					</div>
					{step.action === "type" && (
						<div>
							<label className="mb-1 block text-[11px] text-muted-foreground">
								Type Delay (ms)
							</label>
							<Input
								aria-label="UI typeDelay"
								type="number"
								min={0}
								value={step.typeDelay !== undefined ? String(step.typeDelay) : ""}
								onChange={(event) =>
									onChange({
										...step,
										typeDelay: parseOptionalNumber(event.target.value),
									})
								}
								placeholder="80"
								className="h-8 text-xs"
							/>
						</div>
					)}
					<div className="flex flex-wrap items-center gap-4 pt-1">
						{step.action === "type" && (
							<Switch
								checked={Boolean(step.clear)}
								onCheckedChange={(checked) =>
									onChange({ ...step, clear: checked || undefined })
								}
							>
								<span className="text-xs">Clear before typing</span>
							</Switch>
						)}
						<Switch
							checked={Boolean(step.secret)}
							onCheckedChange={(checked) =>
								onChange({ ...step, secret: checked || undefined })
							}
						>
							<span className="text-xs">Secret (mask logs)</span>
						</Switch>
					</div>
				</div>
			)}

			{needsSelectValue && (
				<div>
					<label className="mb-1 block text-[11px] text-muted-foreground">
						Option Value / Label
					</label>
					<Input
						aria-label="Select value"
						value={step.value ?? getLegacyUiStepFields(step).text ?? ""}
						onChange={(event) =>
							onChange({
								...stripLegacyUiStepFields(step),
								value: event.target.value || undefined,
							})
						}
						placeholder="Option value"
						className="h-8 text-xs"
					/>
				</div>
			)}

			{needsKey && (
				<div>
					<label className="mb-1 block text-[11px] text-muted-foreground">Key</label>
					<Input
						aria-label="Press key"
						value={step.value ?? getLegacyUiStepFields(step).key ?? ""}
						onChange={(event) =>
							onChange({
								...stripLegacyUiStepFields(step),
								value: event.target.value || undefined,
							})
						}
						placeholder="Enter, Tab, Escape, Meta+K"
						className="h-8 font-mono text-xs"
					/>
				</div>
			)}

			{needsScript && (
				<div>
					<label className="mb-1 block text-[11px] text-muted-foreground">
						JavaScript Function
					</label>
					<TextArea
						aria-label="Evaluate script"
						value={step.script ?? ""}
						onChange={(event) =>
							onChange({ ...step, script: event.target.value || undefined })
						}
						rows={3}
						placeholder="() => window.scrollTo(0, 0)"
						className="w-full px-2.5 py-1.5 font-mono text-xs"
					/>
				</div>
			)}

			{needsScroll && scrollState && (
				<div className="space-y-2">
					<div className="grid grid-cols-2 gap-2">
						<div>
							<label className="mb-1 block text-[11px] text-muted-foreground">
								Direction
							</label>
							<Select
								aria-label="Scroll direction"
								value={scrollState.direction}
								onValueChange={(value) => {
									const dir = value as ScrollDirection;
									const nextValue =
										dir === "top" || dir === "bottom"
											? dir
											: formatScrollValue(dir, scrollState.amount || "400");
									onChange({
										...stripLegacyUiStepFields(step),
										value: nextValue,
									});
								}}
							>
								<SelectTrigger className="h-8 text-xs">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{SCROLL_DIRECTIONS.map((dir) => (
										<SelectItem key={dir} value={dir}>
											{dir}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
						<div>
							<label className="mb-1 block text-[11px] text-muted-foreground">
								Amount (px)
							</label>
							<Input
								aria-label="Scroll amount"
								type="number"
								min={0}
								disabled={
									scrollState.direction === "top" ||
									scrollState.direction === "bottom"
								}
								value={scrollState.amount}
								onChange={(event) =>
									onChange({
										...stripLegacyUiStepFields(step),
										value: formatScrollValue(
											scrollState.direction,
											event.target.value,
										),
									})
								}
								placeholder={
									scrollState.direction === "top" ||
									scrollState.direction === "bottom"
										? scrollState.direction
										: "400"
								}
								className="h-8 text-xs"
							/>
						</div>
					</div>
					<TargetLocatorFields
						label="Scroll Container (optional)"
						target={step.container}
						onChange={(container) => onChange({ ...step, container })}
					/>
				</div>
			)}

			<div className="grid grid-cols-2 gap-2 rounded-xl border border-default/40 bg-surface-secondary/30 p-3">
				<div className={step.action === "pause" ? "col-span-2" : undefined}>
					<label className="mb-1 block text-[11px] text-muted-foreground">
						Pause after (s)
					</label>
					<Input
						aria-label="UI step pause"
						type="number"
						step="0.1"
						min={0}
						value={step.pause !== undefined ? String(step.pause) : ""}
						onChange={(event) =>
							onChange({ ...step, pause: parseOptionalNumber(event.target.value) })
						}
						placeholder="0.3"
						className="h-8 text-xs"
					/>
				</div>
				{step.action !== "pause" && (
					<div>
						<label className="mb-1 block text-[11px] text-muted-foreground">
							Timeout (s)
						</label>
						<Input
							aria-label="UI step timeout"
							type="number"
							step="0.5"
							min={0}
							value={step.timeout !== undefined ? String(step.timeout) : ""}
							onChange={(event) =>
								onChange({
									...step,
									timeout: parseOptionalNumber(event.target.value),
								})
							}
							placeholder="10"
							className="h-8 text-xs"
						/>
					</div>
				)}

				{step.action !== "pause" && step.action !== "wait" && (
					<div className="col-span-2 grid grid-cols-2 gap-2 pt-1 sm:grid-cols-4">
						<div>
							<label className="mb-1 block text-[11px] text-muted-foreground">
								waitFor text
							</label>
							<Input
								aria-label="waitFor text"
								value={step.waitFor?.text ?? ""}
								onChange={(event) =>
									updateWaitFor({ text: event.target.value || undefined })
								}
								placeholder="Welcome"
								className="h-8 text-xs"
							/>
						</div>
						<div>
							<label className="mb-1 block text-[11px] text-muted-foreground">
								waitFor selector
							</label>
							<Input
								aria-label="waitFor selector"
								value={step.waitFor?.selector ?? ""}
								onChange={(event) =>
									updateWaitFor({ selector: event.target.value || undefined })
								}
								placeholder=".loaded"
								className="h-8 font-mono text-xs"
							/>
						</div>
						<div>
							<label className="mb-1 block text-[11px] text-muted-foreground">
								waitFor url
							</label>
							<Input
								aria-label="waitFor url"
								value={step.waitFor?.url ?? ""}
								onChange={(event) =>
									updateWaitFor({ url: event.target.value || undefined })
								}
								placeholder="**/home"
								className="h-8 font-mono text-xs"
							/>
						</div>
						<div>
							<label className="mb-1 block text-[11px] text-muted-foreground">
								waitFor timeout (ms)
							</label>
							<Input
								aria-label="waitFor timeout"
								type="number"
								min={0}
								value={
									step.waitFor?.timeout !== undefined
										? String(step.waitFor.timeout)
										: ""
								}
								onChange={(event) =>
									updateWaitFor({
										timeout: parseOptionalNumber(event.target.value),
									})
								}
								placeholder="30000"
								className="h-8 text-xs"
							/>
						</div>
					</div>
				)}
			</div>

			<StepNarrationFields
				narration={step.narration}
				onChange={(narration) => onChange({ ...step, narration })}
			/>
		</div>
	);
}

function CliStepEditor({
	step,
	onChange,
}: {
	step: DemoStudioCliStep;
	onChange: (next: DemoStudioCliStep) => void;
}) {
	const inputs = step.inputs ?? [];
	const highlights = step.highlights ?? [];
	const captureEntries = Object.entries(step.capture ?? {});

	const updateInput = (index: number, patch: Partial<DemoStudioCliInput>) => {
		const next = inputs.map((item, idx) => (idx === index ? { ...item, ...patch } : item));
		onChange({ ...step, inputs: next });
	};

	const updateHighlight = (index: number, patch: Partial<DemoStudioCliHighlight>) => {
		const next = highlights.map((item, idx) => (idx === index ? { ...item, ...patch } : item));
		onChange({ ...step, highlights: next });
	};

	const updateCapture = (
		oldKey: string,
		newKey: string,
		value: { regex: string; secret?: boolean },
	) => {
		const next: Record<string, { regex: string; secret?: boolean }> = {};
		for (const [k, v] of captureEntries) {
			if (k === oldKey) {
				if (newKey) next[newKey] = value;
			} else {
				next[k] = v;
			}
		}
		onChange({
			...step,
			capture: Object.keys(next).length > 0 ? next : undefined,
		});
	};

	return (
		<div className="space-y-3">
			<div className="space-y-2">
				<div>
					<label className="mb-1 block text-[11px] text-muted-foreground">Command</label>
					<Input
						aria-label="CLI command"
						value={step.command}
						onChange={(event) => onChange({ ...step, command: event.target.value })}
						placeholder="npm run build"
						className="h-8 font-mono text-xs"
					/>
				</div>

				<div className="grid grid-cols-2 gap-2">
					<div>
						<label className="mb-1 block text-[11px] text-muted-foreground">
							Working Directory (cwd)
						</label>
						<Input
							aria-label="CLI cwd"
							value={step.cwd ?? ""}
							onChange={(event) =>
								onChange({ ...step, cwd: event.target.value || undefined })
							}
							placeholder="."
							className="h-8 font-mono text-xs"
						/>
					</div>
					<div>
						<label className="mb-1 block text-[11px] text-muted-foreground">
							commandEcho
						</label>
						<Select
							aria-label="CLI commandEcho"
							value={step.commandEcho ?? "type"}
							onValueChange={(value) =>
								onChange({ ...step, commandEcho: value as "print" | "type" })
							}
						>
							<SelectTrigger className="h-8 text-xs">
								<SelectValue />
							</SelectTrigger>
							<SelectContent>
								<SelectItem value="type">type</SelectItem>
								<SelectItem value="print">print</SelectItem>
							</SelectContent>
						</Select>
					</div>
					<div>
						<label className="mb-1 block text-[11px] text-muted-foreground">
							typeDelay (ms)
						</label>
						<Input
							aria-label="CLI typeDelay"
							type="number"
							min={0}
							value={step.typeDelay !== undefined ? String(step.typeDelay) : ""}
							onChange={(event) =>
								onChange({
									...step,
									typeDelay: parseOptionalNumber(event.target.value),
								})
							}
							placeholder="35"
							className="h-8 text-xs"
						/>
					</div>
					<div>
						<label className="mb-1 block text-[11px] text-muted-foreground">
							Pause after (s)
						</label>
						<Input
							aria-label="CLI pause"
							type="number"
							step="0.1"
							min={0}
							value={step.pause !== undefined ? String(step.pause) : ""}
							onChange={(event) =>
								onChange({
									...step,
									pause: parseOptionalNumber(event.target.value),
								})
							}
							placeholder="0.5"
							className="h-8 text-xs"
						/>
					</div>
				</div>

				<div className="flex flex-wrap items-center gap-4 pt-1">
					<Switch
						checked={step.colors ?? true}
						onCheckedChange={(checked) => onChange({ ...step, colors: checked })}
					>
						<span className="text-xs">ANSI Colors</span>
					</Switch>
					<Switch
						checked={Boolean(step.allowFailure)}
						onCheckedChange={(checked) =>
							onChange({ ...step, allowFailure: checked || undefined })
						}
					>
						<span className="text-xs">Allow Failure</span>
					</Switch>
					<Switch
						checked={Boolean(step.background)}
						onCheckedChange={(checked) =>
							onChange({ ...step, background: checked || undefined })
						}
					>
						<span className="text-xs">Background</span>
					</Switch>
				</div>
			</div>

			{/* CLI waitFor */}
			<div className="space-y-2 rounded-xl border border-default/40 bg-surface-secondary/30 p-3">
				<span className="block text-xs font-semibold text-foreground">Wait For Output</span>
				<div className="grid grid-cols-3 gap-2">
					<Input
						aria-label="CLI waitFor text"
						value={step.waitFor?.text ?? ""}
						onChange={(event) => {
							const text = event.target.value || undefined;
							const waitFor = { ...step.waitFor, text };
							onChange({
								...step,
								waitFor:
									waitFor.text || waitFor.regex || waitFor.timeout !== undefined
										? waitFor
										: undefined,
							});
						}}
						placeholder="text match"
						className="h-8 text-xs"
					/>
					<Input
						aria-label="CLI waitFor regex"
						value={step.waitFor?.regex ?? ""}
						onChange={(event) => {
							const regex = event.target.value || undefined;
							const waitFor = { ...step.waitFor, regex };
							onChange({
								...step,
								waitFor:
									waitFor.text || waitFor.regex || waitFor.timeout !== undefined
										? waitFor
										: undefined,
							});
						}}
						placeholder="regex"
						className="h-8 font-mono text-xs"
					/>
					<Input
						aria-label="CLI waitFor timeout"
						type="number"
						min={0}
						value={
							step.waitFor?.timeout !== undefined ? String(step.waitFor.timeout) : ""
						}
						onChange={(event) => {
							const timeout = parseOptionalNumber(event.target.value);
							const waitFor = { ...step.waitFor, timeout };
							onChange({
								...step,
								waitFor:
									waitFor.text || waitFor.regex || waitFor.timeout !== undefined
										? waitFor
										: undefined,
							});
						}}
						placeholder="timeout (s)"
						className="h-8 text-xs"
					/>
				</div>
			</div>

			{/* CLI interactive inputs */}
			<div className="space-y-2 rounded-xl border border-default/40 bg-surface-secondary/30 p-3">
				<div className="flex items-center justify-between">
					<span className="text-xs font-semibold text-foreground">
						Interactive Inputs ({inputs.length})
					</span>
					<Button
						variant="ghost"
						size="sm"
						className="h-7 gap-1 px-2 text-[11px]"
						onClick={() =>
							onChange({
								...step,
								inputs: [...inputs, { value: "" }],
							})
						}
					>
						<Plus className="size-3" />
						Add Input
					</Button>
				</div>
				{inputs.map((input, index) => (
					<div
						key={`cli-input-${index}`}
						className="grid grid-cols-[1fr_1fr_70px_auto_auto] items-center gap-1.5"
					>
						<Input
							aria-label={`Input ${index + 1} value`}
							type={input.secret ? "password" : "text"}
							value={input.value}
							onChange={(event) => updateInput(index, { value: event.target.value })}
							placeholder="value"
							className="h-8 text-xs"
						/>
						<Input
							aria-label={`Input ${index + 1} waitFor`}
							value={
								typeof input.waitFor === "string"
									? input.waitFor
									: (input.waitFor?.text ?? input.waitFor?.regex ?? "")
							}
							onChange={(event) =>
								updateInput(index, {
									waitFor: event.target.value || undefined,
								})
							}
							placeholder="waitFor prompt"
							className="h-8 text-xs"
						/>
						<Input
							aria-label={`Input ${index + 1} pause`}
							type="number"
							step="0.1"
							value={input.pause !== undefined ? String(input.pause) : ""}
							onChange={(event) =>
								updateInput(index, {
									pause: parseOptionalNumber(event.target.value),
								})
							}
							placeholder="pause"
							className="h-8 text-xs"
						/>
						<Switch
							checked={Boolean(input.secret)}
							onCheckedChange={(checked) =>
								updateInput(index, { secret: checked || undefined })
							}
						>
							<span className="text-[11px]">Secret</span>
						</Switch>
						<Button
							variant="ghost"
							size="icon"
							className="size-7 min-w-7 text-danger"
							aria-label={`Remove input ${index + 1}`}
							onClick={() => {
								const next = inputs.filter((_, idx) => idx !== index);
								onChange({ ...step, inputs: next.length ? next : undefined });
							}}
						>
							<Trash className="size-3.5" />
						</Button>
					</div>
				))}
			</div>

			{/* Capture regex map */}
			<div className="space-y-2 rounded-xl border border-default/40 bg-surface-secondary/30 p-3">
				<div className="flex items-center justify-between">
					<span className="text-xs font-semibold text-foreground">
						Capture Variables ({captureEntries.length})
					</span>
					<Button
						variant="ghost"
						size="sm"
						className="h-7 gap-1 px-2 text-[11px]"
						onClick={() => {
							const key = `VAR_${captureEntries.length + 1}`;
							onChange({
								...step,
								capture: { ...(step.capture ?? {}), [key]: { regex: "(.+)" } },
							});
						}}
					>
						<Plus className="size-3" />
						Add Capture
					</Button>
				</div>
				{captureEntries.map(([key, cfg]) => (
					<div
						key={key}
						className="grid grid-cols-[120px_1fr_auto_auto] items-center gap-1.5"
					>
						<Input
							aria-label={`Capture key ${key}`}
							value={key}
							onChange={(event) => updateCapture(key, event.target.value, cfg)}
							placeholder="VAR_NAME"
							className="h-8 font-mono text-xs"
						/>
						<Input
							aria-label={`Capture regex for ${key}`}
							value={cfg.regex}
							onChange={(event) =>
								updateCapture(key, key, { ...cfg, regex: event.target.value })
							}
							placeholder="token=([a-z0-9]+)"
							className="h-8 font-mono text-xs"
						/>
						<Switch
							checked={Boolean(cfg.secret)}
							onCheckedChange={(checked) =>
								updateCapture(key, key, {
									...cfg,
									secret: checked || undefined,
								})
							}
						>
							<span className="text-[11px]">Secret</span>
						</Switch>
						<Button
							variant="ghost"
							size="icon"
							className="size-7 min-w-7 text-danger"
							aria-label={`Remove capture ${key}`}
							onClick={() => updateCapture(key, "", cfg)}
						>
							<Trash className="size-3.5" />
						</Button>
					</div>
				))}
			</div>

			{/* Terminal highlights */}
			<div className="space-y-2 rounded-xl border border-default/40 bg-surface-secondary/30 p-3">
				<div className="flex items-center justify-between">
					<span className="text-xs font-semibold text-foreground">
						Terminal Highlights ({highlights.length})
					</span>
					<Button
						variant="ghost"
						size="sm"
						className="h-7 gap-1 px-2 text-[11px]"
						onClick={() =>
							onChange({
								...step,
								highlights: [...highlights, { text: "", pause: 0.5 }],
							})
						}
					>
						<Plus className="size-3" />
						Add Highlight
					</Button>
				</div>
				{highlights.map((hl, index) => (
					<div
						key={`cli-hl-${index}`}
						className="grid grid-cols-[1fr_70px_70px_70px_auto] items-center gap-1.5"
					>
						<Input
							aria-label={`Highlight ${index + 1} text`}
							value={hl.text ?? ""}
							onChange={(event) =>
								updateHighlight(index, { text: event.target.value || undefined })
							}
							placeholder="substring"
							className="h-8 text-xs"
						/>
						<Input
							aria-label={`Highlight ${index + 1} line`}
							type="number"
							min={1}
							value={hl.line !== undefined ? String(hl.line) : ""}
							onChange={(event) =>
								updateHighlight(index, {
									line: parseOptionalInt(event.target.value),
								})
							}
							placeholder="line"
							className="h-8 text-xs"
						/>
						<Input
							aria-label={`Highlight ${index + 1} occurrence`}
							type="number"
							min={1}
							value={hl.occurrence !== undefined ? String(hl.occurrence) : ""}
							onChange={(event) =>
								updateHighlight(index, {
									occurrence: parseOptionalInt(event.target.value),
								})
							}
							placeholder="occ"
							className="h-8 text-xs"
						/>
						<Input
							aria-label={`Highlight ${index + 1} pause`}
							type="number"
							step="0.1"
							min={0}
							value={hl.pause !== undefined ? String(hl.pause) : ""}
							onChange={(event) =>
								updateHighlight(index, {
									pause: parseOptionalNumber(event.target.value),
								})
							}
							placeholder="pause"
							className="h-8 text-xs"
						/>
						<Button
							variant="ghost"
							size="icon"
							className="size-7 min-w-7 text-danger"
							aria-label={`Remove highlight ${index + 1}`}
							onClick={() => {
								const next = highlights.filter((_, idx) => idx !== index);
								onChange({ ...step, highlights: next.length ? next : undefined });
							}}
						>
							<Trash className="size-3.5" />
						</Button>
					</div>
				))}
			</div>

			<StepNarrationFields
				narration={step.narration}
				onChange={(narration) => onChange({ ...step, narration })}
			/>
		</div>
	);
}

export function StepInspector({
	stage,
	step,
	stepIndex,
	sessionState,
	lastPickedElement,
	onChangeStep,
	onChangeStageFromYaml,
	onTogglePickMode,
	onReplayStep,
}: StepInspectorProps) {
	const [activeTab, setActiveTab] = useState<"form" | "yaml">("form");
	const [yamlDraft, setYamlDraft] = useState("");
	const [yamlError, setYamlError] = useState<string | null>(null);
	const [yamlBusy, setYamlBusy] = useState(false);

	const loadYamlFromStage = useCallback(async (targetStage: DemoStudioStage | null) => {
		if (!targetStage) {
			setYamlDraft("");
			setYamlError(null);
			return;
		}
		if (!demoRunnerApi.isAvailable()) return;
		setYamlBusy(true);
		try {
			const yaml = await demoRunnerApi.serializeStage(targetStage);
			setYamlDraft(yaml);
			setYamlError(null);
		} catch (error) {
			setYamlError(error instanceof Error ? error.message : String(error));
		} finally {
			setYamlBusy(false);
		}
	}, []);

	useEffect(() => {
		if (activeTab === "yaml") {
			void loadYamlFromStage(stage);
		}
	}, [activeTab, stage, loadYamlFromStage]);

	const handleApplyYaml = async () => {
		if (!stage) return;
		setYamlBusy(true);
		setYamlError(null);
		try {
			const parsed = await demoRunnerApi.parseStage(yamlDraft, stage);
			const nextStage: DemoStudioStage = parsed.stage
				? { ...stage, ...parsed.stage, id: stage.id }
				: {
						...stage,
						steps: parsed.steps ?? stage.steps,
						narration: parsed.narration ?? stage.narration,
						requiresAuth:
							stage.kind === "auth"
								? false
								: (parsed.requiresAuth ?? stage.requiresAuth),
						defaults: parsed.defaults ?? stage.defaults,
					};
			onChangeStageFromYaml(nextStage);
			toast.success(`Applied YAML to ${stage.name}`);
		} catch (error) {
			setYamlError(error instanceof Error ? error.message : String(error));
		} finally {
			setYamlBusy(false);
		}
	};

	return (
		<section
			aria-label="Step inspector"
			className="flex h-full min-h-0 flex-col rounded-2xl border border-default/40 bg-surface-secondary/50"
		>
			<Tabs
				value={activeTab}
				onValueChange={(value) => setActiveTab(value as "form" | "yaml")}
				className="flex h-full min-h-0 flex-col"
			>
				<div className="flex items-center justify-between gap-2 border-b border-default/40 px-3 py-2">
					<div className="min-w-0">
						<h2 className="truncate text-xs font-semibold uppercase tracking-wider text-muted-foreground">
							{step && stepIndex !== null
								? `Step ${stepIndex + 1} · ${step.type.toUpperCase()}`
								: stage
									? `Stage · ${stage.name}`
									: "Step Inspector"}
						</h2>
					</div>
					<TabsList scrollable={false}>
						<TabsTrigger value="form">Step Form</TabsTrigger>
						<TabsTrigger value="yaml">YAML Mirror</TabsTrigger>
					</TabsList>
				</div>

				<TabsContent
					value="form"
					className="custom-scrollbar min-h-0 flex-1 overflow-y-auto p-3"
				>
					{!step ? (
						<div className="flex h-full min-h-40 flex-col items-center justify-center rounded-xl border border-dashed border-default/60 p-6 text-center text-xs text-muted-foreground">
							Select a step in the Stage Tree or add a UI / CLI / Wait step to edit
							its properties.
						</div>
					) : step.type === "ui" ? (
						<UiStepEditor
							step={step}
							sessionState={sessionState}
							lastPickedElement={lastPickedElement}
							onChange={onChangeStep}
							onTogglePickMode={onTogglePickMode}
							onReplayStep={onReplayStep}
						/>
					) : (
						<CliStepEditor step={step} onChange={onChangeStep} />
					)}
				</TabsContent>

				<TabsContent
					value="yaml"
					className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden p-3"
				>
					{!stage ? (
						<div className="rounded-xl border border-dashed border-default/60 p-6 text-center text-xs text-muted-foreground">
							Select a stage to inspect its YAML mirror.
						</div>
					) : (
						<>
							<div className="flex items-center justify-between gap-2">
								<span className="text-xs text-muted-foreground">
									stages/{stage.name}.yaml
								</span>
								<div className="flex items-center gap-1.5">
									<Button
										variant="ghost"
										size="sm"
										className="h-7 gap-1 px-2 text-xs"
										disabled={yamlBusy}
										onClick={() => void loadYamlFromStage(stage)}
									>
										<ArrowClockwise className="size-3.5" />
										Revert
									</Button>
									<Button
										variant="default"
										size="sm"
										className="h-7 gap-1 px-2.5 text-xs"
										disabled={yamlBusy}
										onClick={() => void handleApplyYaml()}
									>
										<Check className="size-3.5" />
										Apply YAML
									</Button>
								</div>
							</div>
							{yamlError && (
								<p
									role="alert"
									className="rounded-lg border border-danger/30 bg-danger/10 px-2.5 py-1.5 text-xs text-danger"
								>
									{yamlError}
								</p>
							)}
							<TextArea
								aria-label="Stage YAML"
								value={yamlDraft}
								onChange={(event) => setYamlDraft(event.target.value)}
								className="min-h-0 flex-1 resize-none p-3 font-mono text-xs leading-relaxed"
							/>
						</>
					)}
				</TabsContent>
			</Tabs>
		</section>
	);
}
