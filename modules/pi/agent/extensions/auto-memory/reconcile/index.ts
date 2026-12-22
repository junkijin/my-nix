// /memory reconcile checks each memory against every session since it was saved and against the project as it is
// now. It only proposes: /memory review applies what the user approves, one git commit per change.
//
// Finding evidence and judging it are separate steps. Models that do both at once find the newer fact and still
// keep the old memory (STALE, arXiv 2605.06527).
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as Pi from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";

type Memory = { name: string; text: string; hash: string; created: number };
type Message = { role: string; time: string; text: string };
type Note = { memory: string; role: string; time: string; quote: string; effect: string };
/** By session id: which text of each memory the session was read for, and what it said about them. */
type Ledger = Record<string, { modified: string; read: Record<string, string>; notes: Note[] }>;
type Run = { owner: string; started: string; step: string; failed: string[]; finished?: string; error?: string };
type Verdict = Static<typeof VERDICT> & {
  run: string;
  hash: string;
  objection?: string;
  closed?: boolean;
  rejections: string[];
};

const NOTES = Type.Object({
  notes: Type.Array(Type.Object({ memory: Type.String(), quote: Type.String(), effect: Type.String() })),
});
const VERDICT = Type.Object({
  stillTrue: Type.String({ description: "Whether it is still true, and why" }),
  belongs: Type.String({ description: "Whether it belongs in memory, and why" }),
  evidence: Type.Array(Type.String()),
  verdict: Type.Union(["keep", "fix", "retire", "unknown"].map((v) => Type.Literal(v))),
  content: Type.Optional(Type.String({ description: "For fix: the whole corrected file" })),
  indexLine: Type.Optional(Type.String({ description: "For fix: its line in MEMORY.md, unchanged if still right" })),
});
const REFUTATION = Type.Object({ upheld: Type.Boolean(), reason: Type.String() });

const READ_ONLY = ["read", "grep", "find", "ls", "history"];
const CHUNK = 150_000;
const OVERLAP = 5_000;

