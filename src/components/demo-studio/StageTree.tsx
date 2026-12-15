import {
	closestCenter,
	DndContext,
	type DragEndEvent,
	PointerSensor,
	useDraggable,
	useDroppable,
	useSensor,
	useSensors,
} from "@dnd-kit/core";
import { type CSSProperties, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	CaretDown,
	CaretUpIcon,
	Check,
	Copy,
	Cursor,
	Keyboard,
	MicrophoneIcon,
	Pen,
	Play,
	Plus,
	TimerIcon,
	Trash,
	X,
} from "@/components/ui/icons";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { DemoStudioStage, DemoStudioStep } from "@/shared/demoStudioTypes";
import {
	createDefaultCliStep,
	createDefaultStage,
	createDefaultUiStep,
	summarizeDemoStep,
} from "./demoRunnerApi";

export interface StageTreeProps {
	stages: DemoStudioStage[];
	activeStageId: string | null;
	activeStepIndex: number | null;
	onSelectStage: (stageId: string) => void;
	onSelectStep: (stageId: string, stepIndex: number) => void;
	onChangeStages: (stages: DemoStudioStage[]) => void;
	onRunStage?: (stageName: string) => void;
	isRunning?: boolean;
	runningStageName?: string | null;
}

interface DraggableStepItemProps {
	stageId: string;
	step: DemoStudioStep;
	index: number;
	totalSteps: number;
	selected: boolean;
	onSelect: () => void;
	onMove: (delta: -1 | 1) => void;
	onDuplicate: () => void;
	onDelete: () => void;
}

function arrayMove<T>(items: T[], from: number, to: number): T[] {
	const copy = [...items];
	const [moved] = copy.splice(from, 1);
	if (moved === undefined) return items;
	copy.splice(to, 0, moved);
	return copy;
}

function stepDragId(stageId: string, index: number): string {
	return `step:${stageId}:${index}`;
}

function parseStepDragId(id: string): { stageId: string; index: number } | null {
	const parts = id.split(":");
	if (parts.length !== 3 || parts[0] !== "step") return null;
	const index = Number(parts[2]);
	if (!Number.isInteger(index)) return null;
	return { stageId: parts[1], index };
}

