// Thin model providers: `vendor:model` -> a streaming text source. Plain HTTP + SSE, no SDKs.
// OpenAI-compatible (OpenAI, OpenRouter, DeepSeek, Vercel, Ollama, LM Studio, vLLM, any /v1 endpoint),
// Anthropic, Gemini, and a scripted `fake:` model for tests and the first-look demo.
export type Msg = { role: "system" | "user"; content: string };
export interface Provider { name: string; stream(msgs: Msg[], images: Uint8Array[], signal?: AbortSignal): AsyncIterable<string> }

export class MissingKey extends Error { constructor(public vendor: string, public env: string) { super(`No key for ${NAMES[vendor] ?? vendor}. Add it in Settings > Models, or set ${env}.`); } }
export class ProviderError extends Error {}
/** A model host answered with an HTTP error: `status` and the start of its `body` decide whether the route is broken, out of quota or busy. */
export class HttpError extends ProviderError { constructor(public status: number, public body: string) { super(`model request failed (${status}) ${body.slice(0, 160)}`); } }
/** Every free route failed for a reason that is not the user's network: shown as is; `bn` is the Bangla text for clients that can pick a language. */
export class FreeDownError extends ProviderError { bn = FREE_DOWN_BN; constructor() { super(FREE_DOWN_EN); } }
export const FREE_DOWN_EN = "The free AI services are down or out of quota right now. Add your own key (a free Gemini key works) in Settings > Models, or try again later.";
export const FREE_DOWN_BN = "ফ্রি এআই সার্ভিসগুলো এখন বন্ধ বা কোটা শেষ। সেটিংস > মডেলে আপনার নিজের কী (ফ্রি Gemini কী চলবে) যোগ করুন, অথবা পরে আবার চেষ্টা করুন।";
/** HTTP 413: the request was too big for that route; retry it smaller or move on. */
export class TooLargeError extends ProviderError {}
/** The machine has no route to the model (DNS, refused, unreachable), as opposed to a model that answered 429/5xx. */
export class OfflineError extends ProviderError { constructor() { super("No internet connection. Check Wi-Fi and try again."); } }

const NAMES: Record<string, string> = { openrouter: "OpenRouter", openai: "OpenAI", anthropic: "Anthropic", gemini: "Gemini", deepseek: "DeepSeek", vercel: "Vercel AI Gateway" };
export const KEY_ENVS: Record<string, string[]> = { openai: ["OPENAI_API_KEY"], anthropic: ["ANTHROPIC_API_KEY", "CLAUDE_API_KEY"], gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], openrouter: ["OPENROUTER_API_KEY"], deepseek: ["DEEPSEEK_API_KEY"], vercel: ["AI_GATEWAY_API_KEY"], "openai-compatible": ["OPENAI_COMPATIBLE_API_KEY"] };
export const BASE_URLS: Record<string, string> = { openai: "https://api.openai.com/v1", anthropic: "https://api.anthropic.com/v1", gemini: "https://generativelanguage.googleapis.com/v1beta", openrouter: "https://openrouter.ai/api/v1", deepseek: "https://api.deepseek.com", vercel: "https://ai-gateway.vercel.sh/v1", ollama: "http://localhost:11434/v1", lmstudio: "http://localhost:1234/v1", vllm: "http://localhost:8000/v1", "openai-compatible": "http://localhost:8000/v1" };
const KEYLESS = new Set(["fake", "ollama", "lmstudio", "vllm", "openai-compatible", "free", "local", "chatgpt", "codex", "whisper-local"]);
const OPENAI_STYLE = new Set(["openai", "openrouter", "deepseek", "vercel", "ollama", "lmstudio", "vllm", "openai-compatible"]);

