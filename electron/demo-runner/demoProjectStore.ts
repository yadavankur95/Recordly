import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { z } from "zod";
import {
	AUTH_STAGE_NAME,
	DEFAULT_AUTH_PREAMBLE,
	type DemoConfig,
	type DemoSettings,
	type DemoStep,
	type StageNarrationConfig,
	settingsSchema,
	stageNarrationSchema,
} from "./schema";
import { parseDemoYamlLoose, serializeDemo } from "./yamlSerializer";

export const DEMO_PROJECTS_DIRECTORY_NAME = "DemoProjects";
export const DEMO_MANIFEST_FILE_NAME = "demo.yaml";
export const DEMO_METADATA_FILE_NAME = ".recordly-demo.json";
export const DEMO_STAGES_DIR_NAME = "stages";

export interface DemoStageMetadata {
	id: string;
	/** Stage file base name without .yaml (e.g. "01-opening" or "_auth"). */
	name: string;
	title?: string;
	kind: "stage" | "auth";
	requiresAuth: boolean;
	collapsed?: boolean;
	narration?: StageNarrationConfig;
}

export interface RecordlyDemoMetadata {
	version: 1;
	id: string;
	name: string;
	slug: string;
	description?: string;
	createdAt: string;
	updatedAt: string;
	stages: DemoStageMetadata[];
	replaySettings?: DemoSettings;
	linkedRecordlyProjectPath?: string;
}

export interface DemoProjectStage {
	id: string;
	name: string;
	title?: string;
	kind: "stage" | "auth";
	requiresAuth: boolean;
	collapsed?: boolean;
	narration?: StageNarrationConfig;
	defaults?: Record<string, string>;
	steps: DemoStep[];
}

export interface DemoProject {
	id: string;
	name: string;
	slug: string;
	description?: string;
	projectDir: string;
	manifestPath: string;
	metadataPath: string;
	defaults?: Record<string, string>;
	settings?: DemoSettings;
	replaySettings?: DemoSettings;
	linkedRecordlyProjectPath?: string;
	stages: DemoProjectStage[];
	createdAt: string;
	updatedAt: string;
}

export interface DemoProjectSummary {
	id: string;
	name: string;
	slug: string;
	description?: string;
	projectDir: string;
	manifestPath: string;
	stageCount: number;
	stepCount: number;
	linkedRecordlyProjectPath?: string;
	createdAt: string;
	updatedAt: string;
}

export interface CreateDemoStageInput {
	name: string;
	title?: string;
	requiresAuth?: boolean;
	collapsed?: boolean;
	narration?: StageNarrationConfig;
	defaults?: Record<string, string>;
	steps?: DemoStep[];
}

export interface CreateDemoProjectInput {
	name: string;
	description?: string;
	defaults?: Record<string, string>;
	settings?: DemoSettings;
	replaySettings?: DemoSettings;
	linkedRecordlyProjectPath?: string;
	stages?: CreateDemoStageInput[];
}

export interface ProjectFileEntry {
	path: string;
	contents: string;
}

export interface BuildProjectFilesResult {
	files: ProjectFileEntry[];
	warnings: string[];
}

export interface SaveDemoProjectResult {
	project: DemoProject;
	warnings: string[];
}

export interface ZipEntry {
	/** Path inside the archive, using forward slashes. */
	path: string;
	data: Buffer | string;
}

const stageMetadataSchema = z.object({
	id: z.string(),
	name: z.string(),
	title: z.string().optional(),
	kind: z.enum(["stage", "auth"]),
	requiresAuth: z.boolean(),
	collapsed: z.boolean().optional(),
	narration: stageNarrationSchema.optional(),
});

const metadataSchema = z.object({
	version: z.literal(1),
	id: z.string(),
	name: z.string(),
	slug: z.string(),
	description: z.string().optional(),
	createdAt: z.string(),
	updatedAt: z.string(),
	stages: z.array(stageMetadataSchema),
	replaySettings: settingsSchema,
	linkedRecordlyProjectPath: z.string().optional(),
});

const ZIP_LOCAL_HEADER = 0x04034b50;
const ZIP_CENTRAL_HEADER = 0x02014b50;
const ZIP_END_OF_CENTRAL_DIRECTORY = 0x06054b50;
const ZIP_VERSION = 20;
const ZIP_UTF8_FLAG = 0x0800;
const ZIP_DEFLATED = 8;
const ZIP_STORED = 0;

