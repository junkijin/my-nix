import type * as cc from "@anthropic-ai/claude-agent-sdk";
import type { StreamOptions } from "@earendil-works/pi-ai";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Message, Recorded } from "./conversation.ts";

interface CacheMark {
  cache_control?: { ttl?: "5m" | "1h" } | null;
}

/** What pi-ai sends to the Messages API. */
export interface ApiRequest {
  model: string;
  max_tokens: number;
  /** pi-ai sets the effort in an empty system message at the end. */
  messages: (Message | { role: "system"; content: []; output_config?: Effort })[];
  system?: string | ({ text: string } & CacheMark)[];
  tools?: ({ name: string; description?: string; input_schema?: object } & CacheMark)[];
  thinking?: {
    type: "adaptive" | "enabled" | "disabled";
    budget_tokens?: number;
    display?: "summarized" | "omitted";
  };
  output_config?: Effort;
  metadata?: { user_id?: string | null };
  stream?: boolean;
}

interface Effort {
  effort?: string;
}

/** What Claude Code would do besides passing a request on. All of it is off, here
 *  or by the mod. */
const SWITCHES: Record<string, string> = {
  // Adding to the prompt.
  // The first two are not documented. The mod does the same, where it runs.
  CLAUDE_CODE_DISABLE_CURRENT_DATE: "1",
  CLAUDE_CODE_DISABLE_ENVIRONMENT_INFO: "1",
  // Without this it also tells the model of the budget in `queryOptions`.
  CLAUDE_CODE_DISABLE_ATTACHMENTS: "1",
  CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1",
  CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS: "1",
  // Changing the tools.
  CLAUDE_AGENT_SDK_MCP_NO_PREFIX: "1",
  CLAUDE_AGENT_SDK_DISABLE_BUILTIN_AGENTS: "1",
  CLAUDE_CODE_MAX_MCP_DESCRIPTION_LENGTH: "1000000",
  ENABLE_CLAUDEAI_MCP_SERVERS: "false",
  ENABLE_TOOL_SEARCH: "false",
  // Shortening the conversation, or refusing it before the API does.
  CLAUDE_CODE_MAX_CONTEXT_TOKENS: "100000000",
  DISABLE_COMPACT: "1",
  // Asking again or asking another model. Retries are pi's.
  CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: "1",
  CLAUDE_CODE_DISABLE_NONSTREAMING_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_FALLBACK: "1",
  CLAUDE_CODE_DISABLE_REFUSAL_RETRY: "1", // Not documented.
  CLAUDE_CODE_MAX_RETRIES: "0",
  // Requests of its own, and behavior that changes with an experiment.
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_TERMINAL_TITLE: "1",
  DISABLE_GROWTHBOOK: "1",
  // Features that need tools which are not there.
  CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1",
  CLAUDE_CODE_DISABLE_AGENT_VIEW: "1",
  CLAUDE_CODE_DISABLE_ARTIFACT: "1",
  CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
  CLAUDE_CODE_DISABLE_BUNDLED_SKILLS: "1",
  CLAUDE_CODE_DISABLE_CRON: "1",
  CLAUDE_CODE_DISABLE_FAST_MODE: "1",
  CLAUDE_CODE_DISABLE_FILE_CHECKPOINTING: "1",
  CLAUDE_CODE_DISABLE_WORKFLOWS: "1",
  // Not a feature of Claude Code: tool calls stream as the model writes them.
  CLAUDE_CODE_ENABLE_FINE_GRAINED_TOOL_STREAMING: "1",
};

/** Its built-in plugins, which have no other switch. */
const PLUGINS = [
  "agents-md",
  "flag",
  "flag-gate",
  "plugin-authoring",
  "privacy",
  "telemetry",
  "verbs",
];

/** Keeps from the model what no documented setting does. Claude Code skips a mod
 *  whose files are links, as in a home that Nix made, and says so only in its
 *  debug log. This is where they really are, and throws if the mod is not there. */
const MOD = resolve(
  realpathSync(new URL("../mod/hooks/register.js", import.meta.url)),
  "../..",
);

