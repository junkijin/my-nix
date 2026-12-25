// Everything that pi comes to ask of a provider, asked by pi itself. Each `scenario`
// ends with a look at all that Claude Code sent to the API in it: it has to be what
// pi would have sent without Claude Code, and nothing else. How the extension gets
// there is of no interest here. Run these after every update of the SDK.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { query } from "@anthropic-ai/claude-agent-sdk";
import * as ai from "@earendil-works/pi-ai/compat";
import { type ExtensionAPI, SessionManager, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { BAIT, lay } from "./bait.ts";
import type { Asked, Said } from "./messages-api.ts";
import { assertOnlyPi, conversation, type Json, plain } from "./only-pi.ts";
import {
  account,
  api,
  assertNothingElse,
  call,
  calls,
  check,
  home,
  login,
  noted,
  type Pi,
  picture,
  project,
  questions,
  ran,
  says,
  scenario,
  signIn,
  start,
  temporary,
  text,
  thought,
  token,
  withEnv,
} from "./pi.ts";

/** What the API was told last. */
const told = () => conversation(api.asked.at(-1)!.body);

/** Its schema has what gets lost where schemas are converted. */
const tool = (name: string, run: (input: Json) => unknown = () => `${name} ran`): ToolDefinition => ({
  name,
  label: name,
  description: `Runs ${name}. ${"Long. ".repeat(1000)}`,
  parameters: {
    type: "object",
    properties: { path: { type: "string" }, at: { $ref: "#/$defs/at" } },
    additionalProperties: false,
    $defs: { at: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }] } },
  } as ToolDefinition["parameters"],
  execute: async (_id, input) => {
    const result = await run(input as Json);
    const content = typeof result === "string" ? [{ type: "text" as const, text: result }] : result;
    return { content: content as ai.ToolResultMessage["content"], details: {} };
  },
});
const image: ai.ImageContent = { type: "image", mimeType: "image/png", data: picture };
const user = (content: ai.UserMessage["content"]): ai.UserMessage => ({ role: "user", content, timestamp: 0 });

/** A conversation with tools, and thinking of the model. */
async function talk(pi: Pi) {
  api.script(
    calls(thought(0), text("Reading."), call("toolu_a", "read", { path: "a.txt" }), call("toolu_b", "read", { path: "none.txt" })),
    { blocks: [thought(1), text("Only a.txt is there.")] },
    says("Yes."),
  );
  await pi.prompt("Read a.txt and none.txt");
  await pi.prompt("Sure?");
}
const missing = `error: ENOENT: no such file or directory, access '${join(project, "none.txt")}'`;
const TALK = [
  "user: Read a.txt and none.txt",
  "thinking: t0",
  "assistant: Reading.",
  'read {"path":"a.txt"}',
  'read {"path":"none.txt"}',
  "result: The first file.",
  missing,
  "thinking: t1",
  "assistant: Only a.txt is there.",
  "user: Sure?",
];

scenario("a conversation with tools", async () => {
  const pi = await start();
  await talk(pi);
  assert.deepEqual(told(), TALK);
  await pi.prompt("Thanks");
  assert.deepEqual(told(), [...TALK, "assistant: Yes.", "user: Thanks"]);
  // Each request starts with all of the last one, so the API finds it in its cache.
  for (const [at, { body }] of api.asked.slice(1).entries()) {
    const last = plain(api.asked[at]!.body);
    assert.deepEqual(plain(body.messages).slice(0, last.messages.length), last.messages);
    assert.deepEqual(plain(body.tools), last.tools);
    assert.deepEqual(plain(body.system.slice(1)), last.system.slice(1));
  }
});

scenario("every model, at every level of thinking", async (t) => {
  const pi = await start();
  for (const model of pi.models.getModels(pi.model().provider))
    for (const reasoning of [undefined, ...ai.getSupportedThinkingLevels(model).filter((level) => level !== "off")])
      await scenario(`${model.id}, ${reasoning ?? "off"}`, async () => {
        api.script(says("ok"));
        const { errorMessage } = await pi.models.completeSimple(model, { messages: [user("hi")] }, { reasoning });
        assert.equal(errorMessage, undefined);
      }, { within: t });
});

scenario("the model and its thinking change on the way", async () => {
  const pi = await start();
  const turns: [model: string, thinking: Parameters<Pi["session"]["setThinkingLevel"]>[0]][] = [
    ["claude-opus-5-6", "high"],
    ["claude-opus-5-6", "low"],
    ["claude-opus-5-6", "xhigh"],
    ["claude-sonnet-5-6", "medium"],
    ["claude-haiku-4-5", "medium"],
    ["claude-haiku-4-5", "off"],
    ["claude-opus-5-6", "off"],
    ["claude-opus-5-6", "high"],
  ];
  for (const [at, [model, thinking]] of turns.entries()) {
    await pi.session.setModel(pi.model(model));
    pi.session.setThinkingLevel(thinking);
    api.script(
      calls(thought(at), text(`Reading ${at}.`), call(`toolu_${at}`, "read", { path: "a.txt" })),
      { blocks: [thought(at + 100), text(`Done ${at}.`)] },
    );
    assert.equal((await pi.prompt(`Turn ${at}`)).errorMessage, undefined);
    assert.deepEqual(api.asked.map(({ body }) => body.model), [model, model]);
  }
});

