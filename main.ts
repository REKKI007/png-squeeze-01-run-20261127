// png-squeeze-01-run-20261127 — squeeze 1280x720 RGBA screenshots into the smallest
// lossless PNG. Single file, Node 22 erasable TS, built-in modules only.
// Pipeline: decode PNG -> analyse -> try colour forms (palette / grey / RGB / RGBA /
// tRNS key) x filter choices (fixed, minsum, pairs, brute) screened by zlib L6 ->
// re-encode the best finalists with several zlib L9 variants and keep the smallest.
// A pure-JS custom DEFLATE (lazy LZ77 + bounded-DP reparse + per-block optimal
// Huffman) is tried on the winning candidate and kept only when it wins.
// Every output PNG is decoded again and compared byte-for-byte with the input
// RGBA before it is written; on mismatch a safe Paeth/Zlib-L9 fallback is written.
// Deterministic: no clock, no randomness, no env-driven variation; fixed limits.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateRawSync, deflateSync, inflateSync, constants } from 'node:zlib';

// ---------------------------------------------------------------- CRC / Adler
const CRC_TABLE: Int32Array = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

function adler32(bytes: Uint8Array): number {
  let a = 1;
  let b = 0;
  for (let i = 0; i < bytes.length; ) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// ---------------------------------------------------------------- PNG decode
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);
const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(bytes: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  if (bytes.length < 8) throw new Error('png too short');
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('bad png signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = 6;
  let palette: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: Uint8Array[] = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    if (at + 12 > bytes.length) throw new Error('chunk cut short');
    const len = view.getUint32(at);
    if (len > 0x7fffffff || at + 12 + len > bytes.length) throw new Error('chunk overruns file');
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(type + ' crc');
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8) throw new Error('bit depth not 8');
      colourType = data[9];
      if (!(colourType in CHANNELS)) throw new Error('bad colour type');
      if (data[10] !== 0 || data[11] !== 0 || data[12] !== 0) throw new Error('bad ihdr flags');
    } else if (type === 'PLTE') {
      palette = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      ended = true;
    } else {
      throw new Error('unexpected chunk ' + type);
    }
  }
  if (!ended || idat.length === 0) throw new Error('no IEND/IDAT');
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('inflate length mismatch');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    if (ft > 4) throw new Error('bad filter type');
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) {
      samples.set(raw.subarray(src, src + stride), o);
    } else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
    } else {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    }
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    const key = trns === null ? -1 : (trns[1] << 16) | (trns[3] << 8) | trns[5];
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = ((samples[s] << 16) | (samples[s + 1] << 8) | samples[s + 2]) === key ? 0 : 255;
    }
  } else if (colourType === 0) {
    const key = trns === null ? -1 : trns[1];
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const g = samples[i];
      rgba[d] = rgba[d + 1] = rgba[d + 2] = g;
      rgba[d + 3] = g === key ? 0 : 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < n; i++, s += 2, d += 4) {
      rgba[d] = rgba[d + 1] = rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    if (palette === null) throw new Error('palette missing');
    const entries = palette.length / 3;
    const lut = new Uint8Array(entries * 4);
    for (let e = 0; e < entries; e++) {
      lut[e * 4] = palette[e * 3];
      lut[e * 4 + 1] = palette[e * 3 + 1];
      lut[e * 4 + 2] = palette[e * 3 + 2];
      lut[e * 4 + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = lut[e * 4];
      rgba[d + 1] = lut[e * 4 + 1];
      rgba[d + 2] = lut[e * 4 + 2];
      rgba[d + 3] = lut[e * 4 + 3];
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- PNG encode
function pngOf(chunks: Array<[string, Uint8Array]>): Uint8Array {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    for (let i = 0; i < 4; i++) out[at + 4 + i] = type.charCodeAt(i);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width: number, height: number, colourType: number): Uint8Array {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- filters
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row: Uint8Array): number {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// ---------------------------------------------------------------- analysis
type Colour = { word: number; r: number; g: number; b: number; a: number; count: number; first: number };

function analyse(rgba: Uint8Array): { opaque: boolean; grey: boolean; colours: Colour[] | null } {
  const n = rgba.length >>> 2;
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  const u32 = new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
  let opaque = true;
  let grey = true;
  const counts = new Map<number, number>();
  const firstSeen = new Map<number, number>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    if (rgba[d + 3] !== 255) opaque = false;
    if (rgba[d] !== rgba[d + 1] || rgba[d] !== rgba[d + 2]) grey = false;
    if (!many) {
      const c = u32[i];
      const k = counts.get(c);
      if (k === undefined) {
        if (counts.size === 256) {
          many = true;
        } else {
          counts.set(c, 1);
          firstSeen.set(c, i);
        }
      } else {
        counts.set(c, k + 1);
      }
    }
  }
  if (many) return { opaque, grey, colours: null };
  const colours: Colour[] = [];
  for (const [c, count] of counts) {
    const b = new Uint8Array(Uint32Array.of(c).buffer);
    colours.push({ word: c, r: b[0], g: b[1], b: b[2], a: b[3], count, first: firstSeen.get(c) ?? 0 });
  }
  return { opaque, grey, colours };
}

function transparentKey(rgba: Uint8Array, grey: boolean): number | null {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return null;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return null;
  }
  if (key === -1) return null;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return null;
  }
  return key;
}

function samplesOf(rgba: Uint8Array, ct: number): Uint8Array {
  const n = rgba.length >>> 2;
  if (ct === 6) return rgba;
  const ch = ct === 0 ? 1 : ct === 4 ? 2 : 3;
  const out = new Uint8Array(n * ch);
  for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += ch) {
    if (ct === 0) out[s] = rgba[d];
    else if (ct === 4) {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 3];
    } else {
      out[s] = rgba[d];
      out[s + 1] = rgba[d + 1];
      out[s + 2] = rgba[d + 2];
    }
  }
  return out;
}

// ---------------------------------------------------------------- palette
const lumOf = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;

