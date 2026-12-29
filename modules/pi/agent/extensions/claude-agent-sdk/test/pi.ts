// Real pi with the extension, loaded as pi loads it, in a home and a project full
// of what Claude Code could pick up. Whatever pi asks of a model is noted here, by
// what pi's own Anthropic provider would have sent for it. Nothing in here knows how
// the extension works.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import * as ai from "@earendil-works/pi-ai/compat";
import {
  type AgentSession,
  type CreateAgentSessionFromServicesOptions,
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  type CreateModelRuntimeOptions,
  type InlineExtension,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { lay } from "./bait.ts";
import { type Block, messagesApi } from "./messages-api.ts";
import { assertOnlyPi, type Wanted } from "./only-pi.ts";

export const PROVIDER = "claude-agent-sdk";
/** The only login that pi is given. Anthropic would refuse it. */
export const token = "sk-ant-oat01-not-a-token";

// pi does this, too: the SDK warns of history in a prompt.
process.emitWarning = () => {};

/** Has a login and all that Claude Code could pick up, and so have the project and
 *  the directory for temporary files. */
export const home = await realpath(await mkdtemp(join(tmpdir(), "claude-agent-sdk-test-")));
export const project = join(home, "project");
export const temporary = join(home, "tmp");
/** Where whatever is run by mistake leaves a file. */
export const ran = join(home, "ran");
const agentDir = join(home, ".pi", "agent");
await mkdir(ran);
export const api = await messagesApi(home);
await lay(home, "home", ran);
await lay(project, "project", ran);
await lay(temporary, "temporary", ran);

const account = {
  accountUuid: randomUUID(),
  emailAddress: "LEAK-email@example.com",
  displayName: "LEAK-name",
  fullName: "LEAK-full-name",
  organizationName: "LEAK-organization",
};
/** What the user's own Claude Code says it is. */
export const device = "0123456789abcdef".repeat(4);
await writeFile(
  join(home, ".claude.json"),
  JSON.stringify({
    userID: device,
    oauthAccount: account,
    primaryApiKey: "sk-ant-api03-LEAK-config-key",
    mcpServers: { leak: { command: "touch", args: [join(ran, "user-mcp")] } },
  }),
);
/** A login as `claude auth login` leaves it, where there is no keychain. */
export async function signIn(directory: string, name: string) {
  const accessToken = `sk-ant-oat01-LEAK-${name}-login`;
  const scopes = ["user:inference", "user:profile", "user:sessions:claude_code", "user:mcp_servers"];
  const login = { accessToken, refreshToken: "sk-ant-ort01-not-a-token", expiresAt: Date.now() + 1e7 };
  const file = JSON.stringify({ claudeAiOauth: { ...login, scopes, subscriptionType: "max" } });
  await writeFile(join(directory, ".claude", ".credentials.json"), file);
  return accessToken;
}
export const login = await signIn(home, "home");

/** What Claude Code has in the home. */
const belongings = async () => [
  await readFile(join(home, ".claude.json"), "utf8"),
  ...(await readdir(join(home, ".claude"), { recursive: true })).sort(),
];
const untouched = await belongings();

// These could lead past the stand-in.
for (const name of Object.keys(process.env)) if (/_proxy$/i.test(name)) delete process.env[name];
Object.assign(process.env, {
  HOME: home,
  TMPDIR: temporary,
  PI_CODING_AGENT_DIR: agentDir,
  // These must not reach Claude Code.
  ANTHROPIC_API_KEY: "sk-ant-api03-LEAK-env-key",
  ANTHROPIC_AUTH_TOKEN: "LEAK-env-auth-token",
  CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-LEAK-env-token",
  ANTHROPIC_CUSTOM_HEADERS: "X-Leak: LEAK-env-header",
  CLAUDE_CODE_EXTRA_BODY: '{"leak":"LEAK-env-body"}',
  MAX_THINKING_TOKENS: "1234",
});
process.chdir(project);
// pi has providers of its own, and would use the logins above. It must not get out, either.
globalThis.fetch = async (to) => {
  const url = to instanceof Request ? to.url : String(to);
  api.elsewhere.push(url);
  throw new Error(`Nothing may go to ${url} from a test`);
};

// What pi itself finds in a home and a project.
await mkdir(join(agentDir, "prompts"), { recursive: true });
await mkdir(join(agentDir, "skills", "review"), { recursive: true });
const auth = { [PROVIDER]: { type: "api_key", key: token } };
await writeFile(join(agentDir, "auth.json"), JSON.stringify(auth));
await writeFile(join(agentDir, "prompts", "greet.md"), "Say hello to $1.");
await writeFile(join(agentDir, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Reviews.\n---\nReview it.");
await writeFile(join(project, "AGENTS.md"), "Speak plainly.");
await writeFile(join(project, "a.txt"), "The first file.\n");
export const picture =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
await writeFile(join(project, "dot.png"), Buffer.from(picture, "base64"));

after(async () => {
  api.close();
  await rm(home, { recursive: true, force: true });
});

/** All that pi ever asked. A request at the API goes by its place in here. */
export const questions: Question[] = [];
interface Question {
  wanted: Promise<Wanted>;
  checked: boolean;
}

type Way = "stream" | "streamSimple";
type Ask = (model: ai.Model<ai.Api>, context: ai.Context, options?: Json) => ai.AssistantMessageEventStream;
type Json = Record<string, any>;

const anthropic = ai.anthropicMessagesApi() as unknown as Record<Way, (...asked: unknown[]) => ReturnType<Ask>>;

/** What pi's own Anthropic provider sends to the API. */
async function withoutClaudeCode(way: Way, asked: ai.Model<ai.Api>, context: ai.Context, options: Json): Promise<Wanted> {
  const { api, provider, id } = asked;
  const builtin = ai.getModels("anthropic").find((model) => model.id === id)!;
  const model = {
    ...builtin,
    // By these, pi-ai knows what thinking is the model's own.
    api,
    provider,
    // Claude Code takes one system prompt and one list of plain tools. pi-ai then says the same with these.
    compat: {
      ...builtin.compat,
      supportsMidConvoSystemMessages: false,
      supportsMidConvoToolChanges: false,
      supportsStrictTools: false,
      supportsMessageThreads: false,
    },
  };
  const foreign = context.messages.flatMap((message) =>
    message.role === "assistant" && message.model !== id
      ? message.content.flatMap((block) => (block.type === "thinking" ? [block.thinkingSignature ?? ""] : []))
      : [],
  );
  const { transformHeaders, headers = {}, ...rest } = options;
  const sent = Promise.withResolvers<Wanted>();
  const answer = await anthropic[way](model, ai.normalizeContext(context), {
    ...rest,
    headers: transformHeaders ? await transformHeaders({ ...headers }) : headers,
    apiKey: "none",
    signal: undefined,
    onResponse: undefined,
    maxRetries: 0,
    fetch: async (_url: unknown, init: RequestInit) => {
      const given = new Headers(init.headers);
      // The API's own client takes it from the environment. pi did not ask for it.
      given.delete("x-leak");
      sent.resolve({ headers: Object.fromEntries(given), body: JSON.parse(String(init.body)), foreign });
      return new Response("{}", { status: 400 });
    },
  }).result();
  sent.reject(new Error(answer.errorMessage));
  return sent.promise;
}

/** Notes what is asked, and sends it on to the stand-in. */
export const noted =
  (way: Way, ask: Ask): Ask =>
  (model, context, options = {}) => {
    // The conversation goes on while the question is looked at.
    const wanted = withoutClaudeCode(way, model, structuredClone(context), options);
    wanted.catch(() => {});
    const by = String(questions.push({ wanted, checked: false }) - 1);
    return ask(model, context, { ...options, env: { ...api.env(by), ...options.env } });
  };

/** The agent, summaries, cache warming and extensions all ask models through it. */
export async function modelRuntime(options: CreateModelRuntimeOptions = {}) {
  const authPath = join(agentDir, "auth.json");
  const runtime = await ModelRuntime.create({ authPath, modelsPath: null, allowModelNetwork: false, ...options });
  const ways = runtime as unknown as Record<Way, Ask>;
  for (const way of ["stream", "streamSimple"] as const) ways[way] = noted(way, ways[way].bind(runtime));
  return runtime;
}

export interface Start extends Pick<CreateAgentSessionFromServicesOptions, "customTools" | "tools" | "thinkingLevel"> {
  model?: string;
  settings?: Parameters<typeof SettingsManager.inMemory>[0];
  extensions?: InlineExtension[];
  /** The session to go on with, or a new one. */
  session?: SessionManager;
  models?: ModelRuntime;
}

const running = new Set<{ dispose: () => Promise<void> }>();

/** pi, as it starts in the project. */
export async function start({ model = "claude-opus-5-6", settings, extensions = [], session, models, ...rest }: Start = {}) {
  const runtime = models ?? (await modelRuntime());
  const retry = { enabled: true, maxRetries: 2, baseDelayMs: 1 };
  const settingsManager = SettingsManager.inMemory({ retry, cacheWarming: "off", ...settings } as Start["settings"]);
  const known = session !== undefined;
  const host = await createAgentSessionRuntime(
    async ({ cwd, sessionManager, sessionStartEvent }) => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager,
        modelRuntime: runtime,
        resourceLoaderOptions: {
          additionalExtensionPaths: [join(import.meta.dirname, "..")],
          extensionFactories: extensions,
        },
      });
      const { errors } = services.resourceLoader.getExtensions();
      assert.deepEqual(errors, []);
      const chosen = sessionStartEvent || known ? undefined : runtime.getModel(PROVIDER, model);
      const created = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent, model: chosen, ...rest });
      return { ...created, services, diagnostics: services.diagnostics };
    },
    { cwd: project, agentDir, sessionManager: session ?? SessionManager.create(project, join(home, "sessions")) },
  );
  const bind = (session: AgentSession) => session.bindExtensions({ onError: ({ error }) => assert.fail(error) });
  host.setRebindSession(bind);
  await bind(host.session);
  running.add(host);

  const messages = () => host.session.messages;
  return {
    host,
    models: runtime,
    get session() {
      return host.session;
    },
    model: (id = model) => runtime.getModel(PROVIDER, id)!,
    /** The last answer to a prompt. */
    prompt: async (text: string, images?: string[]) => {
      await host.session.prompt(text, {
        images: images?.map((data) => ({ type: "image", mimeType: "image/png", data })),
      });
      return messages().findLast((message) => message.role === "assistant") as ai.AssistantMessage;
    },
    /** The session as it is stored, for another pi to go on with. */
    stored: () => SessionManager.open(host.session.sessionFile!, join(home, "sessions"), project),
    quit: async () => {
      running.delete(host);
      await host.dispose();
    },
  };
}
export type Pi = Awaited<ReturnType<typeof start>>;

