import { afterAll, describe, expect, test } from "bun:test";
import { Client, createData, start } from "./harness.ts";
import { parseLine } from "../src/commands.ts";
import { assess } from "../src/gate.ts";
import { cleanTitle, isBrowser, matchInstant, parseTypeIn, pickResult, resultCandidates, sameResult } from "../src/instant.ts";
import { createProvider, defaultSpec, freeProvider, resetFreeState, FreeDownError, FREE_ROUTES, FREE_DOWN_BN, OfflineError, ProviderError } from "../src/providers.ts";
import { wav } from "../src/stt.ts";
import { JPEG } from "./jpeg.ts";

const stops: (() => void)[] = [];
afterAll(() => stops.forEach(f => f()));
const bg = () => createData({ mode: "background", target_app: "FixtureApp", capture: "app", capabilities: ["ax.query", "ax.elements"] });
async function open(scripts: string[] | undefined, create = createData(), cfg = {}) {
  const h = start(scripts, cfg); stops.push(h.stop);
  const c = await Client.open(h.server.port, create); c.frame(); return { h, c };
}
const done = (c: Client) => c.wait(e => e.type === "task.updated" && ["done", "stopped"].includes(e.data.state) && e.data.notes.length > 0);

describe("planner", () => {
  test("text request: lines streamed, results acked, task finished, one model call", async () => {
    const { h, c } = await open(['open "Notes"\nclick 10 10\ndone "opened"\n']);
    c.send("input.text.append", { text: "open the notes and click" });
    const t = await done(c);
    expect(t.data.state).toBe("done"); expect(t.data.notes).toEqual(["opened"]);
    expect(c.lines()).toEqual(['open "Notes"', "click 10 10", 'done "opened"']);
    expect(h.provider.calls.length).toBe(1);
    expect(c.bad).toEqual([]);
  });
  test("multi-turn in background mode: a second call only after a screen change", async () => {
    const { h, c } = await open(['click 10 10\n', 'type "hi"\ndone "typed"\n'], bg());
    c.send("input.text.append", { text: "click then type something" });
    await c.wait(e => e.type === "computer.commands" && e.data.cmds[0].line === "click 10 10");
    await Bun.sleep(300); expect(h.provider.calls.length).toBe(1); // waits for a fresh frame
    c.frame();
    const t = await done(c);
    expect(t.data.state).toBe("done"); expect(h.provider.calls.length).toBe(2);
    expect(c.got.find(e => e.type === "computer.commands").data.cmds[0].mode).toBe("background");
  });
  test("failure reaches the app as an error event and a stopped task", async () => {
    const { c } = await open(['click 10 10\n'], bg());
    c.ackErr["click 10 10"] = "off_target_window";
    c.send("input.text.append", { text: "click somewhere odd" });
    const e = await c.wait(e => e.type === "error"); expect(e.data.message).toContain("off_target_window");
    await c.wait(e => e.type === "task.updated" && e.data.state === "stopped");
  });
  test("a model that never finishes stops at max turns", async () => {
    const { c } = await open(['wait 10\n'], createData(), { maxTurns: 2 });
    c.send("input.text.append", { text: "wait forever please" });
    const e = await c.wait(e => e.type === "error"); expect(e.data.code).toBe("max_turns");
  });
  test("a stream in several chunks: the first line is sent before the reply ends", async () => {
    const slow = { name: "slow", async *stream() { yield "click 10 10\n"; await Bun.sleep(400); yield 'done "x"\n'; } };
    const h = start(undefined, {}, slow as any); stops.push(h.stop);
    const c = await Client.open(h.server.port); c.frame();
    c.send("input.text.append", { text: "go go go" });
    const first = await c.wait(e => e.type === "computer.commands");
    expect(first.data.cmds[0].line).toBe("click 10 10");
    expect(c.got.some(e => e.type === "computer.commands" && e.data.cmds[0].line.startsWith("done"))).toBe(false);
    await done(c);
  });
});

describe("instant commands", () => {
  test("scroll down: no model call, one scroll line", async () => {
    const { h, c } = await open(undefined);
    c.send("input.text.append", { text: "scroll down" });
    await done(c);
    expect(h.provider.calls.length).toBe(0);
    expect(c.lines()).toEqual(["scroll 64 48 0 360"]);
  });
  test("next tab: the key press carries the latest frame_seq", async () => {
    const { c } = await open(undefined);
    c.send("input.text.append", { text: "next tab" });
    const cmds = await c.wait(e => e.type === "computer.commands");
    expect(cmds.data.cmds[0].line).toBe("press control+tab");
    expect(typeof cmds.data.frame_seq).toBe("number");
    await done(c);
  });
  test("next tab in background: ok only when the screen changed; one retry; else a failure", async () => {
    const other = new Uint8Array([...JPEG, 0]);
    const a = await open(undefined, bg());
    let n = 0; const iv = setInterval(() => { try { a.c.frame(n++ >= 1 ? other : JPEG); } catch { /* closed */ } }, 120); stops.push(() => clearInterval(iv));
    a.c.send("input.text.append", { text: "next tab" });
    const t = await done(a.c); clearInterval(iv);
    expect(t.data.state).toBe("done"); expect(a.c.lines()).toEqual(["press control+tab"]);
    const b = await open(undefined, bg());
    const iv2 = setInterval(() => { try { b.c.frame(); } catch { /* closed */ } }, 120); stops.push(() => clearInterval(iv2));
    b.c.send("input.text.append", { text: "next tab" });
    const t2 = await done(b.c); clearInterval(iv2);
    expect(t2.data.state).toBe("stopped"); expect(b.c.lines()).toEqual(["press control+tab", "press control+tab"]); // one retry, then a failure
  });
  test("Bangla scroll and again", async () => {
    const { h, c } = await open(undefined);
    c.send("input.text.append", { text: "নিচে যাও" }); await done(c);
    c.send("input.text.append", { text: "again" }); await c.wait(e => e.type === "task.updated" && e.data.task_id === 2 && e.data.state === "done");
    expect(c.lines()).toEqual(["scroll 64 48 0 360", "scroll 64 48 0 360"]); expect(h.provider.calls.length).toBe(0);
  });
  test("grammar", () => {
    expect(matchInstant("open the settings and turn on dark mode")).toBeNull();
    expect(matchInstant("type a reply to Anna")).toBeNull();
    expect(matchInstant("reload", { app: "Notes" })).toBeNull();
    expect(matchInstant("reload", { app: "Safari" })!.lines(0, 0)).toEqual(["press cmd+r"]);
    expect(matchInstant("next tab")!.lines(0, 0)).toEqual(["press control+tab"]);
    expect(matchInstant("open Safari")!.lines(0, 0)).toEqual(['open "Safari"']);
    expect(matchInstant("scroll down a page")!.lines(100, 1000)).toEqual(["scroll 50 500 0 850"]);
  });
});

describe("safety", () => {
  const table = { table: "t1", frame_seq: 1, frame: [128, 96], elements: [{ n: 1, role: "AXButton", title: "Send", x: 10, y: 10, w: 20, h: 10 }, { n: 2, role: "AXButton", title: "Search", x: 40, y: 10, w: 20, h: 10 }, { n: 3, role: "AXSecureTextField", title: "Password", x: 10, y: 30, w: 40, h: 10 }] };
  test("a Send button asks first; Yes sends it, No withdraws it", async () => {
    const { c } = await open(['press #1\ndone "sent"\n'], bg());
    c.send("ax.elements", table); c.confirm = true;
    c.send("input.text.append", { text: "please press the send button" });
    const q = await c.wait(e => e.type === "confirm.request");
    expect(q.data.summary).toContain("press #1"); expect(q.data.countdown_s).toBe(60);
    await done(c); expect(c.lines()[0]).toBe("press #1");
    expect(c.bad).toEqual([]);
    // declined
    const d = await open(['press #1\n'], bg());
    d.c.send("ax.elements", table); d.c.confirm = false;
    d.c.send("input.text.append", { text: "please press the send button" });
    await d.c.wait(e => e.type === "task.updated" && e.data.state === "stopped");
    expect(d.c.lines()).toEqual([]);
    expect(d.c.got.some(e => e.type === "computer.safety.finished" && e.data.withdrawn)).toBe(true);
    expect(d.c.bad).toEqual([]);
  });
  test("an ordinary element never asks; a password field is refused outright", () => {
    const t = { table: "t1", frameSeq: 1, width: 128, height: 96, truncated: false, elements: new Map(table.elements.map(e => [e.n, { ...e, role: e.role }])) } as any;
    const p = (l: string) => (parseLine(l, { width: 128, height: 96, table: t }) as any).cmd;
    expect(assess(p("press #2"), { table: t }).action).toBe("allow");
    expect(assess(p("press #1"), { table: t }).action).toBe("confirm");
    expect(assess(p('type #3 "hunter2"'), { table: t }).action).toBe("deny");
    expect(assess(p("click 15 14"), { table: t }).action).toBe("confirm"); // a pixel click on Send
    expect(assess(p("press cmd+q"), {}).action).toBe("confirm");
    expect(assess(p("press cmd+delete"), {}).action).toBe("confirm");
    expect(assess(p('type "sudo rm -rf /"'), {}).action).toBe("deny");
    expect(assess(p('type "4111 1111 1111 1111"'), {}).action).toBe("deny");
    expect(assess(p("press return"), { app: "Mail" }).action).toBe("confirm");
    expect(assess(p("press ctrl+w"), { platform: "windows" }).action).toBe("confirm");
    expect(assess(p("press cmd+t"), {}).action).toBe("allow");
  });
  test("guide mode never acts", async () => {
    const { c } = await open(['click 10 10\n', 'answer "Open the menu"\npoint 20 20 "here"\n'], createData({ mode: "guide" }));
    c.send("input.text.append", { text: "how do I open the menu" });
    await done(c);
    expect(c.lines().some(l => l.startsWith("click"))).toBe(false);
    expect(c.lines()).toContain("point 20 20 \"here\"");
  });
  test("stop (Esc) ends the task and says Paused", async () => {
    const slow = { name: "slow", async *stream(_m: any, _i: any, sig: AbortSignal) { yield "click 10 10\n"; for (let i = 0; i < 50 && !sig.aborted; i++) await Bun.sleep(50); yield 'done "late"\n'; } };
    const h = start(undefined, {}, slow as any); stops.push(h.stop);
    const c = await Client.open(h.server.port); c.frame();
    c.send("input.text.append", { text: "do a long thing" });
    await c.wait(e => e.type === "computer.commands");
    c.send("computer.input.nack", { scope: "escape", cmd_ids: [], released: [] });
    await c.wait(e => e.type === "computer.label.updated" && e.data.label === "Paused");
    await c.wait(e => e.type === "task.updated" && e.data.state === "stopped");
    expect(c.lines().some(l => l.startsWith("done"))).toBe(false);
    // and the session takes a new request afterwards
    c.send("input.text.append", { text: "scroll up" }); await c.wait(e => e.type === "computer.commands" && e.data.cmds[0].line.startsWith("scroll"));
  });
  test("drive without consent and a scripted model outside dry-run are refused with clear codes", async () => {
    const h = start(undefined); stops.push(h.stop);
    const c = await Client.open(h.server.port, createData({ mode: "drive", drive_consent: true })); c.frame();
    c.send("input.text.append", { text: "do something big" });
    const e = await c.wait(e => e.type === "error"); expect(e.data.code).toBe("dry_run_only");
  });
});

