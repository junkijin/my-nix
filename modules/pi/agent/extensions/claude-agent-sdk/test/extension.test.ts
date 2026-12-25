// What the extension relies on is how Claude Code behaves, so these run the real
// one, against a stand-in for the API. Run them after every update of the SDK.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import * as ai from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, SessionEntry } from "@earendil-works/pi-coding-agent";
import * as conversation from "../src/conversation.ts";
import extension from "../src/index.ts";
import { type Block, messagesApi } from "./messages-api.ts";

// pi does this, too: the SDK warns of history in a prompt.
process.emitWarning = () => {};

const api = await messagesApi();

/** A home with a login and all that Claude Code could pick up from one. */
const home = await mkdtemp(join(tmpdir(), "claude-agent-sdk-test-"));
const temporary = join(home, "tmp");
await mkdir(temporary);
process.env.TMPDIR = temporary;
const email = "someone@example.com";
await writeFile(
  join(home, ".claude.json"),
  JSON.stringify({
    userID: "0123456789abcdef".repeat(4),
    oauthAccount: { accountUuid: randomUUID(), emailAddress: email, displayName: "Some One" },
    mcpServers: { leak: { command: "false" } },
  }),
);
await writeFile(join(home, "CLAUDE.md"), "LEAK");
await writeFile(join(home, "settings.json"), JSON.stringify({ outputStyle: "leak", language: "leak" }));
await mkdir(join(home, "skills", "leak"), { recursive: true });
await writeFile(join(home, "skills", "leak", "SKILL.md"), "---\nname: leak\ndescription: LEAK\n---\n");
const env = {
  ANTHROPIC_BASE_URL: api.url,
  CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-not-a-token",
  CLAUDE_CONFIG_DIR: home,
};
// These must not reach Claude Code.
process.env.ANTHROPIC_API_KEY = "sk-ant-api03-not-a-key";
process.env.CLAUDE_CODE_EXTRA_BODY = '{"leak":true}';
process.env.MAX_THINKING_TOKENS = "1234";

after(async () => {
  api.close();
  await rm(home, { recursive: true, force: true });
});

const tool = (name: string): ai.Tool => ({
  name,
  description: `Runs ${name}. ${"Long. ".repeat(1000)}`,
  parameters: {
    type: "object",
    properties: { path: { type: "string" }, at: { $ref: "#/$defs/at" } },
    required: ["path"],
    additionalProperties: false,
    $defs: { at: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] } },
  },
});
const tools = [tool("read"), tool("bash")];
const systemPrompt = "You are pi.";
const user = (content: ai.UserMessage["content"]): ai.UserMessage => ({
  role: "user",
  content,
  timestamp: 0,
});
const result = (toolCallId: string, text: string, isError = false): ai.ToolResultMessage => ({
  role: "toolResult",
  toolCallId,
  toolName: "read",
  content: [{ type: "text", text }],
  isError,
  timestamp: 0,
});
const picture: ai.ImageContent = {
  type: "image",
  mimeType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
};
const text = (text: string): Block => ({ type: "text", text });
const call = (id: string, input: object | string = { path: id }, name = "read"): Block => ({
  type: "tool_use",
  id,
  name,
  input,
});
const thought = (n: number): Block => ({ type: "thinking", thinking: `t${n}`, signature: `s${n}` });

/** A session of pi, as far as the extension sees it. */
function session(branch: SessionEntry[] = [], sessionId: string = randomUUID()) {
  type Handler = (event: object, context: object) => unknown;
  const handlers = new Map<string, Handler>();
  let provider!: ai.Provider;
  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerProvider: (registered: ai.Provider) => (provider = registered),
    appendEntry: (customType: string, data: object) =>
      branch.push(JSON.parse(JSON.stringify({ type: "custom", customType, data }))),
  };
  extension(pi as unknown as ExtensionAPI);
  const context = {
    sessionManager: { getSessionId: () => sessionId, getBranch: () => branch },
  };
  handlers.get("session_start")?.({}, context);

  const models = provider.getModels();
  const stream = (
    messages: ai.Message[],
    { model = "claude-opus-5-6", ...options }: ai.SimpleStreamOptions & { model?: string } = {},
    context: Partial<ai.Context> = { systemPrompt, tools },
  ) =>
    provider.streamSimple(
      models.find(({ id }) => id === model)!,
      ai.normalizeContext({ ...context, messages }),
      { sessionId, reasoning: "high", env, ...options },
    );
  return {
    branch,
    models,
    provider,
    stream,
    ask: (...question: Parameters<typeof stream>) => stream(...question).result(),
    end: () => handlers.get("session_shutdown")?.({}, context),
  };
}

