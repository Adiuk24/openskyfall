// Crop a JPEG screenshot without a decoder: Bun.Image turns it into a PNG, and the crop itself is done on the PNG's
// pixels here (zlib is built in). Used by `copy X Y W H` (a picture for the clipboard) and `inspect X Y W H` (a zoom for the model).
import { deflateSync, inflateSync } from "node:zlib";

const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
const crc = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
const chunk = (type: string, data: Uint8Array) => { const o = new Uint8Array(12 + data.length), v = new DataView(o.buffer); v.setUint32(0, data.length); for (let i = 0; i < 4; i++) o[4 + i] = type.charCodeAt(i); o.set(data, 8); v.setUint32(8 + data.length, crc(o.subarray(4, 8 + data.length))); return o; };

export type Crop = { png: Uint8Array; width: number; height: number };
/** The region x,y,w,h of `png` (8-bit, not interlaced: what Bun.Image writes), clipped to the picture; null if under 2x2 px is inside. */
function decodePng(png: Uint8Array) {
  if (SIG.some((s, i) => png[i] !== s)) throw new Error("not a PNG");
  const v = new DataView(png.buffer, png.byteOffset, png.byteLength);
  let W = 0, H = 0, depth = 0, color = 0, inter = 0; const idat: Uint8Array[] = [];
  for (let o = 8; o + 8 <= png.length;) {
    const len = v.getUint32(o), type = String.fromCharCode(...png.subarray(o + 4, o + 8)), d = png.subarray(o + 8, o + 8 + len);
    if (type === "IHDR") { const q = new DataView(d.buffer, d.byteOffset); W = q.getUint32(0); H = q.getUint32(4); depth = d[8]; color = d[9]; inter = d[12]; }
    else if (type === "IDAT") idat.push(d); else if (type === "IEND") break;
    o += 12 + len;
  }
  const ch = ({ 0: 1, 2: 3, 4: 2, 6: 4 } as Record<number, number>)[color];
  if (!ch || depth !== 8 || inter) throw new Error("unsupported PNG layout");
  const raw = inflateSync(Buffer.concat(idat)), stride = W * ch, px = new Uint8Array(H * stride);
  for (let r = 0; r < H; r++) { // undo the per-row filters
    const f = raw[r * (stride + 1)], src = raw.subarray(r * (stride + 1) + 1, (r + 1) * (stride + 1)), row = px.subarray(r * stride, (r + 1) * stride), up = r ? px.subarray((r - 1) * stride, r * stride) : new Uint8Array(stride);
    for (let i = 0; i < stride; i++) {
      const a = i >= ch ? row[i - ch] : 0, b = up[i], c = i >= ch ? up[i - ch] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      row[i] = (src[i] + (f === 0 ? 0 : f === 1 ? a : f === 2 ? b : f === 3 ? (a + b) >> 1 : pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
    }
  }
  return { W, H, ch, color, px };
}
export function cropPngBytes(png: Uint8Array, x: number, y: number, w: number, h: number): Crop | null {
  const { W, H, ch, color, px } = decodePng(png), stride = W * ch;
  const x0 = Math.max(0, x), y0 = Math.max(0, y), x1 = Math.min(W, x + w), y1 = Math.min(H, y + h);
  if (x1 - x0 < 2 || y1 - y0 < 2) return null;
  const cw = x1 - x0, chh = y1 - y0, out = new Uint8Array(chh * (cw * ch + 1));
  for (let r = 0; r < chh; r++) out.set(px.subarray((y0 + r) * stride + x0 * ch, (y0 + r) * stride + x1 * ch), r * (cw * ch + 1) + 1);
  const ihdr = new Uint8Array(13), q = new DataView(ihdr.buffer); q.setUint32(0, cw); q.setUint32(4, chh); ihdr[8] = 8; ihdr[9] = color;
  const parts = [new Uint8Array(SIG), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(out)), chunk("IEND", new Uint8Array(0))];
  return { png: Buffer.concat(parts), width: cw, height: chh };
}

export async function cropJpeg(jpeg: Uint8Array, x: number, y: number, w: number, h: number): Promise<Crop | null> {
  return cropPngBytes(await new Bun.Image(jpeg).png().bytes(), x, y, w, h);
}
/** A zoom for the model: the crop, scaled up so small text is legible (at least ~640 px wide), as a JPEG. */
export async function zoomJpeg(jpeg: Uint8Array, x: number, y: number, w: number, h: number): Promise<Uint8Array | null> {
  const c = await cropJpeg(jpeg, x, y, w, h); if (!c) return null;
  const k = Math.min(4, Math.max(1, 640 / c.width));
  return new Bun.Image(c.png).resize(Math.round(c.width * k), Math.round(c.height * k)).jpeg().bytes();
}

/** How different two screenshots are, 0..1: mean absolute gray difference of 64x40 thumbnails. A clock or cursor blink is under 0.01; a page change is far above. */
export async function screenDiff(a: Uint8Array, b: Uint8Array): Promise<number> {
  const thumb = async (j: Uint8Array) => { const d = decodePng(await new Bun.Image(j).resize(64, 40).png().bytes()); return { px: d.px, ch: d.ch }; };
  const [A, B] = await Promise.all([thumb(a), thumb(b)]); let sum = 0, n = 0;
  for (let i = 0; i + 2 < A.px.length && i + 2 < B.px.length; i += A.ch) { for (let k = 0; k < Math.min(3, A.ch); k++) { sum += Math.abs(A.px[i + k] - B.px[i + k]); n++; } }
  return n ? sum / n / 255 : 0;
}
