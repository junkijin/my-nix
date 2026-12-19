import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const TITLE = "Pi";
const BODY = "Pi needs your attention";

const osc777Notify = (title: string, body: string) =>
  `\x1b]777;notify;${title};${body}\x07`;

// Needs `allow-passthrough` on in tmux.
const tmuxPassthrough = (sequence: string) =>
  `\x1bPtmux;${sequence.replaceAll("\x1b", "\x1b\x1b")}\x1b\\`;

export default function (pi: ExtensionAPI) {
  pi.on("agent_settled", (_event, ctx) => {
    if (ctx.mode !== "tui") return;

    const messages = ctx.sessionManager
      .getBranch()
      .flatMap((entry) => (entry.type === "message" ? [entry.message] : []));
    const message = messages.findLast(
      (message) => message.role === "assistant",
    );
    if (!message || message.stopReason === "aborted") return;

    const sequence = osc777Notify(TITLE, BODY);
    process.stdout.write(
      process.env.TMUX ? tmuxPassthrough(sequence) : sequence,
    );
  });
}
