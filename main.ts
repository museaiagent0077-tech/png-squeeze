// PNG Squeeze — a lossless PNG optimizer for make.fun's png-squeeze-01-run-20261127.
//
// One program, node /bot/main.ts, answers a set of 8 screenshots (1280x720 RGBA): it reads
// /input/<id>/image.png and writes /output/<id>/image.png, the same pixels, in as few bytes as
// it can. How it squeezes:
//
//   1. Colour-type reduction. The house baseline writes every image as RGBA; most of these
//      screenshots hold far less. An image with at most 256 colours becomes a palette image
//      (1 byte a pixel, PLTE + a short tRNS); an all-grey image becomes grey (1 byte a pixel)
//      or grey+alpha; an opaque image drops its alpha channel; and an image whose only
//      transparency is one exact value keys that value with tRNS instead of an alpha channel.
//      Palette entries are tried in two orders (by count, by luminance), because the order
//      changes how well the filters below predict neighbouring pixels.
//   2. Per-row filter search. For every form, each row is tried under the five PNG filters and
//      the choice is made three ways: the minimum-sum heuristic, the fewest-distinct-pairs
//      heuristic, and brute force — each row actually deflated after the 32 KiB written before
//      it, the smallest kept. Fixed one-filter-for-every-row choices are tried too.
//   3. Deflate. Every candidate is weighed by a real zlib stream (level 6 for the screen), and
//      the winner is written with the smallest of several level-9 streams (default and
//      filtered strategies, two memory levels).
//
// Everything is fixed work: no clock reads, no randomness, no environment-dependent choices,
// so two executions write the same bytes. Node's built-ins only; nothing is installed.
//
// The PNG codec pieces (CRC-32, chunk layout, the five filters, unfiltering) follow the PNG
// specification; the decoder reads every colour type the contest's checker accepts.

import { createDeflate, deflateSync, inflateSync, constants } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const WIDTH = 1280;
const HEIGHT = 720;

// ---------------------------------------------------------------- CRC-32 (PNG's)

const CRC_TABLE: Int32Array = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG writing

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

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
  d[8] = 8; // bit depth
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG decoding

type Decoded =
  | { ok: true; width: number; height: number; rgba: Uint8Array }
  | { ok: false; why: string };

const CHANNELS: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function decodePng(bytes: Uint8Array): Decoded {
  if (bytes.length < 8) return { ok: false, why: 'short file' };
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) return { ok: false, why: 'bad signature' };
  let at = 8;
  let width = 0;
  let height = 0;
  let colourType = -1;
  let plte: Uint8Array | null = null;
  let trns: Uint8Array | null = null;
  const idat: number[] = [];
  let sawIEND = false;
  while (at + 8 <= bytes.length) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    const dataAt = at + 8;
    if (dataAt + len + 4 > bytes.length) return { ok: false, why: 'truncated chunk' };
    const data = bytes.subarray(dataAt, dataAt + len);
    if (type === 'IHDR') {
      width = view.getUint32(dataAt);
      height = view.getUint32(dataAt + 4);
      if (data[8] !== 8 || data[12] !== 0) return { ok: false, why: 'unsupported IHDR' };
      colourType = data[9];
      if (!(colourType in CHANNELS)) return { ok: false, why: 'unsupported colour type' };
    } else if (type === 'PLTE') {
      plte = data.slice();
    } else if (type === 'tRNS') {
      trns = data.slice();
    } else if (type === 'IDAT') {
      for (let i = 0; i < data.length; i++) idat.push(data[i]);
    } else if (type === 'IEND') {
      sawIEND = true;
      break;
    } else {
      return { ok: false, why: 'unexpected chunk ' + type };
    }
    at = dataAt + len + 4;
  }
  if (!sawIEND || colourType < 0) return { ok: false, why: 'missing IHDR/IEND' };
  const channels = CHANNELS[colourType];
  const stride = width * channels;
  const raw = inflateSync(new Uint8Array(idat));
  if (raw.length !== height * (stride + 1)) return { ok: false, why: 'bad inflated size' };
  // Unfilter into samples.
  const samples = new Uint8Array(height * stride);
  const bpp = colourType === 3 ? 1 : channels;
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    const out = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[x - bpp] : 0;
      const b = prev === null ? 0 : prev[x];
      const c = prev === null || x < bpp ? 0 : prev[x - bpp];
      let pred = 0;
      if (filter === 1) pred = a;
      else if (filter === 2) pred = b;
      else if (filter === 3) pred = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      out[x] = (row[x] + pred) & 0xff;
    }
  }
  // Expand samples to RGBA.
  const rgba = new Uint8Array(width * height * 4);
  if (colourType === 6) {
    rgba.set(samples);
  } else if (colourType === 2) {
    for (let i = 0, s = 0, d = 0; i < width * height; i++, s += 3, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s + 1];
      rgba[d + 2] = samples[s + 2];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 0) {
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      rgba[d] = samples[i];
      rgba[d + 1] = samples[i];
      rgba[d + 2] = samples[i];
      rgba[d + 3] = 255;
    }
  } else if (colourType === 4) {
    for (let i = 0, s = 0, d = 0; i < width * height; i++, s += 2, d += 4) {
      rgba[d] = samples[s];
      rgba[d + 1] = samples[s];
      rgba[d + 2] = samples[s];
      rgba[d + 3] = samples[s + 1];
    }
  } else {
    // Palette: PLTE is required, tRNS optional (missing entries are opaque).
    if (plte === null) return { ok: false, why: 'palette without PLTE' };
    for (let i = 0, d = 0; i < width * height; i++, d += 4) {
      const idx = samples[i] * 3;
      rgba[d] = plte[idx];
      rgba[d + 1] = plte[idx + 1];
      rgba[d + 2] = plte[idx + 2];
      rgba[d + 3] = trns !== null && samples[i] < trns.length ? trns[samples[i]] : 255;
    }
  }
  return { ok: true, width, height, rgba };
}

