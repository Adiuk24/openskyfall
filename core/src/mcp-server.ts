// MCP server: `act`, `window_state` and `list_apps` over stdio, every call through the gate.
// Confirmations ("send", first use of an app) are asked with MCP elicitation, so the host shows them to the user. A host that cannot elicit gets DENY.
// CU_ALLOW_APPS="Notepad,Calculator" pre-approves first use of those apps (risky actions still ask).
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { runAct } from "./act.js";
import { Computer } from "./computer.js";
import { connectDriver, type Driver } from "./driver.js";
import type { Confirm } from "./gate.js";

export const TOOLS = [
  { name: "list_apps", description: "Running apps with their pids.", inputSchema: { type: "object", properties: {} } },
  {
    name: "window_state", description: "A window as text: `[N] Role \"label\"` lines. diff:true returns only what changed since the last read of that window.",
    inputSchema: { type: "object", properties: { pid: { type: "integer" }, window_id: { type: "integer" }, diff: { type: "boolean" }, query: { type: "string" } }, required: ["pid", "window_id"] },
  },
  {
    name: "act", description: "ONE call for a whole task: opens/finds the app, resolves each control by name, runs the steps, returns what changed. Never types into password/card/OTP fields; send/delete/pay-type clicks need the user's yes.",
    inputSchema: {
      type: "object", required: ["app", "steps"],
      properties: {
        app: { type: "string", description: "app name or bundle id" },
        steps: { type: "array", maxItems: 20, items: { type: "object", required: ["do"], properties: {
          do: { enum: ["click", "type", "set", "key", "hotkey", "menu", "scroll", "wait"] }, target: { type: "string" }, role: { type: "string" }, element_index: { type: "integer" },
          text: { type: "string" }, value: { type: "string" }, key: { type: "string" }, modifiers: { type: "array", items: { type: "string" } }, keys: { type: "array", items: { type: "string" } },
          path: { type: "array", items: { type: "string" } }, direction: { enum: ["up", "down", "left", "right"] }, amount: { type: "number" }, ms: { type: "number" },
        } } },
      },
    },
  },
];

/** Run one tool against a Computer. Exported so tests do not need a stdio pipe. */
export async function callTool(c: Computer, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<string> {
  if (name === "list_apps") return c.call("list_apps", {});
  if (name === "window_state") return c.call("get_window_state", args);
  if (name === "act") return runAct(c, args, signal);
  return `Error: unknown tool ${name}`;
}

export async function main() {
  const allow = new Set((process.env.CU_ALLOW_APPS ?? "").split(",").map(s => s.trim().toLowerCase()).filter(Boolean));
  const server = new Server({ name: "openskyfall-computer-use", version: "0.2.1" }, { capabilities: { tools: {} } });
  const confirm: Confirm = async req => {
    if (req.kind === "app" && allow.has(req.app.toLowerCase())) return true;
    if (!server.getClientCapabilities()?.elicitation) return false; // the host cannot ask the user: deny
    const r = await server.elicitInput({ message: req.summary, requestedSchema: { type: "object", properties: { allow: { type: "boolean", title: "Allow" } }, required: ["allow"] } });
    return r.action === "accept" && r.content?.allow === true;
  };
  const driver: Driver = await connectDriver();
  const computer = new Computer(driver, confirm);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const text = await callTool(computer, req.params.name, (req.params.arguments ?? {}) as Record<string, unknown>, extra.signal);
    return { content: [{ type: "text", text }], isError: text.startsWith("Error:") };
  });
  await server.connect(new StdioServerTransport());
}
if (import.meta.main) await main();