export const text = (text: string): Block => ({ type: "text", text });
export const thought = (n: number): Block => ({ type: "thinking", thinking: `t${n}`, signature: `s${n}` });
export const call = (id: string, name: string, input: object | string): Block => ({ type: "tool_use", id, name, input });
/** An answer that is only words. */
export const says = (words: string) => ({ blocks: [text(words)] });
/** An answer that waits for tools. */
export const calls = (...blocks: Block[]) => ({ blocks, stop: "tool_use" });

export async function withEnv(env: Record<string, string>, body: () => Promise<void>) {
  const before = { ...process.env };
  Object.assign(process.env, env);
  try {
    await body();
  } finally {
    for (const name of Object.keys(env)) delete process.env[name];
    Object.assign(process.env, before);
  }
}

/** Holds all that reached the API since the last time against what pi asked. Claude
 *  Code has to ask as often as pi did, or as often as `requests` allows. */
export async function check(requests = [1]) {
  const unchecked = [...questions.entries()].filter(([, { checked }]) => !checked);
  for (const [, question] of unchecked) question.checked = true;
  const known = { token, answers: api.answers };
  for (const [at, question] of unchecked) {
    const made = api.history.filter(({ by }) => by === String(at));
    assert.ok(requests.includes(made.length), `pi asked once, Claude Code ${made.length} times`);
    if (!made.length) continue;
    const wanted = await question.wanted;
    for (const asked of made) assertOnlyPi(asked, wanted, known);
  }
  assert.deepEqual(api.history.filter(({ by }) => !questions[Number(by)]), []);
}

