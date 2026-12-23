// One WebSocket session: protocol v1 events in, events out. Plans with a model (streamed: each command line is sent
// to the client the moment it is complete), runs instant commands with no model, gates every line, honours stop.
import { type Cmd, type Elem, type Table, GUIDE_VERBS, MUTATING, LineSplitter, parseLine, quote, tableLines, describeCmd, elemRole, elemName, elemNames } from "./commands.ts";
import { ElementStore } from "./elements.ts";
import { assess, finalize, hit, type GateCtx } from "./gate.ts";
import { type Instant, matchInstant, instantReply, nthInstant, nthPending, isResultsPage, addressOf, resultCandidates, sameResult, titleShows, type Cand, parseNth, parseTypeIn, pickResult } from "./instant.ts";
import { buildContext, systemPrompt } from "./prompt.ts";
import { screenDiff } from "./crop.ts";
import { type Provider, MissingKey, OfflineError, FREE_DOWN_EN, FREE_DOWN_BN, createProvider, dims, isScripted, requireKey } from "./providers.ts";
import { transcribe } from "./stt.ts";
import { cropJpeg, zoomJpeg } from "./crop.ts";
import { version } from "../package.json";

export type Cfg = { provider: string; stt?: string; maxTurns?: number; maxSeconds?: number; env?: Record<string, string | undefined>; makeProvider?: (spec: string) => Provider; log?: (s: string) => void; verifySettleMs?: number; verifyWaitMs?: number; token?: string };
type Frame = { jpeg: Uint8Array; w: number; h: number; seq: number; t: number; meta: Record<string, any> };
type Task = { id: number; title: string; status: "active" | "queued" | "done"; notes: string[] };
type Ack = { cmd_id: string; ok: boolean; at?: number; error?: string; observed?: any } | null;
export const BRAIN = `opensky/${version}`;
const MODES = new Set(["dry-run", "background", "drive", "guide"]);
const PLATFORMS = new Set(["macos", "windows", "linux"]);
const NO_PROGRESS_TURNS = 3, SAME_SCREEN = 0.01, PAGE_CHANGED = 0.1, MAX_ACTS = 12, MAX_SAME_TARGET = 3, HEADER = 13, MAX_TALK_S = 120;
const HINTS: Record<string, string> = {
  not_landed: "the text did not appear in the field. Look at the screenshot: click the right field first or use type #N, and do not type the same text again blindly.",
  unverified: "the client could not read the typed text back, so it is not known whether it landed. Look at the screenshot to see if it did; only type again if it did not.",
  no_target_app: 'no app is receiving input yet. Write open "App name" for the app you need, or click inside one of its windows first; system-wide shortcuts such as Spotlight do not work here.',
  open_not_found: "no app or folder has that name on this computer. Use the exact app name, or do the job in an app that is already open.",
  off_target_app: "this session is limited to one app, so another app or a folder cannot be opened. Do the task inside the shared app, or tell the user with say what you need them to share.",
  element_disabled: "that element is disabled right now. Look at the screenshot for what must happen first.",
  off_target_element: "that element is not in the app you are working in. Use the elements listed this turn.",
  background_focus: "focusing that element would bring its app to the front, which Background mode never does. Click it by its position, or type into it with type #N; if it really needs focus, say so with say and ask the user to switch to Drive mode.",
};
const INSTANT_ERRORS: Record<string, string> = { unverified: "it could not read the text back, so it cannot say the text landed", not_landed: "the text did not appear in the field", no_change: "the screen did not change, so the key may not have reached the app", open_scheme_refused: "only HTTP, HTTPS and mailto drafts are supported", open_not_found: "no app or folder by that name", off_target_app: "this session only acts in its target app", stale_target: "the screen changed; try again", guide_mode: "Guide mode never acts; switch to Background or Drive to run it" };

export class BadEvent extends Error {}
class Stopped extends Error {}
const hex = () => crypto.randomUUID().replace(/-/g, "");

export class Session {
  id = "s_" + hex();
  private t0 = performance.now();
  mode = "dry-run"; modes = new Set(["dry-run"]); consent = false; targetApp: string | null = null; capture = "screen"; confirmations = true;
  platform: string | null = null; caps = new Set<string>(); display = 0;
  state: Record<string, any> = {}; stateT = 0; memory = ""; held = new Set<string>();
  readonly elements = new ElementStore();
  private ring: Frame[] = []; private lastSeq = -1; private frameWaiters: (() => void)[] = [];
  private tasks = new Map<number, Task>(); private nextTask = 1; private stopped = new Set<number>(); private userTasks = new Set<number>(); private published = new Map<number, string>();
  private pending = new Map<string, (v: any) => void>();
  private current: number | null = null; job: Promise<void> | null = null; private abort: AbortController | null = null; private stopping = false;
  private serial = 0; private status = "Listening"; private deleteStreak = 0; private lastScroll: { dx: number; dy: number; at: number } | null = null;
  private audio: Uint8Array[] = []; private audioBytes = 0; private audioOverflow = false; private transcribing: Promise<void> | null = null;
  private fieldVal = new Map<string, { text: string; seq: number }>(); private lastField: Elem | null = null;
  private mediaSeq = 0; private zoom: { frame: Frame; x: number; y: number; w: number; h: number } | null = null;
  /** Times for the bench: request -> first command sent. */
  timings: { requestT: number; firstLineT?: number; sentT?: number }[] = [];

  constructor(private cfg: Cfg, private send: (data: string | Uint8Array) => void) {}
  now() { return (performance.now() - this.t0) / 1000; }
  private log(s: string) { this.cfg.log?.(s); }
  private provider(spec: string): Provider { return this.cfg.makeProvider ? this.cfg.makeProvider(spec) : createProvider(spec, this.cfg.env ?? process.env, this.cfg.log); }

  emit(type: string, data: Record<string, unknown> = {}) { this.send(JSON.stringify({ type, id: "evt_" + hex(), session: this.id, ts: this.now(), data })); }
  emitMedia(kind: number, payload: Uint8Array) { if (!payload.length) return; const b = new Uint8Array(HEADER + payload.length), v = new DataView(b.buffer); v.setUint8(0, kind); v.setFloat64(1, this.now()); v.setUint32(9, ++this.mediaSeq); b.set(payload, HEADER); this.send(b); }
  async label(v: string) { if (v === "Paused" || v === "Listening") this.held.clear(); if (v !== this.status) { this.status = v; this.emit("computer.label.updated", { label: v }); } }
  private request(key: string, type: string, timeoutMs: number, data: Record<string, unknown>): Promise<any> {
    return new Promise(res => {
      const timer = setTimeout(() => { this.pending.delete(key); res(null); }, timeoutMs);
      this.pending.set(key, v => { clearTimeout(timer); this.pending.delete(key); res(v); });
      this.emit(type, data);
    });
  }
  private resolve(key: string, v: any) { this.pending.get(key)?.(v); }
  private validateMode(m: string) { if (!MODES.has(m) || !this.modes.has(m)) throw new BadEvent("mode unavailable on this client"); if (m === "drive" && !this.consent) throw new BadEvent("drive requires explicit app consent"); }

  create(d: any, voiceLocal = false) {
    const modes = d.modes ?? [], displays = d.displays ?? [];
    if (!Array.isArray(modes) || !Array.isArray(displays)) throw new BadEvent("invalid session capabilities");
    if (displays.length && !(Number.isInteger(displays[0]?.id) && displays[0].id >= 0 && displays[0].id <= 0xffffffff)) throw new BadEvent("invalid display");
    this.modes = new Set([...modes.filter((m: string) => MODES.has(m)), "dry-run"]);
    this.consent = d.drive_consent === true;
    this.mode = d.mode ?? "dry-run"; this.validateMode(this.mode);
    if (displays.length) this.display = displays[0].id;
    this.caps = new Set((d.capabilities ?? []).filter((c: unknown) => typeof c === "string"));
    const ta = d.target_app;
    if (ta != null && !(typeof ta === "string" && ta.length <= 256)) throw new BadEvent("invalid target_app");
    this.targetApp = typeof ta === "string" && ta.trim() ? ta : null;
    if (d.capture != null && d.capture !== "screen" && d.capture !== "app") throw new BadEvent("invalid capture");
    this.capture = d.capture ?? (this.targetApp ? "app" : "screen");
    if (d.confirmations === false && (this.cfg.env ?? process.env).OPENSKY_ALLOW_NO_CONFIRM === "1") this.confirmations = false; // the socket alone cannot switch confirms off
    if (d.platform != null && !PLATFORMS.has(d.platform)) throw new BadEvent("invalid platform");
    this.platform = d.platform ?? null;
    this.emit("session.created", { session: this.id, brain: BRAIN, provider: this.cfg.provider, decider: "local", voice_local: voiceLocal });
    this.emit("computer.label.updated", { label: this.status });
  }

