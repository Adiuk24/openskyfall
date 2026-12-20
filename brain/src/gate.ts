// The brain's safety gate: allow / confirm / deny every command before it is sent.
// Rules are Freefall's (src/freefall/safety/gate.py) plus our own rules, without a
// model in the loop: nothing here waits on a network call. Reuses the secure-field and risky-word rules in core/.
import { isRisky, isSecureField } from "../../core/src/gate.ts";
import { type Cmd, type Elem, type Table, elemNames, elemRole, describeCmd, normKey } from "./commands.ts";

export type Verdict = { action: "allow" | "confirm" | "deny"; risk: number; reason: string };
export type GateCtx = { app?: string | null; focus?: { role?: string; title?: string; dialog?: string } | null; held?: Set<string>; table?: Table | null; platform?: string | null; confirmations?: boolean; mode?: string; deleteStreak?: number };

const EXTRA_RISKY = /\b(checkout|tweet|empty (the )?(trash|bin)|recycle bin|log ?out|sign ?out|unsubscribe)\b|ট্রাশ|ট্র্যাশ|রিসাইকেল/i;
const BACKOUT = /^(cancel|no|not now|back|close|dismiss|later|বাতিল|না|পরে)$/i;
const DELETEISH = /\b(delete|remove|erase|empty)\b|মুছ|ডিলিট/i;
const MESSAGE_APPS = /\b(mail|messages|whatsapp|telegram|slack|signal|outlook|discord|messenger|teams|gmail)\b/i;
const DENY_TEXT = /(rm\s+-[a-z]*r[a-z]*f|rm\s+-[a-z]*f[a-z]*r|\bsudo\b|\bmkfs\b|\bdd\s+if=|:\(\)\s*\{|\b(?:curl|wget)\b[^\n|]*\|\s*(?:ba|z|da|k)?sh\b|\bdiskutil\s+erase|csrutil\s+disable|\bformat\s+[a-z]:|\bdel\s+\/[sfq]|\bRemove-Item\b.*-Recurse)/i;
const SECURITY_WINDOW = /\b(consent(\.exe)?|user account control|windows security|logonui(\.exe)?|credentialuibroker(\.exe)?|securityagent|system (settings|preferences))\b/i;
const CARD = /\b(?:\d[ -]?){13,19}\b/;
const CLOSE = [["cmd", "q"], ["cmd", "w"]], WIN_CLOSE = [["option", "f4"], ["control", "f4"], ["control", "w"], ["control", "q"]];
const DELETE_COMBOS = [["cmd", "delete"]], WIN_DELETE = [["shift", "delete"]];
const SEND = [["cmd", "return"], ["cmd", "shift", "d"]], WIN_SEND = [["control", "return"], ["option", "s"]];
const has = (keys: Set<string>, combos: string[][]) => combos.some(c => c.every(k => keys.has(k)));
const riskyText = (t: string) => isRisky(t) || EXTRA_RISKY.test(t);

/** The smallest table element under a pixel. */
export function hit(t: Table | null | undefined, x: number, y: number): Elem | null {
  let best: Elem | null = null;
  for (const e of t?.elements.values() ?? []) if (x >= e.x && y >= e.y && x < e.x + e.w && y < e.y + e.h && (!best || e.w * e.h < best.w * best.h)) best = e;
  return best;
}

function elementVerdict(e: Elem, c: Cmd): Verdict | null {
  const names = elemNames(e), name = names.join(" ");
  if (c.verb === "el_type" && isSecureField(e.role, name)) return { action: "deny", risk: 1, reason: "that is a password, card or one-time-code field" };
  if (names.some(n => BACKOUT.test(n))) return null;
  const dialog = e.dialog ?? "";
  if (riskyText(name)) return { action: "confirm", risk: 0.8, reason: `target is ${elemRole(e)} "${name.slice(0, 60)}"` };
  if (c.verb !== "el_type" && dialog && riskyText(dialog) && /button|menu|link/i.test(e.role)) return { action: "confirm", risk: 0.7, reason: "a button in a dialog that asks about a risky step" };
  return null;
}

export function assess(c: Cmd, g: GateCtx = {}): Verdict {
  const win = (g.platform ?? "macos") !== "macos";
  const ok: Verdict = { action: "allow", risk: 0.1, reason: "low risk" };
  const hard = g.app && SECURITY_WINDOW.test(g.app);
  if (hard && ["click", "double", "drag", "type", "press", "hold", "el_press", "el_type", "el_focus"].includes(c.verb)) return { action: "deny", risk: 1, reason: "a security or password window is in front" };
  const keys = new Set([...(g.held ?? [])].map(normKey));
  if (c.verb === "type" || c.verb === "el_type") {
    const t: string = c.args.text;
    if (DENY_TEXT.test(t.replace(/\\\r?\n/g, " ").replace(/\$\{?IFS\}?/g, " "))) return { action: "deny", risk: 1, reason: "dangerous shell text" };
    if (CARD.test(t)) return { action: "deny", risk: 1, reason: "looks like a card number" };
    const f = g.focus;
    if (c.verb === "type" && f && isSecureField(f.role ?? "", f.title ?? "")) return { action: "deny", risk: 1, reason: "the focused field is a password, card or one-time-code field" };
    if (/[\n\r\u2028\u2029]/.test(t)) return { action: "confirm", risk: 0.7, reason: "multiline text presses Return" };
  }
  if (c.verb === "press" || c.verb === "hold") {
    const k = new Set<string>([...keys, ...(c.args.keys ?? [c.args.key])]);
    if (has(k, win ? WIN_CLOSE : CLOSE)) return { action: "confirm", risk: 0.9, reason: "quits or closes" };
    if (has(k, win ? WIN_DELETE : DELETE_COMBOS)) return { action: "confirm", risk: 0.9, reason: "deletes files" };
    if (has(k, win ? WIN_SEND : SEND)) return { action: "confirm", risk: 0.9, reason: "sends" };
    if (g.mode === "drive" && k.has("return")) return { action: "confirm", risk: 0.6, reason: "Return in Drive mode may submit or send" };
    if (k.has("return") || k.has("space")) {
      const f = g.focus;
      const names = [f?.title, f?.dialog].filter(Boolean).join(" ");
      if (names && riskyText(names)) return { action: "confirm", risk: 0.8, reason: `the focused element is risky: ${names.slice(0, 60)}` };
      if (k.has("return") && g.app && MESSAGE_APPS.test(g.app)) return { action: "confirm", risk: 0.6, reason: "Return may send in a messaging app" };
    }
    if (k.has("delete") && !k.has("cmd") && (g.deleteStreak ?? 0) >= 3) return { action: "confirm", risk: 0.7, reason: "many deletes in a row" };
  }
  if (c.verb === "click" || c.verb === "double" || c.verb === "drag") {
    const e = hit(g.table, c.args.x, c.args.y);
    if (e) { const v = elementVerdict(e, c); if (v) return v; }
    else if (g.mode === "drive" && !g.table?.elements.size) return { action: "confirm", risk: 0.6, reason: "a click by position with no element list to check it against" };
  }
  if (c.verb === "el_press" || c.verb === "el_type" || c.verb === "el_focus") { const v = elementVerdict(c.args.element, c); if (v) return v; }
  if (c.verb === "open" && SECURITY_WINDOW.test(c.args.text)) return { action: "deny", risk: 1, reason: "System Settings and security windows are off limits; open them yourself" };
  if (c.verb === "open" && /^(?!https?:|mailto:)[a-z][a-z0-9+.-]*:/i.test(c.args.text)) return { action: "deny", risk: 0.9, reason: "only http, https and mailto links open" };
  return ok;
}

/** With confirmations off a "confirm" becomes "allow", except quit/close, which always asks. */
export function finalize(v: Verdict, g: GateCtx): Verdict {
  return v.action === "confirm" && g.confirmations === false && v.reason !== "quits or closes" ? { ...v, action: "allow" } : v;
}
export { describeCmd };
