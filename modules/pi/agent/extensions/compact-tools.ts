// Collapsed tool rows are one line in the style of Claude Code, "❯ name {args}", colored by status
// and without output. Expanding them (ctrl+o or a click) shows the tool's own rendering in pi's
// usual box. Works for any tool, including ones added later, because it wraps whatever renderers
// the tool already has instead of drawing tool-specific headers.
import type { AgentToolResult, ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { Box, type Component, Container, replaceControlCharacters, sliceByColumn, stripTerminalSequences, Text, visibleWidth } from "@earendil-works/pi-tui";

// The tool's own components, kept in the row state so they are reused across renders even
// while this extension returns something else in their place.
const CALL = Symbol("compact-tools:call");
const RESULT = Symbol("compact-tools:result");
const BOX = Symbol("compact-tools:box");

// One line of text, cut with "…" one column before the right margin.
class Line implements Component {
	private readonly text: string;
	private readonly margin: number;

	constructor(text: string, margin: number) {
		this.text = text;
		this.margin = margin;
	}

	render(width: number): string[] {
		const max = Math.max(1, width - 2 * this.margin - 1);
		let content = this.text;
		if (visibleWidth(content) > max) {
			// The kept part ends with a character, not a space, whose style the slice leaves open, so
			// the "…" takes that style: the name's when the name is cut, the arguments' when they are.
			let columns = max - 1;
			let kept = sliceByColumn(content, 0, columns, true);
			while (columns > 0 && /\s$/.test(stripTerminalSequences(kept))) kept = sliceByColumn(content, 0, --columns, true);
			content = `${kept}…\x1b[0m`;
		}
		return [" ".repeat(this.margin) + content];
	}

	invalidate(): void {}
}

// The arguments as one line of JSON, or "" when there are none. Long ones (file contents) are cut
// far past any terminal width first, so the row does not hold all of them for every frame.
function inlineArgs(args: unknown): string {
	if (args == null || (typeof args === "object" && Object.keys(args).length === 0)) return "";
	return replaceControlCharacters((JSON.stringify(args) ?? "").slice(0, 1000));
}

// Runs the tool's renderer for its side effects (bash and codemode start and stop their timers
// in theirs) and returns its component, if it has one and it did not throw.
function run(render: (() => Component) | undefined): Component | undefined {
	try {
		return render?.();
	} catch {
		return undefined;
	}
}

// pi's generic header and output, for tools without renderers of their own. pi would draw
// these itself, but not inside the box: the rows render their own shell.
function fallbackCall(name: string, args: unknown, theme: Theme): Component {
	let text = theme.fg("toolTitle", theme.bold(name));
	const entries = args == null ? [] : typeof args === "object" && !Array.isArray(args) ? Object.entries(args) : [["args", args]];
	if (entries.length > 0) {
		const lines = entries.map(([key, value]) => {
			const shown = typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? String(value));
			return `  ${key}: ${shown.replace(/\r/g, "").split("\n").join("\n    ")}`;
		});
		text += `\n${theme.fg("muted", lines.join("\n"))}`;
	}
	return new Text(text, 0, 0);
}

function fallbackResult(result: AgentToolResult<unknown>, theme: Theme): Component {
	const output = result.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("\n")
		.replace(/\r/g, "")
		.trim();
	const lines = output ? output.split("\n").map((line) => theme.fg("toolOutput", line)) : [];
	return new Text(lines.join("\n"), 0, 0);
}

export default function (pi: ExtensionAPI) {
	pi.registerToolRenderer((toolName, next) => {
		const base = next();
		// Every row renders its own shell, so a collapsed row has no box. Expanded, tools that
		// draw their own shell anyway get it; the others get the box pi would draw around them.
		const selfShell = base?.renderShell === "self";
		return {
			renderShell: "self",
			renderCall(args, theme, context) {
				const renderCall = base?.renderCall;
				const call = run(renderCall && (() => renderCall(args, theme, { ...context, lastComponent: context.state[CALL] })));
				context.state[CALL] = call;
				if (!context.expanded) {
					const status = context.isPartial ? "muted" : context.isError ? "error" : "success";
					// Running calls are muted as a whole; finished ones show the status only in the "❯".
					let text = `${theme.fg(status, "❯")} ${theme.fg(context.isPartial ? "muted" : "text", toolName)}`;
					const shown = inlineArgs(args);
					if (shown) text += ` ${theme.fg("dim", shown)}`;
					return new Line(text, context.outputPad);
				}
				const header = call ?? fallbackCall(toolName, args, theme);
				if (selfShell) return header;
				const box: Box = (context.state[BOX] ??= new Box(0, 1));
				const background = context.isPartial ? "toolPendingBg" : context.isError ? "toolErrorBg" : "toolSuccessBg";
				box.setBgFn((text) => theme.bg(background, text));
				box.setPaddingX(context.outputPad);
				box.clear();
				box.addChild(header);
				return box;
			},
			renderResult(result, options, theme, context) {
				const renderResult = base?.renderResult;
				const own = run(
					renderResult && (() => renderResult(result, options, theme, { ...context, lastComponent: context.state[RESULT] })),
				);
				context.state[RESULT] = own;
				if (!options.expanded) return new Container();
				const output = own ?? fallbackResult(result, theme);
				if (selfShell) return output;
				// pi renders the call first, so the box already holds this update's header.
				(context.state[BOX] as Box).addChild(output);
				return new Container();
			},
		};
	});
}
