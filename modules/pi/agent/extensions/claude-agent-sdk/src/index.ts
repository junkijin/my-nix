import { createProvider, type ProviderStreams, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { anthropicMessagesApi, registerApiProvider } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { claudeCode, notebooks, type Running } from "./claude-code.ts";
import { ANSWER } from "./conversation.ts";
import { catalog, ID } from "./models.ts";

const anthropic = anthropicMessagesApi();

/** The login is Claude Code's. pi and pi-ai's client only insist on a key. */
const apiKey = "not-used";

/** pi-ai's own Anthropic adapter, from the request to the price of the answer.
 *  Only the way to the API is another. */
function throughClaudeCode(running: Running): ProviderStreams {
  const through = (options: SimpleStreamOptions = {}) => ({
    ...options,
    apiKey,
    fetch: claudeCode(options, running),
  });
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

  const source = "Claude Code login";
  const models = catalog();
  pi.registerProvider({
    ...createProvider({
      id: ID,
      name: "Claude Agent SDK",
      auth: {
        apiKey: {
          name: `${source} (claude auth login)`,
          resolve: async ({ credential }) => ({
            auth: { apiKey },
            env: credential?.env,
            source,
          }),
        },
      },
      models: models.getModels(),
      api,
    }),
    ...models,
  });

  // For extensions that call pi-ai directly instead of through pi's registry.
  registerApiProvider({ api: ID, ...api });
}
