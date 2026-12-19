import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Nothing changes on screen until the old session's session_shutdown handlers
// finish (e.g. MCP servers closing their HTTP sessions). User extensions load
// before built-ins, so this runs before builtin:mcp's handler.
export default function (pi: ExtensionAPI) {
  pi.on("session_shutdown", (event, ctx) => {
    if (event.reason === "quit" || !ctx.hasUI) return;
    ctx.ui.notify("Closing session, this may take a moment...", "info");
  });
}