function DraggableStepItem({
	stageId,
	step,
	index,
	totalSteps,
	selected,
	onSelect,
	onMove,
	onDuplicate,
	onDelete,
}: DraggableStepItemProps) {
	const dragId = stepDragId(stageId, index);
	const {
		attributes,
		listeners,
		setNodeRef: setDragRef,
		transform,
		isDragging,
	} = useDraggable({
		id: dragId,
	});
	const { setNodeRef: setDropRef, isOver } = useDroppable({
		id: dragId,
	});

	const summary = summarizeDemoStep(step);
	const style: CSSProperties | undefined = transform
		? { transform: `translate3d(${transform.x}px, ${transform.y}px, 0)` }
		: undefined;

	const badgeStyle =
		summary.badge === "CLI"
			? "bg-amber-500/15 text-amber-500 border-amber-500/30"
			: summary.badge === "WAIT"
				? "bg-sky-500/15 text-sky-500 border-sky-500/30"
				: "bg-primary/15 text-primary border-primary/30";

	return (
		<div
			ref={(node) => {
				setDragRef(node);
				setDropRef(node);
			}}
			style={style}
			className={cn(
				"group flex items-center gap-1.5 rounded-xl border px-2 py-1.5 text-left transition-colors",
				selected
					? "border-primary/50 bg-primary/10 text-foreground"
					: "border-transparent bg-default/20 text-foreground/85 hover:bg-default/40",
				isDragging && "opacity-60 shadow-md",
				isOver && !isDragging && "border-primary border-dashed",
			)}
		>
			<button
				type="button"
				{...attributes}
				{...listeners}
				onClick={onSelect}
				className="flex min-w-0 flex-1 items-center gap-2 text-left"
				aria-current={selected ? "step" : undefined}
			>
				<span className="w-4 shrink-0 text-center font-mono text-[10px] text-muted-foreground">
					{index + 1}
				</span>
				<span
					className={cn(
						"shrink-0 rounded-md border px-1.5 py-0.5 text-[10px] font-semibold tracking-wide",
						badgeStyle,
					)}
				>
					{summary.badge}
				</span>
				<div className="min-w-0 flex-1">
					<div className="truncate text-xs font-medium">{summary.title}</div>
					{summary.subtitle && (
						<div className="truncate text-[11px] text-muted-foreground">
							{summary.subtitle}
						</div>
					)}
				</div>
				{step.narration?.text?.trim() && (
					<MicrophoneIcon
						className="size-3.5 shrink-0 text-primary"
						aria-label="Has step narration"
					/>
				)}
			</button>
			<div className="flex shrink-0 items-center gap-0.5 opacity-80 transition-opacity group-hover:opacity-100">
				<Button
					variant="ghost"
					size="icon"
					className="size-6 min-w-6"
					title="Move step up"
					disabled={index === 0}
					onClick={(event) => {
						event.stopPropagation();
						onMove(-1);
					}}
				>
					<CaretUpIcon className="size-3" />
				</Button>
				<Button
					variant="ghost"
					size="icon"
					className="size-6 min-w-6"
					title="Move step down"
					disabled={index >= totalSteps - 1}
					onClick={(event) => {
						event.stopPropagation();
						onMove(1);
					}}
				>
					<CaretDown className="size-3" />
				</Button>
				<Button
					variant="ghost"
					size="icon"
					className="size-6 min-w-6"
					title="Duplicate step"
					onClick={(event) => {
						event.stopPropagation();
						onDuplicate();
					}}
				>
					<Copy className="size-3" />
				</Button>
				<Button
					variant="ghost"
					size="icon"
					className="size-6 min-w-6 text-danger hover:text-danger"
					title="Delete step"
					onClick={(event) => {
						event.stopPropagation();
						onDelete();
					}}
				>
					<Trash className="size-3" />
				</Button>
			</div>
		</div>
	);
}

