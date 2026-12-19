import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as tui from "@earendil-works/pi-tui";

const KEY = Symbol("compact-tools");
const RUNNING = ["muted", "toolPendingBg"] as const;
const FAILED = ["error", "toolErrorBg"] as const;
const DONE = ["success", "toolSuccessBg"] as const;
const BEYOND_ANY_TERMINAL_WIDTH = 1000;

// Even when collapsed: bash and codemode run timers in their renderers.
function run(ctx: any, key: string, fn?: Function, ...args: unknown[]) {
  const s = (ctx.state[KEY] ??= {});
  try {
    s[key] = fn?.(...args, { ...ctx, lastComponent: s[key] });
  } catch {
    s[key] = undefined;
  }
  return s;
}

export default (pi: ExtensionAPI) =>
  pi.registerToolRenderer((name, next) => {
    const base = next();
    const self = base?.renderShell === "self";

    return {
      renderShell: "self",

      renderCall(args, theme, ctx) {
        const s = run(ctx, "call", base?.renderCall, args, theme);
        const [fg, bg] = ctx.isPartial ? RUNNING : ctx.isError ? FAILED : DONE;

        if (!ctx.expanded) {
          const keys = typeof args === "object" && Object.keys(args ?? {});
          const raw = keys && !keys.length ? "" : JSON.stringify(args);
          const json = tui.replaceControlCharacters(
            raw?.slice(0, BEYOND_ANY_TERMINAL_WIDTH) ?? "",
          );

          const title = theme.fg(ctx.isPartial ? "muted" : "text", name);
          const dim = json && ` ${theme.fg("dim", json)}`;
          const row = `${theme.fg(fg, "❯")} ${title}${dim}`;
          return new tui.TruncatedText(row, ctx.outputPad, 0);
        }

        let header = s.call;
        if (!header) {
          const json = JSON.stringify(args, null, 2);
          const title = theme.fg("toolTitle", theme.bold(name));
          header = new tui.Text(json ? `${title}\n\n${json}` : title, 0, 0);
        }
        if (self) return header;

        s.box = new tui.Box(ctx.outputPad, 1, (t) => theme.bg(bg, t));
        s.box.addChild(header);
        return s.box;
      },

      renderResult(result, opts, theme, ctx) {
        const s = run(ctx, "result", base?.renderResult, result, opts, theme);
        if (!opts.expanded) return new tui.Container();

        let output = s.result;
        if (!output) {
          const blocks = result.content.filter((b) => b.type === "text");
          const text = blocks.map((b) => b.text).join("\n");
          const lines = text.replace(/\r/g, "").trim().split("\n");
          const styled = lines.map((l) => theme.fg("toolOutput", l));
          output = new tui.Text(text.trim() ? styled.join("\n") : "", 0, 0);
        }

        if (!self) s.box.addChild(output); // renderCall made it just now
        return self ? output : new tui.Container();
      },
    };
  });
