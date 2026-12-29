// What pi gets from the provider besides requests that say the right thing: answers,
// failures, models, a login, and an end.
import assert from "node:assert/strict";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import * as ai from "@earendil-works/pi-ai/compat";
import type { Refused, Said } from "./messages-api.ts";
import type { Json } from "./only-pi.ts";
import { api, assertNothingElse, call, home, modelRuntime, noted, type Pi, PROVIDER, says, scenario, start, temporary, text, thought, token } from "./pi.ts";

const hi: ai.Context = { messages: [{ role: "user", content: "hi", timestamp: 0 }] };
const ask = (pi: Pi, options: ai.SimpleStreamOptions = {}, model = pi.model()) =>
  pi.models.completeSimple(model, hi, { reasoning: "high", ...options });
const until = async (done: () => unknown) => {
  while (!done()) await new Promise((next) => setTimeout(next, 5));
};

scenario("answers arrive as the API gave them", async (t) => {
  const pi = await start();
  const cases: Record<string, { said: Said; stopReason: ai.StopReason }> = {
    stop: { said: says("ok"), stopReason: "stop" },
    "several tools": { said: { blocks: [call("toolu_a", "read", {}), call("toolu_b", "bash", {}), call("toolu_c", "nope", {})], stop: "tool_use" }, stopReason: "toolUse" },
    "cut off": { said: { blocks: [text("cut")], stop: "max_tokens" }, stopReason: "length" },
    "cut off in thought": { said: { blocks: [thought(0)], stop: "max_tokens" }, stopReason: "length" },
    "cut off in a call": { said: { blocks: [call("toolu_a", "read", '{"path": "a')], stop: "max_tokens" }, stopReason: "length" },
    refused: { said: { blocks: [text("I")], stop: "refusal" }, stopReason: "error" },
    "refused for free": { said: { blocks: [], stop: "refusal", usage: { input_tokens: 0, output_tokens: 0 } }, stopReason: "error" },
    empty: { said: { blocks: [] }, stopReason: "stop" },
    "only thought": { said: { blocks: [thought(0)] }, stopReason: "stop" },
    paused: { said: { blocks: [text("so far")], stop: "pause_turn" }, stopReason: "stop" },
  };
  for (const [name, { said, stopReason }] of Object.entries(cases))
    await scenario(name, async () => {
      // Whatever Claude Code would like to add, this is the answer.
      api.script(said, says("AGAIN"));
      const [statuses, events]: [number[], string[]] = [[], []];
      const answer = await ask(pi, {
        onResponse: ({ status }) => void statuses.push(status),
        onProviderStreamEvent: (event) => void events.push((event as Json).type),
      });
      assert.equal(answer.stopReason, stopReason, answer.errorMessage);
      const types = answer.content.map(({ type }) => type.replace("toolCall", "tool_use"));
      assert.deepEqual(types, said.blocks.map(({ type }) => type));
      assert.doesNotMatch(JSON.stringify(answer.content), /AGAIN/);
      assert.deepEqual([statuses, events[0]], [[200], "message_start"]);
    }, { within: t });
});

scenario("a refusal says why, and pi does not ask again", async (t) => {
  const explanation = "This request was blocked under Anthropic's Usage Policy.";
  const refusal = { category: "cyber", explanation };
  const unexplained = "The model refused to complete the request";
  const cases: Record<string, { said: Said; errorMessage: string }> = {
    "before the answer": { said: { blocks: [], refusal }, errorMessage: explanation },
    "during the answer": { said: { blocks: [text("I")], refusal }, errorMessage: explanation },
    "during a thought": { said: { blocks: [thought(0)], refusal }, errorMessage: explanation },
    "without a reason": { said: { blocks: [] }, errorMessage: unexplained },
  };
  const pi = await start();
  for (const [name, { said, errorMessage }] of Object.entries(cases))
    await scenario(name, async () => {
      api.script({ ...said, stop: "refusal" }, says("AGAIN"));
      const answer = await pi.prompt(name);
      assert.deepEqual([answer.stopReason, answer.errorMessage], ["error", errorMessage]);
      assert.equal(api.asked.length, 1);
    }, { within: t });
});