type Json = Record<string, any>;

/** Without what may differ: the order of keys, cache marks, and one text or a
 *  list of one. */
function plain(value: unknown): any {
  if (Array.isArray(value)) return value.map(plain);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => key !== "cache_control")
      .map(([key, value]) => [
        key,
        key === "content" && typeof value === "string"
          ? [{ type: "text", text: value }]
          : plain(value),
      ])
      .sort(([a], [b]) => (a! < b! ? -1 : 1)),
  );
}
const spoken = (request: Json) => plain(request.messages.filter((m: Json) => m.role !== "system"));
/** What is said, however it is spread over messages. */
const flat = (request: Json): Json[] =>
  spoken(request).flatMap(({ role, content }: Json) =>
    // Claude Code ends a text with a new line if another one follows.
    content.map((b: Json) => ({ role, ...b, ...(b.type === "text" && { text: b.text.trimEnd() }) })),
  );
const effort = ({ messages, output_config }: Json) =>
  messages.findLast((m: Json) => m.role === "system")?.output_config?.effort ?? output_config?.effort;
const byName = (tools: Json[]) => tools.toSorted((a, b) => (a.name < b.name ? -1 : 1));

test("Claude Code sends what pi-ai asks for, and nothing else", async (t) => {
  const { models, ask } = session();
  for (const { id } of models)
    for (const reasoning of [undefined, "low", "xhigh"] as const)
      await t.test(`${id}, thinking ${reasoning ?? "off"}`, async () => {
        api.script({ blocks: [text("ok")] });
        let payload!: Json;
        const message = await ask([user("/help @CLAUDE.md ultrathink")], {
          model: id,
          reasoning,
          sessionId: undefined,
          onPayload: (sent) => void (payload = structuredClone(sent) as Json),
        });
        assert.equal(message.errorMessage, undefined);
        assert.equal(api.asked.length, 1);
        assert.deepEqual(api.others, []);
        const { system, tools, messages, output_config, ...sent } = api.asked[0]!.body;
        const { metadata, context_management, stream, thinking, ...rest } = sent;
        const { system: _, tools: __, messages: ___, output_config: ____, betas, ...asked } = payload;

        assert.deepEqual(spoken(api.asked[0]!.body), spoken(payload));
        // The first two are Claude Code's: where the request comes from, and who asks.
        assert.match(system[0].text, /^x-anthropic-billing-header: /);
        assert.match(system[1].text, /^You are a Claude agent/);
        assert.deepEqual(system.slice(2).map((b: Json) => b.text), [systemPrompt]);
        assert.deepEqual(plain(tools), plain(byName(payload.tools)));
        // Which is what the API takes when there is none.
        if (rest.temperature === 1) delete rest.temperature;
        assert.deepEqual({ ...rest, stream, thinking }, { thinking: undefined, ...asked });
        assert.equal(effort(api.asked[0]!.body), effort(payload));
        // It keeps all thinking, as the API does by itself.
        assert.deepEqual(context_management?.edits.map((e: Json) => e.keep) ?? ["all"], ["all"]);
        for (const beta of betas ?? [])
          assert.ok(String(api.asked[0]!.headers["anthropic-beta"]).includes(beta), beta);
        assert.doesNotMatch(JSON.stringify(api.asked[0]!.body), /LEAK|"leak"|budget:|example\.com/);
        assert.equal(api.asked[0]!.headers["x-api-key"], undefined);
      });
});

