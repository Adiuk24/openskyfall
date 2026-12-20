// Bench: time from request to first command on a fake model, brain RSS, startup.
// usage: bun scripts/bench.ts <label> -- <command...>   (the command gets --host/--port/--provider appended)
import { writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { createData, header } from "../test/data.ts";
import { JPEG } from "../test/jpeg.ts";

const [label, ...rest] = process.argv.slice(2), cmd = rest.slice(rest.indexOf("--") + 1);
const scratch = process.env.BENCH_DIR ?? tmpdir() + "/openskyfall-bench"; mkdirSync(scratch + "/home", { recursive: true });
const port = 20000 + Math.floor(Math.random() * 20000), N = Number(process.env.N ?? 20), script = scratch + "/bench-script.txt";
writeFileSync(script, 'click 64 48\ntype "hi"\ndone "ok"\n');
const t0 = performance.now();
const proc = Bun.spawn([...cmd, "--host", "127.0.0.1", "--port", String(port), "--provider", "fake:script"], { stdout: "ignore", stderr: "ignore", stdin: "pipe", env: { ...process.env, HOME: scratch + "/home", OPENSKY_FAKE_SCRIPT_FILE: script, FREEFALL_FAKE_SCRIPT_FILE: script } });
let ws: WebSocket | null = null;
for (let i = 0; i < 600 && !ws; i++) { try { const w = new WebSocket(`ws://127.0.0.1:${port}/v1/session`); await new Promise<void>((r, j) => { w.onopen = () => r(); w.onerror = () => j(); }); ws = w; } catch { await Bun.sleep(25); } }
if (!ws) { proc.kill(); throw new Error("brain never listened"); }
const startup = performance.now() - t0, w = ws;
let resolveFirst: (() => void) | null = null, resolveDone: (() => void) | null = null;
w.onmessage = e => { if (typeof e.data !== "string") return; const ev = JSON.parse(e.data);
  if (ev.type === "computer.commands") { if (resolveFirst) { resolveFirst(); resolveFirst = null; } for (const c of ev.data.cmds) w.send(JSON.stringify({ type: "computer.command.results", data: { results: [{ cmd_id: c.cmd_id, ok: true, at: 1, observed: { via: "dry-run" } }] } })); }
  if (ev.type === "task.updated" && ev.data.state === "done" && ev.data.notes.length && resolveDone) { resolveDone(); resolveDone = null; } };
w.send(JSON.stringify({ type: "session.create", data: createData() }));
await Bun.sleep(300); w.send(header(1, 0.5, 1, JPEG)); await Bun.sleep(200);
const first: number[] = [], total: number[] = [];
for (let i = 0; i < N + 3; i++) {
  const f = new Promise<void>(r => (resolveFirst = r)), d = new Promise<void>(r => (resolveDone = r)); const t = performance.now();
  w.send(JSON.stringify({ type: "input.text.append", data: { text: `bench task number ${i} please` } }));
  await f; const a = performance.now() - t; await d; const b = performance.now() - t;
  if (i >= 3) { first.push(a); total.push(b); }
}
const rss = Number((await Bun.$`ps -o rss= -p ${proc.pid}`.text()).trim()) / 1024;
const s = (a: number[], q: number) => [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * q))];
console.log(JSON.stringify({ label, n: N, startup_ms: Math.round(startup), first_cmd_ms_median: +s(first, 0.5).toFixed(1), first_cmd_ms_p95: +s(first, 0.95).toFixed(1), task_done_ms_median: +s(total, 0.5).toFixed(1), rss_mb: +rss.toFixed(1) }));
w.close(); proc.kill();
