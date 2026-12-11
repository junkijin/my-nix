// Claude models in pi through Claude Code and a Claude subscription.
//
// pi keeps the conversation, the system prompt and the tools. Claude Code is
// only the way to the model: it is handed pi's prompt, offered pi's tools and
// resumed from a transcript kept equal to pi's history.
//
//   provider.ts   routes each call; owns the running queries
//   reconcile.ts  transcript := pi's history, keeping what already matches
//   convert.ts    pi messages and transcript entries, read as the same units
//   transcript.ts Claude Code's session files: reading them, adding our entries
//   turn.ts       Claude Code's output as pi's assistant message and events
//   tools.ts      pi's tools as an MCP server whose calls wait for pi
//   cc.ts         how Claude Code is started; models; effort
//   state.ts      which Claude Code session a pi session uses, kept in the pi session; debug log
import { registerApiProvider } from "@earendil-works/pi-ai/compat";
import {
  getShellConfig,
  isToolCallEventType,
  SettingsManager,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { models } from "./cc.ts";
import { PROVIDER } from "./convert.ts";
import { stopSession, streamClaudeCode } from "./provider.ts";
import { bindSession, STATE_ENTRY, unbindSession } from "./state.ts";

const DEFAULT_BASH_TIMEOUT_S = 120;

/** The shell pi's bash tool uses, resolved the way that tool resolves it. */
function toolShell(ctx: ExtensionContext): string | undefined {
  try {
    const settings = SettingsManager.create(ctx.cwd, undefined, {
      projectTrusted: ctx.isProjectTrusted(),
    });
    return getShellConfig(settings.getShellPath()).shell;
  } catch {
    return undefined;
  }
}

export default function (pi: ExtensionAPI) {
  pi.on("session_start", (_event, ctx) => {
    const session = ctx.sessionManager;
    bindSession(
      session.getSessionId(),
      ctx.cwd,
      toolShell(ctx),
      session.getEntries(),
      (pointer) => pi.appendEntry(STATE_ENTRY, pointer),
    );
  });
  pi.on("session_shutdown", async (_event, ctx) => {
    const piSessionId = ctx.sessionManager.getSessionId();
    await stopSession(piSessionId);
    unbindSession(piSessionId);
  });

  // Claude expects a shell command to time out, as it does in Claude Code; pi's bash has no default.
  pi.on("tool_call", (event, ctx) => {
    if (
      ctx.model?.provider === PROVIDER &&
      isToolCallEventType("bash", event) &&
      event.input.timeout == null
    )
      event.input.timeout = DEFAULT_BASH_TIMEOUT_S;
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
