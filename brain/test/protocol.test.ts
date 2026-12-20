import { afterAll, describe, expect, test } from "bun:test";
import { Client, SPEC, createData, errors, start, validate, header } from "./harness.ts";

const D = SPEC.$defs;
const env = (type: string, data: unknown, brain = false) => ({ type, data, ...(brain ? { id: "evt_1", session: "s_1", ts: 0.5 } : {}) });

describe("schema", () => {
  test("the schema compiles and every example validates", () => {
    expect(typeof validate).toBe("function");
    let n = 0;
    for (const [name, d] of Object.entries<any>(D)) {
      for (const type of d["x-events"] ?? []) for (const ex of d.examples ?? []) { n++; expect([name, type, errors(env(type, ex, d["x-direction"] === "brain-to-client"))]).toEqual([name, type, []]); }
    }
    expect(n).toBeGreaterThan(30);
  });
  test("unknown fields and a brain frame without id are rejected", () => {
    expect(errors(env("say", { text: "x", extra: 1 }, true)).length).toBeGreaterThan(0);
    expect(errors({ type: "say", data: { text: "x" } }).length).toBeGreaterThan(0);
  });
});

const stops: (() => void)[] = [];
afterAll(() => stops.forEach(f => f()));
async function session(scripts: string[] | undefined, create = createData(), cfg = {}) {
  const h = start(scripts, cfg); stops.push(h.stop);
  const c = await Client.open(h.server.port, create); return { h, c };
}

describe("a fake dry-run session", () => {
  test("every frame the brain sends validates, and the events are known", async () => {
    const { c } = await session(['say "hi"\nclick 64 48\ntype "hello"\npress cmd+delete\ndone "ok"\n']);
    c.frame();
    c.send("client.state", { held: [], frontmost_app: null, pointer: { x: 10, y: 10 } });
    c.send("input.text.append", { text: "show me a dry run" });
    await c.wait(e => e.type === "task.updated" && e.data.state === "done" && e.data.notes.length > 0);
    expect(c.bad).toEqual([]);
    const known = new Set(D.Envelope.properties.type.enum);
    for (const e of c.got) expect(known.has(e.type)).toBe(true);
    const types = new Set(c.types());
    for (const t of ["session.created", "computer.label.updated", "task.updated", "computer.safety.started", "computer.safety.finished", "computer.commands", "say", "clock.report"]) expect(types.has(t)).toBe(true);
    expect(c.lines()).toEqual(['say "hi"', "click 64 48", 'type "hello"', "press cmd+delete", 'done "ok"']);
    // dry-run: a confirm-level line is reported, never asked
    expect(types.has("confirm.request")).toBe(false);
    const fin = c.got.filter(e => e.type === "computer.safety.finished" && e.data.outcome);
    expect(fin.some(e => e.data.outcome === "confirm")).toBe(true);
    c.close();
  });
  test("a bad first frame closes the socket, the media header is the spec's", async () => {
    const { h } = await session(undefined);
    const raw = await Client.open(h.server.port, {}, true);
    raw.ws.send("{not json");
    await new Promise<void>(r => (raw.ws.onclose = () => r()));
    expect(D.Envelope).toBeTruthy();
    expect(SPEC["x-media"].header_bytes).toBe(13);
    expect(header(1, 0.5, 7, new Uint8Array(2)).length).toBe(15);
    expect(SPEC["x-modes"]).toEqual(["dry-run", "background", "drive", "guide"]);
  });
});
