// The line-command grammar the clients execute (protocol: computer.commands `line`).
// One command per line; a line runs the moment its newline arrives. Lenient like Freefall's
// parser: bullets, numbering, backticks, `click(10, 20)`, commas and smart quotes are accepted;
// prose that does not start with a verb is ignored.
/** Largest dx/dy of one scroll line; the Windows client rejects a wheel move past its range. */
export const MAX_SCROLL_STEP = 1200;
export type Cmd = { verb: string; args: Record<string, any>; raw: string };
export type Elem = { role: string; x: number; y: number; w: number; h: number; title?: string; label?: string; placeholder?: string; id?: string; value?: string; help?: string; ancestor?: string; dialog?: string; enabled?: boolean; layer?: string };
export type Table = { table: string; frameSeq: number; width: number; height: number; elements: Map<number, Elem>; truncated: boolean };

export const MUTATING = new Set(["click", "double", "drag", "type", "press", "hold", "scroll", "open", "copy", "el_press", "el_type", "el_focus"]);
export const ELEMENT_VERBS = new Set(["el_press", "el_type", "el_focus"]);
const DRAW = new Set(["circle", "arrow", "highlight", "box", "ellipse", "line", "stroke", "step", "label", "card", "text", "pen", "marker", "erase", "clear", "answer"]);
const SHOW = new Set(["point_at", "el_point", ...DRAW]);
export const GUIDE_VERBS = new Set(["say", "done", "note", "task", "wait", "inspect", ...SHOW]);
export const COORD_VERBS = new Set(["move", "click", "double", "drag", "scroll", "inspect", "point_at", "circle", "arrow", "highlight", "copy"]);
const ALIAS: Record<string, string> = { doubleclick: "double", double_click: "double", dblclick: "double", rightclick: "click", right_click: "click", mouse_move: "move", hover: "move", key: "press", hotkey: "press", keypress: "press", sleep: "wait", finish: "done", write: "type" };
const VERBS = new Set(["move", "click", "double", "drag", "scroll", "type", "press", "hold", "release", "wait", "inspect", "say", "done", "task", "note", "point", "focus", "open", "ink", "copy", "expect", "expect_gone", ...DRAW]);
const KEY: Record<string, string> = { command: "cmd", meta: "cmd", super: "cmd", win: "cmd", windows: "cmd", ctrl: "control", opt: "option", alt: "option", enter: "return", esc: "escape", del: "delete", backspace: "delete", pgup: "pageup", pgdn: "pagedown", " ": "space" };
const MODS = new Set(["cmd", "control", "option", "shift", "fn"]);
export const MAX_TYPE = 2000, MAX_WAIT = 10_000;

