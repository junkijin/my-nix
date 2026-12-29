// A stand-in for the Messages API. It records what Claude Code asks and answers
// from a script. Claude Code behaves differently with another address for the
// API, so it is left to think it reaches the real one, through a proxy that ends
// here. Nothing gets out.
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createProxy, type IncomingHttpHeaders } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

const HOST = "api.anthropic.com";

export interface Asked {
  /** Who asked: the name that `env` was made for. */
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
  | { type: "redacted_thinking"; data: string }
  | { type: "tool_use"; id: string; name: string; input: object | string };

export interface Said {
  blocks: Block[];
  stop?: string;
  /** Why the API refused, if that is how it stopped. */
  refusal?: { category: string; explanation: string };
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

function* events(id: string, { blocks, stop = "end_turn", refusal, model, usage }: Said) {
  const tokens = { input_tokens: 10, output_tokens: 1, ...usage };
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
    } else if (block.type === "redacted_thinking") {
      yield start(block);
    } else {
      const { id, name, input } = block;
      yield start({ type: "tool_use", id, name, input: {} });
      const json = typeof input === "string" ? input : JSON.stringify(input);
      for (const partial_json of pieces(json)) yield delta({ type: "input_json_delta", partial_json });
    }
    yield { type: "content_block_stop", index };
  }
  const stop_details = refusal ? { type: "refusal", ...refusal } : null;
  const end = { stop_reason: stop, stop_sequence: null, stop_details };
  yield { type: "message_delta", delta: end, usage: { output_tokens: 20, ...usage } };
  yield { type: "message_stop" };
}

/** A certificate for the API's name, which only those trust that are told to. */
function certify(directory: string) {
  const [key, cert] = [join(directory, "key.pem"), join(directory, "cert.pem")];
  const subject = ["-subj", `/CN=${HOST}`, "-addext", `subjectAltName=DNS:${HOST}`];
  const files = ["-keyout", key, "-out", cert];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", ...subject, ...files], { stdio: "ignore" });
  return { cert, tls: { key: readFileSync(key), cert: readFileSync(cert) } };
}

/** Keeps its certificate in `directory`. */
export async function messagesApi(directory: string) {
  const { cert, tls } = certify(directory);
  const asked: Asked[] = [];
  const history: Asked[] = [];
  const invalid = new Set<string>();
  const others = new Set<string>();
  const logins = new Set<string | undefined>();
  const elsewhere: string[] = [];
  const answers = new Set<string>();
  /** Who is at the other end, by port. */
  const names = new Map<number | undefined, string>();
  let managed: object | undefined;
  let answer: (asked: Asked, at: number) => Said | Refused | undefined;

  const server = createServer(tls, async (request, response) => {
    logins.add(request.headers.authorization);
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    if (!request.url?.startsWith("/v1/messages?")) {
      others.add(`${request.method} ${request.url}`);
      if (!managed || request.url !== "/api/claude_code/settings") {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ uuid: randomUUID(), checksum: "sha256:0", settings: managed }));
      return;
    }
    const by = names.get(request.socket.remotePort) ?? "";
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
    const id = `msg_01${randomBytes(11).toString("hex")}`;
    answers.add(id);
    const all = [...events(id, { model: body.model, ...said })];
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
  const proxy = createProxy((request, response) => {
    elsewhere.push(request.url ?? "");
    response.writeHead(403).end();
  });
  proxy.on("connect", ({ url, headers, socket }) => {
    if (url !== `${HOST}:443`) {
      elsewhere.push(url ?? "");
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const [, login = ""] = headers["proxy-authorization"]?.split(" ") ?? [];
    names.set(socket.remotePort, Buffer.from(login, "base64").toString().split(":")[0]!);
    socket.write("HTTP/1.1 200 OK\r\n\r\n");
    server.emit("connection", socket);
  });
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  const { port } = proxy.address() as AddressInfo;

  return {
    /** What brings Claude Code here instead of to Anthropic. */
    env: (by: string) => ({
      HTTPS_PROXY: `http://${by}:-@127.0.0.1:${port}`,
      NODE_EXTRA_CA_CERTS: cert,
    }),
    asked,
    /** All that was ever asked but messages. */
    others,
    /** All that was ever used as a login. */
    logins,
    /** All that was to go to another host. */
    elsewhere,
    /** All messages that were ever asked for. */
    history,
    /** The ids of all answers. */
    answers,
    /** Empties `asked`, and answers with these in turn, the last one for good. */
    script(...said: (Said | Refused | undefined)[]) {
      this.reply((_, at) => said[Math.min(at, said.length - 1)]);
    },
    /** Empties `asked`, and answers each as it is asked. */
    reply(to: typeof answer) {
      asked.length = 0;
      answer = to;
    },
    /** Has the organization manage the settings of whoever asks from now on. */
    manage(settings: object | undefined) {
      managed = settings;
    },
    close() {
      server.closeAllConnections();
      proxy.closeAllConnections();
      proxy.close();
    },
  };
}
