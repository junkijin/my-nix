// What Claude Code is told, so that it sends the request pi asked for.
import type * as cc from "@anthropic-ai/claude-agent-sdk";
import type * as ai from "@earendil-works/pi-ai";
import { getModels } from "@earendil-works/pi-ai/compat";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const CHILD_ENV: Record<string, string> = {
  ENABLE_CLAUDEAI_MCP_SERVERS: "0",
  CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1",
  CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
  DISABLE_AUTO_COMPACT: "1",
  // With compaction off altogether, the context window is the one named in
  // CLAUDE_CODE_MAX_CONTEXT_TOKENS, which is worked out from pi's.
  DISABLE_COMPACT: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_FEATURE_FLAGS: "1",
  CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: "1",
  CLAUDE_CODE_DISABLE_MODEL_ACCESS_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_RETRY: "1", // not documented
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_ULTRATHINK: "1",
  CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: "1",
  CLAUDE_CODE_SILENT_TURN_REMINDER: "0", // not documented
  CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
  CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO: "1", // not documented
  CLAUDE_CODE_DISABLE_CURRENT_DATE: "1", // not documented
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "16384",
  MAX_MCP_OUTPUT_TOKENS: "200000",
  // Features pi has no use for. Most of them do nothing without Claude Code's
  // own tools; this keeps it so.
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

/** Left by a Claude Code that pi runs inside. */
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
/** pi-ai's own, which it does not export to extensions. */
const DEFAULT_BUDGETS = { minimal: 1024, low: 2048, medium: 8192, high: 16384 };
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
  resume?: string;
}

export const compatOf = (model: ai.Model<ai.Api>) =>
  getModels("anthropic").find(({ id }) => id === model.id)?.compat;

/** `resume` is the text a resumed turn starts with, if it is resumed. */
export function queryOptions(
  model: ai.Model<ai.Api>,
  options: ai.SimpleStreamOptions | undefined,
  { systemPrompt, cwd, stderr, resume }: QuerySetup,
): cc.Options {
  // As pi-ai works them out for Anthropic's API. Left alone, Claude Code picks
  // a cap of its own and gives a model that thinks to a budget its largest
  // budget at every level. pi sends no level when thinking is off; Claude Code
  // would think anyway. When it is on, the summary has to be asked for, or
  // thinking arrives empty.
  const compat = compatOf(model);
  const level = options?.reasoning;
  const mapped = level && model.thinkingLevelMap?.[level];
  const wanted =
    level && mapped === undefined ? (DEFAULT_EFFORT[level] ?? level) : mapped;
  const effort = EFFORTS.find((effort) => effort === wanted);
  const cap =
    options?.maxTokens && Math.min(options.maxTokens, model.maxTokens);
  let maxTokens = cap ?? model.maxTokens;
  let thinking: cc.ThinkingConfig | undefined;
  if (level && model.reasoning && compat && !compat.forceAdaptiveThinking) {
    const budgets = { ...DEFAULT_BUDGETS, ...options?.thinkingBudgets };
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

  // As in pi-ai: the API takes no temperature while the model thinks, and
  // some models take none at all.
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

  // Added to the window, so that Claude Code refuses nothing short of pi's own
  // and pi reaches its threshold for compaction first.
  const heldBack =
    Math.min(maxTokens > 0 ? maxTokens : Infinity, MAX_OUTPUT_RESERVE) +
    BLOCKING_MARGIN;

  const env: Record<string, string | undefined> = { ...process.env };
  if (env.CLAUDECODE) for (const name of PARENT_SESSION_VARS) delete env[name];
  Object.assign(env, options?.env, CHILD_ENV, {
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: maxTokens > 0 ? String(maxTokens) : "",
    CLAUDE_CODE_MAX_CONTEXT_TOKENS:
      model.contextWindow > 0 ? String(model.contextWindow + heldBack) : "",
    // pi retries a failed call itself, where the user sees it. Claude Code
    // would make up to ten attempts over several minutes and say nothing.
    CLAUDE_CODE_MAX_RETRIES: String(options?.maxRetries ?? 0),
    API_TIMEOUT_MS: String(options?.timeoutMs ?? ""),
    DISABLE_PROMPT_CACHING: retention === "none" ? "1" : "",
    CLAUDE_CODE_EXTRA_BODY: Object.keys(body).length
      ? JSON.stringify(body)
      : "",
    // Without these, Claude Code answers a prompt sent after a tool result by
    // first inventing an assistant reply to put between them.
    CLAUDE_CODE_RESUME_INTERRUPTED_TURN: resume === undefined ? "" : "1",
    CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS:
      resume === undefined ? "1" : "0",
    CLAUDE_CODE_RESUME_PROMPT: resume,
  });
  for (const [name, value] of Object.entries(env)) if (!value) delete env[name];

  // Their hook modules see every prompt and tool call; disableAllHooks does
  // not reach them.
  const plugins = ["agents-md", "privacy", "plugin-authoring"];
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

/** A config directory for one query, to be deleted after it. The SDK copies it
 *  for a query that resumes from a session store. The global config is needed
 *  for the device and account IDs that requests carry. Without the email
 *  address in it, Claude Code does not tell the model that address, which no
 *  setting turns off. The login stays where it is: Claude Code would otherwise
 *  look for one of this directory. */
export async function temporaryConfig(env: cc.Options["env"] = {}) {
  const { CLAUDE_CONFIG_DIR: own, CLAUDE_SECURESTORAGE_CONFIG_DIR: login } =
    env;
  const dir = await mkdtemp(join(tmpdir(), "pi-claude-"));
  const globalConfig = join(own ?? homedir(), ".claude.json");
  if (existsSync(globalConfig)) {
    const config = JSON.parse(await readFile(globalConfig, "utf8"));
    delete config.oauthAccount?.emailAddress;
    await writeFile(join(dir, ".claude.json"), JSON.stringify(config));
  }
  return {
    ...env,
    CLAUDE_CONFIG_DIR: dir,
    CLAUDE_SECURESTORAGE_CONFIG_DIR: login ?? own ?? "",
  };
}

/** Family, then newest first. */
const rank = (id: string) => {
  const [, family = "", major, minor] = id.split("-");
  const order = ["fable", "opus", "sonnet", "haiku", family].indexOf(family);
  return [order, -Number(major) || 0, -Number(minor) || 0];
};

/** Cost is at API prices, though the subscription pays. */
export const models = () =>
  getModels("anthropic")
    .filter(({ id }) => !/-20\d{6}$/.test(id)) // dated aliases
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
      // pi keeps the cache warm by repeating a request with one output token.
      // That leaves the request as it was only where thinking is adaptive: a
      // thinking budget follows the output cap.
      ...(model.compat?.forceAdaptiveThinking && {
        promptCache: model.promptCache,
      }),
    }));