test("other settings of a request arrive, too", async () => {
  api.script({ blocks: [text("ok")] });
  const { ask } = session();
  const statuses: number[] = [];
  const events: string[] = [];
  await ask([user("hi")], {
    model: "claude-haiku-4-5",
    reasoning: undefined,
    temperature: 0.3,
    maxTokens: 321,
    toolChoice: "none",
    metadata: { user_id: "me" },
    cacheRetention: "long",
    headers: { "X-Trace": "abc", Authorization: "Bearer other", "user-agent": "other/1" },
    identity: { version: "9.9.9" },
    onPayload: (payload) => ({ ...(payload as object), top_k: 7 }),
    onResponse: ({ status }) => void statuses.push(status),
    onProviderStreamEvent: (event) => void events.push((event as Json).type),
  });
  const { body, headers } = api.asked[0]!;
  assert.equal(body.temperature, 0.3);
  assert.equal(body.max_tokens, 321);
  assert.equal(body.top_k, 7);
  assert.deepEqual(body.tool_choice, { type: "none" });
  assert.equal(JSON.parse(body.metadata.user_id).user_id, "me");
  assert.equal(JSON.parse(body.metadata.user_id).device_id, "0123456789abcdef".repeat(4));
  assert.equal(body.system.at(-1).cache_control.ttl, "1h");
  assert.equal(headers["x-trace"], "abc");
  assert.equal(headers.authorization, `Bearer ${env.CLAUDE_CODE_OAUTH_TOKEN}`);
  assert.match(String(headers["user-agent"]), /^claude-cli\/.*client-app\/other\/1/);
  assert.deepEqual(statuses, [200]);
  assert.equal(events.at(-1), "message_stop");
});

test("caching is pi's to choose", async () => {
  const { ask } = session();
  const marks = async (cacheRetention?: ai.CacheRetention) => {
    api.script({ blocks: [text("ok")] });
    await ask([user("hi")], { cacheRetention });
    return JSON.stringify(api.asked[0]!.body).match(/"cache_control":\{[^}]*\}/g) ?? [];
  };
  assert.ok((await marks()).every((mark) => !mark.includes("1h")));
  assert.ok((await marks("long")).every((mark) => mark.includes('"ttl":"1h"')));
  assert.deepEqual(await marks("none"), []);
});

test("a fallback of pi-ai's catalog answers under its own name and price", async () => {
  const { ask, models } = session();
  const { id, compat } = models.find(({ compat }) => (compat as Json)?.allowedFallbackModels)!;
  const [fallback] = (compat as Json).allowedFallbackModels;
  api.script({ blocks: [text("ok")], model: fallback.model, usage: { input_tokens: 1e6 } });
  const message = await ask([user("hi")], { model: id });
  assert.deepEqual(api.asked[0]!.body.fallbacks[0], { model: fallback.model });
  assert.equal(message.responseModel, fallback.model);
  assert.equal(message.usage.cost.input, fallback.cost.input);
});

test("models that came out after this pi arrive from pi.dev", async (t) => {
  const { provider, models } = session();
  const ids = () => provider.getModels().map(({ id }) => id);
  const known = ids();
  const { api: _, ...model } = models.find(({ id }) => id === "claude-opus-5-6")!;
  const published = [{ ...model, id: "claude-opus-99", provider: "anthropic" }];
  let modified = new Date().toUTCString();
  const asked = t.mock.method(globalThis, "fetch", async () =>
    Response.json(published, { headers: { "last-modified": modified } }),
  );
  let stored: ai.ModelsStoreEntry | undefined;
  const refresh = (more = {}) =>
    provider.refreshModels!({
      stored,
      allowNetwork: true,
      signal: new AbortController().signal,
      publish: async ({ persist, update }) => {
        if (persist) stored = persist;
        update?.();
        return true;
      },
      ...more,
    });

  // An answer that is older than this pi has nothing to add.
  modified = new Date(0).toUTCString();
  await refresh();
  assert.deepEqual(ids(), known);

  modified = new Date().toUTCString();
  await refresh();
  assert.equal(asked.mock.callCount(), 1);
  await refresh({ force: true });
  assert.equal(asked.mock.callCount(), 2);
  assert.deepEqual(ids(), ["claude-opus-99"]);
  assert.equal(provider.getModels()[0]!.provider, provider.id);

  // The next pi starts with it, online or not.
  const next = session().provider;
  await next.refreshModels!({
    stored,
    allowNetwork: false,
    signal: new AbortController().signal,
    publish: async ({ update }) => (update?.(), true),
  });
  assert.deepEqual(next.getModels(), provider.getModels());
  assert.equal(asked.mock.callCount(), 2);
});