/** From the environment, these could change the request, or have something other
 *  than the given token pay for it. */
const CLAUDE_CODE_VARS =
  /^(ANTHROPIC|API|BASH|CLAUDE|DISABLE|ENABLE|FALLBACK|FORCE|MAX|MCP|OTEL)_|^(CLAUDECODE|TRACEPARENT)$/;
const CONFIG_AND_NETWORK_VARS =
  /^CLAUDE_(CONFIG_DIR|CODE_(CERT_STORE|CLIENT_\w+|PROXY_\w+))$/;

/** Headers that say who is asking stay Claude Code's. */
const RESERVED_HEADERS =
  /^(authorization|x-api-key|x-app|user-agent|host|connection|accept.*|content-.*|anthropic-.*|x-(claude|stainless)-.*)$/i;

type Env = Record<string, string | undefined>;

const json = (value: object) =>
  Object.keys(value).length ? JSON.stringify(value) : undefined;

/** The effort is in the last message, or for some models at the top. */
const effortOf = ({ messages, output_config }: ApiRequest) =>
  messages.flatMap((m) => (m.role === "system" ? [m.output_config?.effort] : [])).at(-1) ??
  output_config?.effort;

function cacheMark({ system, tools = [], messages }: ApiRequest) {
  const contents = [system, tools, ...messages.map(({ content }) => content)];
  return contents
    .flatMap((content) => (Array.isArray(content) ? (content as CacheMark[]) : []))
    .find(({ cache_control }) => cache_control)?.cache_control;
}

/** The parts of a request that the SDK has no option for. `thinking` is one, too:
 *  it takes only some of it, and does not turn it off for every model that can. */
function extraBody(request: ApiRequest) {
  const { model, max_tokens, messages, system, tools, metadata, stream, output_config, ...rest } =
    request;
  const { effort, ...output } = output_config ?? {};
  return { ...rest, ...(Object.keys(output).length && { output_config: output }) };
}

export function environment(
  request: ApiRequest,
  headers: Headers,
  options: StreamOptions,
): Env {
  const inherited = Object.entries({ ...process.env, ...options.env }).filter(
    ([name]) => !CLAUDE_CODE_VARS.test(name) || CONFIG_AND_NETWORK_VARS.test(name),
  );
  const cache = cacheMark(request);
  const custom = Object.entries(options.headers ?? {}).filter(
    ([name, value]) => value && !RESERVED_HEADERS.test(name),
  );
  return {
    ...Object.fromEntries(inherited),
    ...SWITCHES,
    CLAUDE_CODE_OAUTH_TOKEN: options.apiKey,
    // What pi asks for and has a variable, or nothing but a variable.
    ANTHROPIC_BETAS: headers.get("anthropic-beta") ?? undefined,
    ANTHROPIC_CUSTOM_HEADERS:
      custom.map(([name, value]) => `${name}: ${value}`).join("\n") || undefined,
    API_TIMEOUT_MS: options.timeoutMs?.toString(),
    CLAUDE_AGENT_SDK_CLIENT_APP: headers.get("user-agent")?.split(" ")[0],
    CLAUDE_CODE_DISABLE_THINKING: request.thinking ? undefined : "1",
    // Left alone, Claude Code sends an effort of its own.
    CLAUDE_CODE_EFFORT_LEVEL: effortOf(request) ?? "unset",
    CLAUDE_CODE_EXTRA_BODY: json(extraBody(request)),
    CLAUDE_CODE_EXTRA_METADATA: json({ ...request.metadata }),
    CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(request.max_tokens),
    CLAUDE_CODE_PROMPT_CACHE_TTL: cache?.ttl ?? "5m",
    DISABLE_PROMPT_CACHING: cache ? undefined : "1",
  };
}

/** A working directory and a configuration of Claude Code with nothing in them
 *  but the recorded session and a copy of the user's `.claude.json`. It is copied
 *  whole, because nobody says what of it Claude Code needs. */