describe("providers", () => {
  test("missing key is reported, free needs none", async () => {
    const h = start(undefined, { provider: "openrouter:x/y", makeProvider: undefined, env: {} }); stops.push(h.stop);
    const c = await Client.open(h.server.port); c.frame();
    c.send("input.text.append", { text: "do something big" });
    const e = await c.wait(e => e.type === "error"); expect(e.data.code).toBe("missing_key"); expect(e.data.message).toContain("OPENROUTER_API_KEY");
    expect(defaultSpec({})).toBe("free:auto"); expect(defaultSpec({ OPENROUTER_API_KEY: "k" })).toStartWith("openrouter:");
    expect(() => createProvider("free:auto", {})).not.toThrow();
  });
  test("free:auto falls back from a 429 to the next route (fake servers only)", async () => {
    const hits: string[] = [];
    const mk = (status: number, text: string) => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) { hits.push(`${status}:${new URL(req.url).port}`); return status === 200 ? new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }) : new Response("slow down", { status }); } });
    const a = mk(429, ""), b = mk(500, ""), c = mk(200, 'done "free"\n');
    try {
      const p = freeProvider([a, b, c].map(s => ({ url: `http://127.0.0.1:${s.port}/v1`, model: "m" })));
      let out = ""; for await (const t of p.stream([{ role: "system", content: "s" }, { role: "user", content: "u" }], [])) out += t;
      expect(out).toBe('done "free"\n'); expect(hits.length).toBe(3);
      const dead = freeProvider([{ url: `http://127.0.0.1:${a.port}/v1`, model: "m" }]);
      await expect((async () => { for await (const _ of dead.stream([], [])) { /* */ } })()).rejects.toThrow(/out of quota/);
    } finally { a.stop(true); b.stop(true); c.stop(true); }
  });
  test("speech: push to talk is transcribed by a fake whisper server, then runs as a request", async () => {
    const w = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { const f = await req.formData(); expect((f.get("file") as File).size).toBeGreaterThan(44); return Response.json({ text: "scroll down" }); } });
    try {
      const h = start(undefined, { stt: "whisper-local", env: { OPENSKY_WHISPER_LOCAL_BASE_URL: `http://127.0.0.1:${w.port}/v1` } }); stops.push(h.stop);
      const c = await Client.open(h.server.port); c.frame();
      const pcm = new Uint8Array(4800); c.ws.send(new Uint8Array([2, ...new Uint8Array(new Float64Array([1]).buffer).reverse(), 0, 0, 0, 1, ...pcm]));
      c.send("input.audio.end", {});
      await c.wait(e => e.type === "computer.commands");
      expect(c.lines()[0]).toStartWith("scroll"); expect(wav(pcm).length).toBe(44 + pcm.length);
    } finally { w.stop(true); }
  });
});

describe("parser", () => {
  const P = (l: string) => parseLine(l, { width: 1280, height: 720 });
  test("lenient forms", () => {
    expect((P("1. `click(100, 200)`") as any).cmd.raw).toBe("click 100 200");
    expect((P("- right click 5 5") as any).cmd.raw).toBe("click 5 5 right");
    expect((P('type "a \\"b\\"\\n"') as any).cmd.args.text).toBe('a "b"\n');
    expect(P("Sure, here you go")).toBeNull();
    expect((P("click 5000 5") as any).error).toContain("outside");
    expect((P("press #4") as any).error).toContain("no element");
  });
});

describe("crop (copy and inspect)", () => {
  test("cropJpeg returns a valid PNG of the region, clipped to the picture", async () => {
    const { cropJpeg, zoomJpeg } = await import("../src/crop.ts");
    const { JPEG } = await import("./jpeg.ts");
    const c = (await cropJpeg(JPEG, 10, 10, 40, 30))!;
    expect([c.width, c.height]).toEqual([40, 30]);
    const back = await new Bun.Image(c.png).metadata(); expect([back.width, back.height, back.format]).toEqual([40, 30, "png"]);
    const clipped = (await cropJpeg(JPEG, 100, 80, 100, 100))!; expect([clipped.width, clipped.height]).toEqual([28, 16]);
    expect(await cropJpeg(JPEG, 500, 500, 20, 20)).toBeNull();
    const z = await zoomJpeg(JPEG, 10, 10, 40, 30); expect((await new Bun.Image(z!).metadata()).width).toBe(160);
  });
  test("copy sends the crop with the command; inspect draws a box and the next turn carries a zoom", async () => {
    const { h, c } = await open(['copy 10 10 40 30\ninspect 20 20 30 30\n', 'done "ok"\n']);
    c.send("input.text.append", { text: "copy that bit then look closer" });
    await done(c);
    const copy = c.got.find(e => e.type === "computer.commands" && e.data.cmds[0].line.startsWith("copy")).data.cmds[0];
    expect(copy.image.width).toBe(40); expect(Buffer.from(copy.image.png, "base64").subarray(1, 4).toString()).toBe("PNG");
    expect(c.got.some(e => e.type === "ink.draw" && e.data.shape === "rect")).toBe(true);
    expect(h.provider.calls.map(x => x.images)).toEqual([1, 2]);
    expect(c.bad).toEqual([]);
  });
});

describe("finishing without the model (free-model behaviour)", () => {
  const T = (extra: any[] = [], valueOfField = "") => ({ table: "t1", frame_seq: 1, frame: [128, 96], elements: [
    { n: 1, role: "AXTextField", title: "search-field", value: valueOfField, x: 10, y: 10, w: 60, h: 14 },
    { n: 2, role: "AXButton", title: "Search", x: 80, y: 10, w: 30, h: 14 },
    { n: 3, role: "AXStaticText", title: "result-label", value: "Results for Jev", x: 10, y: 40, w: 80, h: 14 }, ...extra] });
  /** a live-ish client: a new frame and an unchanged-table note every 100 ms */
  function pump(c: Client) { c.send("ax.elements", T()); const i = setInterval(() => { const s = c.frame(); try { c.send("ax.elements", { table: "t1", frame_seq: s, frame: [128, 96], unchanged: true, elements: [] }); } catch { /* closed */ } }, 100); stops.push(() => clearInterval(i)); }
  function pump2(c: Client, v: string) { c.send("ax.elements", T([], v)); const i = setInterval(() => { const s = c.frame(); try { c.send("ax.elements", { table: "t1", frame_seq: s, frame: [128, 96], unchanged: true, elements: [] }); } catch { /* closed */ } }, 100); stops.push(() => clearInterval(i)); }
  const calls = (h: any) => h.provider.calls.length;

  test("a model that never writes done and repeats its last step: the search ends as done in 1 call (local decider)", async () => {
    const { h, c } = await open(['press #1\ntype #1 "Jev"\npress #2\n'], bg());
    pump(c); c.send("input.text.append", { text: "search for Jev" });
    const t = await done(c); expect(t.data.state).toBe("done"); expect(calls(h)).toBe(1);
  });
  test("a longer task with no evidence: the repeat is caught, done in 2 calls, nothing typed twice", async () => {
    const { h, c } = await open(['press #1\ntype #1 "Jev"\npress #2\n'], bg());
    pump(c); c.send("input.text.append", { text: "click the field, type Jev, then press search" });
    const t = await done(c); expect(t.data.state).toBe("done"); expect(calls(h)).toBe(2);
    expect(c.lines().filter(l => l.startsWith("type"))).toEqual(['type #1 "Jev"']);
    expect(c.lines().filter(l => l === "press #2").length).toBe(1);
  });
  test("expect: finished by the brain in 1 call when the text is on screen; unmet expect goes back to the model once", async () => {
    const a = await open(['press #1\ntype #1 "Jev"\npress #2\nexpect "Results for Jev"\n'], bg());
    pump(a.c); a.c.send("input.text.append", { text: "click the field, type Jev, then press search" });
    expect((await done(a.c)).data.state).toBe("done"); expect(calls(a.h)).toBe(1);
    expect(a.c.lines().some(l => l.startsWith("expect"))).toBe(false); // never sent to the client
    const b = await open(['press #2\nexpect "Nothing like this"\n', 'press #1\ndone "gave up"\n'], bg());
    pump(b.c); b.c.send("input.text.append", { text: "press search then see the unicorn" });
    await done(b.c); expect(calls(b.h)).toBe(2);
    expect(b.h.provider.calls[1].messages[1].content).toContain('You expected "Nothing like this"');
  });
  test("dry-run accepts the plan's expect without a screen", async () => {
    const { h, c } = await open(['click 10 10\nexpect "anything"\n']);
    c.send("input.text.append", { text: "click and then expect" }); const t = await done(c);
    expect(t.data.state).toBe("done"); expect(calls(h)).toBe(1);
  });
  test("type replaces: a field that holds other text is selected first; a field that already holds it is left alone", async () => {
    const a = await open(['type #1 "abc"\nexpect "Results for Jev"\n'], bg());
    a.c.send("ax.elements", T([], "old")); pump2(a.c, "old"); a.c.send("input.text.append", { text: "fill it with new words" }); await done(a.c);
    expect(a.c.lines().filter(l => !l.startsWith("done"))).toEqual(["focus #1", "press cmd+a", 'type #1 "abc"']);
    const b = await open(['type #1 "abc"\nexpect "Results for Jev"\n'], bg());
    pump2(b.c, "abc"); b.c.send("input.text.append", { text: "fill it with new words" }); await done(b.c);
    expect(b.c.lines()).toEqual([]);
  });
  test("background_focus on the focus step or on the type itself: the text lands once, never twice", async () => {
    const a = await open(['type #1 "abc"\nexpect "Results for Jev"\n'], bg());
    a.c.ackErr["focus #1"] = "background_focus: no focus in the background"; a.c.ackErr['type #1 "abc"'] = "background_focus: no focus in the background";
    a.c.send("ax.elements", T([], "old")); pump2(a.c, "old"); a.c.send("input.text.append", { text: "fill it with new words" });
    await a.c.wait(e => e.type === "computer.commands" && e.data.cmds[0].line.startsWith("type #1"));
    const s = a.c.frame(); a.c.send("ax.elements", { ...T([], "abc"), frame_seq: s }); // the screen shows the text did land
    const t = await done(a.c);
    expect(a.c.lines().filter(l => l.startsWith("type"))).toEqual(['type #1 "abc"']);
    expect(t.data.state).toBe("done");
  });
  test("a bare type into a document inserts (never wipes); a bare type into a single-line field replaces; a planned type #N on a document replaces", async () => {
    const tbl = (role: string, value: string) => ({ table: "t1", frame_seq: 1, frame: [128, 96], elements: [{ n: 1, role, title: "Text editor", value, x: 5, y: 5, w: 100, h: 80 }] });
    const a = await open(undefined, bg()); // document holding "hello" + bare instant type: insert, no select-all, no focus step
    a.c.send("ax.elements", tbl("document", "hello")); a.c.send("input.text.append", { text: 'type "X"' }); await done(a.c);
    expect(a.c.lines().filter(l => !l.startsWith("done"))).toEqual(['type #1 "X"']);
    const s = await open(undefined, bg()); // search field holding "old" + bare type "new": replaced
    s.c.send("ax.elements", tbl("AXTextField", "old")); s.c.send("input.text.append", { text: 'type "new"' }); await done(s.c);
    expect(s.c.lines().filter(l => !l.startsWith("done"))).toEqual(["focus #1", "press cmd+a", 'type #1 "new"']);
    const b = await open(['press #1\ntype #1 "hello from the OpenSky box"\ndone "typed"\n'], bg()); // the planner wrote the element itself: replace
    b.c.send("ax.elements", tbl("document", "hello")); b.c.send("input.text.append", { text: "write the greeting into the editor" }); await done(b.c);
    expect(b.c.lines().filter(l => l.startsWith("type") || l.includes("+a"))).toEqual(["press cmd+a", 'type #1 "hello from the OpenSky box"']);
    const e = await open(undefined, bg()); // an empty document: just typed
    e.c.send("ax.elements", tbl("document", "")); e.c.send("input.text.append", { text: 'type "hello"' }); await done(e.c);
    expect(e.c.lines()).toEqual(['type #1 "hello"']); // the bare type resolved to #1; the second try never reached the client
    const long = await open(['type #1 "hello"\ndone "typed"\n'], bg()); // a long document is never wiped, even when named
    long.c.send("ax.elements", tbl("document", "x".repeat(200))); long.c.send("input.text.append", { text: "greet in the editor" }); await done(long.c);
    expect(long.c.lines().filter(l => l.startsWith("type") || l.includes("+a"))).toEqual(['type #1 "hello"']); // the bare type resolved to #1; the second try never reached the client
  });
  test("Edge: browser chrome is skipped, the page field is replaced; two page fields ask which one", async () => {
    const mk = (els: any[]) => ({ table: "t1", frame_seq: 1, frame: [128, 96], elements: els.map((e, i) => ({ n: e.n ?? i + 1, ...e })) });
    const chrome = { n: 16, role: "field", title: "Address and search bar", x: 5, y: 2, w: 100, h: 10 };
    const search = { n: 19, role: "field", title: "Search", value: "hello", x: 20, y: 40, w: 50, h: 8 };
    // a) the page is a document holding the field (the unnamed #1)
    const a = await open(undefined, bg());
    a.c.send("ax.elements", mk([{ n: 1, role: "document", x: 2, y: 20, w: 120, h: 70 }, chrome, search])); a.c.send("input.text.append", { text: 'type "new"' }); await done(a.c);
    expect(a.c.lines().filter(l => !l.startsWith("done"))).toEqual(["focus #19", "press cmd+a", 'type #19 "new"']);
    // b) no document at all, only an unnamed control next to the chrome and the field
    const b = await open(undefined, bg());
    b.c.send("ax.elements", mk([{ n: 1, role: "field", x: 2, y: 20, w: 10, h: 10 }, chrome, search])); b.c.send("input.text.append", { text: 'type "new"' }); await done(b.c);
    expect(b.c.lines().filter(l => !l.startsWith("done"))).toEqual(["focus #19", "press cmd+a", 'type #19 "new"']);
    // c) two real page fields: no guess, no raw typing
    const c2 = await open(undefined, bg());
    c2.c.send("ax.elements", mk([{ n: 1, role: "document", x: 2, y: 20, w: 120, h: 70 }, chrome, search, { n: 20, role: "field", title: "Email", x: 20, y: 60, w: 50, h: 8 }]));
    c2.c.send("input.text.append", { text: 'type "new"' });
    const said = await c2.c.wait(e => e.type === "say");
    expect(said.data.text).toBe("Which field: Search or Email? Say it again with the field name.");
    const t = await done(c2.c);
    expect(t.data.state).toBe("done"); expect(t.data.notes).toEqual([said.data.text]); // a question the box shows, not a failure
    expect(c2.c.types()).not.toContain("error");
    expect(c2.c.lines().filter(l => l.startsWith("type"))).toEqual([]);
    // d) the user answers with a field name: the resolver matches it in the request and types there
    const d = await open(['type "new"\ndone "typed"\n'], bg());
    d.c.send("ax.elements", mk([{ n: 1, role: "document", x: 2, y: 20, w: 120, h: 70 }, chrome, search, { n: 20, role: "field", title: "Email", x: 20, y: 60, w: 50, h: 8 }]));
    d.c.send("input.text.append", { text: "type new in Email" }); await done(d.c);
    expect(d.c.lines().filter(l => l.startsWith("type"))).toEqual(['type #20 "new"']);
    // e) the same planned type with a field that is not named still asks
    const e2 = await open(['type "new"\ndone "typed"\n'], bg());
    e2.c.send("ax.elements", mk([{ n: 1, role: "document", x: 2, y: 20, w: 120, h: 70 }, chrome, search, { n: 20, role: "field", title: "Email", x: 20, y: 60, w: 50, h: 8 }]));
    e2.c.send("input.text.append", { text: "write new there" });
    expect((await e2.c.wait(x => x.type === "say")).data.text).toContain("Which field");
  });
  test("type \"x\" in <field>: instant when the field exists (EN and BN), the model otherwise", async () => {
    const mk = (els: any[]) => ({ table: "t1", frame_seq: 1, frame: [128, 96], elements: els.map((e, i) => ({ n: e.n ?? i + 1, ...e })) });
    const els = [{ n: 1, role: "document", x: 2, y: 20, w: 120, h: 70 }, { n: 16, role: "field", title: "Address and search bar", x: 5, y: 2, w: 100, h: 10 },
      { n: 19, role: "field", title: "Search", value: "hello", x: 20, y: 40, w: 50, h: 8 }, { n: 20, role: "field", title: "Email", x: 20, y: 60, w: 50, h: 8 }, { n: 21, role: "field", title: "ইমেইল", x: 20, y: 75, w: 50, h: 8 }];
    const run = async (text: string, scripts?: string[]) => { const x = await open(scripts, bg()); x.c.send("ax.elements", mk(els)); x.c.send("input.text.append", { text }); await done(x.c); return x; };
    for (const t of ['type "new" in Email', "type new into the Email field", "Type new in email"]) {
      const x = await run(t); expect(x.h.provider.calls.length).toBe(0); // no model call
      expect(x.c.lines().filter(l => !l.startsWith("done"))).toEqual(['type #20 "new"']);
    }
    const s = await run("type new into Search"); expect(s.h.provider.calls.length).toBe(0);
    expect(s.c.lines().filter(l => !l.startsWith("done"))).toEqual(["focus #19", "press cmd+a", 'type #19 "new"']);
    const bn = await run('ইমেইল এ "new" লেখো'); expect(bn.h.provider.calls.length).toBe(0);
    expect(bn.c.lines().filter(l => !l.startsWith("done"))).toEqual(['type #21 "new"']);
    const no = await run('type "new" in Phone', ['say "which phone?"\n']); // no such field: not instant, the model is asked
    expect(no.h.provider.calls.length).toBeGreaterThan(0); expect(no.c.lines().some(l => l.startsWith("type"))).toBe(false);
    expect(parseTypeIn("type hello from the OpenSky box")).toBeNull();
    expect(parseTypeIn("type new in Email")).toEqual({ text: "new", field: "Email" });
    expect(parseTypeIn('type "a in b" in the Notes box')).toEqual({ text: "a in b", field: "Notes" });
  });
});