function dosDateTime(date: Date): { time: number; date: number } {
	const year = Math.max(1980, date.getFullYear());
	return {
		time:
			(date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2),
		date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
	};
}

/**
 * Minimal ZIP writer using Node's built-in `zlib` (`deflateRawSync` and `crc32`).
 * Writes standard local headers, central directory, and end-of-central-directory records.
 */
export function createZip(entries: ZipEntry[], options: { modifiedAt?: Date } = {}): Buffer {
	const { time, date } = dosDateTime(options.modifiedAt ?? new Date());
	const locals: Buffer[] = [];
	const centrals: Buffer[] = [];
	let offset = 0;

	for (const entry of entries) {
		const name = Buffer.from(entry.path.replace(/\\/g, "/"), "utf8");
		const contents = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, "utf8");
		const deflated = deflateRawSync(contents);

		// Tiny files can deflate larger than they started; store those verbatim.
		const compressed = deflated.length < contents.length ? deflated : contents;
		const method = compressed === deflated ? ZIP_DEFLATED : ZIP_STORED;
		const checksum = crc32(contents);

		const local = Buffer.alloc(30);
		local.writeUInt32LE(ZIP_LOCAL_HEADER, 0);
		local.writeUInt16LE(ZIP_VERSION, 4);
		local.writeUInt16LE(ZIP_UTF8_FLAG, 6);
		local.writeUInt16LE(method, 8);
		local.writeUInt16LE(time, 10);
		local.writeUInt16LE(date, 12);
		local.writeUInt32LE(checksum, 14);
		local.writeUInt32LE(compressed.length, 18);
		local.writeUInt32LE(contents.length, 22);
		local.writeUInt16LE(name.length, 26);
		local.writeUInt16LE(0, 28);
		locals.push(local, name, compressed);

		const central = Buffer.alloc(46);
		central.writeUInt32LE(ZIP_CENTRAL_HEADER, 0);
		central.writeUInt16LE(ZIP_VERSION, 4);
		central.writeUInt16LE(ZIP_VERSION, 6);
		central.writeUInt16LE(ZIP_UTF8_FLAG, 8);
		central.writeUInt16LE(method, 10);
		central.writeUInt16LE(time, 12);
		central.writeUInt16LE(date, 14);
		central.writeUInt32LE(checksum, 16);
		central.writeUInt32LE(compressed.length, 20);
		central.writeUInt32LE(contents.length, 24);
		central.writeUInt16LE(name.length, 28);
		central.writeUInt32LE(offset, 42);
		centrals.push(central, name);

		offset += local.length + name.length + compressed.length;
	}

	const centralDirectory = Buffer.concat(centrals);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(ZIP_END_OF_CENTRAL_DIRECTORY, 0);
	end.writeUInt16LE(entries.length, 8);
	end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(centralDirectory.length, 12);
	end.writeUInt32LE(offset, 16);

	return Buffer.concat([...locals, centralDirectory, end]);
}

export function slugifyDemoName(name: string): string {
	return (
		name
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 48) || "demo"
	);
}

function validateStageName(stageName: string): string {
	const trimmed = stageName.trim();
	if (!trimmed || trimmed === "." || trimmed === ".." || /[/\\]/.test(trimmed)) {
		throw new Error(`Invalid stage name: "${stageName}"`);
	}
	return trimmed;
}

function stripBom(content: string): string {
	return content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
}

async function pathExists(targetPath: string): Promise<boolean> {
	try {
		await fs.access(targetPath);
		return true;
	} catch {
		return false;
	}
}

async function atomicWriteFile(filePath: string, contents: string | Buffer): Promise<void> {
	const dir = path.dirname(filePath);
	await fs.mkdir(dir, { recursive: true });
	const tmpPath = `${filePath}.${randomUUID()}.tmp`;
	const handle = await fs.open(tmpPath, "w", 0o600);
	let closed = false;
	try {
		if (typeof contents === "string") {
			await handle.writeFile(contents, "utf8");
		} else {
			await handle.writeFile(contents);
		}
		await handle.sync();
		await handle.close();
		closed = true;
		await fs.rename(tmpPath, filePath);
	} finally {
		if (!closed) {
			try {
				await handle.close();
			} catch {
				/* Preserve original failure. */
			}
		}
		try {
			await fs.rm(tmpPath, { force: true });
		} catch {
			/* Rename may have consumed temporary file. */
		}
	}
}