export const splitSpec = (spec: string): [string, string] => { const i = spec.indexOf(":"); return i < 0 ? [spec.trim().toLowerCase(), ""] : [spec.slice(0, i).trim().toLowerCase(), spec.slice(i + 1).trim()]; };
export const isScripted = (spec: string) => splitSpec(spec)[0] === "fake";
type Env = Record<string, string | undefined>;
export const apiKey = (vendor: string, env: Env = process.env) => { for (const n of KEY_ENVS[vendor] ?? []) if (env[n]) return env[n]; return undefined; };
export const baseUrl = (vendor: string, env: Env = process.env) => { const v = vendor.toUpperCase().replace(/-/g, "_"); return (env[`OPENSKY_${v}_BASE_URL`] ?? env[`FREEFALL_${v}_BASE_URL`] ?? BASE_URLS[vendor] ?? "").replace(/\/$/, ""); };

/** Throws MissingKey when the spec needs a key that is not set. */
export function requireKey(spec: string, env: Env = process.env) {
  const [vendor] = splitSpec(spec);
  if (KEYLESS.has(vendor)) return;
  if (!(vendor in KEY_ENVS)) throw new ProviderError(`Unknown model provider "${vendor}"`);
  if (!apiKey(vendor, env)) throw new MissingKey(vendor, KEY_ENVS[vendor][0]);
}

async function* sse(url: string, headers: Record<string, string>, body: unknown, signal?: AbortSignal): AsyncGenerator<any> {
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body), signal }).catch(e => { throw signal?.aborted ? e : new OfflineError(); }); // fetch only rejects when no response came back
  if (res.status === 413) throw new TooLargeError("model request too large (413)");
  if (!res.ok || !res.body) throw new HttpError(res.status, await res.text().catch(() => ""));
  const dec = new TextDecoder(); let buf = "";
  for await (const chunk of res.body as any) {
    buf += dec.decode(chunk, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const d = line.slice(5).trim();
      if (d === "[DONE]") return;
      try { yield JSON.parse(d); } catch { /* keep-alive or partial */ }
    }
  }
}
const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
const system = (m: Msg[]) => m.filter(x => x.role === "system").map(x => x.content).join("\n\n");
const user = (m: Msg[]) => m.filter(x => x.role !== "system").map(x => x.content).join("\n\n");

const openaiStyle = (vendor: string, model: string, env: Env): Provider => chatCompletions(`${vendor}:${model}`, baseUrl(vendor, env), model, apiKey(vendor, env));
function chatCompletions(name: string, url: string, model: string, key?: string): Provider {
  return { name, async *stream(msgs, images, signal) {
    const content: any[] = images.map(j => ({ type: "image_url", image_url: { url: "data:image/jpeg;base64," + b64(j) } }));
    content.push({ type: "text", text: user(msgs) });
    const body = { model, stream: true, max_tokens: 800, messages: [{ role: "system", content: system(msgs) }, { role: "user", content }] };
    for await (const ev of sse(`${url}/chat/completions`, key ? { authorization: `Bearer ${key}` } : {}, body, signal)) {
      const t = ev.choices?.[0]?.delta?.content;
      if (typeof t === "string" && t) yield t;
    }
  } };
}