  // ------------------------------------------------------------------ media
  media(msg: Uint8Array) {
    const v = new DataView(msg.buffer, msg.byteOffset, msg.byteLength);
    if (msg.length < HEADER) throw new BadEvent("short media frame");
    const kind = v.getUint8(0), ts = v.getFloat64(1), seq = v.getUint32(9), payload = msg.subarray(HEADER);
    if (!Number.isFinite(ts) || ts < 0) throw new BadEvent("invalid timestamp");
    if (kind === 2) {
      if (payload.length % 2) { this.dropAudio(); throw new BadEvent("invalid PCM16"); }
      if (this.audioOverflow) return;
      if (this.audioBytes + payload.length > 24000 * 2 * MAX_TALK_S) { this.dropAudio(); this.audioOverflow = true; return; }
      this.audio.push(payload.slice()); this.audioBytes += payload.length; return;
    }
    if (kind !== 1 || seq <= this.lastSeq) throw new BadEvent("invalid frame kind or sequence");
    const d = dims(payload);
    if (!d || d[0] * d[1] > 16_000_000) throw new BadEvent("frame too large or not a JPEG");
    this.lastSeq = seq;
    this.ring.push({ jpeg: payload.slice(), w: d[0], h: d[1], seq, t: this.now(), meta: { client_ts: ts, display: this.display } });
    if (this.ring.length > 6) this.ring.shift();
    this.frameWaiters.splice(0).forEach(f => f());
  }
  private dropAudio() { this.audio = []; this.audioBytes = 0; }
  private newest(): Frame | undefined { return this.ring.at(-1); }
  private async waitFrame(pred: (f: Frame) => boolean, ms: number): Promise<Frame | null> {
    const end = Date.now() + ms;
    for (;;) {
      const f = this.newest(); if (f && pred(f)) return f;
      const left = end - Date.now(); if (left <= 0 || this.aborted) return null;
      await new Promise<void>(r => { this.frameWaiters.push(r); setTimeout(r, Math.min(left, 100)); });
    }
  }
  private get aborted() { return !!this.abort?.signal.aborted; }

  // ----------------------------------------------------------------- events
  async receive(msg: string | Uint8Array) {
    if (typeof msg !== "string") return this.media(msg);
    const ev = JSON.parse(msg), d = ev.data;
    if (!d || typeof d !== "object" || Array.isArray(d)) throw new BadEvent("invalid event data");
    switch (ev.type) {
      case "media.frame.meta": {
        if (!Number.isInteger(d.seq) || ("display" in d && !(Number.isInteger(d.display) && d.display >= 0 && d.display <= 0xffffffff))) throw new BadEvent("invalid frame metadata");
        const f = this.ring.find(x => x.seq === d.seq);
        if (f) for (const k of ["display", "scale", "changed_rect", "region", "windows"]) if (k in d) f.meta[k] = d[k];
        return;
      }
      case "input.audio.end": {
        if (this.audioOverflow) { this.audioOverflow = false; this.dropAudio(); return this.emit("error", { code: "audio", message: `That push to talk ran past ${MAX_TALK_S} s, the most OpenSkyfall transcribes at a time. Nothing was sent. Say it in shorter parts, or type it.` }); }
        if (this.transcribing) { this.dropAudio(); return this.emit("error", { code: "audio_busy", message: "Still transcribing, try again" }); }
        if (!this.audioBytes) return this.emit("error", { code: "audio_empty", message: "No audio: hold the talk keys" });
        const pcm = new Uint8Array(this.audioBytes); let o = 0; for (const c of this.audio) { pcm.set(c, o); o += c.length; }
        this.dropAudio();
        this.transcribing = this.listen(pcm).finally(() => { this.transcribing = null; });
        return;
      }
      case "input.text.append": {
        if (d.replay !== undefined && typeof d.replay !== "boolean") throw new BadEvent("invalid replay flag");
        if (d.routine_only === true) throw new BadEvent("unknown routine"); // routines are not advertised
        if (typeof d.text !== "string") throw new BadEvent("invalid text");
        return this.start(d.text, d.replay !== true);
      }
      case "client.state": {
        if (d.held !== undefined && !(Array.isArray(d.held) && d.held.every((k: unknown) => typeof k === "string"))) throw new BadEvent("invalid held keys");
        delete this.state.ax_focus; Object.assign(this.state, d); this.stateT = performance.now();
        if ("drive_consent" in d) { this.consent = d.drive_consent === true; if (!this.consent && this.mode === "drive") { await this.stop(); this.mode = "dry-run"; } }
        return;
      }
      case "computer.command.results": for (const r of d.results) this.resolve(r.cmd_id, r); return;
      case "confirm.reply": return this.resolve(d.confirm_id, d.approved === true);
      case "computer.input.nack": return this.stop();
      case "memory.set": { if (typeof d.text !== "string" || d.text.length > 4000) throw new BadEvent("invalid memory"); this.memory = d.text.trim(); return; }
      case "answer.insert": case "draw.event": case "ax.result": case "routines.set": return; // not used by this brain version
      case "live.start": return this.emit("live.state", { on: false, provider: d.provider ?? null, error: "Live mode is not in this version of OpenSkyfall yet" });
      case "live.stop": return this.emit("live.state", { on: false });
      case "ax.elements": if (!this.targetApp) throw new BadEvent("element tables need a client with a target app"); this.dumpElements(d); return this.elements.receive(d);
      case "task.activate": case "task.dismiss": case "task.finish": {
        const t = this.tasks.get(d.task_id); if (!t) throw new BadEvent("unknown task");
        if (this.current === t.id || (ev.type === "task.activate" && this.busy)) await this.stop();
        if (ev.type === "task.activate") return this.start(t.title, this.userTasks.has(t.id), t.id);
        t.status = "done"; if (ev.type === "task.dismiss") this.stopped.add(t.id); else this.stopped.delete(t.id);
        return this.publish();
      }
      default: throw new BadEvent("unknown event");
    }
  }

  // ------------------------------------------------------------------ tasks
  private describe(t: Task) { return { task_id: t.id, title: t.title, state: this.stopped.has(t.id) ? "stopped" : t.status, notes: t.notes, origin: this.userTasks.has(t.id) ? "user" : "model" }; }
  async publish() {
    for (const t of this.tasks.values()) {
      const v = JSON.stringify([t.status, this.stopped.has(t.id), this.userTasks.has(t.id), t.notes.length]);
      if (this.published.get(t.id) === v) continue;
      this.published.set(t.id, v); this.emit("task.updated", this.describe(t));
    }
  }
  private addTask(title: string, active: boolean): Task { const t: Task = { id: this.nextTask++, title, status: active ? "active" : "queued", notes: [] }; this.tasks.set(t.id, t); return t; }
  private get busy() { return this.stopping || this.job !== null; }

  private requireModel(spec: string) {
    try { requireKey(spec, this.cfg.env ?? process.env); } catch (e) { if (e instanceof MissingKey) throw Object.assign(new BadEvent(e.message), { code: "missing_key" }); throw e; }
    if (isScripted(spec) && !(["dry-run", "guide"].includes(this.mode) || (this.mode === "background" && this.targetApp))) throw Object.assign(new BadEvent("The Demo model is scripted and runs in dry-run only. Switch to Dry-run, or pick a real model for Background or Drive."), { code: "dry_run_only" });
  }