export function StageTree({
	stages,
	activeStageId,
	activeStepIndex,
	onSelectStage,
	onSelectStep,
	onChangeStages,
	onRunStage,
	isRunning = false,
	runningStageName = null,
}: StageTreeProps) {
	const [renamingStageId, setRenamingStageId] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	const sensors = useSensors(
		useSensor(PointerSensor, {
			activationConstraint: { distance: 6 },
		}),
	);

	const hasAuthStage = stages.some((stage) => stage.kind === "auth" || stage.name === "_auth");

	const updateStage = (stageId: string, updater: (stage: DemoStudioStage) => DemoStudioStage) => {
		onChangeStages(stages.map((stage) => (stage.id === stageId ? updater(stage) : stage)));
	};

	const handleAddStage = (kind: "stage" | "auth") => {
		if (kind === "auth") {
			if (hasAuthStage) return;
			const authStage = createDefaultStage("_auth", "auth");
			onChangeStages([authStage, ...stages]);
			onSelectStage(authStage.id);
			return;
		}
		const baseNumber = stages.filter((s) => s.kind !== "auth").length + 1;
		let candidate = `${String(baseNumber).padStart(2, "0")}-stage`;
		let suffix = baseNumber + 1;
		while (stages.some((s) => s.name === candidate)) {
			candidate = `${String(suffix++).padStart(2, "0")}-stage`;
		}
		const created = createDefaultStage(candidate, "stage");
		onChangeStages([...stages, created]);
		onSelectStage(created.id);
	};

	const handleDeleteStage = (stageId: string) => {
		const next = stages.filter((stage) => stage.id !== stageId);
		onChangeStages(next);
		if (activeStageId === stageId && next.length > 0) {
			onSelectStage(next[0].id);
		}
	};

	const handleMoveStage = (stageIndex: number, delta: -1 | 1) => {
		const targetIndex = stageIndex + delta;
		if (targetIndex < 0 || targetIndex >= stages.length) return;
		onChangeStages(arrayMove(stages, stageIndex, targetIndex));
	};

	const commitRename = (stageId: string) => {
		const sanitized = renameDraft.trim().replace(/[/\\]/g, "-").replace(/\s+/g, "-");
		if (sanitized && !stages.some((s) => s.id !== stageId && s.name === sanitized)) {
			updateStage(stageId, (stage) => ({
				...stage,
				name: stage.kind === "auth" ? "_auth" : sanitized,
				title: stage.kind === "auth" ? renameDraft.trim() || "Auth Preamble" : stage.title,
			}));
		}
		setRenamingStageId(null);
	};

	const handleAddStep = (stageId: string, step: DemoStudioStep) => {
		const target = stages.find((s) => s.id === stageId);
		if (!target) return;
		const nextIndex = target.steps.length;
		updateStage(stageId, (stage) => ({
			...stage,
			collapsed: false,
			steps: [...stage.steps, step],
		}));
		onSelectStep(stageId, nextIndex);
	};

	const handleDragEnd = (event: DragEndEvent) => {
		const { active, over } = event;
		if (!over || active.id === over.id) return;
		const from = parseStepDragId(String(active.id));
		const to = parseStepDragId(String(over.id));
		if (!from || !to) return;

		if (from.stageId === to.stageId) {
			updateStage(from.stageId, (stage) => ({
				...stage,
				steps: arrayMove(stage.steps, from.index, to.index),
			}));
			if (activeStageId === from.stageId && activeStepIndex === from.index) {
				onSelectStep(from.stageId, to.index);
			}
			return;
		}

		// Move step across stages
		const sourceStage = stages.find((s) => s.id === from.stageId);
		const movedStep = sourceStage?.steps[from.index];
		if (!movedStep) return;

		onChangeStages(
			stages.map((stage) => {
				if (stage.id === from.stageId) {
					return {
						...stage,
						steps: stage.steps.filter((_, idx) => idx !== from.index),
					};
				}
				if (stage.id === to.stageId) {
					const copy = [...stage.steps];
					copy.splice(to.index, 0, movedStep);
					return { ...stage, collapsed: false, steps: copy };
				}
				return stage;
			}),
		);
		onSelectStep(to.stageId, to.index);
	};

	return (
		<section
			aria-label="Stages and steps"
			className="flex h-full min-h-0 flex-col rounded-2xl border border-default/40 bg-surface-secondary/50"
		>
			<div className="flex items-center justify-between gap-2 border-b border-default/40 px-3 py-2.5">
				<div>
					<h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
						Stages
					</h2>
				</div>
				<div className="flex items-center gap-1">
					{!hasAuthStage && (
						<Button
							variant="ghost"
							size="sm"
							className="h-7 px-2 text-xs"
							onClick={() => handleAddStage("auth")}
						>
							+ _auth
						</Button>
					)}
					<Button
						variant="secondary"
						size="sm"
						className="h-7 gap-1 px-2 text-xs"
						onClick={() => handleAddStage("stage")}
					>
						<Plus className="size-3.5" />
						Stage
					</Button>
				</div>
			</div>

			<div className="custom-scrollbar min-h-0 flex-1 space-y-2.5 overflow-y-auto p-2.5">
				{stages.length === 0 ? (
					<div className="rounded-xl border border-dashed border-default/60 p-4 text-center text-xs text-muted-foreground">
						No stages yet. Add a stage to start scripting your demo.
					</div>
				) : (
					<DndContext
						sensors={sensors}
						collisionDetection={closestCenter}
						onDragEnd={handleDragEnd}
					>
						{stages.map((stage, stageIndex) => {
							const isAuth = stage.kind === "auth" || stage.name === "_auth";
							const isActiveStage = stage.id === activeStageId;
							const isRenaming = renamingStageId === stage.id;
							const isStageRunning = Boolean(
								isRunning && runningStageName === stage.name,
							);
							const runDisabled = Boolean(isRunning || stage.steps.length === 0);
							const runTitle = isRunning
								? "A demo run is already in progress"
								: stage.steps.length === 0
									? "Add at least one step to run this stage"
									: isAuth
										? `Run stage ${stage.name} (auth preamble)`
										: stage.requiresAuth
											? `Run stage ${stage.name} (runs _auth preamble first)`
											: `Run stage ${stage.name}`;

							return (
								<div
									key={stage.id}
									className={cn(
										"rounded-2xl border p-2 transition-colors",
										isActiveStage
											? "border-primary/40 bg-surface"
											: "border-default/40 bg-surface/60",
									)}
								>
									<div className="flex items-center gap-1.5">
										<Button
											variant="ghost"
											size="icon"
											className="size-6 min-w-6"
											aria-label={
												stage.collapsed ? "Expand stage" : "Collapse stage"
											}
											onClick={() =>
												updateStage(stage.id, (current) => ({
													...current,
													collapsed: !current.collapsed,
												}))
											}
										>
											{stage.collapsed ? (
												<CaretUpIcon className="size-3.5 rotate-90" />
											) : (
												<CaretDown className="size-3.5" />
											)}
										</Button>

										{isRenaming ? (
											<div className="flex min-w-0 flex-1 items-center gap-1">
												<Input
													aria-label="Stage name"
													value={renameDraft}
													onChange={(event) =>
														setRenameDraft(event.target.value)
													}
													onKeyDown={(event) => {
														if (event.key === "Enter") {
															commitRename(stage.id);
														} else if (event.key === "Escape") {
															setRenamingStageId(null);
														}
													}}
													className="h-7 flex-1 text-xs"
													autoFocus
												/>
												<Button
													variant="ghost"
													size="icon"
													className="size-6 min-w-6"
													aria-label="Confirm stage rename"
													onClick={() => commitRename(stage.id)}
												>
													<Check className="size-3.5" />
												</Button>
												<Button
													variant="ghost"
													size="icon"
													className="size-6 min-w-6"
													aria-label="Cancel stage rename"
													onClick={() => setRenamingStageId(null)}
												>
													<X className="size-3.5" />
												</Button>
											</div>
										) : (
											<button
												type="button"
												onClick={() => onSelectStage(stage.id)}
												className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
											>
												<span className="truncate text-xs font-semibold text-foreground">
													{stage.name}
												</span>
												<span className="shrink-0 text-[11px] text-muted-foreground">
													({stage.steps.length})
												</span>
											</button>
										)}

										{isAuth ? (
											<span className="shrink-0 rounded-full border border-violet-500/30 bg-violet-500/15 px-2 py-0.5 text-[10px] font-semibold text-violet-400">
												_auth preamble
											</span>
										) : (
											<button
												type="button"
												onClick={() =>
													updateStage(stage.id, (current) => ({
														...current,
														requiresAuth: !current.requiresAuth,
													}))
												}
												title="Toggle requiresAuth (_auth preamble)"
												className={cn(
													"shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors",
													stage.requiresAuth
														? "border-emerald-500/40 bg-emerald-500/15 text-emerald-500"
														: "border-default/50 bg-default/20 text-muted-foreground hover:text-foreground",
												)}
											>
												{stage.requiresAuth ? "Auth On" : "No Auth"}
											</button>
										)}

										{!isRenaming && (
											<div className="flex shrink-0 items-center gap-0.5">
												{onRunStage && (
													<Button
														variant="ghost"
														size="icon"
														className={cn(
															"size-6 min-w-6",
															isStageRunning
																? "animate-pulse text-primary"
																: "text-emerald-500 hover:text-emerald-400",
														)}
														aria-label={`Run stage ${stage.name}`}
														aria-busy={isStageRunning || undefined}
														title={runTitle}
														disabled={runDisabled}
														onClick={(event) => {
															event?.stopPropagation?.();
															if (runDisabled) return;
															onRunStage(stage.name);
														}}
													>
														<Play className="size-3" />
													</Button>
												)}
												{!isAuth && (
													<Button
														variant="ghost"
														size="icon"
														className="size-6 min-w-6"
														title="Rename stage"
														onClick={() => {
															setRenamingStageId(stage.id);
															setRenameDraft(stage.name);
														}}
													>
														<Pen className="size-3" />
													</Button>
												)}
												<Button
													variant="ghost"
													size="icon"
													className="size-6 min-w-6"
													title="Move stage up"
													disabled={stageIndex === 0}
													onClick={() => handleMoveStage(stageIndex, -1)}
												>
													<CaretUpIcon className="size-3" />
												</Button>
												<Button
													variant="ghost"
													size="icon"
													className="size-6 min-w-6"
													title="Move stage down"
													disabled={stageIndex >= stages.length - 1}
													onClick={() => handleMoveStage(stageIndex, 1)}
												>
													<CaretDown className="size-3" />
												</Button>
												<Button
													variant="ghost"
													size="icon"
													className="size-6 min-w-6 text-danger hover:text-danger"
													title="Delete stage"
													onClick={() => handleDeleteStage(stage.id)}
												>
													<Trash className="size-3" />
												</Button>
											</div>
										)}
									</div>

									{!stage.collapsed && (
										<div className="mt-2 space-y-1.5">
											{stage.steps.length === 0 ? (
												<p className="px-2 py-1.5 text-[11px] text-muted-foreground">
													No steps in this stage yet.
												</p>
											) : (
												stage.steps.map((step, stepIndex) => (
													<DraggableStepItem
														key={`${stage.id}-step-${stepIndex}`}
														stageId={stage.id}
														step={step}
														index={stepIndex}
														totalSteps={stage.steps.length}
														selected={
															isActiveStage &&
															activeStepIndex === stepIndex
														}
														onSelect={() =>
															onSelectStep(stage.id, stepIndex)
														}
														onMove={(delta) => {
															const nextIdx = stepIndex + delta;
															if (
																nextIdx < 0 ||
																nextIdx >= stage.steps.length
															) {
																return;
															}
															updateStage(stage.id, (current) => ({
																...current,
																steps: arrayMove(
																	current.steps,
																	stepIndex,
																	nextIdx,
																),
															}));
															onSelectStep(stage.id, nextIdx);
														}}
														onDuplicate={() => {
															const clone = structuredClone(step);
															updateStage(stage.id, (current) => {
																const copy = [...current.steps];
																copy.splice(
																	stepIndex + 1,
																	0,
																	clone,
																);
																return { ...current, steps: copy };
															});
															onSelectStep(stage.id, stepIndex + 1);
														}}
														onDelete={() => {
															updateStage(stage.id, (current) => ({
																...current,
																steps: current.steps.filter(
																	(_, idx) => idx !== stepIndex,
																),
															}));
															if (
																isActiveStage &&
																activeStepIndex !== null
															) {
																const remaining =
																	stage.steps.length - 1;
																if (remaining <= 0) {
																	onSelectStage(stage.id);
																} else if (
																	activeStepIndex >= remaining
																) {
																	onSelectStep(
																		stage.id,
																		remaining - 1,
																	);
																}
															}
														}}
													/>
												))
											)}

											<div className="flex flex-wrap items-center gap-1 pt-1">
												<Button
													variant="ghost"
													size="sm"
													className="h-7 gap-1 px-2 text-[11px]"
													onClick={() =>
														handleAddStep(
															stage.id,
															createDefaultUiStep("click"),
														)
													}
												>
													<Cursor className="size-3" />+ UI Step
												</Button>
												<Button
													variant="ghost"
													size="sm"
													className="h-7 gap-1 px-2 text-[11px]"
													onClick={() =>
														handleAddStep(
															stage.id,
															createDefaultCliStep(),
														)
													}
												>
													<Keyboard className="size-3" />+ CLI Step
												</Button>
												<Button
													variant="ghost"
													size="sm"
													className="h-7 gap-1 px-2 text-[11px]"
													onClick={() =>
														handleAddStep(
															stage.id,
															createDefaultUiStep("pause"),
														)
													}
												>
													<TimerIcon className="size-3" />+ Wait
												</Button>
											</div>
										</div>
									)}
								</div>
							);
						})}
					</DndContext>
				)}
			</div>
		</section>
	);
}