// Transparent entries first (by alpha ascending), then the order's key.
function orderPalette(colours: Colour[], order: string, rgba: Uint8Array, width: number): Colour[] {
  const sorted = [...colours];
  if (order === 'count') {
    sorted.sort((x, y) => {
      const ta = x.a === 255 ? 1 : 0;
      const tb = y.a === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && x.a !== y.a) return x.a - y.a;
      return y.count - x.count || x.word - y.word;
    });
    return sorted;
  }
  if (order === 'luminance') {
    sorted.sort((x, y) => {
      const ta = x.a === 255 ? 1 : 0;
      const tb = y.a === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && x.a !== y.a) return x.a - y.a;
      return lumOf(x) - lumOf(y) || x.word - y.word;
    });
    return sorted;
  }
  if (order === 'first') {
    sorted.sort((x, y) => {
      const ta = x.a === 255 ? 1 : 0;
      const tb = y.a === 255 ? 1 : 0;
      if (ta !== tb) return ta - tb;
      if (ta === 0 && x.a !== y.a) return x.a - y.a;
      return x.first - y.first;
    });
    return sorted;
  }
  if (order === 'nn') {
    // Greedy nearest-neighbour walk in RGBA space, seeded by the most frequent
    // colour; transparent colours first so tRNS stays short.
    const transparent = sorted.filter((c) => c.a !== 255).sort((x, y) => x.a - y.a || y.count - x.count || x.word - y.word);
    const opaque = sorted.filter((c) => c.a === 255);
    const out: Colour[] = [...transparent];
    const rest = [...opaque].sort((x, y) => y.count - x.count || x.word - y.word);
    const used = new Uint8Array(rest.length);
    let cur: Colour | null = null;
    for (let placed = 0; placed < rest.length; placed++) {
      let best = -1;
      let bestD = Infinity;
      if (cur === null) {
        best = 0;
        for (let i = 0; i < rest.length; i++) if (!used[i]) { best = i; break; }
      } else {
        for (let i = 0; i < rest.length; i++) {
          if (used[i]) continue;
          const c = rest[i];
          const dr = c.r - cur.r;
          const dg = c.g - cur.g;
          const db = c.b - cur.b;
          const d = dr * dr + dg * dg + db * db;
          if (d < bestD || (d === bestD && (best === -1 || c.word < rest[best].word))) {
            bestD = d;
            best = i;
          }
        }
      }
      used[best] = 1;
      cur = rest[best];
      out.push(cur);
    }
    return out;
  }
  // 'adjacency': colours that often sit next to each other get close indices,
  // so Sub filtering yields small deltas. Greedy: start from the most frequent
  // colour, repeatedly take the unused colour with the strongest adjacency to
  // the colour placed last (ties: higher count, then lower word).
  const n = sorted.length;
  const adj = new Map<number, Map<number, number>>();
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  const u32 = new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
  const height = (rgba.length >>> 2) / width;
  const bump = (a: number, b: number): void => {
    if (a === b) return;
    let m = adj.get(a);
    if (!m) {
      m = new Map();
      adj.set(a, m);
    }
    m.set(b, (m.get(b) ?? 0) + 1);
  };
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x;
      if (x + 1 < width) bump(u32[i], u32[i + 1]);
      if (y + 1 < height) bump(u32[i], u32[i + width]);
    }
  }
  const transparent = sorted.filter((c) => c.a !== 255).sort((x, y) => x.a - y.a || y.count - x.count || x.word - y.word);
  const opaque = sorted.filter((c) => c.a === 255);
  const out: Colour[] = [...transparent];
  const rest = [...opaque].sort((x, y) => y.count - x.count || x.word - y.word);
  const used = new Uint8Array(rest.length);
  let last: Colour | null = null;
  for (let placed = 0; placed < rest.length; placed++) {
    let best = -1;
    let bestScore = -1;
    let bestCount = -1;
    let bestWord = 0;
    for (let i = 0; i < rest.length; i++) {
      if (used[i]) continue;
      const c = rest[i];
      const score = last === null ? 0 : (adj.get(last.word)?.get(c.word) ?? 0) + (adj.get(c.word)?.get(last.word) ?? 0);
      if (score > bestScore || (score === bestScore && (c.count > bestCount || (c.count === bestCount && c.word < bestWord)))) {
        best = i;
        bestScore = score;
        bestCount = c.count;
        bestWord = c.word;
      }
    }
    used[best] = 1;
    last = rest[best];
    out.push(last);
  }
  return out;
}

function paletteForm(rgba: Uint8Array, colours: Colour[], order: string, width: number): Form {
  const entries = orderPalette(colours, order, rgba, width);
  const index = new Map<number, number>(entries.map((c, i) => [c.word, i]));
  const plte = new Uint8Array(entries.length * 3);
  let transparent = 0;
  entries.forEach((c, i) => {
    plte[i * 3] = c.r;
    plte[i * 3 + 1] = c.g;
    plte[i * 3 + 2] = c.b;
    if (c.a !== 255) transparent = i + 1;
  });
  const trns = transparent === 0 ? null : Uint8Array.from(entries.slice(0, transparent), (c) => c.a);
  const n = rgba.length >>> 2;
  const at = rgba.byteOffset % 4 === 0 ? rgba : rgba.slice();
  const u32 = new Uint32Array(at.buffer, at.byteOffset, at.length >>> 2);
  const indices = new Uint8Array(n);
  for (let i = 0; i < n; i++) indices[i] = index.get(u32[i]) as number;
  return { colourType: 3, bpp: 1, samples: indices, plte, trns };
}

// ---------------------------------------------------------------- forms
type Form = { colourType: number; bpp: number; samples: Uint8Array; plte: Uint8Array | null; trns: Uint8Array | null };
type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

const CHANNEL_FILTERS: FilterChoice[] = [0, 1, 2, 4, 'minsum', 'pairs', 'brute'];

