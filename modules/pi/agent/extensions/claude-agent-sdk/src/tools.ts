import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import type { Tool } from "@earendil-works/pi-ai";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { MCP_SERVER } from "./convert.ts";

export type ServableTool = Tool<{ type: "object" }>;

/** Not documented. */
const TOOL_USE_ID = "claudecode/toolUseId";

/** Claude Code replaces a larger result with a preview and a file path. pi's
 *  tools have already truncated what they return. */
const MAX_RESULT_CHARS = 500_000;

/** Claude Code drops a tool whose schema is not a plain object and then
 *  answers calls to it itself. */
export function servable(tools: readonly Tool[]): ServableTool[] {
  return tools.filter((tool): tool is ServableTool => {
    // Declared an object, but the tools come from other extensions too.
    const schema: object | null | undefined = tool.parameters;
    return (
      schema != null &&
      "type" in schema &&
      schema.type === "object" &&
      !("anyOf" in schema) &&
      !("oneOf" in schema) &&
      !("allOf" in schema)
    );
  });
}

/** Schemas are served as pi declares them (TypeBox is JSON Schema at runtime).
 *  The SDK's own tool helper wants Zod, and the round trip through it flattens
 *  nested schemas. */
export async function createToolServer(
  tools: readonly ServableTool[],
  onCall: (toolUseId: string) => Promise<CallToolResult>,
): Promise<Record<string, McpSdkServerConfigWithInstance>> {
  const { McpServer } = await import("@modelcontextprotocol/sdk/server/mcp.js");
  const { CallToolRequestSchema, ListToolsRequestSchema } =
    await import("@modelcontextprotocol/sdk/types.js");

  const server = new McpServer(
    { name: MCP_SERVER, version: "1.0.0" },
    { capabilities: { tools: {} } },
  );

  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.parameters,
      _meta: { "anthropic/maxResultSizeChars": MAX_RESULT_CHARS },
    })),
  }));

  server.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const id = request.params._meta?.[TOOL_USE_ID];
    if (typeof id !== "string")
      throw new Error(
        `tools/call for ${request.params.name} carries no ${TOOL_USE_ID}`,
      );
    return onCall(id);
  });

  return {
    [MCP_SERVER]: { type: "sdk", name: MCP_SERVER, instance: server },
  };
}