export async function getDemoProjectsDirPath(rootDir?: string): Promise<string> {
	if (rootDir) {
		return path.resolve(rootDir);
	}
	const { getRecordingsDirPath } = await import("../ipc/utils");
	return path.join(await getRecordingsDirPath(), DEMO_PROJECTS_DIRECTORY_NAME);
}

export async function getDemoProjectsDir(rootDir?: string): Promise<string> {
	const dir = await getDemoProjectsDirPath(rootDir);
	await fs.mkdir(dir, { recursive: true });
	return dir;
}

async function allocateProjectDir(
	rootDir: string,
	name: string,
): Promise<{ dir: string; slug: string }> {
	const base = slugifyDemoName(name);
	let candidate = base;
	let suffix = 2;
	for (;;) {
		const candidateDir = path.join(rootDir, candidate);
		if (!(await pathExists(candidateDir))) {
			return { dir: candidateDir, slug: candidate };
		}
		candidate = `${base}-${suffix}`;
		suffix += 1;
	}
}

function splitProjectStages(stages: DemoProjectStage[]): {
	regular: DemoProjectStage[];
	auth?: DemoProjectStage;
} {
	const auth = stages.find((s) => s.kind === "auth" || s.name === AUTH_STAGE_NAME);
	const regular = stages.filter((s) => s !== auth);
	return { regular, auth };
}

function buildMetadata(project: DemoProject): RecordlyDemoMetadata {
	const replaySettings = project.replaySettings ?? project.settings;
	return {
		version: 1,
		id: project.id,
		name: project.name,
		slug: project.slug,
		...(project.description !== undefined ? { description: project.description } : {}),
		createdAt: project.createdAt,
		updatedAt: project.updatedAt,
		stages: project.stages.map((stage) => ({
			id: stage.id,
			name: stage.name,
			...(stage.title !== undefined ? { title: stage.title } : {}),
			kind: stage.kind,
			requiresAuth: stage.kind === "auth" ? false : stage.requiresAuth,
			...(stage.collapsed !== undefined ? { collapsed: stage.collapsed } : {}),
			...(stage.narration !== undefined ? { narration: stage.narration } : {}),
		})),
		...(replaySettings && Object.keys(replaySettings).length > 0 ? { replaySettings } : {}),
		...(project.linkedRecordlyProjectPath !== undefined
			? { linkedRecordlyProjectPath: project.linkedRecordlyProjectPath }
			: {}),
	};
}

export function buildDemoProjectFiles(
	project: DemoProject,
	options: { includeMetadata?: boolean; manifestName?: string } = {},
): BuildProjectFilesResult {
	const manifestName = options.manifestName ?? DEMO_MANIFEST_FILE_NAME;
	const { regular, auth } = splitProjectStages(project.stages);
	const warnings: string[] = [];

	// `loadDemoYaml` rejects stage files with 0 steps; omit empty regular stages from `includes`
	// and warn the caller while still saving their stage YAML and `.recordly-demo.json`.
	const includableStages = regular.filter((stage) => {
		if (stage.steps.length > 0) return true;
		warnings.push(
			`Stage "${stage.name}" has no steps and was left out of ${manifestName} includes. Add a step to include it in runs.`,
		);
		return false;
	});

	const baseSettings: DemoSettings = { ...(project.settings ?? project.replaySettings ?? {}) };
	if (auth) {
		baseSettings.auth = {
			...baseSettings.auth,
			preamble: DEFAULT_AUTH_PREAMBLE,
		};
	} else if (baseSettings.auth) {
		delete baseSettings.auth;
	}

	const manifest: DemoConfig = {
		name: project.name,
		...(project.defaults && Object.keys(project.defaults).length > 0
			? { defaults: project.defaults }
			: {}),
		...(Object.keys(baseSettings).length > 0 ? { settings: baseSettings } : {}),
		includes: includableStages.map(
			(stage) => `${DEMO_STAGES_DIR_NAME}/${validateStageName(stage.name)}.yaml`,
		),
	};

	const files: ProjectFileEntry[] = [
		{
			path: manifestName,
			contents: serializeDemo(manifest, { strict: false }),
		},
	];

	for (const stage of [...regular, ...(auth ? [auth] : [])]) {
		const safeName = validateStageName(stage.name);
		const stageConfig: DemoConfig = {
			name: stage.name,
			...(stage.defaults && Object.keys(stage.defaults).length > 0
				? { defaults: stage.defaults }
				: {}),
			...(stage.narration ? { narration: stage.narration } : {}),
			requiresAuth:
				stage.kind === "auth" || stage.name === AUTH_STAGE_NAME
					? false
					: stage.requiresAuth,
			steps: stage.steps,
		};
		files.push({
			path: `${DEMO_STAGES_DIR_NAME}/${safeName}.yaml`,
			contents: serializeDemo(stageConfig, { strict: false }),
		});
	}

	if (options.includeMetadata) {
		files.push({
			path: DEMO_METADATA_FILE_NAME,
			contents: `${JSON.stringify(buildMetadata(project), null, 2)}\n`,
		});
	}

	return { files, warnings };
}

