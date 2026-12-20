import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, truncateToWidth } from "@earendil-works/pi-tui";

const [CALL, RESULT] = [Symbol(), Symbol()];

// Base renderers run even when collapsed: bash and codemode run timers in them.
function draw(slot: symbol, args: any[], render?: Function) {
  const ctx = args.pop();
  const c = (ctx.state[slot] = render?.(...args, { ...ctx, lastComponent: ctx.state[slot] }));
  if (ctx.expanded && !c) throw new Error(); // pi then draws its fallback
  return ctx.expanded && c;
}

export default (pi: ExtensionAPI) =>
  pi.registerToolRenderer((name, next) => {
    const base = next();
    if (base?.renderShell === "self") return base;
    return {
      renderCall(args: any, theme, ctx) {
        const [prompt, line] =
          name === "bash" ? ["$", args.command] : name === "codemode" ? ["❯", args.code] : [];
        const text = line?.trim?.() ? `${prompt} ${line.replace(/\s+/g, " ").trim()}` : name;
        return (
          draw(CALL, [args, theme, ctx], base?.renderCall) || {
            // truncateToWidth's resets would clear the box background.
            render: (w) => [theme.fg("accent", truncateToWidth(text, w).replaceAll("\x1b[0m", ""))],
            invalidate() {},
          }
        );
      },
      renderResult: (...args) => draw(RESULT, args, base?.renderResult) || new Container(),
    };
  });
