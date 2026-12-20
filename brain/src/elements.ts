// Accessibility element tables from the client (`ax.elements`). Only a client bound to one target app sends them.
import type { Elem, Table } from "./commands.ts";
const MAX = 150, MAX_WIRE = 300, TEXT = ["title", "label", "placeholder", "id", "value", "help", "ancestor", "dialog"] as const, LAYERS = ["menu", "popover", "sheet", "dialog"];
const int = (v: unknown): number | null => (Number.isInteger(v) && Math.abs(v as number) < 2 ** 31 ? (v as number) : null);
const clean = (v: unknown): string | null => (typeof v === "string" ? v.replace(/[\p{Cf}]/gu, "").replace(/[\p{Cc}\s]+/gu, " ").trim().slice(0, 200) || null : null);

export function parseTable(d: any): Table {
  const { table, frame_seq: seq, frame, elements: els } = d;
  if (typeof table !== "string" || !table || table.length > 64) throw new Error("invalid element table id");
  if (int(seq) === null || seq < 0) throw new Error("invalid element table frame_seq");
  if (!Array.isArray(frame) || frame.length !== 2 || frame.some((v: unknown) => int(v) === null || (v as number) <= 0)) throw new Error("invalid element table frame size");
  if (!Array.isArray(els) || els.length > MAX_WIRE) throw new Error("invalid or oversized element list");
  const [w, h] = frame as number[], out = new Map<number, Elem>();
  for (const e of els) {
    const n = int(e?.n), role = clean(e?.role), box = ["x", "y", "w", "h"].map(k => int(e?.[k]));
    if (n === null || n < 1 || !role || box.includes(null) || out.has(n)) throw new Error("invalid element");
    const [x, y, ew, eh] = box as number[];
    if (ew <= 0 || eh <= 0 || !(x + (ew >> 1) >= 0 && x + (ew >> 1) < w && y + (eh >> 1) >= 0 && y + (eh >> 1) < h)) continue; // not on the frame: the model cannot see it
    const el: Elem = { role: role.slice(0, 64), x, y, w: ew, h: eh };
    for (const k of TEXT) { const v = clean(e[k]); if (v) (el as any)[k] = v; }
    if (e.enabled === false) el.enabled = false;
    if (LAYERS.includes(e.layer)) el.layer = e.layer;
    out.set(n, el);
    if (out.size >= MAX) break;
  }
  return { table, frameSeq: seq, width: w, height: h, elements: out, truncated: d.truncated === true || (out.size >= MAX && els.length > out.size) };
}

export class ElementStore {
  latest: Table | null = null;
  private waiters: (() => void)[] = [];
  private wake() { this.waiters.splice(0).forEach(f => f()); }
  receive(d: any) {
    if (d.unchanged === true) { const t = this.latest; if (t && d.table === t.table && int(d.frame_seq) !== null && d.frame?.[0] === t.width && d.frame?.[1] === t.height) { t.frameSeq = Math.max(t.frameSeq, d.frame_seq); this.wake(); } return; }
    this.latest = parseTable(d); this.wake();
  }
  /** The newest table for this frame size, waiting (bounded) for one read at or after frame `seq`. */
  async forFrame(seq: number, w: number, h: number, timeoutMs = 300): Promise<Table | null> {
    const end = Date.now() + timeoutMs;
    while (this.latest && this.latest.frameSeq < seq && Date.now() < end) await new Promise<void>(r => { this.waiters.push(r); setTimeout(r, Math.max(1, end - Date.now())); });
    const t = this.latest;
    return t && t.width === w && t.height === h ? t : null;
  }
}