export function buildRunnableDemoConfig(
	project: DemoProject,
	options: { stageId?: string; stageName?: string } = {},
): DemoConfig {
	const { regular, auth } = splitProjectStages(project.stages);

	let steps: DemoStep[];
	if (options.stageId || options.stageName) {
		const target = project.stages.find(
			(stage) =>
				(options.stageId && stage.id === options.stageId) ||
				(options.stageName && stage.name === options.stageName),
		);
		if (!target) {
			throw new Error(`Stage not found: ${options.stageId ?? options.stageName}`);
		}
		const preamble = target.requiresAuth && auth ? auth.steps : [];
		steps = [...preamble, ...target.steps];
	} else {
		steps = regular.flatMap((stage) => stage.steps);
	}

	const settings = project.settings ?? project.replaySettings;
	return {
		name: project.name,
		...(project.defaults && Object.keys(project.defaults).length > 0
			? { defaults: project.defaults }
			: {}),
		...(settings && Object.keys(settings).length > 0 ? { settings } : {}),
		steps,
	};
}

async function resolveProjectLocation(projectDirOrManifestPath: string): Promise<{
	projectDir: string;
	manifestPath: string;
	metadataPath: string;
}> {
	const resolved = path.resolve(projectDirOrManifestPath);
	const isYamlFile =
		resolved.endsWith(".yaml") ||
		resolved.endsWith(".yml") ||
		((await pathExists(resolved)) && (await fs.stat(resolved)).isFile());

	const projectDir = isYamlFile ? path.dirname(resolved) : resolved;
	const manifestPath = isYamlFile ? resolved : path.join(projectDir, DEMO_MANIFEST_FILE_NAME);
	const metadataPath = path.join(projectDir, DEMO_METADATA_FILE_NAME);
	return { projectDir, manifestPath, metadataPath };
}

async function readMetadataFile(metadataPath: string): Promise<RecordlyDemoMetadata | undefined> {
	if (!(await pathExists(metadataPath))) {
		return undefined;
	}
	const raw = await fs.readFile(metadataPath, "utf8");
	const parsed = JSON.parse(stripBom(raw)) as unknown;
	return metadataSchema.parse(parsed);
}

async function readOptionalYaml(filePath: string): Promise<DemoConfig | undefined> {
	if (!(await pathExists(filePath))) {
		return undefined;
	}
	const content = await fs.readFile(filePath, "utf8");
	return parseDemoYamlLoose(content);
}