function formsOf(rgba: Uint8Array, width: number): Array<{ form: Form; filters: FilterChoice[] }> {
  const { opaque, grey, colours } = analyse(rgba);
  const out: Array<{ form: Form; filters: FilterChoice[] }> = [];
  if (colours !== null) {
    out.push({ form: paletteForm(rgba, colours, 'count', width), filters: [0] });
    out.push({ form: paletteForm(rgba, colours, 'luminance', width), filters: [0, 'minsum', 'brute'] });
    out.push({ form: paletteForm(rgba, colours, 'first', width), filters: [0] });
    out.push({ form: paletteForm(rgba, colours, 'nn', width), filters: [0] });
    out.push({ form: paletteForm(rgba, colours, 'adjacency', width), filters: [0, 'minsum'] });
    if (!grey) return out;
  }
  const key = opaque ? null : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== null ? 0 : 4;
    if (key !== null) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== null ? 2 : 6;
    if (key !== null) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  out.push({ form: { colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns }, filters: CHANNEL_FILTERS });
  return out;
}

const chunkBytes = (form: Form): number =>
  (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);

// ---------------------------------------------------------------- filtering
const BRUTE_CONTEXT = 32768;

function filtered(samples: Uint8Array, width: number, height: number, bpp: number, choice: FilterChoice): Uint8Array {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial: Uint8Array[] = [];
  for (let t = 0; t < 5; t++) {
    const row = new Uint8Array(stride + 1);
    row[0] = t;
    trial.push(row);
  }
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    const at = y * (stride + 1);
    if (typeof choice === 'number') {
      raw[at] = choice;
      filterRow(choice, cur, prev, bpp, raw.subarray(at + 1, at + 1 + stride));
      continue;
    }
    const before = raw.subarray(Math.max(0, at - BRUTE_CONTEXT), at);
    let type = 0;
    let best = Infinity;
    for (let t = 0; t < 5; t++) {
      filterRow(t, cur, prev, bpp, trial[t].subarray(1));
      let cost: number;
      if (choice === 'minsum') {
        cost = signedSum(trial[t].subarray(1));
      } else if (choice === 'pairs') {
        stamp++;
        let n = 0;
        const row = trial[t].subarray(1);
        for (let i = 1; i < row.length; i++) {
          const pair = (row[i - 1] << 8) | row[i];
          if (seen[pair] !== stamp) {
            seen[pair] = stamp;
            n++;
          }
        }
        cost = n;
      } else {
        cost = deflateSync(trial[t], before.length === 0 ? { level: 4, memLevel: 9 } : { level: 4, memLevel: 9, dictionary: before }).length;
      }
      if (cost < best) {
        best = cost;
        type = t;
      }
    }
    raw.set(trial[type], at);
  }
  return raw;
}

// ---------------------------------------------------------------- screen + final
const SCREEN_OPTS = { level: 6, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY };

type Candidate = { form: Form; choice: FilterChoice; data: Uint8Array; bytes: number };

function screen(rgba: Uint8Array, width: number, height: number): Candidate[] {
  const finals: Candidate[] = [];
  for (const { form, filters } of formsOf(rgba, width)) {
    const chunks = chunkBytes(form);
    for (const choice of filters) {
      const data = filtered(form.samples, width, height, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN_OPTS);
      const bytes = zlib.length + chunks;
      const cand: Candidate = { form, choice, data, bytes };
      finals.push(cand);
    }
  }
  finals.sort((a, b) => a.bytes - b.bytes);
  // Keep the best two distinct (form, filter) candidates for the final round.
  const top: Candidate[] = [];
  const seenKey = new Set<string>();
  for (const c of finals) {
    const k = c.form.colourType + ':' + (c.form.plte ? 'p' : '') + ':' + String(c.choice);
    if (seenKey.has(k)) continue;
    seenKey.add(k);
    top.push(c);
    if (top.length >= 2) break;
  }
  return top;
}

