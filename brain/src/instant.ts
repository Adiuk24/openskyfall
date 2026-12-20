// Instant commands: a small grammar matched BEFORE any model call ("scroll down", "next tab", "পরের ট্যাব").
// English from Freefall (MIT, src/freefall/instant.py), Bangla added by us. A match becomes
// ordinary command lines that go through the same gate, mode checks and client acks as a model's lines.
// Anything that reads like a task ("open settings and turn on dark mode") returns null: the model gets it.
import { type Elem, type Table, MAX_SCROLL_STEP, elemNames, quote } from "./commands.ts";

export type Last = { dx: number; dy: number; at: number };
export type Instant = { kind: "open" | "scroll" | "press" | "type" | "repeat" | "pick" | "search"; en: string; bn: string; needsApp?: boolean; expectChange?: boolean; browserOnly?: boolean; lines: (w: number, h: number) => string[]; table?: Table; nth?: number; query?: string; pick?: NonNullable<ReturnType<typeof pickResult>> };
export type Ctx = { app?: string | null; platform?: string; last?: Last | null; now?: number };

const REPEAT_S = 15, NOTCH = 120, NOTCHES = 3, MAX_NOTCHES = 30, PAGE = 0.85, MAX_PAGES = 10, MAX_OPEN = 60;
const TASKY = /\b(and|then|in|into|on|onto|to|with|for|from|at|about|after|before|until|so|that|which|if)\b|[,;:!?]|(এবং|তারপর|জন্য|দিয়ে|থেকে|করে|খুলে)/i;
const ARTICLE = /^(a|an|the|my|some|this|that|new)\b/i;
const NOT_APP = /\b(results?|links?|first|second|third|fourth|fifth|last|\d+(st|nd|rd|th))\b|ফলাফল|লিংক|লিঙ্ক|প্রথম|দ্বিতীয়|তৃতীয়|চতুর্থ|শেষ/i; // a place on the screen, never an app or folder
const OPEN_NAME = /^[\p{L}\p{M}\p{N} '&+_.~\/-]+$/u;
const NUM: Record<string, number> = { a: 1, one: 1, two: 2, three: 3, four: 4, five: 5 };
const BROWSERS = /^(chrome|msedge|edge|arc|orion|zen( browser)?|duckduckgo|librewolf|waterfox|floorp|vivaldi|sigmaos|dia|comet|thorium|yandex|(naver )?whale|epiphany|gnome web|konqueror|(google chrome|chromium|microsoft edge|mozilla firefox|firefox|safari|brave( browser)?|opera)( .*)?)$/;
const BROWSER_NAMES = /\b(microsoft edge|google chrome|mozilla firefox|brave browser|opera|vivaldi|safari|chromium)\b/i; // names that are never anything else, anywhere in an app name or window title
const BROWSER_TAIL = /(?:^|\s[-–—|]\s)(edge|chrome|firefox|brave|opera|arc|safari|vivaldi)(?:\s*\(.*\))?\s*$/i; // Windows passes the window title: "Start page - Personal - Microsoft Edge", "Docs - Brave"
const ZW = /[\u200B-\u200D\u2060\uFEFF]/g; // Edge puts a zero-width space in its window title ("Microsoft\u200B Edge")
export const isBrowser = (raw?: string | null) => { const app = raw?.replace(ZW, ""); return !!app && (BROWSERS.test(app.trim().toLowerCase().replace(/\.exe$/, "")) || BROWSER_NAMES.test(app) || BROWSER_TAIL.test(app.trim())); };

const SHORT: Record<string, string> = {
  find: "find|find (on|in) (this |the )?page|(open|show) (the )?find( bar)?|search (on )?(this|the) page|পেজে খোঁজো",
  back: "(go )?back|go back a page|পেছনে যাও|পিছনে যাও|ফিরে যাও",
  forward: "go forward|সামনে যাও",
  reload: "(reload|refresh)( (the|this) page)?|রিলোড( করো)?|রিফ্রেশ( করো)?",
  newTab: "(open )?(a )?new tab|নতুন ট্যাব( খোলো)?",
  undo: "undo( (that|it|this))?|আনডু( করো)?",
  nextTab: "((go|switch) to )?(the )?next tab|পরের ট্যাব( এ যাও)?",
  prevTab: "((go|switch) to )?(the )?(previous|prev) tab|আগের ট্যাব( এ যাও)?",
  zoomIn: "zoom in|জুম বাড়াও",
  zoomOut: "zoom out|জুম কমাও",
};
const SHORT_RX = new RegExp("^(?:" + Object.entries(SHORT).map(([k, v]) => `(?<${k}>${v})`).join("|") + ")$", "i");
const BROWSER_ONLY = new Set(["find", "back", "forward", "reload", "newTab"]);
const SCROLL = /^scroll\s+(up|down)(?:\s+(?:by\s+)?(\d{1,3})(?:\s+(?:times|notches|steps|lines))?|\s+(a\s+(?:little\s+)?bit|a\s+little|a\s+lot|more))?$/i;
const PAGE_SCROLL = /^(?:scroll|go|move)\s+(up|down)\s+(?:by\s+)?(?:(half)\s+(?:a\s+|of\s+a\s+)?|(a|one|two|three|four|five|\d{1,2})\s+(?:full\s+|whole\s+|entire\s+)?)(?:page|screen)s?$/i;
const PAGE_KEY = /^page\s+(up|down)$/i;
const BN_SCROLL = /^(?:(নিচে|উপরে|ওপরে)\s+(?:যাও|স্ক্রল(?:\s+করো)?)|স্ক্রল\s+করো|স্ক্রল\s+(ডাউন|আপ))$/;
const ANOTHER = /^(?:another|one\s+more|next)\s+(?:full\s+)?(?:page|screen)$/i;
const REPEAT = /^(again|once\s+more|one\s+more\s+time|keep\s+going|keep\s+scrolling|scroll\s+more|more|আবার)$|^((?:a\s+)?(?:little|tiny|bit|wee)(?:\s+bit)?\s+more|আরেকটু)$/i;
const POLITE = /^(?:please\s+|can you\s+|could you\s+|দয়া করে\s+)+/i;
const KEYWORD: Record<string, string> = { cmd: "cmd", command: "cmd", ctrl: "control", control: "control", alt: "option", option: "option", opt: "option", shift: "shift", enter: "return", return: "return", esc: "escape", escape: "escape", tab: "tab", space: "space", up: "up", down: "down", left: "left", right: "right", delete: "delete", backspace: "delete" };

/** One scroll line per MAX_STEP of travel: the Windows client rejects a single wheel move past its range. */
function splitScroll(w: number, h: number, dx: number, dy: number): string[] {
  const n = Math.max(1, Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)) / MAX_SCROLL_STEP)), out: string[] = [];
  for (let i = 0; i < n; i++) out.push(`scroll ${w >> 1} ${h >> 1} ${Math.round(dx * (i + 1) / n) - Math.round(dx * i / n)} ${Math.round(dy * (i + 1) / n) - Math.round(dy * i / n)}`);
  return out;
}
const r = (en: string, bn: string) => ({ en, bn });
const scrollI = (dir: 1 | -1, amount: { notches?: number; pages?: number }): Instant => ({ kind: "scroll", ...r(`Scrolled ${dir > 0 ? "down" : "up"}`, dir > 0 ? "নিচে স্ক্রল করেছি" : "উপরে স্ক্রল করেছি"), lines: (w, h) => splitScroll(w, h, 0, dir * (amount.pages ? Math.max(NOTCH, Math.round(amount.pages * h * PAGE)) : amount.notches! * NOTCH)) });
const press = (en: string, bn: string, ...keys: string[]): Instant => ({ kind: "press", ...r(en, bn), needsApp: true, lines: () => ["press " + keys.join("+")] });

