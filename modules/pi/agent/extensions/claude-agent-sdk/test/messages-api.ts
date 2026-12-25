// A stand-in for the Messages API. It records what Claude Code asks and answers
// from a script. Nothing here reaches Anthropic.
import { randomUUID } from "node:crypto";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";

export interface Asked {
  /** The path before the API's own, which tells who asked. */
  by: string;
  /** Whether the API has called an earlier one of theirs invalid. */
  again: boolean;
  headers: IncomingHttpHeaders;
  body: any;
  /** Whether Claude Code hung up before the end. */
  cut: boolean;
}

export type Block =
  | { type: "text"; text: string }
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "tool_use"; id: string; name: string; input: object | string };

export interface Said {
  blocks: Block[];
  stop?: string;
  model?: string;
  usage?: object;
  /** Between events, in milliseconds. */
  pace?: number;
  /** Send only so many events, then this instead of the rest. */
  breaksAfter?: number;
  error?: { type: string; message: string };
}

export interface Refused {
  status: number;
  type: string;
  message: string;
  headers?: Record<string, string>;
}

const pieces = (text: string) => text.match(/[\s\S]{1,16}/g) ?? [];

function* events({ blocks, stop = "end_turn", model, usage }: Said) {
  const tokens = { input_tokens: 10, output_tokens: 1, ...usage };
  const id = `msg_${randomUUID()}`;
  const message = { id, type: "message", role: "assistant", model, content: [] };
  yield { type: "message_start", message: { ...message, stop_reason: null, usage: tokens } };
  for (const [index, block] of blocks.entries()) {
    const delta = (delta: object) => ({ type: "content_block_delta", index, delta });
    const start = (content_block: object) => ({ type: "content_block_start", index, content_block });
    if (block.type === "text") {
      yield start({ type: "text", text: "" });
      for (const text of pieces(block.text)) yield delta({ type: "text_delta", text });
    } else if (block.type === "thinking") {
      yield start({ type: "thinking", thinking: "", signature: "" });
      yield delta({ type: "thinking_delta", thinking: block.thinking });
      yield delta({ type: "signature_delta", signature: block.signature });
    } else {
      const { id, name, input } = block;
      yield start({ type: "tool_use", id, name, input: {} });
      const json = typeof input === "string" ? input : JSON.stringify(input);
      for (const partial_json of pieces(json)) yield delta({ type: "input_json_delta", partial_json });
    }
    yield { type: "content_block_stop", index };
  }
  const end = { stop_reason: stop, stop_sequence: null };
  yield { type: "message_delta", delta: end, usage: { output_tokens: 20, ...usage } };
  yield { type: "message_stop" };
}

export async function messagesApi() {
  const asked: Asked[] = [];
  const history: Asked[] = [];
  const invalid = new Set<string>();
  const others: string[] = [];
  let answer: (asked: Asked, at: number) => Said | Refused | undefined = () => ({
    blocks: [{ type: "text", text: "ok" }],
  });

  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const by = request.url?.match(/^(.*)\/v1\/messages\?/)?.[1];
    if (by === undefined) {
      others.push(`${request.method} ${request.url}`);
      response.writeHead(404).end();
      return;
    }
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    const question = { by, again: invalid.has(by), headers: request.headers, body, cut: false };
    history.push(question);
    const at = asked.push(question) - 1;
    response.on("close", () => (question.cut = !response.writableEnded));
    const said = answer(question, at);
    if (!said) return;
    if ("status" in said) {
      const { status, type, message, headers } = said;
      if (status === 400) invalid.add(by);
      response.writeHead(status, { "content-type": "application/json", ...headers });
      response.end(JSON.stringify({ type: "error", error: { type, message } }));
      return;
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (event: { type: string }) =>
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    const all = [...events({ model: body.model, ...said })];
    for (const event of all.slice(0, said.breaksAfter)) {
      if (response.destroyed) return;
      send(event);
      if (said.pace) await new Promise((done) => setTimeout(done, said.pace));
    }
    if (said.breaksAfter === undefined) response.end();
    else if (said.error) {
      send({ type: "error", error: said.error } as { type: string });
      response.end();
    } else response.destroy();
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));

  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    asked,
    /** All that was ever asked but messages. */
    others,
    /** All messages that were ever asked for. */
    history,
    /** Empties `asked`, and answers with these in turn, the last one for good. */
    script(...said: (Said | Refused | undefined)[]) {
      asked.length = 0;
      answer = (_, at) => said[Math.min(at, said.length - 1)];
    },
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
