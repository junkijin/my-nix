import { readFile } from "node:fs/promises";
import type { Message } from "@earendil-works/pi-ai";
import * as Pi from "@earendil-works/pi-coding-agent";
import { CancellableLoader, Container, Text } from "@earendil-works/pi-tui";

const description = "Ask a side question about this conversation; the answer is not saved";
export default (pi: Pi.ExtensionAPI) =>
  pi.registerCommand("qna", { description, handler: (args, ctx) => ask(pi, args, ctx) });

// Pi's own wording, so that the request still shares the agent's prompt cache.
const NO_IMAGE = { type: "text" as const, text: "Image reading is disabled." };
function withoutImages(message: Message): Message {
  if ((message.role !== "user" && message.role !== "toolResult") || typeof message.content === "string") return message;
  const content = message.content.map((block) => (block.type === "image" ? NO_IMAGE : block));
  return { ...message, content: content.filter((block, i) => block !== NO_IMAGE || content[i - 1] !== NO_IMAGE) };
}

async function ask(pi: Pi.ExtensionAPI, args: string, ctx: Pi.ExtensionCommandContext) {
  const { mode, model, ui, sessionManager, thinkingLevel, modelRegistry } = ctx;
  const question = args.trim();
  if (mode !== "tui" || !model) return ui.notify("/qna needs interactive mode and a model", "error");
  if (!question) return ui.notify("Usage: /qna <question>", "warning");

  const prompt = await readFile(new URL("prompt.md", import.meta.url), "utf8");
  // Pi applies these settings only to the agent's own requests.
  const { images, thinkingBudgets, transport } = pi.getSettings();
  const conversation = Pi.convertToLlm(sessionManager.buildSessionProjection().messages);
  const messages = images?.blockImages ? conversation.map(withoutImages) : conversation;
  messages.push({ role: "user", content: `${prompt.trim()}\n\n${question}`, timestamp: Date.now() });
  const reasoning = thinkingLevel === "off" ? undefined : thinkingLevel;
  const sessionId = sessionManager.getSessionId();
  const options = { sessionId, disableContinuation: true, reasoning, thinkingBudgets, transport };

  // The answer streams under the spinner and renders its own errors; Esc cancels or closes.
  await ui.custom<void>((tui, theme, _, done) => {
    const loader = new CancellableLoader(tui, (s) => theme.fg("accent", s), (s) => theme.fg("muted", s), question);
    const answer = new Pi.AssistantMessageComponent(undefined, true);
    const stream = modelRegistry.streamSimple(model, { messages }, { ...options, signal: loader.signal });
    (async () => {
      for await (const event of stream) answer.updateContent("partial" in event ? event.partial : await stream.result());
      loader.setIndicator({ frames: [] });
      const message = await stream.result();
      try {
        // For the totals of /session.
        if (message.usage.totalTokens) pi.appendUsage({ kind: "qna", ...message });
      } catch {} // `pi` throws once the session is replaced.
    })();
    loader.onAbort = done;
    const hint = new Text(Pi.keyHint("tui.select.cancel", "close"), 1, 1);
    return Object.assign(new Container(), {
      children: [new Pi.DynamicBorder(), loader, answer, hint, new Pi.DynamicBorder()],
      handleInput: (data: string) => loader.handleInput(data),
    });
  });
}