describe("fix1", () => {
  test("C3: open the second result / link / ordinals (EN+BN) go to the model, real names still open", () => {
    for (const t of ["open the second result", "open first link", "open the 3rd result", "open the last link", "দ্বিতীয় ফলাফল খোলো", "প্রথম লিংক খোলো"]) expect(matchInstant(t)).toBeNull();
    expect(matchInstant("open Safari")).not.toBeNull(); expect(matchInstant("Safari খোলো")).not.toBeNull();
  });
  test("D6: every route unreachable is OfflineError (no busy text); a real 429 stays busy", async () => {
    const dead = freeProvider([{ url: "http://127.0.0.1:1/v1", model: "m" }, { url: "http://127.0.0.1:1/v1", model: "m" }]);
    const err = await (async () => { for await (const _ of dead.stream([], [])) { /* */ } })().catch(e => e);
    expect(err).toBeInstanceOf(OfflineError); expect(err.message).toBe("No internet connection. Check Wi-Fi and try again.");
    const busy = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("no", { status: 429 }) });
    try { const p = freeProvider([{ url: `http://127.0.0.1:${busy.port}/v1`, model: "m" }]); await expect((async () => { for await (const _ of p.stream([], [])) { /* */ } })()).rejects.toThrow(/out of quota/); } finally { busy.stop(true); }
  });
  test("D6: the offline text reaches the client as an error event, Bangla for a Bangla task", async () => {
    const off = { name: "off", async *stream() { throw new OfflineError(); } };
    for (const [task, want] of [["do a thing for me", "No internet connection. Check Wi-Fi and try again."], ["আমার জন্য একটা কাজ করো", "ইন্টারনেট সংযোগ নেই। ওয়াই-ফাই দেখে আবার চেষ্টা করুন।"]]) {
      const h = start(undefined, {}, off as any); stops.push(h.stop);
      const c = await Client.open(h.server.port); c.frame(); c.send("input.text.append", { text: task });
      const e = await c.wait(e => e.type === "error"); expect(e.data.code).toBe("offline"); expect(e.data.message).toBe(want);
    }
  });
  test("C6: a model that keeps clicking with no screen change is stopped", async () => {
    const lines = Array.from({ length: 10 }, (_, i) => `click ${10 + i * 10} 10\n`);
    const h = start(lines, { maxTurns: 10 }); stops.push(h.stop);
    const c = await Client.open(h.server.port, bg()); c.frame();
    const iv = setInterval(() => c.frame(), 100);
    try {
      c.send("input.text.append", { text: "find the impossible thing" });
      const e = await c.wait(e => e.type === "error", 12000);
      expect(e.data.code).toBe("no_progress"); expect(e.data.message).toContain("I couldn't find a way to do that on this screen.");
      expect(h.provider.calls.length).toBeLessThan(6);
    } finally { clearInterval(iv); }
  }, 20000);
  test("C6 (clock): a screen that differs by a few pixels each frame still counts as unchanged", async () => {
    const tick = [await new Bun.Image(Uint8Array.from(JPEG)).modulate({ brightness: 1.05 }).jpeg().bytes(), await new Bun.Image(Uint8Array.from(JPEG)).modulate({ brightness: 1.1 }).jpeg().bytes()];
    expect(Buffer.from(tick[0]).equals(Buffer.from(JPEG))).toBe(false);
    const h = start(Array.from({ length: 10 }, (_, i) => `click ${10 + i * 10} 10\n`), { maxTurns: 10 }); stops.push(h.stop);
    const c = await Client.open(h.server.port, bg()); c.frame();
    let n = 0; const iv = setInterval(() => c.frame(tick[n++ % 2] as any), 100), t0 = Date.now();
    try {
      c.send("input.text.append", { text: "click the purple button" });
      const e = await c.wait(e => e.type === "error", 15000);
      expect(e.data.code).toBe("no_progress"); expect(e.data.message).toContain("I couldn't find a way to do that on this screen.");
      expect(Date.now() - t0).toBeLessThan(15000);
    } finally { clearInterval(iv); }
  }, 20000);
  test("a real multi-step task whose pages change is not stopped", async () => {
    const pages = [JPEG, await new Bun.Image(Uint8Array.from(JPEG)).modulate({ brightness: 0.3 }).jpeg().bytes()];
    const h = start(['click 10 10\n', 'click 20 10\n', 'click 30 10\n', 'click 40 10\n', 'click 50 10\n', 'done "went through five pages"\n']); stops.push(h.stop);
    const c = await Client.open(h.server.port, bg()); c.frame();
    const iv = setInterval(() => c.frame(pages[h.provider.calls.length % 2] as any), 100); // the page changes with every model turn
    try { c.send("input.text.append", { text: "go through the pages" }); const t = await done(c); expect(t.data.state).toBe("done"); expect(h.provider.calls.length).toBe(6); } finally { clearInterval(iv); }
  }, 30000);
  test("an action budget with no done stops even when the screen keeps changing", async () => {
    const pages = [JPEG, await new Bun.Image(Uint8Array.from(JPEG)).modulate({ brightness: 0.3 }).jpeg().bytes()];
    const h = start(Array.from({ length: 4 }, (_, k) => Array.from({ length: 5 }, (_, i) => `click ${5 + i * 20} ${5 + k * 20}`).join("\n") + "\n")); stops.push(h.stop);
    const c = await Client.open(h.server.port, bg()); c.frame();
    const iv = setInterval(() => c.frame(pages[h.provider.calls.length % 2] as any), 100); // the page changes with every model turn
    try { c.send("input.text.append", { text: "click everything you can find" }); const e = await c.wait(e => e.type === "error", 20000); expect(e.data.code).toBe("no_progress"); expect(h.provider.calls.length).toBeLessThanOrEqual(3); } finally { clearInterval(iv); }
  }, 30000);
  test("Windows C3: the identical drag repeated is a loop, never a false done", async () => {
    const h = start(['drag 30 50 31 50\n'], { maxTurns: 12 }); stops.push(h.stop);
    const c = await Client.open(h.server.port, bg()); c.frame();
    const iv = setInterval(() => c.frame(), 100);
    try {
      c.send("input.text.append", { text: "open the second result" });
      const e = await c.wait(e => e.type === "error", 15000);
      expect(e.data.code).toBe("no_progress"); expect(h.provider.calls.length).toBeLessThanOrEqual(4);
      expect(c.got.some(e => e.type === "task.updated" && e.data.state === "done")).toBe(false);
    } finally { clearInterval(iv); }
  }, 20000);
  test("C2: a type refused as read-only goes back to the model with a Ctrl+L hint, not a stop", async () => {
    const { h, c } = await open(['type "cats"\n', 'press control+l\ndone "searched"\n'], createData({ platform: "windows" }));
    c.ackErr['type "cats"'] = "field is read-only";
    c.send("input.text.append", { text: "find cats on the web now" });
    const t = await done(c);
    expect(t.data.state).toBe("done"); expect(h.provider.calls.length).toBe(2);
    expect(h.provider.calls[1].messages.at(-1)!.content).toMatch(/Ctrl\+L|Cmd\+L/);
  });
  test("B2: a big scroll is split so no line goes past the safe wheel range", () => {
    const ls = matchInstant("scroll down 30")!.lines(1000, 2000);
    expect(ls.length).toBeGreaterThan(1);
    for (const l of ls) expect(Math.abs(Number(l.split(" ")[4]))).toBeLessThanOrEqual(1200);
    expect(ls.reduce((a, l) => a + Number(l.split(" ")[4]), 0)).toBe(3600);
    expect(parseLine("scroll 10 10 0 9000", { width: 100, height: 100 } as any)).toMatchObject({ cmd: { args: { dy: 1200 } } });
  });
});

