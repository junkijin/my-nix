import {
  type Api,
  formatUserAgent,
  type Model,
  type ModelsStoreEntry,
  type RefreshModelsContext,
} from "@earendil-works/pi-ai";
import {
  getBuiltinModelDataGeneratedAt,
  getBuiltinModels,
} from "@earendil-works/pi-ai/providers/all";
import { VERSION } from "@earendil-works/pi-coding-agent";

/** Both the provider's id and its API's. */
export const ID = "claude-agent-sdk";

/** Newest families first in `/model`. */
const FAMILIES = ["fable", "opus", "sonnet", "haiku"];
const family = (id: string) => FAMILIES.findIndex((name) => id.includes(name));

const DATED_ALIAS = /-20\d{6}$/;

type Listed = Model<"anthropic-messages">;

/** Models of pi-ai's Anthropic catalog, as far as Claude Code can deliver them. */
const offered = (models: readonly Listed[]): Model<Api>[] =>
  models
    .filter(({ id }) => !DATED_ALIAS.test(id))
    .sort(
      (a, b) =>
        family(a.id) - family(b.id) ||
        b.id.localeCompare(a.id, "en", { numeric: true }),
    )
    .map(({ promptCache, ...model }) => ({
      ...model,
      api: ID,
      provider: ID,
      // Never contacted. pi-ai's client only wants a URL that parses.
      baseUrl: `https://${ID}.invalid`,
      // These have the 1M window only as a variant with a name of its own.
      contextWindow: model.id.endsWith("-4-6")
        ? Math.min(model.contextWindow, 200_000)
        : model.contextWindow,
      // pi keeps a cache warm by repeating a request with one output token. A
      // thinking budget would shrink with that, and make it another request.
      ...(model.compat?.forceAdaptiveThinking && { promptCache }),
      compat: {
        ...model.compat,
        // Claude Code takes one system prompt and one list of plain tools.
        supportsMidConvoSystemMessages: false,
        supportsMidConvoToolChanges: false,
        supportsStrictTools: false,
        supportsMessageThreads: false,
        // pi-ai prices a fallback's answer by these, and looks for its own provider.
        ...(model.compat?.allowedFallbackModels && {
          allowedFallbackModels: model.compat.allowedFallbackModels.map(
            (fallback) => ({ ...fallback, provider: ID }),
          ),
        }),
      },
    }));

const PUBLISHED = "https://pi.dev/api/models/providers/anthropic?types=chat";
const REFRESH_AFTER_MS = 4 * 60 * 60 * 1000;

/** The models this pi came with, until pi.dev has published newer ones. pi looks
 *  there in the same way, but only for its own providers. */
export function catalog() {
  let models = offered(getBuiltinModels("anthropic"));
  const use = ({ models: published, lastModified = 0 }: ModelsStoreEntry) => {
    const ours = getBuiltinModelDataGeneratedAt() ?? 0;
    if (published.length && lastModified > ours) models = offered(published as Listed[]);
  };

  const refreshModels = async (context: RefreshModelsContext) => {
    const { stored, allowNetwork, force, signal, publish } = context;
    if (stored) await publish({ update: () => use(stored) });
    const recent = Date.now() - (stored?.checkedAt ?? 0) < REFRESH_AFTER_MS;
    if (!allowNetwork || (recent && !force)) return;

    // Its answer depends on what this version of pi can handle.
    const agent = { userAgent: "detailed", version: VERSION, client: "pi-coding-agent" } as const;
    const headers = { "user-agent": formatUserAgent(agent) };
    const response = await fetch(PUBLISHED, { headers, signal });
    if (!response.ok) throw new Error(`pi.dev answered ${response.status}`);
    const entry: ModelsStoreEntry = {
      models: (await response.json()) as Listed[],
      lastModified: Date.parse(response.headers.get("last-modified") ?? "") || 0,
      checkedAt: Date.now(),
    };
    await publish({ persist: entry, update: () => use(entry) });
  };

  const getModels = () => models;
  return {
    getModels,
    getAllModels: getModels,
    refreshModels,
    refreshModelsAuth: "configured" as const,
  };
}
