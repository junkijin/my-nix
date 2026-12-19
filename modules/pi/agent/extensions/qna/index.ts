import { readFile } from "node:fs/promises";
import { contentText, type AssistantMessage } from "@earendil-works/pi-ai";
import * as Pi from "@earendil-works/pi-coding-agent";
import { Container, Markdown, matchesKey, Text } from "@earendil-works/pi-tui";

const PROMPT = new URL("prompt.md", import.meta.url);

type Cancelled = void;
type Reply = AssistantMessage | Cancelled;

const description =
  "Ask a side question about this conversation; the answer is not saved";

export default (pi: Pi.ExtensionAPI) =>
  pi.registerCommand("qna", { description, handler });

async function handler(args: string, ctx: Pi.ExtensionCommandContext) {
  const { mode, model, ui, sessionManager, thinkingLevel, modelRegistry } = ctx;
  const question = args.trim();
  const warn = (message: string) => ui.notify(message, "warning");

  if (mode !== "tui")
    return ui.notify("/qna requires interactive mode", "error");
  if (!model) return ui.notify("No model selected", "error");
  if (!question) return warn("Usage: /qna <question>");

  const { messages } = sessionManager.buildSessionProjection();
  if (!messages.some((message) => message.role === "assistant"))
    return warn("/qna needs a session where the agent has already responded");

  const context = { messages: Pi.convertToLlm(messages) };
  const content = `${(await readFile(PROMPT, "utf8")).trim()}\n\n${question}`;
  context.messages.push({ role: "user", content, timestamp: Date.now() });

  const sessionId = sessionManager.getSessionId();
  const reasoning = thinkingLevel === "off" ? undefined : thinkingLevel;
  const label = `Answering with ${model.id}...`;
  const reply = await ui.custom<Reply>((tui, theme, _, done) => {
    const loader = new Pi.BorderedLoader(tui, theme, label);
    const { signal } = loader;
    const options = { sessionId, disableContinuation: true, reasoning, signal };
    modelRegistry.streamSimple(model, context, options).result().then(done);
    return Object.assign(loader, { onAbort: done });
  });

  if (!reply || reply.stopReason === "aborted") return;
  if (reply.stopReason === "error")
    return ui.notify(`/qna failed: ${reply.errorMessage}`, "error");
  const answer = contentText(reply.content).trim();
  if (!answer) return warn("/qna got no text answer");

  await ui.custom<void>((_tui, theme, _, done) =>
    Object.assign(new Container(), {
      children: [
        new Pi.DynamicBorder(),
        new Text(theme.fg("muted", `/qna ${question}`), 1, 0),
        new Markdown(answer, 1, 1, Pi.getMarkdownTheme()),
        new Text(Pi.rawKeyHint("enter/esc", "close"), 1, 0),
        new Pi.DynamicBorder(),
      ],
      handleInput: (data: string) =>
        (matchesKey(data, "enter") || matchesKey(data, "escape")) && done(),
    }),
  );
}