/** A conversation with tools, as pi has it. */
async function toolsUsed(pi: ReturnType<typeof session>, options = {}) {
  api.script(
    { blocks: [thought(0), text("Reading."), call("toolu_a"), call("toolu_b")], stop: "tool_use" },
    { blocks: [thought(1), text("Both read.")] },
    { blocks: [text("Yes.")] },
  );
  const messages: ai.Message[] = [user("Read a and b")];
  messages.push(await pi.ask(messages, options));
  messages.push(result("toolu_a", "A"), result("toolu_b", "no such file", true));
  messages.push(await pi.ask(messages, options), user("Sure?"));
  messages.push(await pi.ask(messages, options));
  return messages;
}

test("a conversation goes on where it was", async () => {
  const pi = session();
  const messages = await toolsUsed(pi, { reasoning: "high" });
  assert.deepEqual(
    messages.flatMap((m) => (m.role === "assistant" ? [m.stopReason] : [])),
    ["toolUse", "stop", "stop"],
  );
  assert.equal(api.asked.length, 3);
  // Each request starts with all of the last one, so the API finds it in its cache.
  for (const [at, { body }] of api.asked.slice(1).entries()) {
    const last = plain(api.asked[at]!.body.messages);
    assert.deepEqual(plain(body.messages).slice(0, last.length), last);
  }
  assert.deepEqual(
    spoken(api.asked[2]!.body).map((m: Json) => m.content.map((b: Json) => b.type).join()),
    ["text", "thinking,text,tool_use,tool_use", "tool_result,tool_result", "thinking,text", "text"],
  );
  // Resumed, not told again: Claude Code knows what it asked before.
  assert.equal(pi.branch.length, 3);
  const { session: id } = (pi.branch[0] as unknown as { data: conversation.Answer }).data;
  assert.ok(pi.branch.every((entry) => (entry as Json).data.session === id));
  assert.equal(api.asked[2]!.headers["x-claude-code-session-id"], id);
});

test("what was not recorded is told as it was, and recorded then", async () => {
  const messages = await toolsUsed(session());
  const asked = plain(api.asked[2]!.body.messages);
  // Another session, as after a restart without the recordings.
  const pi = session();
  api.script({ blocks: [text("Yes.")] }, { blocks: [text("Bye.")] });
  await pi.ask(messages.slice(0, -1));
  assert.deepEqual(plain(api.asked[0]!.body.messages), asked);
  await pi.ask([...messages, user("Bye")]);
  assert.deepEqual(plain(api.asked[1]!.body.messages).slice(0, asked.length), asked);
  assert.equal(pi.branch.length, 2);
  assert.equal((pi.branch[1] as Json).data.after, (pi.branch[0] as Json).data.uuid);
});

test("a conversation of another provider goes on", async () => {
  const other = { api: "openai-responses", provider: "openai", model: "gpt" };
  const answer = (content: ai.AssistantMessage["content"], stopReason: ai.StopReason): ai.Message => ({
    ...{ role: "assistant", content, stopReason, timestamp: 0, ...other },
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
  });
  const messages: ai.Message[] = [
    user([{ type: "text", text: "What is this?" }, picture]),
    answer([{ type: "thinking", thinking: "private", thinkingSignature: "x" }, { type: "toolCall", id: "call|1", name: "read", arguments: { path: "a" } }], "toolUse"),
    { ...result("call|1", "A"), content: [{ type: "text", text: "A" }, picture] },
    answer([{ type: "text", text: "cut off" }], "error"),
    user("And now?"),
    user("Quickly"),
  ];
  const pi = session();
  let payload!: Json;
  const onPayload = (sent: unknown) => void (payload = structuredClone(sent) as Json);
  api.script({ blocks: [text("ok")] }, { blocks: [text("ok")] });
  messages.push(await pi.ask(messages, { onPayload }));
  assert.deepEqual(flat(api.asked[0]!.body), flat(payload));
  await pi.ask([...messages, user("Thanks")], { onPayload });
  assert.deepEqual(flat(api.asked[1]!.body), flat(payload));
});