scenario("a fallback of pi's catalog answers under its own name and price", async () => {
  const pi = await start();
  const model = pi.models.getModels(PROVIDER).find(({ compat }) => (compat as Json)?.allowedFallbackModels)!;
  const [fallback] = (model.compat as Json).allowedFallbackModels;
  api.script({ ...says("ok"), model: fallback.model, usage: { input_tokens: 1e6 } });
  const answer = await ask(pi, {}, model);
  assert.equal(answer.responseModel, fallback.model);
  assert.equal(answer.usage.cost.input, fallback.cost.input);
});

scenario("failures arrive as the API's", async (t) => {
  const pi = await start();
  const reset = String(Math.floor(Date.now() / 1000) + 3600);
  const spent = { "anthropic-ratelimit-unified-status": "rejected", "anthropic-ratelimit-unified-reset": reset, "anthropic-ratelimit-unified-representative-claim": "five_hour" };
  const hello = says("Hello there, my friend");
  const cases: Record<string, { said: Said | Refused; retry: boolean; overflow?: boolean }> = {
    "rate limited": { said: { status: 429, type: "rate_limit_error", message: "Slow down" }, retry: true },
    overloaded: { said: { status: 529, type: "overloaded_error", message: "Overloaded" }, retry: true },
    "server error": { said: { status: 500, type: "api_error", message: "Internal server error" }, retry: true },
    "bad request": { said: { status: 400, type: "invalid_request_error", message: "messages.0: no" }, retry: false },
    "plan used up": { said: { status: 429, type: "rate_limit_error", message: "Limited", headers: spent }, retry: false },
    "too long": { said: { status: 400, type: "invalid_request_error", message: "prompt is too long: 1213462 tokens > 1000000 maximum" }, retry: false, overflow: true },
    "too large": { said: { status: 413, type: "request_too_large", message: "Request exceeds the maximum size" }, retry: false, overflow: true },
    "connection lost": { said: { ...hello, breaksAfter: 0 }, retry: true },
    "lost halfway": { said: { ...hello, breaksAfter: 3 }, retry: true },
    "overloaded halfway": { said: { ...hello, breaksAfter: 3, error: { type: "overloaded_error", message: "Overloaded" } }, retry: true },
  };
  for (const [name, { said, retry, overflow = false }] of Object.entries(cases))
    await scenario(name, async () => {
      api.script(said);
      const statuses: number[] = [];
      const answer = await ask(pi, { onResponse: ({ status }) => void statuses.push(status) });
      assert.equal(answer.stopReason, "error");
      assert.equal(ai.isRetryableAssistantError(answer), retry, answer.errorMessage);
      assert.equal(ai.isContextOverflow(answer, 1e6), overflow, answer.errorMessage);
      if ("status" in said) assert.deepEqual(statuses, [said.status]);
    }, { within: t });
  await scenario("no way to the API", async () => {
    // Had it found another way, Anthropic would have refused the login.
    const { errorMessage } = await ask(pi, { env: { HTTPS_PROXY: "http://127.0.0.1:9" } });
    assert.match(errorMessage!, /^502 .*ECONNREFUSED/);
  }, { requests: [0], within: t });
  await scenario("token refused", async () => {
    api.script({ status: 401, type: "authentication_error", message: "Invalid bearer token" });
    assert.match((await ask(pi)).errorMessage!, /^401 .*Invalid bearer token/);
    // Claude Code tries again, but with no other login.
  }, { requests: [1, 2, 3], within: t });
  await scenario("as often as pi wants to try", async () => {
    api.script({ status: 529, type: "overloaded_error", message: "Overloaded" }, says("ok"));
    assert.equal((await ask(pi, { maxRetries: 1 })).stopReason, "stop");
  }, { requests: [2], within: t });
});

