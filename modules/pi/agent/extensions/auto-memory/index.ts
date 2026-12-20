// prompt.md follows Claude Code 2.1.328's auto memory, except that what the model saves unasked waits in inbox/
// until another session repeats it; LIMITS follow Claude Code's docs.
import { lstat, mkdir, readdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import * as Pi from "@earendil-works/pi-coding-agent";

const LIMITS = { maxLines: 200, maxBytes: 25 * 1024 };
const LIMIT = `${LIMITS.maxLines} lines or ${LIMITS.maxBytes / 1024}KB`;
const SHORTEN =
  "keep one line per entry, move detail into memory files, and merge or drop stale entries";
const EMPTY = "(empty: no memories saved yet)";

// Passing an unreadable index off as empty would invite the model to write a new one over it.
const readIndex = (dir: string) =>
  readFile(join(dir, "MEMORY.md"), "utf8")
    .catch((error) => (error.code === "ENOENT" ? "" : Promise.reject(error)))
    .then((raw) => raw.replace(/\r\n/g, "\n").trim());

const isOn = (dir: string) =>
  readFile(join(dir, "config.json"), "utf8")
    .then((json) => JSON.parse(json).enabled === true)
    .catch(() => false);

// Candidates are files in inbox/<session id>/, or anywhere under inbox/ if the model put them elsewhere.
async function expire(path: string, before: number): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await expire(join(path, name), before);
    await rmdir(path).catch(() => null); // only once it is empty
  } else if (info.mtimeMs < before) await rm(path);
}

export default function (pi: Pi.ExtensionAPI) {
  if (process.env.PI_AUTO_MEMORY === "0") return;

  // Pi creates a new extension instance when the session or its working directory changes.
  let cached: Promise<string> | undefined;
  const memoryDir = (ctx: Pi.ExtensionContext) => (cached ??= resolveDir(ctx.cwd));

  async function resolveDir(cwd: string) {
    const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
    const git = await pi.exec("git", args, { cwd, timeout: 2000 }).catch(() => null);
    const common = git?.code === 0 ? git.stdout.trim() : "";
    const root = basename(common) === ".git" ? dirname(common) : common || cwd; // submodule or bare repository
    // Not [^A-Za-z0-9]: "/문서" and "/자료" would get the same slug.
    const slug = root.replace(/[^\p{L}\p{N}]/gu, "-");
    // With no setting to move it, a cloned repository can neither ship memories nor redirect them.
    return join(Pi.getAgentDir(), "memories", slug);
  }

  let seenMtime: number | undefined;
  async function indexChanged(dir: string) {
    const stats = await stat(join(dir, "MEMORY.md")).catch(() => null);
    return seenMtime !== (seenMtime = stats?.mtimeMs);
  }

  async function load(ctx: Pi.ExtensionContext) {
    const dir = await memoryDir(ctx);
    if (!(await isOn(dir))) return;

    try {
      await indexChanged(dir);
      // Candidates no other session repeats within 30 days are dropped; a failure leaves them for the next session.
      await expire(join(dir, "inbox"), Date.now() - 30 * 24 * 60 * 60 * 1000).catch(() => null);
      const prompt = await readFile(new URL("prompt.md", import.meta.url), "utf8");
      const index = Pi.truncateHead(await readIndex(dir), LIMITS);
      const vars: Record<string, string> = {
        MEMORY_DIR: dir + sep,
        INBOX: join(dir, "inbox", ctx.sessionManager.getSessionId()) + sep,
        LIMIT,
        INDEX: index.truncated
          ? `${index.content}\n\n> WARNING: MEMORY.md is over its read limit (${LIMIT}). Only the first ${index.outputLines} of ${index.totalLines} lines (${index.outputBytes} of ${index.totalBytes} bytes) are loaded. Shorten it: ${SHORTEN}.`
          : index.content || EMPTY,
      };
      return prompt.trim().replace(/\{\{(\w+)\}\}/g, (m, k) => vars[k] ?? m);
    } catch (error) {
      ctx.ui.notify(`Auto memory could not load for this session: ${(error as Error).message}`, "warning");
    }
  }

  let section: Promise<string | undefined> | undefined;
  const reload = (ctx: Pi.ExtensionContext) => (section = load(ctx));

  // Not per turn: a section that changes between turns makes Pi patch the prompt.
  // Compaction drops the tool calls that showed this session's saves, so the model needs the index as it is now.
  pi.on("session_start", async (_, ctx) => void (await reload(ctx)));
  pi.on("session_compact", async (_, ctx) => void (await reload(ctx)));

  pi.on("before_agent_start", async (event) => {
    const memory = await section;
    if (memory) event.systemPromptOptions.sections.memory = memory;
  });

  // No filter on tool or path: the model also appends to the index from the shell.
  pi.on("tool_result", async (event, ctx) => {
    const dir = (await section) && (await memoryDir(ctx));
    if (!dir || !(await indexChanged(dir))) return;

    const index = Pi.truncateHead(await readIndex(dir), LIMITS);
    if (!index.truncated) return;

    const text = `Warning: the memory index at ${join(dir, "MEMORY.md")} is now ${index.totalLines} lines and ${index.totalBytes} bytes, over its read limit of ${LIMIT}. Everything past the limit is dropped each time the index is loaded. Rewrite it to fit now: ${SHORTEN}.`;
    // All of the event goes back: Pi drops structuredContent when only content is returned.
    return { ...event, content: [...event.content, { type: "text", text }] };
  });

  pi.registerCommand("memory", {
    description:
      "Auto memory for this project: /memory on, /memory off, or /memory to show its state and index",
    handler: async (args, ctx) => {
      const dir = await memoryDir(ctx);
      const file = join(dir, "config.json");
      const say = (text: string) => ctx.ui.notify(text, "info");

      if (args.trim() === "on") {
        await mkdir(dir, { recursive: true });
        await writeFile(file, '{"enabled":true}\n');
        if (await reload(ctx)) say(`Auto memory is on for this project (${file}).`);
      } else if (args.trim() === "off") {
        await rm(file, { force: true });
        await rmdir(dir).catch(() => null);
        section = undefined;
        say("Auto memory is off for this project. Saved memories are kept.");
      } else if (!args.trim()) {
        const state = (await isOn(dir)) ? "on" : "off (turn on with /memory on)";
        const inbox = await readdir(join(dir, "inbox"), { recursive: true, withFileTypes: true }).catch(() => []);
        const candidates = `${inbox.filter((e) => e.isFile()).length} candidate(s) in inbox/ wait for another session to repeat them`;
        say(`Auto memory: ${state}\n${dir}\n${candidates}\n\n${(await readIndex(dir)) || EMPTY}`);
      } else ctx.ui.notify("Usage: /memory [on|off]", "warning");
    },
  });
}