  async start(text: string, user: boolean, key?: number) {
    if (this.busy) throw new BadEvent("busy, stop the active task first");
    if (!text.trim()) throw new BadEvent("empty task");
    this.validateMode(this.mode);
    const requestT = this.now();
    if (key === undefined) {
      const front = this.state.frontmost_app;
      const app = this.targetApp ?? (typeof front === "string" ? front : null);
      const i = this.matchTypeIn(text) ?? this.matchNth(text) ?? matchInstant(text, { app, platform: this.platform ?? "macos", last: this.lastScroll, now: this.now() });
      if (i) return this.startInstant(text, i, user, requestT);
    }
    this.requireModel(this.cfg.provider);
    const prov = this.provider(this.cfg.provider);
    const t = key !== undefined ? this.tasks.get(key)! : this.addTask(text, true);
    t.status = "active"; if (user) this.userTasks.add(t.id);
    this.stopped.delete(t.id); this.current = t.id;
    this.abort = new AbortController();
    this.job = this.plan(prov, t, requestT).finally(() => { this.job = null; });
  }

  /** `type "x" in Email`: instant only when the named field is one of this app's fields (exact name, else a unique partial). */
  private matchTypeIn(text: string): Instant | null {
    const p = parseTypeIn(text), table = this.elements.latest;
    if (!p || !table || this.mode === "dry-run" || !this.targetApp) return null;
    const c = this.typeCandidates(table), want = p.field.toLowerCase(), nm = (e: Elem) => (e.title ?? e.label ?? e.placeholder ?? "").toLowerCase();
    const exact = c.filter(([, e]) => nm(e) === want), part = c.filter(([, e]) => want.length >= 3 && nm(e).includes(want));
    const hit = exact.length === 1 ? exact[0] : exact.length === 0 && part.length === 1 ? part[0] : null;
    if (!hit) return null; // no such field (or two): the model gets it
    this.forceTarget = hit[0];
    return { kind: "type", en: "Typed it", bn: "লিখেছি", needsApp: true, lines: () => ["type " + quote(p.text)] };
  }

  private dumpN = 0;
  private get dumpDir() { return (this.cfg.env ?? process.env).OPENSKY_DUMP_ELEMENTS || undefined; }
  /** OPENSKY_DUMP_ELEMENTS=<dir>: every element table the client sends, as it arrived (no pictures), for tuning the result picker on real pages. */
  private dumpElements(d: any) {
    const dir = this.dumpDir; if (!dir || d?.unchanged === true) return;
    try {
      const els: any[] = Array.isArray(d.elements) ? d.elements : [];
      const bar = els.find(e => /address|search field|location/i.test([e.title, e.label, e.placeholder, e.help, e.id].filter(Boolean).join(" ")) && e.value)?.value ?? null;
      require("node:fs").mkdirSync(dir, { recursive: true });
      require("node:fs").writeFileSync(`${dir}/${this.id}-t${this.current ?? 0}-f${d.frame_seq ?? 0}-${String(++this.dumpN).padStart(4, "0")}.json`, JSON.stringify({ task: this.current, frame: d.frame_seq ?? null, address_bar: bar, table: d.table ?? null, frame_size: d.frame ?? null, elements: els, raw_keys: Object.keys(d) }, null, 1), { mode: 0o600 });
    } catch (e) { this.log("dump elements failed: " + String((e as Error).message ?? e)); }
  }

  /** "open the second result" on a search results page: pressed straight from the element table; anything else (no table, fewer results) goes to the model. */
  private matchNth(text: string): Instant | null {
    const n = parseNth(text), table = this.elements.latest;
    if (n === null || !table || this.mode === "dry-run" || !this.targetApp) return null;
    const pick = pickResult(table, n, this.dumpDir ? l => this.log("nth-result: " + l) : undefined);
    return pick ? { ...nthInstant(n, table, pick), pick } : isResultsPage(table) ? nthPending(n, table) : null; // on a results page but not in view yet: scroll and look again
  }

  private startInstant(text: string, i: Instant, user: boolean, requestT: number) {
    const t = this.addTask(text, true); if (user) this.userTasks.add(t.id);
    this.current = t.id; this.abort = new AbortController();
    this.job = this.runInstant(t, i, requestT).finally(() => { this.job = null; });
  }

  private forceTarget: number | null = null;
  private async finish(t: Task) { this.forceTarget = null; t.status = "done"; this.current = null; await this.publish(); await this.label("Listening"); }

  private async runInstant(t: Task, i: Instant, requestT: number) {
    try {
      await this.publish(); await this.label("Working");
      let f: Frame | undefined;
      // Every instant but "open" carries the latest frame, so the client can map it (a key press needs it as little as a scroll does).
      if (i.kind !== "open") { f = (await this.waitFrame(() => true, 5000)) ?? undefined; if (!f) throw new BadEvent("No screen frame yet: OpenSkyfall needs Screen Recording to act."); }
      let tb: Table | null = null, picked: ReturnType<typeof pickResult> = null;
      if (i.nth !== undefined && f) { // up to 2 page scrolls to bring the Nth organic result into the element table; then the model
        // Results seen on earlier screens count: "the third result" is the third overall, pressed on the screen where it is visible now.
        const why = this.dumpDir ? (l: string) => this.log("nth-result: " + l) : undefined, key = (c: Cand) => c.label; // the address line may be below the fold on the first screen, so the title alone identifies a result
        let tab = i.table!, cur = resultCandidates(tab) ?? [], acc = [...cur], pick: ReturnType<typeof pickResult> = null;
        const look = () => { const want = i.nth! < 0 ? cur.at(-1) : acc[i.nth! - 1], hit = want && cur.find(c => key(c) === key(want)); pick = hit ? { el: hit.el, label: hit.label.slice(0, 60), host: hit.host, url: hit.url, count: acc.length } : null; };
        look();
        for (let k = 0; !pick && k < 2; k++) {
          for (const line of matchInstant("scroll down a page")!.lines(f.w, f.h)) { const sp = parseLine(line, { width: f.w, height: f.h }); if (sp && !("error" in sp)) { const r = await this.runTyped(sp.cmd, f, { requestT }, null); if (r.error) break; } }
          await Bun.sleep(400); const s0 = this.newest()?.seq ?? 0, nf = await this.waitFrame(x => x.seq > s0, 3000); if (!nf) break; // let the page settle, then the next frame is the scrolled one
          f = nf; tab = (await this.elements.forFrame(nf.seq, nf.w, nf.h, 2000)) ?? tab; cur = resultCandidates(tab, why) ?? [];
          for (const c of cur) if (!acc.some(x => key(x) === key(c))) acc.push(c);
          look();
        }
        if (!pick) { this.requireModel(this.cfg.provider); return await this.plan(this.provider(this.cfg.provider), t, requestT); }
        picked = pick; Object.assign(i, nthInstant(i.nth, tab, pick)); i.nth = undefined;
      }
      const lines = i.lines(f?.w ?? 0, f?.h ?? 0);
      // The one text field or document of the app is what a bare "type ..." goes into (the replace needs to know what it holds).
      if (i.kind === "search") this.lastField = null; // the keys go to the browser, never to a field remembered from before
      if (i.table) tb = i.table;
      else if (i.kind === "type" && f && this.mode !== "dry-run") {
        tb = await this.elements.forFrame(f.seq, f.w, f.h, 500);
      }
      const tt = { requestT }; this.timings.push(tt);
      let failed: string | null = null;
      const runLines = async () => {
        for (const line of lines) {
          const p = parseLine(line, { width: f?.w ?? 1 << 20, height: f?.h ?? 1 << 20, table: tb });
          if (!p || "error" in p) return p && "error" in p ? p.error : "bad line";
          const r = await this.runTyped(p.cmd, f, tt, tb); // a typed instant replaces like a typed plan line
          // A search is proven by the results page, not by reading the address bar back (Edge's bar cannot be read): go on to Return.
          if (r.denied) return `not allowed: ${r.reason ?? "blocked for safety"}`;
          if (r.error && !(i.kind === "search" && r.error.startsWith("unverified"))) return r.error;
        }
        return null;
      };
      failed = await runLines();
      // A key that must change the screen (tab switch) is only "done" when the screen changed: one retry, then a failure.
      if (!failed && i.expectChange && f && this.mode !== "dry-run") {
        let before: Frame = f, changed = false;
        for (let attempt = 0; attempt < 2 && !changed; attempt++) {
          if (attempt) { failed = await runLines(); if (failed) break; }
          const ackT = this.now(), nf = await this.waitFrame(x => x.t > ackT + 0.2, 3000);
          changed = !!nf && Buffer.compare(Buffer.from(nf.jpeg), Buffer.from(before.jpeg)) !== 0;
          if (nf) before = nf;
        }
        if (!failed && !changed) failed = "no_change";
      }
      if (failed?.startsWith("which_field")) { const q = failed.slice(failed.indexOf(":") + 1).trim(); this.emit("say", { text: q }); t.notes.push(q); } // a question, not a failure
      else if (failed) { this.stopped.add(t.id); t.notes.push(failed); this.emit("error", { code: "instant", message: `“${t.title.slice(0, 80)}” did not run: ${INSTANT_ERRORS[failed.split(":")[0]] ?? failed}`.slice(0, 300) }); }
      else if (i.kind === "search") {
        // The search is done when a results page is showing (address / title / search URL); watch new frames up to ~5 s, else say so.
        const until = Date.now() + (this.cfg.verifyWaitMs ?? 5000); let shown = this.mode === "dry-run";
        for (; !shown;) {
          const nf = this.newest(), nt = nf ? await this.elements.forFrame(nf.seq, nf.w, nf.h, 1500) : null;
          if (!nt || isResultsPage(nt)) { shown = true; break; } // no element tables: nothing to check against
          if (Date.now() >= until) break;
          const s0 = nf?.seq ?? 0; await this.waitFrame(x => x.seq > s0, 1000);
        }
        if (!shown) { this.stopped.add(t.id); const m = `I searched for “${i.query}” but no results page appeared.`; t.notes.push(m); this.emit("error", { code: "not_done", message: m }); }
        else { const m = instantReply(i, t.title); t.notes.push(m); this.emit("say", { text: m }); }
      }
      else if (i.kind === "pick") {
        const pk = picked ?? i.pick!;
        this.log(`nth-result: picked #${pk.el} ${pk.label} (${pk.host ?? "host unknown"}) from ${pk.count} candidates`);
        // After the press the address bar must show the picked site, not still the results page; otherwise say so honestly.
        await Bun.sleep(this.cfg.verifySettleMs ?? 1500);
        // Safari updates its address bar late: keep looking at new frames (up to ~5 s) until the page is the picked one (address OR window title), or the wait is over.
        const until = Date.now() + (this.cfg.verifyWaitMs ?? 5000); let wrong = false;
        for (;;) {
          const nf = this.newest(), nt = nf ? await this.elements.forFrame(nf.seq, nf.w, nf.h, 1500) : null, bar = nt ? addressOf(nt) : undefined;
          if (!nt || (bar === undefined && !titleShows(nt, pk))) { wrong = false; break; } // nothing to check against
          if (titleShows(nt, pk) || (!isResultsPage(nt) && bar !== undefined && sameResult(bar, pk))) { wrong = false; break; }
          wrong = true;
          if (Date.now() >= until) break;
          const s0 = nf?.seq ?? 0; await this.waitFrame(x => x.seq > s0, 1000);
        }
        if (wrong) { this.stopped.add(t.id); const m = `I pressed "${pk.label}" but the page that opened is not ${pk.host ?? "that result"}.`; t.notes.push(m); this.emit("error", { code: "not_done", message: m }); }
        else { const m = instantReply(i, t.title); t.notes.push(m); this.emit("say", { text: m }); }
      }
      else t.notes.push("instant: " + instantReply(i, t.title));
    } catch (e) {
      if (!(e instanceof Stopped)) { this.stopped.add(t.id); this.emit("error", { code: "instant", message: String((e as Error).message ?? e).slice(0, 300) }); }
    }
    await this.finish(t);
  }

