// Stub brain for the OpenSky app until the real brain (OS1) lands.
// Speaks protocol v1 on ws://HOST:PORT/v1/session: session.create -> session.created,
// input.text.append -> task.updated (active), say, task.updated (done). Never acts on the screen.
// Build: bun build --compile app/scripts/stub-brain.ts --outfile app/build/opensky-brain-stub
import { argv, env, stdin } from "bun";

const arg = (n: string, d: string) => { const i = argv.indexOf(`--${n}`); return i > 0 ? argv[i + 1]! : d; };
const host = arg("host", "127.0.0.1"), port = Number(arg("port", "8775")), provider = arg("provider", "fake:demo");
let n = 0;
const frame = (type: string, session: string, data: object, id = `b${++n}`) =>
  JSON.stringify({ type, id, session, ts: Date.now() / 1000, data });

Bun.serve({
  hostname: host, port,
  fetch(req, srv) { return new URL(req.url).pathname === "/v1/session" && srv.upgrade(req) ? undefined : new Response("opensky stub brain", { status: 404 }); },
  websocket: {
    message(ws, raw) {
      if (typeof raw !== "string") return;
      const m = JSON.parse(raw), sid = `s_${Date.now()}`;
      const s = (ws.data as any) ??= { sid, task: 0 };
      if (m.type === "session.create") ws.send(frame("session.created", s.sid, { session: s.sid, brain: "opensky-stub/0.1", provider, decider: "local", voice_local: false }));
      else if (m.type === "input.text.append") {
        const title = String(m.data?.text ?? "").slice(0, 80), id = ++s.task;
        ws.send(frame("task.updated", s.sid, { task_id: id, state: "active", title, notes: [], origin: "user" }));
        ws.send(frame("computer.label.updated", s.sid, { label: "Working" }));
        ws.send(frame("say", s.sid, { text: `Stub brain: you said "${title}".` }));
        setTimeout(() => {
          ws.send(frame("task.updated", s.sid, { task_id: id, state: "done", title, notes: ["stub brain: nothing was done"], origin: "user" }));
          ws.send(frame("computer.label.updated", s.sid, { label: "Idle" }));
        }, 800);
      }
    },
  },
});
console.error(`opensky stub brain on ws://${host}:${port}/v1/session (${provider})`);
// Exit when the app goes away (it closes our stdin).
if (env.OPENSKY_EXIT_WITH_APP === "1") { for await (const _ of stdin.stream()) {} process.exit(0); }
