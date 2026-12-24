import type * as cc from "@anthropic-ai/claude-agent-sdk";
import type * as ai from "@earendil-works/pi-ai";
import { getModels } from "@earendil-works/pi-ai/compat";
import { existsSync } from "node:fs";
import { copyFile, mkdtemp } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const UNDOCUMENTED_CHILD_ENV: Record<string, string> = {
  CLAUDE_CODE_DISABLE_REFUSAL_RETRY: "1",
  CLAUDE_CODE_SILENT_TURN_REMINDER: "0",
  CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO: "1",
  CLAUDE_CODE_DISABLE_CURRENT_DATE: "1",
};

const CHILD_ENV: Record<string, string> = {
  ...UNDOCUMENTED_CHILD_ENV,
  ENABLE_CLAUDEAI_MCP_SERVERS: "0",
  CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1",
  CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
  DISABLE_AUTO_COMPACT: "1",
  // With this, the context window is the one in CLAUDE_CODE_MAX_CONTEXT_TOKENS.
  DISABLE_COMPACT: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "1",
  CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: "1",
  CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_ULTRATHINK: "1",
  CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: "1",
  CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "16384",
  CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1",
  CLAUDE_CODE_DISABLE_AGENT_VIEW: "1",
  CLAUDE_CODE_DISABLE_ARTIFACT: "1",
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
  CLAUDE_CODE_DISABLE_CRON: "1",
  CLAUDE_CODE_DISABLE_FAST_MODE: "1",
  CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: "1",
  CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
  CLAUDE_CODE_DISABLE_POLICY_SKILLS: "1",
  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
  CLAUDE_CODE_DISABLE_WORKFLOWS: "1",
  ENABLE_TOOL_SEARCH: "false",
};

const PARENT_SESSION_VARS = `CLAUDECODE CLAUDE_CODE_CHILD_SESSION
  CLAUDE_CODE_SESSION_ID CLAUDE_CODE_SESSION_ATTENDED CLAUDE_PID CLAUDE_EFFORT
  TRACEPARENT CLAUDE_CODE_INVOKED_SKILLS CLAUDE_ENV_FILE CLAUDE_CODE_ENTRYPOINT
  CLAUDE_AGENT_SDK_VERSION CLAUDE_CODE_EXECPATH CLAUDE_CODE_SSE_PORT
  CLAUDE_CODE_MESSAGING_SOCKET CLAUDE_CODE_MESSAGING_TOKEN`.split(/\s+/);

const EFFORTS: cc.EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
const DEFAULT_EFFORT: Partial<Record<ai.ThinkingLevel, string>> = {
  minimal: "low",
  xhigh: "max",
};
const PI_AI_DEFAULT_BUDGETS = {
  minimal: 1024,
  low: 2048,
  medium: 8192,
  high: 16384,
};
const MIN_ANSWER_TOKENS = 1024;
/** Claude Code refuses a request by itself ("Prompt is too long") once the
 *  context comes within its output cap, counted up to the first of these, and
 *  the second of the window it is told. Not documented (Claude Code 2.1.354). */
const MAX_OUTPUT_RESERVE = 20_000;
const BLOCKING_MARGIN = 3000;

interface QuerySetup {
  systemPrompt: string;
  cwd: string;
  stderr: (data: string) => void;
}

const compatOf = (model: ai.Model<ai.Api>) =>
  getModels("anthropic").find(({ id }) => id === model.id)?.compat;