export async function loadDemoProject(projectDirOrManifestPath: string): Promise<DemoProject> {
	const { projectDir, manifestPath, metadataPath } =
		await resolveProjectLocation(projectDirOrManifestPath);
	const metadata = await readMetadataFile(metadataPath);
	const manifest = await readOptionalYaml(manifestPath);

	if (!metadata && !manifest) {
		throw new Error(`Demo project not found at ${projectDir}`);
	}

	const stages: DemoProjectStage[] = [];
	const seenNames = new Set<string>();

	const authPreambleRel =
		manifest?.settings?.auth?.preamble ??
		metadata?.replaySettings?.auth?.preamble ??
		DEFAULT_AUTH_PREAMBLE;

	// 1. Load stages in metadata order so stage ordering, IDs, collapse state, and empty stages persist.
	if (metadata) {
		for (const metaStage of metadata.stages) {
			const safeName = validateStageName(metaStage.name);
			if (seenNames.has(safeName)) continue;
			seenNames.add(safeName);

			const isAuth = metaStage.kind === "auth" || safeName === AUTH_STAGE_NAME;
			const stageFilePath = isAuth
				? path.resolve(projectDir, authPreambleRel)
				: path.join(projectDir, DEMO_STAGES_DIR_NAME, `${safeName}.yaml`);
			const stageYaml = await readOptionalYaml(stageFilePath);

			stages.push({
				id: metaStage.id,
				name: safeName,
				...(metaStage.title !== undefined ? { title: metaStage.title } : {}),
				kind: isAuth ? "auth" : "stage",
				requiresAuth: isAuth ? false : (stageYaml?.requiresAuth ?? metaStage.requiresAuth),
				...(metaStage.collapsed !== undefined ? { collapsed: metaStage.collapsed } : {}),
				...((stageYaml?.narration ?? metaStage.narration)
					? { narration: stageYaml?.narration ?? metaStage.narration }
					: {}),
				...(stageYaml?.defaults ? { defaults: stageYaml.defaults } : {}),
				steps: stageYaml?.steps ?? [],
			});
		}
	}

	// 2. Discover any stages listed in demo.yaml `includes` that are not yet in metadata.
	for (const includePath of manifest?.includes ?? []) {
		const stageName = validateStageName(path.basename(includePath, path.extname(includePath)));
		if (stageName === AUTH_STAGE_NAME || seenNames.has(stageName)) {
			continue;
		}
		const resolvedInclude = path.resolve(projectDir, includePath);
		const stageYaml = await readOptionalYaml(resolvedInclude);
		if (!stageYaml) {
			continue;
		}
		seenNames.add(stageName);
		stages.push({
			id: randomUUID(),
			name: stageName,
			kind: "stage",
			requiresAuth: stageYaml.requiresAuth ?? true,
			...(stageYaml.narration ? { narration: stageYaml.narration } : {}),
			...(stageYaml.defaults ? { defaults: stageYaml.defaults } : {}),
			steps: stageYaml.steps ?? [],
		});
	}

	// 3. Support standalone manifests with inline `steps`.
	if (manifest?.steps && manifest.steps.length > 0 && !seenNames.has("main")) {
		seenNames.add("main");
		stages.push({
			id: randomUUID(),
			name: "main",
			kind: "stage",
			requiresAuth: manifest.requiresAuth ?? false,
			...(manifest.narration ? { narration: manifest.narration } : {}),
			steps: manifest.steps,
		});
	}

	// 4. Load `_auth` preamble if present on disk and not yet loaded.
	if (!seenNames.has(AUTH_STAGE_NAME)) {
		const authPath = path.resolve(projectDir, authPreambleRel);
		const authYaml = await readOptionalYaml(authPath);
		if (authYaml) {
			seenNames.add(AUTH_STAGE_NAME);
			stages.push({
				id: randomUUID(),
				name: AUTH_STAGE_NAME,
				title: "Auth Preamble",
				kind: "auth",
				requiresAuth: false,
				...(authYaml.narration ? { narration: authYaml.narration } : {}),
				...(authYaml.defaults ? { defaults: authYaml.defaults } : {}),
				steps: authYaml.steps ?? [],
			});
		}
	}

	const dirStat = await fs.stat(projectDir);
	const fallbackTimestamp = dirStat.mtime.toISOString();
	const name = metadata?.name ?? manifest?.name ?? path.basename(projectDir);
	const slug = metadata?.slug ?? slugifyDemoName(name);
	const settings = manifest?.settings ?? metadata?.replaySettings;
	const replaySettings = metadata?.replaySettings ?? manifest?.settings;

	return {
		id: metadata?.id ?? randomUUID(),
		name,
		slug,
		...(metadata?.description !== undefined ? { description: metadata.description } : {}),
		projectDir,
		manifestPath,
		metadataPath,
		...(manifest?.defaults ? { defaults: manifest.defaults } : {}),
		...(settings ? { settings } : {}),
		...(replaySettings ? { replaySettings } : {}),
		...(metadata?.linkedRecordlyProjectPath !== undefined
			? { linkedRecordlyProjectPath: metadata.linkedRecordlyProjectPath }
			: {}),
		stages,
		createdAt: metadata?.createdAt ?? fallbackTimestamp,
		updatedAt: metadata?.updatedAt ?? fallbackTimestamp,
	};
}

