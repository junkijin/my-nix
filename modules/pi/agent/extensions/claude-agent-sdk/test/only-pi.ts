// What a request may say: what pi-ai asked for, and the little that is listed
// here. Whatever else Claude Code comes up with is found without being known.
import assert from "node:assert/strict";
import type { Asked } from "./messages-api.ts";

export type Json = Record<string, any>;

/** Claude Code's own system blocks: where the request comes from, and who asks. */
const OWN_SYSTEM = [
  /^x-anthropic-billing-header: cc_version=[\w.]+; cc_entrypoint=sdk-ts;( (cch|cc_prompt_id|cc_turn_origin|cc_prompt_index|cc_turn_index)=[\w-]+;)*$/,
  /^You are a Claude agent, built on Anthropic's Claude Agent SDK\.$/,
];
/** Of the request, not for the model. */
const OWN_METADATA = ["account_uuid", "device_id", "session_id"];

export interface Question {
  /** What pi-ai asked for. */
  wanted: Json;
  /** The signatures of what other models thought. pi-ai leaves that out. Claude
   *  Code does not: the API drops what the model cannot read. */
  foreign: string[];
}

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
export const spoken = (request: Json) =>
  plain(request.messages.filter((m: Json) => !isSystem(m)));
/** What is said, however it is spread over messages. */
const flat = (request: Json): Json[] =>
  spoken(request).flatMap(({ role, content, ...rest }: Json) => {
    assert.deepEqual(rest, {});
    return content.map((block: Json) => ({ role, ...block }));
  });
export const effort = ({ messages, output_config }: Json) =>
  messages.findLast(isSystem)?.output_config?.effort ?? output_config?.effort;

/** Without what Claude Code may leave out when it asks again by itself, because
 *  the API objected to that. */
const lessened = ({ messages, tools, output_config, betas, ...rest }: Json) => {
  const { effort, ...format } = output_config ?? {};
  return {
    ...rest,
    messages: messages
      .filter((m: Json) => !isSystem(m) || m.content.length)
      .map(({ content, ...m }: Json) => ({
        ...m,
        content: typeof content === "string" ? content : content.filter((b: Json) => b.type !== "thinking"),
      })),
    tools,
    output_config: format,
  };
};

export function assertOnlyPi({ again, headers, body }: Asked, { wanted, foreign }: Question) {
  if (again) compare(lessened(body), headers, lessened(wanted), foreign);
  else compare(body, headers, wanted, foreign);
}

function compare(body: Json, headers: Asked["headers"], wanted: Json, foreign: string[]) {
  const { system, messages, tools = [], metadata, context_management, diagnostics, output_config, ...sent } = body;
  const { system: prompt = [], messages: _, tools: offered = [], metadata: given, output_config: output, betas = [], ...asked } = wanted;

  const [ours, theirs] = [system.slice(0, OWN_SYSTEM.length), system.slice(OWN_SYSTEM.length)];
  for (const [at, pattern] of OWN_SYSTEM.entries()) assert.match(ours[at]?.text, pattern);
  assert.deepEqual(plain(theirs), plain(prompt));

  const said = flat(body).filter((b) => b.type !== "thinking" || !foreign.includes(b.signature));
  const meant = flat(wanted);
  // The extension's, for when it is not the user's turn.
  if (meant.at(-1)?.role !== "user")
    assert.equal(said.pop()?.text, "Continue from where you left off.");
  // Claude Code ends a text with a new line if another one follows.
  for (const [at, block] of said.entries())
    if (block.type === "text" && block.text === `${meant[at]?.text}\n`) block.text = meant[at]!.text;
  assert.deepEqual(said, meant);
  // pi-ai sets the effort in an empty one.
  for (const { role, content, output_config, ...rest } of messages.filter(isSystem))
    assert.deepEqual([content, rest], [[], {}]);
  assert.equal(effort(body), effort(wanted));
  const { effort: __, ...format } = output_config ?? {};
  const { effort: ___, ...formatted } = output ?? {};
  assert.deepEqual(format, formatted);

  const byName = (a: Json, b: Json) => (a.name < b.name ? -1 : 1);
  assert.deepEqual(plain(tools.toSorted(byName)), plain(offered.toSorted(byName)));

  const who = JSON.parse(metadata.user_id);
  for (const name of OWN_METADATA) {
    assert.match(who[name], /^[\w-]*$/);
    delete who[name];
  }
  assert.deepEqual(who, plain(given ?? {}));

  // Which answer came before.
  if (diagnostics) {
    const { previous_message_id, ...rest } = diagnostics;
    assert.match(previous_message_id ?? "", /^[\w-]*$/);
    assert.deepEqual(rest, {});
  }
  // It keeps all thinking, as the API does by itself.
  if (context_management)
    assert.deepEqual(context_management, { edits: [{ type: "clear_thinking_20251015", keep: "all" }] });
  // Which is what the API takes when there is none.
  if (sent.temperature === 1 && !("temperature" in asked)) delete sent.temperature;
  assert.deepEqual(plain(sent), plain(asked));
  for (const beta of betas) assert.ok(String(headers["anthropic-beta"]).includes(beta), beta);
}
