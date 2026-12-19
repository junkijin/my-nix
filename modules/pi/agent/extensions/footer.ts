import * as Pi from "@earendil-works/pi-coding-agent";
import { truncateToWidth as fit, visibleWidth } from "@earendil-works/pi-tui";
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
        const right = fit(dim(`${model} (${pi.getThinkingLevel()})`), w, "");
        const left = fit(dim(project), w - visibleWidth(right) - 1, dim("..."));
        const main = fit(left, w - visibleWidth(right), "", true) + right;

        const status = [...data.getExtensionStatuses()]
          .sort(([a], [b]) => a.localeCompare(b))
          .flatMap(([, text]) => text.replace(/\s+/g, " ").trim() || [])
          .join(" · ");
        return status ? [main, fit(dim(status), w, dim("..."))] : [main];
      },
    })),
  );
