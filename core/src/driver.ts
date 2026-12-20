// MCP stdio client for the Cua driver (github.com/trycua/cua, MIT; `cua-driver` on Mac, `cua-driver.exe` on Windows). You install the driver; see README.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export interface Driver { call(name: string, args: Record<string, unknown>): Promise<string>; close(): Promise<void> }
export interface DriverSpec { command: string; args?: string[]; env?: Record<string, string> }

/** CUA_DRIVER_BIN overrides the default name; the driver is started as `<bin> mcp`. */
export const defaultDriverSpec = (env: Record<string, string | undefined> = process.env, platform: string = process.platform): DriverSpec =>
  ({ command: env.CUA_DRIVER_BIN || (platform === "win32" ? "cua-driver.exe" : "cua-driver"), args: ["mcp"] });

export async function connectDriver(spec: DriverSpec = defaultDriverSpec()): Promise<Driver> {
  const env = Object.fromEntries(Object.entries({ ...process.env, ...spec.env }).filter(([k, v]) => v !== undefined && !/_API_KEY$/.test(k))) as Record<string, string>; // the driver never needs model keys
  const transport = new StdioClientTransport({ command: spec.command, args: spec.args ?? [], env, stderr: "ignore" });
  const client = new Client({ name: "openskyfall-computer-use", version: "0.1.0" });
  await client.connect(transport);
  return {
    async call(name, args) {
      try {
        const r = (await client.callTool({ name, arguments: args })) as { content?: { type: string; text?: string }[]; isError?: boolean };
        const text = (r.content ?? []).filter(c => c.type === "text").map(c => c.text ?? "").join("\n");
        return r.isError ? `Error: ${text}` : text;
      } catch (e) { return `Error: ${(e as Error).message}`; }
    },
    close: () => client.close(),
  };
}