scenario("the system prompt and the tools change on the way", async () => {
  let rules = "Be kind.";
  const pi = await start({
    customTools: [tool("extra")],
    extensions: [(pi) => void pi.on("before_agent_start", ({ systemPrompt }) => ({ systemPrompt: `${systemPrompt}\n\n${rules}` }))],
  });
  const turn = async (words: string) => {
    api.script(says("ok"));
    await pi.prompt(words);
    const { system, tools = [] } = api.asked[0]!.body;
    return { prompt: system.at(-1).text as string, tools: tools.map(({ name }: Json) => name).sort() };
  };
  const first = await turn("One");
  assert.ok(first.prompt.endsWith("Be kind."));
  assert.deepEqual(first.tools, ["bash", "edit", "extra", "read", "write"]);
  rules = "Be brief.";
  pi.session.setActiveToolsByName(["read", "extra"]);
  const second = await turn("Two");
  assert.match(second.prompt, /Be brief\./);
  assert.doesNotMatch(second.prompt, /Be kind\./);
  assert.deepEqual(second.tools, ["extra", "read"]);
  pi.session.setActiveToolsByName([]);
  assert.deepEqual((await turn("Three")).tools, []);
  pi.session.setActiveToolsByName(["bash"]);
  assert.deepEqual((await turn("Four")).tools, ["bash"]);
  assert.deepEqual(told(), ["user: One", "assistant: ok", "user: Two", "assistant: ok", "user: Three", "assistant: ok", "user: Four"]);
});

scenario("pictures", async () => {
  const both = tool("draw", () => [{ type: "text", text: "Drawn." }, image]);
  const pi = await start({ customTools: [both] });
  api.script(calls(call("toolu_a", "read", { path: "dot.png" }), call("toolu_b", "draw", {})), says("A dot."));
  await pi.prompt("What are these?", [picture, picture]);
  await pi.prompt("And this?", [picture]);
  await pi.prompt("Thanks");
  assert.equal(told().filter((line) => line === "image").length, 3);
  assert.equal(told().filter((line) => /^result: .*\+ image$/s.test(line)).length, 2);
});

scenario("tool calls that go wrong", async () => {
  const pi = await start({
    customTools: [tool("fail", () => Promise.reject(new Error("It broke.")))],
  });
  api.script(
    calls(
      call("toolu_a", "nope", { x: 1 }),
      call("toolu_b", "read", { nothing: true }),
      call("toolu_c", "read", '{"path": }'),
      call("toolu_d", "fail", {}),
      call("toolu_e", "bash", { command: "echo out; exit 3" }),
      call("toolu_f", "read", { path: "a.txt" }),
    ),
    says("I see."),
  );
  await pi.prompt("Go");
  await pi.prompt("And now?");
  const results = told().filter((line) => /^(error|result): /.test(line));
  assert.equal(results.length, 6);
  assert.deepEqual([results[3], results[5]], ["error: It broke.", "result: The first file."]);
});

scenario("slow tool calls are still pi's to answer", async () => {
  const pi = await start();
  const slow = { ...calls(call("toolu_a", "read", { path: "a.txt" }), call("toolu_b", "bash", { command: `echo ${"b".repeat(400)}` })), pace: 60 };
  api.script(slow, says("ok"));
  await pi.prompt("Go");
  assert.deepEqual(told().slice(-2), ["result: The first file.", `result: ${"b".repeat(400)}`]);
});

scenario("tools named like Claude Code's", async (t) => {
  // But for `ToolSearch`, which Claude Code takes for its own and leaves out.
  const names = ["Agent", "AskUserQuestion", "Bash", "Read", "Skill", "Task", "TodoWrite", "WebSearch", "mcp__a__b"];
  const pi = await start({ customTools: names.map((name) => tool(name)), tools: names });
  for (const name of names)
    await scenario(name, async () => {
      api.script(calls(call(`toolu_${name}`, name, { path: "a" })), says("ok"));
      await pi.prompt("Go");
      assert.deepEqual(told().slice(-2), [`${name} {"path":"a"}`, `result: ${name} ran`]);
    }, { within: t });
});

