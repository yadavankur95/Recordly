import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
	ArrowClockwise,
	Check,
	DownloadSimple,
	MagicWand,
	MicrophoneIcon,
	Pause,
	SpeakerHigh,
	X,
} from "@/components/ui/icons";
import { Input, TextArea } from "@/components/ui/input";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import type {
	DemoStudioKokoroStatus,
	DemoStudioOllamaStatus,
	DemoStudioStage,
	DemoStudioStageNarration,
} from "@/shared/demoStudioTypes";
import { demoRunnerApi, KOKORO_VOICES_FALLBACK } from "./demoRunnerApi";

interface DirectiveChip {
	id: string;
	label: string;
	before: string;
	after?: string;
}

const DIRECTIVE_CHIPS: DirectiveChip[] = [
	{ id: "pause", label: "[pause 1s]", before: "[pause 1s]" },
	{ id: "emphasis", label: "[emphasis]", before: "[emphasis]", after: "[/emphasis]" },
	{ id: "slow", label: "[slow]", before: "[slow]", after: "[/slow]" },
	{ id: "fast", label: "[fast]", before: "[fast]", after: "[/fast]" },
	{ id: "rate", label: "[rate 0.9]", before: "[rate 0.9]", after: "[/rate]" },
	{ id: "pitch", label: "[pitch +2]", before: "[pitch +2]", after: "[/pitch]" },
	{ id: "voice", label: "[voice am_adam]", before: "[voice am_adam]", after: "[/voice]" },
];

export interface KokoroInstallProgressState {
	active: boolean;
	phase?: "model" | "voices" | "done";
	progress?: number;
	status?: string;
}

export interface NarrationPanelProps {
	projectName?: string;
	stage: DemoStudioStage | null;
	kokoroStatus: DemoStudioKokoroStatus | null;
	kokoroInstallProgress: KokoroInstallProgressState;
	ollamaStatus: DemoStudioOllamaStatus | null;
	ollamaStreamingText: string;
	ollamaGenerating: boolean;
	onChangeStageNarration: (next?: DemoStudioStageNarration) => void;
	onInstallKokoro: () => Promise<void>;
	onRefreshAiStatus: () => Promise<void>;
	onSuggestNarration: (options: {
		requestId: string;
		model?: string;
		baseUrl?: string;
	}) => Promise<void>;
	onClearSuggestion: () => void;
}