type Route = { url: string; model: string; vision?: boolean };
/** Keyless models, picture-capable first (Kilo outage and Pollinations breakage of 20 Dec: only llm7 answered; Pollinations has no vision). A route that errors is skipped, the next one tried. */
export const FREE_ROUTES: Route[] = [
  { url: "https://api.kilo.ai/api/gateway/v1", model: "nvidia/nemotron-3.5-super-vl:free" },
  { url: "https://api.kilo.ai/api/gateway/v1", model: "nvidia/nemotron-3-nano-omni-30b-a3b-reasoning:free" },
  { url: "https://api.kilo.ai/api/gateway/v1", model: "openrouter/free" },
  { url: "https://api.llm7.io/v1", model: "default" },
  { url: "https://api.kilo.ai/api/gateway/v1", model: "kilo-auto/free" },
  { url: "https://text.pollinations.ai/openai", model: "openai-fast", vision: false },
];
const GOOD_FOR_MS = 10 * 60_000;
const routeKey = (r: Route) => `${r.url}|${r.model}`;
const lastGood = { key: "", at: 0 }, broken = new Set<string>();
/** Forget which route answered last and which were found broken (tests, and a Settings "try again"). */
export function resetFreeState() { lastGood.key = ""; lastGood.at = 0; broken.clear(); }
/** A model that does not exist or cannot take pictures: that route is dead for this session; 429 is quota and 5xx is a busy host (tried again next time). */
const isBroken = (e: unknown) => e instanceof HttpError && (e.status === 404 || ((e.status === 400 || e.status === 422) && /invalid model|alias|does not exist|not exist|unknown model|no such model|not found|not support|vision|image/i.test(e.body)));
export function freeProvider(routes: Route[] = FREE_ROUTES, log?: (s: string) => void): Provider {
  return { name: "free:auto", async *stream(msgs, images, signal) {
    // The route that answered in the last 10 minutes goes first; routes found broken or without vision (when a picture is sent) are left out.
    let list = routes.filter(r => !broken.has(routeKey(r)) && !(images.length && r.vision === false));
    const g = list.find(r => routeKey(r) === lastGood.key && Date.now() - lastGood.at < GOOD_FOR_MS); if (g) list = [g, ...list.filter(r => r !== g)];
    let last: unknown, offline = 0, tried = 0;
    for (const r of list) {
      let started = false; tried++;
      try {
        const go = async function* (m: Msg[], im: Uint8Array[]) { for await (const t of chatCompletions("free", r.url, r.model).stream(m, im, signal)) { if (!started) { log?.(`free: ${new URL(r.url).host} ${r.model} answered`); lastGood.key = routeKey(r); lastGood.at = Date.now(); } started = true; yield t; } };
        try { yield* go(msgs, images); }
        catch (e) { // 413: once more on the same route with no picture and the context cut to its tail, else the next route
          if (!(e instanceof TooLargeError) || started) throw e;
          yield* go(msgs.map(x => (x.role === "user" && x.content.length > 12000 ? { ...x, content: x.content.slice(-12000) } : x)), []);
        }
        return;
      }
      catch (e) {
        if (started || signal?.aborted) throw e; last = e; if (e instanceof OfflineError) offline++;
        if (isBroken(e)) { broken.add(routeKey(r)); if (lastGood.key === routeKey(r)) lastGood.key = ""; }
        log?.(`free: ${new URL(r.url).host} ${r.model} ${isBroken(e) ? "BROKEN (skipped for this session)" : e instanceof HttpError && e.status === 429 ? "out of quota" : "failed"}: ${String((e as Error).message).slice(0, 100)}`);
      }
    }
    if (tried && offline === tried) throw new OfflineError();
    if (last instanceof TooLargeError) throw new ProviderError("That request was too large for the free models. Try a shorter task, or add a key in Settings > Models.");
    throw new FreeDownError();
  } };
}
/** The spec used when none is given: the first vendor with a key, else free:auto (no key needed). */
export function defaultSpec(env: Env = process.env): string {
  const pick: [string, string][] = [["openrouter", "google/gemini-3.1-flash-lite"], ["openai", "gpt-6-luna"], ["anthropic", "claude-haiku-5-5"], ["gemini", "gemini-3.1-flash-lite"], ["deepseek", "deepseek-flash"]];
  const hit = pick.find(([v]) => apiKey(v, env));
  return hit ? hit.join(":") : "free:auto";
}

function anthropic(model: string, env: Env): Provider {
  const url = baseUrl("anthropic", env), key = apiKey("anthropic", env)!;
  return { name: `anthropic:${model}`, async *stream(msgs, images, signal) {
    const content: any[] = images.map(j => ({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: b64(j) } }));
    content.push({ type: "text", text: user(msgs) });
    const body = { model, max_tokens: 800, stream: true, system: system(msgs), messages: [{ role: "user", content }] };
    for await (const ev of sse(`${url}/messages`, { "x-api-key": key, "anthropic-version": "2023-06-01" }, body, signal)) {
      if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) yield ev.delta.text;
    }
  } };
}
function gemini(model: string, env: Env): Provider {
  const url = baseUrl("gemini", env), key = apiKey("gemini", env)!;
  return { name: `gemini:${model}`, async *stream(msgs, images, signal) {
    const parts: any[] = images.map(j => ({ inline_data: { mime_type: "image/jpeg", data: b64(j) } }));
    parts.push({ text: user(msgs) });
    const body = { systemInstruction: { parts: [{ text: system(msgs) }] }, contents: [{ role: "user", parts }], generationConfig: { maxOutputTokens: 800 } };
    for await (const ev of sse(`${url}/models/${model}:streamGenerateContent?alt=sse`, { "x-goog-api-key": key }, body, signal)) {
      for (const c of ev.candidates ?? []) for (const p of c.content?.parts ?? []) if (typeof p.text === "string" && p.text && !p.thought) yield p.text;
    }
  } };
}