describe("fix1 round 3", () => {
  const T = () => ({ table: "t1", frame_seq: 1, frame: [128, 96], elements: [
    { n: 1, role: "AXTextField", title: "Name", value: "", x: 5, y: 5, w: 100, h: 12 },
    { n: 2, role: "AXTextField", title: "Email", value: "", x: 5, y: 25, w: 100, h: 12 },
    { n: 3, role: "AXTextField", title: "Phone", value: "", x: 5, y: 45, w: 100, h: 12 },
    { n: 4, role: "AXLink", title: "Dhaka weather forecast", x: 5, y: 65, w: 100, h: 12 }] });
  function pump(c: Client) { c.send("ax.elements", T()); const i = setInterval(() => { const sq = c.frame(); try { c.send("ax.elements", { table: "t1", frame_seq: sq, frame: [128, 96], unchanged: true, elements: [] }); } catch { /* closed */ } }, 100); stops.push(() => clearInterval(i)); }
  const err = (c: Client) => c.wait(e => e.type === "error", 12000);
  test("B4: typing that changes few pixels is progress: four typed turns on an unchanged screen are not stopped", async () => {
    const { h, c } = await open(['type #1 "aaa"\n', 'type #1 "bbb"\n', 'type #1 "ccc"\n', 'type #1 "ddd"\n', 'done "typed"\n'], bg());
    pump(c); c.send("input.text.append", { text: "keep typing things in the box" });
    const t = await done(c); expect(t.data.state).toBe("done"); expect(h.provider.calls.length).toBe(5);
    expect(c.got.some(e => e.type === "error")).toBe(false);
  }, 30000);
  test("C3: open <made-up url> for 'the second result' is refused back to the model", async () => {
    const { h, c } = await open(['open "https://weather.com/x?id=b1a5"\ndone "Second result opened"\n', 'press #4\ndone "opened"\n'], bg());
    pump(c); c.send("input.text.append", { text: "open the second result" });
    await done(c);
    expect(c.lines().some(l => l.startsWith("open "))).toBe(false); expect(h.provider.calls.length).toBe(2);
    expect(h.provider.calls[1].messages.at(-1)!.content).toContain("not on the screen");
  }, 20000);
  test("C6: a done that says it could not do it is a not_done error, EN and BN", async () => {
    for (const [d, task] of [["There is no purple button on this page", "click the purple button"], ["বেগুনি বোতাম নেই", "বেগুনি বোতামে ক্লিক করো"]]) {
      const { c } = await open([`done "${d}"\n`], bg()); pump(c); c.send("input.text.append", { text: task });
      const e = await err(c); expect(e.data.code).toBe("not_done"); expect(e.data.message).toBe(d);
    }
  }, 20000);
  test("C4: a request that names Name and Email types each text into its own field", async () => {
    const { c } = await open(['type "Jane Doe"\ntype "jane@x.com"\ndone "filled"\n'], bg());
    pump(c); c.send("input.text.append", { text: "fill the form with Name Jane Doe and Email jane@x.com" });
    await done(c);
    expect(c.got.some(e => e.type === "say" && /Which field/.test(e.data.text))).toBe(false);
    expect(c.lines().filter(l => l.startsWith("type #"))).toEqual(['type #1 "Jane Doe"', 'type #2 "jane@x.com"']);
  }, 20000);
  test("D: a 413 is retried once smaller on the same route, then the next route; never 'busy'", async () => {
    const hits: string[] = [];
    const big = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) { const b = await req.text(); hits.push(b.includes("image_url") ? "img" : "noimg"); return b.includes("image_url") ? new Response("too long", { status: 413 }) : new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: 'done "ok"\n' } }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } }); } });
    const always = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("too long", { status: 413 }) });
    try {
      const p = freeProvider([{ url: `http://127.0.0.1:${big.port}/v1`, model: "m" }]);
      let out = ""; for await (const t of p.stream([{ role: "system", content: "s" }, { role: "user", content: "u" }], [JPEG])) out += t;
      expect(out).toBe('done "ok"\n'); expect(hits).toEqual(["img", "noimg"]);
      const q = freeProvider([{ url: `http://127.0.0.1:${always.port}/v1`, model: "m" }]);
      const e = await (async () => { for await (const _ of q.stream([], [JPEG])) { /* */ } })().catch(x => x);
      expect(e.message).toContain("too large"); expect(e.message).not.toMatch(/busy/);
    } finally { big.stop(true); always.stop(true); }
  });
});

describe("fix1 round 4", () => {
  const T = () => ({ table: "t1", frame_seq: 1, frame: [128, 96], elements: [
    { n: 1, role: "AXTextField", title: "Search", value: "", x: 5, y: 5, w: 100, h: 12 },
    { n: 2, role: "AXTextField", title: "Address bar", value: "example.com/start", x: 5, y: 25, w: 100, h: 12 },
    { n: 4, role: "AXLink", title: "Dhaka weather forecast", x: 5, y: 65, w: 100, h: 12 }] });
  function pump(c: Client, h?: any, pages?: Uint8Array[]) { c.send("ax.elements", T()); const i = setInterval(() => { const sq = c.frame((pages && h ? pages[h.provider.calls.length % 2] : undefined) as any); try { c.send("ax.elements", { table: "t1", frame_seq: sq, frame: [128, 96], unchanged: true, elements: [] }); } catch { /* closed */ } }, 100); stops.push(() => clearInterval(i)); }
  const err = (c: Client) => c.wait(e => e.type === "error", 12000);
  test("C6: not_done for the exact strings (done or say), EN and BN", async () => {
    for (const [verb, d] of [["done", "There is no purple button visible on this page"], ["say", "There is no purple button visible on this page. Only Red and Green are present"], ["done", "The button was not found"], ["done", "I am unable to click it"], ["done", "No such button exists, it does not exist"], ["say", "বেগুনি বোতাম নেই"], ["done", "বোতামটি পাওয়া যায়নি"]]) {
      const { c } = await open([`${verb} "${d}"\n`], bg()); pump(c); c.send("input.text.append", { text: "click the purple button" });
      const e = await err(c); expect(e.data.code).toBe("not_done"); expect(e.data.message).toBe(d);
    }
  }, 40000);
  test("C6: any open <url> not on the screen or in the request is refused; one in the request is allowed", async () => {
    const a = await open(['open "https://made.up/purple.html"\ndone "x"\n', 'done "y"\n'], bg());
    pump(a.c); a.c.send("input.text.append", { text: "click the purple button" }); await done(a.c);
    expect(a.c.lines().some(l => l.startsWith("open "))).toBe(false);
    expect(a.h.provider.calls[1].messages.at(-1)!.content).toContain("not on the screen and not in the request");
    const b = await open(['open "https://example.org/x"\ndone "z"\n'], bg());
    pump(b.c); b.c.send("input.text.append", { text: "go to example.org/x and wait" }); await done(b.c);
    expect(b.c.lines().some(l => l.startsWith("open "))).toBe(true);
  }, 20000);
  test("C3: after a link press changes the page the model is told once; a model that only says done when told finishes", async () => {
    const pages = [JPEG, await new Bun.Image(Uint8Array.from(JPEG)).modulate({ brightness: 0.3 }).jpeg().bytes()];
    let told = 0;
    const prov = { name: "told", calls: [] as any[], async *stream(msgs: any[]) { this.calls.push({ messages: msgs, images: 1 }); const m = msgs.at(-1).content as string;
      if (m.includes("The page changed")) { told++; yield 'done "opened"\n'; } else yield this.calls.length === 1 ? "press #4\n" : "wait 10\n"; } };
    const h = start(undefined, {}, prov as any); stops.push(h.stop);
    const c = await Client.open(h.server.port, bg()); c.frame(); pump(c, h, pages);
    c.send("input.text.append", { text: "open the second result" });
    const t = await done(c); expect(t.data.state).toBe("done"); expect(told).toBe(1); expect(c.got.some(e => e.type === "error")).toBe(false);
  }, 30000);
  test("C1: the same text typed twice into the same field is refused the second time", async () => {
    const { h, c } = await open(['type "hello"\n', 'type #1 "hello"\n', 'done "typed"\n'], bg());
    pump(c); c.send("input.text.append", { text: "write a greeting in the box" });
    await done(c);
    expect(c.lines().filter(l => l.startsWith("type"))).toEqual(['type #1 "hello"']); // the bare type resolved to #1; the second try never reached the client
    expect(h.provider.calls[2].messages.at(-1)!.content).toContain("already typed");
  }, 20000);
});

