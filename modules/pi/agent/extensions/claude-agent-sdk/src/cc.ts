// How Claude Code is started: its environment, its options, the models it
// serves and how what pi asks of a request maps onto its settings.
//
// The aim throughout is that the model hears from pi and nothing else, and that
// a request is the one pi asked for. Claude Code's own tools, settings files,
// hooks, plugins, memory and context files are all off, and it does not retry,
// change the model or judge the context window for itself.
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

const CHILD_ENV: Record<string, string> = {
  // pi serves its own tools, under their own names, and owns compaction.
  ENABLE_CLAUDEAI_MCP_SERVERS: "0",
  CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1",
  CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
  DISABLE_AUTO_COMPACT: "1",
  // With compaction off altogether, the context window is the one named in
  // CLAUDE_CODE_MAX_CONTEXT_TOKENS, which is pi's (see requestEnv).
  DISABLE_COMPACT: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  // Not the feature flags the user's own Claude Code last fetched.
  CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "1",
  // The model pi chose answers once, or the call fails and pi decides what to
  // do. Claude Code would otherwise swap a model id it considers retired, add
  // a message of its own after a refusal and ask again, and repeat a failed
  // stream as one request without streaming.
  // REFUSAL_RETRY is not documented.
  CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_RETRY: "1",
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
  // Tool arguments arrive as the model writes them, as pi shows them.
  CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: "1",
  // Nothing Claude Code would add to the conversation on its own.
  // SILENT_TURN_REMINDER is not documented.
  CLAUDE_CODE_SILENT_TURN_REMINDER: "0",
  CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  // pi's tool descriptions and results arrive whole.
  CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "16384",
  MAX_MCP_OUTPUT_TOKENS: "200000",
};

/** Set by a Claude Code that is running pi; they describe that session, not ours. */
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

/** How a session that ends at a tool result is continued. Claude Code treats it
 *  as an interrupted turn and resumes it with one line of text, which is the
 *  user's message when there is one. Without this it answers a prompt sent after
 *  a tool result by first inventing an assistant reply to put between them.
 *  The text is read as typed input, though: one that begins with a slash is
 *  taken for a command and not sent (see `isSlashText`). */
export function resumeEnv(text: string | undefined): Record<string, string> {
  return {
    CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1",
    CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: "0",
    ...(text ? { CLAUDE_CODE_RESUME_PROMPT: text } : {}),
  };
}

/** Whether Claude Code would look for a command in `text` where it reads typed
 *  input. It answers "/name isn't available" itself for each name it knows,
 *  with or without `--disable-slash-commands`; only a prompt sent as a message
 *  is exempt (`verbatimPrompts`). */
export const isSlashText = (text: string) => text.trimStart().startsWith("/");

const NO_RESUME_ENV: Record<string, string> = {
  CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "",
  CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: "1",
  CLAUDE_CODE_RESUME_PROMPT: "",
};

/** pi's environment, then the request's own (a stored credential's `env`; an
 *  empty value removes a variable), then ours, which always holds. */
function childEnv(
  request: Record<string, string> = {},
  asked: Record<string, string>,
  resume: Record<string, string> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  if (env.CLAUDECODE) for (const name of PARENT_SESSION_VARS) delete env[name];
  Object.assign(env, request, CHILD_ENV, asked, NO_RESUME_ENV, resume);
  for (const [name, value] of Object.entries(env))
    if (value === "") delete env[name];
  return env;
}

/** Claude Code describes its own Bash tool's shell in the environment it adds
 *  to the first message. Its tools are off here; pi's bash runs the commands, so
 *  that shell is named instead. Claude Code takes only a bash or zsh path; for
 *  any other shell the variable is removed and Claude Code detects its own. */
function shellEnv(toolShell: string | undefined): Record<string, string> {
  const usable = toolShell && /bash|zsh/.test(toolShell) ? toolShell : "";
  return { CLAUDE_CODE_SHELL: usable };
}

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

/** pi's thinking level as a Claude Code effort. The model's own map wins; a
 *  level it marks unsupported sends nothing and Claude Code uses its default. */
function effortFor(
  model: Model<Api>,
  level: ThinkingLevel | undefined,
): EffortLevel | undefined {
  if (!level) return undefined;
  const mapped = model.thinkingLevelMap?.[level];
  if (mapped === undefined) return DEFAULT_EFFORT[level];
  return EFFORTS.find((effort) => effort === mapped);
}