const at = (dir: string, ...path: string[]) => join(dir, ".reconcile", ...path);
const digest = (text: string) => createHash("sha1").update(text).digest("hex");
const squash = (text: string) => text.replace(/\s+/g, " ").trim();
const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)} [cut]` : text);
const field = (text: string, key: string) => text.match(new RegExp(`^\\s*${key}:(.*)$`, "m"))?.[1].trim() ?? "";
const linksTo = (name: string) => (line: string) => line.includes(`](${name}.md)`);
const proposes = (v: Verdict) => (v.verdict === "fix" || v.verdict === "retire") && !v.objection;
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

const readJson = <T>(path: string): Promise<T | undefined> =>
  readFile(path, "utf8").then((s) => JSON.parse(s), (e) => (e.code === "ENOENT" ? undefined : Promise.reject(e)));

async function save(path: string, value: unknown) {
  await writeFile(`${path}.tmp`, typeof value === "string" ? value : JSON.stringify(value, null, 1));
  await rename(`${path}.tmp`, path);
}

async function readMemories(dir: string): Promise<Memory[]> {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".md") && f !== "MEMORY.md").sort();
  return Promise.all(files.map(async (file) => {
    const text = await readFile(join(dir, file), "utf8");
    // Without a usable date, the time the file appeared.
    const created = Date.parse(`${field(text, "created").slice(0, 10)}T00:00`) || (await stat(join(dir, file))).birthtimeMs;
    return { name: file.slice(0, -3), text, hash: digest(text), created };
  }));
}

/** The start time tells a process from a later one that was given the same id. */
const processAt = async (pi: Pi.ExtensionAPI, pid: number) =>
  `${pid} ${(await pi.exec("env", ["LC_ALL=C", "ps", "-o", "lstart=", "-p", `${pid}`])).stdout.trim()}`;

const readRun = (dir: string) => readJson<Run>(at(dir, "run.json"));
const isRunning = async (pi: Pi.ExtensionAPI, run?: Run) =>
  !!run && !run.finished && !run.error && run.owner === (await processAt(pi, parseInt(run.owner)));

/** A run that did not finish is taken up again, so what it already judged is not judged twice. */
async function begin(pi: Pi.ExtensionAPI, dir: string, pid: number): Promise<Run> {
  const last = await readRun(dir);
  const started = last && !last.finished ? last.started : new Date().toISOString();
  const run = { owner: await processAt(pi, pid), started, step: "starting", failed: [] };
  await mkdir(at(dir, "verdicts"), { recursive: true });
  await save(at(dir, "run.json"), run);
  return run;
}

/** Runs in a pi process of its own, so it outlives this session. */
export async function start(pi: Pi.ExtensionAPI, ctx: Pi.ExtensionContext, dir: string) {
  if (await isRunning(pi, await readRun(dir))) return "Already running.";
  if (!ctx.model) return "No model selected.";
  if (!(await readMemories(dir)).length) return "No memories to check.";
  await mkdir(at(dir), { recursive: true });
  const log = await open(at(dir, "log"), "w");
  const model = ["--model", `${ctx.model.provider}/${ctx.model.id}`, "--thinking", pi.getThinkingLevel()];
  const args = [process.argv[1], "-p", "--no-session", ...model, "/memory reconcile"];
  const child = spawn(process.execPath, args, { cwd: ctx.cwd, detached: true, stdio: ["ignore", log.fd, log.fd] });
  await new Promise((resolve, reject) => child.once("spawn", resolve).once("error", reject)).finally(() => log.close());
  child.unref();
  await begin(pi, dir, child.pid!);
  return "Checking every memory in the background. You can go on working, or close pi.";
}

function readTranscript(file: string): Message[] {
  return Pi.parseSessionEntries(file).flatMap((entry) => {
    if (entry.type !== "message") return [];
    const { role } = entry.message;
    if (role !== "user" && role !== "assistant" && role !== "toolResult") return [];
    const { content } = entry.message;
    const blocks = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
    const parts = blocks.map((b) => {
      if (b.type === "text") return role === "toolResult" ? clip(b.text, 500) : b.text;
      return b.type === "toolCall" ? `[${b.name} ${clip(JSON.stringify(b.arguments), 1000)}]` : "";
    });
    const text = parts.filter(Boolean).join("\n").trim();
    return text ? [{ role, time: entry.timestamp, text }] : [];
  });
}

/** Git history without bash, which could write. */
const history = (pi: Pi.ExtensionAPI, cwd: string) =>
  Pi.defineTool({
    name: "history",
    label: "History",
    description: "Read git history: the commits that touched `path` or that added or removed `text`, or one `commit` with its diff.",
    parameters: Type.Object({
      path: Type.Optional(Type.String()),
      text: Type.Optional(Type.String()),
      commit: Type.Optional(Type.String({ pattern: "^[0-9a-f]{4,40}$" })),
    }),
    async execute(_, { path, text, commit }) {
      const what = commit ? ["show", "--no-ext-diff", "--no-textconv", commit] : ["log", "-n50", "--name-status"];
      if (text && !commit) what.push(`-S${text}`);
      const git = await pi.exec("git", ["--no-pager", ...what, "--date=iso", "--", ...(path ? [path] : [])], { cwd });
      const output = git.code ? git.stderr : git.stdout || "No commits.";
      return { content: [{ type: "text", text: Pi.truncateHead(output).content }], details: undefined };
    },
  });

/** Asks a fresh agent that sees no extension, skill, context file or memory. `check` throws what the agent must correct. */
async function ask<T extends TSchema>(
  ctx: Pi.ExtensionContext,
  tools: Pi.ToolDefinition[],
  role: string,
  prompt: string,
  schema: T,
  check: (answer: Static<T>) => void = () => {},
): Promise<Static<T>> {
  let answer: Static<T> | undefined;
  const report = Pi.defineTool({
    name: "report",
    label: "Report",
    description: "Hand in your result, as your last action.",
    parameters: schema,
    async execute(_, params) {
      check(params);
      answer = params;
      // Not `terminate`: claude-agent-sdk would keep a Claude Code process waiting for the next request.
      return { content: [{ type: "text", text: "Received. Reply with just: done" }], details: undefined };
    },
  });
  const { cwd, model, thinkingLevel, modelRegistry } = ctx;
  const system = await readFile(new URL(`${role}.md`, import.meta.url), "utf8");
  const resourceLoader = new Pi.DefaultResourceLoader({
    cwd,
    agentDir: Pi.getAgentDir(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPromptOverride: () => system,
    appendSystemPromptOverride: () => [],
  });
  await resourceLoader.reload();
  // The model's provider may come from an extension, which this agent does not load.
  const modelRuntime = await Pi.ModelRuntime.create();
  if (!modelRuntime.getProvider(model!.provider)) modelRuntime.registerNativeProvider(modelRegistry.getProvider(model!.provider)!);
  const { session } = await Pi.createAgentSession({
    ...{ cwd, model, thinkingLevel, modelRuntime, resourceLoader },
    tools: [...tools.length ? READ_ONLY : [], "report"],
    customTools: [...tools, report],
    sessionManager: Pi.SessionManager.inMemory(cwd),
  });
  try {
    await session.prompt(prompt, { expandPromptTemplates: false });
    const last = session.messages.at(-1);
    if (!answer && last?.role === "assistant" && last.errorMessage) throw new Error(last.errorMessage);
    if (!answer) await session.prompt("Hand in your result with the report tool.");
  } finally {
    session.dispose();
    await modelRuntime.dispose();
  }
  if (!answer) throw new Error("The model did not report a result");
  return answer;
}

/** `rules` is the memory prompt; `dirOf` finds the memory directory a working directory belongs to. */
export async function reconcile(
  pi: Pi.ExtensionAPI,
  ctx: Pi.ExtensionContext,
  dir: string,
  rules: string,
  dirOf: (cwd: string) => Promise<string>,
) {
  const last = await readRun(dir);
  if ((await isRunning(pi, last)) && parseInt(last!.owner) !== process.pid) throw new Error("Already running");
  const run = await begin(pi, dir, process.pid);
  // At a fixed place, so that a run that was killed leaves no copies the next one does not remove.
  const transcripts = at(dir, "transcripts");
  let failures = 0;
  // One bad session must not block the rest, but two failures in a row mean a usage limit or no network.
  async function attempt(step: string, work: () => Promise<void>) {
    run.step = step;
    await save(at(dir, "run.json"), run);
    await work().then(() => (failures = 0), (e) => {
      run.failed.push(`${step}: ${message(e)}`);
      if (++failures === 2) throw e;
    });
  }

  try {
    await rm(transcripts, { recursive: true, force: true });
    await mkdir(transcripts);
    const memories = await readMemories(dir);
    const covers = (m: Memory, s: Pi.SessionInfo) => s.modified.getTime() >= m.created || m.text.includes(s.id);
    // Sessions in worktrees are stored apart but share the memories.
    const dirs = new Map<string, Promise<string>>();
    const sessions: { info: Pi.SessionInfo; path: string; messages: Message[] }[] = [];
    for (const info of (await Pi.SessionManager.listAll()).reverse()) {
      if (!info.cwd || !memories.some((m) => covers(m, info))) continue;
      if (!dirs.has(info.cwd)) dirs.set(info.cwd, dirOf(info.cwd));
      if ((await dirs.get(info.cwd)) !== dir) continue;
      const messages = readTranscript(await readFile(info.path, "utf8"));
      if (!messages.length) continue;
      const path = join(transcripts, `${info.id}.md`);
      await writeFile(path, messages.map((m) => `## ${m.time} ${m.role}\n${m.text}`).join("\n\n"));
      sessions.push({ info, path, messages });
    }

    const ledger = (await readJson<Ledger>(at(dir, "ledger.json"))) ?? {};
    for (const [i, { info, path, messages }] of sessions.entries()) {
      const modified = info.modified.toISOString();
      const record = ledger[info.id]?.modified === modified ? ledger[info.id] : { modified, read: {}, notes: [] };
      const unread = memories.filter((m) => covers(m, info) && record.read[m.name] !== m.hash);
      if (!unread.length) continue;
      ledger[info.id] = record;
      await attempt(`reading session ${i + 1}/${sessions.length}`, async () => {
        const notes: Note[] = [];
        const said = messages.map((m) => ({ ...m, text: squash(m.text) }));
        const source = (quote: string) => said.find((m) => m.text.includes(squash(quote)));
        const files = unread.map((m) => `<memory name="${m.name}">\n${m.text}\n</memory>`).join("\n");
        const text = await readFile(path, "utf8");
        for (let from = 0; from === 0 || from + OVERLAP < text.length; from += CHUNK - OVERLAP) {
          const part = text.slice(from, from + CHUNK);
          const prompt = `${files}\n\n<transcript session="${info.id}">\n${part}\n</transcript>`;
          const found = await ask(ctx, [], "read", prompt, NOTES, (answer) => {
            for (const { memory, quote } of answer.notes) {
              if (!unread.some((m) => m.name === memory)) throw new Error(`No memory is named "${memory}"`);
              if (!quote.trim() || !source(quote)) throw new Error(`Not word for word in a single message: "${quote}"`);
            }
          });
          // Who said it, and when, comes from the transcript, not from the model.
          for (const note of found.notes) {
            const { role, time } = source(note.quote)!;
            if (!notes.some((n) => n.memory === note.memory && n.quote === note.quote)) notes.push({ ...note, role, time });
          }
        }
        record.notes = [...record.notes.filter((n) => !unread.some((m) => m.name === n.memory)), ...notes];
        for (const m of unread) record.read[m.name] = m.hash;
        await save(at(dir, "ledger.json"), ledger);
      });
    }

    const index = await readFile(join(dir, "MEMORY.md"), "utf8").catch(() => "");
    const tools = [history(pi, ctx.cwd)];
    for (const [i, memory] of memories.entries()) {
      const { name, text, hash } = memory;
      const file = at(dir, "verdicts", `${name}.json`);
      const old = await readJson<Verdict>(file);
      if (old?.run === run.started && old.hash === hash) continue;
      await attempt(`checking memory ${i + 1}/${memories.length}`, async () => {
        const later = sessions.filter(({ info }) => covers(memory, info));
        const notes = later.flatMap(({ info, path }) =>
          (ledger[info.id]?.notes ?? []).filter((n) => n.memory === name).map((n) => ({ ...n, transcript: path })));
        const unread = later.filter(({ info }) => ledger[info.id]?.read[name] !== hash);
        const list = (items: string[]) => items.join("\n") || "(none)";
        const facts = [
          `Today is ${new Date().toDateString()}. The project is in ${ctx.cwd}.`,
          `<memory file="${join(dir, `${name}.md`)}">\n${text}\n</memory>`,
          `Its line in MEMORY.md: ${index.split("\n").find(linksTo(name)) ?? "(none)"}`,
          `<source-transcripts>\n${list(sessions.filter((s) => text.includes(s.info.id)).map((s) => s.path))}\n</source-transcripts>`,
          `<passages-in-later-sessions>\n${list(notes.map((n) => JSON.stringify(n)))}\n</passages-in-later-sessions>`,
          `<unread-transcripts note="read these yourself">\n${list(unread.map((s) => s.path))}\n</unread-transcripts>`,
          `<proposals-the-user-rejected>\n${list(old?.rejections ?? [])}\n</proposals-the-user-rejected>`,
          `<saving-rules>\n${rules}\n</saving-rules>`,
        ].join("\n\n");
        const answer = await ask(ctx, tools, "judge", facts, VERDICT, ({ verdict, content, indexLine }) => {
          if (verdict !== "fix") return;
          if (!content || content.trim() === text.trim()) throw new Error("A fix needs the corrected file in `content`");
          const changed = ["name", "created", "sources"].filter((key) => field(content, key) !== field(text, key));
          if (changed.length) throw new Error(`A fix must not change ${changed.join(", ")}`);
          if (!indexLine || indexLine.includes("\n") || !linksTo(name)(indexLine))
            throw new Error(`A fix needs one line that links to ${name}.md in \`indexLine\``);
        });
        const verdict: Verdict = { ...answer, run: run.started, hash, rejections: old?.rejections ?? [] };
        if (proposes(verdict)) {
          const proposal = `${facts}\n\n<proposal>\n${JSON.stringify(answer, null, 1)}\n</proposal>`;
          const { upheld, reason } = await ask(ctx, tools, "refute", proposal, REFUTATION);
          if (!upheld) verdict.objection = reason;
        }
        await save(file, verdict);
      });
    }
    run.finished = new Date().toISOString();
  } catch (e) {
    run.error = message(e);
    throw e;
  } finally {
    await save(at(dir, "run.json"), run);
    await rm(transcripts, { recursive: true, force: true });
  }
}

