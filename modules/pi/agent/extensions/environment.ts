import { spawnSync } from "node:child_process";
import * as os from "node:os";
import * as Pi from "@earendil-works/pi-coding-agent";

// Synchronous: all probes together take about 15 ms.
const PROBE = { encoding: "utf8", timeout: 2000 } as const;
const firstLine = (cmd: string, arg: string) =>
  spawnSync(cmd, [arg], PROBE).stdout?.split("\n")[0].trim();

function shell(label: string, locate: () => string | null | undefined) {
  try {
    const path = locate();
    const version = path && firstLine(path, "--version");
    return path && `${label}: ${version ? `${path} (${version})` : path}`;
  } catch {}
}

function collect(ctx: Pi.ExtensionContext) {
  const trust = { projectTrusted: ctx.isProjectTrusted() };
  const settings = Pi.SettingsManager.create(ctx.cwd, undefined, trust);
  const bash = () => Pi.getShellConfig(settings.getShellPath()).shell;
  const user = () => process.env.SHELL || os.userInfo().shell;
  const userLabel = `User shell${process.env.SHELL ? "" : " (login shell)"}`;
  const kernel = `${os.type()} ${os.release()}`;
  const macOS = firstLine("sw_vers", "-productVersion");
  const host = `Operating system: ${macOS ? `macOS ${macOS} (${kernel}, ` : `${kernel} (`}${os.arch()})`;
  return { host, bash: shell("Bash tool shell", bash), user: shell(userLabel, user) };
}

export default (pi: Pi.ExtensionAPI) => {
  // Pi rebuilds the sections every run, and a section that changes makes it send a prompt patch.
  let cached: ReturnType<typeof collect> | undefined;
  pi.on("before_agent_start", ({ systemPromptOptions: { sections, selectedTools } }, ctx) => {
    const { host, bash, user } = (cached ??= collect(ctx));
    // --tools and the defaultTools setting can leave bash out.
    const lines = [host, selectedTools.includes("bash") && bash, user];
    sections.environment = lines.filter(Boolean).join("\n");
  });
};
