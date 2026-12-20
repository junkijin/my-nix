import type {
  EffortLevel,
  Options,
  ThinkingConfig,
} from "@anthropic-ai/claude-agent-sdk";
import type {
  Api,
  Model,
  SimpleStreamOptions,
  ThinkingBudgets,
  ThinkingLevel,
} from "@earendil-works/pi-ai";
import { getModels } from "@earendil-works/pi-ai/compat";
import { sessionFor } from "./state.ts";

const UNSET = "";

const CHILD_ENV: Record<string, string> = {
  ENABLE_CLAUDEAI_MCP_SERVERS: "0",
  CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1",
  CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",

  DISABLE_AUTO_COMPACT: "1",
  // With compaction off altogether, the context window is the one named in
  // CLAUDE_CODE_MAX_CONTEXT_TOKENS, which is pi's.
  DISABLE_COMPACT: "1",

  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "1",

  CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_RETRY: "1", // not documented
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",

  CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: "1",

  CLAUDE_CODE_SILENT_TURN_REMINDER: "0", // not documented
  CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",

  CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "16384",
  MAX_MCP_OUTPUT_TOKENS: "200000",
};

const PARENT_SESSION_VARS = [
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_CODE_SESSION_ATTENDED",
  "CLAUDE_PID",
  "CLAUDE_EFFORT",
  "TRACEPARENT",
  "CLAUDE_CODE_INVOKED_SKILLS",
  "CLAUDE_ENV_FILE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CLAUDE_AGENT_SDK_VERSION",
  "CLAUDE_CODE_EXECPATH",
  "CLAUDE_CODE_SSE_PORT",
  "CLAUDE_CODE_MESSAGING_SOCKET",
  "CLAUDE_CODE_MESSAGING_TOKEN",
];

/** Their hook modules see every prompt and tool call; disableAllHooks does not reach them. */
const BUILTIN_PLUGINS = [
  "cc-plugin-agents-md@builtin",
  "cc-plugin-privacy@builtin",
  "cc-plugin-plugin-authoring@builtin",
];

const EFFORTS = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly EffortLevel[];

const DEFAULT_EFFORT = {
  minimal: "low",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "max",
  max: "max",
} satisfies Record<ThinkingLevel, EffortLevel>;

/** pi-ai's own, which it does not export to extensions. */
const DEFAULT_BUDGETS = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
} satisfies Required<ThinkingBudgets>;

const MIN_ANSWER_TOKENS = 1024;

const compatOf = (model: Model<Api>) =>
  getModels("anthropic").find(({ id }) => id === model.id)?.compat;

export const fallbackCost = (model: Model<Api>, responseModel: string) =>
  compatOf(model)?.allowedFallbackModels?.find(
    (fallback) =>
      fallback.provider === "anthropic" && fallback.model === responseModel,
  )?.cost;

/** As pi-ai works them out for Anthropic's API. Left alone, Claude Code picks a
 *  cap of its own and gives a model that thinks to a budget its largest budget
 *  at every level. pi sends no level when thinking is off; Claude Code would
 *  think anyway. When it is on, the summary has to be asked for, or thinking
 *  arrives empty. */
function thinkingFor(
  model: Model<Api>,
  options: SimpleStreamOptions | undefined,
): { maxTokens: number; effort?: EffortLevel; thinking?: ThinkingConfig } {
  const level = options?.reasoning;
  const mapped = level && model.thinkingLevelMap?.[level];
  const effort = !level
    ? undefined
    : mapped === undefined
      ? DEFAULT_EFFORT[level]
      : EFFORTS.find((effort) => effort === mapped);
  const cap =
    options?.maxTokens === undefined
      ? undefined
      : Math.min(options.maxTokens, model.maxTokens);

  const compat = compatOf(model);
  if (level && model.reasoning && compat && !compat.forceAdaptiveThinking) {
    const asked = { ...DEFAULT_BUDGETS, ...options?.thinkingBudgets }[
      level === "xhigh" || level === "max" ? "high" : level
    ];
    const maxTokens =
      cap === undefined
        ? model.maxTokens
        : Math.min(cap + asked, model.maxTokens);
    const budgetTokens = Math.min(
      asked,
      Math.max(0, maxTokens - MIN_ANSWER_TOKENS),
    );
    return {
      maxTokens,
      effort,
      thinking: { type: "enabled", budgetTokens, display: "summarized" },
    };
  }

  const maxTokens = cap ?? model.maxTokens;
  if (effort)
    return {
      maxTokens,
      effort,
      thinking: { type: "adaptive", display: "summarized" },
    };
  if (level || !model.reasoning || model.thinkingLevelMap?.off === null)
    return { maxTokens };
  return { maxTokens, thinking: { type: "disabled" } };
}