/** What the user has yet to see, unless the memory changed after it was judged. */
async function openVerdicts(dir: string) {
  const memories = await readMemories(dir).catch(() => []);
  const all = await Promise.all(memories.map(async (memory) =>
    ({ memory, verdict: await readJson<Verdict>(at(dir, "verdicts", `${memory.name}.json`)) })));
  return all.flatMap(({ memory, verdict }) =>
    verdict && !verdict.closed && verdict.verdict !== "keep" && verdict.hash === memory.hash ? [{ memory, verdict }] : []);
}

export async function status(pi: Pi.ExtensionAPI, dir: string) {
  const run = await readRun(dir);
  if (!run) return { running: false };
  if (await isRunning(pi, run)) return { running: true, line: `memory: ${run.step}` };
  const failed = run.failed.length ? `\nFailed, and tried again next time:\n${run.failed.join("\n")}` : "";
  if (!run.finished) {
    const line = "memory: check stopped, /memory reconcile resumes it";
    return { running: false, line, details: `Stopped while ${run.step}: ${run.error ?? "the process ended"}${failed}` };
  }
  const open = (await openVerdicts(dir)).length;
  const line = open ? `memory: ${open} to review, /memory review` : undefined;
  return { running: false, line, details: `Last checked ${run.finished}, ${open} to review${failed}` };
}

