import { registerApiProvider } from "@earendil-works/pi-ai/compat";
import {
  isToolCallEventType,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { models } from "./cc.ts";
import { PROVIDER } from "./convert.ts";
import { stopSession, streamClaudeCode } from "./provider.ts";
import { bindSession, unbindSession } from "./state.ts";

const CLAUDE_CODE_BASH_TIMEOUT_S = 120;

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => bindSession(ctx, pi));

  pi.on("session_shutdown", async (_event, ctx) => {
    const piSessionId = ctx.sessionManager.getSessionId();
    await stopSession(piSessionId);
    unbindSession(piSessionId);
  });

  // Claude expects a shell command to time out.
  pi.on("tool_call", (event, ctx) => {
    if (
      ctx.model?.provider === PROVIDER &&
      isToolCallEventType("bash", event) &&
      event.input.timeout == null
    )
      event.input.timeout = CLAUDE_CODE_BASH_TIMEOUT_S;
  });

  pi.registerProvider(PROVIDER, {
    name: "Claude Agent SDK",
    baseUrl: PROVIDER,
    apiKey: "not-used",
    api: PROVIDER,
    models: models(),
    streamSimple: streamClaudeCode,
  });

  // For extensions that call pi-ai directly instead of going through pi's registry.
  registerApiProvider({
    api: PROVIDER,
    stream: streamClaudeCode,
    streamSimple: streamClaudeCode,
  });
}
