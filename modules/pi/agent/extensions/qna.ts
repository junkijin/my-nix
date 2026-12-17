// /qna <question>: answers a side question about the current conversation and keeps nothing of it.
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { BorderedLoader, convertToLlm, DynamicBorder, type ExtensionAPI, getMarkdownTheme, rawKeyHint } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, matchesKey, Text } from "@earendil-works/pi-tui";

const INSTRUCTIONS = [
	"This is a side question about the conversation so far.",
	"Answer it in text from what you already know, and do not call tools.",
	"A tool call above with no result is still running.",
	"The question and your answer are not kept in the conversation, so do not offer follow-up work.",
].join(" ");

export default function (pi: ExtensionAPI) {
	pi.registerCommand("qna", {
		description: "Ask a side question about this conversation; the answer is not saved",
		handler: async (args, ctx) => {
			const question = args.trim();
			const model = ctx.model;
			if (ctx.mode !== "tui") return ctx.ui.notify("/qna requires interactive mode", "error");
			if (!model) return ctx.ui.notify("No model selected", "error");
			if (!question) return ctx.ui.notify("Usage: /qna <question>", "warning");

			// The session's own messages, unchanged, so the request shares the session's prompt cache.
			const messages = convertToLlm(ctx.sessionManager.buildSessionProjection().messages);
			if (!messages.some((message) => message.role === "assistant")) {
				return ctx.ui.notify("/qna needs a session where the agent has already responded", "warning");
			}
			messages.push({ role: "user", content: `${INSTRUCTIONS}\n\n${question}`, timestamp: Date.now() });

			// Esc cancels the question; the loader shows that hint. The agent's own work is not touched.
			const response = await ctx.ui.custom<AssistantMessage | undefined>((tui, theme, _keybindings, done) => {
				const loader = new BorderedLoader(tui, theme, `Answering with ${model.id}...`);
				loader.onAbort = () => done(undefined);
				ctx.modelRegistry
					.streamSimple(model, { messages }, {
						sessionId: ctx.sessionManager.getSessionId(),
						// The session's stored provider state belongs to the agent's own next request.
						disableContinuation: true,
						reasoning: ctx.thinkingLevel === "off" ? undefined : ctx.thinkingLevel,
						signal: loader.signal,
					})
					.result()
					.then(done, () => done(undefined));
				return loader;
			});
			if (!response || response.stopReason === "aborted") return;
			if (response.stopReason === "error") return ctx.ui.notify(`/qna failed: ${response.errorMessage}`, "error");

			// A tool call is dropped: nothing runs it, and only text is an answer.
			const answer = response.content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n").trim();
			if (!answer) return ctx.ui.notify("/qna got no text answer", "warning");

			await ctx.ui.custom<void>((_tui, theme, _keybindings, done) => {
				const container = new Container();
				const border = new DynamicBorder((line: string) => theme.fg("border", line));
				container.addChild(border);
				container.addChild(new Text(theme.fg("muted", `/qna ${question}`), 1, 0));
				container.addChild(new Markdown(answer, 1, 1, getMarkdownTheme()));
				container.addChild(new Text(rawKeyHint("enter/esc", "close"), 1, 0));
				container.addChild(border);
				return {
					render: (width: number) => container.render(width),
					invalidate: () => container.invalidate(),
					handleInput: (data: string) => {
						if (matchesKey(data, "enter") || matchesKey(data, "escape")) done();
					},
				};
			});
		},
	});
}
