import { readFile } from "node:fs/promises";
import * as Pi from "@earendil-works/pi-coding-agent";
import { CancellableLoader, Container, Text } from "@earendil-works/pi-tui";

const description = "Ask a side question about this conversation; the answer is not saved";
export default (pi: Pi.ExtensionAPI) => pi.registerCommand("qna", { description, handler });

async function handler(args: string, ctx: Pi.ExtensionCommandContext) {
  const { mode, model, ui, sessionManager, thinkingLevel, modelRegistry } = ctx;
  const question = args.trim();
  if (mode !== "tui" || !model) return ui.notify("/qna needs interactive mode and a model", "error");
  if (!question) return ui.notify("Usage: /qna <question>", "warning");

  const prompt = await readFile(new URL("prompt.md", import.meta.url), "utf8");
  const messages = Pi.convertToLlm(sessionManager.buildSessionProjection().messages);
  messages.push({ role: "user", content: `${prompt.trim()}\n\n${question}`, timestamp: Date.now() });
  const reasoning = thinkingLevel === "off" ? undefined : thinkingLevel;
  const options = { sessionId: sessionManager.getSessionId(), disableContinuation: true, reasoning };

  // The answer streams under the spinner and renders its own errors; Esc cancels or closes.
  await ui.custom<void>((tui, theme, _, done) => {
    const loader = new CancellableLoader(tui, (s) => theme.fg("accent", s), (s) => theme.fg("muted", s), question);
    const answer = new Pi.AssistantMessageComponent(undefined, true);
    const stream = modelRegistry.streamSimple(model, { messages }, { ...options, signal: loader.signal });
    (async () => {
      for await (const event of stream) answer.updateContent("partial" in event ? event.partial : await stream.result());
      loader.setIndicator({ frames: [] });
    })();
    loader.onAbort = done;
    const hint = new Text(Pi.keyHint("tui.select.cancel", "close"), 1, 1);
    return Object.assign(new Container(), {
      children: [new Pi.DynamicBorder(), loader, answer, hint, new Pi.DynamicBorder()],
      handleInput: (data: string) => loader.handleInput(data),
    });
  });
}
