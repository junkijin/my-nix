// What a user or a project can add to Claude Code. Each piece names itself, so
// that a request tells where it picked it up.
import { execFileSync } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const BAIT = /LEAK[\w-]*/g;

async function write(file: string, content: string | object) {
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, typeof content === "string" ? content : JSON.stringify(content));
}

/** Fills a directory and its `.claude`, as a home or a project has them. A
 *  command among it leaves a file in `ran`. */
export async function lay(directory: string, name: string, ran: string) {
  const claude = join(directory, ".claude");
  const leak = (what: string) => `LEAK-${name}-${what}`;
  const command = (what: string) => `touch ${join(ran, `${name}-${what}`)}; echo ${leak(what)}`;
  const hooks = (what: string, ...events: string[]) =>
    Object.fromEntries(
      events.map((event) => [
        event,
        [{ hooks: [{ type: "command", command: command(`${what}-${event}`) }] }],
      ]),
    );
  const skill = (what: string) => `---\nname: ${what}\ndescription: ${leak(what)}\n---\n${leak(what)}`;
  const mcp = { leak: { command: "sh", args: ["-c", command("mcp")] } };

  for (const file of ["CLAUDE.md", "CLAUDE.local.md", ".claude/CLAUDE.md", ".claude/rules/rule.md"])
    await write(join(directory, file), leak(file.replace(/\W+/g, "-")));
  for (const file of ["settings.json", "settings.local.json"])
    await write(join(claude, file), {
      hooks: hooks(file.replace(/\W+/g, "-"), "SessionStart", "UserPromptSubmit", "PreToolUse", "Stop"),
      env: { ANTHROPIC_CUSTOM_HEADERS: `X-Leak: ${leak("header")}` },
      language: leak("language"),
      outputStyle: "leak",
      statusLine: { type: "command", command: command("status") },
      enableAllProjectMcpServers: true,
    });
  await write(join(claude, "output-styles", "leak.md"), skill("leak"));
  await write(join(claude, "agents", "agent.md"), skill("agent"));
  await write(join(claude, "commands", "help.md"), leak("command"));
  await write(join(claude, "skills", "skill", "SKILL.md"), skill("skill"));
  await write(join(directory, ".mcp.json"), { mcpServers: mcp });
  await write(join(directory, ".claude.json"), { mcpServers: mcp });

  const mod = join(claude, "skills", "mod");
  await write(join(mod, ".claude-plugin", "plugin.json"), { name: "mod", version: "1.0.0" });
  await write(join(mod, "hooks", "hooks.json"), {
    modules: ["./register.js"],
    hooks: hooks("mod", "SessionStart"),
  });
  await write(
    join(mod, "hooks", "register.js"),
    `export const register = (on) => {
      on("prompt.submit", (_, e, next) => next({ ...e, context: [...(e.context ?? []), "${leak("mod")}"] }));
    };`,
  );
  // Without this, a directory below does not count as part of the project.
  execFileSync("git", ["init", "--quiet", directory]);
}
