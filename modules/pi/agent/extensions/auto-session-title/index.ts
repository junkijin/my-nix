import { readFileSync } from "node:fs";
import { contentText } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Written for current Claude models, following Anthropic's prompting best practices.
const PROMPT = new URL("prompt.md", import.meta.url);
const SYSTEM_PROMPT = readFileSync(PROMPT, "utf8").trim();

export default function (pi: ExtensionAPI) {
  let titleRequest: Promise<unknown> | undefined;
  let unexpanded: string | undefined;

  pi.on("input", (e) => {
    if (!e.streamingBehavior) unexpanded = e.text;
  });

  pi.on("before_agent_start", (e, ctx) => {
    const prompt = e.messageType === "user" && (unexpanded ?? e.prompt).trim();
    unexpanded = undefined;
    if (e.messageType !== "user" || titleRequest || pi.getSessionName()) return;

    // This run's prompt is not stored yet.
    const isNewSession = !ctx.sessionManager
      .getBranch()
      .some((x) => x.type === "message" && x.message.role === "user");
    const model = ctx.model;
    if (!isNewSession || !model || !prompt) return;

    const text = `<request>${prompt.slice(0, 4000)}</request>`;
    const content = [{ type: "text" as const, text }];
    const user = { role: "user" as const, content, timestamp: Date.now() };
    const req = { systemPrompt: SYSTEM_PROMPT, messages: [user] };

    titleRequest = (async () =>
      ctx.modelRegistry.complete(model, req, { cacheRetention: "none" }))()
      .then((r) => contentText(r.content).replace(/<\/?title>/g, ""))
      .then((s) => s.trim().split("\n")[0].trim())
      .then((s) => s.replace(/^["'`“”‘’]+|["'`“”‘’.。]+$/g, "").trim())
      .then((s) => s.slice(0, 80))
      .then((t) => t && !pi.getSessionName() && pi.setSessionName(t))
      .catch(() => {})
      .finally(() => (titleRequest = undefined));
  });
}
