import { spawn, type ChildProcess } from "node:child_process";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const AWAKE_UNTIL_PI_EXITS: Partial<Record<NodeJS.Platform, string>> = {
  darwin: `/usr/bin/caffeinate -i -w ${process.pid}`,
  // systemd-inhibit sends SIGTERM to tail when it dies.
  linux: `systemd-inhibit --what=idle --who=pi --why=agent-running tail --pid=${process.pid} -f /dev/null`,
};

export default function (pi: ExtensionAPI) {
  let command = AWAKE_UNTIL_PI_EXITS[process.platform]?.split(" ");
  let helper: ChildProcess | undefined;

  pi.on("agent_start", (_event, ctx) => {
    if (!command || helper) return;
    const disable = (reason: string) => {
      command = undefined;
      ctx.ui.notify(`no-idle-sleep disabled: ${reason}`, "warning");
    };
    const child = spawn(command[0], command.slice(1), { stdio: "ignore" });
    child.on("error", (error) => disable(error.message));
    child.on("exit", (code) => code && disable(`exit ${code}`));
    // kill() on a child with no pid signals Pi's own process group.
    if (child.pid !== undefined) helper = child;
  });

  const release = () => {
    helper?.kill();
    helper = undefined;
  };
  pi.on("agent_settled", release);
  pi.on("session_shutdown", release);
}
