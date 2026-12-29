import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { type ExtensionAPI, type ExtensionContext, getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";

const prompt = readFileSync(new URL("prompt.md", import.meta.url), "utf8").trim();
// The shortest wording that passed evals on every enabled model. Small edits broke it, so test any change.
const prunePrompt = readFileSync(new URL("prune.md", import.meta.url), "utf8").trim();

// Memory is off with --no-session, where pi has no session directory.
// The name comes from the cwd: a custom session directory can be shared by projects, or be "..".
function memoryDir({ sessionManager }: ExtensionContext) {
  if (!sessionManager.getSessionDir()) return undefined;
  const defaultSessionDir = SessionManager.create(sessionManager.getCwd()).getSessionDir();
  return join(getAgentDir(), "memories", basename(defaultSessionDir));
}

function load(dir: string) {
  const file = join(dir, "MEMORY.md");
  const index = existsSync(file) && readFileSync(file, "utf8").trim();
  // Functions, because "$" is special in a replacement string.
  return prompt.replace("{dir}", () => dir).replace("{index}", () => index || "(empty)");
}

export default (pi: ExtensionAPI) => {
  // Read once per session: a section that changes makes pi send a prompt patch.
  let snapshot: string | undefined;

  // Memory is on for a project when its directory exists.
  pi.on("before_agent_start", (event, ctx) => {
    const dir = memoryDir(ctx);
    snapshot = dir && existsSync(dir) ? (snapshot ?? load(dir)) : undefined;
    if (snapshot) event.systemPromptOptions.sections.memory = snapshot;
  });

  pi.registerCommand("memory", {
    description: "Turn on memory for this project, prune it, or delete it: /memory setup|prune|reset",
    handler: async (args, ctx) => {
      const dir = memoryDir(ctx);
      if (!dir) return ctx.ui.notify("Memory needs a saved session", "warning");
      switch (args.trim()) {
        case "setup":
          mkdirSync(dir, { recursive: true });
          return ctx.ui.notify(`Memory is on for this project: ${dir}`, "info");
        case "prune":
          if (!existsSync(dir)) return ctx.ui.notify("Memory is off for this project", "warning");
          // A new session judges the notes without this conversation, and has them in its system prompt.
          await ctx.newSession({ withSession: (ctx) => ctx.sendUserMessage(prunePrompt) });
          return;
        case "reset":
          rmSync(dir, { recursive: true, force: true });
          return ctx.ui.notify(`Memory is off for this project, and its notes are deleted: ${dir}`, "info");
        default:
          return ctx.ui.notify("Usage: /memory setup|prune|reset", "info");
      }
    },
  });
};
