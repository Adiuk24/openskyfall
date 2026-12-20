// Speech to text over an OpenAI-compatible /audio/transcriptions endpoint (a local whisper server or OpenAI).
import { apiKey, baseUrl, splitSpec } from "./providers.ts";

/** PCM16 24 kHz mono -> WAV. */
export function wav(pcm: Uint8Array, rate = 24000): Uint8Array {
  const b = new Uint8Array(44 + pcm.length), v = new DataView(b.buffer), s = (o: number, t: string) => [...t].forEach((c, i) => b[o + i] = c.charCodeAt(0));
  s(0, "RIFF"); v.setUint32(4, 36 + pcm.length, true); s(8, "WAVEfmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); s(36, "data"); v.setUint32(40, pcm.length, true); b.set(pcm, 44);
  return b;
}

export async function transcribe(pcm: Uint8Array, spec: string, env: Record<string, string | undefined>): Promise<string> {
  const [vendor, model] = splitSpec(spec);
  const url = vendor === "whisper-local" ? (env.OPENSKY_WHISPER_LOCAL_BASE_URL ?? "http://127.0.0.1:8178/v1") : baseUrl(vendor, env);
  if (!url) throw Object.assign(new Error(`Speech model "${spec}" is not supported. Type your request instead.`), { code: "audio" });
  const key = vendor === "whisper-local" ? undefined : apiKey(vendor, env);
  if (vendor !== "whisper-local" && !key) throw Object.assign(new Error(`No key for ${vendor}. Add it in Settings > Models, or type your request.`), { code: "missing_key" });
  const form = new FormData();
  form.set("file", new Blob([wav(pcm)], { type: "audio/wav" }), "speech.wav");
  form.set("model", model || "whisper-1");
  const res = await fetch(`${url}/audio/transcriptions`, { method: "POST", body: form, headers: key ? { authorization: `Bearer ${key}` } : {} }).catch(() => null);
  if (!res || !res.ok) throw Object.assign(new Error("Speech to text failed. Type your request instead."), { code: "audio" });
  return String((await res.json() as any).text ?? "");
}
