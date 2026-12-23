// Claude Code 2.1.328's auto memory (prompt.md, index limit), but the index is built from the memory files, and
// unasked saves wait in inbox/ until the user approves them with /memory review.
import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, join, sep } from "node:path";
import * as Pi from "@earendil-works/pi-coding-agent";

type Note = { name: string; text: string; mtime: Date };

const ifAbsent = (e: NodeJS.ErrnoException) => (e.code === "ENOENT" ? [] : Promise.reject(e));

/** Newest first, so that a limit cuts the oldest. */
async function list(dir: string, folder = ""): Promise<Note[]> {
  const files = (await readdir(join(dir, folder)).catch(ifAbsent)).filter((file) => file.endsWith(".md"));
  const read = async (name: string) => {
    const [text, { mtime }] = await Promise.all([readFile(join(dir, name), "utf8"), stat(join(dir, name))]);
    return [{ name, text, mtime }];
  };
  const notes = await Promise.all(files.map((file) => read(join(folder, file)).catch(ifAbsent)));
  return notes.flat().sort((a, b) => +b.mtime - +a.mtime);
}

/** Control and zero-width characters spelled out: the user approves what they see. */
const visible = (s: string) => s.replace(/[^\P{C}\n\t]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);

function entry({ name, text, mtime }: Note) {
  // Not parsed as YAML, which rejects an unquoted "Use pnpm: never npm".
  const [, hook = "(no description)"] = /^description:[ \t]*(.+)$/m.exec(text) ?? [];
  // Escaped, or a description could close the <memory> section. "sv" writes YYYY-MM-DD.
  const line = `- ${name} (${mtime.toLocaleDateString("sv")}): ${hook.trim()}`;
  return visible(line.slice(0, 300)).replaceAll("<", "&lt;");
}

export default function (pi: Pi.ExtensionAPI) {
  let dir = "", section: string | undefined, seen = new Map<string, Note>();
  const isOn = () => readFile(join(dir, "config.json"), "utf8").then((s) => JSON.parse(s).enabled === true, () => false);

  async function readIndex() {
    const entries = (await list(dir)).map(entry);
    const i = Pi.truncateHead(entries.join("\n"), { maxLines: 200, maxBytes: 25 * 1024 });
    if (!i.truncated) return i.content || "(empty: no memories saved yet)";
    return `${i.content}\n\nOnly the newest ${i.outputLines} of ${i.totalLines} memories are listed.`;
  }

  async function load() {
    section = undefined;
    if (!(await isOn())) return;
    // Drop candidates left unreviewed for 30 days.
    await pi.exec("find", [join(dir, "inbox"), "-type", "f", "-mtime", "+30", "-delete"]);
    const vars = { MEMORY_DIR: dir + sep, INDEX: await readIndex() };
    const prompt = await readFile(new URL("prompt.md", import.meta.url), "utf8");
    section = prompt.trim().replace(/\{\{(\w+)\}\}/g, (_, key: keyof typeof vars) => vars[key]);
  }

  /** Compares the files, so it sees every change: made with bash, in an editor or by another session. */
  async function track(ctx: Pi.ExtensionContext, report: boolean) {
    if (!section) return ctx.ui.setStatus("memory", undefined);
    const candidates = await list(dir, "inbox");
    const now = new Map([...(await list(dir)), ...candidates].map((note) => [note.name, note]));
    const saved = [...now.values()].filter((note) => seen.get(note.name)?.text !== note.text);
    const removed = [...seen.values()].filter((note) => !now.has(note.name));
    seen = now;
    const waiting = candidates.length;
    ctx.ui.setStatus("memory", waiting ? `memory candidates: ${waiting} (/memory review)` : undefined);
    const changes = [["Memory saved:", ...saved.map(entry)], ["Memory removed:", ...removed.map(entry)]];
    const lines = changes.filter((change) => change.length > 1).flat();
    if (report && lines.length) ctx.ui.notify(lines.join("\n"), "info");
  }

  async function review(ctx: Pi.ExtensionContext) {
    const candidates = await list(dir, "inbox"), choices: string[] = [];
    if (!candidates.length) return ctx.ui.notify("No memory candidates to review", "info");
    for (const [i, { name, text }] of candidates.entries()) {
      const file = visible(basename(name)), memory = join(dir, basename(name));
      const current = await readFile(memory, "utf8").catch(ifAbsent);
      const replaced = current.length ? `\n\nIt replaces this memory:\n\n${String(current).trim()}` : "";
      const shown = visible(text.trim() + replaced);
      // In the transcript, which scrolls: a dialog taller than the screen loses its own options.
      ctx.ui.notify(shown, "info");
      const title = `Memory candidate ${i + 1}/${candidates.length}: ${file} (${shown.split("\n").length} lines above)`;
      const choice = await ctx.ui.select(title, ["Keep", "Discard", "Later"]);
      if (!choice) break;
      // The text that was shown: the file may have changed since.
      if (choice === "Keep") await writeFile(memory, text);
      if (choice !== "Later") await rm(join(dir, name), { force: true });
      choices.push(`${choice}: ${file}`);
    }
    // Takes the place of the last candidate's text.
    ctx.ui.notify(choices.join("\n") || "No memory candidate reviewed", "info");
    await track(ctx, false);
  }

  pi.on("session_start", async (_, ctx) => {
    const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
    const git = await pi.exec("git", args, { cwd: ctx.cwd, timeout: 2000 });
    // Worktrees share the main repository's memories; submodules and bare repositories use the git dir.
    const root = (git.code === 0 && git.stdout.trim().replace(/\/\.git$/, "")) || ctx.cwd;
    // The slug is for people; the hash keeps "/a/b-c" and "/a/b/c" apart. Outside the repository, so a clone
    // can neither ship memories nor redirect them.
    const slug = root.replace(/[^\p{L}\p{N}]/gu, "-").slice(-60);
    const hash = createHash("sha256").update(root).digest("hex").slice(0, 8);
    dir = join(Pi.getAgentDir(), "memories", `${slug}-${hash}`);
    await load();
    await track(ctx, false);
  });

  // Per session, not per turn (Pi would patch the prompt), and after compaction drops the tool calls showing saves.
  pi.on("session_compact", load);
  pi.on("before_agent_start", (event) => {
    if (section) event.systemPromptOptions.sections.memory = section;
  });
  // A run keeps the sections it started with, so a compaction in the middle of it needs this too.
  pi.on("context_with_system", ({ messages }) => {
    const system = messages.findLast((m) => m.role === "system" && m.sections?.memory);
    if (section && system?.role === "system") system.sections!.memory = `<memory>\n${section}\n</memory>`;
    return { messages };
  });
  pi.on("agent_settled", (_, ctx) => track(ctx, true));

  pi.registerCommand("memory", {
    description: "Show auto memory for this project, review candidates, or turn it on or off: /memory [review|on|off]",
    handler: async (args, ctx) => {
      const arg = args.trim(), config = join(dir, "config.json");
      if (arg === "review") return review(ctx);
      if (arg === "on") {
        await mkdir(join(dir, "inbox"), { recursive: true });
        await writeFile(config, '{"enabled":true}\n');
      }
      if (arg === "off") await rm(config, { force: true });
      if (arg) await load().then(() => track(ctx, false));
      const state = (await isOn()) ? "on" : "off (turn on with /memory on)";
      ctx.ui.notify(`Auto memory: ${state}\n${dir}\n\n${await readIndex()}`, "info");
    },
  });
}