/** `resume` is the text a resumed turn starts with, if it is resumed. */
export function queryOptions(
  model: Model<Api>,
  systemPrompt: string,
  options: SimpleStreamOptions | undefined,
  cwd: string,
  stderr: (data: string) => void,
  resume?: { text?: string },
): Options {
  const { bashToolShell } = sessionFor(options?.sessionId);
  const compat = compatOf(model);
  const { maxTokens, effort, thinking } = thinkingFor(model, options);
  const retention =
    options?.cacheRetention ||
    ((options?.env?.PI_CACHE_RETENTION ?? process.env.PI_CACHE_RETENTION) ===
    "long"
      ? "long"
      : "short");

  // As in pi-ai: the API takes no temperature while the model thinks, and
  // some models take none at all.
  const thinkingOff = !model.reasoning || thinking?.type === "disabled";
  const temperature =
    thinkingOff &&
    compat?.supportsMidConvoEffort !== true &&
    compat?.supportsTemperature !== false
      ? options?.temperature
      : undefined;
  const body = {
    ...(temperature !== undefined ? { temperature } : {}),
    ...(options?.toolChoice
      ? { tool_choice: { type: options.toolChoice } }
      : {}),
  };

  const env: Record<string, string | undefined> = { ...process.env };
  if (env.CLAUDECODE) for (const name of PARENT_SESSION_VARS) delete env[name];
  Object.assign(env, options?.env, CHILD_ENV, {
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: maxTokens > 0 ? String(maxTokens) : UNSET,
    CLAUDE_CODE_MAX_CONTEXT_TOKENS:
      model.contextWindow > 0 ? String(model.contextWindow) : UNSET,
    // pi retries a failed call itself, where the user sees it. Claude Code
    // would make up to ten attempts over several minutes and say nothing.
    CLAUDE_CODE_MAX_RETRIES: String(options?.maxRetries ?? 0),
    API_TIMEOUT_MS:
      options?.timeoutMs !== undefined ? String(options.timeoutMs) : UNSET,
    DISABLE_PROMPT_CACHING: retention === "none" ? "1" : UNSET,
    CLAUDE_CODE_EXTRA_BODY: Object.keys(body).length
      ? JSON.stringify(body)
      : UNSET,
    // Claude Code names this shell in the environment it adds to the first
    // message. It takes only a bash or zsh path, and detects its own otherwise.
    CLAUDE_CODE_SHELL:
      bashToolShell && /bash|zsh/.test(bashToolShell) ? bashToolShell : UNSET,
    // Without these, Claude Code answers a prompt sent after a tool result by
    // first inventing an assistant reply to put between them.
    CLAUDE_CODE_RESUME_INTERRUPTED_TURN: resume ? "1" : UNSET,
    CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: resume ? "0" : "1",
    CLAUDE_CODE_RESUME_PROMPT: resume?.text || UNSET,
  });
  for (const [name, value] of Object.entries(env))
    if (value === UNSET) delete env[name];

  return {
    cwd,
    env,
    model: model.id,

    // Not recorded with the session: Claude Code would go on sending the
    // prompt and the tool descriptions of the session's first request, whatever
    // pi sends later.
    systemPrompt: { type: "custom", prompt: systemPrompt, snapshot: false },

    tools: [],
    settingSources: [],
    strictMcpConfig: true,
    permissionMode: "bypassPermissions",
    settings: {
      includeGitInstructions: false,
      disableAllHooks: true,
      attribution: { commit: "", pr: "" },
      outputStyle: "default",
      enabledPlugins: Object.fromEntries(
        BUILTIN_PLUGINS.map((plugin) => [plugin, false]),
      ),
      crossSessionInbound: "refuse",
      switchModelsOnFlag: false,
      ...(retention === "none"
        ? {}
        : { promptCacheTtl: retention === "long" ? "1h" : "5m" }),
    },

    extraArgs: { "disable-slash-commands": null },
    verbatimPrompts: true,

    includePartialMessages: true,
    stderr,

    ...(effort ? { effort } : {}),
    ...(thinking ? { thinking } : {}),
  };
}

const FAMILIES = ["fable", "opus", "sonnet", "haiku"];

function rank(id: string): [number, number, number] {
  const [, family = "", major, minor] = id.split("-");
  const order = FAMILIES.indexOf(family);
  return [
    order === -1 ? FAMILIES.length : order,
    -(Number(major) || 0),
    -(Number(minor) || 0),
  ];
}

/** Cost is at API prices, though the subscription pays. */
export function models() {
  return getModels("anthropic")
    .filter(({ id }) => !/-20\d{6}$/.test(id)) // dated aliases
    .sort((a, b) => {
      const [x, y] = [rank(a.id), rank(b.id)];
      return (
        x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || a.id.localeCompare(b.id)
      );
    })
    .map((model) => ({
      id: model.id,
      name: model.name,
      reasoning: model.reasoning,
      input: model.input,
      // The 4.6 models get their 1M window only on plans and settings this
      // provider does not ask for.
      contextWindow: model.id.endsWith("-4-6")
        ? Math.min(model.contextWindow, 200_000)
        : model.contextWindow,
      maxTokens: model.maxTokens,
      thinkingLevelMap: model.thinkingLevelMap,
      cost: model.cost,
      // pi keeps the cache warm by repeating a request with one output token.
      // That leaves the request as it was only where thinking is adaptive: a
      // thinking budget follows the output cap.
      ...(model.compat?.forceAdaptiveThinking
        ? { promptCache: model.promptCache }
        : {}),
    }));
}
