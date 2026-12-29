import { readFileSync } from "node:fs";
import { clampThinkingLevel, contentText } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Written for current Claude models, following Anthropic's prompting best practices.
const systemPrompt = readFileSync(new URL("prompt.md", import.meta.url), "utf8");

// Input comes before "/skill:name text" expands and before the prompt is stored.
export default (pi: ExtensionAPI) =>
  pi.on("input", ({ text }, { hasUI, model, modelRegistry, sessionManager }) => {
    // With --no-session and without a UI, as subagents run, nobody would see the title.
    if (!hasUI && !sessionManager.getSessionFile()) return;
    const started = sessionManager.getBranch().some((e) => e.type === "message" && e.message.role === "user");
    if (started || !model || !text.trim() || pi.getSessionName()) return;
    const content = `<request>${text.slice(0, 4000)}</request>`;
    const messages = [{ role: "user" as const, content, timestamp: Date.now() }];
    const level = clampThinkingLevel(model, "low");
    const options = { cacheRetention: "none" as const, reasoning: level === "off" ? undefined : level };
    // Not complete(): virtual models are routed only here.
    modelRegistry.streamSimple(model, { systemPrompt, messages }, options).result().then((r) => {
      // For the totals of /session.
      if (r.usage.totalTokens) pi.appendUsage({ kind: "session-title", ...r });
      const [line = ""] = contentText(r.content).replace(/<\/?title>/g, "").trim().split("\n");
      const title = line.replace(/^[\s"'`“”‘’]+|[\s"'`“”‘’.。]+$/g, "").slice(0, 80);
      if (title && !pi.getSessionName()) pi.setSessionName(title);
    }).catch(() => {}); // `pi` throws once the session is replaced.
  });
