// Instructions: Claude Code-style auto memory per project, under ~/.pi/agent/memories.
// Off until `/memory on`.
import { mkdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@earendil-works/pi-coding-agent";

// prompt.md and the index limits follow Claude Code 2.1.328's auto memory.
const PROMPT_FILE = fileURLToPath(new URL("./prompt.md", import.meta.url));
const INDEX_FILE = "MEMORY.md";
const SWITCH_FILE = "config.json";
const MAX_INDEX_LINES = 200;
const MAX_INDEX_CHARS = 25_000;
const INDEX_LIMIT = `${MAX_INDEX_LINES} lines or ${MAX_INDEX_CHARS.toLocaleString("en-US")} characters`;
const EMPTY_INDEX = "(empty: no memories saved yet)";
const HOW_TO_SHORTEN = "keep one line per entry, move detail into memory files, and merge or drop stale entries";

export function projectRoot(gitCommonDir: string | undefined, cwd: string): string {
	if (!gitCommonDir) return cwd;
	const isMainCheckoutGitDir = path.basename(gitCommonDir) === ".git";
	return isMainCheckoutGitDir ? path.dirname(gitCommonDir) : gitCommonDir; // submodule or bare repository
}

export function projectSlug(root: string): string {
	// Not [^A-Za-z0-9]: "/문서" and "/자료" would get the same slug.
	return root.replace(/[^\p{L}\p{N}]/gu, "-");
}

const normalize = (raw: string) => raw.replace(/\r\n/g, "\n").trim();

export function truncateIndex(raw: string): string {
	const text = normalize(raw);
	if (!text) return EMPTY_INDEX;
	const lines = text.split("\n");
	let kept = lines.slice(0, MAX_INDEX_LINES).join("\n");
	if (kept.length > MAX_INDEX_CHARS) {
		const lastLineEndWithinLimit = kept.lastIndexOf("\n", MAX_INDEX_CHARS);
		kept = kept.slice(0, lastLineEndWithinLimit > 0 ? lastLineEndWithinLimit : MAX_INDEX_CHARS);
	}
	if (kept.length === text.length) return text;
	const keptLines = kept.split("\n").length;
	return `${kept}\n\n> WARNING: ${INDEX_FILE} is over its read limit (${INDEX_LIMIT}). Only the first ${keptLines} of ${lines.length} lines (${kept.length} of ${text.length} characters) are loaded. Shorten it: ${HOW_TO_SHORTEN}.`;
}

export function overLimitWarning(raw: string, indexPath: string): string | undefined {
	const text = normalize(raw);
	const lineCount = text ? text.split("\n").length : 0;
	if (lineCount <= MAX_INDEX_LINES && text.length <= MAX_INDEX_CHARS) return undefined;
	return `Warning: the memory index at ${indexPath} is now ${lineCount} lines and ${text.length} characters, over its read limit of ${INDEX_LIMIT}. Everything past the limit is dropped each time the index is loaded. Rewrite it to fit now: ${HOW_TO_SHORTEN}.`;
}

export function buildSection(template: string, memoryDir: string, index: string): string {
	const values: Record<string, string> = { MEMORY_DIR: memoryDir + path.sep, LIMIT: INDEX_LIMIT, INDEX: index };
	return template.trim().replace(/\{\{(\w+)\}\}/g, (placeholder, name: string) => values[name] ?? placeholder);
}

async function readIndex(memoryDir: string): Promise<string> {
	try {
		return await readFile(path.join(memoryDir, INDEX_FILE), "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
		// Passing an unreadable index off as empty would invite the model to write a new one over it.
		throw error;
	}
}

export default function (pi: ExtensionAPI) {
	if (process.env.PI_AUTO_MEMORY === "0") return;

	async function resolveMemoryDir(cwd: string): Promise<string> {
		const git = await pi
			.exec("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { cwd, timeout: 2000 })
			.catch(() => undefined);
		const gitCommonDir = git?.code === 0 ? git.stdout.trim() || undefined : undefined;
		// Memories and their switch stay under the agent directory, with no setting to move them:
		// a cloned repository can neither ship them nor redirect where they are written.
		return path.join(getAgentDir(), "memories", projectSlug(projectRoot(gitCommonDir, cwd)));
	}

	// Resolved once: Pi creates a new extension instance when the session or its working directory changes.
	let resolvedMemoryDir: Promise<string> | undefined;
	const memoryDir = (ctx: ExtensionContext) => (resolvedMemoryDir ??= resolveMemoryDir(ctx.cwd));

	async function isEnabled(dir: string): Promise<boolean> {
		try {
			return JSON.parse(await readFile(path.join(dir, SWITCH_FILE), "utf8")).enabled === true;
		} catch {
			return false;
		}
	}

	let lastSeenIndexMtime: number | undefined;
	async function indexChangedSinceLastSeen(dir: string): Promise<boolean> {
		const mtime = (await stat(path.join(dir, INDEX_FILE)).catch(() => undefined))?.mtimeMs;
		if (mtime === lastSeenIndexMtime) return false;
		lastSeenIndexMtime = mtime;
		return true;
	}

	async function loadSection(ctx: ExtensionContext): Promise<string | undefined> {
		const dir = await memoryDir(ctx);
		if (!(await isEnabled(dir))) return undefined;
		try {
			await indexChangedSinceLastSeen(dir);
			return buildSection(await readFile(PROMPT_FILE, "utf8"), dir, truncateIndex(await readIndex(dir)));
		} catch (error) {
			if (ctx.hasUI) ctx.ui.notify(`Auto memory could not load for this session: ${(error as Error).message}`, "warning");
			return undefined;
		}
	}

	// Loaded at these events only, not per turn: a section that changes between turns makes Pi patch the prompt.
	let section: Promise<string | undefined> = Promise.resolve(undefined);
	const reloadSection = (ctx: ExtensionContext) => (section = loadSection(ctx));
	pi.on("session_start", async (_event, ctx) => {
		await reloadSection(ctx);
	});
	// Compaction drops the tool calls that showed this session's saves, so the model needs the index as it is now.
	pi.on("session_compact", async (_event, ctx) => {
		await reloadSection(ctx);
	});

	pi.on("before_agent_start", async (event) => {
		// Pi rebuilds the sections for every run: an omitted one is removed from the prompt.
		const memory = await section;
		if (memory) event.systemPromptOptions.sections.memory = memory;
	});

	// No filter on tool or path: the model also appends to the index from the shell.
	pi.on("tool_result", async (event, ctx) => {
		if (!(await section)) return;
		const dir = await memoryDir(ctx);
		if (!(await indexChangedSinceLastSeen(dir))) return;
		const warning = overLimitWarning(await readIndex(dir), path.join(dir, INDEX_FILE));
		if (!warning) return;
		return {
			content: [...event.content, { type: "text" as const, text: warning }],
			// Pi drops structuredContent when only content is returned.
			...(event.structuredContent !== undefined && { structuredContent: event.structuredContent }),
		};
	});

	pi.registerCommand("memory", {
		description: "Auto memory for this project: /memory on, /memory off, or /memory to show its state and index",
		handler: async (args, ctx) => {
			const dir = await memoryDir(ctx);
			const switchFile = path.join(dir, SWITCH_FILE);
			const arg = (args ?? "").trim();
			if (arg === "on") {
				await mkdir(dir, { recursive: true });
				await writeFile(switchFile, `${JSON.stringify({ enabled: true })}\n`);
				if (await reloadSection(ctx)) ctx.ui.notify(`Auto memory is on for this project (${switchFile}).`, "info");
			} else if (arg === "off") {
				await rm(switchFile, { force: true });
				await rmdir(dir).catch(() => undefined); // succeeds only when no memory was ever saved
				await reloadSection(ctx);
				ctx.ui.notify("Auto memory is off for this project. Saved memories are kept.", "info");
			} else if (arg) {
				ctx.ui.notify("Usage: /memory [on|off]", "warning");
			} else {
				const state = (await isEnabled(dir)) ? "on" : "off (turn on with /memory on)";
				const index = normalize(await readIndex(dir)) || EMPTY_INDEX;
				ctx.ui.notify(`Auto memory: ${state}\n${dir}\n\n${index}`, "info");
			}
		},
	});
}
