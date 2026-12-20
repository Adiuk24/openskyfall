// Driver + gate + readable window text. `Computer.call` is the one door the act runner, the MCP server and the CLI all use.
import type { Driver } from "./driver.js";
import { Gate, hardRefusal, isSecureField, type Confirm } from "./gate.js";
import { lineDiff } from "./act.js";
import { gooseCompactOrDiff } from "./goose.js";

const ACTIONS = new Set(["click", "type_text", "set_value", "press_key", "hotkey", "invoke_menu", "scroll"]);
const INTERACTIVE = /^(Button|TextField|TextArea|CheckBox|RadioButton|PopUpButton|MenuButton|ComboBox|Slider|Link|Tab|TabGroup|Switch|DisclosureTriangle|SecureTextField|SearchField|Stepper|Edit|PasswordEdit|Document|Hyperlink|TabItem|ListItem|TreeItem|MenuItem|SplitButton|Spinner|DataItem)$/;
const ADMIN_PROMPT = /enter (your )?(admin|administrator|password)|wants to make changes|type your password|touch id or (enter|use)|administrator name/i;
const TEXT_MAX = 500;

export const cap = (s: unknown, n = 240) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= n) return t;
  let k = n; // never cut inside a surrogate pair, before a combining mark (Bangla vowel sign) or right after a hasanta/joiner
  while (k > 0 && (/[\p{M}‌‍\uDC00-\uDFFF]/u.test(t[k]) || /[্‌‍]/.test(t[k - 1]))) k--;
  return t.slice(0, k) + "…";
};
const parse = (text: string): any => { try { return JSON.parse(text); } catch { return null; } };
const winLines = (ws: any[]) => ws.map(w => `window_id=${w.window_id} "${cap(w.title, 60)}"${w.bounds?.width !== undefined ? ` ${Math.round(w.bounds.width)}x${Math.round(w.bounds.height)}` : ""}`);

export interface El { role: string; label: string; secure: boolean }
export interface WindowInfo { els: Map<number, El>; admin: boolean; hasSecure: boolean }

/** The driver's JSON tree as `[N] Role "label" value="..."` lines (the TS fallback; the Goose helper makes the same text faster). */
export function compactState(j: any): { text: string; info: WindowInfo } {
  const els = new Map<number, El>(), labels = new Map<number, string>(), lines: string[] = [];
  let admin = false, hasSecure = false;
  for (const e of j.elements ?? []) {
    const role = String(e.role ?? "").replace(/^AX/, "");
    const label = cap(e.label, TEXT_MAX), value = e.value !== undefined ? cap(e.value, TEXT_MAX) : "";
    const secure = isSecureField(String(e.role ?? ""), String(e.label ?? ""));
    hasSecure ||= secure; admin ||= ADMIN_PROMPT.test(`${e.label ?? ""} ${e.value ?? ""}`);
    labels.set(e.element_index, label);
    els.set(e.element_index, { role, label: `${e.label ?? ""} ${e.value ?? ""}`.slice(0, 200), secure });
    if (/^AX(Menu|Ruler)/.test(e.role)) continue;
    const interactive = INTERACTIVE.test(role), pressable = !interactive && Array.isArray(e.actions) && (e.actions.includes("AXPress") || e.actions.includes("invoke"));
    if (!label && !value && !interactive && !pressable) continue; // empty group/web wrappers
    if (!interactive && !pressable && !value && label === labels.get(e.parent_index)) continue; // text that only repeats its parent
    lines.push(`[${e.element_index}] ${pressable ? `Button (${role})` : role}${label ? ` "${label}"` : ""}${value && value !== label ? ` value="${value}"` : ""}${e.enabled === false ? " (disabled)" : ""}`);
  }
  return { text: `window ${j.window_id} of ${j.app_name} (pid ${j.pid}) "${cap(j.window_title, 80)}" — ${lines.length} of ${j.element_count} elements${j.truncated ? " (truncated)" : ""}\n${lines.join("\n")}`, info: { els, admin: admin && hasSecure, hasSecure } };
}