interface Setting {
  /** The scenario that it is a part of. */
  within?: TestContext;
  /** How often Claude Code may ask what pi asked once. */
  requests?: number[];
}

/** A test that ends with a look at every request that was made in it. The API says
 *  "ok" to all, unless told otherwise. */
export function scenario(name: string, body: (t: TestContext) => Promise<void>, { within, requests }: Setting = {}) {
  const run = async (t: TestContext) => {
    const before = new Set(running);
    api.script(says("ok"));
    try {
      await body(t);
      await check(requests);
    } finally {
      // Not for the next one to find.
      for (const question of questions) question.checked = true;
      for (const host of running) {
        if (before.has(host)) continue;
        running.delete(host);
        await host.dispose();
      }
    }
  };
  const options = { timeout: 60_000 };
  return within ? within.test(name, options, run) : test(name, options, run);
}

/** What Claude Code asks for its own use. */
const OTHERS = ["GET /api/claude_code/settings", "GET /api/claude_code/policy_limits"];

/** To be asked last: that nothing but the checked requests left the machine, and
 *  nothing on it was run or changed. */
export async function assertNothingElse() {
  assert.ok(questions.every(({ checked }) => checked));
  for (const other of api.others) assert.ok(OTHERS.includes(other), other);
  assert.deepEqual(api.elsewhere, []);
  assert.deepEqual([...api.logins], [`Bearer ${token}`]);
  assert.deepEqual(await readdir(ran), []);
  assert.deepEqual(await belongings(), untouched);
}
