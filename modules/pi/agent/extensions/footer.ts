import * as Pi from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth as fit, visibleWidth } from "@earendil-works/pi-tui";
import { basename } from "node:path";

function latestAnswer({ sessionManager }: Pi.ExtensionContext) {
  for (const entry of sessionManager.getBranch().toReversed()) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    if (!["error", "aborted"].includes(entry.message.stopReason)) return entry.message;
  }
}

export default (pi: Pi.ExtensionAPI) =>
  pi.on("session_start", (_, ctx) =>
    // The project is named as in Pi's terminal title.
    ctx.ui.setFooter((tui, theme, data, project = basename(ctx.cwd) || ctx.cwd) => ({
      // Thinking-level changes re-render by themselves; pi.setModel() may not.
      dispose: pi.on("model_select", () => tui.requestRender()),
      invalidate() {},
      render(w) {
        const dim = (text: string) => theme.fg("dim", text);

        const m = ctx.model;
        const model = m ? `${m.provider}/${m.id}` : "model not selected";
        // A virtual model has a physical one answer, and pi's own footer names the latest, too.
        const answer = m?.api === "pi-virtual" ? latestAnswer(ctx) : undefined;
        const routed = answer ? ` → ${answer.provider}/${answer.model} (${answer.thinkingLevel ?? "off"})` : "";
        const label = `${model} (${pi.getThinkingLevel()})${routed}`;
        // The project keeps its width; the model gives way, losing its start first.
        const left = fit(dim(project), w, dim("..."));
        const room = Math.max(0, w - visibleWidth(left) - 1);
        const over = visibleWidth(label) - room;
        const right = dim(
          over > 0 ? fit("...", room, "") + sliceByColumn(label, over + 3, Math.max(0, room - 3)) : label,
        );
        const main = fit(left, w - visibleWidth(right), "", true) + right;

        const status = [...data.getExtensionStatuses()]
          .sort(([a], [b]) => a.localeCompare(b))
          .flatMap(([, text]) => text.replace(/\s+/g, " ").trim() || [])
          .join(" · ");
        const indent = " ".repeat(Math.max(0, w - visibleWidth(status)));
        return status ? [main, indent + fit(dim(status), w, dim("..."))] : [main];
      },
    })),
  );
