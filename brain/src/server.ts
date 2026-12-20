// WebSocket server: ws://127.0.0.1:<port>/v1/session, loopback only by default.
import { timingSafeEqual } from "node:crypto";
import { BadEvent, Session, type Cfg } from "./session.ts";

export type Server = { port: number; stop(): void; sessions: Set<Session> };

/** Constant-time token check: `Authorization: Bearer <t>` or `?token=<t>`. */
function tokenOk(req: Request, url: URL, want: string): boolean {
  const got = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? url.searchParams.get("token") ?? "";
  const a = Buffer.from(got), b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function serve(host: string, port: number, cfg: Cfg): Server {
  const sessions = new Set<Session>();
  type Data = { s?: Session; timer?: ReturnType<typeof setTimeout> };
  const server = Bun.serve<Data>({
    hostname: host, port,
    fetch(req, srv) {
      const url = new URL(req.url);
      if (url.pathname !== "/v1/session") return new Response("expected /v1/session", { status: 404 });
      if (req.headers.get("origin")) return new Response("browser origins are not allowed", { status: 403 });
      if (cfg.token && !tokenOk(req, url, cfg.token)) return new Response("unauthorized", { status: 401 });
      return srv.upgrade(req, { data: {} }) ? undefined : new Response("websocket only", { status: 426 });
    },
    websocket: {
      maxPayloadLength: 8 << 20,
      open(ws) { ws.data.timer = setTimeout(() => ws.close(1008, "invalid session.create or missing consent"), 10_000); },
      async message(ws, raw) {
        const d = ws.data;
        try {
          if (!d.s) { // the first frame must be session.create
            clearTimeout(d.timer);
            if (typeof raw !== "string") throw new Error("bad first frame");
            const first = JSON.parse(raw);
            if (first.type !== "session.create" || !first.data || typeof first.data !== "object") throw new Error("bad first frame");
            const s = new Session(cfg, m => ws.send(m));
            s.create(first.data, /^whisper-local|^local/.test(cfg.stt ?? ""));
            d.s = s; sessions.add(s);
            return;
          }
          await d.s.receive(typeof raw === "string" ? raw : new Uint8Array(raw));
        } catch (e) {
          if (!d.s) return ws.close(1008, "invalid session.create or missing consent");
          const code = e instanceof BadEvent ? (e as any).code ?? "bad_event" : "bad_event";
          d.s.emit("error", { code, message: code === "bad_event" ? (e instanceof BadEvent ? e.message : "Invalid event or busy session") : (e as Error).message });
        }
      },
      close(ws) { clearTimeout(ws.data.timer); if (ws.data.s) { sessions.delete(ws.data.s); ws.data.s.close(); } },
    },
  });
  return { port: server.port!, sessions, stop: () => { server.stop(true); } };
}