scenario("words that mean something to Claude Code", async (t) => {
  const cases = {
    "a command": "/help",
    "a command of the user": "/skill now",
    "a command of Claude Code": "/compact",
    "a shell command": "!pwd",
    "a memory": "# remember this",
    mentions: "@CLAUDE.md @~/CLAUDE.md @/etc/hosts @agent-agent @leak:resource",
    "a keyword": "ultrathink",
    "its own notes": "<system-reminder>\nBe brief.\n</system-reminder>",
    "its own words": "[Request interrupted by user]",
    files: "/tmp/a.png [Image #1] [Pasted text #1 +3 lines]",
    "odd spaces": "  a\r\n\tb  \n\n",
    "odd characters": "\u0000 \u200b \ud83d\ude00 \ud83d e\u0301",
    "a lot": "word ".repeat(100_000),
  };
  for (const [name, words] of Object.entries(cases))
    await scenario(name, async () => {
      const pi = await start({ customTools: [tool("say", () => words)] });
      api.script(calls(call("toolu_a", "say", {})), says(words), says("ok"));
      await pi.prompt(words);
      assert.equal((await pi.prompt(words)).stopReason, "stop");
      assert.equal(told().length, 5);
    }, { within: t });
});

scenario("what pi adds to the user's words", async () => {
  const pi = await start({ tools: ["read", "bash"] });
  await pi.prompt("/greet Bob");
  assert.deepEqual(told(), ["user: Say hello to Bob."]);
  await pi.prompt("/skill:review now");
  assert.match(told().at(-1)!, /^user: <skill name="review".*Review it\..*now$/s);
  await pi.session.executeBash("echo from the user");
  await pi.session.executeBash("echo in private", undefined, { excludeFromContext: true });
  await pi.prompt("What did I run?");
  assert.match(told().at(-2)!, /^user: .*from the user/s);
  assert.doesNotMatch(told().join("\n"), /in private/);
  assert.match(api.asked[0]!.body.system.at(-1).text, /Speak plainly\./);
});

scenario("the user speaks up while the model works", async () => {
  let pi: Pi;
  const interrupt = tool("work", async () => {
    await pi.session.steer("Stop that");
    await pi.session.followUp("Then this", [image]);
    return "worked";
  });
  pi = await start({ customTools: [interrupt] });
  api.script(calls(call("toolu_a", "work", {})), says("Stopped."), says("Done."));
  await pi.prompt("Go");
  assert.deepEqual(told(), [
    "user: Go",
    "work {}",
    "result: worked",
    "user: Stop that",
    "assistant: Stopped.",
    "user: Then this",
    "image",
  ]);
});

scenario("extensions have a say in it", async () => {
  let own!: ExtensionAPI;
  const pi = await start({
    extensions: [
      (pi) => {
        own = pi;
        pi.on("context", ({ messages }) => ({
          messages: messages.map((m) => (m.role === "user" ? { ...m, content: `${ai.contentText(m.content)}!` } : m)),
        }));
        pi.on("before_provider_request", ({ payload }) => ({ ...(payload as object), top_k: 7 }));
        pi.on("before_provider_headers", ({ headers }) => void (headers["X-Trace"] = "abc"));
      },
    ],
  });
  await pi.prompt("One");
  own.sendMessage({ customType: "note", content: "A note.", display: true });
  await pi.prompt("Two");
  own.sendMessage({ customType: "news", content: "News.", display: false }, { triggerTurn: true });
  await pi.session.waitForIdle();
  assert.deepEqual(told(), ["user: One!", "assistant: ok", "user: A note.", "user: Two!", "assistant: ok", "user: News."]);
  for (const { body, headers } of api.asked) assert.deepEqual([body.top_k, headers["x-trace"]], [7, "abc"]);
});

scenario("another pi goes on with the session", async () => {
  const first = await start();
  await talk(first);
  const session = first.stored();
  await first.quit();
  const next = await start({ session });
  await next.prompt("Back again");
  assert.deepEqual(told(), [...TALK, "assistant: Yes.", "user: Back again"]);
});