/** What pi-ai's catalog says of the model beyond what a provider registers. */
const compatOf = (model: Model<Api>) =>
  getModels("anthropic").find(({ id }) => id === model.id)?.compat;
type Compat = ReturnType<typeof compatOf>;

/** The price of `responseModel` when it answered in `model`'s place, as pi-ai prices such an answer. */
export const fallbackCost = (model: Model<Api>, responseModel: string) =>
  compatOf(model)?.allowedFallbackModels?.find(
    (fallback) =>
      fallback.provider === "anthropic" && fallback.model === responseModel,
  )?.cost;

/** pi-ai's own, which it does not export to extensions. */
const DEFAULT_BUDGETS = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
} satisfies Required<ThinkingBudgets>;
const MIN_ANSWER_TOKENS = 1024;

/** The output cap and, for a model that thinks to a budget and not to an
 *  effort, the budget for pi's level: both as pi-ai works them out for
 *  Anthropic's API. Left alone, Claude Code picks a cap of its own and gives
 *  such a model its largest budget at every level. */
function outputLimits(
  model: Model<Api>,
  compat: Compat,
  options: SimpleStreamOptions | undefined,
): { maxTokens: number; budget?: number } {
  const cap =
    options?.maxTokens === undefined
      ? undefined
      : Math.min(options.maxTokens, model.maxTokens);
  const level = options?.reasoning;
  const budgeted = compat !== undefined && compat.forceAdaptiveThinking !== true;
  if (!level || !model.reasoning || !budgeted)
    return { maxTokens: cap ?? model.maxTokens };
  const asked = { ...DEFAULT_BUDGETS, ...options.thinkingBudgets }[
    level === "xhigh" || level === "max" ? "high" : level
  ];
  const maxTokens =
    cap === undefined ? model.maxTokens : Math.min(cap + asked, model.maxTokens);
  return {
    maxTokens,
    budget: Math.min(asked, Math.max(0, maxTokens - MIN_ANSWER_TOKENS)),
  };
}

/** pi sends no level when thinking is off; Claude Code would think anyway.
 *  When it is on, the summary has to be asked for, or thinking arrives empty. */
function thinkingFor(
  model: Model<Api>,
  level: ThinkingLevel | undefined,
  effort: EffortLevel | undefined,
  budget: number | undefined,
): ThinkingConfig | undefined {
  if (budget !== undefined)
    return { type: "enabled", budgetTokens: budget, display: "summarized" };
  if (effort) return { type: "adaptive", display: "summarized" };
  if (level || !model.reasoning || model.thinkingLevelMap?.off === null)
    return undefined;
  return { type: "disabled" };
}

type CacheRetention = NonNullable<SimpleStreamOptions["cacheRetention"]>;

/** As pi-ai's providers read it: what the call says, else PI_CACHE_RETENTION, else short. */
function cacheRetentionFor(
  options: SimpleStreamOptions | undefined,
): CacheRetention {
  if (options?.cacheRetention) return options.cacheRetention;
  const fromEnv =
    options?.env?.PI_CACHE_RETENTION ?? process.env.PI_CACHE_RETENTION;
  return fromEnv === "long" ? "long" : "short";
}

/** What pi asked of this request that Claude Code takes from its environment.
 *  An empty value removes a variable, so that one pi's own environment happens
 *  to carry does not stand in for a request that did not ask. */
function requestEnv(
  model: Model<Api>,
  compat: Compat,
  options: SimpleStreamOptions | undefined,
  maxTokens: number,
  thinking: ThinkingConfig | undefined,
): Record<string, string> {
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
    ...(options?.toolChoice ? { tool_choice: { type: options.toolChoice } } : {}),
  };
  return {
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: maxTokens > 0 ? String(maxTokens) : "",
    CLAUDE_CODE_MAX_CONTEXT_TOKENS:
      model.contextWindow > 0 ? String(model.contextWindow) : "",
    // pi retries a failed call itself, where the user sees it. Claude Code
    // would make up to ten attempts over several minutes and say nothing.
    CLAUDE_CODE_MAX_RETRIES: String(options?.maxRetries ?? 0),
    // The same timeout pi-ai gives Anthropic's client.
    API_TIMEOUT_MS:
      options?.timeoutMs !== undefined ? String(options.timeoutMs) : "",
    DISABLE_PROMPT_CACHING: cacheRetentionFor(options) === "none" ? "1" : "",
    CLAUDE_CODE_EXTRA_BODY: Object.keys(body).length ? JSON.stringify(body) : "",
  };
}

