import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Pi asks for the cell size (CSI 16 t) only when its TUI starts, so images stretch once it changes.
export default function (pi: ExtensionAPI) {
  // stdin is raw only while Pi owns the terminal; otherwise an external editor would get the reply.
  const query = () => void (process.stdin.isRaw && process.stdout.write("\x1b[16t"));
  pi.on("session_start", () => void process.on("SIGWINCH", query));
  pi.on("session_shutdown", () => void process.off("SIGWINCH", query));
}
