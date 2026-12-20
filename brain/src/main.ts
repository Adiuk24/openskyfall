#!/usr/bin/env bun
// opensky-brain: `serve` (the protocol v1 brain), `doctor`, `--version`. Launch arguments match the Mac app's BrainLaunch.
import { serve } from "./server.ts";
import { KEY_ENVS, apiKey, defaultSpec, splitSpec } from "./providers.ts";
import { BRAIN } from "./session.ts";

const [cmd = "serve", ...rest] = process.argv.slice(2);
const flags: Record<string, string> = {};
for (let i = 0; i < rest.length; i++) if (rest[i].startsWith("--")) { const nxt = rest[i + 1]; flags[rest[i].slice(2)] = nxt && !nxt.startsWith("--") ? (i++, nxt) : "1"; }
const env = process.env;

const LANGS: Record<string, string> = { en: "English", es: "Spanish", fr: "French", de: "German", pt: "Portuguese (Brazil)", ar: "Arabic", hi: "Hindi", bn: "Bengali", zh: "Chinese", ja: "Japanese", ko: "Korean", ru: "Russian" };
/** What the app shows in its log: where the model key came from, and that local speech stays on this Mac. */
function serveNotes(spec: string, stt?: string, lang?: string): string[] {
  const out: string[] = [], [vendor] = splitSpec(spec), fromApp = (env.OPENSKY_APP_KEYS ?? "").split(",").filter(Boolean);
  if (vendor in KEY_ENVS) {
    const src = KEY_ENVS[vendor].find(n => env[n]);
    if (!src) out.push(`model ${spec} needs ${KEY_ENVS[vendor][0]}, which is ${env.OPENSKY_APP_KEYS !== undefined ? "not saved in OpenSkyfall.app" : "not set"}: tasks will fail until you add it in Settings > Models, or pick another model`);
    else out.push(`model ${spec} uses ${src}, ${fromApp.includes(src) ? "from OpenSkyfall.app (Keychain)" : "from this environment"}`);
  }
  if (stt && /^(whisper-local|local)/.test(stt)) out.push(`speech-to-text ${stt} at ${env.OPENSKY_WHISPER_LOCAL_BASE_URL ?? "http://127.0.0.1:8178/v1"}: audio stays on this Mac`);
  if (lang) out.push(`spoken language: ${LANGS[lang] ?? lang} (${lang})`);
  return out;
}

async function doctor(): Promise<number> {
  const spec = flags.provider ?? defaultSpec(env);
  const [vendor] = splitSpec(spec);
  console.log(`${BRAIN} on ${process.platform}/${process.arch}, bun ${Bun.version}`);
  console.log(`provider: ${spec}`);
  const keyed = Object.keys(KEY_ENVS).filter(v => apiKey(v, env));
  console.log(`keys found: ${keyed.length ? keyed.join(", ") : "none (the free models need no key)"}`);
  let bad = 0;
  if (vendor in KEY_ENVS && !apiKey(vendor, env)) { bad++; console.log(`PROBLEM: no key for ${vendor}. Set ${KEY_ENVS[vendor][0]} or pick the free model.`); }
  const port = Number(flags.port ?? 8775);
  try { const s = serve("127.0.0.1", 0, { provider: spec }); s.stop(); console.log("loopback websocket: ok"); } catch (e) { bad++; console.log("PROBLEM: cannot listen on loopback: " + (e as Error).message); }
  console.log(`port ${port}: ${await fetch(`http://127.0.0.1:${port}/`).then(() => "in use", () => "free")}`);
  console.log(bad ? "Not ready." : "All good.");
  return bad ? 1 : 0;
}

if (cmd === "--version" || cmd === "version") console.log(BRAIN);
else if (cmd === "doctor") process.exit(await doctor());
else if (cmd === "serve") {
  const host = flags.host ?? "127.0.0.1", port = Number(flags.port ?? 8775), provider = flags.provider ?? defaultSpec(env);
  const token = env.OPENSKY_BRAIN_TOKEN || undefined;
  if (!token && env.OPENSKY_BRAIN_NO_AUTH !== "1") { console.error("error: OPENSKY_BRAIN_TOKEN is not set, so any local program could drive this brain. The app sets it for you. For development only, set OPENSKY_BRAIN_NO_AUTH=1."); process.exit(2); }
  if (!token) console.error("WARNING: OPENSKY_BRAIN_NO_AUTH=1, the brain accepts ANY local connection. Development only.");
  let s;
  try { s = serve(host, port, { token, provider, stt: flags.stt, log: m => console.error(m) }); }
  catch (e) { console.error(`error: could not listen on ${host}:${port} (${(e as Error).message}). Another brain may be running.`); process.exit(2); }
  if (env.OPENSKY_EXIT_WITH_APP === "1") { // the app holds our stdin open; when it goes away, so do we
    (async () => { for await (const _ of Bun.stdin.stream()) { /* drain */ } process.exit(0); })();
  }
  for (const n of serveNotes(provider, flags.stt, flags["stt-language"])) console.log("note: " + n);
  console.log(`brain listening on ws://${host}:${s.port}/v1/session (provider=${provider} decider=local)`);
  process.on("SIGTERM", () => { s.stop(); process.exit(0); });
} else if (cmd === "speech-model") { console.error("On-device speech models are not in this version. Type your request, or use a cloud speech model."); process.exit(1); }
else { console.error(`unknown command "${cmd}". Use: serve | doctor | --version`); process.exit(2); }