export class Computer {
  readonly gate: Gate;
  private apps = new Map<number, string>();
  private wins = new Map<string, WindowInfo>();
  private seen = new Set<string>(); // windows the Goose helper has a full read of (a diff needs one)
  private lastText = new Map<string, string>();
  constructor(readonly driver: Driver, confirm?: Confirm) { this.gate = new Gate(confirm); }

  private async appOf(pid: number): Promise<string> {
    if (!this.apps.has(pid)) await this.call("list_apps", {});
    return this.apps.get(pid) ?? `pid ${pid}`;
  }

  async call(name: string, args: Record<string, unknown>): Promise<string> {
    if (name === "wait") { await Bun.sleep(Math.min(Number(args.ms) || 300, 10_000)); return "ok"; }
    if (name === "list_apps") {
      const out = await this.driver.call(name, args), j = parse(out);
      if (!j?.apps) return out;
      this.apps.clear();
      for (const a of j.apps) this.apps.set(a.pid, String(a.name));
      return j.apps.filter((a: any) => a.running !== false).map((a: any) => `${a.name} pid=${a.pid}`).join("\n");
    }
    const launch = name === "launch_app";
    const pid = Number(args.pid) || 0;
    const app = launch ? String(args.name ?? args.bundle_id ?? "") : await this.appOf(pid);
    const key = `${pid}:${args.window_id}`, w = this.wins.get(key), el = w?.els.get(Number(args.element_index));
    if (w?.admin && ACTIONS.has(name)) return "Error: refused: this window asks for an administrator password; the user must handle it themselves";
    const hasIdx = args.element_index !== undefined;
    const denied = await this.gate.check({
      tool: name, app, label: hasIdx ? el?.label : undefined, role: hasIdx ? el?.role : undefined, path: Array.isArray(args.path) ? args.path.map(String) : undefined,
      windowHasSecure: !hasIdx && (w?.hasSecure ?? false),
    });
    if (denied) return denied;
    if (name === "list_windows") {
      const out = await this.driver.call(name, args), j = parse(out);
      return j?.windows ? winLines(j.windows.filter((x: any) => x.is_on_screen !== false)).join("\n") : out;
    }
    if (launch) {
      const out = await this.driver.call(name, args), j = parse(out);
      if (!j) return out;
      if (j.pid) this.apps.set(j.pid, app);
      return `${app} pid=${j.pid}${j.windows ? "\n" + winLines(j.windows).join("\n") : ""}`;
    }
    if (name === "get_window_state") return this.windowState(args);
    return this.driver.call(name, args);
  }

  /** One window as text. diff:true returns only what changed since the last read of the same window. */
  private async windowState(args: Record<string, unknown>): Promise<string> {
    const out = await this.driver.call("get_window_state", { ...args, max_elements: 1200, max_depth: 64 });
    const j = parse(out);
    if (!j?.elements) return out;
    const h = hardRefusal(j.app_name, j.window_title);
    if (h) return `Error: ${h}`;
    const key = `${j.pid}:${j.window_id}`, { text: tsText, info } = compactState(j);
    this.wins.set(key, info);
    const query = typeof args.query === "string" ? args.query : "";
    const useDiff = args.diff === true && !query && this.seen.has(key);
    const g = await gooseCompactOrDiff(useDiff ? "diff" : "compact", j, { query, key });
    if (g) { if (this.seen.size >= 64) this.seen.clear(); this.seen.add(key); }
    let text = g?.text ?? tsText;
    if (!g && args.diff === true && !query) { // no helper: diff against the last text, in TS
      const prev = this.lastText.get(key);
      if (prev) text = lineDiff(prev, tsText) ?? tsText;
    }
    if (args.diff !== undefined) this.lastText.set(key, tsText); // only reads that asked for diffs move the baseline; act's own re-reads do not
    return text;
  }
}