export const quote = (s: string) => `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\t/g, "\\t")}"`;
const unquote = (s: string) => s.replace(/\\(n|t|"|\\)/g, (_, c) => (c === "n" ? "\n" : c === "t" ? "\t" : c));
export const normKey = (k: string) => { const l = k.trim().toLowerCase(); return KEY[l] ?? l; };
export const parseCombo = (s: string): string[] | null => { const ks = s.split("+").map(normKey).filter(Boolean); return ks.length && ks.length <= 5 && ks.every(k => /^[a-z0-9=\-\[\]\;',./`]$|^[a-z][a-z0-9]{1,9}$/.test(k)) ? ks : null; };

export function elemName(e: Elem): string { for (const k of ["title", "label", "placeholder", "help", "id"] as const) { const v = e[k]; if (typeof v === "string" && v.trim()) return v.trim(); } return ""; }
export const elemRole = (e: Elem) => (e.role.startsWith("AX") ? e.role.slice(2) : e.role).toLowerCase() || "element";
export const elemNames = (e: Elem): string[] => { const o = (["title", "label", "placeholder", "help", "id"] as const).map(k => e[k]).filter((v): v is string => !!v && !!v.trim()).map(v => v.trim()); if (!o.length && e.ancestor?.trim()) o.push(e.ancestor.trim()); return o; };
export const elemDescribe = (e: Elem) => { const n = elemName(e); return n ? `${elemRole(e)} ${quote(n.slice(0, 80))}` : e.ancestor ? `${elemRole(e)} in ${quote(e.ancestor.slice(0, 80))}` : elemRole(e); };
export const describeCmd = (c: Cmd) => (c.args.element ? `${c.raw} (${elemDescribe(c.args.element)})` : c.raw);

/** Prompt lines for the element table: `#2 button "Search" @734,144`. */
export function tableLines(t: Table, limit = 150): string[] {
  const out: string[] = [];
  for (const [n, e] of t.elements) {
    if (out.length >= limit) break;
    const name = elemName(e);
    let l = `#${n} ${elemRole(e)}`;
    if (name) l += " " + quote(name.slice(0, 60));
    if (e.value && e.value !== name) l += " = " + quote(e.value.slice(0, 60));
    if (e.enabled === false) l += " (disabled)";
    if (e.layer) l += ` (in open ${e.layer})`;
    out.push(`${l} @${e.x + (e.w >> 1)},${e.y + (e.h >> 1)}`);
  }
  return out;
}

const NUM = "-?\\d{1,6}";
const num = (v: string | undefined) => Number(v);
export type Parsed = { cmd: Cmd } | { error: string } | null;

/** One complete line -> command, an error to feed back to the model, or null for prose. */
export function parseLine(line: string, ctx: { width: number; height: number; table?: Table | null }): Parsed {
  let s = line.trim().replace(/[“”„]/g, '"').replace(/[‘’]/g, "'");
  s = s.replace(/^[-*•>\s]+/, "").replace(/^\d{1,2}[.)]\s+/, "").replace(/^`+|`+$/g, "").trim();
  if (!s || s.startsWith("```")) return null;
  s = s.replace(/^right[\s-]+click\b/i, "rightclick").replace(/^(?:double|dbl)[\s-]+click\b/i, "double");
  const call = /^([A-Za-z_]+)\(\s*([^)]*)\)$/.exec(s); // click(10, 20)
  if (call) s = `${call[1]} ${call[2].replace(/,/g, " ")}`;
  let m = /^([A-Za-z_]+)\b\s*(.*)$/s.exec(s);
  if (!m) return null;
  let verb = m[1].toLowerCase();
  let rest = m[2].trim();
  const rightish = verb === "rightclick" || verb === "right_click";
  verb = ALIAS[verb] ?? verb;
  if (verb === "ink") { m = /^([A-Za-z_]+)\b\s*(.*)$/s.exec(rest); if (!m || !DRAW.has(m[1].toLowerCase())) return null; verb = m[1].toLowerCase(); rest = m[2].trim(); }
  if (!VERBS.has(verb)) return null; // prose
  const bad = (why: string): Parsed => ({ error: `${s}: ${why}` });
  const nums = (n: number): number[] | null => { const t = rest.replace(/,/g, " ").split(/\s+/).filter(Boolean).slice(0, n); return t.length === n && t.every(x => new RegExp(`^${NUM}$`).test(x)) ? t.map(num) : null; };
  const inFrame = (x: number, y: number) => x >= 0 && y >= 0 && x < ctx.width && y < ctx.height;
  const str = (r: string): string | null => { const q = /^"((?:[^"\\]|\\.)*)"\s*$/s.exec(r.trim()) ?? /^'((?:[^'\\]|\\.)*)'\s*$/s.exec(r.trim()); return q ? unquote(q[1]) : null; };
  const el = (n: number): Elem | null => ctx.table?.elements.get(n) ?? null;
  const ref = /^#(\d{1,6})\b\s*(.*)$/s.exec(rest);
  const ok = (v: string, args: Record<string, any>, raw: string): Parsed => ({ cmd: { verb: v, args, raw } });
  const COORD = (v: string, k: number, raw: (a: number[]) => string, extra: (a: number[]) => Record<string, any> = () => ({})): Parsed => { const a = nums(k); if (!a) return bad("bad numbers"); if (!inFrame(a[0], a[1])) return bad("outside the screenshot"); return ok(v, { ...extra(a) }, raw(a)); };

  switch (verb) {
    case "move": return COORD("move", 2, a => `move ${a[0]} ${a[1]}`, a => ({ x: a[0], y: a[1] }));
    case "double": return COORD("double", 2, a => `double ${a[0]} ${a[1]}`, a => ({ x: a[0], y: a[1] }));
    case "click": {
      if (ref) { const e = el(+ref[1]); if (!e) return bad(`no element #${ref[1]} in this turn's table`); return ok("el_press", { el: +ref[1], element: e, table: ctx.table!.table }, `press #${ref[1]}`); }
      const t = rest.replace(/,/g, " ").split(/\s+/).filter(Boolean);
      const a = t.slice(0, 2).map(num); if (a.length < 2 || a.some(Number.isNaN)) return bad("bad numbers");
      if (!inFrame(a[0], a[1])) return bad("outside the screenshot");
      let button = rightish ? "right" : "left", count = 1;
      for (const w of t.slice(2)) { const l = w.toLowerCase(); if (["left", "right", "middle"].includes(l)) button = l; else if (/^x[1-9]$/.test(l)) count = +l.slice(1); else return bad("bad option " + w); }
      return ok("click", { x: a[0], y: a[1], button, count }, `click ${a[0]} ${a[1]}${button !== "left" ? " " + button : ""}${count > 1 ? " x" + count : ""}`);
    }
    case "drag": { const a = nums(4); if (!a) return bad("bad numbers"); if (!inFrame(a[0], a[1]) || !inFrame(a[2], a[3])) return bad("outside the screenshot"); return ok("drag", { x1: a[0], y1: a[1], x2: a[2], y2: a[3], x: a[0], y: a[1] }, `drag ${a.join(" ")}`); }
    case "scroll": { const a = nums(4); if (!a) return bad("bad numbers"); if (!inFrame(a[0], a[1])) return bad("outside the screenshot"); const cl = (v: number) => Math.max(-MAX_SCROLL_STEP, Math.min(MAX_SCROLL_STEP, v)); a[2] = cl(a[2]); a[3] = cl(a[3]); return ok("scroll", { x: a[0], y: a[1], dx: a[2], dy: a[3] }, `scroll ${a.join(" ")}`); }
    case "type": {
      if (ref) { const t = str(ref[2]); const e = el(+ref[1]); if (t === null) return bad("text must be quoted"); if (!e) return bad(`no element #${ref[1]} in this turn's table`); if (t.length > MAX_TYPE) return bad("text too long"); return ok("el_type", { el: +ref[1], element: e, table: ctx.table!.table, text: t }, `type #${ref[1]} ${quote(t)}`); }
      const t = str(rest); if (t === null) return bad("text must be quoted"); if (t.length > MAX_TYPE) return bad("text too long"); return ok("type", { text: t }, `type ${quote(t)}`);
    }
    case "press": {
      if (ref) { const e = el(+ref[1]); if (!e) return bad(`no element #${ref[1]} in this turn's table`); return ok("el_press", { el: +ref[1], element: e, table: ctx.table!.table }, `press #${ref[1]}`); }
      const keys = parseCombo(rest.replace(/\s+/g, "")); if (!keys) return bad("unknown key"); return ok("press", { keys }, `press ${keys.join("+")}`);
    }
    case "focus": { if (!ref) return bad("focus needs #N"); const e = el(+ref[1]); if (!e) return bad(`no element #${ref[1]} in this turn's table`); return ok("el_focus", { el: +ref[1], element: e, table: ctx.table!.table }, `focus #${ref[1]}`); }
    case "hold": case "release": {
      const w = rest.toLowerCase().split(/\s+/).filter(Boolean);
      if (verb === "release" && w[0] === "all") return ok("release", { key: "all" }, "release all");
      if (w[0] === "mouse") { const b = w[1] ?? "left"; if (!["left", "right", "middle"].includes(b)) return bad("bad button"); return ok(verb, { key: "mouse", button: b }, `${verb} mouse${b !== "left" ? " " + b : ""}`); }
      const k = parseCombo(w[0] ?? ""); if (!k || k.length !== 1) return bad("unknown key"); return ok(verb, { key: k[0], modifier: MODS.has(k[0]) }, `${verb} ${k[0]}`);
    }
    case "wait": { const a = nums(1); if (!a || a[0] < 0) return bad("bad number"); const ms = Math.min(a[0], MAX_WAIT); return ok("wait", { ms }, `wait ${ms}`); }
    case "inspect": case "copy": { const a = nums(4); if (!a || a[2] < 8 || a[3] < 8) return bad("bad region"); if (!inFrame(a[0], a[1])) return bad("outside the screenshot"); return ok(verb, { x: a[0], y: a[1], w: a[2], h: a[3] }, `${verb} ${a.join(" ")}`); }
    case "say": case "done": case "note": case "expect": case "expect_gone": { const t = str(rest); if (t === null) return bad("text must be quoted"); return ok(verb, { text: t }, `${verb} ${quote(t)}`); }
    case "open": { const t = str(rest); if (t === null || !t.trim() || t.length > 200) return bad("open needs a quoted name"); return ok("open", { text: t }, `open ${quote(t)}`); }
    case "task": { const w = /^(add|activate|done)\s+(.*)$/s.exec(rest); if (!w) return bad("bad task command"); return ok("task", { op: w[1], arg: w[2] }, `task ${w[1]} ${w[2]}`); }
    case "point": {
      if (ref) { const e = el(+ref[1]); if (!e) return bad(`no element #${ref[1]} in this turn's table`); return ok("el_point", { el: +ref[1], element: e, table: ctx.table!.table, label: str(ref[2]) ?? "" }, `point #${ref[1]}${ref[2] ? " " + ref[2] : ""}`); }
      const p = /^(-?\d+)[\s,]+(-?\d+)\s*(.*)$/s.exec(rest); if (!p) return bad("point needs X Y"); if (!inFrame(+p[1], +p[2])) return bad("outside the screenshot");
      return ok("point_at", { x: +p[1], y: +p[2], label: str(p[3]) ?? "" }, `point ${p[1]} ${p[2]}${p[3] ? " " + p[3] : ""}`);
    }
    default: // drawing verbs: shown on the overlay, never act; the client parses the options
      return ok(verb, { x: 0, y: 0 }, `${verb}${rest ? " " + rest : ""}`);
  }
}

/** Splits a stream of text deltas into complete lines. */
export class LineSplitter {
  private buf = "";
  push(chunk: string): string[] { this.buf += chunk; const parts = this.buf.split("\n"); this.buf = parts.pop() ?? ""; return parts; }
  flush(): string[] { const r = this.buf.trim() ? [this.buf] : []; this.buf = ""; return r; }
}
