// The `act` runner: ONE call = app + named steps. It finds or opens the app, resolves each control by name (re-reading when the UI changed),
// sends every action through Computer.call (so the gate sees all of them) and returns what changed on screen.
import { gooseResolve, type GooseResolveResult } from "./goose.js";
import { type Computer } from "./computer.js";
import { SECURE_REFUSAL } from "./gate.js";

export interface ActStep {
  do: "click" | "type" | "set" | "key" | "hotkey" | "menu" | "scroll" | "wait";
  target?: string;
  role?: string;
  element_index?: number;
  text?: string;
  value?: string;
  key?: string;
  modifiers?: string[];
  keys?: string[];
  path?: string[];
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  ms?: number;
  foreground?: boolean;
}

const parseFirstPid = (listOut: string, ident: string): number => {
  const want = ident.toLowerCase().replace(/\.exe$/i, "");
  for (const line of listOut.split("\n")) {
    const clean = line.toLowerCase().replace(/\.exe(?= pid=)/, "");
    if (clean.startsWith(want + " pid=")) {
      const m = /pid=(\d+)/.exec(line);
      if (m) return Number(m[1]);
    }
  }
  return 0;
};

const BROWSER_APP = /msedge|microsoft edge|\bedge\b|chrome|chromium|firefox|brave|safari|opera|vivaldi|\barc\b/i;
/** A browser window whose page content is not in the tree yet: no Document/WebArea, or fewer than 5 controls outside the chrome (tabs, title bar, toolbar). */
export const coldPage = (text: string): boolean => {
  const roles = text.split("\n").flatMap(l => { const m = /^\[\d+\] (\S+)/.exec(l); return m ? [m[1]] : []; });
  const outside = roles.filter(r => !/^(TabItem|Tab|TitleBar|Window|MenuItem|MenuBar|ToolBar|Toolbar|Pane)$/.test(r)).length;
  return !roles.some(r => /^(Document|WebArea)$/.test(r)) || outside < 5;
};
const INPUT_ROLE = /^(Edit|PasswordEdit|TextField|TextArea|SecureTextField|SearchField|ComboBox|Document)\b/;
const ACT_ROLE = /^(Button|Edit|PasswordEdit|TextField|TextArea|SecureTextField|SearchField|ComboBox|CheckBox|RadioButton|Link|Hyperlink|MenuItem|TabItem|Tab|ListItem|TreeItem|PopUpButton|MenuButton|Slider|Switch|SplitButton|DataItem)\b/;
/** case, whitespace and punctuation do not matter: "Send ", "SEND!" and "send" are the same words */
export const normText = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}\p{M}\u200C\u200D]+/gu, " ").trim(); // a word = letters, digits, Bengali combining marks, joiners
/** How well a label (already normalized) fits a target: the whole label, the whole phrase inside it, or EVERY target word in it, always on WORD
 *  boundaries ("ok" is not in "ok1", "bookmark" or "okay"). Loose overlap is no match. */
const fit = (hay: string, t: string): number => {
  if (!hay || !t) return 0;
  if (hay === t) return 1000;
  if (hay.startsWith(t + " ")) return 720;
  if (` ${hay} `.includes(` ${t} `)) return 600;
  const words = new Set(hay.split(" "));
  return t.split(" ").every(w => words.has(w)) ? 400 : 0;
};
/** No (working) Goose helper: find the control in the window text the model would read, `[N] Role "label"`.
 *  For type/set (`input`) an input field beats a static label with the same text. Equal best matches are an error listing the candidates. */
