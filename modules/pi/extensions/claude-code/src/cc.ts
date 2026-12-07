// How Claude Code is started: its environment, its options, the models it
// serves and how pi's thinking level maps onto its effort setting.
//
// The aim throughout is that the model hears from pi and nothing else. Claude
// Code's own tools, settings files, hooks, memory and context files are all off.
import type {
  EffortLevel,
  Options,
  ThinkingConfig,
} from "@anthropic-ai/claude-agent-sdk";
import type { Api, Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { getModels } from "@earendil-works/pi-ai/compat";

const CHILD_ENV: Record<string, string> = {
  // pi serves its own tools and owns compaction.
  ENABLE_CLAUDEAI_MCP_SERVERS: "0",
  DISABLE_AUTO_COMPACT: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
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
 *  a tool result by first inventing an assistant reply to put between them. */
export function resumeEnv(text: string | undefined): Record<string, string> {
  return {
    CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "1",
    CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: "0",
    ...(text ? { CLAUDE_CODE_RESUME_PROMPT: text } : {}),
  };
}

const NO_RESUME_ENV: Record<string, string> = {
  CLAUDE_CODE_RESUME_INTERRUPTED_TURN: "",
  CLAUDE_CODE_RESUME_INTERRUPTED_TURN_MAX_AGE_MS: "1",
  CLAUDE_CODE_RESUME_PROMPT: "",
};

/** pi's environment, then the request's own (a stored credential's `env`; an
 *  empty value removes a variable), then ours, which always holds. */
function childEnv(
  request: Record<string, string> = {},
  resume: Record<string, string> = {},
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  if (env.CLAUDECODE) for (const name of PARENT_SESSION_VARS) delete env[name];
  Object.assign(env, request, CHILD_ENV, NO_RESUME_ENV, resume);
  for (const [name, value] of Object.entries(env))
    if (value === "") delete env[name];
  return env;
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

/** pi sends no level when thinking is off; Claude Code would think anyway.
 *  When it is on, the summary has to be asked for, or thinking arrives empty. */
function thinkingFor(
  model: Model<Api>,
  level: ThinkingLevel | undefined,
  effort: EffortLevel | undefined,
): ThinkingConfig | undefined {
  if (effort) return { type: "adaptive", display: "summarized" };
  if (level || !model.reasoning || model.thinkingLevelMap?.off === null)
    return undefined;
  return { type: "disabled" };
}

export interface QuerySetup {
  cwd: string;
  model: Model<Api>;
  systemPrompt: string | undefined;
  reasoning: ThinkingLevel | undefined;
  env?: Record<string, string>;
  /** From resumeEnv, when the session ends at a tool result. */
  resume?: Record<string, string>;
  stderr: (data: string) => void;
}

export function baseQueryOptions({
  cwd,
  model,
  systemPrompt,
  reasoning,
  env,
  resume,
  stderr,
}: QuerySetup): Options {
  const effort = effortFor(model, reasoning);
  const thinking = thinkingFor(model, reasoning, effort);
  return {
    cwd,
    env: childEnv(env, resume),
    model: model.id,
    systemPrompt: systemPrompt ?? "",
    tools: [],
    settingSources: [],
    strictMcpConfig: true,
    permissionMode: "bypassPermissions",
    settings: {
      includeGitInstructions: false,
      disableAllHooks: true,
      attribution: { commit: "", pr: "" },
      outputStyle: "default",
    },
    // A prompt that begins with a slash is the user's text, not a Claude Code command.
    extraArgs: { "disable-slash-commands": null },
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

/** pi-ai's Claude catalog, newest first. Cost is zero: the subscription pays. */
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
      }) => ({
        id,
        name,
        reasoning,
        input,
        contextWindow: contextWindowFor(id, contextWindow),
        maxTokens,
        thinkingLevelMap,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      }),
    );
}