async function commit(pi: Pi.ExtensionAPI, dir: string, text: string) {
  const git = async (...args: string[]) => {
    const { code, stdout, stderr } = await pi.exec("git", args, { cwd: dir });
    if (code) throw new Error(`git ${args[0]} failed in ${dir}: ${stderr}`);
    return stdout;
  };
  if (!(await stat(join(dir, ".git")).catch(() => undefined))) await git("init", "-q");
  await git("add", "-A", "--", ":(glob)*.md");
  if (!(await git("status", "--porcelain", "-uno"))) return;
  const own = ["user.name=pi", "user.email=pi@localhost", "commit.gpgsign=false", "core.hooksPath=/dev/null"];
  await git(...own.flatMap((setting) => ["-c", setting]), "commit", "-qm", text);
}

async function apply(pi: Pi.ExtensionAPI, dir: string, { name, hash }: Memory, verdict: Verdict) {
  const file = join(dir, `${name}.md`), indexFile = join(dir, "MEMORY.md");
  if (digest(await readFile(file, "utf8")) !== hash) throw new Error(`${name} has changed since it was checked`);
  await commit(pi, dir, "Save memories as they are");
  const lines = (await readFile(indexFile, "utf8").catch(() => "")).split("\n");
  if (verdict.verdict === "retire") {
    await rm(file);
    await save(indexFile, lines.filter((line) => !linksTo(name)(line)).join("\n"));
  } else {
    await save(file, verdict.content);
    await save(indexFile, lines.map((line) => (linksTo(name)(line) ? verdict.indexLine : line)).join("\n"));
  }
  const reasons = [verdict.stillTrue, verdict.belongs, ...verdict.evidence.map((e) => `- ${e}`)].join("\n");
  await commit(pi, dir, `${verdict.verdict === "fix" ? "Fix" : "Retire"} ${name}\n\n${reasons}`);
  await rm(at(dir, "verdicts", `${name}.json`));
}