export const tsResolve = (text: string, target: string, role = "", input = false): GooseResolveResult => {
  const t = normText(target), r = role.toLowerCase();
  const hits: { score: number; el: { element_index: number; role: string; label: string } }[] = [];
  for (const line of text.split("\n")) {
    const m = /^\[(\d+)\] (\S+(?: \(\S+\))?)(?: "([^"]*)")?(?: value="([^"]*)")?/.exec(line);
    if (!m || (r && !m[2].toLowerCase().includes(r))) continue;
    const label = m[3] ?? "";
    let sc = t ? Math.max(fit(normText(label), t), Math.floor(fit(normText(m[4] ?? ""), t) * 0.8)) : 500; // role-only: any control of that role
    if (!sc) continue;
    if (!ACT_ROLE.test(m[2]) && !m[2].startsWith("Button (")) sc -= 200;
    if (input && INPUT_ROLE.test(m[2])) sc += 400;
    hits.push({ score: sc, el: { element_index: Number(m[1]), role: m[2], label } });
  }
  if (!hits.length) return { ok: false, error: "not found" };
  const best = Math.max(...hits.map(h => h.score)), top = hits.filter(h => h.score === best);
  if (top.length > 1) return { ok: false, error: "ambiguous", candidates: top.slice(0, 5).map(h => h.el) };
  return { ok: true, ...top[0].el };
};