const SEARCH_EN = /^(?:search(?:\s+the\s+(?:web|internet))?(?:\s+for)?|google|look\s+up)\s+(.{2,120})$/i;
const SEARCH_BN = /^(.{2,120}?)\s+(?:খোঁজো|খুঁজো|সার্চ\s+করো|গুগল\s+করো)$/;
const MULTI = /\b(and\s+then|then|and\s+(email|send|open|save|post|reply|click|type|write))\b|তারপর|এবং/i;
/** "search for X", "google X", "look up X", "X খোঁজো": the query, or null (a bare "search" or a second task in the same sentence goes to the model). */
function searchQuery(s: string): string | null {
  const m = SEARCH_EN.exec(s) ?? SEARCH_BN.exec(s); if (!m) return null;
  const x = m[1].trim().replace(/^["'“]|["'”]$/g, "");
  return !x || MULTI.test(x) || /^(this|the)\s+page\b/i.test(x) || /^[^\p{C}]+$/u.test(x) === false ? null : x;
}
export function matchInstant(text: string, ctx: Ctx = {}): Instant | null {
  if (typeof text !== "string" || text.includes("\n") || text.length > 220) return null;
  const mac = (ctx.platform ?? "macos") === "macos", mod = mac ? "cmd" : "control";
  let s = text.trim().replace(POLITE, "").replace(/[\s,]+(please|প্লিজ)[.!]*$/i, "").replace(/[ .!।]+$/, "").replace(/\s+/g, " ").trim();
  if (!s) return null;
  const low = s.toLowerCase();
  // Outside a browser only an explicit web search opens one ("search for X" in Notes may mean Notes' own search).
  const wq = !isBrowser(ctx.app) && /^(search\s+the\s+(web|internet)|google)\b/i.test(s) ? searchQuery(s) : null;
  if (wq) return { kind: "open", ...r(`Searched the web for “${wq}”`, `ওয়েবে “${wq}” খুঁজেছি`), lines: () => ["open " + quote("https://www.google.com/search?q=" + encodeURIComponent(wq))] };
  const q = isBrowser(ctx.app) ? searchQuery(s) : null;
  if (q) return { kind: "search", ...r(`Searched for “${q}”`, `“${q}” খুঁজেছি`), needsApp: true, query: q, // plain keyboard path: address bar, select all, type, Return
    lines: () => [`press ${mod}+l`, "wait 300", `press ${mod}+a`, "type " + quote(q), "press return"] };
  const o = /^open\s+(.+)$/i.exec(s) ?? /^(.+?)\s+খোলো$/.exec(s);
  if (o && !SHORT_RX.test(low)) {
    const name = o[1].replace(/^(the|my)\s+/i, "").replace(/\s(app|application)$/i, "").trim();
    if (!name || name.length > MAX_OPEN || name.split(" ").length > 4 || !OPEN_NAME.test(name) || ARTICLE.test(name) || TASKY.test(name) || NOT_APP.test(name) || /^(tab|window|it|this|that|up|new tab|a new tab)$/i.test(name)) return null;
    return { kind: "open", ...r(`Opened ${name}`, `${name} খুলেছি`), lines: () => ["open " + quote(name)] };
  }
  const sh = SHORT_RX.exec(low);
  if (sh?.groups) {
    const k = Object.keys(sh.groups).find(x => sh.groups![x] !== undefined)!;
    if (BROWSER_ONLY.has(k)) { if (!isBrowser(ctx.app)) return null; }
    const i: Instant | null = ({
      find: () => press("Opened find", "খোঁজার বার খুলেছি", mod, "f"),
      back: () => (mac ? press("Went back", "পেছনে গেছি", "cmd", "[") : press("Went back", "পেছনে গেছি", "option", "left")),
      forward: () => (mac ? press("Went forward", "সামনে গেছি", "cmd", "]") : press("Went forward", "সামনে গেছি", "option", "right")),
      reload: () => press("Reloaded", "রিলোড করেছি", mod, "r"),
      newTab: () => press("Opened a new tab", "নতুন ট্যাব খুলেছি", mod, "t"),
      undo: () => press("Undone", "আনডু করেছি", mod, "z"),
      nextTab: () => ({ ...press("Next tab", "পরের ট্যাবে গেছি", "control", "tab"), expectChange: true }),
      prevTab: () => ({ ...press("Previous tab", "আগের ট্যাবে গেছি", "control", "shift", "tab"), expectChange: true }),
      zoomIn: () => press("Zoomed in", "জুম বাড়িয়েছি", mod, "="),
      zoomOut: () => press("Zoomed out", "জুম কমিয়েছি", mod, "-"),
    } as Record<string, () => Instant>)[k]();
    return i;
  }
  let m = SCROLL.exec(low);
  if (m) {
    let n = NOTCHES;
    if (m[2]) { n = Number(m[2]); if (n < 1 || n > MAX_NOTCHES) return null; } else if (m[3]) n = m[3].includes("lot") ? 8 : m[3] === "more" ? NOTCHES : 1;
    return scrollI(m[1] === "down" ? 1 : -1, { notches: n });
  }
  if ((m = PAGE_SCROLL.exec(low))) {
    const n = m[2] ? 0.5 : (NUM[m[3]] ?? Number(m[3]));
    if (!m[2] && !(n >= 1 && n <= MAX_PAGES)) return null;
    return scrollI(m[1] === "down" ? 1 : -1, { pages: n });
  }
  if ((m = PAGE_KEY.exec(low))) return scrollI(m[1] === "down" ? 1 : -1, { pages: 1 });
  if ((m = BN_SCROLL.exec(s))) return scrollI(m[1] === "উপরে" || m[1] === "ওপরে" || m[2] === "আপ" ? -1 : 1, { notches: NOTCHES });
  const last = ctx.last && ctx.now !== undefined && ctx.now - ctx.last.at >= 0 && ctx.now - ctx.last.at <= REPEAT_S ? ctx.last : null;
  const rep = (k: number): Instant => ({ kind: "repeat", ...r("Scrolled again", "আবার স্ক্রল করেছি"), lines: (w, h) => { const f = (v: number) => (v ? Math.sign(v) * Math.max(40, Math.round(Math.abs(v) * k)) : 0); return splitScroll(w, h, f(last!.dx), f(last!.dy)); } });
  if (ANOTHER.test(low)) return last && (last.dx || last.dy) ? rep(1) : scrollI(1, { pages: 1 });
  if ((m = REPEAT.exec(low) ?? REPEAT.exec(s)) && last && (last.dx || last.dy)) return rep(m[2] || m[0] === "আরেকটু" ? 0.5 : 1);
  const v = /^(\S+)\s+(.+)$/.exec(s);
  if (v && v[1].toLowerCase() === "press") {
    const words = v[2].replace(/^the\s+/i, "").replace(/\s(keys?)$/i, "").replace(/\+/g, " ").split(" ").filter(Boolean);
    const keys = words.map(w => KEYWORD[w.toLowerCase()] ?? (w.length === 1 || /^f\d{1,2}$/i.test(w) ? w.toLowerCase() : ""));
    if (!keys.length || keys.length > 5 || keys.some(k => !k)) return null;
    if (!mac) keys.forEach((k, i) => { if (k === "cmd") keys[i] = "control"; });
    return press(`Pressed ${keys.join("+")}`, `${keys.join("+")} চেপেছি`, ...keys);
  }
  if (v && v[1].toLowerCase() === "type") {
    const q = /^(["'“])(.*)["'”]$/.exec(v[2].trim()), body = q ? q[2] : v[2];
    if (!q && (ARTICLE.test(body) || TASKY.test(body))) return null; // "type a reply to Anna" goes to the model; quote it to type it
    if (!body || body.length > 200 || !/^[^\p{C}]+$/u.test(body)) return null;
    return { kind: "type", ...r("Typed it", "লিখেছি"), needsApp: true, lines: () => ["type " + quote(body)] };
  }
  return null; // a named click goes to the model like any task
}
export const instantReply = (i: Instant, prompt: string) => (/[ঀ-৿]/.test(prompt) ? i.bn : i.en);

/** `type "x" in Email`, `type x into the Email field`, Bangla `ইমেইল এ "x" লেখো`: what to type and the field it names.
 *  Pure grammar; the caller decides whether the field exists (otherwise the model gets the request). */
export function parseTypeIn(text: string): { text: string; field: string } | null {
  if (typeof text !== "string" || text.includes("\n") || text.length > 220) return null;
  const s = text.trim().replace(POLITE, "").replace(/[\s,]+(please|প্লিজ)[.!]*$/i, "").replace(/[ .!।]+$/, "").replace(/\s+/g, " ").trim().replace(/[“”„]/g, '"');
  const tidy = (f: string) => f.replace(/^(the|my)\s+/i, "").replace(/\s+(field|box|input|bar)$/i, "").trim();
  let m = /^type\s+"(.+?)"\s+(?:in|into)\s+(.+)$/i.exec(s) ?? /^type\s+'(.+?)'\s+(?:in|into)\s+(.+)$/i.exec(s);
  if (!m) m = /^type\s+(.+)\s+(?:in|into)\s+(.+)$/i.exec(s); // greedy: the field is what follows the last " in "
  if (m) { const body = m[1].trim(), field = tidy(m[2]); return body && field && body.length <= 200 && field.length <= 60 ? { text: body, field } : null; }
  m = /^(.+?)\s+এ\s+["'](.+?)["']\s+(?:লেখো|লিখো)$/.exec(s);
  if (m) { const field = tidy(m[1]); return field && m[2].length <= 200 ? { text: m[2], field } : null; }
  return null;
}


// "open the second result": pick the Nth organic link of a search results page from the element table, no model call.
const ORD: Record<string, number> = { first: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3, fourth: 4, "4th": 4, fifth: 5, "5th": 5, last: -1, প্রথম: 1, দ্বিতীয়: 2, তৃতীয়: 3, চতুর্থ: 4, পঞ্চম: 5, শেষ: -1 };
const ORD_NAME: Record<number, [string, string]> = { 1: ["first", "প্রথম"], 2: ["second", "দ্বিতীয়"], 3: ["third", "তৃতীয়"], 4: ["fourth", "চতুর্থ"], 5: ["fifth", "পঞ্চম"], [-1]: ["last", "শেষ"] };
const NTH_EN = /^(?:open|click|press|tap|select|go to)\s+(?:on\s+)?(?:the\s+)?(first|second|third|fourth|fifth|last|[1-5](?:st|nd|rd|th))\s+(?:search\s+)?(?:result|link)$/i;
const NTH_BN = /^(প্রথম|দ্বিতীয়|তৃতীয়|চতুর্থ|পঞ্চম|শেষ)\s+(?:ফলাফল|লিংক|লিঙ্ক)(?:টি|টা)?(?:\s+(?:খোলো|খুলুন|ক্লিক করো))?$/;
export function parseNth(text: string): number | null {
  const s = text.trim().replace(POLITE, "").replace(/[\s,]+(please|প্লিজ)[.!]*$/i, "").replace(/[ .!।]+$/, "").replace(/\s+/g, " ");
  const m = NTH_EN.exec(s) ?? NTH_BN.exec(s);
  return m ? ORD[m[1].toLowerCase()] : null;
}
const ENGINE_RX = /\b(google|bing|duckduckgo|yahoo|brave|ecosia|yandex|baidu|startpage)\./i;
const TITLE_RX = /[-–|]\s*(google search|bing|duckduckgo|yahoo search|brave search|search)\s*$/i; // Safari's address bar shows only the query; the page title still names the engine
const SKIP = /skip to|sign in|accessibility|feedback|privacy|terms|settings|translate this page|cached|similar|more results|next page|people also|related searches|see more|show more/i;
const AD = /^\s*(ad|ads|sponsored)\b|\bsponsored\b|^\s*ad\s*[·•\-:]/i;
const WIDGET = /\d\s?°|^(hourly|10.?day|radar|precipitation|humidity|forecast)\b|^.{0,40}\b(10.?day|radar)\b.{0,15}$/i; // a weather widget chip, not a long result title that mentions "Hourly"
const METRIC = /\b(wind|humidity|precipitation|uv|sunrise|sunset|pressure|visibility|dew point|feels like|km\/h|mph|hpa)\b/i; // answer-card readings: "Wind 1 km/h Wind Speed 13 km/h"
const CHIPS = /^(all|images|news|videos|maps|shopping|books|flights|finance|web|more|tools|search|copilot|ai mode|forums|short videos)$/i;
const SUBLINK = /^(today|tomorrow|monthly|hourly|daily|weekly|more|read more|10.?day)\b/i; // deep links that belong to the result above
const BLOCK = /^(ai overview|ai mode|overview|sources|top stories|videos|short videos|things to know|people also ask|related searches|discussions and forums|forums)$/i; // answer boxes and carousels, never organic results
type Url = { host: string; path: string };
/** host plus path from "https://a.com/x/y", "a.com › x › y" (Google/Bing breadcrumbs, last part may be cut) or a bare host. */
export function urlIn(v?: string): Url | undefined {
  const m = /(?:https?:\/\/)?((?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+)((?:\s*›\s*[^\s›]+)+|\/[^\s]*)?/i.exec(v ?? ""); if (!m) return;
  return { host: m[1].replace(/^www\./i, "").toLowerCase(), path: (m[2] ?? "").split(/›|\//).map(x => x.trim()).filter(x => x && !/^(\.\.\.|…)$/.test(x)).join("/").toLowerCase() };
}
/** "Title Site Name https://site.com › x" (the client flattens the lines) -> "Title": cut at the address, then drop a trailing site name that spells the host. */
export function cleanTitle(label: string): string {
  const cut = /\s(?:https?:|www\.)|\s›|›/i.exec(label); if (!cut) return label;
  const host = (urlIn(label.slice(cut.index))?.host ?? "").replace(/\.[a-z.]+$/, "").replace(/[^a-z0-9]/g, ""), words = label.slice(0, cut.index).trim().split(" ");
  for (let k = Math.min(4, words.length - 1); k >= 1; k--) if (host && words.slice(-k).join("").toLowerCase().replace(/[^a-z0-9]/g, "") === host) return words.slice(0, -k).join(" ");
  return words.join(" ");
}
const urlOf = (e: Elem) => [e.value, e.help, e.label, e.title, e.id].map(urlIn).find(Boolean);
/** Bing keeps a result's address in a text line inside the site-name box above its title. */
const nearUrl = (all: [number, Elem][], e: Elem) => all.filter(([, x]) => /text/i.test(x.role) && x.y >= e.y - 70 && x.y <= e.y + e.h && x.x >= e.x - 10 && x.x <= e.x + e.w && /›|https?:\/\//.test(x.value ?? x.title ?? "")).sort((a, b) => Math.abs(a[1].y - e.y) - Math.abs(b[1].y - e.y)).map(([, x]) => urlIn(x.value ?? x.title))[0];
const barOf = (table: Table) => [...table.elements.values()].find(e => /address|search field|location/i.test(elemNames(e).join(" ")) && ENGINE_RX.test(e.value ?? ""));
const titledEngine = (table: Table) => [...table.elements.values()].map(e => TITLE_RX.exec(e.ancestor ?? "")).find(Boolean);
export function isResultsPage(table: Table): boolean { return !!barOf(table) || !!titledEngine(table) || [...table.elements.values()].filter(e => CHIPS.test(elemNames(e)[0] ?? "")).length >= 3; }
export type Cand = { el: number; label: string; host?: string; url?: string; y: number };
/** The organic result title links of a search results page, top to bottom (one per result), with `why` told the reason for every other link. */
export function resultCandidates(table: Table, why?: (line: string) => void): Cand[] | null {
  const all = [...table.elements.entries()].sort((a, b) => a[1].y - b[1].y || a[1].x - b[1].x), texts = (e: Elem) => elemNames(e).join(" ");
  if (!isResultsPage(table)) { why?.("not a results page: no search-engine address bar or page title, and fewer than 3 chips"); return null; }
  const engines = new Set<string>(), bar = barOf(table), eg = ENGINE_RX.exec(bar?.value ?? "") ?? ["", (titledEngine(table)?.[1] ?? "").split(" ")[0].toLowerCase()];
  if (eg[1] && !/^(search)?$/.test(eg[1])) engines.add(eg[1].toLowerCase()); else ["google", "bing", "duckduckgo"].forEach(x => engines.add(x));
  engines.add("msn"); // answer cards of Bing/Google point at MSN, never an organic result
  // Bing: a result is a site-name line (short, wide) with its title link directly below; links that are not under one are snippets, videos, widgets.
  const first = (e: Elem) => cleanTitle((e.title ?? e.label ?? "").split("\n")[0].replace(/\s+/g, " ").trim());
  const sites = all.filter(([, e]) => /link/i.test(e.role) && first(e).split(" ").length <= 2 && e.h >= 40 && e.w >= 300 && e.x < table.width / 3).map(([, e]) => e);
  const found: Cand[] = []; let inBlock = false;
  for (const [k, e] of all) {
    const label = first(e), t = texts(e), no = (r: string) => why?.(`#${k} ${label.slice(0, 50)} → ${r}`);
    if (!/link/i.test(e.role)) { if (BLOCK.test(label)) inBlock = true; else if (/heading/i.test(e.role) && label) inBlock = false; continue; } // a heading ends the box it opened
    const prev = found.at(-1);
    const bad = inBlock ? "inside an AI Overview / carousel block" : e.enabled === false ? "disabled" : !label ? "no label"
      : e.w < 120 ? `too small (${e.w} px wide)` : e.x > table.width * 0.5 ? `side column (x ${e.x} > ${Math.round(table.width * 0.5)})` : label.split(" ").length < 3 ? "label under 3 words" : CHIPS.test(label) ? "chip" : SKIP.test(t) ? "skip/utility link" : AD.test(t) ? "ad"
      : WIDGET.test(label) ? "weather widget" : (METRIC.test(label) && /\d/.test(label)) || /^[\d\s.,°%\/-]+$/.test(label) ? "answer-card reading" : /\?\s*$/.test(label) ? "question (People also ask)" : /people also ask|related searches/i.test(e.ancestor ?? "") ? "People also ask / related"
      : sites.length && !sites.some(s => Math.abs(s.y + s.h - e.y) <= 8 && Math.abs(s.x - e.x) <= 10) ? "not a result title (no site line right above it)"
      : prev && SUBLINK.test(label) && e.y - prev.y < 220 ? `sub-link of the result above (${prev.label.slice(0, 30)})`
      : prev && e.x >= (all.find(([n]) => n === prev.el)?.[1].x ?? 0) + 12 && e.y - prev.y < 220 ? "indented under the result above" : "";
    if (bad) { no(bad); continue; }
    const u = urlOf(e) ?? nearUrl(all, e);
    if (u && [...engines].some(x => u.host.split(".").includes(x))) { no(`search-engine or MSN host (${u.host})`); continue; }
    if (prev && (prev.label === label || (u && prev.host === u.host && prev.url === u.host + "/" + u.path))) { no("duplicate of the previous result"); continue; }
    why?.(`#${k} ${label.slice(0, 50)} → candidate ${found.length + 1} (${u?.host ?? "host unknown"})`);
    found.push({ el: k, label, host: u?.host, url: u ? u.host + "/" + u.path : undefined, y: e.y });
  }
  return found;
}
/** The Nth (or last, n = -1) organic result of a results page, or null when the table is not one or has fewer. */
export function pickResult(table: Table, n: number, why?: (line: string) => void): { el: number; label: string; host?: string; url?: string; count: number } | null {
  const c = resultCandidates(table, why), hit = c && (n < 0 ? c.at(-1) : c[n - 1]);
  return hit ? { el: hit.el, label: hit.label.slice(0, 60), host: hit.host, url: hit.url, count: c!.length } : null;
}
/** True when the address bar shows the page of the picked result (host, then the path up to its possibly cut last part); a sibling result on the same host is not a match. */
export function sameResult(bar: string, pick: { host?: string; url?: string }): boolean {
  const b = urlIn(bar.includes(".") || /^https?:/.test(bar) ? bar : ""); if (!pick.host) return true; if (!b) return false;
  if (b.host !== pick.host) return false;
  if (!b.path) return true; // a bar that shows only the site name proves the site, nothing more
  const want = (pick.url ?? "").slice(pick.host.length + 1).split("/").filter(Boolean); if (!want.length) return true;
  const have = b.path.split("/").filter(Boolean), last = want.at(-1)!;
  let at = 0; // the breadcrumb may hide parts ("a › … › d"): its kept parts must appear in order
  return want.slice(0, -1).every(w => { const j = have.indexOf(w, at); at = j + 1; return j >= 0; }) && have.slice(at).some(h => h.startsWith(last.replace(/[.…]+$/, "")));
}
export const addressOf = (table: Table) => [...table.elements.values()].find(e => /address|search field|location/i.test(elemNames(e).join(" ")) && e.value)?.value?.toLowerCase();
export const stillResults = (v: string) => ENGINE_RX.test(v) && /[?&](q|p|query|text)=|\/search/.test(v);
/** The window/page title of a table (every element carries it as its ancestor) names the picked result: its title, or its site. */
export function titleShows(table: Table, pick: { label: string; host?: string }): boolean {
  const want = pick.label.split("\n")[0].toLowerCase().slice(0, 25), root = (pick.host ?? "").split(".").slice(-2, -1)[0];
  return [...table.elements.values()].some(e => { const a = (e.ancestor ?? "").toLowerCase(); return !!a && !TITLE_RX.test(a) && (a.includes(want) || (!!root && root.length > 3 && a.replace(/[^a-z0-9]/g, "").includes(root))); });
}
export const nthPending = (n: number, table: Table): Instant => ({ kind: "pick", en: "", bn: "", needsApp: true, table, nth: n, lines: () => [] });
export const nthInstant = (n: number, table: Table, pick: { el: number; label: string }): Instant => {
  const [en, bn] = ORD_NAME[n];
  return { kind: "pick", en: `Opened the ${en} result: ${pick.label}`, bn: `${bn} ফলাফল খুলেছি: ${pick.label}`, needsApp: true, table, lines: () => [`press #${pick.el}`] };
};
