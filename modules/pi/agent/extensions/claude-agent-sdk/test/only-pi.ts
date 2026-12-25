// What a request may say: what pi would have said to the API itself, and the little
// that is listed here. Whatever else Claude Code comes up with, in the body or in a
// header, is found without being known.
import assert from "node:assert/strict";
import type { Asked } from "./messages-api.ts";

export type Json = Record<string, any>;

/** What pi's own Anthropic provider would have sent. */
export interface Wanted {
  headers: Record<string, string>;
  body: Json;
  /** The signatures of what other models thought. pi leaves that out. Claude Code
   *  does not: the API drops what the model cannot read. */
  foreign: string[];
}

export interface Known {
  /** The user's account at Claude. */
  account: string;
  /** What pi signs in with. */
  token: string;
  /** The ids of all answers so far. */
  answers: ReadonlySet<string>;
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** Claude Code's own system blocks: where the request comes from, and who asks. */
const OWN_SYSTEM = [
  /^x-anthropic-billing-header: cc_version=[\w.]+; cc_entrypoint=sdk-ts;( (cch|cc_prompt_id|cc_turn_origin|cc_prompt_index|cc_turn_index)=[\w-]+;)*$/,
  /^You are a Claude agent, built on Anthropic's Claude Agent SDK\.$/,
];

/** Claude Code's own headers, which are not for the model. */
const OWN_HEADERS: Record<string, RegExp> = {
  accept: /^application\/json$/,
  "accept-encoding": /^[a-z, ]+$/,
  "anthropic-dangerous-direct-browser-access": /^true$/,
  "anthropic-version": /^2023-06-01$/,
  connection: /^keep-alive$/,
  "content-length": /^\d+$/,
  "content-type": /^application\/json$/,
  host: /^api\.anthropic\.com$/,
  "x-app": /^cli$/,
  "x-claude-1p-request-class": /^main$/,
  "x-claude-code-prompt-id": UUID,
  "x-claude-code-request-class": /^main$/,
  "x-client-request-id": UUID,
  "x-stainless-arch": /^\w+$/,
  "x-stainless-lang": /^js$/,
  "x-stainless-os": /^\w+$/,
  "x-stainless-package-version": /^[\d.]+$/,
  "x-stainless-retry-count": /^0$/,
  "x-stainless-runtime": /^node$/,
  "x-stainless-runtime-version": /^v[\d.]+$/,
};

/** Headers that are Claude Code's to set, whatever pi says. They are looked at one by one. */
const WHO_ASKS = ["authorization", "x-api-key", "user-agent", "anthropic-beta"];

/** Betas that Claude Code turns on besides those that pi asks for. One that is new
 *  may change what the model gets to see, so look it up before it goes in here. */
const OWN_BETAS = [
  "cache-diagnosis-2026-04-07",
  "claude-code-20250219",
  "context-management-2025-06-27",
  "effort-2025-11-24",
  "extended-cache-ttl-2025-04-11",
  "interleaved-thinking-2025-05-14",
  "mid-conversation-output-config-2026-07-01",
  "mid-conversation-system-clear-at-2026-08-21",
  "oauth-2025-04-20",
  "per-turn-control-2026-07-01",
  "prompt-caching-scope-2026-01-05",
  "thinking-binding-controls-2026-08-01",
  "thinking-token-count-2026-05-13",
  "tool-provenance-2026-10-26",
];

/** Without what may differ: the order of keys, cache marks, and one text or a
 *  list of one. */
export function plain(value: unknown): any {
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

const isSystem = ({ role }: Json) => role === "system";
/** What is said, however it is spread over messages. */
const flat = ({ messages }: Json): Json[] =>
  plain(messages.filter((m: Json) => !isSystem(m))).flatMap(({ role, content, ...rest }: Json) => {
    assert.deepEqual(rest, {});
    return content.map((block: Json) => ({ role, ...block }));
  });
const effort = ({ messages, output_config }: Json) =>
  messages.findLast(isSystem)?.output_config?.effort ?? output_config?.effort;
const isThinking = ({ type }: Json) => type === "thinking" || type === "redacted_thinking";
/** Without answers that are nothing but thinking. Claude Code leaves them out. */
const worded = (body: Json) => ({
  messages: body.messages.filter(
    ({ role, content }: Json) => role !== "assistant" || typeof content === "string" || !content.every(isThinking),
  ),
});
const betas = (headers: Json) => String(headers["anthropic-beta"] ?? "").split(",").filter(Boolean);

/** The conversation as one reads it, a line for each block. */
export const conversation = (body: Json): string[] =>
  flat(body)
    .map(({ role, type, ...block }) => {
      if (type === "text") return `${role}: ${block.text}`;
      if (type === "thinking") return `thinking: ${block.thinking}`;
      if (type === "tool_use") return `${block.name} ${JSON.stringify(block.input)}`;
      if (type !== "tool_result") return type;
      const told = block.content.map(({ type, text }: Json) => (type === "text" ? text : type));
      return `${block.is_error ? "error" : "result"}: ${told.join(" + ")}`;
    })
    .map((line) => line.trimEnd());

/** Without what Claude Code may leave out when it asks again by itself, because
 *  the API objected to that. */
function lessened<T extends { headers: Json; body: Json }>({ headers, body, ...rest }: T) {
  const { output_config, ...other } = body;
  const { effort, ...format } = output_config ?? {};
  const messages = body.messages
    .filter((m: Json) => !isSystem(m) || m.content.length)
    .map(({ content, ...m }: Json) => ({
      ...m,
      content: typeof content === "string" ? content : content.filter((b: Json) => !isThinking(b)),
    }));
  return { ...rest, headers, body: { ...other, messages, output_config: format } };
}

export function assertOnlyPi(asked: Asked, wanted: Wanted, known: Known) {
  if (asked.again) {
    assertBody(lessened(asked).body, lessened(wanted), known);
    assertHeaders(asked, { ...wanted, headers: { ...wanted.headers, "anthropic-beta": "" } }, known);
  } else {
    assertBody(asked.body, wanted, known);
    assertHeaders(asked, wanted, known);
  }
}

function assertBody(body: Json, { body: wanted, foreign }: Wanted, { account, answers }: Known) {
  const { system, messages, tools = [], metadata, context_management, diagnostics, output_config, ...sent } = body;
  const { system: prompt = [], messages: _, tools: offered = [], metadata: given, output_config: output, ...asked } = wanted;

  const [ours, theirs] = [system.slice(0, OWN_SYSTEM.length), system.slice(OWN_SYSTEM.length)];
  for (const [at, pattern] of OWN_SYSTEM.entries()) assert.match(ours[at]?.text, pattern);
  for (const { type, text, cache_control, ...rest } of ours) assert.deepEqual([type, rest], ["text", {}]);
  assert.deepEqual(plain(theirs), plain(prompt));

  const said = flat(worded(body)).filter((b) => !isThinking(b) || !foreign.includes(b.signature ?? b.data));
  const meant = flat(worded(wanted));
  // The API wants the user to have the last word. pi does not always. Then a short
  // line may ask the model to go on, but not one that could tell it anything else.
  if (meant.at(-1)?.role !== "user") {
    const { text, ...rest } = said.pop()!;
    assert.deepEqual(rest, { role: "user", type: "text" });
    assert.match(text, /^[\w ,']{1,60}[.!]?$/);
  }
  // Claude Code ends a text with a new line if another one follows.
  for (const [at, block] of said.entries())
    if (block.type === "text" && block.text === `${meant[at]?.text}\n`) block.text = meant[at]!.text;
  assert.deepEqual(said, meant);

  // pi sets the effort in an empty one.
  for (const { role, content, output_config, ...rest } of messages.filter(isSystem)) {
    assert.deepEqual([content, rest], [[], {}]);
    assert.deepEqual(Object.keys(output_config), ["effort"]);
  }
  assert.equal(effort(body), effort(wanted));
  const { effort: __, ...format } = output_config ?? {};
  const { effort: ___, ...formatted } = output ?? {};
  assert.deepEqual(format, formatted);

  const byName = (a: Json, b: Json) => (a.name < b.name ? -1 : 1);
  assert.deepEqual(plain(tools.toSorted(byName)), plain(offered.toSorted(byName)));

  // Where the marks are is Claude Code's to choose, but not whether and for how long.
  const marks = (request: Json) =>
    (JSON.stringify(request).match(/"cache_control":\{[^}]*\}/g) ?? []).map((mark) => /"1h"/.test(mark));
  const [marked, mark] = [marks(body), marks(wanted)];
  assert.ok(marked.length <= 4);
  assert.deepEqual([...new Set(marked)], [...new Set(mark)]);

  // Of the request, not for the model.
  const { device_id, account_uuid, session_id, ...who } = JSON.parse(metadata.user_id);
  assert.match(device_id, /^[0-9a-f]{64}$/);
  assert.match(session_id, UUID);
  assert.ok(["", account].includes(account_uuid), account_uuid);
  assert.deepEqual([who, Object.keys(metadata)], [plain(given ?? {}), ["user_id"]]);

  // Which answer came before. One that Claude Code was only told of has an id that
  // the API never gave.
  if (diagnostics) {
    const { previous_message_id: id, ...rest } = diagnostics;
    const toldOf = /^msg_/.test(id) && UUID.test(id.slice(4)) && meant.some(({ role }) => role === "assistant");
    assert.ok(id === null || answers.has(id) || toldOf, id);
    assert.deepEqual(rest, {});
  }
  // It keeps all thinking, as the API does by itself.
  if (context_management)
    assert.deepEqual(context_management, { edits: [{ type: "clear_thinking_20251015", keep: "all" }] });
  // Which is what the API takes when there is none.
  if (sent.temperature === 1 && !("temperature" in asked)) delete sent.temperature;
  assert.deepEqual(plain(sent), plain(asked));
}

function assertHeaders({ headers, body }: Asked, wanted: Wanted, { token }: Known) {
  const {
    authorization,
    "anthropic-beta": _,
    "user-agent": agent,
    "x-client-app": client,
    "x-claude-code-session-id": session,
    "x-claude-code-sandy-plover": called = "[]",
    ...rest
  } = headers as Record<string, string>;
  assert.equal(authorization, `Bearer ${token}`);
  // pi, or whatever extension asks, by its first word.
  const [app] = wanted.headers["user-agent"]!.split(" ");
  assert.equal(client, app);
  assert.match(agent!, /^claude-cli\/[\d.]+ \(external, sdk-ts, agent-sdk\/[\d.]+, client-app\/\S+\)$/);
  assert.ok(agent!.endsWith(`, client-app/${app})`), agent);
  assert.equal(session, JSON.parse(body.metadata.user_id).session_id);
  // The tools that were called, and whether Claude Code takes them for its own.
  const names = flat(wanted.body).flatMap(({ type, name }) => (type === "tool_use" ? [name] : []));
  for (const { name, mcp = false, ...more } of JSON.parse(called)) {
    assert.ok(names.includes(name), name);
    assert.deepEqual([typeof mcp, more], ["boolean", {}]);
  }
  for (const [name, value] of Object.entries(rest))
    if (OWN_HEADERS[name]) assert.match(value, OWN_HEADERS[name], name);
    else assert.equal(value, wanted.headers[name], name);
  // Nor may one be missing, but for those that say who asks.
  for (const [name, value] of Object.entries(wanted.headers))
    if (!OWN_HEADERS[name] && !WHO_ASKS.includes(name)) assert.equal(rest[name], value, name);

  const [sent, asked] = [betas(headers), betas(wanted.headers)];
  assert.deepEqual(asked.filter((beta) => !sent.includes(beta)), []);
  assert.deepEqual(sent.filter((beta) => !asked.includes(beta) && !OWN_BETAS.includes(beta)), []);
}