export async function isolate(env: Env, recorded?: Recorded) {
  const { CLAUDE_CONFIG_DIR: config } = env;
  const cwd = await mkdtemp(join(tmpdir(), "pi-claude-"));
  const own = join(cwd, "config");
  const project = "pi";
  await mkdir(join(own, "projects", project), { recursive: true });
  const state = await stateOf(config ?? homedir());
  await writeFile(join(own, ".claude.json"), JSON.stringify(state));
  if (recorded) {
    const file = join(own, "projects", project, `${recorded.session}.jsonl`);
    const lines = recorded.entries.map((entry) => `${JSON.stringify(entry)}\n`);
    await writeFile(file, lines.join(""));
  }
  return {
    cwd,
    env: {
      ...env,
      CLAUDE_CODE_PROJECT_DIR_NAME: project,
      CLAUDE_CODE_TMPDIR: cwd,
      CLAUDE_CONFIG_DIR: own,
      CLAUDE_SECURESTORAGE_CONFIG_DIR: own,
    },
    remove: () => rm(cwd, { recursive: true, force: true, maxRetries: 5 }),
  };
}

/** What `.claude.json` holds, but for a key that Claude Code would use besides the
 *  token. */
async function stateOf(directory: string) {
  try {
    const file = await readFile(join(directory, ".claude.json"), "utf8");
    const { primaryApiKey, ...state } = JSON.parse(file);
    return state;
  } catch {
    return {};
  }
}

/** The SDK's own tool helper wants Zod, and the round trip through it flattens
 *  nested schemas. */
async function toolServer(
  tools: NonNullable<ApiRequest["tools"]>,
): Promise<cc.McpSdkServerConfigWithInstance> {
  const [{ McpServer }, { ListToolsRequestSchema }] = await Promise.all([
    import("@modelcontextprotocol/sdk/server/mcp.js"),
    import("@modelcontextprotocol/sdk/types.js"),
  ]);
  const instance = new McpServer(
    { name: "pi", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  instance.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map(({ name, description, input_schema }) => ({
      name,
      description,
      inputSchema: { type: "object" as const, ...input_schema },
    })),
  }));
  return { type: "sdk", name: "pi", instance };
}

function thinkingConfig({ thinking }: ApiRequest): cc.ThinkingConfig | undefined {
  if (!thinking) return undefined;
  const { type, budget_tokens: budgetTokens, display } = thinking;
  if (type === "disabled") return { type };
  return type === "enabled" ? { type, budgetTokens, display } : { type, display };
}

export async function queryOptions(request: ApiRequest): Promise<cc.Options> {
  const { model, system = "", tools } = request;
  const thinking = thinkingConfig(request);
  return {
    model,
    systemPrompt: {
      type: "custom",
      prompt: typeof system === "string" ? system : system.map(({ text }) => text),
      // A snapshot would keep sending the first prompt of the session.
      snapshot: false,
    },
    ...(thinking && { thinking }),
    ...(tools?.length && { mcpServers: { pi: await toolServer(tools) } }),
    includePartialMessages: true,

    // One request, whatever the answer. The turn limit does not stop Claude Code
    // from following up an empty, refused or cut off answer; spent money does.
    maxTurns: 1,
    maxBudgetUsd: 1e-9,

    // The tools are pi's to run. Claude Code would answer a call it cannot run,
    // so it never learns whether it may.
    hooks: {
      PreToolUse: [{ hooks: [() => new Promise<never>(() => {})], timeout: 86_400 }],
    },
    permissionMode: "dontAsk",

    tools: [],
    // Safe mode and `disableAllHooks` would stop the mod, too. What they keep out
    // is not there: `isolate` leaves nothing of a user or a project to find but
    // `.claude.json`, and `strictMcpConfig` the servers in that.
    settingSources: [],
    plugins: [{ type: "local", path: MOD }],
    strictMcpConfig: true,
    verbatimPrompts: true,
    extraArgs: { "disable-slash-commands": null },
    settings: {
      switchModelsOnFlag: false,
      enabledPlugins: Object.fromEntries(
        PLUGINS.map((name) => [`cc-plugin-${name}@builtin`, false]),
      ),
    },
  };
}
