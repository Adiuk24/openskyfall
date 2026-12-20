// Fake client for tests: a real WebSocket to the brain, every frame in both directions validated against the protocol schema.
import Ajv2020 from "ajv/dist/2020";
import { readFileSync } from "node:fs";
import { serve, type Server } from "../src/server.ts";
import { fakeProvider, type Provider } from "../src/providers.ts";
import type { Cfg } from "../src/session.ts";
import { JPEG } from "./jpeg.ts";
import { createData, header } from "./data.ts";
export { createData, header };

export const SPEC = JSON.parse(readFileSync(new URL("../../protocol/freefall-protocol.v1.json", import.meta.url), "utf8"));
const ajv = new Ajv2020({ strict: false, allErrors: true });
export const validate = ajv.compile(SPEC);
export const errors = (env: unknown) => (validate(env) ? [] : validate.errors!.map(e => `${e.instancePath} ${e.message}`));



export class Client {
  ws!: WebSocket; got: any[] = []; bad: string[] = []; media: Uint8Array[] = [];
  /** answer computer.commands automatically (ok:true) and confirm.request with `confirm` (undefined: leave it to the test) */
  autoAck = true; confirm: boolean | undefined = undefined; ackErr: Record<string, string> = {};
  private waiters: (() => void)[] = []; private n = 0; seq = 0;
  static async open(port: number, create: Record<string, unknown> = createData(), raw = false) {
    const c = new Client(); c.ws = new WebSocket(`ws://127.0.0.1:${port}/v1/session`); c.ws.binaryType = "arraybuffer";
    c.ws.onmessage = e => c.onMsg(e.data);
    await new Promise<void>((r, j) => { c.ws.onopen = () => r(); c.ws.onerror = () => j(new Error("ws error")); });
    if (!raw) { c.send("session.create", create); await c.wait(e => e.type === "session.created"); }
    return c;
  }
  private onMsg(d: any) {
    if (typeof d !== "string") { this.media.push(new Uint8Array(d)); return; }
    const ev = JSON.parse(d); const err = errors(ev);
    if (err.length) this.bad.push(`${ev.type}: ${err.join("; ")}`);
    this.got.push(ev);
    if (ev.type === "computer.commands" && this.autoAck) for (const c of ev.data.cmds) this.send("computer.command.results", { results: [{ cmd_id: c.cmd_id, ok: !this.ackErr[c.line], at: 1.0, ...(this.ackErr[c.line] ? { error: this.ackErr[c.line] } : { observed: { via: "dry-run" } }) }] });
    if (ev.type === "confirm.request" && this.confirm !== undefined) this.send("confirm.reply", { confirm_id: ev.data.confirm_id, approved: this.confirm });
    this.waiters.splice(0).forEach(f => f());
  }
  send(type: string, data: Record<string, unknown>) {
    const env = { type, id: `evt_c${this.n++}`, session: null, ts: 0.1, data };
    const err = errors(env); if (err.length) throw new Error(`client frame ${type} invalid: ${err.join("; ")}`);
    this.ws.send(JSON.stringify(env));
  }
  frame(jpeg = JPEG) { this.ws.send(header(1, 0.5 + this.seq, ++this.seq, jpeg)); return this.seq; }
  async wait(pred: (e: any) => boolean, ms = 4000): Promise<any> {
    const end = Date.now() + ms; let from = 0;
    for (;;) {
      for (; from < this.got.length; from++) if (pred(this.got[from])) return this.got[from];
      const left = end - Date.now(); if (left <= 0) throw new Error("timeout waiting; got: " + this.got.map(e => e.type).join(","));
      await new Promise<void>(r => { this.waiters.push(r); setTimeout(r, left); });
    }
  }
  types() { return this.got.map(e => e.type); }
  lines() { return this.got.filter(e => e.type === "computer.commands").flatMap(e => e.data.cmds.map((c: any) => c.line as string)); }
  close() { this.ws.close(); }
}

export function start(scripts: string[] | undefined, cfg: Partial<Cfg> = {}, fake?: Provider) {
  const p = fake ?? fakeProvider("t", scripts);
  const server: Server = serve("127.0.0.1", 0, { provider: "fake:t", makeProvider: () => p, ...cfg });
  return { server, provider: p as ReturnType<typeof fakeProvider>, stop: () => server.stop() };
}
