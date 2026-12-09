import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// /new, /resume, /fork and /reload wait for the old session's session_shutdown handlers
// (e.g. MCP servers closing their HTTP sessions) before anything changes on screen.
// Append a notice to the chat meanwhile. User extensions load before built-ins, so this
// handler runs before builtin:mcp's. notify() only renders; it is not saved to the session.
export default function (pi: ExtensionAPI) {
	pi.on("session_shutdown", (event, ctx) => {
		if (event.reason === "quit" || !ctx.hasUI) return;
		ctx.ui.notify("Closing session, this may take a moment...", "info");
	});
}