scenario("the only login is the one that pi is given", async () => {
  const models = await modelRuntime({ authPath: join(home, "no-auth.json") });
  const pi = await start({ models });
  assert.equal((await ask(pi)).stopReason, "error");
  await assert.rejects(pi.prompt("hi"), /No API key found/);
  // As an extension asks that calls pi-ai directly.
  const direct = noted("streamSimple", ai.streamSimple as Parameters<typeof noted>[1]);
  const outcome = async (options: object) => {
    try {
      return (await direct(pi.model(), hi, options).result()).stopReason;
    } catch {
      return "error";
    }
  };
  for (const options of [{}, { apiKey: "" }, { headers: { Authorization: `Bearer ${token}` } }])
    assert.equal(await outcome(options), "error");
  assert.equal(api.asked.length, 0);
  // The token is all that was missing.
  assert.equal(await outcome({ apiKey: token }), "stop");

  await models.login(PROVIDER, "api_key", { prompt: async () => token, notify: () => {} });
  assert.equal((await ask(pi)).stopReason, "stop");
  await models.logout(PROVIDER);
  assert.equal(await models.getAuth(PROVIDER), undefined);
}, { requests: [0, 1] });

scenario("models that came out after this pi arrive from pi.dev", async (t) => {
  const modelsStore = new ai.InMemoryModelsStore();
  const pi = await start({ models: await modelRuntime({ modelsStore, allowModelNetwork: true, refreshOnCreate: false }) });
  const ids = () => pi.models.getModels(PROVIDER).map(({ id }) => id);
  const known = ids();
  const { api: _, ...model } = pi.model();
  const published = [{ ...model, id: "claude-opus-99", provider: "anthropic" }];
  let modified = new Date(0).toUTCString();
  const fetched = t.mock.method(globalThis, "fetch", async () =>
    Response.json(published, { headers: { "last-modified": modified } }),
  );
  const refresh = (options = {}) => pi.models.refresh({ providers: [PROVIDER], ...options });
  // An answer that is older than this pi has nothing to add.
  await refresh({ force: true });
  assert.deepEqual(ids(), known);
  modified = new Date().toUTCString();
  await refresh();
  assert.deepEqual([fetched.mock.callCount(), ids()], [1, known]);
  await refresh({ force: true });
  assert.deepEqual([fetched.mock.callCount(), ids()], [2, ["claude-opus-99"]]);

  // The next pi starts with it, online or not.
  const next = await start({ models: await modelRuntime({ modelsStore }) });
  await next.models.refresh({ providers: [PROVIDER], allowNetwork: false });
  assert.deepEqual(next.models.getModels(PROVIDER), pi.models.getModels(PROVIDER));
  assert.equal(fetched.mock.callCount(), 2);
});

const long = { blocks: [text("word ".repeat(2000))], pace: 20 };

scenario("aborting ends the request at once", async (t) => {
  const pi = await start();
  for (const [name, said] of [["before the answer", undefined], ["during the answer", long]] as const)
    await scenario(name, async () => {
      api.script(said);
      const controller = new AbortController();
      const stream = pi.models.streamSimple(pi.model(), hi, { signal: controller.signal });
      if (said) for await (const { type } of stream) if (type === "text_delta") break;
      await until(() => api.asked.length);
      const since = performance.now();
      controller.abort();
      assert.equal((await stream.result()).stopReason, "aborted");
      await until(() => api.asked[0]!.cut);
      assert.ok(performance.now() - since < 1000);
    }, { within: t });
});

scenario("pi quits at once, and nothing is left behind", async () => {
  const before = await readdir(temporary);
  const pi = await start();
  await pi.prompt("One");
  api.script(long);
  void pi.prompt("Two").catch(() => {});
  await until(() => JSON.stringify(pi.session.state.streamingMessage ?? "").includes("word"));
  const since = performance.now();
  await pi.quit();
  assert.ok(performance.now() - since < 1000);
  assert.deepEqual(await readdir(temporary), before);
  // pi's own are in `sessions`.
  const records = (await readdir(home, { recursive: true })).filter((name) => name.endsWith(".jsonl"));
  assert.deepEqual(records.filter((name) => !name.startsWith("sessions")), []);
  // Where Claude Code keeps temporary files unless told otherwise.
  const elsewhere = await readdir(`/tmp/claude-${process.getuid?.()}`).catch(() => []);
  assert.deepEqual(elsewhere.filter((name) => name.includes("claude-agent-sdk-test")), []);
});

test("nothing else was sent, run or changed", assertNothingElse);