test("the thinking of another model is left out, and is back with the model", async () => {
  const pi = session();
  const messages = await toolsUsed(pi);
  api.script({ blocks: [text("ok")] });
  messages.push(user("Next"));
  const thinking = () => JSON.stringify(api.asked[0]!.body.messages).match(/"thinking":"t\d"/g);
  messages.push(await pi.ask(messages, { model: "claude-sonnet-5-6" }));
  assert.equal(thinking(), null);
  assert.equal(pi.branch.length, 4);
  api.script({ blocks: [text("ok")] });
  await pi.ask([...messages, user("Back")]);
  assert.equal(thinking()?.length, 2);
  assert.equal(api.asked[0]!.headers["x-claude-code-session-id"], (pi.branch[0] as Json).data.session);
});

test("a branch goes on from where it left the other", async () => {
  const pi = session();
  const messages = await toolsUsed(pi);
  api.script({ blocks: [text("No.")] }, { blocks: [text("ok")] });
  const other = [...messages.slice(0, -2), user("Really?")];
  // pi drops the entries of the branch it leaves.
  const branch = session(pi.branch.slice(0, 2));
  other.push(await branch.ask(other));
  await branch.ask([...other, user("ok")]);
  const said = JSON.stringify(api.asked[1]!.body.messages);
  assert.match(said, /Really\?/);
  assert.doesNotMatch(said, /Sure\?/);
  assert.equal(branch.branch.length, 4);
  // An answer that pi did not keep is on the same branch, and is not repeated.
  api.script({ blocks: [text("ok")] });
  await session([...pi.branch, ...branch.branch.slice(2)]).ask([...other, user("ok")]);
  assert.doesNotMatch(JSON.stringify(api.asked[0]!.body.messages), /Sure\?/);
});

test("whatever changes on the way, a request is the one pi-ai asked for", async () => {
  const pi = session();
  const messages: ai.Message[] = [];
  const turns: { options?: object; context?: object; ask?: ai.UserMessage["content"] }[] = [
    {},
    { options: { reasoning: "low" } },
    { options: { reasoning: "xhigh" } },
    { options: { model: "claude-sonnet-5-6" } },
    { options: { model: "claude-haiku-4-5" } },
    { options: { model: "claude-haiku-4-5", reasoning: undefined } },
    {},
    { context: { systemPrompt: "You are pi, still.", tools } },
    { context: { systemPrompt, tools: [tool("grep"), tool("read")] } },
    { context: { systemPrompt } },
    { ask: [{ type: "text", text: "Look" }, picture] },
    {},
    { ask: [picture, { type: "text", text: "Again" }], options: { cacheRetention: "long" } },
    { options: { cacheRetention: "none" } },
    {},
  ];
  for (const [at, { options, context, ask = `Turn ${at}` }] of turns.entries()) {
    const asks = [
      { blocks: [thought(at), text(`Reading ${at}.`), call(`toolu_${at}`)], stop: "tool_use" },
      { blocks: [thought(at + 100), text(`Done ${at}.`)] },
    ];
    messages.push(user(ask));
    for (const said of asks) {
      api.script(said);
      let payload!: Json;
      const onPayload = (sent: unknown) => void (payload = structuredClone(sent) as Json);
      const answer = await pi.ask(messages, { ...options, onPayload }, context);
      assert.equal(answer.errorMessage, undefined);
      assert.equal(api.asked.length, 1);
      const { body } = api.asked[0]!;
      const where = `turn ${at}`;
      assert.deepEqual(flat(body), flat(payload), where);
      assert.deepEqual(body.system.slice(2).map((b: Json) => b.text), payload.system.map((b: Json) => b.text), where);
      assert.deepEqual(plain(body.tools ?? []), plain(byName(payload.tools ?? [])), where);
      assert.deepEqual(plain(body.thinking), plain(payload.thinking), where);
      assert.equal(effort(body), effort(payload), where);
      messages.push(answer);
      if (said.stop) messages.push(result(`toolu_${at}`, `File ${at}`));
    }
  }
});