/** Claude Code's built-in plugins. Their hook modules see every prompt and tool call; disableAllHooks does not reach them. */
const BUILTIN_PLUGINS = [
  "cc-plugin-agents-md@builtin",
  "cc-plugin-privacy@builtin",
  "cc-plugin-plugin-authoring@builtin",
];

export interface QuerySetup {
  cwd: string;
  model: Model<Api>;
  systemPrompt: string | undefined;
  /** What pi asked of the call. */
  options: SimpleStreamOptions | undefined;
  /** From resumeEnv, when the session ends at a tool result. */
  resume?: Record<string, string>;
  /** The shell pi's bash tool uses. */
  toolShell: string | undefined;
  stderr: (data: string) => void;
}

export function baseQueryOptions({
  cwd,
  model,
  systemPrompt,
  options,
  resume,
  toolShell,
  stderr,
}: QuerySetup): Options {
  const compat = compatOf(model);
  const effort = effortFor(model, options?.reasoning);
  const { maxTokens, budget } = outputLimits(model, compat, options);
  const thinking = thinkingFor(model, options?.reasoning, effort, budget);
  const cacheRetention = cacheRetentionFor(options);
  return {
    cwd,
    env: childEnv(
      options?.env,
      {
        ...requestEnv(model, compat, options, maxTokens, thinking),
        ...shellEnv(toolShell),
      },
      resume,
    ),
    model: model.id,
    // Not recorded with the session: Claude Code would go on sending the
    // prompt and the tool descriptions of the session's first request, whatever
    // pi sends later.
    systemPrompt: { type: "custom", prompt: systemPrompt ?? "", snapshot: false },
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
      // The user's other Claude Code sessions can address this one; a message
      // from one of them would be a turn pi never saw.
      crossSessionInbound: "refuse",
      switchModelsOnFlag: false,
      ...(cacheRetention === "none"
        ? {}
        : { promptCacheTtl: cacheRetention === "long" ? "1h" : "5m" }),
    },
    // A prompt is the user's text as written: a leading slash is not a Claude
    // Code command and an @path is not a file to attach.
    extraArgs: { "disable-slash-commands": null },
    verbatimPrompts: true,
    includePartialMessages: true,
    stderr,
    ...(effort ? { effort } : {}),
    ...(thinking ? { thinking } : {}),
  };
}

const FAMILIES = ["fable", "opus", "sonnet", "haiku"];

const isDatedAlias = (id: string) => /-20\d{6}$/.test(id);

/** The 4.6 models get their 1M window only on plans and settings this provider does not ask for. */
const contextWindowFor = (id: string, contextWindow: number) =>
  id.endsWith("-4-6") ? Math.min(contextWindow, 200_000) : contextWindow;

/** pi-ai's Claude catalog, newest first. Cost is at API prices, though the subscription pays. */
export function models() {
  const rank = (id: string): [number, number, number] => {
    const [, family = "", major, minor] = id.split("-");
    const order = FAMILIES.indexOf(family);
    return [
      order === -1 ? FAMILIES.length : order,
      -(Number(major) || 0),
      -(Number(minor) || 0),
    ];
  };
  return getModels("anthropic")
    .filter((model) => !isDatedAlias(model.id))
    .sort((a, b) => {
      const [x, y] = [rank(a.id), rank(b.id)];
      return (
        x[0] - y[0] || x[1] - y[1] || x[2] - y[2] || a.id.localeCompare(b.id)
      );
    })
    .map(
      ({
        id,
        name,
        reasoning,
        input,
        contextWindow,
        maxTokens,
        thinkingLevelMap,
        cost,
        promptCache,
        compat,
      }) => ({
        id,
        name,
        reasoning,
        input,
        contextWindow: contextWindowFor(id, contextWindow),
        maxTokens,
        thinkingLevelMap,
        cost,
        // What lets pi keep the cache warm. Its refresh repeats a request with
        // one output token, which leaves the request as it was only where
        // thinking is adaptive: a thinking budget follows the output cap (see
        // outputLimits), and a changed budget misses the cache.
        ...(compat?.forceAdaptiveThinking ? { promptCache } : {}),
      }),
    );
}