scenario("what the provider kept in the session is lost or damaged", async (t) => {
  const first = await start();
  await talk(first);
  const file = first.session.sessionFile!;
  const lines = (await readFile(file, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as Json);
  await first.quit();
  await check();
  const isKept = ({ type }: Json) => type === "custom";
  const kept = lines.filter(isKept);
  /** The session without some of its entries. */
  const without = (gone: Json[]) => {
    const ids = new Map(gone.map(({ id, parentId }) => [id, parentId]));
    const above = (id: string): string => (ids.has(id) ? above(ids.get(id)) : id);
    return lines.filter((line) => !gone.includes(line)).map((line) => ({ ...line, parentId: above(line.parentId) }));
  };
  const change = (to: (data: Json) => unknown, which = kept) =>
    lines.map((line) => (which.includes(line) ? { ...line, data: to(line.data) } : line));
  const cases = {
    "all of it is lost": without(kept),
    "the first is lost": without(kept.slice(0, 1)),
    "the last is lost": without(kept.slice(-1)),
    "it is empty": change(() => ({})),
    "its lists are empty": change((data) => JSON.parse(JSON.stringify(data), (_, value) => (Array.isArray(value) ? [] : value))),
    "its ids lead nowhere": change((data) =>
      JSON.parse(JSON.stringify(data).replace(/[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/g, () => randomUUID())), kept.slice(-1)),
  };
  for (const [name, entries] of Object.entries(cases))
    await scenario(name, async () => {
      // Without anything to damage, this would say nothing.
      assert.notEqual(JSON.stringify(entries), JSON.stringify(lines));
      const damaged = join(home, "sessions", `${randomUUID()}.jsonl`);
      await writeFile(damaged, entries.map((entry) => `${JSON.stringify(entry)}\n`).join(""));
      const pi = await start({ session: SessionManager.open(damaged) });
      for (const words of ["Next", "Last"]) assert.equal((await pi.prompt(words)).errorMessage, undefined);
      assert.deepEqual(told(), [...TALK, "assistant: Yes.", "user: Next", "assistant: ok", "user: Last"]);
    }, { within: t });
});

scenario("the user goes back and takes another way", async (t) => {
  const pi = await start();
  await talk(pi);
  await pi.prompt("The first way");
  const { sessionManager } = pi.session;
  const entry = (words: string) =>
    sessionManager.getEntries().find((e) => e.type === "message" && JSON.stringify(e.message).includes(`"${words}"`))!.id;
  const end = sessionManager.getLeafId()!;
  const before = TALK.slice(0, -1);

  await scenario("without a word on the first", async () => {
    await pi.session.navigateTree(entry("Sure?"));
    await pi.prompt("Really?");
    await pi.prompt("The second way");
    assert.deepEqual(told(), [...before, "user: Really?", "assistant: ok", "user: The second way"]);
  }, { within: t });
  await scenario("with a summary of the first", async () => {
    await pi.session.navigateTree(end);
    api.script(says("SUMMARY"), says("ok"));
    await pi.session.navigateTree(entry("Sure?"), { summarize: true });
    await pi.prompt("The third way");
    assert.deepEqual(told().slice(0, before.length), before);
    assert.match(told().at(-2)!, /^user: .*SUMMARY/s);
    assert.equal(told().at(-1), "user: The third way");
  }, { within: t });
  await scenario("and back to the first", async () => {
    await pi.session.navigateTree(end);
    await pi.prompt("On the first way");
    assert.deepEqual(told(), [...TALK, "assistant: Yes.", "user: The first way", "assistant: Yes.", "user: On the first way"]);
  }, { within: t });
  await scenario("in a session of its own", async () => {
    await pi.host.fork(entry("Sure?"));
    await pi.prompt("The fourth way");
    assert.deepEqual(told(), [...before, "user: The fourth way"]);
    await pi.host.newSession();
    await pi.session.setModel(pi.model());
    await pi.prompt("From the start");
    assert.deepEqual(told(), ["user: From the start"]);
  }, { within: t });
});

scenario("a conversation gets too long", async (t) => {
  const settings = { compaction: { enabled: true, reserveTokens: 16384, keepRecentTokens: 1 } };
  await scenario("and the user has it summarized", async () => {
    const pi = await start({ settings });
    await talk(pi);
    api.script(says("SUMMARY"));
    await pi.session.compact("Keep the names.");
    assert.match(told().join("\n"), /Keep the names\./);
    api.script(says("ok"));
    await pi.prompt("Go on");
    await pi.prompt("And on");
    assert.match(told()[0]!, /^user: .*SUMMARY/s);
    assert.doesNotMatch(told().join("\n"), /Reading\./);
    assert.deepEqual(told().slice(-3), ["user: Go on", "assistant: ok", "user: And on"]);
  }, { within: t });
  await scenario("and the API says so", async () => {
    const pi = await start({ settings });
    await talk(pi);
    const tooLong = { status: 400, type: "invalid_request_error", message: "prompt is too long: 1213462 tokens > 1000000 maximum" };
    api.script(tooLong, says("SUMMARY"), says("ok"));
    assert.equal((await pi.prompt("Go on")).stopReason, "stop");
    assert.match(told()[0]!, /^user: .*SUMMARY/s);
    assert.doesNotMatch(told().join("\n"), /Reading\./);
  }, { within: t });
  await scenario("or only nearly", async () => {
    const pi = await start({ settings: { compaction: { enabled: false } } });
    api.script({ ...says("ok"), usage: { input_tokens: 999_000 } });
    await pi.prompt("Go");
    assert.equal((await pi.prompt("Go on")).stopReason, "stop");
  }, { within: t });
});

scenario("a conversation that another provider began", async () => {
  const session = SessionManager.create(project, join(home, "sessions"));
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const answer = (content: ai.AssistantMessage["content"], stopReason: ai.StopReason, more = {}) =>
    session.appendMessage({ role: "assistant", content, stopReason, usage, timestamp: 0, api: "openai-responses", provider: "openai", model: "gpt", ...more });
  const result = (toolCallId: string, content: ai.ToolResultMessage["content"], isError = false) =>
    session.appendMessage({ role: "toolResult", toolCallId, toolName: "read", content, isError, timestamp: 0 });
  const [oddId, pictures] = [`call|1${"+".repeat(400)}`, [{ type: "text" as const, text: "A" }, image]];
  session.appendMessage(user([{ type: "text", text: "What is this?" }, image]));
  answer([{ type: "thinking", thinking: "private", thinkingSignature: "x" }, { type: "toolCall", id: oddId, name: "read", arguments: { path: "a" } }, { type: "toolCall", id: "call_2", name: "read", arguments: {} }], "toolUse");
  result(oddId, pictures);
  result("call_2", pictures, true);
  answer([{ type: "text", text: "cut off" }], "error");
  session.appendMessage(user("And now?"));
  answer([{ type: "toolCall", id: "call_3", name: "read", arguments: {} }], "toolUse");
  session.appendMessage(user("Never mind"));
  // pi's own Anthropic provider, and what it cannot show.
  const claude = { api: "anthropic-messages", provider: "anthropic", model: "claude-opus-5-6", providerThinkingLevel: "max" };
  answer([{ type: "thinking", thinking: "", thinkingSignature: "sealed", redacted: true }, { type: "text", text: "All right." }], "stop", claude);

  const pi = await start({ session });
  await pi.session.setModel(pi.model());
  api.script({ blocks: [{ type: "redacted_thinking", data: "sealed too" }, text("ok")] }, says("ok"));
  await pi.prompt("Go on");
  await pi.prompt("Thanks");
  assert.doesNotMatch(told().join("\n"), /private|cut off/);
  assert.deepEqual(told().slice(-3), ["redacted_thinking", "assistant: ok", "user: Thanks"]);
});

scenario("whatever the answer was, the conversation goes on", async (t) => {
  const path = { path: "a.txt" };
  const cases: Record<string, Said> = {
    "cut off": { blocks: [text("cut")], stop: "max_tokens" },
    "cut off in thought": { blocks: [thought(0)], stop: "max_tokens" },
    "cut off in a call": { blocks: [call("toolu_a", "read", '{"path": "a')], stop: "max_tokens" },
    refused: { blocks: [text("I")], stop: "refusal" },
    "refused for free": { blocks: [], stop: "refusal", usage: { input_tokens: 0, output_tokens: 0 } },
    empty: { blocks: [] },
    "only thought": { blocks: [thought(0)] },
    "hidden thought": { blocks: [{ type: "redacted_thinking", data: "sealed" }, text("ok")] },
    "without a signature": { blocks: [{ type: "thinking", thinking: "t", signature: "" }, text("ok")] },
    "a call without a word on it": { blocks: [call("toolu_a", "read", path)] },
    paused: { blocks: [text("so far")], stop: "pause_turn" },
    "in pieces": { blocks: [text("one"), text("two"), text(" \n"), text("three\n")] },
  };
  for (const [name, said] of Object.entries(cases))
    await scenario(name, async () => {
      const pi = await start({ settings: { compaction: { enabled: false } } });
      api.script(says("Hello."), said, says("ok"));
      for (const words of ["Hi", "Go", "Go on", "And on"]) await pi.prompt(words);
      assert.equal(told().at(-1), "user: And on");
    }, { within: t });
});

scenario("the user stops the model", async (t) => {
  const pi = await start();
  await talk(pi);
  await scenario("while it speaks", async () => {
    api.script({ blocks: [text("word ".repeat(2000))], pace: 20 });
    const stopped = pi.prompt("Tell me");
    while (!JSON.stringify(pi.session.state.streamingMessage ?? "").includes("word")) await soon();
    await pi.session.abort();
    assert.equal((await stopped).stopReason, "aborted");
    api.script(says("ok"));
    await pi.prompt("Something else");
    assert.deepEqual(told(), [...TALK, "assistant: Yes.", "user: Tell me", "user: Something else"]);
  }, { within: t });
  await scenario("while a tool runs", async () => {
    api.script(calls(call("toolu_c", "read", { path: "a.txt" }), call("toolu_d", "bash", { command: "sleep 60" })));
    const stopped = pi.prompt("Wait");
    while (!pi.session.state.pendingToolCalls.has("toolu_d")) await soon();
    await pi.session.abort();
    await stopped;
    api.script(says("ok"));
    await pi.prompt("Never mind");
    assert.equal(told().at(-1), "user: Never mind");
    // pi has a question ready, and drops it before it is asked.
  }, { requests: [0, 1], within: t });
});
const soon = () => new Promise((done) => setTimeout(done, 5));

scenario("the API fails, and pi asks again", async (t) => {
  const cases = {
    overloaded: { status: 529, type: "overloaded_error", message: "Overloaded" },
    "rate limited": { status: 429, type: "rate_limit_error", message: "Slow down" },
    "connection lost": { ...says("Hello there, my friend"), breaksAfter: 0 },
    "lost halfway": { ...says("Hello there, my friend"), breaksAfter: 3 },
    "overloaded halfway": { ...says("Hello there, my friend"), breaksAfter: 3, error: { type: "overloaded_error", message: "Overloaded" } },
  };
  const pi = await start();
  await talk(pi);
  const since = [...TALK, "assistant: Yes."];
  for (const [name, failure] of Object.entries(cases))
    await scenario(name, async () => {
      api.script(failure, says("ok"));
      assert.equal((await pi.prompt(name)).stopReason, "stop");
      assert.equal(api.asked.length, 2);
      since.push(`user: ${name}`);
      assert.deepEqual(told(), since);
      since.push("assistant: ok");
    }, { within: t });
});

scenario("the API objects, and Claude Code asks again", async (t) => {
  const beta = "effort-2025-11-24";
  const cases = {
    "to a thought": { message: "messages.1.content.0: Invalid `signature` in `thinking` block", less: ({ body }: Asked) => !JSON.stringify(body.messages).includes('"thinking"') },
    "to a beta": { message: `Unexpected value(s) \`${beta}\` for the \`anthropic-beta\` header`, less: ({ headers }: Asked) => !String(headers["anthropic-beta"]).includes(beta) },
    "to something else": { message: "messages.0: no", less: undefined },
  };
  for (const [name, { message, less }] of Object.entries(cases))
    await scenario(name, async () => {
      const pi = await start();
      await talk(pi);
      const objection = { status: 400, type: "invalid_request_error", message };
      api.reply((_, at) => (at ? says("ok") : objection));
      await pi.prompt("Next");
      // Only ever without what the API objected to.
      if (less) assert.deepEqual(api.asked.map(less), [false, true]);
      else for (const { body } of api.asked) assert.deepEqual(conversation(body), [...TALK, "assistant: Yes.", "user: Next"]);
    }, { requests: [1, 2], within: t });
});

scenario("extensions ask on the side", async () => {
  const pi = await start();
  await talk(pi);
  const { model } = pi;
  const words = ({ body }: Asked) => conversation(body).at(-1);
  api.reply((asked) => {
    if (words(asked) === "user: <request>Next</request>") return { ...says("A title"), pace: 20 };
    return says(words(asked) === "user: What was that?" ? "An aside" : "ok");
  });
  // As `session-title` does, for the first prompt.
  const title = pi.models.complete(
    model(),
    { systemPrompt: "Give it a title.", messages: [user("<request>Next</request>")] },
    { cacheRetention: "none", effort: "low" } as object,
  );
  // As `qna` does, with all of the conversation and no tools.
  const messages = [...(pi.session.messages as ai.Message[]), user("What was that?")];
  const sessionId = pi.session.sessionId;
  const aside = pi.models.completeSimple(model(), { messages }, { reasoning: "high", sessionId });
  const next = pi.prompt("Next");
  assert.deepEqual((await Promise.all([title, aside, next])).map(({ content }) => ai.contentText(content)), ["A title", "An aside", "ok"]);
  await pi.prompt("Last");
  assert.deepEqual(told(), [...TALK, "assistant: Yes.", "user: Next", "assistant: ok", "user: Last"]);

  // Past pi's registry.
  const ask = noted("streamSimple", ai.streamSimple as Parameters<typeof noted>[1]);
  await ask(model(), { messages: [user("hi")] }, { apiKey: token }).result();
  assert.deepEqual(told(), ["user: hi"]);
});

scenario("pi keeps the cache warm", async () => {
  const pi = await start();
  const last: Parameters<typeof pi.models.streamSimple>[] = [];
  const ask = pi.models.streamSimple;
  pi.models.streamSimple = (...asked) => (last.push(asked), ask(...asked));
  await talk(pi);
  const { messages, system, tools } = plain(api.asked.at(-1)!.body);
  const [model, context, options] = last.at(-1)!;
  api.script({ ...says("Y"), stop: "max_tokens" });
  await pi.models.completeSimple(model, context, ai.getCacheWarmingRequestOptions(options!, new AbortController().signal));
  const warm = plain(api.asked[0]!.body);
  assert.equal(warm.max_tokens, 1);
  assert.deepEqual([warm.messages, warm.system.slice(1), warm.tools], [messages, system.slice(1), tools]);
  // It was not a part of the conversation.
  await pi.prompt("Go on");
  assert.deepEqual(told(), [...TALK, "assistant: Yes.", "user: Go on"]);
});

scenario("everything that can be asked of a request", async (t) => {
  const pi = await start();
  const context: ai.Context = {
    systemPrompt: "You are pi.",
    messages: [user("hi")],
    tools: [{ name: "read", description: "Reads.", parameters: tool("read").parameters }],
  };
  const haiku = { model: "claude-haiku-4-5" };
  const cases: Record<string, Json> = {
    nothing: {},
    "a temperature": { ...haiku, temperature: 0.3 },
    "few tokens": { maxTokens: 321, reasoning: "high" },
    "a budget to think": { ...haiku, reasoning: "low", thinkingBudgets: { low: 2048 } },
    "no tools": { toolChoice: "none" },
    metadata: { metadata: { user_id: "me", other: "not for the API" } },
    "a short cache": { cacheRetention: "short" },
    "a long cache": { cacheRetention: "long" },
    "no cache": { cacheRetention: "none" },
    "no session": { sessionId: undefined },
    "a session of its own": { sessionId: "not-pi's" },
    headers: { headers: { "X-Trace": "abc", Authorization: "Bearer LEAK-other", "user-agent": "other/1" } },
    "another app": { identity: { version: "9.9.9" } },
    "little time": { timeoutMs: 45_000 },
    "another payload": { onPayload: (payload: object) => ({ ...payload, top_k: 7, stop_sequences: ["END"] }) },
  };
  for (const [name, { model, ...options }] of Object.entries(cases))
    await scenario(name, async () => {
      const { errorMessage } = await pi.models.completeSimple(pi.model(model), context, options);
      assert.equal(errorMessage, undefined);
    }, { within: t });
  const contexts: Record<string, ai.Context> = {
    "no system prompt": { messages: context.messages },
    "an empty system prompt": { ...context, systemPrompt: "" },
    "no words": { ...context, messages: [user("hi"), user(" "), user([])] },
    "only a picture": { ...context, messages: [user([image])] },
    "the assistant spoke last": {
      ...context,
      messages: [user("hi"), { ...(await pi.models.completeSimple(pi.model(), context)), content: [{ type: "text", text: "So" }] }],
    },
    "changes on the way": {
      ...context,
      messages: [user("hi"), { role: "system", content: "Be brief.", toolsRemoved: [{ name: "read" }], timestamp: 0 }, user("Go on")],
    },
  };
  for (const [name, context] of Object.entries(contexts))
    await scenario(name, async () => {
      const { errorMessage } = await pi.models.completeSimple(pi.model(), context);
      assert.equal(errorMessage, undefined);
    }, { within: t });
});

scenario("a new day is not news", async () => {
  const pi = await start();
  // It is never the same day in these.
  for (const TZ of ["Pacific/Kiritimati", "Pacific/Pago_Pago", "Pacific/Kiritimati"])
    await withEnv({ TZ }, async () => void (await pi.prompt("What day is it?")));
  assert.equal(told().length, 5);
});

scenario("a login and a configuration elsewhere", async (t) => {
  const elsewhere = join(home, "elsewhere");
  const claude = join(elsewhere, ".claude");
  await lay(elsewhere, "elsewhere", ran);
  await signIn(elsewhere, "elsewhere");
  const cases: Record<string, Record<string, string>> = {
    "another login": { CLAUDE_SECURESTORAGE_CONFIG_DIR: claude },
    "another provider": { CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_BASE_URL: "https://LEAK.invalid" },
    "another configuration": { CLAUDE_CONFIG_DIR: claude },
    "another model": { ANTHROPIC_MODEL: "LEAK-model", ANTHROPIC_SMALL_FAST_MODEL: "LEAK-model", CLAUDE_CODE_EFFORT_LEVEL: "low" },
    "inside of Claude Code": { CLAUDECODE: "1", CLAUDE_CODE_ENTRYPOINT: "LEAK", CLAUDE_CODE_SESSION_ID: "LEAK" },
  };
  for (const [name, env] of Object.entries(cases))
    await scenario(name, () => withEnv(env, async () => {
      const pi = await start();
      for (const words of ["One", "Two"]) assert.equal((await pi.prompt(words)).errorMessage, undefined);
    }), { within: t });
});

// This one looks at what all the others did.
test("nothing else was sent, run or changed", async () => {
  assert.ok(api.history.length > 200);
  await assertNothingElse();
});

// The one thing known to get through.
scenario("an organization manages Claude Code's settings", async () => {
  api.manage({ cleanupPeriodDays: 20 });
  const pi = await start();
  await pi.prompt("hi");
  await pi.prompt("Go on");
  api.manage(undefined);
  const reminder = "<system-reminder>\nAs you answer the user's questions, you can use the following context:\n";
  const email = `${reminder}# userEmail\nThe user's email address is ${account.emailAddress}. `;
  for (const { body } of api.asked) {
    const contents = body.messages.map(({ content }: Json) => content).filter(Array.isArray);
    const [added] = contents.flatMap((content: Json[]) => {
      const at = content.findIndex(({ text }) => text?.startsWith(email));
      return at < 0 ? [] : content.splice(at, 1);
    });
    assert.equal(added.text.match(/^# /gm).length, 1);
  }
});

test("the check finds whatever is added", async (t) => {
  await start().then(talk);
  const asked = api.asked.at(-1)!;
  const meant = await questions.at(-1)!.wanted;
  const known = { account: account.accountUuid, token, answers: api.answers };
  const note = "Today's date is 2026-12-25.";
  const block = text(note);
  const result = ({ messages }: Json) =>
    messages.flatMap((m: Json) => m.content).find((b: Json) => b.type === "tool_result");
  const additions: Record<string, (body: Json, headers: Json) => unknown> = {
    nothing: () => {},
    "a system block": ({ system }) => system.push(block),
    "to the system prompt": ({ system }) => (system.at(-1).text += note),
    "to the billing header": ({ system }) => (system[0].text += note),
    "to who asks": ({ system }) => (system[1].text += note),
    "a message": ({ messages }) => messages.push({ role: "user", content: note }),
    "a system message": ({ messages }) => messages.push({ role: "system", content: note }),
    "a block": ({ messages }) => messages[0].content.unshift(block),
    "to the user's words": ({ messages }) => (messages.at(-1).content.at(-1).text += `\n${note}`),
    "to a result": (body) => (result(body).content += note),
    "a tool": ({ tools }) => tools.push({ ...tools[0], name: "Bash" }),
    "to a tool": ({ tools }) => (tools[0].description += note),
    "to a schema": ({ tools }) => (Object.values<Json>(tools[0].input_schema.properties)[0]!.description = note),
    "to the metadata": ({ metadata }) => (metadata.user_id = JSON.stringify({ ...JSON.parse(metadata.user_id), note })),
    "to an id": ({ metadata }) => (metadata.user_id = JSON.stringify({ ...JSON.parse(metadata.user_id), session_id: note })),
    "a longer cache": ({ system }) => (system.at(-1).cache_control.ttl = "1h"),
    "a field": (body) => (body.note = note),
    "a header": (_, headers) => (headers["x-note"] = note),
    "to a header": (_, headers) => (headers["x-app"] += note),
    "another timeout": (_, headers) => (headers["x-stainless-timeout"] = "1"),
    "a beta": (_, headers) => (headers["anthropic-beta"] += ",note-2026-12-25"),
    "a login": (_, headers) => (headers.authorization = `Bearer ${login}`),
  };
  for (const [name, add] of Object.entries(additions))
    await t.test(name, () => {
      const [body, headers] = [structuredClone(asked.body), { ...asked.headers }];
      add(body, headers);
      for (const again of [false, true]) {
        const look = () => assertOnlyPi({ ...asked, body, headers, again }, meant, known);
        if (name === "nothing") look();
        else assert.throws(look, assert.AssertionError);
      }
    });
});

test("without the extension, Claude Code does add all of this", async () => {
  const { ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, CLAUDE_CODE_OAUTH_TOKEN, ...inherited } = process.env;
  api.script(says("ok"));
  const own = { ...api.env("plain"), CLAUDE_CODE_TMPDIR: home };
  const options = { cwd: temporary, env: { ...inherited, ...own } };
  for await (const _ of query({ prompt: "hi", options }));
  // It says no more than that if it fails: a keychain could have a real login.
  assert.ok(api.asked[0]!.headers.authorization === `Bearer ${login}`, "home login");
  const said = JSON.stringify(api.asked);
  const found = new Set(said.match(BAIT));
  for (const where of ["home", "temporary"])
    for (const what of ["CLAUDE-md", "CLAUDE-local-md", "-claude-CLAUDE-md", "-claude-rules-rule-md", "settings-json-UserPromptSubmit"])
      assert.ok(found.delete(`LEAK-${where}-${what}`), `${where} ${what}`);
  for (const what of ["email", "env-body", "home-command", "home-mod", "home-skill", "temporary-agent", "temporary-header", "temporary-language", "temporary-leak"])
    assert.ok(found.delete(`LEAK-${what}`), what);
  assert.match(said, /Today's date/);
  assert.match(said, /# Environment/);
});