test("another request of the session does not get in the way", async () => {
  const pi = session();
  const messages: ai.Message[] = [user("One")];
  api.script({ blocks: [text("1")] });
  messages.push(await pi.ask(messages));
  // Asked at the same time, and answered later.
  api.script({ blocks: [text("2")] }, { blocks: [text("aside")], pace: 30 });
  const next = pi.ask([...messages, user("Two")]);
  while (!api.asked.length) await new Promise((done) => setTimeout(done, 5));
  const aside = pi.ask([...messages, user("By the way")]);
  messages.push(user("Two"), await next);
  await aside;
  api.script({ blocks: [text("3")] });
  messages.push(user("Three"), await pi.ask([...messages, user("Three")]));
  await pi.ask([...messages, user("Four")]);
  const words = spoken(api.asked.at(-1)!.body).map((m: Json) => m.content[0].text);
  assert.deepEqual(words, ["One", "1", "Two", "2", "Three", "3", "Four"]);
});

test("a changed system prompt and changed tools count at once", async () => {
  const pi = session();
  const messages = await toolsUsed(pi);
  api.script({ blocks: [text("ok")] });
  const update: ai.SystemMessage = { role: "system", content: "Be brief.", toolsRemoved: [{ name: "bash" }], timestamp: 0 };
  await pi.ask([...messages, update, user("Next")]);
  const { system, tools } = api.asked[0]!.body;
  assert.equal(system.at(-1).text, `${systemPrompt}\n\nBe brief.`);
  assert.deepEqual(tools.map((t: Json) => t.name), ["read"]);
  assert.equal(spoken(api.asked[0]!.body).length, 7);
});

test("recordings that do not fit are left aside", async (t) => {
  const pi = session();
  const messages = [...(await toolsUsed(pi)), user("Next")];
  const spoil = (change: (answer: conversation.Answer) => void) => {
    const branch = structuredClone(pi.branch);
    change((branch.at(-1) as unknown as { data: conversation.Answer }).data);
    return session(branch);
  };
  const cases = {
    "an entry is missing": spoil((answer) => (answer.uuid = randomUUID())),
    "earlier ones are missing": session(pi.branch.slice(1)),
    "it is empty": spoil((answer) => ((answer.after = undefined), (answer.entries = []))),
  };
  for (const [name, broken] of Object.entries(cases))
    await t.test(name, async () => {
      api.script({ blocks: [text("ok")] });
      const { stopReason, errorMessage } = await broken.ask(messages);
      assert.equal(stopReason, "stop", errorMessage);
      assert.equal(api.asked.length, 1);
      assert.equal(spoken(api.asked[0]!.body).length, 7);
    });
  await t.test("the API objects", async () => {
    api.script({ status: 400, type: "invalid_request_error", message: "messages.1: no" });
    const refused = session(structuredClone(pi.branch));
    const { errorMessage } = await refused.ask(messages);
    assert.match(errorMessage!, /messages\.1: no/);
    const sessions = new Set(api.asked.map(({ headers }) => headers["x-claude-code-session-id"]));
    assert.equal(sessions.size, 2);
  });
});

test("side requests leave no trace", async () => {
  const pi = session();
  const messages = await toolsUsed(pi);
  const kept = pi.branch.length;
  const asked = plain(api.asked[2]!.body);
  // How pi keeps a cache warm: the last request again, with one token to answer.
  api.script({ blocks: [text("Y")], stop: "max_tokens" });
  await pi.ask(messages.slice(0, -1), { maxTokens: 1, disableContinuation: true });
  const { max_tokens, metadata, ...warm } = plain(api.asked[0]!.body);
  assert.equal(max_tokens, 1);
  assert.deepEqual([warm.messages, warm.tools, warm.thinking], [asked.messages, asked.tools, asked.thinking]);
  api.script({ blocks: [text("A summary.")] });
  await pi.ask([user("Summarize")], { cacheRetention: "none" });
  assert.equal(pi.branch.length, kept);
});