export async function saveDemoProject(project: DemoProject): Promise<SaveDemoProjectResult> {
	const now = new Date().toISOString();
	const updated: DemoProject = {
		...project,
		manifestPath: path.join(project.projectDir, DEMO_MANIFEST_FILE_NAME),
		metadataPath: path.join(project.projectDir, DEMO_METADATA_FILE_NAME),
		updatedAt: now,
	};

	const { files, warnings } = buildDemoProjectFiles(updated, {
		includeMetadata: true,
		manifestName: DEMO_MANIFEST_FILE_NAME,
	});

	await fs.mkdir(path.join(updated.projectDir, DEMO_STAGES_DIR_NAME), { recursive: true });

	for (const file of files) {
		const targetPath = path.join(updated.projectDir, file.path);
		await atomicWriteFile(targetPath, file.contents);
	}

	// Remove orphaned stage YAML files that are no longer part of the project.
	const expectedStageFiles = new Set(
		updated.stages.map((stage) => `${validateStageName(stage.name)}.yaml`),
	);
	const stagesDir = path.join(updated.projectDir, DEMO_STAGES_DIR_NAME);
	const existingEntries = await fs.readdir(stagesDir, { withFileTypes: true });
	for (const entry of existingEntries) {
		if (
			entry.isFile() &&
			(entry.name.endsWith(".yaml") || entry.name.endsWith(".yml")) &&
			!expectedStageFiles.has(entry.name)
		) {
			await fs.rm(path.join(stagesDir, entry.name), { force: true });
		}
	}

	return { project: updated, warnings };
}

export async function createDemoProject(
	input: CreateDemoProjectInput,
	rootDir?: string,
): Promise<SaveDemoProjectResult> {
	const name = input.name.trim() || "Untitled Demo";
	const baseDir = await getDemoProjectsDir(rootDir);
	const { dir: projectDir, slug } = await allocateProjectDir(baseDir, name);
	const now = new Date().toISOString();

	const stages: DemoProjectStage[] =
		input.stages && input.stages.length > 0
			? input.stages.map((stage) => {
					const safeName = validateStageName(stage.name);
					const isAuth = safeName === AUTH_STAGE_NAME;
					return {
						id: randomUUID(),
						name: safeName,
						...(stage.title !== undefined ? { title: stage.title } : {}),
						kind: isAuth ? "auth" : "stage",
						requiresAuth: isAuth ? false : (stage.requiresAuth ?? false),
						...(stage.collapsed !== undefined ? { collapsed: stage.collapsed } : {}),
						...(stage.narration ? { narration: stage.narration } : {}),
						...(stage.defaults ? { defaults: stage.defaults } : {}),
						steps: stage.steps ?? [],
					};
				})
			: [
					{
						id: randomUUID(),
						name: "main",
						kind: "stage",
						requiresAuth: false,
						steps: [],
					},
				];

	const settings = input.settings ?? input.replaySettings;
	const replaySettings = input.replaySettings ?? input.settings;

	const project: DemoProject = {
		id: randomUUID(),
		name,
		slug,
		...(input.description !== undefined ? { description: input.description } : {}),
		projectDir,
		manifestPath: path.join(projectDir, DEMO_MANIFEST_FILE_NAME),
		metadataPath: path.join(projectDir, DEMO_METADATA_FILE_NAME),
		...(input.defaults ? { defaults: input.defaults } : {}),
		...(settings ? { settings } : {}),
		...(replaySettings ? { replaySettings } : {}),
		...(input.linkedRecordlyProjectPath !== undefined
			? { linkedRecordlyProjectPath: input.linkedRecordlyProjectPath }
			: {}),
		stages,
		createdAt: now,
		updatedAt: now,
	};

	return saveDemoProject(project);
}