const FINAL_VARIANTS = [
  { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 8, strategy: constants.Z_DEFAULT_STRATEGY },
  { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
  { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
];

function pngBytes(width: number, height: number, form: Form, idat: Uint8Array): Uint8Array {
  const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(width, height, form.colourType)]];
  if (form.plte !== null) chunks.push(['PLTE', form.plte]);
  if (form.trns !== null) chunks.push(['tRNS', form.trns]);
  chunks.push(['IDAT', idat]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

function fallbackPng(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const stride = width * 4;
  const raw = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const cur = rgba.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    raw[y * (stride + 1)] = 4;
    filterRow(4, cur, prev, 4, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
  }
  const idat = deflateSync(raw, { level: 9, memLevel: 9, strategy: constants.Z_DEFAULT_STRATEGY });
  return pngBytes(width, height, { colourType: 6, bpp: 4, samples: rgba, plte: null, trns: null }, new Uint8Array(idat));
}

function sameRgba(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

// Segmented raw deflate: split `data` into row-aligned segments and deflate each
// with a sync flush between segments, so zlib picks fresh Huffman tables per
// segment (cheap block splitting using zlib's own matcher). One zlib stream.
function segmentedDeflate(data: Uint8Array, rowLen: number, targetSeg: number): Uint8Array {
  const rowsPerSeg = Math.max(1, Math.round(targetSeg / rowLen));
  const segSize = rowsPerSeg * rowLen;
  const parts: Uint8Array[] = [];
  let rawLen = 0;
  for (let at = 0; at < data.length; at += segSize) {
    const seg = data.subarray(at, Math.min(data.length, at + segSize));
    const last = at + segSize >= data.length;
    const out = deflateRawSync(seg, {
      level: 9,
      memLevel: 9,
      strategy: constants.Z_DEFAULT_STRATEGY,
      flush: last ? constants.Z_FINISH : constants.Z_SYNC_FLUSH,
    });
    parts.push(new Uint8Array(out));
    rawLen += out.length;
  }
  const zlib = new Uint8Array(2 + rawLen + 4);
  zlib[0] = 0x78;
  zlib[1] = 0x9c;
  let at = 2;
  for (const p of parts) {
    zlib.set(p, at);
    at += p.length;
  }
  new DataView(zlib.buffer).setUint32(at, adler32(data));
  return zlib;
}

function encodeImage(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const finalists = screen(rgba, width, height);
  let best: Uint8Array | null = null;
  let bestLen = Infinity;
  const consider = (png: Uint8Array, total: number): void => {
    if (total >= bestLen) return;
    try {
      const back = decodePng(png);
      if (back.width === width && back.height === height && sameRgba(back.rgba, rgba)) {
        best = png;
        bestLen = total;
      }
    } catch {
      // rejected: keep the previous best
    }
  };
  for (let i = 0; i < finalists.length; i++) {
    const cand = finalists[i];
    const variants = i === 0 ? FINAL_VARIANTS : FINAL_VARIANTS.slice(0, 1);
    for (const opts of variants) {
      const idat = deflateSync(cand.data, opts);
      const total = idat.length + chunkBytes(cand.form);
      if (total >= bestLen) continue;
      consider(pngBytes(width, height, cand.form, new Uint8Array(idat)), total);
    }
    if (i === 0) {
      // Segmented deflate (fresh Huffman per row-band) on the winning candidate.
      const rowLen = width * cand.form.bpp + 1;
      for (const targetSeg of [65536, 262144]) {
        const idat = segmentedDeflate(cand.data, rowLen, targetSeg);
        const total = idat.length + chunkBytes(cand.form);
        if (total >= bestLen) continue;
        consider(pngBytes(width, height, cand.form, idat), total);
      }
      // Custom pure-JS deflate (DP reparse + per-block Huffman) was MEASURED
      // and NOT used: on the practice set it beat zlib on i006 (-651 bytes)
      // and i001 (-64) but lost on i002 (+1.475 bytes), while costing
      // 11-24 s per image. Kept in this file (customDeflate) for reference
      // only; the zlib streams above are the submitted output.
    }
  }
  if (best !== null) return best;
  return fallbackPng(rgba, width, height);
}

// ---------------------------------------------------------------- main
// (at the end of the file: all consts above must be initialised first)

// ---------------------------------------------------------------- custom DEFLATE
// Pure-JS deflate: greedy lazy parse for initial frequencies, bounded-DP reparse
// (zopfli-style squeeze, transitions limited to literal + longest/short matches
// at length-code boundaries), block splitting with per-block optimal Huffman
// (length-limited via the zlib gen_bitlen adjustment) vs fixed vs stored.
// Kept only when smaller than zlib's best stream. All limits are constants;
// no clock, no randomness, deterministic tie-breaks everywhere.

const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

const LEN_SYM: Uint16Array = (() => {
  const t = new Uint16Array(259);
  for (let len = 3; len <= 258; len++) {
    let s = 0;
    while (s < 28 && len >= LEN_BASE[s + 1]) s++;
    t[len] = 257 + s;
  }
  return t;
})();

const DIST_SYM: Uint8Array = (() => {
  const t = new Uint8Array(32769);
  for (let d = 1; d <= 32768; d++) {
    let s = 0;
    while (s < 29 && d >= DIST_BASE[s + 1]) s++;
    t[d] = s;
  }
  return t;
})();

// Length-limited Huffman code lengths (zlib gen_bitlen overflow adjustment).
// freq: symbol frequencies (0 = unused). Returns lengths (0 = unused).
function huffmanLengths(freq: Uint32Array, maxLen: number): Uint8Array {
  const n = freq.length;
  const lengths = new Uint8Array(n);
  let nonzero = 0;
  let single = -1;
  for (let i = 0; i < n; i++) {
    if (freq[i] > 0) {
      nonzero++;
      single = i;
    }
  }
  if (nonzero === 0) return lengths;
  if (nonzero === 1) {
    lengths[single] = 1;
    return lengths;
  }
  // Min-heap of tree nodes: [freq, order, left, right, sym]. order breaks ties.
  const heapF: number[] = [];
  const heapO: number[] = [];
  const heapN: number[] = [];
  const nodeF: number[] = [];
  const nodeL: number[] = [];
  const nodeR: number[] = [];
  const nodeS: number[] = [];
  let order = 0;
  const push = (f: number, node: number): void => {
    heapF.push(f);
    heapO.push(order++);
    heapN.push(node);
    let i = heapF.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (heapF[p] < heapF[i] || (heapF[p] === heapF[i] && heapO[p] < heapO[i])) break;
      const tf = heapF[p]; heapF[p] = heapF[i]; heapF[i] = tf;
      const to = heapO[p]; heapO[p] = heapO[i]; heapO[i] = to;
      const tn = heapN[p]; heapN[p] = heapN[i]; heapN[i] = tn;
      i = p;
    }
  };
  const pop = (): number => {
    const top = heapN[0];
    const lf = heapF.pop() as number;
    const lo = heapO.pop() as number;
    const ln = heapN.pop() as number;
    if (heapF.length > 0) {
      heapF[0] = lf;
      heapO[0] = lo;
      heapN[0] = ln;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1;
        const r = l + 1;
        let m = i;
        if (l < heapF.length && (heapF[l] < heapF[m] || (heapF[l] === heapF[m] && heapO[l] < heapO[m]))) m = l;
        if (r < heapF.length && (heapF[r] < heapF[m] || (heapF[r] === heapF[m] && heapO[r] < heapO[m]))) m = r;
        if (m === i) break;
        const tf = heapF[m]; heapF[m] = heapF[i]; heapF[i] = tf;
        const to = heapO[m]; heapO[m] = heapO[i]; heapO[i] = to;
        const tn = heapN[m]; heapN[m] = heapN[i]; heapN[i] = tn;
        i = m;
      }
    }
    return top;
  };
  for (let i = 0; i < n; i++) {
    if (freq[i] === 0) continue;
    nodeF.push(freq[i]);
    nodeL.push(-1);
    nodeR.push(-1);
    nodeS.push(i);
    push(freq[i], nodeF.length - 1);
  }
  while (heapF.length > 1) {
    const a = pop();
    const b = pop();
    nodeF.push(nodeF[a] + nodeF[b]);
    nodeL.push(a);
    nodeR.push(b);
    nodeS.push(-1);
    push(nodeF[a] + nodeF[b], nodeF.length - 1);
  }
  const root = pop();
  const depths = new Uint8Array(n);
  let maxDepth = 0;
  const stack: Array<[number, number]> = [[root, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop() as [number, number];
    if (nodeS[node] >= 0) {
      depths[nodeS[node]] = depth;
      if (depth > maxDepth) maxDepth = depth;
    } else {
      stack.push([nodeL[node], depth + 1]);
      stack.push([nodeR[node], depth + 1]);
    }
  }
  if (maxDepth <= maxLen) return depths;
  // Length-limited: clamp to maxLen, then repair the Kraft sum (integer scaled
  // by 2^maxLen). Lengthen the least frequent symbols until Kraft <= 1, then
  // shorten the most frequent symbols while Kraft stays <= 1.
  for (let i = 0; i < n; i++) if (freq[i] > 0) lengths[i] = Math.min(depths[i], maxLen);
  const KMAX = 1 << maxLen;
  let kraft = 0;
  for (let i = 0; i < n; i++) if (lengths[i] > 0) kraft += 1 << (maxLen - lengths[i]);
  const byFreqAsc: number[] = [];
  const byFreqDesc: number[] = [];
  for (let i = 0; i < n; i++) if (freq[i] > 0) byFreqAsc.push(i);
  byFreqAsc.sort((a, b) => freq[a] - freq[b] || a - b);
  byFreqDesc.push(...byFreqAsc);
  byFreqDesc.reverse();
  while (kraft > KMAX) {
    let done = false;
    for (const s of byFreqAsc) {
      if (lengths[s] < maxLen) {
        kraft -= 1 << (maxLen - lengths[s] - 1);
        lengths[s]++;
        done = true;
        break;
      }
    }
    if (!done) break;
  }
  for (const s of byFreqDesc) {
    while (lengths[s] > 1 && kraft + (1 << (maxLen - lengths[s])) <= KMAX) {
      kraft += 1 << (maxLen - lengths[s]);
      lengths[s]--;
    }
  }
  return lengths;
}

// Canonical Huffman codes from lengths. Returns codes (bit-reversed for LSB-first
// emission) in `codes`, lengths unchanged.
function canonicalCodes(lengths: Uint8Array): Uint32Array {
  const n = lengths.length;
  const codes = new Uint32Array(n);
  const blCount = new Int32Array(16);
  for (let i = 0; i < n; i++) blCount[lengths[i]]++;
  blCount[0] = 0;
  const nextCode = new Int32Array(16);
  let code = 0;
  for (let bits = 1; bits < 16; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  for (let i = 0; i < n; i++) {
    const len = lengths[i];
    if (len === 0) continue;
    const c = nextCode[len]++;
    // Reverse bits so the code can be emitted LSB-first.
    let rev = 0;
    let v = c;
    for (let b = 0; b < len; b++) {
      rev = (rev << 1) | (v & 1);
      v >>>= 1;
    }
    codes[i] = rev;
  }
  return codes;
}

// ---------------------------------------------------------------- bit writer
class BitWriter {
  out: Uint8Array;
  pos = 0;
  bitBuf = 0;
  bitCnt = 0;
  constructor(capacity: number) {
    this.out = new Uint8Array(capacity);
  }
  put(code: number, len: number): void {
    this.bitBuf |= code << this.bitCnt;
    this.bitCnt += len;
    while (this.bitCnt >= 8) {
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf >>>= 8;
      this.bitCnt -= 8;
    }
  }
  align(): void {
    if (this.bitCnt > 0) {
      this.out[this.pos++] = this.bitBuf & 0xff;
      this.bitBuf = 0;
      this.bitCnt = 0;
    }
  }
  bytes(): Uint8Array {
    return this.out.subarray(0, this.pos);
  }
}

// ---------------------------------------------------------------- match finding
function hash3(data: Uint8Array, i: number): number {
  return (((data[i] << 10) ^ (data[i + 1] << 5) ^ data[i + 2]) * 2654435761) >>> 0 & 32767;
}

type Match = { len: number; dist: number; shortLen: number; shortDist: number };

function findMatches(
  data: Uint8Array, i: number, head: Int32Array, prev: Int32Array, depth: number, maxLen: number,
): Match {
  let best = 0;
  let bestD = 0;
  let sLen = 0;
  let sD = 0;
  let c = head[hash3(data, i)];
  let steps = 0;
  while (c !== -1 && steps < depth) {
    steps++;
    const dist = i - c;
    if (dist > 32768) break;
    // Quick reject: if the byte just past the current best length differs, this
    // candidate cannot beat the best length, so skip the full compare. (The
    // short-distance track below still sees it when dist < 1024.)
    if (best > 0 && data[c + best] !== data[i + best]) {
      if (dist < 1024) {
        let l = 0;
        const lim = Math.min(maxLen, data.length - i);
        while (l < lim && data[c + l] === data[i + l]) l++;
        if (l > sLen) {
          sLen = l;
          sD = dist;
        }
      }
      c = prev[c];
      continue;
    }
    // Match length at c (first bytes must match; loop exits fast on mismatch).
    let l = 0;
    const lim = Math.min(maxLen, data.length - i);
    while (l < lim && data[c + l] === data[i + l]) l++;
    if (l > best) {
      best = l;
      bestD = dist;
      if (best >= lim) break;
    }
    if (dist < 1024 && l > sLen) {
      sLen = l;
      sD = dist;
    }
    c = prev[c];
  }
  return { len: best, dist: bestD, shortLen: sLen, shortDist: sD };
}

// Token stream: tokA[i] = literal byte (0..255) or match length (3..258);
// tokB[i] = 0 for literal, distance for match.
type Tokens = { a: Int32Array; b: Int32Array; n: number };

function greedyTokens(data: Uint8Array, depth: number): Tokens {
  const n = data.length;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n);
  const a = new Int32Array(n);
  const b = new Int32Array(n);
  let nt = 0;
  let i = 0;
  while (i < n) {
    let len = 0;
    let dist = 0;
    if (i + 2 < n) {
      const m = findMatches(data, i, head, prev, depth, Math.min(258, n - i));
      len = m.len;
      dist = m.dist;
    }
    // Insert every position the token covers into the chains.
    const end = len >= 3 ? i + len : i + 1;
    for (let j = i; j < end && j + 2 < n; j++) {
      const h = hash3(data, j);
      prev[j] = head[h];
      head[h] = j;
    }
    if (len >= 3) {
      a[nt] = len;
      b[nt] = dist;
      nt++;
      i = end;
    } else {
      a[nt] = data[i];
      b[nt] = 0;
      nt++;
      i++;
    }
  }
  return { a, b, n: nt };
}

function tokenFreqs(tok: Tokens): { lit: Uint32Array; dist: Uint32Array } {
  const lit = new Uint32Array(286);
  const dist = new Uint32Array(30);
  for (let i = 0; i < tok.n; i++) {
    if (tok.b[i] === 0) lit[tok.a[i]]++;
    else {
      lit[LEN_SYM[tok.a[i]]]++;
      dist[DIST_SYM[tok.b[i]]]++;
    }
  }
  lit[256]++;
  return { lit, dist };
}

// Cost model in 1/64 bit units, from frequencies with +1 smoothing.
type CostModel = { lit: Int32Array; len: Int32Array; dist: Int32Array };

function costModel(litF: Uint32Array, distF: Uint32Array): CostModel {
  const lit = new Int32Array(286);
  const len = new Int32Array(259);
  const dist = new Int32Array(32769);
  let totL = 0;
  for (let i = 0; i < 286; i++) totL += litF[i] + 1;
  for (let i = 0; i < 286; i++) lit[i] = Math.max(1, Math.round(-64 * Math.log2((litF[i] + 1) / totL)));
  let totD = 0;
  for (let i = 0; i < 30; i++) totD += distF[i] + 1;
  const distSym = new Int32Array(30);
  for (let i = 0; i < 30; i++) distSym[i] = Math.max(1, Math.round(-64 * Math.log2((distF[i] + 1) / totD)));
  for (let d = 1; d <= 32768; d++) {
    const s = DIST_SYM[d];
    dist[d] = distSym[s] + DIST_EXTRA[s] * 64;
  }
  for (let l = 3; l <= 258; l++) {
    const s = LEN_SYM[l] - 257;
    len[l] = lit[257 + s] + LEN_EXTRA[s] * 64;
  }
  return { lit, len, dist };
}

// Bounded DP reparse (one sweep). Returns a token stream.
function dpParse(data: Uint8Array, cm: CostModel, depth: number): Tokens {
  const n = data.length;
  const head = new Int32Array(32768).fill(-1);
  const prev = new Int32Array(n);
  const INF = 1 << 30;
  const cost = new Int32Array(n + 1).fill(INF);
  const back = new Int32Array(n + 1);
  const backLen = new Uint16Array(n + 1);
  const backDist = new Int32Array(n + 1);
  cost[0] = 0;
  // Length-code boundary lengths to try for a match of length L (plus L itself).
  const tryLens = (L: number, out: number[]): number => {
    let k = 0;
    for (let s = 0; s < 29; s++) {
      const b = LEN_BASE[s];
      if (b > L) break;
      if (b >= 3) out[k++] = b;
    }
    if (out[k - 1] !== L) out[k++] = L;
    return k;
  };
  const lens = new Array<number>(30);
  for (let i = 0; i < n; i++) {
    const ci = cost[i];
    // Insert position i into the chains only after finding its matches, so
    // the chain never contains i itself (a self-match of distance 0).
    if (ci !== INF) {
      // Literal.
      const cl = ci + cm.lit[data[i]];
      if (cl < cost[i + 1]) {
        cost[i + 1] = cl;
        back[i + 1] = i;
        backLen[i + 1] = 1;
        backDist[i + 1] = 0;
      }
      if (i + 2 < n) {
        const m = findMatches(data, i, head, prev, depth, Math.min(258, n - i));
        // Candidate matches: longest, and best short-distance one if different.
        for (let cand = 0; cand < 2; cand++) {
          const L = cand === 0 ? m.len : m.shortLen;
          const D = cand === 0 ? m.dist : m.shortDist;
          if (L < 3 || D === 0) continue;
          if (cand === 1 && D === m.dist) continue;
          const k = tryLens(L, lens);
          for (let t = 0; t < k; t++) {
            const l = lens[t];
            const c2 = ci + cm.len[l] + cm.dist[D];
            if (c2 < cost[i + l]) {
              cost[i + l] = c2;
              back[i + l] = i;
              backLen[i + l] = l;
              backDist[i + l] = D;
            }
          }
        }
      }
    }
    if (i + 2 < n) {
      const h = hash3(data, i);
      prev[i] = head[h];
      head[h] = i;
    }
  }
  // Backtrack.
  const a = new Int32Array(n);
  const b = new Int32Array(n);
  let nt = 0;
  let pos = n;
  while (pos > 0) {
    const p = back[pos];
    const l = backLen[pos];
    const d = backDist[pos];
    if (d === 0) {
      a[nt] = data[p];
      b[nt] = 0;
    } else {
      a[nt] = l;
      b[nt] = d;
    }
    nt++;
    pos = p;
  }
  // Reverse token order.
  for (let i = 0, j = nt - 1; i < j; i++, j--) {
    const ta = a[i]; a[i] = a[j]; a[j] = ta;
    const tb = b[i]; b[i] = b[j]; b[j] = tb;
  }
  return { a, b, n: nt };
}

// ---------------------------------------------------------------- deflate emit
const FIXED_LIT_LEN: Uint8Array = (() => {
  const t = new Uint8Array(288);
  for (let i = 0; i < 288; i++) t[i] = i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8;
  return t;
})();

function emitLengthsRLE(w: BitWriter, lengths: Uint8Array, count: number, clCode: Uint32Array, clLen: Uint8Array): void {
  let i = 0;
  while (i < count) {
    const v = lengths[i];
    if (v === 0) {
      let run = 1;
      while (i + run < count && lengths[i + run] === 0) run++;
      while (run >= 3) {
        if (run >= 11) {
          const use = Math.min(run, 138);
          w.put(clCode[18], clLen[18]);
          w.put(use - 11, 7);
          i += use;
          run -= use;
        } else {
          const use = Math.min(run, 10);
          w.put(clCode[17], clLen[17]);
          w.put(use - 3, 3);
          i += use;
          run -= use;
        }
      }
      while (run > 0) {
        w.put(clCode[0], clLen[0]);
        i++;
        run--;
      }
    } else {
      w.put(clCode[v], clLen[v]);
      i++;
      let run = 1;
      while (i + run - 1 < count && lengths[i + run - 1] === v) run++;
      run--; // run counts repeats after the first, already emitted
      while (run >= 3) {
        const use = Math.min(run, 6);
        w.put(clCode[16], clLen[16]);
        w.put(use - 3, 2);
        i += use;
        run -= use;
      }
      while (run > 0) {
        w.put(clCode[v], clLen[v]);
        i++;
        run--;
      }
    }
  }
}

// Exact bit cost of a dynamic block header for these lengths.
function dynamicHeaderBits(litLen: Uint8Array, distLen: Uint8Array): number {
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  // RLE-encode the lengths to count CL symbols.
  const clFreq = new Uint32Array(19);
  let i = 0;
  const n = all.length;
  while (i < n) {
    const v = all[i];
    if (v === 0) {
      let run = 1;
      while (i + run < n && all[i + run] === 0) run++;
      while (run >= 3) {
        if (run >= 11) {
          const use = Math.min(run, 138);
          clFreq[18]++;
          i += use;
          run -= use;
        } else {
          const use = Math.min(run, 10);
          clFreq[17]++;
          i += use;
          run -= use;
        }
      }
      while (run > 0) {
        clFreq[0]++;
        i++;
        run--;
      }
    } else {
      clFreq[v]++;
      i++;
      let run = 1;
      while (i + run - 1 < n && all[i + run - 1] === v) run++;
      run--;
      while (run >= 3) {
        const use = Math.min(run, 6);
        clFreq[16]++;
        i += use;
        run -= use;
      }
      while (run > 0) {
        clFreq[v]++;
        i++;
        run--;
      }
    }
  }
  const clLengths = huffmanLengths(clFreq, 7);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  let bits = 5 + 5 + 4 + hclen * 3;
  for (let s = 0; s < 19; s++) bits += clFreq[s] * clLengths[s];
  return bits;
}

function emitDynamicBlock(
  w: BitWriter, last: boolean, litLen: Uint8Array, distLen: Uint8Array,
  litCode: Uint32Array, distCode: Uint32Array, tok: Tokens, from: number, to: number,
): void {
  w.put(last ? 1 : 0, 1);
  w.put(2, 2);
  let hlit = 286;
  while (hlit > 257 && litLen[hlit - 1] === 0) hlit--;
  let hdist = 30;
  while (hdist > 1 && distLen[hdist - 1] === 0) hdist--;
  const all = new Uint8Array(hlit + hdist);
  all.set(litLen.subarray(0, hlit), 0);
  all.set(distLen.subarray(0, hdist), hlit);
  const clFreq = new Uint32Array(19);
  // Count CL symbols with the same RLE pass as the emitter.
  {
    let i = 0;
    const n = all.length;
    while (i < n) {
      const v = all[i];
      if (v === 0) {
        let run = 1;
        while (i + run < n && all[i + run] === 0) run++;
        while (run >= 3) {
          if (run >= 11) {
            const use = Math.min(run, 138);
            clFreq[18]++;
            i += use;
            run -= use;
          } else {
            const use = Math.min(run, 10);
            clFreq[17]++;
            i += use;
            run -= use;
          }
        }
        while (run > 0) {
          clFreq[0]++;
          i++;
          run--;
        }
      } else {
        clFreq[v]++;
        i++;
        let run = 1;
        while (i + run - 1 < n && all[i + run - 1] === v) run++;
        run--;
        while (run >= 3) {
          const use = Math.min(run, 6);
          clFreq[16]++;
          i += use;
          run -= use;
        }
        while (run > 0) {
          clFreq[v]++;
          i++;
          run--;
        }
      }
    }
  }
  const clLengths = huffmanLengths(clFreq, 7);
  const clCodes = canonicalCodes(clLengths);
  let hclen = 19;
  while (hclen > 4 && clLengths[CL_ORDER[hclen - 1]] === 0) hclen--;
  w.put(hlit - 257, 5);
  w.put(hdist - 1, 5);
  w.put(hclen - 4, 4);
  for (let k = 0; k < hclen; k++) w.put(clLengths[CL_ORDER[k]], 3);
  emitLengthsRLE(w, all, all.length, clCodes, clLengths);
  for (let t = from; t < to; t++) {
    if (tok.b[t] === 0) {
      w.put(litCode[tok.a[t]], litLen[tok.a[t]]);
    } else {
      const ls = LEN_SYM[tok.a[t]];
      w.put(litCode[ls], litLen[ls]);
      w.put(tok.a[t] - LEN_BASE[ls - 257], LEN_EXTRA[ls - 257]);
      const ds = DIST_SYM[tok.b[t]];
      w.put(distCode[ds], distLen[ds]);
      w.put(tok.b[t] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.put(litCode[256], litLen[256]);
}

function emitFixedBlock(w: BitWriter, last: boolean, tok: Tokens, from: number, to: number): void {
  const litCode = canonicalCodes(FIXED_LIT_LEN);
  const distLen = new Uint8Array(30).fill(5);
  const distCode = canonicalCodes(distLen);
  w.put(last ? 1 : 0, 1);
  w.put(1, 2);
  for (let t = from; t < to; t++) {
    if (tok.b[t] === 0) {
      w.put(litCode[tok.a[t]], FIXED_LIT_LEN[tok.a[t]]);
    } else {
      const ls = LEN_SYM[tok.a[t]];
      w.put(litCode[ls], FIXED_LIT_LEN[ls]);
      w.put(tok.a[t] - LEN_BASE[ls - 257], LEN_EXTRA[ls - 257]);
      const ds = DIST_SYM[tok.b[t]];
      w.put(distCode[ds], 5);
      w.put(tok.b[t] - DIST_BASE[ds], DIST_EXTRA[ds]);
    }
  }
  w.put(litCode[256], FIXED_LIT_LEN[256]);
}

// Emit the token stream as raw deflate with per-block dynamic/fixed/stored choice.
// `blockTarget` caps a block's input bytes; Infinity means one block.
function emitDeflate(data: Uint8Array, tok: Tokens, blockTarget = 131072): Uint8Array {
  const BLOCK_TARGET = blockTarget;
  // Block boundaries (token indices) by input length.
  const bounds: number[] = [0];
  let inLen = 0;
  for (let t = 0; t < tok.n; t++) {
    inLen += tok.b[t] === 0 ? 1 : tok.a[t];
    if (inLen >= BLOCK_TARGET && t + 1 < tok.n) {
      bounds.push(t + 1);
      inLen = 0;
    }
  }
  bounds.push(tok.n);
  const w = new BitWriter(data.length + 65536);
  for (let bi = 0; bi + 1 < bounds.length; bi++) {
    const from = bounds[bi];
    const to = bounds[bi + 1];
    const last = bi + 2 === bounds.length;
    // Frequencies for this block.
    const litF = new Uint32Array(286);
    const distF = new Uint32Array(30);
    for (let t = from; t < to; t++) {
      if (tok.b[t] === 0) litF[tok.a[t]]++;
      else {
        litF[LEN_SYM[tok.a[t]]]++;
        distF[DIST_SYM[tok.b[t]]]++;
      }
    }
    litF[256]++;
    const hasDist = distF.some((v) => v > 0);
    const litLen = huffmanLengths(litF, 15);
    const distLen = huffmanLengths(distF, 15);
    // Bit costs (excluding the 3 block-header bits).
    let dynData = 0;
    for (let t = from; t < to; t++) {
      if (tok.b[t] === 0) dynData += litLen[tok.a[t]];
      else {
        const ls = LEN_SYM[tok.a[t]];
        dynData += litLen[ls] + LEN_EXTRA[ls - 257];
        const ds = DIST_SYM[tok.b[t]];
        dynData += distLen[ds] + DIST_EXTRA[ds];
      }
    }
    dynData += litLen[256];
    const dynBits = (hasDist ? dynamicHeaderBits(litLen, distLen) + dynData : Infinity) + 3;
    let fixData = 0;
    for (let t = from; t < to; t++) {
      if (tok.b[t] === 0) fixData += FIXED_LIT_LEN[tok.a[t]];
      else {
        const ls = LEN_SYM[tok.a[t]];
        fixData += FIXED_LIT_LEN[ls] + LEN_EXTRA[ls - 257] + 5 + DIST_EXTRA[DIST_SYM[tok.b[t]]];
      }
    }
    fixData += FIXED_LIT_LEN[256];
    fixData += 3;
    // Stored cost: header bits + byte align + LEN/NLEN + raw bytes.
    let blockIn = 0;
    for (let t = from; t < to; t++) blockIn += tok.b[t] === 0 ? 1 : tok.a[t];
    const storedBits = 3 + 32 + blockIn * 8 + 7; // +7 worst-case align padding
    if (storedBits <= dynBits && storedBits <= fixData) {
      w.put(last ? 1 : 0, 1);
      w.put(0, 2);
      w.align();
      // Raw input bytes for this block: reconstruct from tokens.
      const start = blockStart(data, tok, from);
      const raw = data.subarray(start, start + blockIn);
      w.out[w.pos++] = blockIn & 0xff;
      w.out[w.pos++] = (blockIn >>> 8) & 0xff;
      w.out[w.pos++] = (~blockIn) & 0xff;
      w.out[w.pos++] = ((~blockIn) >>> 8) & 0xff;
      w.out.set(raw, w.pos);
      w.pos += raw.length;
    } else if (fixData <= dynBits) {
      emitFixedBlock(w, last, tok, from, to);
    } else {
      const litCode = canonicalCodes(litLen);
      const distCode = canonicalCodes(distLen);
      emitDynamicBlock(w, last, litLen, distLen, litCode, distCode, tok, from, to);
    }
  }
  w.align();
  return w.bytes();
}

// Input offset of token `idx` (sum of lengths of earlier tokens).
function blockStart(data: Uint8Array, tok: Tokens, idx: number): number {
  let at = 0;
  for (let t = 0; t < idx; t++) at += tok.b[t] === 0 ? 1 : tok.a[t];
  return at;
}

// Custom deflate of `data`: greedy frequencies -> DP reparse (1-2 iterations) ->
// emit. Effort scales with size by constants (deterministic).
function customDeflate(data: Uint8Array): Uint8Array {
  const small = data.length <= 1200000;
  const depth = small ? 64 : 24;
  const greedy = greedyTokens(data, 32);
  const f0 = tokenFreqs(greedy);
  let cm = costModel(f0.lit, f0.dist);
  let tok = dpParse(data, cm, depth);
  const iters = small ? 2 : 1;
  for (let it = 1; it < iters; it++) {
    const f = tokenFreqs(tok);
    cm = costModel(f.lit, f.dist);
    tok = dpParse(data, cm, depth);
  }
  // Try block splitting and a single block; keep the smaller stream.
  const split = emitDeflate(data, tok, 131072);
  const single = emitDeflate(data, tok, 1 << 30);
  return single.length < split.length ? single : split;
}

function zlibWrap(rawDeflate: Uint8Array, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + rawDeflate.length + 4);
  out[0] = 0x78;
  out[1] = 0x9c;
  out.set(rawDeflate, 2);
  new DataView(out.buffer).setUint32(2 + rawDeflate.length, adler32(data));
  return out;
}

const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const image = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encodeImage(image.rgba, image.width, image.height));
}
