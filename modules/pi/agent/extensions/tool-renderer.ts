import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Container, truncateToWidth } from "@earendil-works/pi-tui";

const [CALL, RESULT, ON_SCREEN] = [Symbol(), Symbol(), Symbol()];

// Base renderers run even when collapsed: bash and codemode run timers in them.
function draw(slot: symbol, args: any[], render?: Function) {
  const ctx = args.pop();
  const c = (ctx.state[slot] = render?.(...args, { ...ctx, lastComponent: ctx.state[slot] }));
  const full = ctx.expanded || !ctx.state[ON_SCREEN];
  if (full && !c) throw new Error(); // pi then draws its fallback
  return full && c;
}

export default (pi: ExtensionAPI) =>
  pi.registerToolRenderer((name, next) => {
    const base = next();
    if (base?.renderShell === "self") return base;
    return {
      renderCall(args: any, theme, ctx) {
        // A row on screen is first drawn before its call runs. /export and /share draw a call only once,
        // as running and collapsed, and would lose its arguments.
        ctx.state[ON_SCREEN] ??= !ctx.executionStarted;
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