export async function listDemoProjects(rootDir?: string): Promise<DemoProjectSummary[]> {
	const baseDir = await getDemoProjectsDirPath(rootDir);
	if (!(await pathExists(baseDir))) {
		return [];
	}

	const entries = await fs.readdir(baseDir, { withFileTypes: true });
	const summaries: DemoProjectSummary[] = [];

	for (const entry of entries) {
		if (!entry.isDirectory()) continue;
		const projectDir = path.join(baseDir, entry.name);
		const hasMeta = await pathExists(path.join(projectDir, DEMO_METADATA_FILE_NAME));
		const hasManifest = await pathExists(path.join(projectDir, DEMO_MANIFEST_FILE_NAME));
		if (!hasMeta && !hasManifest) continue;

		try {
			const loaded = await loadDemoProject(projectDir);
			const stepCount = loaded.stages.reduce((sum, stage) => sum + stage.steps.length, 0);
			summaries.push({
				id: loaded.id,
				name: loaded.name,
				slug: loaded.slug,
				...(loaded.description !== undefined ? { description: loaded.description } : {}),
				projectDir: loaded.projectDir,
				manifestPath: loaded.manifestPath,
				stageCount: loaded.stages.length,
				stepCount,
				...(loaded.linkedRecordlyProjectPath !== undefined
					? { linkedRecordlyProjectPath: loaded.linkedRecordlyProjectPath }
					: {}),
				createdAt: loaded.createdAt,
				updatedAt: loaded.updatedAt,
			});
		} catch {
			// Skip unreadable/corrupted entries rather than failing the whole listing.
		}
	}

	return summaries.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export async function deleteDemoProject(projectDir: string): Promise<void> {
	await fs.rm(path.resolve(projectDir), { recursive: true, force: true });
}

export async function importDemoProject(
	sourceDirOrManifestPath: string,
	options: { rootDir?: string; name?: string; linkedRecordlyProjectPath?: string } = {},
): Promise<SaveDemoProjectResult> {
	const loaded = await loadDemoProject(sourceDirOrManifestPath);
	const baseDir = await getDemoProjectsDir(options.rootDir);
	const name = options.name?.trim() || loaded.name;
	const { dir: projectDir, slug } = await allocateProjectDir(baseDir, name);
	const now = new Date().toISOString();

	const imported: DemoProject = {
		...loaded,
		id: randomUUID(),
		name,
		slug,
		projectDir,
		manifestPath: path.join(projectDir, DEMO_MANIFEST_FILE_NAME),
		metadataPath: path.join(projectDir, DEMO_METADATA_FILE_NAME),
		stages: loaded.stages.map((stage) => ({
			...stage,
			id: randomUUID(),
		})),
		...(options.linkedRecordlyProjectPath !== undefined
			? { linkedRecordlyProjectPath: options.linkedRecordlyProjectPath }
			: {}),
		createdAt: now,
		updatedAt: now,
	};

	return saveDemoProject(imported);
}

export async function exportDemoProjectToFolder(
	projectOrDir: string | DemoProject,
	targetDir: string,
	options: { includeMetadata?: boolean } = {},
): Promise<{ targetDir: string; files: string[]; warnings: string[] }> {
	const project =
		typeof projectOrDir === "string" ? await loadDemoProject(projectOrDir) : projectOrDir;
	const resolvedTargetDir = path.resolve(targetDir);
	const { files, warnings } = buildDemoProjectFiles(project, {
		includeMetadata: options.includeMetadata ?? false,
	});

	await fs.mkdir(resolvedTargetDir, { recursive: true });
	for (const file of files) {
		await atomicWriteFile(path.join(resolvedTargetDir, file.path), file.contents);
	}

	return {
		targetDir: resolvedTargetDir,
		files: files.map((file) => file.path),
		warnings,
	};
}

export async function exportDemoProjectToZip(
	projectOrDir: string | DemoProject,
	targetZipPath: string,
	options: { includeMetadata?: boolean; rootFolderName?: string } = {},
): Promise<{ zipPath: string; warnings: string[] }> {
	const project =
		typeof projectOrDir === "string" ? await loadDemoProject(projectOrDir) : projectOrDir;
	const resolvedZipPath = path.resolve(targetZipPath);
	const folderPrefix = options.rootFolderName ?? project.slug;
	const { files, warnings } = buildDemoProjectFiles(project, {
		includeMetadata: options.includeMetadata ?? false,
	});

	const archive = createZip(
		files.map((file) => ({
			path: folderPrefix ? `${folderPrefix}/${file.path}` : file.path,
			data: file.contents,
		})),
	);
	await atomicWriteFile(resolvedZipPath, archive);

	return { zipPath: resolvedZipPath, warnings };
}