// ---------------------------------------------------------------- PNG filters

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

/** Row `cur` (stride samples, `bpp` bytes a pixel, `prev` the row above or null) filtered by `type` into `out`. */
function filterRow(type: number, cur: Uint8Array, prev: Uint8Array | null, bpp: number, out: Uint8Array): void {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    if (prev === null) out.set(cur);
    else for (let i = 0; i < n; i++) out[i] = cur[i] - prev[i];
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      out[i] = cur[i] - ((a + b) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev === null || i < bpp ? 0 : prev[i - bpp];
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

/** The PNG specification's minimum-sum cost of a filtered row: the sum of the absolute values of its signed bytes. */
function signedSum(row: Uint8Array): number {
  let sum = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    sum += v < 128 ? v : 256 - v;
  }
  return sum;
}

// ---------------------------------------------------------------- Image analysis

type Colour = { key: number; r: number; g: number; b: number; a: number; count: number };

type Analysis = { opaque: boolean; grey: boolean; colours: Colour[] | null };

function analyse(rgba: Uint8Array): Analysis {
  const n = rgba.length >>> 2;
  let opaque = true;
  let grey = true;
  const counts = new Map<number, Colour>();
  let many = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (a !== 255) opaque = false;
    if (r !== g || r !== b) grey = false;
    if (!many) {
      // An exact numeric key for the colour (r,g,b,a), safe in a double.
      const key = r * 16777216 + g * 65536 + b * 256 + a;
      const found = counts.get(key);
      if (found === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(key, { key, r, g, b, a, count: 1 });
      } else found.count++;
    }
  }
  return { opaque, grey, colours: many ? null : [...counts.values()] };
}

/**
 * The one fully transparent value (a grey sample, or an RGB triple) the image may key with
 * tRNS instead of an alpha channel: every pixel is opaque or that exact value at alpha 0, and
 * no opaque pixel holds that value. -1 when there is none.
 */
function transparentKey(rgba: Uint8Array, grey: boolean): number {
  let key = -1;
  for (let d = 0; d < rgba.length; d += 4) {
    const a = rgba[d + 3];
    if (a === 255) continue;
    if (a !== 0) return -1;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (key === -1) key = v;
    else if (key !== v) return -1;
  }
  if (key === -1) return -1;
  for (let d = 0; d < rgba.length; d += 4) {
    if (rgba[d + 3] !== 255) continue;
    const v = grey ? rgba[d] : (rgba[d] << 16) | (rgba[d + 1] << 8) | rgba[d + 2];
    if (v === key) return -1;
  }
  return key;
}

/** The image's samples in colour type `ct` (0, 2 or 4; 6 is the RGBA itself) from its RGBA. */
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

// ---------------------------------------------------------------- Palette forms

/** Palette entries in the order a trial writes them: transparent ones first (by alpha), then by `order`. */
function paletteOrder(colours: Colour[], order: 'count' | 'luminance'): Colour[] {
  const lum = (c: Colour): number => 299 * c.r + 587 * c.g + 114 * c.b;
  return [...colours].sort((x, y) => {
    const tx = x.a === 255 ? 1 : 0;
    const ty = y.a === 255 ? 1 : 0;
    if (tx !== ty) return tx - ty;
    if (tx === 0 && x.a !== y.a) return x.a - y.a;
    if (order === 'luminance') return lum(x) - lum(y) || x.key - y.key;
    return y.count - x.count || x.key - y.key;
  });
}

