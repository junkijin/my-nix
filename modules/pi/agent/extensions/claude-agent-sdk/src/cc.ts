import type * as cc from "@anthropic-ai/claude-agent-sdk";
import type * as ai from "@earendil-works/pi-ai";
import {
  anthropicMessagesApi,
  getModels,
  normalizeContext,
} from "@earendil-works/pi-ai/compat";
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

/** Set where pi was started, these could change the request or have something
 *  other than the subscription pay for it. */
const CLAUDE_CODE_VARS =
  /^(ANTHROPIC_|CLAUDE|(DISABLE|ENABLE|FORCE)_PROMPT_CACHING|DISABLE_INTERLEAVED_THINKING$|MAX_THINKING_TOKENS$|TRACEPARENT$)/;
const LOGIN_AND_NETWORK_VARS = new Set([
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_CERT_STORE",
  "CLAUDE_CODE_CLIENT_CERT",
  "CLAUDE_CODE_CLIENT_KEY",
  "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
  "CLAUDE_CODE_PROXY_RESOLVES_HOSTS",
]);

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

type Effort = { output_config?: { effort?: string } };

/** The part of an Anthropic API request that Claude Code can be told. */
export interface ApiRequest extends Effort {
  max_tokens: number;
  messages: Effort[];
  thinking?:
    | { type: "adaptive"; display: "summarized" }
    | { type: "enabled"; budget_tokens: number; display: "summarized" }
    | { type: "disabled" };
  tools?: {
    name: string;
    description: string;
    input_schema: { type: "object" };
  }[];
}

const anthropic = anthropicMessagesApi();

/** The request pi-ai itself would send for this call. It is built, not sent. */
export async function piAiRequest(
  model: ai.Model<ai.Api>,
  context: Required<Pick<ai.Context, "systemPrompt" | "tools" | "messages">>,
  options: ai.SimpleStreamOptions | undefined,
): Promise<ApiRequest> {
  const { id, contextWindow, maxTokens } = model;
  const known = getModels("anthropic").find((known) => known.id === id);
  if (!known) throw new Error(`Unknown model: ${id}`);
  // Claude Code cannot be told of tool changes in place or of strict tools.
  const compat = { ...known.compat, supportsMidConvoToolChanges: false };
  const tools = context.tools.map(({ name, description, parameters }) => ({
    name,
    description,
    parameters,
  }));
  let request: ApiRequest | undefined;
  const { errorMessage } = await anthropic
    .streamSimple(
      { ...known, contextWindow, maxTokens, compat },
      normalizeContext({ ...context, tools }),
      {
        ...options,
        apiKey: "not-used",
        telemetry: undefined,
        onPayload: (payload) => {
          request = payload as ApiRequest;
          throw new Error("Not to be sent");
        },
      },
    )
    .result();
  if (!request) throw new Error(errorMessage);
  return request;
}

export function queryOptions(
  model: ai.Model<ai.Api>,
  options: ai.SimpleStreamOptions | undefined,
  request: ApiRequest,
  { systemPrompt, cwd, stderr }: QuerySetup,
): cc.Options {
  const { max_tokens: maxTokens } = request;
  // For some models pi-ai sets the effort in the last message.
  const { effort } =
    request.messages.at(-1)?.output_config ?? request.output_config ?? {};
  const thinking: cc.ThinkingConfig | undefined =
    request.thinking?.type === "enabled"
      ? {
          type: "enabled",
          budgetTokens: request.thinking.budget_tokens,
          display: request.thinking.display,
        }
      : request.thinking?.type === "adaptive"
        ? { type: "adaptive", display: request.thinking.display }
        : request.thinking;

  const longCache =
    (options?.env?.PI_CACHE_RETENTION ?? process.env.PI_CACHE_RETENTION) ===
    "long";
  const retention = options?.cacheRetention || (longCache ? "long" : "short");

  const heldBack = Math.min(maxTokens, MAX_OUTPUT_RESERVE) + BLOCKING_MARGIN;

  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of Object.keys(env))
    if (CLAUDE_CODE_VARS.test(name) && !LOGIN_AND_NETWORK_VARS.has(name))
      delete env[name];
  Object.assign(env, options?.env, CHILD_ENV, {
    // Left alone, Claude Code sends an effort of its own.
    CLAUDE_CODE_EFFORT_LEVEL: effort ?? "unset",
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(maxTokens),
    CLAUDE_CODE_MAX_CONTEXT_TOKENS:
      model.contextWindow > 0 ? String(model.contextWindow + heldBack) : "",
    CLAUDE_CODE_MAX_RETRIES: String(options?.maxRetries ?? 0),
    API_TIMEOUT_MS: String(options?.timeoutMs ?? ""),
    DISABLE_PROMPT_CACHING: retention === "none" ? "1" : "",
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