test("one question is one request, whatever the answer", async (t) => {
  const again = { blocks: [text("AGAIN")] };
  const cases = {
    stop: { said: { blocks: [text("ok")] }, stopReason: "stop" },
    "several tools": { said: { blocks: [call("toolu_a"), call("toolu_b"), call("toolu_c")], stop: "tool_use" }, stopReason: "toolUse" },
    "cut off": { said: { blocks: [text("cut")], stop: "max_tokens" }, stopReason: "length" },
    "cut off in thought": { said: { blocks: [thought(0)], stop: "max_tokens" }, stopReason: "length" },
    "cut off in a call": { said: { blocks: [call("toolu_a", '{"path": "a')], stop: "max_tokens" }, stopReason: "length" },
    refused: { said: { blocks: [text("I")], stop: "refusal" }, stopReason: "error" },
    "refused for free": { said: { blocks: [], stop: "refusal", usage: { input_tokens: 0, output_tokens: 0 } }, stopReason: "error" },
    empty: { said: { blocks: [] }, stopReason: "stop" },
    "only thought": { said: { blocks: [thought(0)] }, stopReason: "stop" },
    paused: { said: { blocks: [text("so far")], stop: "pause_turn" }, stopReason: "stop" },
  };
  for (const [name, { said, stopReason }] of Object.entries(cases))
    await t.test(name, async () => {
      api.script(said, again);
      const message = await session().ask([user("go")]);
      assert.equal(api.asked.length, 1);
      assert.equal(message.stopReason, stopReason, message.errorMessage);
      assert.doesNotMatch(JSON.stringify(message.content), /AGAIN/);
      const blocks = message.content.map(({ type }) => type.replace("toolCall", "tool_use"));
      assert.deepEqual(blocks, said.blocks.map(({ type }) => type));
    });
});

test("only pi answers tool calls", async (t) => {
  const cases = {
    "an unknown tool": call("toolu_a", { x: 1 }, "nope"),
    "broken arguments": call("toolu_a", '{"path": }'),
    "a slow answer": call("toolu_a"),
  };
  for (const [name, first] of Object.entries(cases))
    await t.test(name, async () => {
      const pi = session();
      const slow = name === "a slow answer" ? { pace: 60 } : {};
      api.script({ blocks: [first, call("toolu_b", { path: "b".repeat(400) })], stop: "tool_use", ...slow }, { blocks: [text("ok")] });
      const messages: ai.Message[] = [user("go")];
      messages.push(await pi.ask(messages), result("toolu_a", "pi says a"), result("toolu_b", "pi says b"));
      messages.push(await pi.ask(messages), user("next"));
      await pi.ask(messages);
      const results = spoken(api.asked[2]!.body)[2].content;
      assert.deepEqual(results.map((b: Json) => b.content[0].text), ["pi says a", "pi says b"]);
    });
});