export function NarrationPanel({
	projectName,
	stage,
	kokoroStatus,
	kokoroInstallProgress,
	ollamaStatus,
	ollamaStreamingText,
	ollamaGenerating,
	onChangeStageNarration,
	onInstallKokoro,
	onRefreshAiStatus,
	onSuggestNarration,
	onClearSuggestion,
}: NarrationPanelProps) {
	const textareaRef = useRef<HTMLTextAreaElement | null>(null);
	const audioRef = useRef<HTMLAudioElement | null>(null);
	const [previewing, setPreviewing] = useState(false);
	const [playingAudio, setPlayingAudio] = useState(false);
	const [selectedModel, setSelectedModel] = useState<string>("");

	const voices = useMemo(
		() => (kokoroStatus?.voices?.length ? kokoroStatus.voices : KOKORO_VOICES_FALLBACK),
		[kokoroStatus],
	);

	const narration = stage?.narration;
	const currentText = narration?.text ?? "";
	const currentVoice = narration?.voice ?? "af_heart";
	const currentSpeed = narration?.speed ?? 1;

	useEffect(() => {
		if (!selectedModel && ollamaStatus) {
			const fallback = ollamaStatus.recommendedModel ?? ollamaStatus.models[0]?.name ?? "";
			if (fallback) setSelectedModel(fallback);
		}
	}, [ollamaStatus, selectedModel]);

	const stopAudio = useCallback(() => {
		if (audioRef.current) {
			audioRef.current.pause();
			audioRef.current.src = "";
			audioRef.current = null;
		}
		setPlayingAudio(false);
	}, []);

	useEffect(() => () => stopAudio(), [stopAudio]);

	const updateNarration = (patch: Partial<DemoStudioStageNarration>) => {
		if (!stage) return;
		const next: DemoStudioStageNarration = {
			text: narration?.text ?? "",
			voice: narration?.voice ?? "af_heart",
			speed: narration?.speed ?? 1,
			...patch,
		};
		if (!next.text && !patch.voice && patch.speed === undefined) {
			onChangeStageNarration(undefined);
			return;
		}
		onChangeStageNarration(next);
	};

	const insertDirective = (chip: DirectiveChip) => {
		const el = textareaRef.current;
		const start = el?.selectionStart ?? currentText.length;
		const end = el?.selectionEnd ?? currentText.length;
		const selected = currentText.slice(start, end);
		const inserted = chip.after
			? `${chip.before}${selected || "text"}${chip.after}`
			: chip.before;
		const nextText = `${currentText.slice(0, start)}${inserted}${currentText.slice(end)}`;
		updateNarration({ text: nextText });
	};

	const handlePreviewAudio = async () => {
		if (playingAudio) {
			stopAudio();
			return;
		}
		if (!currentText.trim()) {
			toast.info("Enter a narration script to preview audio.");
			return;
		}
		setPreviewing(true);
		try {
			const result = await demoRunnerApi.kokoroPreview({
				text: currentText,
				voice: currentVoice,
				speed: currentSpeed,
			});
			stopAudio();
			const mime = result.mimeType ?? "audio/wav";
			const audio = new Audio(`data:${mime};base64,${result.audioBase64}`);
			audioRef.current = audio;
			audio.onended = () => setPlayingAudio(false);
			audio.onerror = () => {
				setPlayingAudio(false);
				toast.error("Could not play Kokoro preview audio.");
			};
			setPlayingAudio(true);
			await audio.play();
		} catch (error) {
			setPlayingAudio(false);
			toast.error(error instanceof Error ? error.message : String(error));
		} finally {
			setPreviewing(false);
		}
	};

	const handleTriggerSuggest = async () => {
		if (!stage) return;
		const requestId = crypto.randomUUID();
		await onSuggestNarration({
			requestId,
			model: selectedModel || undefined,
			baseUrl: ollamaStatus?.baseUrl,
		});
	};

	return (
		<section
			aria-label="Narration script and AI voice"
			className="flex h-full min-h-0 flex-col rounded-2xl border border-default/40 bg-surface-secondary/50"
		>
			<div className="flex items-center justify-between gap-2 border-b border-default/40 px-3 py-2.5">
				<div className="flex items-center gap-1.5">
					<MicrophoneIcon className="size-3.5 text-primary" />
					<h2 className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
						Narration & Voice
					</h2>
				</div>
				{stage && (
					<span className="truncate text-[11px] text-muted-foreground">{stage.name}</span>
				)}
			</div>

			<div className="custom-scrollbar min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
				{!stage ? (
					<div className="rounded-xl border border-dashed border-default/60 p-4 text-center text-xs text-muted-foreground">
						Select a stage to edit its voiceover script and Kokoro voice.
					</div>
				) : (
					<>
						{/* On-demand Kokoro TTS setup card */}
						{kokoroStatus && !kokoroStatus.ready && (
							<div className="space-y-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3">
								<div className="flex items-start justify-between gap-2">
									<div>
										<p className="text-xs font-semibold text-foreground">
											Kokoro TTS Model Required
										</p>
										<p className="mt-0.5 text-[11px] text-muted-foreground">
											{kokoroStatus.packageAvailable
												? "Download the local Kokoro ONNX voice model for offline narration synthesis."
												: "Kokoro runtime package is unavailable; check local assets or download model."}
										</p>
									</div>
									<Button
										variant="secondary"
										size="sm"
										className="h-7 shrink-0 gap-1 px-2 text-xs"
										disabled={kokoroInstallProgress.active}
										onClick={() => void onInstallKokoro()}
									>
										<DownloadSimple className="size-3.5" />
										{kokoroInstallProgress.active
											? "Downloading…"
											: "Download Kokoro"}
									</Button>
								</div>

								{kokoroInstallProgress.active && (
									<div className="space-y-1">
										<div className="h-1.5 w-full overflow-hidden rounded-full bg-default/40">
											<div
												className="h-full bg-primary transition-all"
												style={{
													width: `${Math.min(100, Math.max(5, kokoroInstallProgress.progress ?? 10))}%`,
												}}
											/>
										</div>
										<p className="text-[11px] text-muted-foreground">
											{kokoroInstallProgress.status ??
												`Downloading ${kokoroInstallProgress.phase ?? "model"}…`}
										</p>
									</div>
								)}
							</div>
						)}

						{/* Voice & Speed selector */}
						<div className="grid grid-cols-[1fr_84px] gap-2">
							<div>
								<label className="mb-1 block text-[11px] text-muted-foreground">
									Kokoro Voice ({voices.length})
								</label>
								<Select
									aria-label="Kokoro voice"
									value={currentVoice}
									onValueChange={(value) => updateNarration({ voice: value })}
								>
									<SelectTrigger className="h-8 text-xs">
										<SelectValue />
									</SelectTrigger>
									<SelectContent>
										{voices.map((voice) => (
											<SelectItem key={voice.id} value={voice.id}>
												{voice.name} ({voice.language} · {voice.gender})
											</SelectItem>
										))}
									</SelectContent>
								</Select>
							</div>
							<div>
								<label className="mb-1 block text-[11px] text-muted-foreground">
									Speed
								</label>
								<Input
									aria-label="Narration speed"
									type="number"
									step="0.05"
									min={0.5}
									max={2}
									value={String(currentSpeed)}
									onChange={(event) => {
										const speed = Number.parseFloat(event.target.value);
										updateNarration({
											speed: Number.isFinite(speed) ? speed : 1,
										});
									}}
									className="h-8 text-xs"
								/>
							</div>
						</div>

						{/* Directive chips */}
						<div className="space-y-1.5">
							<span className="block text-[11px] text-muted-foreground">
								Quick Directives
							</span>
							<div className="flex flex-wrap gap-1">
								{DIRECTIVE_CHIPS.map((chip) => (
									<button
										key={chip.id}
										type="button"
										onClick={() => insertDirective(chip)}
										className="rounded-md border border-default/50 bg-surface px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground transition-colors hover:border-primary/50 hover:text-foreground"
									>
										{chip.label}
									</button>
								))}
							</div>
						</div>

						{/* Stage narration editor */}
						<div>
							<div className="mb-1 flex items-center justify-between">
								<label className="text-[11px] text-muted-foreground">
									Stage Script
								</label>
								<Button
									variant="secondary"
									size="sm"
									className="h-7 gap-1 px-2 text-xs"
									disabled={
										previewing ||
										(!currentText.trim() && !playingAudio) ||
										(kokoroStatus !== null && !kokoroStatus.ready)
									}
									onClick={() => void handlePreviewAudio()}
								>
									{playingAudio ? (
										<>
											<Pause className="size-3.5" />
											Stop Preview
										</>
									) : (
										<>
											<SpeakerHigh className="size-3.5" />
											{previewing ? "Synthesizing…" : "Preview Audio"}
										</>
									)}
								</Button>
							</div>
							<TextArea
								ref={textareaRef}
								aria-label="Stage narration script"
								value={currentText}
								onChange={(event) => updateNarration({ text: event.target.value })}
								rows={5}
								placeholder={`Write narration for ${projectName ?? "this demo"} stage…`}
								className="w-full px-2.5 py-2 text-xs leading-relaxed"
							/>
						</div>

						{/* Ollama AI Suggest */}
						<div className="space-y-2 rounded-xl border border-default/40 bg-surface/60 p-3">
							<div className="flex items-center justify-between gap-2">
								<div className="flex items-center gap-1.5">
									<MagicWand className="size-3.5 text-primary" />
									<span className="text-xs font-semibold text-foreground">
										AI Suggest (Ollama)
									</span>
								</div>
								<div className="flex items-center gap-1.5">
									<span
										className={
											ollamaStatus?.available
												? "text-[11px] text-emerald-500"
												: "text-[11px] text-muted-foreground"
										}
									>
										{ollamaStatus?.available ? "Connected" : "Offline"}
									</span>
									<Button
										variant="ghost"
										size="icon"
										className="size-6 min-w-6"
										title="Refresh Ollama status"
										onClick={() => void onRefreshAiStatus()}
									>
										<ArrowClockwise className="size-3" />
									</Button>
								</div>
							</div>

							<div className="flex items-center gap-1.5">
								<div className="min-w-0 flex-1">
									<Select
										aria-label="Ollama model"
										value={selectedModel}
										disabled={!ollamaStatus?.models.length}
										onValueChange={setSelectedModel}
									>
										<SelectTrigger className="h-8 text-xs">
											<SelectValue placeholder="No local models" />
										</SelectTrigger>
										<SelectContent>
											{(ollamaStatus?.models ?? []).map((model) => (
												<SelectItem key={model.name} value={model.name}>
													{model.name}
												</SelectItem>
											))}
										</SelectContent>
									</Select>
								</div>
								<Button
									variant="secondary"
									size="sm"
									className="h-8 shrink-0 gap-1 px-2.5 text-xs"
									disabled={
										ollamaGenerating ||
										!ollamaStatus?.available ||
										stage.steps.length === 0
									}
									onClick={() => void handleTriggerSuggest()}
								>
									<MagicWand className="size-3.5" />
									{ollamaGenerating ? "Generating…" : "AI Suggest"}
								</Button>
							</div>

							{(ollamaStreamingText || ollamaGenerating) && (
								<div className="space-y-2 rounded-lg border border-primary/30 bg-primary/5 p-2.5">
									<p className="whitespace-pre-wrap text-xs leading-relaxed text-foreground">
										{ollamaStreamingText || "Thinking…"}
									</p>
									{ollamaStreamingText && !ollamaGenerating && (
										<div className="flex items-center justify-end gap-1.5">
											<Button
												variant="ghost"
												size="sm"
												className="h-7 gap-1 px-2 text-[11px]"
												onClick={onClearSuggestion}
											>
												<X className="size-3" />
												Dismiss
											</Button>
											<Button
												variant="outline"
												size="sm"
												className="h-7 px-2 text-[11px]"
												onClick={() => {
													const combined = currentText.trim()
														? `${currentText.trim()}\n${ollamaStreamingText.trim()}`
														: ollamaStreamingText.trim();
													updateNarration({ text: combined });
													onClearSuggestion();
												}}
											>
												Append
											</Button>
											<Button
												variant="default"
												size="sm"
												className="h-7 gap-1 px-2 text-[11px]"
												onClick={() => {
													updateNarration({
														text: ollamaStreamingText.trim(),
													});
													onClearSuggestion();
												}}
											>
												<Check className="size-3" />
												Replace Script
											</Button>
										</div>
									)}
								</div>
							)}
						</div>
					</>
				)}
			</div>
		</section>
	);
}
