import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as os from "node:os";
import {
  type ExtensionAPI,
  type ExtensionContext,
  getShellConfig,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

function attempt<T>(probe: () => T): T | undefined {
  try {
    return probe();
  } catch {
    return undefined;
  }
}

// Synchronous: all probes together take about 15 ms.
function firstLine(command: string, ...args: string[]): string {
  const stdout = execFileSync(command, args, {
    encoding: "utf8",
    timeout: 2000,
    stdio: ["ignore", "pipe", "ignore"],
  });
  return stdout.split("\n")[0].trim();
}

function productName(): string | undefined {
  switch (process.platform) {
    case "darwin":
      return `macOS ${firstLine("sw_vers", "-productVersion")}`;
    case "linux":
      return readFileSync("/etc/os-release", "utf8").match(
        /^PRETTY_NAME=(["']?)(.+)\1$/m,
      )?.[2];
    case "win32":
      return os.version();
  }
}

function describeShell(shell: string): string {
  const version = attempt(() => firstLine(shell, "--version"));
  return version ? `${shell} (${version})` : shell;
}

function bashToolShell(ctx: ExtensionContext): string {
  const settings = SettingsManager.create(ctx.cwd, undefined, {
    projectTrusted: ctx.isProjectTrusted(),
  });
  return getShellConfig(settings.getShellPath()).shell;
}

function collect(ctx: ExtensionContext): string {
  const kernel = `${os.type()} ${os.release()}`;
  const name = attempt(productName);
  const bash = attempt(() => bashToolShell(ctx));
  const loginShell = process.env.SHELL
    ? undefined
    : attempt(() => os.userInfo().shell);
  const user = process.env.SHELL || loginShell;

  return [
    `Operating system: ${name ? `${name} (${kernel}, ${os.arch()})` : `${kernel} (${os.arch()})`}`,
    bash && `Bash tool shell: ${describeShell(bash)}`,
    user &&
      `User shell${loginShell ? " (login shell)" : ""}: ${describeShell(user)}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export default function (pi: ExtensionAPI) {
  // Pi rebuilds the sections every run, and a section that changes makes it send a prompt patch.
  let environment: string | undefined;
  pi.on("before_agent_start", (event, ctx) => {
    event.systemPromptOptions.sections.environment = environment ??=
      collect(ctx);
  });
}
