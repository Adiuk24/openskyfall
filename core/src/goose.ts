// Optional fast helper (native/cu-goose, built with build.sh): compacts window trees, diffs states and resolves targets over
// persistent stdio NDJSON. Every call returns null when the helper is missing, crashed or slow: the TypeScript code then does the work.
import { existsSync } from "fs";
import { join } from "path";

export interface GooseCompactResult { ok: boolean; key?: string; is_diff?: boolean; element_count?: number; text?: string; has_secure?: boolean; error?: string }
export interface GooseResolveResult {
  ok: boolean; element_index?: number; role?: string; label?: string; score?: number; ambiguous?: boolean; secure?: boolean;
  candidates?: { element_index: number; role: string; label: string }[]; error?: string;
}

export const gooseBin = (env: Record<string, string | undefined> = process.env, platform: string = process.platform): string | null => {
  if (env.CU_GOOSE_BIN !== undefined) return env.CU_GOOSE_BIN && existsSync(env.CU_GOOSE_BIN) ? env.CU_GOOSE_BIN : null; // "" = helper off
  const p = join(import.meta.dir, "..", "native", "cu-goose", "build", platform === "win32" ? "cu-goose.exe" : "cu-goose");
  return existsSync(p) ? p : null;
};

class Daemon {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private bin = "";
  private queue: { resolve: (v: any) => void; timer: ReturnType<typeof setTimeout> }[] = [];
  private buf = "";
  private deadUntil = 0; // a crashed or hung helper is left alone for a minute

  private ensure(bin: string): boolean {
    if (this.proc && this.bin === bin) return true;
    this.stop();
    try {
      const proc = Bun.spawn([bin], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
      this.proc = proc; this.bin = bin; this.buf = "";
      void this.read(proc);
      return true;
    } catch { this.proc = null; return false; }
  }
  private async read(proc: ReturnType<typeof Bun.spawn>) {
    const dec = new TextDecoder();
    try {
      for await (const chunk of proc.stdout as unknown as AsyncIterable<Uint8Array>) {
        if (this.proc !== proc) break; // a replaced helper must not answer the new helper's requests
        this.buf += dec.decode(chunk, { stream: true });
        let nl: number;
        while ((nl = this.buf.indexOf("\n")) !== -1) {
          const line = this.buf.slice(0, nl).trim(); this.buf = this.buf.slice(nl + 1);
          const next = line ? this.queue.shift() : undefined;
          if (next) { clearTimeout(next.timer); try { next.resolve(JSON.parse(line)); } catch { next.resolve({ ok: false, error: "bad json from helper" }); } }
        }
      }
    } catch {} finally {
      if (this.proc === proc) { this.proc = null; this.deadUntil = Date.now() + 60_000; this.flush("helper closed"); }
    }
  }
  private flush(error: string) { while (this.queue.length) { const q = this.queue.shift()!; clearTimeout(q.timer); q.resolve({ ok: false, error }); } }
  call<T>(payload: Record<string, unknown>, bin = gooseBin()): Promise<T | null> {
    if (!bin || Date.now() < this.deadUntil || !this.ensure(bin) || !this.proc) return Promise.resolve(null);
    return new Promise<T | null>(resolve => {
      const timer = setTimeout(() => { this.stop(); this.deadUntil = Date.now() + 60_000; resolve(null); }, Number(process.env.CU_GOOSE_TIMEOUT_MS) || 5000);
      this.queue.push({ resolve, timer });
      try { const w = this.proc!.stdin as { write: (s: string) => void; flush?: () => void }; w.write(JSON.stringify(payload) + "\n"); w.flush?.(); }
      catch { this.stop(); resolve(null); }
    });
  }
  pid() { return this.proc?.pid; }
  stop() { if (this.proc) { try { this.proc.kill(); } catch {} this.proc = null; } this.flush("stopped"); }
  reset() { this.stop(); this.deadUntil = 0; }
}
const daemon = new Daemon();
export const stopGoose = () => daemon.stop();
export const resetGooseHealth = () => daemon.reset();
export const gooseWorkerPid = () => daemon.pid();

export async function gooseCompactOrDiff(cmd: "compact" | "diff", state: unknown, opts: { platform?: string; query?: string; maxLines?: number; key?: string; bin?: string | null } = {}): Promise<GooseCompactResult | null> {
  const res = await daemon.call<GooseCompactResult>({ cmd, platform: opts.platform ?? process.platform, query: opts.query ?? "", max_lines: opts.maxLines ?? 80, ...(opts.key ? { key: opts.key } : {}), state }, opts.bin === undefined ? gooseBin() : opts.bin);
  return res?.ok ? res : null;
}
export const gooseResolve = async (key: string, target: string, role = "", input = false, bin = gooseBin()): Promise<GooseResolveResult | null> =>
  daemon.call<GooseResolveResult>({ cmd: "resolve", key, target, role, ...(input ? { input: true } : {}) }, bin);
