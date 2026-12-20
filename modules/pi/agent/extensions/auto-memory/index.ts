// Claude Code 2.1.328's auto memory (prompt.md, index limit), but unasked saves wait in inbox/ until they recur.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import * as Pi from "@earendil-works/pi-coding-agent";

export default function (pi: Pi.ExtensionAPI) {
  let dir = "", section: string | undefined;
  const isOn = () => readFile(join(dir, "config.json"), "utf8").then((s) => JSON.parse(s).enabled === true, () => false);

  async function readIndex() {
    // An unreadable index must not pass for empty: the model would write a new one over it.
    const raw = await readFile(join(dir, "MEMORY.md"), "utf8").catch((e) => (e.code === "ENOENT" ? "" : Promise.reject(e)));
    const i = Pi.truncateHead(raw.replace(/\r\n/g, "\n").trim(), { maxLines: 200, maxBytes: 25 * 1024 });
    if (!i.truncated) return i.content || "(empty: no memories saved yet)";
    return `${i.content}\n\n> WARNING: Only ${i.outputLines} of the ${i.totalLines} lines in MEMORY.md are loaded. Shorten it: one line per entry, details in memory files, stale entries merged or dropped.`;
  }

  async function load(ctx: Pi.ExtensionContext) {
    section = undefined;
    if (!(await isOn())) return;
    // Drop candidates no other session repeated within 30 days, and the folders they leave empty.
    await pi.exec("find", [join(dir, "inbox"), "(", "-mtime", "+30", "-o", "-empty", ")", "-delete"]);
    const INBOX = join(dir, "inbox", ctx.sessionManager.getSessionId()) + sep;
    const vars = { MEMORY_DIR: dir + sep, INBOX, INDEX: await readIndex() };
    const prompt = await readFile(new URL("prompt.md", import.meta.url), "utf8");
    section = prompt.trim().replace(/\{\{(\w+)\}\}/g, (_, key: keyof typeof vars) => vars[key]);
  }

  pi.on("session_start", async (_, ctx) => {
    const args = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
    const git = await pi.exec("git", args, { cwd: ctx.cwd, timeout: 2000 });
    // Worktrees share the main repository's memories; submodules and bare repositories use the git dir.
    const root = (git.code === 0 && git.stdout.trim().replace(/\/\.git$/, "")) || ctx.cwd;
    // Unicode-aware, or "/문서" and "/자료" would share a slug. Outside the repository, so a clone can
    // neither ship memories nor redirect them.
    dir = join(Pi.getAgentDir(), "memories", root.replace(/[^\p{L}\p{N}]/gu, "-"));
    await load(ctx);
  });

  // Per session, not per turn (Pi would patch the prompt), and after compaction drops the tool calls showing saves.
  pi.on("session_compact", (_, ctx) => load(ctx));
  pi.on("before_agent_start", (event) => {
    if (section) event.systemPromptOptions.sections.memory = section;
  });

  pi.registerCommand("memory", {
    description: "Show auto memory for this project, or turn it on or off: /memory [on|off]",
    handler: async (args, ctx) => {
      const arg = args.trim(), config = join(dir, "config.json");
      if (arg === "on") await mkdir(dir, { recursive: true }).then(() => writeFile(config, '{"enabled":true}\n'));
      if (arg === "off") await rm(config, { force: true });
      if (arg) await load(ctx);
      const state = (await isOn()) ? "on" : "off (turn on with /memory on)";
      ctx.ui.notify(`Auto memory: ${state}\n${dir}\n\n${await readIndex()}`, "info");
    },
  });
}