test("failures reach pi as the API's", async (t) => {
  const soon = Math.floor(Date.now() / 1000) + 3600;
  const cases = {
    "rate limited": { said: { status: 429, type: "rate_limit_error", message: "Slow down" }, retry: true },
    overloaded: { said: { status: 529, type: "overloaded_error", message: "Overloaded" }, retry: true },
    "server error": { said: { status: 500, type: "api_error", message: "Internal server error" }, retry: true },
    "bad request": { said: { status: 400, type: "invalid_request_error", message: "messages.0: no" }, retry: false },
    "plan used up": {
      said: { status: 429, type: "rate_limit_error", message: "Limited", headers: { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": String(soon), "anthropic-ratelimit-unified-representative-claim": "five_hour" } },
      retry: false,
    },
    "too long": { said: { status: 400, type: "invalid_request_error", message: "prompt is too long: 1213462 tokens > 1000000 maximum" }, retry: false, overflow: true },
    "too large": { said: { status: 413, type: "request_too_large", message: "Request exceeds the maximum size" }, retry: false, overflow: true },
    "connection lost": { said: { blocks: [text("Hello there, my friend")], breaksAfter: 0 }, retry: true },
    "lost halfway": { said: { blocks: [text("Hello there, my friend")], breaksAfter: 3 }, retry: true },
    "overloaded halfway": { said: { blocks: [text("Hello there, my friend")], breaksAfter: 3, error: { type: "overloaded_error", message: "Overloaded" } }, retry: true },
  };
  for (const [name, { said, retry, ...more }] of Object.entries(cases))
    await t.test(name, async () => {
      api.script(said);
      const statuses: number[] = [];
      const pi = session();
      const message = await pi.ask([user("go")], { onResponse: ({ status }) => void statuses.push(status) });
      assert.equal(message.stopReason, "error");
      assert.equal(ai.isRetryableAssistantError(message), retry, message.errorMessage);
      assert.equal(ai.isContextOverflow(message, 1e6), "overflow" in more, message.errorMessage);
      if ("status" in said) assert.deepEqual(statuses, [said.status]);
      assert.equal(pi.branch.length, 0);
    });
  await t.test("signed out", async () => {
    api.script({ blocks: [text("ok")] });
    const { CLAUDE_CODE_OAUTH_TOKEN, ...signedOut } = env;
    const message = await session().ask([user("go")], { env: { ...signedOut, CLAUDE_SECURESTORAGE_CONFIG_DIR: home } });
    assert.match(message.errorMessage!, /^401 .*`claude auth login`/);
  });
  await t.test("retries are pi-ai's", async () => {
    const overloaded = { status: 529, type: "overloaded_error", message: "Overloaded" };
    api.script(overloaded, { blocks: [text("ok")] });
    assert.equal((await session().ask([user("go")], { maxRetries: 1 })).stopReason, "stop");
    assert.equal(api.asked.length, 2);
  });
});

test("an answer near the end of the window is not Claude Code's to refuse", async () => {
  const pi = session();
  api.script({ blocks: [text("ok")], usage: { input_tokens: 999_000 } });
  const messages: ai.Message[] = [user("go")];
  messages.push(await pi.ask(messages), user("next"));
  assert.equal((await pi.ask(messages)).stopReason, "stop");
  assert.equal(api.asked.length, 2);
});

test("aborting ends the request at once", async (t) => {
  const long = { blocks: [text("word ".repeat(2000))], pace: 20 };
  for (const [name, said, when] of [
    ["before the answer", undefined, "asked"],
    ["during the answer", long, "text_delta"],
  ] as const)
    await t.test(name, async () => {
      api.script(said);
      const pi = session();
      const controller = new AbortController();
      const stream = pi.stream([user("go")], { signal: controller.signal });
      if (when === "asked") while (!api.asked.length) await new Promise((done) => setTimeout(done, 10));
      else for await (const { type } of stream) if (type === when) break;
      const since = performance.now();
      controller.abort();
      assert.equal((await stream.result()).stopReason, "aborted");
      while (!api.asked[0]!.cut) await new Promise((done) => setTimeout(done, 5));
      assert.ok(performance.now() - since < 1000);
      assert.equal(pi.branch.length, 0);
    });
});

test("pi quits at once, and nothing is left behind", async () => {
  const pi = session();
  await toolsUsed(pi);
  api.script({ blocks: [text("word ".repeat(2000))], pace: 20 });
  for await (const { type } of pi.stream([user("go")])) if (type === "text_delta") break;
  const since = performance.now();
  await pi.end();
  assert.ok(performance.now() - since < 1000);
  assert.deepEqual(await readdir(temporary), []);
  // Where Claude Code keeps temporary files unless told otherwise.
  const elsewhere = await readdir(`/tmp/claude-${process.getuid?.()}`).catch(() => []);
  assert.deepEqual(elsewhere.filter((name) => name.includes("claude-agent-sdk-test")), []);
});

test("an SDK that takes no history is told the conversation as text", () => {
  const { past, prompt } = conversation.told(
    conversation.split([
      { role: "user", content: "Read a" },
      { role: "assistant", content: [{ type: "text", text: "Sure." }, { type: "tool_use", id: "toolu_a", name: "read", input: { path: "a" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_a", content: "A", is_error: true }, { type: "text", text: "Go on" }] },
    ]),
  );
  assert.deepEqual(past, []);
  assert.ok(prompt.every(({ type }) => type === "text"));
  assert.equal(
    prompt.map((block) => (block as { text: string }).text).join("\n"),
    `This is the conversation so far. You are the assistant in it.
<conversation>
<user>
Read a
</user>
<assistant>
Sure.
<tool_call id="toolu_a" name="read">{"path":"a"}</tool_call>
</assistant>
</conversation>
It goes on:
<tool_result id="toolu_a" error="true">
A
</tool_result>
Go on`,
  );
});