export function queryOptions(
  model: ai.Model<ai.Api>,
  options: ai.SimpleStreamOptions | undefined,
  { systemPrompt, cwd, stderr }: QuerySetup,
): cc.Options {
  const compat = compatOf(model);
  const level = options?.reasoning;
  const mapped = level && model.thinkingLevelMap?.[level];
  const wanted =
    level && mapped === undefined ? (DEFAULT_EFFORT[level] ?? level) : mapped;
  const effort = EFFORTS.find((effort) => effort === wanted);
  const cap =
    options?.maxTokens && Math.min(options.maxTokens, model.maxTokens);
  let maxTokens = cap ?? model.maxTokens;
  // Without `display`, thinking arrives empty.
  let thinking: cc.ThinkingConfig | undefined;
  if (level && model.reasoning && compat && !compat.forceAdaptiveThinking) {
    const budgets = { ...PI_AI_DEFAULT_BUDGETS, ...options?.thinkingBudgets };
    const asked =
      budgets[level === "xhigh" || level === "max" ? "high" : level];
    maxTokens = Math.min((cap ?? Infinity) + asked, model.maxTokens);
    const room = Math.max(0, maxTokens - MIN_ANSWER_TOKENS);
    const budgetTokens = Math.min(asked, room);
    thinking = { type: "enabled", budgetTokens, display: "summarized" };
  } else if (effort) thinking = { type: "adaptive", display: "summarized" };
  else if (!level && model.reasoning && model.thinkingLevelMap?.off !== null)
    thinking = { type: "disabled" };

  const longCache =
    (options?.env?.PI_CACHE_RETENTION ?? process.env.PI_CACHE_RETENTION) ===
    "long";
  const retention = options?.cacheRetention || (longCache ? "long" : "short");

  const thinkingOff = !model.reasoning || thinking?.type === "disabled";
  const temperature =
    thinkingOff &&
    !compat?.supportsMidConvoEffort &&
    compat?.supportsTemperature !== false
      ? options?.temperature
      : undefined;
  const body = {
    ...(temperature !== undefined && { temperature }),
    ...(options?.toolChoice && { tool_choice: { type: options.toolChoice } }),
  };

  const heldBack =
    Math.min(maxTokens > 0 ? maxTokens : Infinity, MAX_OUTPUT_RESERVE) +
    BLOCKING_MARGIN;

  const env: Record<string, string | undefined> = { ...process.env };
  if (env.CLAUDECODE) for (const name of PARENT_SESSION_VARS) delete env[name];
  Object.assign(env, options?.env, CHILD_ENV, {
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: maxTokens > 0 ? String(maxTokens) : "",
    CLAUDE_CODE_MAX_CONTEXT_TOKENS:
      model.contextWindow > 0 ? String(model.contextWindow + heldBack) : "",
    CLAUDE_CODE_MAX_RETRIES: String(options?.maxRetries ?? 0),
    API_TIMEOUT_MS: String(options?.timeoutMs ?? ""),
    DISABLE_PROMPT_CACHING: retention === "none" ? "1" : "",
    CLAUDE_CODE_EXTRA_BODY: Object.keys(body).length
      ? JSON.stringify(body)
      : "",
  });
  for (const [name, value] of Object.entries(env)) if (!value) delete env[name];

  // disableAllHooks does not reach the hooks of these.
  const plugins = ["agents-md", "privacy", "plugin-authoring"];
  return {
    cwd,
    env,
    model: model.id,
    // With a snapshot, Claude Code keeps sending the prompt and the tool
    // descriptions of the session's first request.
    systemPrompt: { type: "custom", prompt: systemPrompt, snapshot: false },
    tools: [],
    settingSources: [],
    strictMcpConfig: true,
    permissionMode: "bypassPermissions",
    settings: {
      includeGitInstructions: false,
      disableAllHooks: true,
      disableAutoMode: "disable",
      attribution: { commit: "", pr: "" },
      outputStyle: "default",
      enabledPlugins: Object.fromEntries(
        plugins.map((name) => [`cc-plugin-${name}@builtin`, false]),
      ),
      crossSessionInbound: "refuse",
      switchModelsOnFlag: false,
      ...(retention !== "none" && {
        promptCacheTtl: retention === "long" ? "1h" : "5m",
      }),
    },
    extraArgs: { "disable-slash-commands": null },
    verbatimPrompts: true,
    includePartialMessages: true,
    stderr,
    ...(effort && { effort }),
    ...(thinking && { thinking }),
  };
}

export async function temporaryConfig(env: cc.Options["env"] = {}) {
  const { CLAUDE_CONFIG_DIR: own, CLAUDE_SECURESTORAGE_CONFIG_DIR: login } =
    env;
  const dir = await mkdtemp(join(tmpdir(), "pi-claude-"));
  const globalConfig = join(own ?? homedir(), ".claude.json");
  // It holds the device ID that requests carry.
  if (existsSync(globalConfig))
    await copyFile(globalConfig, join(dir, ".claude.json"));
  return {
    ...env,
    CLAUDE_CONFIG_DIR: dir,
    // Claude Code would otherwise look for a login of the new directory.
    CLAUDE_SECURESTORAGE_CONFIG_DIR: login ?? own ?? "",
  };
}

const rank = (id: string) => {
  const [, family = "", major, minor] = id.split("-");
  const order = ["fable", "opus", "sonnet", "haiku", family].indexOf(family);
  return [order, -Number(major) || 0, -Number(minor) || 0];
};

const DATED_ALIAS = /-20\d{6}$/;

export const models = () =>
  getModels("anthropic")
    .filter(({ id }) => !DATED_ALIAS.test(id))
    .sort((a, b) => {
      const [x, y] = [rank(a.id), rank(b.id)];
      return (
        x.map((v, i) => v - y[i]!).find(Boolean) ?? a.id.localeCompare(b.id)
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
      // pi keeps the cache warm by repeating a request with one output token,
      // which would change a thinking budget.
      ...(model.compat?.forceAdaptiveThinking && {
        promptCache: model.promptCache,
      }),
    }));
