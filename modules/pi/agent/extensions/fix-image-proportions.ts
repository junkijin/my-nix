import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getCapabilities } from "@earendil-works/pi-tui";

// Pi asks for the cell size (CSI 16 t) only when its TUI starts, so images stretch once it changes.
export default function (pi: ExtensionAPI) {
  // stdin is raw only while Pi owns the terminal; otherwise an external editor would get the reply.
  // Without images, as with the terminal.images setting off, a reply would only redraw everything.
  const query = () =>
    void (process.stdin.isRaw && getCapabilities().images && process.stdout.write("\x1b[16t"));
  pi.on("session_start", () => void process.on("SIGWINCH", query));
  pi.on("session_shutdown", () => void process.off("SIGWINCH", query));
}