export const DEFAULT_SCRIPT = 'open "Safari"\nwait 500\ndone "opened Safari (scripted)"\n';
const demo = (w = 1280, h = 720) => `say "This is a dry run. I plan every click and key, and post nothing."\nmove ${w >> 1} ${h >> 1}\nclick ${w >> 1} ${h >> 1}\ntype "hello from OpenSkyfall"\ndone "dry run finished, nothing was sent to your apps"\n`;

/** Scripted model: one reply per turn (the last repeats), streamed in small chunks like a real model. */
export function fakeProvider(model: string, scripts?: string[], o: { ttftMs?: number; chunkMs?: number; chunk?: number } = {}): Provider & { calls: { messages: Msg[]; images: number }[] } {
  const calls: { messages: Msg[]; images: number }[] = [];
  return { name: `fake:${model || "scripted"}`, calls, async *stream(msgs, images) {
    calls.push({ messages: msgs, images: images.length });
    const list = scripts?.length ? scripts : model === "demo" ? [""] : [DEFAULT_SCRIPT];
    let text = list[Math.min(calls.length - 1, list.length - 1)];
    if (model === "demo" && !scripts?.length) { const d = dims(images.at(-1)); text = demo(d?.[0], d?.[1]); }
    if (o.ttftMs) await Bun.sleep(o.ttftMs);
    const n = o.chunk ?? 7;
    for (let i = 0; i < text.length; i += n) { if (o.chunkMs) await Bun.sleep(o.chunkMs); yield text.slice(i, i + n); }
  } };
}

export function createProvider(spec: string, env: Env = process.env, log?: (s: string) => void): Provider {
  const [vendor, model] = splitSpec(spec);
  if (vendor === "fake") {
    const file = env.OPENSKY_FAKE_SCRIPT_FILE ?? env.FREEFALL_FAKE_SCRIPT_FILE;
    const scripts = file ? require("node:fs").readFileSync(file, "utf8").split("\n---\n").map((p: string) => p.replace(/^\n+|\n+$/g, "") + "\n") : undefined;
    return fakeProvider(model, scripts, { ttftMs: Number(env.OPENSKY_FAKE_TTFT_MS ?? env.FREEFALL_FAKE_TTFT_MS) || 0, chunkMs: Number(env.OPENSKY_FAKE_CHUNK_MS ?? env.FREEFALL_FAKE_CHUNK_MS) || 0 });
  }
  if (vendor === "free") { const r = env.OPENSKY_FREE_ROUTES; return freeProvider(r ? JSON.parse(r) : undefined, log); }
  requireKey(spec, env);
  if (vendor === "anthropic") return anthropic(model, env);
  if (vendor === "gemini") return gemini(model, env);
  if (OPENAI_STYLE.has(vendor)) return openaiStyle(vendor, model, env);
  throw new ProviderError(`"${vendor}" is not supported yet. Pick another model in Settings > Models.`);
}

/** Width x height of a JPEG from its SOF marker, no decoder needed. */
export function dims(j?: Uint8Array): [number, number] | null {
  if (!j || j[0] !== 0xff || j[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < j.length) {
    if (j[i] !== 0xff) { i++; continue; }
    const m = j[i + 1];
    if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7) || m === 0xff) { i += m === 0xff ? 1 : 2; continue; }
    const len = (j[i + 2] << 8) | j[i + 3];
    if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return [(j[i + 7] << 8) | j[i + 8], (j[i + 5] << 8) | j[i + 6]];
    i += 2 + len;
  }
  return null;
}