  private async plan(prov: Provider, t: Task, requestT: number) {
    const sig = this.abort!.signal;
    let status = "done", summary = "", error = "";
    try {
      await this.publish(); await this.label("Thinking");
      const r = await Promise.race([this.runPlan(prov, t, requestT), new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), (this.cfg.maxSeconds ?? 300) * 1000))]);
      ({ status, summary, error } = r);
    } catch (e) {
      if (sig.aborted || e instanceof Stopped) { status = "stopped"; summary = "stopped"; }
      else if ((e as Error).message === "timeout") { status = "timeout"; this.abort?.abort(); }
      else { status = "error"; error = String((e as Error).message ?? e); this.log("plan error: " + error); }
    }
    if (status === "done" || status === "asked") t.notes.push(summary || status);
    else if (status === "stopped" && this.stopping) this.stopped.add(t.id);
    else {
      const msg = failureMessage(status, error, summary, this.cfg.maxTurns ?? 10, /[ঀ-৿]/.test(t.title));
      t.notes.push(msg); this.stopped.add(t.id);
      this.emit("error", { code: status, message: msg });
    }
    if (this.stopping) { /* stop() already marked it */ }
    await this.finish(t);
  }

  private gateCtx(table?: Table | null): GateCtx {
    const f = this.state.ax_focus;
    const held = new Set<string>([...this.held, ...((this.state.held as string[] | undefined) ?? [])]);
    return { app: this.targetApp ?? (typeof this.state.frontmost_app === "string" ? this.state.frontmost_app : null), focus: f && typeof f === "object" ? { role: f.role, title: f.title, dialog: f.context ?? f.dialog } : null, held, table, platform: this.platform, confirmations: this.confirmations, mode: this.mode, deleteStreak: this.deleteStreak };
  }

  private async runPlan(prov: Provider, t: Task, requestT: number): Promise<{ status: string; summary: string; error: string }> {
    const sig = this.abort!.signal, maxTurns = this.cfg.maxTurns ?? (this.mode === "dry-run" ? 6 : 10), guide = this.mode === "guide";
    let first = await this.waitFrame(() => true, 5000);
    if (!first) return { status: "error", summary: "", error: "no frames captured (Screen Recording permission?)" };
    const confirmed: string[] = [], feedback: string[] = [], said: string[] = [];
    let recoveries = 0, still = 0, totalActs = 0, loop = false, barState = null as "typed" | "entered" | null, focusedBar = false, typedFrame = null as Frame | null, typedText = "", searchBlocks = 0, progressed = false, linkPressed = false, toldChanged = false, prev: { jpeg: Uint8Array } | null = null; const typedAt = new Map<string, Set<string>>(), hits = new Map<string, number>(), ran = new Set<string>(), typed: string[] = [];
    /** A search task is not done while the query sits unsent in the address bar, Enter changed nothing, or (model done only) typing changed nothing on the page. */
    const searchBlocked = async (modelDone: boolean): Promise<boolean> => {
      if (searchBlocks >= 2 || this.mode === "dry-run" || !SEARCH_TASK.test(t.title) || !typed.length) return false;
      let why = ""; const t0 = this.newest()?.t ?? 0;
      if (barState === "typed") why = "You typed into the address bar but did not press Enter. Press Enter (return) to search, then say done when the results are showing.";
      else if (barState === "entered") {
        const nt = await this.freshTable(this.newest()?.t ?? 0);
        if (!nt || !isResultsPage(nt)) why = "You pressed Enter but the page is not a results page (the address bar and page did not change). Press Enter again or click the search button, then say done when the results are showing.";
      } else if (modelDone && typedFrame && (await screenDiff(typedFrame.jpeg, ((await this.waitFrame(x => x.t > t0 + 0.12, 2500)) ?? this.newest() ?? typedFrame).jpeg).catch(() => 1)) < SAME_SCREEN) why = "The page did not change after you typed and submitted the search, so no results are showing. Press Enter or click the search button; say done only when results appear.";
      if (!why) return false;
      searchBlocks++; feedback.push(why); return true;
    };
    for (let turn = 1; turn <= maxTurns; turn++) {
      if (sig.aborted) throw new Stopped();
      const frame = this.newest()!;
      // The last turn acted but the screen looks the same (a clock or cursor may still tick): count it. Three in a row stops the task.
      const diff = prev && this.mode !== "dry-run" ? await screenDiff(prev.jpeg, frame.jpeg).catch(() => 1) : 0;
      if (linkPressed && !toldChanged && diff > PAGE_CHANGED) { toldChanged = true; feedback.push("The page changed. If this is what the user asked for, say done now."); }
      linkPressed = false;
      if (progressed) prev = null; // a typed value or a submitted key is progress even when few pixels moved
      progressed = false;
      still = prev && this.mode !== "dry-run" && diff < SAME_SCREEN ? still + 1 : 0;
      if (still >= NO_PROGRESS_TURNS) return { status: "no_progress", summary: "", error: "" };
      if (still) feedback.push("The screen looks the same after your last action. Do not repeat it: try something different, or say done if the goal is already reached, or tell the user with say that you cannot do it here.");
      prev = null;
      const z = this.zoom; this.zoom = null;
      const zoomImg = z ? await zoomJpeg(z.frame.jpeg, z.x, z.y, z.w, z.h).catch(() => null) : null;
      if (zoomImg) feedback.push(`Image 2 is a zoom of the previous screenshot at x=${z!.x} y=${z!.y} w=${z!.w} h=${z!.h}; coordinates still refer to image 1.`);
      const table = this.targetApp ? await this.elements.forFrame(frame.seq, frame.w, frame.h) : null;
      const ctx = { task: t.title, width: frame.w, height: frame.h, turn, maxTurns, held: [...this.held].join("+"), confirmed, feedback: feedback.splice(0), notes: t.notes, elements: table ? tableLines(table) : undefined, truncated: table?.truncated, mode: this.mode, guide, memory: this.memory, app: this.targetApp ?? (typeof this.state.frontmost_app === "string" ? this.state.frontmost_app : null) };
      const msgs = [{ role: "system" as const, content: systemPrompt({ platform: this.platform ?? "macos", guide, elements: !!table, draw: this.caps.has("draw"), language: undefined }) }, { role: "user" as const, content: buildContext(ctx) }];
      const tt: { requestT: number; firstLineT?: number; sentT?: number } = { requestT: turn === 1 ? requestT : this.now() }; this.timings.push(tt);
      this.log(`model call ${turn} (${prov.name})`);
      const split = new LineSplitter();
      let asking: string | null = null, chain: Promise<void> = Promise.resolve(), nCmds = 0, doneSummary: string | null = null, mutated = false, refused = false, hardFail = null as string | null, mutatedAckT = 0, stale = false, acts = 0, skipped = 0; const expects: string[] = [], gones: string[] = [];
      const handle = (line: string) => {
        const p = parseLine(line, { width: frame.w, height: frame.h, table });
        if (!p) return;
        if ("error" in p) { feedback.push("rejected " + p.error); return; }
        if (doneSummary !== null) return; // done ends the turn
        if (p.cmd.verb === "expect") { expects.push(p.cmd.args.text); return; }
        if (p.cmd.verb === "expect_gone") { gones.push(p.cmd.args.text); return; }
        if (p.cmd.verb === "done" && PLACEHOLDER.test(p.cmd.args.text)) { feedback.push('done needs the real outcome in its text (what you did or found), not a placeholder. Write done "<what actually happened>".'); return; }
        if (p.cmd.verb === "done") doneSummary = p.cmd.args.text;
        nCmds++; tt.firstLineT ??= this.now();
        const key = p.cmd.raw;
        chain = chain.then(async () => {
          if (refused || sig.aborted) return;
          const act = ACT.has(p.cmd.verb);
          if (act) {
            acts++; totalActs++;
            const e = (p.cmd.verb === "el_type" ? undefined : p.cmd.args.element) as Elem | undefined, tk = e ? `${e.role}|${e.title ?? e.label ?? ""}` : key, n = (hits.get(tk) ?? 0) + 1; hits.set(tk, n);
            if (n >= MAX_SAME_TARGET || totalActs >= MAX_ACTS) loop = true; // the same command or target again and again, or the budget spent with no done
            else if (n === 2) feedback.push(`You already did ${p.cmd.raw} before. Doing it again will not help: try something else, or say done.`);
            if (ran.has(key) && !(p.cmd.verb === "press" && /return|enter/i.test(String(p.cmd.args.keys)))) { skipped++; return; } // Enter may be pressed again when the first one did not submit
          } // a line that already ran: the planner is repeating itself
          const urlText = p.cmd.verb === "open" ? p.cmd.args.text : p.cmd.verb === "el_type" && CHROME.test(elemNames(p.cmd.args.element).join(" ")) ? p.cmd.args.text : "";
          if (urlText && URLISH.test(urlText.trim())) { // a web address that is neither on the screen nor in the request is made up
            const bare = norm(urlText.replace(/^https?:\/\/(www\.)?/i, "")), known = norm(t.title).includes(bare) || (table && [...table.elements.values()].some(e => norm([...elemNames(e), e.value ?? ""].join(" ")).includes(bare)));
            if (!known) { refused = true; doneSummary = null; feedback.push(`${p.cmd.raw} was refused: that address is not on the screen and not in the request. Use a link or button from the element list, or tell the user with say that you cannot find it.`); return; }
          }
          const el = p.cmd.args.element as Elem | undefined ?? (table && typeof p.cmd.args.x === "number" ? elemAt(table, p.cmd.args.x, p.cmd.args.y) : undefined);
          if (["click", "double", "el_press"].includes(p.cmd.verb) || (p.cmd.verb === "press" && p.cmd.args.element)) {
            const want = WANTED.exec(t.title)?.[1]?.trim().toLowerCase();
            if (want && table && el && !ON_SCREEN.test(want) && ![...table.elements.values()].some(e => norm([...elemNames(e), e.value ?? ""].join(" ")).includes(want)) && !norm(elemNames(el).join(" ")).includes(want)) {
              refused = true; doneSummary = null; feedback.push(`${p.cmd.raw} was refused: nothing named "${want}" is on the screen, and that is "${elemNames(el)[0]}". If it is not there, say you can't do it; do not click something else.`); return;
            }
            if (el && ON_SCREEN.test(t.title) && TABSTRIP.test([el.role, el.id ?? "", ...elemNames(el)].join(" ")) && !/\btabs?\b/i.test(t.title)) { refused = true; doneSummary = null; feedback.push(`${p.cmd.raw} was refused: the task is about a result on the page, not the browser tabs. Press the link on the page, or say done if it is open.`); return; }
          }
          if (p.cmd.verb === "press" && ON_SCREEN.test(t.title) && !/\btabs?\b/i.test(t.title) && /^(cmd|control)\+t$/i.test(String(p.cmd.args.keys?.join?.("+") ?? p.cmd.args.keys))) { refused = true; doneSummary = null; feedback.push("A new tab was refused: the task is about a result on this page."); return; }
          if (p.cmd.verb === "type" || p.cmd.verb === "el_type") { // the same text twice into the same place is a loop, not progress
            const tg = p.cmd.verb === "el_type" ? `${p.cmd.args.element.role}|${elemNames(p.cmd.args.element)[0] ?? ""}` : "?", seen = typedAt.get(p.cmd.args.text.trim());
            if (seen && (seen.has(tg) || seen.has("?") || tg === "?")) { refused = true; doneSummary = null; feedback.push(`You already typed ${quote(p.cmd.args.text)} there. It is in the field: say done if that was the task.`); return; }
          }
          const r = await this.runTyped(p.cmd, frame, tt, table);
          if (r.ok && act) ran.add(key);
          if (r.ok && (p.cmd.verb === "type" || p.cmd.verb === "el_type" || (p.cmd.verb === "press" && /return|enter/i.test(String(p.cmd.args.keys))) || /^ax-(value|insert)$/.test(r.observed?.via))) progressed = true;
          if (r.ok && (p.cmd.verb === "type" || p.cmd.verb === "el_type")) {
            const inBar = p.cmd.verb === "el_type" ? CHROME.test(elemNames(p.cmd.args.element).join(" ")) : focusedBar;
            if (inBar) { barState = "typed"; typedText = p.cmd.args.text.trim().toLowerCase(); } typedFrame = frame;
            typed.push(p.cmd.args.text); const k = p.cmd.args.text.trim(); if (!typedAt.has(k)) typedAt.set(k, new Set());
            typedAt.get(k)!.add(p.cmd.verb === "el_type" ? `${p.cmd.args.element.role}|${elemNames(p.cmd.args.element)[0] ?? ""}` : "?");
          }
          if (r.ok && p.cmd.verb === "press" && /^(cmd|control)\+l$/i.test(p.cmd.args.keys.join("+"))) focusedBar = true;
          if (r.ok && p.cmd.verb === "press" && /return|enter/i.test(String(p.cmd.args.keys)) && barState === "typed") { barState = "entered"; focusedBar = false; }
          if (r.ok && (p.cmd.verb === "el_press" || p.cmd.verb === "click") && /link/i.test(p.cmd.args.element?.role ?? "")) linkPressed = true;
          if (p.cmd.verb === "say" || p.cmd.verb === "answer") said.push(p.cmd.args.text);
          if (r.ok && MUTATING.has(p.cmd.verb)) { mutated = true; mutatedAckT = this.now(); confirmed.push(p.cmd.raw.startsWith("type") ? "type [text]" : p.cmd.raw); }
          if (!r.error) return;
          refused = true; doneSummary = null;
          const code = r.error.split(":")[0].trim();
          if (r.denied) { hardFail = `${p.cmd.raw} was not allowed${r.reason ? ": " + r.reason : ""}`; feedback.push(`${p.cmd.raw} was denied (${r.reason ?? "safety"}). Do not retry it; tell the user with say or pick another way.`); }
          else if (code === "which_field") { asking = r.error.slice(r.error.indexOf(":") + 1).trim(); this.emit("say", { text: asking }); }
          else if (code === "stale_target") { stale = true; feedback.push(`${p.cmd.raw} did not run (stale_target): the screen changed; use the new screenshot and element list.`); }
          else if ((p.cmd.verb === "type" || p.cmd.verb === "el_type") && /read.?only|off.?target/i.test(r.error) && recoveries < 2) { recoveries++; feedback.push(`${p.cmd.raw} did not run (${r.error}): that is not a text field you can type into. For a web search, first focus the address bar (${this.platform && this.platform !== "macos" ? "Ctrl+L" : "Cmd+L"}) with press, then type the query and press return, or click the page's own search box.`); }
          else if (HINTS[code] && ["background", "dry-run"].includes(this.mode) && recoveries < 2) { recoveries++; feedback.push(`${p.cmd.raw} did not run (${code}): ${HINTS[code]}`); }
          else if (code === "guide_mode") feedback.push("Guide mode never acts: only answer, point and draw.");
          else hardFail = `${p.cmd.raw} failed: ${r.error}`;
        });
      };
      try {
        for await (const chunk of prov.stream(msgs, zoomImg ? [frame.jpeg, zoomImg] : [frame.jpeg], sig)) {
          if (sig.aborted) throw new Stopped();
          for (const l of split.push(chunk)) handle(l);
        }
        for (const l of split.flush()) handle(l);
        await chain;
      } catch (e) { await chain.catch(() => {}); if (sig.aborted) throw new Stopped(); return { status: e instanceof OfflineError ? "offline" : "error", summary: "", error: String((e as Error).message ?? e) }; }
      if (sig.aborted) throw new Stopped();
      if (asking) return { status: "asked", summary: asking, error: "" }; // a question to the user, not a failure
      if (!refused && !hardFail && doneSummary === null) {
        // Done without asking the model again: its own expect is on screen, or it only repeated steps that already ran.
        if (expects.length || gones.length) {
          if (await this.expectMet(expects, gones, mutated ? mutatedAckT : 0) && !(await searchBlocked(false))) return { status: "done", summary: `Done: ${expects[0] ?? "gone: " + gones[0]} is showing`.slice(0, 200), error: "" };
          feedback.push(`You expected ${[...expects.map(e => `"${e}"`), ...gones.map(g => `"${g}" gone`)].join(" and ")} but the screen does not show that (yet). Look at the new screenshot and fix only what is missing.`);
        } else if (acts > 0 && skipped === acts && ON_SCREEN.test(t.title)) feedback.push("That step already ran and the task is not finished by repeating it. Look at the new screenshot and do the next thing, or say done only if the result is open.");
        else if (acts > 0 && skipped === acts && !(await searchBlocked(false))) return { status: "done", summary: "Done: every step had already run", error: "" };
        else if (mutated && this.targetApp && this.mode !== "dry-run" && this.looksDone(t.title, typed, await this.freshTable(mutatedAckT)) && !(await searchBlocked(false))) return { status: "done", summary: "Done: the screen shows what you asked for", error: "" };
      }
      if (loop) return { status: "no_progress", summary: "", error: "" };
      if (hardFail) return hardFail === "stuck" ? { status: "stuck", summary: "", error: "" } : { status: hardFail.includes("not allowed") ? "stopped" : "error", summary: hardFail, error: hardFail };
      if (doneSummary !== null && !refused && await searchBlocked(true)) doneSummary = null;
      if (doneSummary !== null && !refused) return { status: COULD_NOT.test(doneSummary) ? "not_done" : "done", summary: doneSummary, error: "" };
      if (guide && nCmds > 0 && !refused) return { status: "done", summary: said.at(-1) ?? "answered", error: "" };
      if (nCmds === 0) feedback.push("Your last reply had no valid command lines. Reply with commands only.");
      else if (!mutated && !refused && said.length && !feedback.length) return { status: COULD_NOT.test(said.at(-1)!) && !said.at(-1)!.includes("?") ? "not_done" : "asked", summary: said.at(-1)!, error: "" };
      if (mutated) prev = frame;
      if (stale) await this.waitFrame(f => f.seq > frame.seq, 5000);
      else if (mutated && this.mode !== "dry-run") await this.waitFrame(f => f.t > mutatedAckT + 0.12, 2500);
    }
    return { status: "max_turns", summary: "", error: "" };
  }

  /** Run one line; a `type` first selects the field's old text (type replaces, it never appends) or does nothing when the field already holds it. */
  /** The text field or document a bare `type` goes into: the focused one, else the app's only one. */
  /** The fields a bare `type` may go into: page fields, never browser chrome or unnamed controls. */
  private typeCandidates(table: Table): [number, Elem][] {
    const name = (e: Elem) => e.title ?? e.label ?? e.placeholder ?? "";
    const all = [...table.elements.entries()].filter(([, e]) => FIELD.test(e.role) && e.enabled !== false);
    const inside = (e: Elem, d: Elem) => e.x + e.w / 2 >= d.x && e.x + e.w / 2 <= d.x + d.w && e.y + e.h / 2 >= d.y && e.y + e.h / 2 <= d.y + d.h;
    // Browser chrome is not where a request types: the address bar and the like by name, and anything outside the page document.
    let c = all.filter(([, e]) => !CHROME.test(name(e)));
    const docs = c.filter(([, e]) => /document/i.test(e.role));
    const inner = c.filter(([, e]) => !/document/i.test(e.role) && docs.some(([, d]) => inside(e, d)));
    if (inner.length) c = inner; // the page has fields of its own: the document itself is not one of them
    else if (c.some(([, e]) => name(e))) c = c.filter(([, e]) => name(e) || /document/i.test(e.role)); // an unnamed control is no one's target
    return c;
  }

  private typeTarget(table: Table, text?: string): { hit?: [number, Elem]; ask?: string } {
    const name = (e: Elem) => e.title ?? e.label ?? e.placeholder ?? "";
    if (this.forceTarget != null) { // `type "x" in Email` already picked its field
      const n = this.forceTarget, e = table.elements.get(n); this.forceTarget = null;
      if (e) return { hit: [n, e] };
    }
    const c = this.typeCandidates(table);
    // A field the user named in the request ("type new in Email") beats everything else.
    const req = (this.current != null ? this.tasks.get(this.current)?.title : "")?.toLowerCase() ?? "";
    const named = c.filter(([, e]) => name(e).length >= 3 && req.includes(name(e).toLowerCase()));
    if (named.length === 1) return { hit: named[0] };
    // Several fields are named ("name Jane and email j@x"): the one named nearest before the text being typed (else after) is the target.
    const at = text ? req.indexOf(text.toLowerCase()) : -1;
    if (named.length > 1 && at >= 0) {
      const pos = (e: Elem) => req.indexOf(name(e).toLowerCase());
      const before = named.filter(([, e]) => pos(e) < at).sort((a, b) => pos(b[1]) - pos(a[1]))[0], after = named.filter(([, e]) => pos(e) > at).sort((a, b) => pos(a[1]) - pos(b[1]))[0];
      if (before ?? after) return { hit: (before ?? after)! };
    }
    const fo = this.state.ax_focus as { role?: string; title?: string } | undefined;
    const focused = fo?.title ? c.filter(([, e]) => e.title === fo.title || e.label === fo.title) : [];
    if (focused.length === 1) return { hit: focused[0] };
    const lf = this.lastField ? c.filter(([, e]) => fieldKey(e) === fieldKey(this.lastField!)) : [];
    if (lf.length === 1) return { hit: lf[0] };
    if (c.length === 1) return { hit: c[0] };
    if (c.length > 1) { const names = c.slice(0, 3).map(([, e]) => name(e) || e.role); return { ask: `Which field: ${names.length > 2 ? names.slice(0, -1).join(", ") + " or " + names.at(-1) : names.join(" or ")}${c.length > 3 ? " or another" : ""}? Say it again with the field name.` }; }
    return {};
  }

  private async runTyped(cmd: Cmd, frame: Frame | undefined, tt: { requestT: number; firstLineT?: number; sentT?: number }, table?: Table | null) {
    // A bare `type` becomes `type #N` when its field is known: the client sets the value through the element
    // (and reads it back) instead of hoping a posted keystroke lands.
    const bare = cmd.verb === "type"; // no element named: the planner did not ask to replace anything
    if (cmd.verb === "type" && table && this.mode !== "dry-run") {
      const { hit, ask } = this.typeTarget(table, cmd.args.text);
      if (ask) return { ok: false as boolean, error: "which_field: " + ask, denied: undefined as boolean | undefined, reason: undefined as string | undefined };
      if (hit) cmd = { verb: "el_type", args: { el: hit[0], element: hit[1], table: table.table, text: cmd.args.text }, raw: `type #${hit[0]} ${JSON.stringify(cmd.args.text)}` } as Cmd;
    }
    const isType = cmd.verb === "type" || cmd.verb === "el_type";
    const f: Elem | null = cmd.verb === "el_type" ? cmd.args.element : isType ? this.lastField : null;
    if (isType && f) {
      const cur = this.fieldValue(f, table);
      if (cur.trim() === cmd.args.text.trim()) return { ok: true as boolean, error: undefined as string | undefined, denied: undefined as boolean | undefined, reason: undefined as string | undefined };
      // A long document is never wiped by a `type`: its table value is cut at 200 characters, so a value that long means "more than shown".
      // A bare `type` into a document inserts, never replaces (that would destroy the user's text); a long document is
      // never wiped even when the plan names it (the table value is cut at 200 characters).
      if (cur && !(/document/i.test(f.role) && (bare || cur.length >= 200))) {
        // Background never takes focus; the select-all and the typing still reach the field, so a refused focus is not the end.
        if (cmd.verb === "el_type") { const r = await this.runCmd({ verb: "el_focus", args: { ...cmd.args, text: undefined }, raw: `focus #${cmd.args.el}` }, frame, tt, table); if (r.error && !r.error.startsWith("background_focus")) return r; }
        const r = await this.runCmd({ verb: "press", args: { keys: [this.platform && this.platform !== "macos" ? "control" : "cmd", "a"] }, raw: `press ${this.platform && this.platform !== "macos" ? "control" : "cmd"}+a` }, frame, tt, table);
        if (r.error) return r;
      }
    }
    let r = await this.runCmd(cmd, frame, tt, table);
    // A step refused with background_focus whose text still landed is a success: look at the screen, not at the error.
    if (r.error?.startsWith("background_focus") && isType && f) {
      const t = await this.freshTable(this.newest()?.t ?? 0), k = fieldKey(f);
      const now = t && [...t.elements.values()].find(e => fieldKey(e) === k);
      if (now && (now.value ?? "").includes(cmd.args.text.trim())) r = { ...r, ok: true, error: undefined };
    }
    if (r.ok) {
      let e: Elem | null = null;
      if (cmd.args.element) e = cmd.args.element; else if (["click", "double"].includes(cmd.verb)) e = hit(table, cmd.args.x, cmd.args.y);
      if (e && FIELD.test(e.role)) this.lastField = e;
      if (isType && f) this.fieldVal.set(fieldKey(f), { text: cmd.args.text, seq: frame?.seq ?? 0 });
    }
    return r;
  }
  private fieldValue(f: Elem, table?: Table | null): string {
    const k = fieldKey(f), s = this.fieldVal.get(k), cur = table ? [...table.elements.values()].find(e => fieldKey(e) === k) : undefined;
    if (cur && (!s || table!.frameSeq > s.seq)) return cur.value ?? "";
    return s?.text ?? f.value ?? "";
  }
  /** The element table for a frame captured after `afterT` (waits a little for the screen to react). */
  private async freshTable(afterT: number): Promise<Table | null> {
    const f = await this.waitFrame(x => x.t > afterT + 0.12, 2500) ?? this.newest();
    return f ? this.elements.forFrame(f.seq, f.w, f.h, 1500) : null;
  }
  /** G7 expect / expect_gone: is the plan's evidence on screen? Dry-run never changes the screen and a client without a table
   *  cannot be checked: both accept what the planner said (ponytail: no pixel evidence yet). */
  private async expectMet(expects: string[], gones: string[], afterT: number): Promise<boolean> {
    if (this.mode === "dry-run" || !this.targetApp) return true;
    for (let i = 0; i < 6; i++) {
      const t = await this.freshTable(afterT);
      if (!t) return true;
      if (expects.every(x => tableShows(t, x)) && !gones.some(x => tableShows(t, x))) return true;
      if (this.aborted) return false;
      await Bun.sleep(400);
    }
    return false;
  }
  /** The local decider: everything the user asked to type was typed, and it now shows up outside the input fields, for a task that is
   *  only a search/fill (no "and then" steps). Conservative on purpose: anything longer is left to the planner's expect. */
  private looksDone(task: string, typed: string[], t: Table | null): boolean {
    if (!t || !typed.length || /\b(and|then|after|next|open|click|select|download|send|press|go to)\b/i.test(task)) return false;
    return typed.every(x => task.toLowerCase().includes(x.toLowerCase()) && [...t.elements.values()].some(e => !FIELD.test(e.role) && norm(`${elemName(e)} ${e.value ?? ""}`).includes(norm(x))));
  }

  /** Gate, send and wait for the client's ack of one line. Never throws for a refusal: returns {error}. */
  private async runCmd(cmd: Cmd, frame: Frame | undefined, tt: { requestT: number; firstLineT?: number; sentT?: number }, table?: Table | null): Promise<{ ok: boolean; error?: string; denied?: boolean; reason?: string; observed?: any }> {
    if (this.aborted) return { ok: false, error: "stopped" };
    if (this.mode === "guide" && !GUIDE_VERBS.has(cmd.verb)) return { ok: false, error: "guide_mode: Guide never acts" };
    if (cmd.verb === "task") { this.taskCmd(cmd); await this.publish(); }
    if (cmd.verb === "note") { const t = this.current ? this.tasks.get(this.current) : null; t?.notes.push(cmd.args.text); await this.publish(); }
    const id = `c_${String(++this.serial).padStart(12, "0")}`;
    const point = target(cmd, frame, this.display);
    const preview = MUTATING.has(cmd.verb) && this.mode !== "guide" ? point : null;
    this.emit("computer.safety.started", preview ? { cmd_id: id, target: preview, frame_seq: frame?.seq } : { cmd_id: id });
    const g = this.gateCtx(table);
    const v = finalize(assess(cmd, g), g);
    let outcome: "allow" | "confirm" | "block" = v.action === "deny" ? "block" : v.action;
    let sent = false, finished = false;
    const finish = () => { if (!finished) { finished = true; this.emit("computer.safety.finished", { cmd_id: id, outcome, risk: v.risk, reason: v.reason }); } };
    try {
      if (v.action === "deny") return { ok: false, error: "denied", denied: true, reason: v.reason };
      if (v.action === "confirm" && this.mode !== "dry-run") { // dry-run posts nothing: "would ask" and the run goes on
        await this.label("Waiting for you");
        const ok = (await this.request(id, "confirm.request", 60_000, { confirm_id: id, cmd_id: id, summary: describeCmd(cmd) + (v.reason.startsWith("target is") ? "" : ` (${v.reason})`), countdown_s: 60 })) === true;
        await this.label("Working");
        if (!ok) { outcome = "block"; return { ok: false, error: "denied", denied: true, reason: "you declined" }; }
      }
      finish();
      if (cmd.verb === "say") this.emit("say", { text: cmd.args.text });
      if (this.aborted) return { ok: false, error: "stopped" };
      const item: Record<string, unknown> = { cmd_id: id, line: cmd.raw, seq: frame?.seq ?? 0, mode: this.mode };
      if (frame) item.frame_seq = frame.seq;
      if (point) item.target = point;
      if (cmd.verb === "copy") {
        const c = frame ? await cropJpeg(frame.jpeg, cmd.args.x, cmd.args.y, cmd.args.w, cmd.args.h).catch(() => null) : null;
        if (!c) return { ok: false, error: "bad_command: nothing to copy in that region" };
        item.image = { png: Buffer.from(c.png).toString("base64"), width: c.width, height: c.height };
      }
      if (cmd.verb === "inspect" && frame) { this.emit("ink.draw", { shape: "rect", params: { x: cmd.args.x, y: cmd.args.y, w: cmd.args.w, h: cmd.args.h }, color: "#4285ff", ttl_ms: 1200 }); this.zoom = { frame, x: cmd.args.x, y: cmd.args.y, w: cmd.args.w, h: cmd.args.h }; }
      if (cmd.args.element) item.element = { table: cmd.args.table, n: cmd.args.el };
      await this.label("Working");
      sent = true; tt.sentT ??= this.now();
      const reply: Ack = await this.request(id, "computer.commands", 30_000, { cmds: [item], ...(frame ? { frame_seq: frame.seq } : {}) });
      if (this.aborted) return { ok: false, error: "stopped" };
      if (!reply || reply.ok !== true) return { ok: false, error: reply?.error || "no acknowledgement" };
      if (cmd.verb === "press" && cmd.args.keys.includes("delete")) this.deleteStreak++; else if (MUTATING.has(cmd.verb)) this.deleteStreak = 0;
      if (cmd.verb === "scroll") this.lastScroll = { dx: cmd.args.dx, dy: cmd.args.dy, at: this.now() };
      if (cmd.verb === "hold") this.held.add(cmd.args.key === "mouse" ? "mouse" : cmd.args.key);
      if (cmd.verb === "release") cmd.args.key === "all" ? this.held.clear() : this.held.delete(cmd.args.key);
      return { ok: true, observed: reply.observed };
    } finally {
      finish();
      if (!sent && preview) this.emit("computer.safety.finished", { cmd_id: id, withdrawn: true });
      if (sent) this.emit("clock.report", { cmd_id: id, obs: null, net: null, inf: ms(tt.firstLineT, tt.requestT), line: ms(tt.firstLineT, tt.requestT), disp: ms(tt.sentT, tt.firstLineT), app: null, fb: null });
    }
  }
  private taskCmd(cmd: Cmd) {
    const { op, arg } = cmd.args;
    if (op === "add") { const m = /^"(.*)"$/s.exec(arg.trim()); this.addTask((m ? m[1] : arg).slice(0, 200), false); }
    else { const t = this.tasks.get(Number(arg)); if (t && op === "done" && t.id !== this.current) t.status = "done"; }
  }

  // ------------------------------------------------------------------ voice
  private async listen(pcm: Uint8Array) {
    try {
      const text = (await transcribe(pcm, this.cfg.stt ?? "whisper-local", this.cfg.env ?? process.env)).trim();
      if (!text) return this.emit("error", { code: "audio_empty", message: "I did not hear anything. Hold the talk keys and try again." });
      await this.start(text, true);
    } catch (e) {
      const code = (e as any).code ?? "audio";
      this.emit("error", { code, message: String((e as Error).message ?? e).slice(0, 300) });
    }
  }

  // ------------------------------------------------------------------- stop
  async stop(notify = true) {
    this.stopping = true;
    try {
      this.abort?.abort();
      this.dropAudio(); this.audioOverflow = false;
      for (const k of [...this.pending.keys()]) this.resolve(k, null);
      await this.job?.catch(() => {});
      if (this.current !== null) { const t = this.tasks.get(this.current); if (t) { this.stopped.add(t.id); t.status = "done"; } this.current = null; }
    } finally { this.stopping = false; }
    if (notify) { await this.label("Paused"); await this.publish(); }
  }
  async close() { await this.stop(false); }
}

