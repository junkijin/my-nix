import {
  createProvider,
  envApiKeyAuth,
  type ProviderStreams,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi, registerApiProvider } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { claudeCode, notebooks, type Running } from "./claude-code.ts";
import { ANSWER } from "./conversation.ts";
import { catalog, ID } from "./models.ts";

const anthropic = anthropicMessagesApi();

/** pi-ai's client insists on a key. Given the token, it would pose as Claude Code. */
const apiKey = "not-used";

/** pi-ai's own Anthropic adapter, from the request to the price of the answer.
 *  Only the way to the API is another. */
function throughClaudeCode(running: Running): ProviderStreams {
  const through = (options: SimpleStreamOptions = {}) => {
    // Without one, Claude Code would look for a login of its own.
    if (!options.apiKey) throw new Error(`No OAuth token for ${ID}. Enter one with /login.`);
    return { ...options, apiKey, fetch: claudeCode(options, running) };
  };
  return {
    stream: (model, context, options) => anthropic.stream(model, context, through(options)),
    streamSimple: (model, context, options) =>
      anthropic.streamSimple(model, context, through(options)),
  };
}

export default function (pi: ExtensionAPI) {
  const running: Running = new Map();
  const api = throughClaudeCode(running);

  pi.on("session_start", (_event, { sessionManager }) => {
    notebooks.set(sessionManager.getSessionId(), {
      branch: () => sessionManager.getBranch(),
      add: (answer) => {
        try {
          pi.appendEntry(ANSWER, answer);
        } catch {
          // The session was replaced while the answer came in.
        }
      },
    });
  });

  pi.on("session_shutdown", async (_event, { sessionManager }) => {
    notebooks.delete(sessionManager.getSessionId());
    // Nobody waits for these any more.
    for (const ending of running.values()) ending.abort();
    await Promise.all(running.keys());
  });

  const models = catalog();
  pi.registerProvider({
    ...createProvider({
      id: ID,
      name: "Claude Agent SDK",
      auth: {
        // Only the token that pi is given, and none from the environment.
        apiKey: envApiKeyAuth("Claude OAuth token (from `claude setup-token`)", []),
      },
      models: models.getModels(),
      api,
    }),
    ...models,
  });

  // For extensions that call pi-ai directly instead of through pi's registry.
  registerApiProvider({ api: ID, ...api });
}