export async function review(pi: Pi.ExtensionAPI, ctx: Pi.ExtensionContext, dir: string) {
  for (;;) {
    const open = await openVerdicts(dir);
    if (!open.length) return ctx.ui.notify("Nothing to review.", "info");
    const kind = (v: Verdict) => (v.objection ? `${v.verdict}, disputed` : v.verdict);
    const labels = open.map(({ memory, verdict }) => `${memory.name} (${kind(verdict)})`);
    const label = (await ctx.ui.select("Memories to review", labels)) ?? "";
    const item = open[labels.indexOf(label)];
    if (!item) return;
    const { memory, verdict } = item;
    const after = verdict.verdict === "fix" ? verdict.content! : "";
    const detail = [
      label,
      `Still true? ${verdict.stillTrue}`,
      `Belongs in memory? ${verdict.belongs}`,
      verdict.evidence.map((e) => `- ${e}`).join("\n"),
      verdict.objection && `Objection: ${verdict.objection}`,
      verdict.verdict === "unknown" ? memory.text : Pi.generateDiffString(memory.text, after).diff,
    ];
    const actions = proposes(verdict) ? ["Apply", "Reject", "Back"] : ["Leave as it is", "Back"];
    // Not in the dialog: a long text would push the choices off the screen.
    ctx.ui.notify(detail.filter(Boolean).join("\n\n"), "info");
    const action = await ctx.ui.select(`${label}, details above`, actions);
    if (action === "Apply") await apply(pi, dir, memory, verdict);
    if (action === "Reject") {
      const why = (await ctx.ui.input("Why? The next check will take it into account.", "optional"))?.trim();
      const { verdict: proposed, stillTrue, belongs } = verdict;
      verdict.rejections.push(JSON.stringify({ rejected: new Date().toISOString(), proposed, stillTrue, belongs, userSays: why }));
    }
    if (action === "Reject" || action === "Leave as it is")
      await save(at(dir, "verdicts", `${memory.name}.json`), { ...verdict, closed: true });
  }
}