type Palette = { plte: Uint8Array; trns: Uint8Array | null; indices: Uint8Array };

function paletteForm(rgba: Uint8Array, colours: Colour[], order: 'count' | 'luminance'): Palette {
  const entries = paletteOrder(colours, order);
  const index = new Map<number, number>();
  entries.forEach((c, i) => index.set(c.key, i));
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
  const indices = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const key = rgba[d] * 16777216 + rgba[d + 1] * 65536 + rgba[d + 2] * 256 + rgba[d + 3];
    indices[i] = index.get(key) as number;
  }
  return { plte, trns, indices };
}

// ---------------------------------------------------------------- Forms

type FilterChoice = number | 'minsum' | 'pairs' | 'brute';

type Form = {
  colourType: number;
  bpp: number;
  samples: Uint8Array;
  plte: Uint8Array | null;
  trns: Uint8Array | null;
  filters: FilterChoice[];
};

const CHANNEL_FILTERS: FilterChoice[] = [0, 1, 2, 3, 4, 'minsum', 'pairs', 'brute'];

/** Every lossless form an image can be written in, with the filter choices each is screened with. */
function formsOf(rgba: Uint8Array): Form[] {
  const { opaque, grey, colours } = analyse(rgba);
  const forms: Form[] = [];
  if (colours !== null) {
    for (const order of ['count', 'luminance'] as const) {
      const p = paletteForm(rgba, colours, order);
      forms.push({
        colourType: 3,
        bpp: 1,
        samples: p.indices,
        plte: p.plte,
        trns: p.trns,
        filters: order === 'count' ? [0] : [0, 'minsum', 'brute'],
      });
    }
    // A palette holds a non-grey image in a third of the bytes of RGB or less, so no RGB form is tried.
    if (!grey) return forms;
  }
  const key = opaque ? -1 : transparentKey(rgba, grey);
  let ct: number;
  let trns: Uint8Array | null = null;
  if (grey) {
    ct = opaque || key !== -1 ? 0 : 4;
    if (key !== -1) trns = Uint8Array.of(0, key);
  } else {
    ct = opaque || key !== -1 ? 2 : 6;
    if (key !== -1) trns = Uint8Array.of(0, key >>> 16, 0, (key >>> 8) & 0xff, 0, key & 0xff);
  }
  const bpp = ct === 0 ? 1 : ct === 4 ? 2 : ct === 2 ? 3 : 4;
  forms.push({ colourType: ct, bpp, samples: samplesOf(rgba, ct), plte: null, trns, filters: CHANNEL_FILTERS });
  return forms;
}

/** The bytes a form's PLTE and tRNS chunks take in its file (12 bytes of length, type and CRC around each). */
function chunkOverhead(form: Form): number {
  return (form.plte === null ? 0 : 12 + form.plte.length) + (form.trns === null ? 0 : 12 + form.trns.length);
}

// ---------------------------------------------------------------- Filtering

/** How many bytes written before a row brute force compresses its trials after. */
const BRUTE_CONTEXT = 32768;
/** The zlib level brute force weighs a row's trials at. */
const BRUTE_LEVEL = 4;

/** The fewest-distinct-pairs heuristic's cost: distinct pairs of neighbouring bytes in a filtered row. */
function pairsOf(row: Uint8Array, seen: Uint32Array, stamp: number): number {
  let n = 0;
  for (let i = 1; i < row.length; i++) {
    const pair = (row[i - 1] << 8) | row[i];
    if (seen[pair] !== stamp) {
      seen[pair] = stamp;
      n++;
    }
  }
  return n;
}