describe("fix1 round 4b", () => {
  const T = () => ({ table: "t1", frame_seq: 1, frame: [128, 96], elements: [
    { n: 1, role: "AXButton", title: "Red", x: 5, y: 5, w: 30, h: 12 }, { n: 2, role: "AXButton", title: "Green", x: 40, y: 5, w: 30, h: 12 }, { n: 3, role: "AXButton", title: "Blue", x: 75, y: 5, w: 30, h: 12 },
    { n: 4, role: "AXRadioButton", id: "TabBarTab?isActive=true", title: "weather in Dhaka - Google Search", x: 5, y: 60, w: 50, h: 10 },
    { n: 5, role: "AXLink", title: "Dhaka weather forecast", x: 5, y: 75, w: 100, h: 12 }] });
  function pump(c: Client) { c.send("ax.elements", T()); const i = setInterval(() => { const sq = c.frame(); try { c.send("ax.elements", { table: "t1", frame_seq: sq, frame: [128, 96], unchanged: true, elements: [] }); } catch { /* closed */ } }, 100); stops.push(() => clearInterval(i)); }
  test("C6: with only Red/Green/Blue on screen, clicking one for 'the purple button' (by element or by position) is refused", async () => {
    const { h, c } = await open(['click 50 10\npress #3\n', 'done "There is no purple button on the page"\n'], bg());
    pump(c); c.send("input.text.append", { text: "click the purple button" });
    const e = await c.wait(e => e.type === "error", 12000);
    expect(e.data.code).toBe("not_done");
    expect(c.lines().some(l => l.startsWith("click") || l.startsWith("press"))).toBe(false);
    expect(h.provider.calls[1].messages.at(-1)!.content).toContain('nothing named "purple" is on the screen');
  }, 20000);
  test("C6: a button that is on the screen is still clicked", async () => {
    const { c } = await open(['press #3\ndone "clicked Blue"\n'], bg());
    pump(c); c.send("input.text.append", { text: "click the blue button" });
    await done(c); expect(c.lines()).toContain("press #3");
  }, 20000);
  test("C3: for a result task the tab strip and a new tab are refused; a placeholder done is sent back", async () => {
    const { h, c } = await open(['press #4\npress cmd+t\n', 'done "summary"\n', 'press #5\ndone "Opened the Dhaka forecast link"\n'], bg());
    pump(c); c.send("input.text.append", { text: "open the second result" });
    await done(c);
    expect(c.lines().some(l => l === "press #4" || l === "press cmd+t")).toBe(false);
    expect(c.lines()).toContain("press #5"); expect(h.provider.calls.length).toBe(3);
    expect(h.provider.calls[1].messages.at(-1)!.content).toContain("not the browser tabs");
    expect(h.provider.calls[2].messages.at(-1)!.content).toContain("real outcome");
  }, 20000);
});