const ON_SCREEN = /\b(results?|links?|first|second|third|fourth|fifth|\d+(st|nd|rd|th))\b|ফলাফল|লিংক|লিঙ্ক|প্রথম|দ্বিতীয়|তৃতীয়/i; // "open the second result": a thing on the screen, never a made-up address
const URLISH = /^(https?:\/\/|www\.)|^[\w-]+(\.[\w-]+)+(\/|$)/i;
const COULD_NOT = /\b(there (is|are) no|does(n't| not) exist|(could|can)(n't| not)|cannot|unable to|not found|no such|isn't (there|available)|not available|not visible|isn't visible|no .{1,40} (visible|exists?))\b|পাইনি|পাওয়া যায়নি|পারিনি|পারলাম না|সম্ভব না|নেই/i; // a done that says it did not do it
const WANTED = /\b(?:click|press|tap|hit|select|choose)\s+(?:on\s+)?(?:the\s+)?([A-Za-z][\w' -]{0,30}?)\s+(?:button|link|icon|option)\b/i; // "click the purple button" -> purple
const TABSTRIP = /TabBarTab|tab ?strip|tab ?bar|new tab|^tabitem$|^tab item$/i;
const PLACEHOLDER = /^[^\p{L}\p{N}]*(summary|done|task done)?[^\p{L}\p{N}]*$/iu; // a done with no outcome in it
const elemAt = (t: Table, x: number, y: number) => [...t.elements.values()].filter(e => elemNames(e).length && x >= e.x && x <= e.x + e.w && y >= e.y && y <= e.y + e.h).sort((a, b) => a.w * a.h - b.w * b.h)[0];
const SEARCH_TASK = /\b(search|look up|google|find)\b|খুঁজ/i;
const ACT = new Set(["type", "el_type", "press", "el_press", "el_focus", "click", "double"]);
const CHROME = /address|search bar|omnibox|location bar|toolbar|tab strip|find in page/i; // browser chrome, never a typing target
const FIELD = /textfield|textarea|searchfield|combobox|edit|^field$|^document$/i; // the Windows client says field / document
const fieldKey = (e: Elem) => `${elemRole(e)}|${elemName(e)}`;
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
const tableShows = (t: Table, text: string) => [...t.elements.values()].some(e => !/secure|password/i.test(e.role) && norm([...elemNames(e), e.value ?? ""].join(" ")).includes(norm(text)));
const ms = (a?: number, b?: number) => (a !== undefined && b !== undefined ? Math.round((a - b) * 1000 * 10) / 10 : null);
function target(cmd: Cmd, frame: Frame | undefined, display: number) {
  const a = cmd.args, d = frame?.meta.display ?? display;
  if (a.element) { const e = a.element; return { x: e.x + (e.w >> 1), y: e.y + (e.h >> 1), display: d }; }
  if (!["move", "click", "double", "drag", "scroll", "point_at", "circle", "arrow", "highlight"].includes(cmd.verb) || typeof a.x !== "number") return null;
  return { x: a.x, y: a.y, display: d };
}
function failureMessage(status: string, error: string, summary: string, maxTurns: number, bn = false): string {
  const reason = error.replace(/\s+/g, " ").slice(0, 200);
  const m = status === "not_done" ? summary
    : status === "offline" ? (bn ? "ইন্টারনেট সংযোগ নেই। ওয়াই-ফাই দেখে আবার চেষ্টা করুন।" : "No internet connection. Check Wi-Fi and try again.")
    : status === "no_progress" ? (bn ? "এই স্ক্রিনে এটা করার কোনো উপায় খুঁজে পেলাম না।" : "I couldn't find a way to do that on this screen.")
    : status === "error" && reason.startsWith(FREE_DOWN_EN.slice(0, 40)) ? (bn ? FREE_DOWN_BN : FREE_DOWN_EN)
    : status === "error" ? "Task failed" + (reason ? `: ${reason}` : "")
    : status === "max_turns" ? `Stopped after ${maxTurns} turns without finishing`
    : status === "timeout" ? "Task exceeded its time limit"
    : status === "stuck" ? "Stopped: the same actions kept repeating without progress"
    : status === "stopped" ? "Task stopped" + (summary && summary !== "stopped" ? `: ${summary}` : "")
    : "Task ended without verification" + (reason ? `: ${reason}` : "");
  return m.slice(0, 300);
}