/**
 * The raw data of an image of `samples` (height rows of width x bpp samples), each row behind
 * its filter byte, by `choice`: a filter type (0 to 4) for every row, or 'minsum', 'pairs' or
 * 'brute' per row (the lower type on a tie).
 */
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
      if (choice === 'minsum') cost = signedSum(trial[t].subarray(1));
      else if (choice === 'pairs') cost = pairsOf(trial[t].subarray(1), seen, ++stamp);
      else {
        cost = deflateSync(
          trial[t],
          before.length === 0
            ? { level: BRUTE_LEVEL, memLevel: 9 }
            : { level: BRUTE_LEVEL, memLevel: 9, dictionary: before },
        ).length;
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

// ---------------------------------------------------------------- Screening and writing

/** The zlib setting every candidate is screened by. */
const SCREEN = { level: 6, memLevel: 8 };

type Winner = { form: Form; data: Uint8Array; zlib: Uint8Array; bytes: number };

/** The screen's winner for an image: its form, its filtered data, and its screened zlib stream. */
function screen(rgba: Uint8Array): Winner {
  let best: Winner | null = null;
  for (const form of formsOf(rgba)) {
    const overhead = chunkOverhead(form);
    for (const choice of form.filters) {
      const data = filtered(form.samples, WIDTH, HEIGHT, form.bpp, choice);
      const zlib = deflateSync(data, SCREEN);
      const bytes = zlib.length + overhead;
      if (best === null || bytes < best.bytes) {
        best = { form, data, zlib: new Uint8Array(zlib.buffer, zlib.byteOffset, zlib.length), bytes };
      }
    }
  }
  return best as Winner;
}

/** The smallest of several level-9 zlib streams of `data` (the level-6 stream among them, when given). */
function bestDeflate(data: Uint8Array, level6: Uint8Array): Uint8Array {
  const candidates: Uint8Array[] = [level6];
  for (const options of [
    { level: 9, memLevel: 9 },
    { level: 9, memLevel: 9, strategy: constants.Z_FILTERED },
    { level: 9, memLevel: 8 },
    { level: 9, memLevel: 8, strategy: constants.Z_FILTERED },
  ]) {
    const z = deflateSync(data, options);
    candidates.push(new Uint8Array(z.buffer, z.byteOffset, z.length));
  }
  let winner = candidates[0];
  for (const c of candidates) if (c.length < winner.length) winner = c;
  return winner;
}

/**
 * One zlib stream of `data`, split into blocks of `rowsPerChunk` rows (each row `rowBytes`
 * bytes): a Z_SYNC_FLUSH between blocks ends the deflate block there, so each block gets
 * fresh Huffman tables while the match window carries across the split. Screenshots change
 * character down the page (title bar, body, status bar), so a region's own tables beat one
 * table for the whole image.
 */
function splitDeflate(
  data: Uint8Array,
  rowsPerChunk: number,
  rowBytes: number,
  options: { level: number; memLevel: number; strategy?: number },
): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const stream = createDeflate(options);
    const out: Buffer[] = [];
    stream.on('data', (chunk: Buffer) => out.push(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolve(new Uint8Array(Buffer.concat(out))));
    const rows = data.length / rowBytes;
    let y = 0;
    const step = (): void => {
      if (y >= rows) {
        stream.end();
        return;
      }
      const from = y * rowBytes;
      const to = Math.min(data.length, (y + rowsPerChunk) * rowBytes);
      y += rowsPerChunk;
      stream.write(data.subarray(from, to));
      if (to < data.length) {
        stream.flush(constants.Z_SYNC_FLUSH, step);
      } else {
        step();
      }
    };
    step();
  });
}

/** The best stream of `data`: the whole-image level-9 streams and the split-block streams. */
async function bestStream(data: Uint8Array, level6: Uint8Array, rowBytes: number): Promise<Uint8Array> {
  let winner = bestDeflate(data, level6);
  const splits: Array<{ rows: number; options: { level: number; memLevel: number; strategy?: number } }> = [
    { rows: 60, options: { level: 9, memLevel: 9 } },
    { rows: 120, options: { level: 9, memLevel: 9 } },
    { rows: 240, options: { level: 9, memLevel: 9 } },
    { rows: 60, options: { level: 9, memLevel: 9, strategy: constants.Z_FILTERED } },
    { rows: 120, options: { level: 9, memLevel: 9, strategy: constants.Z_FILTERED } },
  ];
  for (const s of splits) {
    const z = await splitDeflate(data, s.rows, rowBytes, s.options);
    if (z.length < winner.length) winner = z;
  }
  return winner;
}

// ---------------------------------------------------------------- Main

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

async function run(): Promise<void> {
  for (const id of readdirSync(INPUT).sort()) {
    const image = decodePng(new Uint8Array(readFileSync(join(INPUT, id, 'image.png'))));
    if (!image.ok) throw new Error(`${id}/image.png: ${image.why}`);
    const { form, data, zlib } = screen(image.rgba);
    const idat = await bestStream(data, zlib, WIDTH * form.bpp + 1);
    const chunks: Array<[string, Uint8Array]> = [['IHDR', ihdrOf(WIDTH, HEIGHT, form.colourType)]];
    if (form.plte !== null) chunks.push(['PLTE', form.plte]);
    if (form.trns !== null) chunks.push(['tRNS', form.trns]);
    chunks.push(['IDAT', idat]);
    chunks.push(['IEND', new Uint8Array(0)]);
    mkdirSync(join(OUTPUT, id), { recursive: true });
    writeFileSync(join(OUTPUT, id, 'image.png'), pngOf(chunks));
  }
}

run();
