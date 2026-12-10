import { describe, it, expect } from "vitest";
import { McpClient } from "../worker/tools/mcp";

describe("McpClient fetch binding", () => {
	it("calls fetch without binding it to the client (Workers Illegal invocation)", async () => {
		const strictFetch = function (this: unknown) {
			if (this !== undefined && this !== globalThis) throw new TypeError("Illegal invocation");
			return Promise.resolve(
				new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "gmail_send" }] } }), {
					headers: { "content-type": "application/json" },
				}),
			);
		} as unknown as typeof fetch;
		const c = new McpClient({ name: "z", url: "https://mcp.zapier.com/api/mcp/mcp" }, undefined, strictFetch);
		const tools = await c.listTools();
		expect(tools.map((t) => t.name)).toEqual(["gmail_send"]);
	});
});