describe("fix1 round 5: Nth result picked from the element table", () => {
  let y = 0;
  const L = (n: number, title: string, extra: any = {}) => ({ n, role: "AXLink", title, x: 10, y: (y += 20), w: 500, h: 16, ...extra });
  const chip = (n: number, title: string) => ({ n, role: "AXLink", title, x: 10 + n * 50, y: 40, w: 45, h: 14 });
  const table = (els: any[]) => ({ table: "t1", frame_seq: 1, frame: [1280, 860], elements: els });
  const google = () => { y = 100; return table([
    { n: 1, role: "AXTextField", title: "Address and search bar", value: "google.com/search?q=weather+in+dhaka", x: 0, y: 0, w: 600, h: 20 },
    L(2, "Skip to main content", { y: 1 }), chip(3, "All"), chip(4, "Images"), chip(5, "News"), chip(6, "Videos"), chip(7, "Maps"),
    L(8, "Ad · Dhaka Weather Hourly Forecast - AccuWeather", { label: "Sponsored" }),
    L(9, "Dhaka, Bangladesh 31°C Hourly 10-day forecast widget"), chip(10, "Hourly"), chip(11, "10-day"),
    L(12, "Dhaka, Bangladesh Weather Forecast, Conditions, and Maps – Yahoo Weather", { value: "https://weather.yahoo.com/bd/dhaka" }),
    L(13, "How hot does Dhaka get in summer?", { ancestor: "People also ask" }),
    { n: 14, role: "AXButton", title: "What is the weather in Dhaka today?", x: 10, y: 260, w: 300, h: 16, ancestor: "People also ask" },
    L(15, "Dhaka 14 Day Extended Forecast - timeanddate.com", { value: "https://www.timeanddate.com/weather/bangladesh/dhaka/ext" }),
    L(16, "Dhaka 14 Day Extended Forecast - timeanddate.com", { value: "https://www.timeanddate.com/weather/bangladesh/dhaka/ext" }),
    L(17, "Dhaka - Google Maps", { value: "https://maps.google.com/?q=dhaka" }),
    L(18, "Weather forecast Dhaka Bangladesh - BBC Weather", { value: "https://www.bbc.com/weather/1185241" })]); };
  const bing = () => { y = 100; return table([
    { n: 1, role: "AXTextField", title: "Address and search bar", value: "bing.com/search?q=weather+dhaka", x: 0, y: 0, w: 600, h: 20 },
    chip(2, "All"), chip(3, "Search"), chip(4, "Images"), chip(5, "Videos"), chip(6, "Maps"), chip(7, "News"),
    L(8, "Dhaka weather 29° today Hourly Radar"), L(9, "Sponsored: Dhaka Weather Alerts App Download", { label: "Sponsored" }),
    L(10, "Dhaka, Dhaka, Bangladesh Weather Forecast | AccuWeather", { value: "https://www.accuweather.com/en/bd/dhaka/28143/weather-forecast" }),
    L(11, "People also ask about Dhaka weather", { ancestor: "People also ask" }),
    L(12, "Dhaka Weather - Windy.com", { value: "https://www.windy.com/23.7/90.4" }),
    L(13, "Bing Images - Dhaka weather", { value: "https://www.bing.com/images/search?q=dhaka" }),
    L(14, "Weather Dhaka - Met Office style forecast", { value: "https://metoffice.example/dhaka" })]); };
  /** a client that, after a press, shows the page that opened: the address bar holds the pressed link's URL */
  function opens(c: Client, tbl: any, B: any, to?: (e: any) => string) {
    const orig = c.ws.onmessage as any;
    c.ws.onmessage = (e: any) => { orig(e); if (typeof e.data !== "string") return; const ev = JSON.parse(e.data); const m = ev.type === "computer.commands" && /^press #(\d+)$/.exec(ev.data.cmds[0].line);
      if (m) setTimeout(() => { const el = tbl.elements.find((x: any) => x.n === +m[1]); const sq = c.frame(B); c.send("ax.elements", { ...tbl, frame_seq: sq, elements: tbl.elements.filter((x: any) => x.n === 1).map((x: any) => ({ ...x, value: to ? to(el) : (el.value ?? "https://example.test/page") })) }); }, 100); }; // the page that opened: just its address bar
  }
  async function ask(tbl: any, text: string, to?: (e: any) => string) {
    const { h, c } = await open(['done "model ran"\n'], bg(), { verifySettleMs: 400, verifyWaitMs: 800 }); const B = await new Bun.Image(Uint8Array.from(JPEG)).resize(1280, 860).jpeg().bytes(); c.frame(B as any); opens(c, tbl, B, to); c.send("ax.elements", tbl); c.send("input.text.append", { text });
    await done(c); return { h, c };
  }
  test("Google: the second result is the timeanddate link, not the ad, widget, chips, People-also-ask or the duplicate; no model call", async () => {
    const { h, c } = await ask(google(), "open the second result");
    expect(c.lines()).toEqual(["press #15"]); expect(h.provider.calls.length).toBe(0);
    expect(c.got.find(e => e.type === "task.updated" && e.data.notes?.some((n: string) => n.includes("Opened the second result: Dhaka 14 Day")))).toBeTruthy();
  }, 15000);
  test("Google: first, last, 3rd and Bangla ordinals", async () => {
    expect((await ask(google(), "click the first link")).c.lines()).toEqual(["press #12"]);
    expect((await ask(google(), "open the last result")).c.lines()).toEqual(["press #18"]);
    expect((await ask(google(), "Open the 3rd result please")).c.lines()).toEqual(["press #18"]);
    const bn = await ask(google(), "দ্বিতীয় ফলাফল খোলো"); expect(bn.c.lines()).toEqual(["press #15"]);
    expect(bn.c.got.some(e => e.type === "task.updated" && e.data.notes?.some((n: string) => n.includes("দ্বিতীয় ফলাফল খুলেছি")))).toBe(true);
  }, 30000);
  test("Bing: ad, widget, People-also-ask and Bing's own link are skipped", async () => {
    expect((await ask(bing(), "open the first result")).c.lines()).toEqual(["press #10"]);
    expect((await ask(bing(), "open the second result")).c.lines()).toEqual(["press #12"]);
    expect((await ask(bing(), "open the third result")).c.lines()).toEqual(["press #14"]);
  }, 30000);
  test("fewer results than N, a non-results page, or no table: the model gets it as before", async () => {
    const a = await ask(google(), "open the fifth result"); expect(a.h.provider.calls.length).toBe(1);
    const page = table([L(1, "Some long page link title here", { y: 50 })]);
    const b = await ask(page, "open the first result"); expect(b.h.provider.calls.length).toBe(1);
    const { h, c } = await open(['done "model ran"\n'], bg()); c.send("input.text.append", { text: "open the second result" }); await done(c); expect(h.provider.calls.length).toBe(1);
  }, 30000);
  const bingCard = () => { y = 100; return table([
    { n: 1, role: "AXTextField", title: "Address and search bar", value: "bing.com/search?q=weather+dhaka", x: 0, y: 0, w: 600, h: 20 },
    chip(2, "All"), chip(3, "Search"), chip(4, "Images"), chip(5, "Videos"), chip(6, "Maps"),
    L(45, "Wind 1 km/h Wind Speed 13 km/h Wind"), L(46, "Humidity 74% Precipitation 0 mm"), L(47, "Dhaka Wind Map | MSN Weather", { value: "https://www.msn.com/en-xl/weather/maps/wind" }),
    L(50, "Dhaka, Dhaka, Bangladesh Weather Forecast | AccuWeather", { value: "https://www.accuweather.com/en/bd/dhaka/28143/weather-forecast" }),
    L(51, "Dhaka Weather Forecast - weatherbd.com", { value: "https://weatherbd.com/weather/bangladesh/weather-bd-dhaka/" }),
    L(52, "Bangladesh Meteorological Department - Dhaka", { value: "https://live8.bmd.gov.bd/bn" })]); };
  test("Bing answer card: Wind/Humidity/MSN links are skipped; true order accuweather, weatherbd, bmd", async () => {
    expect((await ask(bingCard(), "open the first result")).c.lines()).toEqual(["press #50"]);
    expect((await ask(bingCard(), "open the second result")).c.lines()).toEqual(["press #51"]);
    expect((await ask(bingCard(), "open the third result")).c.lines()).toEqual(["press #52"]);
  }, 30000);
  test("after the press the address bar must show the picked site: still the results page or another host is not_done", async () => {
    for (const to of [() => "google.com/search?q=weather+in+dhaka", () => "https://elsewhere.example/page"]) {
      const { c } = await ask(google(), "open the second result", to);
      const e = c.got.find(x => x.type === "error"); expect(e.data.code).toBe("not_done"); expect(e.data.message).toContain("timeanddate.com");
    }
    const ok = await ask(google(), "open the second result");
    expect(ok.c.got.some(x => x.type === "error")).toBe(false);
    expect(ok.c.got.find(x => x.type === "task.updated" && x.data.notes?.includes("Opened the second result: Dhaka 14 Day Extended Forecast - timeanddate.com"))).toBeTruthy(); // no "instant:" prefix
  }, 30000);
  test("each candidate is logged once per pass: no double lines for the first table", async () => {
    const dir = require("node:fs").mkdtempSync(require("node:os").tmpdir() + "/opensky-dump-"), logs: string[] = []; y = 100;
    const none = table([{ n: 1, role: "AXTextField", title: "Address and search bar", value: "google.com/search?q=x", x: 0, y: 0, w: 600, h: 20 }, chip(2, "All"), chip(3, "Images"), chip(4, "News"), chip(5, "Videos")]);
    const { c } = await open(['done "x"\n'], bg(), { verifySettleMs: 100, verifyWaitMs: 200, log: (l: string) => logs.push(l), env: { OPENSKY_DUMP_ELEMENTS: dir } });
    c.send("ax.elements", none); c.send("input.text.append", { text: "open the second result" }); await c.wait(e => e.type === "task.updated" && e.data.notes.length > 0, 20000);
    const n = logs.filter(l => l.startsWith("nth-result: #2 All →")).length;
    expect(c.lines().some(l => l.startsWith("scroll"))).toBe(true); expect(n).toBe(1); // no new frame arrives, so there is only the first pass (it used to be logged twice)
    require("node:fs").rmSync(dir, { recursive: true });
  }, 30000);
  test("the pick is logged: nth-result: picked #N label (host) from M candidates", async () => {
    const logs: string[] = []; const tbl = google();
    const { c } = await open(['done "x"\n'], bg(), { verifySettleMs: 300, verifyWaitMs: 800, log: (l: string) => logs.push(l) }); const B = await new Bun.Image(Uint8Array.from(JPEG)).resize(1280, 860).jpeg().bytes(); c.frame(B as any); opens(c, tbl, B);
    c.send("ax.elements", tbl); c.send("input.text.append", { text: "open the second result" }); await done(c);
    expect(logs).toContain("nth-result: picked #15 Dhaka 14 Day Extended Forecast - timeanddate.com (timeanddate.com) from 3 candidates");
  }, 15000);
  test("OPENSKY_DUMP_ELEMENTS writes every table (not the unchanged notes) and the picker logs a reason per candidate", async () => {
    const dir = require("node:fs").mkdtempSync(require("node:os").tmpdir() + "/opensky-dump-"), logs: string[] = [], tbl = google();
    const { c } = await open(['done "x"\n'], bg(), { verifySettleMs: 100, verifyWaitMs: 800, log: (l: string) => logs.push(l), env: { OPENSKY_DUMP_ELEMENTS: dir } });
    c.send("ax.elements", tbl); c.send("ax.elements", { table: "t1", frame_seq: 2, frame: [1280, 860], unchanged: true, elements: [] });
    c.send("input.text.append", { text: "open the second result" }); await done(c);
    const fs = require("node:fs"), files: string[] = fs.readdirSync(dir);
    expect(files.length).toBe(1);
    const j = JSON.parse(fs.readFileSync(`${dir}/${files[0]}`, "utf8"));
    expect(j.address_bar).toBe("google.com/search?q=weather+in+dhaka"); expect(j.elements.length).toBe(tbl.elements.length); expect(j.elements[1]).toMatchObject({ n: 2, role: "AXLink", title: "Skip to main content" });
    expect(logs).toContain("nth-result: #8 Ad · Dhaka Weather Hourly Forecast - AccuWeather → ad");
    expect(logs.some(l => /^nth-result: #3 All → too small/.test(l))).toBe(true);
    expect(logs.some(l => l.includes("#15 Dhaka 14 Day Extended Forecast - timeanddate.com → candidate 2 (timeanddate.com)"))).toBe(true);
    fs.rmSync(dir, { recursive: true });
  }, 15000);
});

describe("fix1 round 6: AI Overview, carousels and scrolling", () => {
  // Real Google links of the Mac retest (rf2/C3-links.txt), verbatim; widths are the only invented part.
  const C3_LINKS = `#13 AXLink "Go to Google Home" @159,107
#18 AXLink "Sign in" @1220,107
#21 AXLink "Skip to main content" @70,134
#22 AXLink "Accessibility help" @70,134
#23 AXLink "AI Mode" @140,165
#24 AXLink "News" @246,165
#25 AXLink "Images" @309,165
#26 AXLink "Forums" @379,165
#27 AXLink "Videos" @446,165
#28 AXLink "Short videos" @531,165
#34 AXLink "Dhaka, Dhaka, Bangladesh Weather Forecast - AccuWeather" @1020,357
#37 AXLink "WEATHER FORECAST FOR DHAKA AND NHOOD" @1020,479
#47 AXLink "All" (disabled) @198,165`;
  const real = () => [
    { n: 1, role: "AXTextField", title: "Address and search bar", value: "google.com/search?q=weather+in+dhaka", x: 0, y: 40, w: 600, h: 20 },
    ...C3_LINKS.split("\n").map(l => { const m = /^#(\d+) AXLink "(.*?)"( \(disabled\))? @(\d+),(\d+)$/.exec(l)!; const card = +m[4] === 1020;
      return { n: +m[1], role: "AXLink", title: m[2], ...(m[3] ? { enabled: false } : {}), x: +m[4], y: +m[5], w: card ? 230 : 60, h: card ? 60 : 16 }; }),
    { n: 40, role: "AXHeading", title: "AI Overview", x: 70, y: 300, w: 400, h: 20 }];
  const organic = (y0: number) => [
    { n: 59, role: "AXHeading", title: "Search results", x: 70, y: y0 - 30, w: 300, h: 20 },
    { n: 60, role: "AXLink", title: "Dhaka Weather Forecast Today - Yahoo Weather", value: "https://weather.yahoo.com/bd/dhaka", x: 70, y: y0, w: 600, h: 24 },
    { n: 61, role: "AXLink", title: "Dhaka 14 Day Extended Forecast - timeanddate.com", value: "https://www.timeanddate.com/weather/bangladesh/dhaka/ext", x: 70, y: y0 + 120, w: 600, h: 24 },
    { n: 62, role: "AXLink", title: "Weather forecast Dhaka Bangladesh - BBC Weather", value: "https://www.bbc.com/weather/1185241", x: 70, y: y0 + 240, w: 600, h: 24 }];
  const tbl = (els: any[], seq = 1) => ({ table: "t1", frame_seq: seq, frame: [1280, 860], elements: els });
  test("the real Google table has no organic result in view: the AI Overview source cards are never picked", () => {
    const t = tbl(real()); const m = new Map(t.elements.map(e => [e.n, e as any]));
    expect(pickResult({ table: "t1", frameSeq: 1, width: 1280, height: 860, elements: m, truncated: false } as any, 2)).toBeNull();
  });
  const big = async () => new Bun.Image(Uint8Array.from(JPEG)).resize(1280, 860).jpeg().bytes() as Promise<any>; // the table says 1280x860, so the frames must be
  test("scrolls a page, picks the 2nd organic result on the next table, says it; no model call", async () => {
    const B = await big(); const { h, c } = await open(['done "model ran"\n'], bg(), { verifySettleMs: 400, verifyWaitMs: 800 }); c.frame(B);
    c.send("ax.elements", tbl(real(), 2));
    const off = setInterval(() => {}, 1000);
    let scrolled = 0; const orig = c.ws.onmessage as any;
    c.ws.onmessage = (e: any) => { orig(e); if (typeof e.data === "string") { const ev = JSON.parse(e.data); if (ev.type === "computer.commands" && ev.data.cmds[0].line === "press #61") setTimeout(() => { const sq = c.frame(B); c.send("ax.elements", tbl([...real(), ...organic(500)].filter(x => x.n === 1).map(x => ({ ...x, value: "https://www.timeanddate.com/weather/bangladesh/dhaka/ext" })), sq)); }, 100);
      if (ev.type === "computer.commands" && ev.data.cmds.some((x: any) => x.line.startsWith("scroll"))) { scrolled++; setTimeout(() => { const sq = c.frame(B); c.send("ax.elements", tbl([...real(), ...organic(500)], sq)); }, 800); } } };
    try {
      c.send("input.text.append", { text: "open the second result" }); await done(c);
      expect(scrolled).toBe(1); expect(c.lines().filter(l => !l.startsWith("scroll"))).toEqual(["press #61"]); expect(h.provider.calls.length).toBe(0);
      const say = c.got.find(e => e.type === "say" && e.data.text.startsWith("Opened the second result"));
      expect(say.data.text).toBe("Opened the second result: Dhaka 14 Day Extended Forecast - timeanddate.com");
    } finally { clearInterval(off); }
  }, 20000);
  test("no organic result after 2 scrolls: the model gets the task", async () => {
    const B = await big(); const { h, c } = await open(['done "model ran"\n'], bg()); c.frame(B);
    c.send("ax.elements", tbl(real(), 2));
    c.ws.onmessage = ((orig: any) => (e: any) => { orig(e); if (typeof e.data === "string" && /"line":"scroll/.test(e.data)) setTimeout(() => { const sq = c.frame(B); c.send("ax.elements", tbl(real(), sq)); }, 800); })(c.ws.onmessage);
    c.send("input.text.append", { text: "open the second result" }); await done(c);
    expect(c.lines().filter(l => l.startsWith("scroll")).length).toBe(2); expect(h.provider.calls.length).toBe(1);
  }, 30000);
});

describe("fix1 round 7: real Safari Google and Bing tables (anonymised) give the TRUTH order", () => {
  const FX = JSON.parse(require("node:fs").readFileSync(require("node:url").fileURLToPath(new URL("./fixtures/real-results.json", import.meta.url)), "utf8"));
  const tableOf = (k: string) => ({ table: "t1", frame_seq: 1, width: FX[k].frame[0], height: FX[k].frame[1], truncated: false, elements: new Map(FX[k].elements.map((e: any) => [e.n, e])) }) as any;
  const wire = (k: string, seq = 1) => ({ table: "t1", frame_seq: seq, frame: FX[k].frame, elements: FX[k].elements });
  const firstLine = (c: any) => c.label.split("\n")[0];
  const titles = (k: string) => (resultCandidates(tableOf(k)) ?? []).map(firstLine);
  test("Google (TRUTH-google): organic links are picked by their position and title, not by width; AI Overview source cards never", () => {
    expect(titles("google_top")).toEqual([]); // only AI Overview cards in view
    expect(titles("google_f4")).toEqual(["Dhaka, Bangladesh 14 day weather forecast", "Dhaka, Dhaka, Bangladesh Weather Forecast"]); // 1 timeanddate, 2 accuweather
    expect(titles("google_f7").slice(0, 3)).toEqual(["Dhaka, Dhaka, Bangladesh Weather Forecast", "Dhaka - BBC Weather", "WEATHER FORECAST FOR DHAKA AND NHOOD"]); // accuweather, 3 bbc, 4 bmd
  });
  test("Bing (TRUTH-bing): the Hourly title is result 1 (not a widget), snippets, site lines, related searches and videos are not results", () => {
    expect(titles("bing_top")).toEqual(["Dhaka, Dhaka, Bangladesh Hourly Weather | AccuWeather"]);
    expect(titles("bing_f3").slice(0, 3)).toEqual(["Dhaka, Dhaka, Bangladesh Hourly Weather | AccuWeather", "Dhaka, Dhaka, Bangladesh Weather Forecast | AccuWeather", "ঢাকা - আজকের ও আগামীকালের আবহাওয়া এবং ৭ দিনের …"]);
    expect(titles("bing_f3").length).toBe(3);
  });
  test("sameResult: the exact picked page matches; a sibling result on the same host does not", () => {
    const acc = { host: "accuweather.com", url: "accuweather.com/en/bd/dhaka/weather-forecast" };
    expect(sameResult("https://www.accuweather.com/en/bd/dhaka/28143/weather-forecast/28143", acc)).toBe(true);
    expect(sameResult("https://www.accuweather.com/en/bd/dhaka/28143/hourly-weather-forecast/28143", acc)).toBe(false);
    expect(sameResult("https://www.bing.com/search?q=x", acc)).toBe(false); expect(sameResult("accuweather.com", acc)).toBe(true);
  });
  /** a client that answers every page scroll with the next table and every press with the page that opened (its address bar only) */
  async function run(tables: string[], text: string, after: string | any[][], ms = 600) {
    const B = await new Bun.Image(Uint8Array.from(JPEG)).resize(1280, 860).jpeg().bytes(); const logs: string[] = [];
    const { h, c } = await open(['done "model ran"\n'], bg(), { verifySettleMs: 300, verifyWaitMs: 800, log: (l: string) => logs.push(l) }); c.frame(B as any);
    let k = 0; const orig = c.ws.onmessage as any;
    c.ws.onmessage = (e: any) => { orig(e); if (typeof e.data !== "string") return; const ev = JSON.parse(e.data); if (ev.type !== "computer.commands") return; const line = ev.data.cmds[0].line;
      if (line.startsWith("scroll")) setTimeout(() => { const sq = c.frame(B as any); c.send("ax.elements", wire(tables[Math.min(++k, tables.length - 1)], sq)); }, ms);
      else if (line.startsWith("press #")) { const bar = FX[tables[k]].elements.find((x: any) => x.role === "AXTextField"); const seqs = typeof after === "string" ? [[{ ...bar, value: after }]] : after.map((els: any) => els.map((x: any) => x.role === "AXTextField" ? { ...bar, ...x } : x));
        seqs.forEach((els: any, j: number) => setTimeout(() => { const sq = c.frame(B as any); c.send("ax.elements", { table: "t1", frame_seq: sq, frame: [1280, 860], elements: els }); }, 100 + j * 300)); } }; // a list of tables = the page settling over several frames
    c.send("ax.elements", wire(tables[0], 2)); c.send("input.text.append", { text }); await done(c);
    return { h, c, logs, k };
  }
  const press = (c: Client) => c.lines().filter(l => l.startsWith("press #"));
  test("Google flow: 1st on the screen where it is; 3rd is found by scrolling past the AI Overview, counted over both screens", async () => {
    const a = await run(["google_f4", "google_f7"], "open the first result", "https://www.timeanddate.com/weather/bangladesh/dhaka/ext");
    expect(press(a.c)).toEqual(["press #35"]); expect(a.h.provider.calls.length).toBe(0); expect(a.k).toBe(0);
    const b = await run(["google_top", "google_f4", "google_f7"], "open the third result", "https://www.bbc.com/weather/1185241");
    expect(press(b.c)).toEqual(["press #24"]); expect(b.h.provider.calls.length).toBe(0); expect(b.k).toBe(2);
    expect(b.c.got.some(e => e.type === "say" && e.data.text.startsWith("Opened the third result: Dhaka - BBC Weather"))).toBe(true);
    const c2 = await run(["google_top", "google_f4"], "open the second result", "https://www.accuweather.com/en/bd/dhaka/28143/weather-forecast/28143");
    expect(press(c2.c)).toEqual(["press #41"]);
  }, 60000);
  test("Google: the address bar still shows the query for 2 frames, then the site: not a false not_done; a page title that already names the result is enough", async () => {
    const q = { role: "AXTextField", value: "weather in Dhaka" }, qTitle = { n: 900, role: "AXStaticText", x: 1, y: 1, w: 1, h: 1, ancestor: "weather in Dhaka - Google Search" };
    const a = await run(["google_f4", "google_f7"], "open the first result", [[q, qTitle], [q, qTitle], [{ role: "AXTextField", value: "https://www.timeanddate.com/weather/bangladesh/dhaka" }]]);
    expect(a.c.got.some(e => e.type === "error")).toBe(false); expect(a.c.got.some(e => e.type === "say" && e.data.text.startsWith("Opened the first result"))).toBe(true);
    const b = await run(["google_f4", "google_f7"], "open the second result", [[q, { ...qTitle, ancestor: "Dhaka, Dhaka, Bangladesh Weather Forecast | AccuWeather" }]]);
    expect(b.c.got.some(e => e.type === "error")).toBe(false);
    const w = await run(["google_f4", "google_f7"], "open the first result", [[q, qTitle], [q, qTitle]]); // never leaves the results page
    expect(w.c.got.find(e => e.type === "error").data.code).toBe("not_done");
  }, 60000);
  test("Bing flow: 2nd and 3rd are the AccuWeather forecast and the weatherbd.com result; the Hourly page is refused as the 2nd", async () => {
    const a = await run(["bing_top", "bing_f3"], "open the second result", "https://www.accuweather.com/en/bd/dhaka/28143/weather-forecast/28143");
    expect(press(a.c)).toEqual(["press #24"]); expect(a.h.provider.calls.length).toBe(0); expect(a.c.got.some(e => e.type === "error")).toBe(false);
    const b = await run(["bing_top", "bing_f3"], "open the third result", "https://weatherbd.com/weather/bangladesh/weather-bd-dhaka/");
    expect(press(b.c)).toEqual(["press #30"]);
    const w = await run(["bing_top", "bing_f3"], "open the second result", "https://www.accuweather.com/en/bd/dhaka/28143/hourly-weather-forecast/28143");
    expect(w.c.got.find(e => e.type === "error").data.code).toBe("not_done");
  }, 90000);
});

describe("fix1 round 7c: a search is not done until it was sent and the page changed", () => {
  const bar = (value = "") => ({ n: 1, role: "AXTextField", title: "Address and search bar", value, x: 5, y: 5, w: 100, h: 12 });
  const tb = (els: any[], seq = 1) => ({ table: "t1", frame_seq: seq, frame: [128, 96], elements: els });
  test("C2: typed into the address bar with no Enter: done is refused ('press Enter'); after Enter and a results page it is accepted", async () => {
    const { h, c } = await open(['type #1 "cats"\ndone "searched"\n', 'press return\ndone "searched"\n'], bg());
    const orig = c.ws.onmessage as any; let cur = bar(); const iv = setInterval(() => { const sq = c.frame(); try { c.send("ax.elements", tb([cur], sq)); } catch { /* closed */ } }, 150); stops.push(() => clearInterval(iv));
    c.ws.onmessage = (e: any) => { orig(e); if (typeof e.data === "string" && /"line":"press return"/.test(e.data)) cur = bar("https://www.google.com/search?q=cats"); };
    c.send("ax.elements", tb([bar()])); c.send("input.text.append", { text: "find cats on the web" });
    const t = await done(c); expect(t.data.state).toBe("done");
    expect(h.provider.calls.length).toBe(2); expect(h.provider.calls[1].messages.at(-1)!.content).toContain("did not press Enter");
    expect(c.lines().filter(l => l.startsWith("done")).length).toBe(1 + 1); // the first done line was sent to the client as a line but the task went on
  }, 20000);
  test("C2 (Mac): Enter pressed but nothing changed (page still the old one): done refused with a hint", async () => {
    const { h, c } = await open(['type #1 "cats"\npress return\ndone "searched"\n', 'press return\ndone "searched"\n'], bg());
    const orig = c.ws.onmessage as any; let n = 0, cur = bar(); const iv = setInterval(() => { const sq = c.frame(); try { c.send("ax.elements", tb([cur], sq)); } catch { /* closed */ } }, 150); stops.push(() => clearInterval(iv));
    c.ws.onmessage = (e: any) => { orig(e); if (typeof e.data === "string" && /"line":"press return"/.test(e.data)) cur = bar(++n > 1 ? "https://www.google.com/search?q=cats" : "cats"); };
    c.send("ax.elements", tb([bar()])); c.send("input.text.append", { text: "search for cats" });
    const t = await done(c); expect(t.data.state).toBe("done"); expect(h.provider.calls.length).toBe(2);
    expect(h.provider.calls[1].messages.at(-1)!.content).toContain("pressed Enter but the page is not a results page");
  }, 20000);
  test("Mac C2-2: typed into the page's own search box, Return, page unchanged: done refused until the page changes", async () => {
    const pages = [JPEG, await new Bun.Image(Uint8Array.from(JPEG)).modulate({ brightness: 0.3 }).jpeg().bytes()];
    const { h, c } = await open(['type #1 "cats"\npress return\ndone "searched"\n', 'done "results shown"\n'], bg());
    const iv = setInterval(() => c.frame(pages[h.provider.calls.length >= 2 ? 1 : 0] as any), 100); stops.push(() => clearInterval(iv)); // the page stays the same until the model is called a second time
    c.send("ax.elements", tb([{ n: 1, role: "AXTextField", title: "Search", value: "", x: 5, y: 5, w: 100, h: 12 }])); c.send("input.text.append", { text: "search for cats" });
    const t = await done(c); expect(t.data.state).toBe("done"); expect(h.provider.calls.length).toBe(2);
    expect(h.provider.calls[1].messages.at(-1)!.content).toContain("did not change after you typed");
  }, 20000);
  test("Windows Bing: sub-links (Tomorrow, Monthly) under result 1 are not results; the next real result is the 2nd", () => {
    const els = [
      { n: 1, role: "AXTextField", title: "Address and search bar", value: "https://www.bing.com/search?q=weather", x: 0, y: 0, w: 600, h: 20 },
      { n: 2, role: "AXLink", title: "Dhaka, Dhaka, Bangladesh Hourly Weather | AccuWeather", x: 116, y: 200, w: 480, h: 24 },
      { n: 3, role: "AXLink", title: "Tomorrow", x: 136, y: 260, w: 200, h: 20 },
      { n: 4, role: "AXLink", title: "Monthly Get the monthly weather forecast for Dhaka, Dhaka, B", x: 136, y: 290, w: 400, h: 20 },
      { n: 5, role: "AXLink", title: "ঢাকা - আজকের ও আগামীকালের আবহাওয়া এবং ৭ দিনের …", x: 116, y: 400, w: 458, h: 24 },
      { n: 6, role: "AXLink", title: "Bangladesh Meteorological Department forecast page", x: 116, y: 520, w: 458, h: 24 }];
    const t = { table: "t1", frameSeq: 1, width: 1280, height: 860, truncated: false, elements: new Map(els.map(e => [e.n, e])) } as any;
    expect(resultCandidates(t)!.map(c => c.el)).toEqual([2, 5, 6]);
  });
});

describe("fixtures stay free of personal markers", () => {
  test("no history, location or account marker in any fixture", () => {
    const fs = require("node:fs"), dir = require("node:url").fileURLToPath(new URL("./fixtures/", import.meta.url));
    for (const f of fs.readdirSync(dir)) {
      const txt = fs.readFileSync(require("node:path").join(dir, f), "utf8");
      expect(txt).not.toMatch(/recently viewed|visited|choose area|how location is used|your location|rewards|reading list|signed in as|@[a-z0-9-]+\.[a-z]{2,}/i);
    }
  });
});

describe("fix1 round 8: C2-3 sequence", () => {
  test("type into the address bar, Return went to the wrong field, page unchanged (old address kept): done is refused (a results-page signal is required)", async () => {
    const el = [{ n: 11, role: "AXTextField", title: "smart search field", id: "WEB_BROWSER_ADDRESS_AND_SEARCH_FIELD", value: "127.0.0.1:8799/long.html", x: 5, y: 5, w: 100, h: 12 }];
    const { h, c } = await open(['type #11 "weather in Dhaka"\npress return\ndone "searched"\n', 'done "searched"\n'], bg());
    const iv = setInterval(() => { const sq = c.frame(); try { c.send("ax.elements", { table: "t1", frame_seq: sq, frame: [128, 96], elements: el }); } catch { /* closed */ } }, 150); stops.push(() => clearInterval(iv));
    c.send("ax.elements", { table: "t1", frame_seq: 1, frame: [128, 96], elements: el }); c.send("input.text.append", { text: "search for weather in Dhaka" });
    await c.wait(e => e.type === "task.updated" && e.data.notes.length > 0, 15000);
    expect(h.provider.calls.length).toBeGreaterThanOrEqual(2); expect(h.provider.calls[1].messages.at(-1)!.content).toContain("not a results page");
  }, 25000);
});

describe("fix1 round 10: search instant for browsers", () => {
  test("grammar: EN + BN, Mac and Windows keys; not in a non-browser; not a bare or multi-step request", () => {
    const mac = ["press cmd+l", "wait 300", "press cmd+a", 'type "weather in Dhaka"', "press return"];
    for (const t of ["search for weather in Dhaka", "Search the web for weather in Dhaka", "google weather in Dhaka", "look up weather in Dhaka", "please search weather in Dhaka"]) expect(matchInstant(t, { app: "Safari" })!.lines(0, 0)).toEqual(mac);
    expect(matchInstant("search for weather in Dhaka", { app: "Google Chrome", platform: "windows" })!.lines(0, 0)).toEqual(mac.map(l => l.replace("cmd+", "control+")));
    expect(matchInstant("ঢাকার আবহাওয়া খোঁজো", { app: "Safari" })!.lines(0, 0)[3]).toBe('type "ঢাকার আবহাওয়া"');
    expect(matchInstant("ঢাকার আবহাওয়া সার্চ করো", { app: "Safari" })!.query).toBe("ঢাকার আবহাওয়া");
    expect(matchInstant("search for weather in Dhaka", { app: "Notes" })).toBeNull(); expect(matchInstant("search for weather", { app: null })).toBeNull();
    expect(matchInstant("search", { app: "Safari" })).toBeNull();
    // Mac 2 round 3: from the command box (no browser in front) an explicit web search opens the default browser, no model call
    for (const app of ["OpenSkyfall", "Notes", null]) expect(matchInstant("search the web for weather in Dhaka", { app })!.lines(0, 0)).toEqual(['open "https://www.google.com/search?q=weather%20in%20Dhaka"']);
    expect(matchInstant("google cats", { app: "Finder" })!.kind).toBe("open");
    // Mac 2 round 3: opening System Settings is refused with a reason, not run
    expect(assess((parseLine('open "System Settings"', { width: 100, height: 100 }) as any).cmd)).toMatchObject({ action: "deny" });
    expect(matchInstant("search for cats and then email it to Anna", { app: "Safari" })).toBeNull();
    expect(matchInstant("search the page for cats", { app: "Safari" })).toBeNull();
  });
  const browser = () => createData({ mode: "background", target_app: "Safari", capture: "app", capabilities: ["ax.query", "ax.elements"] });
  const bar = (value: string, ancestor?: string) => [{ n: 1, role: "AXTextField", title: "Address and search bar", value, x: 0, y: 0, w: 100, h: 20, ...(ancestor ? { ancestor } : {}) }];
  const tbl = (els: any[], seq = 1) => ({ table: "t1", frame_seq: seq, frame: [128, 96], elements: els });
  async function search(text: string, afterReturn: any[][]) {
    const { h, c } = await open(['done "model ran"\n'], browser(), { verifyWaitMs: 1200 });
    const orig = c.ws.onmessage as any;
    c.ws.onmessage = (e: any) => { orig(e); if (typeof e.data === "string" && /"line":"press return"/.test(e.data)) afterReturn.forEach((els, j) => setTimeout(() => { const sq = c.frame(); c.send("ax.elements", tbl(els, sq)); }, 100 + j * 300)); };
    c.send("ax.elements", tbl(bar("127.0.0.1:8799/long.html"))); c.send("input.text.append", { text });
    await c.wait(e => e.type === "task.updated" && e.data.notes.length > 0, 15000); return { h, c };
  }
  test("C2 sequence: plain keys only (no #id lines), no model call, results page shown after 2 frames of the old page: say", async () => {
    const old = bar("127.0.0.1:8799/long.html"), res = bar("weather in Dhaka", "weather in Dhaka - Google Search");
    const { h, c } = await search("search for weather in Dhaka", [old, old, res]);
    expect(c.lines()).toEqual(["press cmd+l", "wait 300", "press cmd+a", 'type "weather in Dhaka"', "press return"]); expect(c.lines().some(l => /#\d/.test(l))).toBe(false);
    expect(h.provider.calls.length).toBe(0); expect(c.got.some(e => e.type === "error")).toBe(false);
    expect(c.got.some(e => e.type === "say" && e.data.text === "Searched for “weather in Dhaka”")).toBe(true);
  }, 30000);
  test("Windows Edge: the typed text can't be read back (unverified) but Return is still pressed and the results page proves it", async () => {
    const { h, c } = await open(['done "model ran"\n'], browser(), { verifyWaitMs: 1200 });
    c.ackErr['type "weather in Dhaka"'] = "unverified: the typed text could not be read back";
    const res = bar("weather in Dhaka", "weather in Dhaka - Google Search"), orig = c.ws.onmessage as any;
    c.ws.onmessage = (e: any) => { orig(e); if (typeof e.data === "string" && /"line":"press return"/.test(e.data)) setTimeout(() => { const sq = c.frame(); c.send("ax.elements", tbl(res, sq)); }, 100); };
    c.send("ax.elements", tbl(bar("127.0.0.1:8799/long.html"))); c.send("input.text.append", { text: "search for weather in Dhaka" });
    await c.wait(e => e.type === "task.updated" && e.data.notes.length > 0, 15000);
    expect(c.lines()).toContain("press return"); expect(h.provider.calls.length).toBe(0);
    expect(c.got.some(e => e.type === "say" && e.data.text === "Searched for “weather in Dhaka”")).toBe(true);
  }, 30000);
  test("C2: the page never becomes a results page: honest not_done", async () => {
    const old = bar("127.0.0.1:8799/long.html");
    const { c } = await search("search for weather in Dhaka", [old, old, old, old, old]);
    expect(c.got.find(e => e.type === "error").data).toMatchObject({ code: "not_done" });
  }, 30000);
  test("BN request runs the same keys and says it in Bangla", async () => {
    const { c } = await search("ঢাকার আবহাওয়া খোঁজো", [bar("https://www.bing.com/search?q=x")]);
    expect(c.lines()[3]).toBe('type "ঢাকার আবহাওয়া"'); expect(c.got.some(e => e.type === "say" && e.data.text === "“ঢাকার আবহাওয়া” খুঁজেছি")).toBe(true);
  }, 30000);
  test("result titles are cut at the address and the site name tail", () => {
    expect(cleanTitle("Dhaka, Bangladesh 14 day weather forecast Time and Date https://www.timeanddate.com › ... › Bangladesh › Dhaka")).toBe("Dhaka, Bangladesh 14 day weather forecast");
    expect(cleanTitle("Dhaka, Dhaka, Bangladesh Weather Forecast AccuWeather https://www.accuweather.com › dhaka › weather-forecast")).toBe("Dhaka, Dhaka, Bangladesh Weather Forecast");
    expect(cleanTitle("Dhaka - BBC Weather BBC https://www.bbc.com › weather")).toBe("Dhaka - BBC Weather");
    expect(cleanTitle("Dhaka, Dhaka, Bangladesh Hourly Weather | AccuWeather")).toBe("Dhaka, Dhaka, Bangladesh Hourly Weather | AccuWeather");
  });
});

describe("round 11: free routes and browser titles", () => {
  const SSE = (t: string) => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: t } }] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
  const run = async (p: any, img = true) => { let out = ""; for await (const t of p.stream([{ role: "system", content: "s" }, { role: "user", content: "u" }], img ? [JPEG] : [])) out += t; return out; };
  const srv = (f: (req: Request) => Response | Promise<Response>) => Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: f });
  const route = (s: any, extra: any = {}) => ({ url: `http://127.0.0.1:${s.port}/v1`, model: "m", ...extra });
  test("the route list: no ernie, nano-omni and openrouter/free added, llm7 default kept, Pollinations has no vision", () => {
    const m = FREE_ROUTES.map(r => r.model);
    expect(m).not.toContain("baidu/ernie-5.5-flash-preview:free");
    expect(m).toContain("nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free"); expect(m).toContain("openrouter/free"); expect(m).toContain("nvidia/nemotron-3.5-super-vl:free");
    expect(FREE_ROUTES.find(r => r.url.includes("llm7"))!.model).toBe("default");
    expect(FREE_ROUTES.find(r => r.url.includes("pollinations"))!.vision).toBe(false);
  });
  test("a route with an invalid model or no vision is skipped for the session; 503 stays tried; no picture means the no-vision route is used", async () => {
    resetFreeState(); const hits: string[] = [];
    const bad = srv(() => { hits.push("bad"); return new Response('{"error":"Invalid model or alias x"}', { status: 400 }); }), gone = srv(() => { hits.push("gone"); return new Response("nf", { status: 404 }); });
    const busy = srv(() => { hits.push("busy"); return new Response("content safety screening is temporarily unavailable", { status: 503 }); }), ok = srv(() => { hits.push("ok"); return SSE('done "x"\n'); });
    const txt = srv(() => { hits.push("txt"); return SSE('done "t"\n'); });
    try {
      const p = freeProvider([route(bad), route(gone), route(busy), route(txt, { vision: false }), route(ok)]);
      expect(await run(p)).toBe('done "x"\n'); expect(hits).toEqual(["bad", "gone", "busy", "ok"]);
      hits.length = 0; expect(await run(p)).toBe('done "x"\n'); expect(hits).toEqual(["ok"]); // ok answered last: first now; bad and gone are skipped for the session
      hits.length = 0; resetFreeState(); expect(await run(freeProvider([route(txt, { vision: false })]), false)).toBe('done "t"\n'); // no picture: the text-only route is fine
    } finally { for (const x of [bad, gone, busy, ok, txt]) x.stop(true); resetFreeState(); }
  });
  test("healthy-first: the route that answered goes first for the next calls", async () => {
    resetFreeState(); const hits: string[] = [];
    const slowBad = srv(() => { hits.push("bad"); return new Response("x", { status: 503 }); }), ok = srv(() => { hits.push("ok"); return SSE("a"); });
    try { const p = freeProvider([route(slowBad), route(ok)]); await run(p); await run(p); expect(hits).toEqual(["bad", "ok", "ok"]); } finally { slowBad.stop(true); ok.stop(true); resetFreeState(); }
  });
  test("all routes failed (invalid model, 429, 503): one honest message, EN and BN, never 'busy'", async () => {
    resetFreeState();
    const a = srv(() => new Response("Invalid model", { status: 400 })), b = srv(() => new Response("q", { status: 429 })), c = srv(() => new Response("s", { status: 503 }));
    try {
      const e = await run(freeProvider([route(a), route(b), route(c)])).catch(x => x);
      expect(e).toBeInstanceOf(FreeDownError); expect(e.message).toBe("The free AI services are down or out of quota right now. Add your own key (a free Gemini key works) in Settings > Models, or try again later.");
      expect(e.message).not.toMatch(/busy/); expect(e.bn).toBe(FREE_DOWN_BN); expect(FREE_DOWN_BN).toMatch(/[ঀ-৿]/);
    } finally { for (const x of [a, b, c]) x.stop(true); resetFreeState(); }
  });
  test("Windows: a browser is recognised from the window title; a non-browser title is not", () => {
    for (const app of ["Start page - Personal - Microsoft Edge", "Inbox - Google Chrome", "Mozilla Firefox", "Docs - Brave", "Tab - Safari", "weather - Arc", "msedge.exe", "Safari"]) expect(isBrowser(app)).toBe(true);
    for (const app of ["Notes", "The Edge of Night.docx - Word", "Architecture - Notepad", "Chrome Dino game - Notepad", null, ""]) expect(isBrowser(app as any)).toBe(false);
    expect(matchInstant("search for weather in Dhaka", { app: "Start page - Personal - Microsoft Edge", platform: "windows" })!.lines(0, 0)[0]).toBe("press control+l");
    expect(matchInstant("reload", { app: "Inbox - Google Chrome", platform: "windows" })!.lines(0, 0)).toEqual(["press control+r"]);
    expect(matchInstant("search for weather", { app: "Untitled - Notepad", platform: "windows" })).toBeNull();
  });
});

test("isBrowser sees Edge through its zero-width space", async () => {
  const { isBrowser } = await import("../src/instant.ts");
  expect(isBrowser("Start page - Personal - Microsoft\u200B Edge")).toBe(true);
  expect(isBrowser("Notes - Notepad")).toBe(false);
});