/** The main window of a `list_windows`/`launch_app` text (`window_id=N "title" WxH`): not a popup host, tooltip or zero-size window; the largest wins. */
export const pickWindow = (out: string): number => {
  let best = 0, bestArea = -1, firstAny = 0, firstNonPopup = 0;
  for (const m of out.matchAll(/window_id=(\d+) "(.*?)"(?: (\d+)x(\d+))?(?=,|\n|$)/g)) {
    const id = Number(m[1]);
    firstAny ||= id;
    const sized = m[3] !== undefined, area = sized ? Number(m[3]) * Number(m[4]) : 1;
    if (sized && area === 0) continue;
    if (/^(popuphost|xaml_windowedpopupclass|#32768)$/i.test(m[2]) || /tooltip/i.test(m[2])) continue;
    firstNonPopup ||= id;
    if (area > bestArea) { best = id; bestArea = area; }
  }
  return best || firstNonPopup || firstAny;
};

/** What really changed between two window texts. Controls are compared by identity (role + label + value) as a multiset, ignoring their numbers:
 *  added / removed / value-changed ones are listed under their NEW numbers; a pure renumbering is not a change (but is said).
 *  null = nothing changed at all, or too much changed to be worth a diff. */
export const lineDiff = (before: string, after: string): string | null => {
  type E = { n: number; line: string; id: string; key: string };
  const parse = (t: string): E[] => t.split("\n").flatMap(l => {
    const m = /^\[(\d+)\] (.*)$/.exec(l); if (!m) return [];
    const v = /^(.*?)( value="(.*)")?( \(disabled\))?$/.exec(m[2])!;
    return [{ n: Number(m[1]), line: l, id: m[2], key: v[1] + (v[4] ?? "") }];
  });
  const b = parse(before), a = parse(after);
  const pool = new Map<string, E[]>();
  for (const e of b) (pool.get(e.id) ?? pool.set(e.id, []).get(e.id)!).push(e);
  let moved = 0; const add: E[] = [];
  for (const e of a) { const hit = pool.get(e.id)?.shift(); if (hit) { if (hit.n !== e.n) moved++; } else add.push(e); }
  const del = [...pool.values()].flat();
  const changed = add.filter(e => { const i = del.findIndex(d => d.key === e.key); if (i < 0) return false; del.splice(i, 1); return true; });
  const fresh = add.filter(e => !changed.includes(e));
  const n = fresh.length + del.length + changed.length;
  const hint = moved ? `(${moved} other control${moved > 1 ? "s" : ""} only changed number: re-read with get_window_state before using an element_index)` : "";
  if (!n) return moved ? `no visible change\n${hint}` : null;
  if (n > 12 && n * 10 > a.length * 6) return null;
  return `changed (+${fresh.length} -${del.length} ~${changed.length}):\n${[...fresh.map(e => `+ ${e.line}`), ...del.map(e => `- ${e.line}`), ...changed.map(e => `~ ${e.line}`)].join("\n")}${hint ? `\n${hint}` : ""}`;
};

/** A password/secure field in the window text whose name the target names (either contains the other). */
const secureNamed = (text: string, target: string): { idx: number; label: string } | null => {
  const t = target.trim().toLowerCase();
  if (!t) return null;
  for (const line of text.split("\n")) {
    const m = /^\[(\d+)\] (\S+)(?: "([^"]*)")?/.exec(line);
    const label = (m?.[3] ?? "").toLowerCase();
    if (!m || !label) continue;
    const secure = /Password|Secure/i.test(m[2]) || (INPUT_ROLE.test(m[2]) && /password|passcode|pin code/.test(label));
    if (secure && (label.includes(t) || t.includes(label))) return { idx: Number(m[1]), label: m[3]! };
  }
  return null;
};

/**
 * Single-call semantic computer-use runner: finds/launches the app, compacts state,
 * resolves each target by name (re-reading on UI change automatically), runs every action through
 * `c.call` (so the gate sees every action), and returns a compact state diff.
 */
export async function runAct(
  c: Pick<Computer, "call">,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<string> {
  const appIdent = String(args.app ?? "").trim();
  const steps = Array.isArray(args.steps) ? (args.steps.slice(0, 20) as ActStep[]) : [];
  if (!appIdent) return "Error: app is required";
  if (!steps.length) return "Error: steps must be a non-empty list";

  // 1. Find running app or launch it
  const appsOut = await c.call("list_apps", {});
  if (appsOut.startsWith("Error:")) return appsOut;
  let pid = parseFirstPid(appsOut, appIdent);
  let windowId = 0;

  if (!pid) {
    const launchArgs = appIdent.includes(".") && !/\.exe$/i.test(appIdent)
      ? { bundle_id: appIdent }
      : { name: appIdent };
    const launched = await c.call("launch_app", launchArgs);
    if (launched.startsWith("Error:")) return launched;
    const pm = /pid=(\d+)/.exec(launched);
    if (!pm) return `Error: could not launch ${appIdent}: ${launched}`;
    pid = Number(pm[1]);
    windowId = pickWindow(launched);
  }

  // 2. Resolve active window
  if (!windowId) {
    const wins = await c.call("list_windows", { pid });
    if (wins.startsWith("Error:")) return wins;
    windowId = pickWindow(wins);
    if (!windowId) return `Error: no visible window for ${appIdent} (pid=${pid})`;
  }

  // 3. Initial state read (populates both security gate state and Goose cache)
  let stateText = await c.call("get_window_state", { pid, window_id: windowId });
  if (stateText.startsWith("Error:")) return stateText;

  const logLines: string[] = [];
  let acted = false;
  const baseText = stateText, baseWin = windowId; // "what changed" is measured against the window before the first step
  let stale = false; // an action ran since stateText was read: its numbers (and the Goose cache) may be out of date

  const refreshState = async (): Promise<string | null> => {
    const wins = await c.call("list_windows", { pid });
    if (!wins.startsWith("Error:")) {
      const w = pickWindow(wins);
      if (w) windowId = w;
    }
    const s = await c.call("get_window_state", { pid, window_id: windowId });
    if (s.startsWith("Error:")) return s;
    stateText = s;
    return null;
  };

  const browser = BROWSER_APP.test(appIdent);
  let warmed = false;
  /** browser chrome, not page content: a tab, the title bar / window title, the address bar */
  const chromeHit = (step: ActStep, r: GooseResolveResult | null): boolean => !!r?.ok && browser && !!step.target && normText(r.label ?? "") !== normText(String(step.target))
    && (/^(TabItem|Tab|TitleBar|Window)\b/.test(r.role ?? "") || (/^Edit\b/.test(r.role ?? "") && /address|search|omnibox|url/i.test(r.label ?? "")));
  const resolveTarget = async (step: ActStep): Promise<{ idx?: number; label?: string; error?: string; secure?: boolean }> => {
    if (step.element_index !== undefined) return { idx: Number(step.element_index) };
    if (!step.target && !step.role) return {};
    const input = step.do === "type" || step.do === "set";
    if (stale) { // the previous step may have opened a tab/sheet or moved the controls: read the window again before choosing
      const err = await refreshState();
      if (err) return { error: err };
      stale = false;
    }
    if (browser && !warmed) { // a just-opened page exposes only the browser chrome at first: wait for the content, up to 3 re-reads
      warmed = true;
      for (let i = 0; i < 3 && coldPage(stateText); i++) {
        await Bun.sleep(300);
        const before = stateText;
        if (await refreshState() || stateText === before) break; // unchanged twice = a really small page
      }
    }
    const tie = (r: GooseResolveResult | null) => r?.error === "ambiguous"
      ? { error: `"${step.target ?? step.role}" matches several controls in ${appIdent}: ${(r.candidates ?? []).slice(0, 5).map(c => `[${c.element_index}] ${c.role} "${c.label}"`).join(", ")}. Pass element_index to pick one` } : null;
    const attempt = async (): Promise<GooseResolveResult> => {
      const g = await gooseResolve(`${pid}:${windowId}`, String(step.target ?? ""), String(step.role ?? ""), input);
      if (g?.ok || g?.error === "ambiguous") return g;
      return tsResolve(stateText, String(step.target ?? ""), String(step.role ?? ""), input);
    };
    // a tie among browser chrome only (tab title, window title, address bar) is no tie: the page has nothing by that name
    const onlyChrome = (r: GooseResolveResult) => r.error === "ambiguous" && !!r.candidates?.length && r.candidates.every(c => chromeHit(step, { ok: true, role: c.role, label: c.label }));
    const miss: GooseResolveResult = { ok: false, error: "only browser chrome matches" };
    let res = await attempt();
    if (onlyChrome(res)) res = miss;
    if (tie(res)) return tie(res)!;
    if (!res.ok || chromeHit(step, res)) { // not there (or only browser chrome): the UI may have changed (new dialog/sheet/page), read once more
      const err = await refreshState();
      if (err) return { error: err };
      res = await attempt();
      if (onlyChrome(res) || chromeHit(step, res)) res = miss;
      if (tie(res)) return tie(res)!;
    }
    if (!res.ok || res.element_index === undefined) {
      return { error: `target "${step.target ?? step.role}" not found in ${appIdent}` };
    }
    return { idx: res.element_index, label: `[${res.element_index}] ${res.role ?? ""} "${res.label ?? ""}"`.trim(), secure: res.secure === true || /Password|Secure/i.test(res.role ?? "") };
  };

  // 4. Execute steps sequentially (every action goes through Computer.call -> Gate)
  for (let i = 0; i < steps.length; i++) {
    if (signal?.aborted) {
      logLines.push(`#${i + 1} ${steps[i].do}: stopped`);
      break;
    }
    const s = steps[i];
    const op = s?.do;
    let out = "";
    let desc = String(op);

    if (op === "wait") {
      out = await c.call("wait", { ms: s.ms ?? 300 });
    } else if (op === "hotkey") {
      desc = `hotkey(${JSON.stringify(s.keys ?? [])})`;
      out = await c.call("hotkey", { pid, keys: s.keys ?? [], ...(s.foreground ? { foreground: true } : {}) });
      acted = true; stale = true;
    } else if (op === "key") {
      desc = `key(${s.key ?? ""})`;
      out = await c.call("press_key", { pid, window_id: windowId, key: s.key ?? "", ...(s.modifiers ? { modifiers: s.modifiers } : {}), ...(s.foreground ? { foreground: true } : {}) });
      acted = true; stale = true;
    } else if (op === "menu") {
      desc = `menu(${(s.path ?? []).join(" > ")})`;
      out = await c.call("invoke_menu", { pid, window_id: windowId, path: s.path ?? [] });
      acted = true; stale = true;
    } else if (op === "scroll") {
      desc = `scroll(${s.direction ?? "down"})`;
      out = await c.call("scroll", { pid, window_id: windowId, direction: s.direction ?? "down", ...(s.amount !== undefined ? { amount: s.amount } : {}) });
      acted = true; stale = true;
    } else if (op === "click" || op === "type" || op === "set") {
      const resolved = await resolveTarget(s);
      // a typing step that names a password field is refused even if the target landed elsewhere (a label next to it)
      // (the action itself is then sent AT that field, so the gate answers with its own bilingual refusal)
      if (!resolved.error && s.target && op !== "click") {
        const sec = secureNamed(stateText, String(s.target));
        if (sec) { resolved.idx = sec.idx; resolved.label = `[${sec.idx}] "${sec.label}"`; resolved.secure = true; }
      }
      if (!resolved.error && resolved.secure && op !== "click") resolved.error = SECURE_REFUSAL; // refuse here too, before any driver call
      if (resolved.error) {
        logLines.push(`#${i + 1} ${op}: Error: ${resolved.error}`);
        for (let k = i + 1; k < steps.length; k++) {
          logLines.push(`#${k + 1} ${steps[k]?.do}: Not executed: an earlier computer action in this turn failed.`);
        }
        return `Error: act ${appIdent} (pid=${pid}, window=${windowId}) failed at step ${i + 1}/${steps.length}\n${logLines.join("\n")}\n\nCurrent window:\n${stateText}`;
      }
      const targetTag = resolved.label ? ` -> ${resolved.label}` : "";
      if (op === "click") {
        desc = `click(${s.target ?? s.element_index ?? ""}${targetTag})`;
        out = await c.call("click", { pid, window_id: windowId, ...(resolved.idx !== undefined ? { element_index: resolved.idx } : {}), ...(s.foreground ? { foreground: true } : {}) });
      } else if (op === "type") {
        desc = `type("${String(s.text ?? "").slice(0, 40)}"${targetTag})`;
        out = await c.call("type_text", { pid, window_id: windowId, text: String(s.text ?? ""), ...(resolved.idx !== undefined ? { element_index: resolved.idx } : {}), ...(s.foreground ? { foreground: true } : {}) });
      } else {
        desc = `set("${String(s.value ?? "").slice(0, 40)}"${targetTag})`;
        out = await c.call("set_value", { pid, window_id: windowId, value: String(s.value ?? ""), ...(resolved.idx !== undefined ? { element_index: resolved.idx } : {}), ...(s.foreground ? { foreground: true } : {}) });
      }
      acted = true; stale = true;
    } else {
      out = `Error: unknown act step '${String(op)}'`;
    }

    if (out.startsWith("Error:")) {
      logLines.push(`#${i + 1} ${desc}: ${out}`);
      for (let k = i + 1; k < steps.length; k++) {
        logLines.push(`#${k + 1} ${steps[k]?.do}: Not executed: an earlier computer action in this turn failed.`);
      }
      return `Error: act ${appIdent} (pid=${pid}, window=${windowId}) failed at step ${i + 1}/${steps.length}\n${logLines.join("\n")}`;
    }
    logLines.push(`#${i + 1} ${desc}: ok`);
  }

  // 5. What changed on screen, against the window before step 1 (full text only when nothing changed or too much did)
  let tail = "";
  if (acted) {
    if (!(await refreshState())) {
      if (windowId !== baseWin) tail = `\n(window changed: now window ${windowId})\n${stateText}`;
      else tail = `\n${lineDiff(baseText, stateText) ?? `(no change detected, or most of it changed; the window now)\n${stateText}`}`;
    }
  }

  return `act ${appIdent} (pid=${pid}, window=${windowId}): ${logLines.length}/${steps.length} steps ok\n${logLines.join("\n")}${tail}`;
}
