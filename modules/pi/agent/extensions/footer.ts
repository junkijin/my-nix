import * as Pi from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth as fit, visibleWidth } from "@earendil-works/pi-tui";
import { basename } from "node:path";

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
        const label = `${model} (${pi.getThinkingLevel()})`;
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
