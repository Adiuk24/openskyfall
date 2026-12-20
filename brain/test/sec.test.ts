import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { Client, createData, start } from "./harness.ts";
import { parseLine } from "../src/commands.ts";
import { assess } from "../src/gate.ts";

const stops: (() => void)[] = [];
afterAll(() => stops.forEach(f => f()));
const p = (l: string) => (parseLine(l, { width: 128, height: 96, table: null as any }) as any).cmd;
const upgrade = (port: number, path: string, headers?: Record<string, string>) => new Promise<string>(r => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/session${path}`, { headers } as any);
  ws.onopen = () => { ws.close(); r("open"); }; ws.onerror = () => r("refused");
});

describe("SEC-launch 1: token + origin", () => {
  const h = start(undefined, { token: "s3cret-token" }); stops.push(h.stop);
  test("no token is refused", async () => expect(await upgrade(h.server.port, "")).toBe("refused"));
  test("wrong token is refused", async () => expect(await upgrade(h.server.port, "?token=nope")).toBe("refused"));
  test("?token= accepted", async () => expect(await upgrade(h.server.port, "?token=s3cret-token")).toBe("open"));
  test("Bearer accepted", async () => expect(await upgrade(h.server.port, "", { authorization: "Bearer s3cret-token" })).toBe("open"));
  test("any Origin is refused even with the right token", async () => expect(await upgrade(h.server.port, "?token=s3cret-token", { origin: "http://evil.example" })).toBe("refused"));
});

test("brain started by hand without a token refuses; NO_AUTH=1 starts with a warning; port 0 is ephemeral", async () => {
  const run = (env: Record<string, string>, port = "8791") => Bun.spawn(["bun", "src/main.ts", "serve", "--port", port, "--provider", "fake:t"], { cwd: import.meta.dir + "/..", env: { PATH: process.env.PATH!, ...env }, stdout: "pipe", stderr: "pipe" });
  const a = run({}); expect(await a.exited).toBe(2); expect(await new Response(a.stderr).text()).toContain("OPENSKY_BRAIN_TOKEN");
  const b = run({ OPENSKY_BRAIN_NO_AUTH: "1" }, "0");
  try {
    const out = await new Promise<string>(r => { let s = ""; (async () => { for await (const c of b.stdout) { s += new TextDecoder().decode(c); if (s.includes("listening")) return r(s); } })(); });
    expect(out).toMatch(/ws:\/\/127\.0\.0\.1:\d+\/v1\/session/); expect(out).not.toContain(":0/");
  } finally { b.kill(); }
});

describe("SEC-launch 3: confirmations flag", () => {
  const ask = async (env: Record<string, string>) => {
    const x = start(['click 10 10\n'], { env }); stops.push(x.stop);
    const c = await Client.open(x.server.port, createData({ confirmations: false })); return c;
  };
  test("socket confirmations:false is ignored by default", async () => {
    const h2 = start(undefined, { env: {} }); stops.push(h2.stop);
    const c = await Client.open(h2.server.port, createData({ confirmations: false }));
    expect([...h2.server.sessions][0].confirmations).toBe(true); c.close();
  });
  test("honoured only with OPENSKY_ALLOW_NO_CONFIRM=1", async () => {
    const h2 = start(undefined, { env: { OPENSKY_ALLOW_NO_CONFIRM: "1" } }); stops.push(h2.stop);
    const c = await Client.open(h2.server.port, createData({ confirmations: false }));
    expect([...h2.server.sessions][0].confirmations).toBe(false); c.close();
  });
});

describe("SEC-launch 4/5: gate", () => {
  test("System Settings / Preferences window is a hard deny", () => {
    expect(assess(p("click 5 5"), { app: "System Settings" }).action).toBe("deny");
    expect(assess(p("click 5 5"), { app: "System Preferences" }).action).toBe("deny");
  });
  test("Drive: press return and blind coordinate clicks confirm", () => {
    expect(assess(p("press return"), { mode: "drive" }).action).toBe("confirm");
    expect(assess(p("click 5 5"), { mode: "drive" }).action).toBe("confirm");
    expect(assess(p("click 5 5"), { mode: "background" }).action).toBe("allow");
  });
});

test.skipIf(process.platform === "win32")("SEC-launch 6: element dumps are 0600", async () => {
  const dir = mkdtempSync(tmpdir() + "/dump-");
  const h = start(undefined, { env: { OPENSKY_DUMP_ELEMENTS: dir } }); stops.push(h.stop);
  const c = await Client.open(h.server.port, createData({ mode: "background", target_app: "F", capture: "app" }));
  c.send("ax.elements", { table: "t1", frame_seq: 1, frame: [128, 96], elements: [{ n: 1, role: "AXButton", title: "x", x: 0, y: 0, w: 5, h: 5 }] });
  await new Promise(r => setTimeout(r, 300)); c.close();
  const f = readdirSync(dir); expect(f.length).toBe(1); expect(statSync(dir + "/" + f[0]).mode & 0o777).toBe(0o600);
});
