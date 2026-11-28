// PNG squeeze: losslessly re-encode 1280x720 RGBA screenshots as the smallest
// valid PNG we can manage with Node's standard library only.
//
// Strategy, per image:
//   1. Decode the stored input PNG ourselves (generic decoder for colour
//      types 0/2/3/4/6, bit depth 8, non-interlaced) into RGBA.
//   2. Analyse the pixels once: distinct RGBA colours (capped at 257),
//      whether the image is grey (R=G=B everywhere), whether it is opaque,
//      and whether every non-opaque pixel is fully transparent sharing one
//      single RGB value (the classic transparent-background capture).
//   3. Pick the smallest representation that is exact:
//        grey + opaque            -> colour type 0 (1 byte/px)
//        <= 256 distinct RGBA     -> palette type 3 + tRNS if needed
//        grey + one transparent   -> type 0 + tRNS (single transparent grey)
//        grey + alpha             -> type 4 (2 bytes/px)
//        one transparent RGB      -> type 2 + tRNS (single transparent colour)
//        opaque                   -> type 2 (3 bytes/px)
//        otherwise                -> type 6 (4 bytes/px)
//      Palette entries are ordered by descending frequency (ties by colour
//      value) so the most common colours get the smallest indices.
//   4. Filter: try seven strategies (each fixed filter 0..4, plus
//      per-row minimum-sum and minimum-entropy choice) and keep the one
//      whose filtered bytes deflate smallest at zlib level 9. Fixed
//      filters matter: screenshots repeat whole rows, so an unfiltered
//      row lets the LZ77 stage match the previous identical row. Then
//      try choosing the filter per 90-row block, scoring each block in
//      the context of the 32 KiB already chosen, and keep the assembled
//      encoding only if its full deflate beats the global best.
//   5. Deflate the winning filtered data with several zlib settings
//      (level 9, strategies default/filtered/Huffman-only/fixed,
//      memLevel 9 and 8) and keep the smallest stream. Everything is
//      trial order, no clock, no randomness, no timestamps.
//   6. Write exactly IHDR / [PLTE] / [tRNS] / IDAT / IEND with correct
//      CRCs, one zlib stream in a single IDAT.
//
// Reads /input/<id>/image.png (or $MAKEFUN_INPUT_DIR), writes
// /output/<id>/image.png (or $MAKEFUN_OUTPUT_DIR). Node 22 runs
// `node /bot/main.ts`; this file is plain JavaScript, stdlib only.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync, inflateSync } from 'node:zlib';

// ---------------------------------------------------------------- CRC-32
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(bytes, start, end) {
  let c = -1;
  for (let i = start; i < end; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

// ---------------------------------------------------------------- PNG out
const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

function pngOf(chunks) {
  let size = SIGNATURE.length;
  for (const [, data] of chunks) size += 12 + data.length;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  out.set(SIGNATURE, 0);
  let at = SIGNATURE.length;
  for (const [type, data] of chunks) {
    view.setUint32(at, data.length);
    out[at + 4] = type.charCodeAt(0);
    out[at + 5] = type.charCodeAt(1);
    out[at + 6] = type.charCodeAt(2);
    out[at + 7] = type.charCodeAt(3);
    out.set(data, at + 8);
    view.setUint32(at + 8 + data.length, crc32(out, at + 4, at + 8 + data.length));
    at += 12 + data.length;
  }
  return out;
}

function ihdrOf(width, height, colourType) {
  const d = new Uint8Array(13);
  const v = new DataView(d.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  d[8] = 8;
  d[9] = colourType;
  return d;
}

// ---------------------------------------------------------------- PNG in
const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = p > a ? p - a : a - p;
  const pb = p > b ? p - b : b - p;
  const pc = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

// Decode any bit-depth-8, non-interlaced PNG of colour type 0/2/3/4/6 to RGBA.
function decodePng(bytes) {
  for (let i = 0; i < 8; i++) if (bytes[i] !== SIGNATURE[i]) throw new Error('bad PNG signature');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let header = null;
  let palette = null;
  let trns = null;
  const idat = [];
  let ended = false;
  while (at < bytes.length) {
    if (ended) throw new Error('bytes after IEND');
    const len = view.getUint32(at);
    const type = String.fromCharCode(bytes[at + 4], bytes[at + 5], bytes[at + 6], bytes[at + 7]);
    if (crc32(bytes, at + 4, at + 8 + len) !== view.getUint32(at + 8 + len)) throw new Error(`${type} CRC`);
    const data = bytes.subarray(at + 8, at + 8 + len);
    at += 12 + len;
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset, 13);
      header = { width: dv.getUint32(0), height: dv.getUint32(4), depth: data[8], colourType: data[9], interlace: data[12] };
      if (header.depth !== 8 || header.interlace !== 0 || !Object.hasOwn(CHANNELS, header.colourType)) {
        throw new Error('unsupported IHDR');
      }
    } else if (type === 'PLTE') palette = data;
    else if (type === 'tRNS') trns = data;
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') ended = true;
    else throw new Error(`unexpected chunk ${type}`);
  }
  if (!ended || idat.length === 0) throw new Error('truncated PNG');
  const { width, height, colourType } = header;
  const bpp = CHANNELS[colourType];
  const stride = width * bpp;
  const expected = height * (stride + 1);
  const raw = inflateSync(idat.length === 1 ? idat[0] : Buffer.concat(idat), { maxOutputLength: expected + 1 });
  if (raw.length !== expected) throw new Error('bad inflate length');
  const samples = new Uint8Array(height * stride);
  for (let y = 0; y < height; y++) {
    const ft = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const o = y * stride;
    const p = o - stride;
    if (ft === 0) samples.set(raw.subarray(src, src + stride), o);
    else if (ft === 1) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (i >= bpp ? samples[o + i - bpp] : 0);
    } else if (ft === 2) {
      for (let i = 0; i < stride; i++) samples[o + i] = raw[src + i] + (y > 0 ? samples[p + i] : 0);
    } else if (ft === 3) {
      for (let i = 0; i < stride; i++) {
        samples[o + i] = raw[src + i] + (((i >= bpp ? samples[o + i - bpp] : 0) + (y > 0 ? samples[p + i] : 0)) >> 1);
      }
    } else if (ft === 4) {
      for (let i = 0; i < stride; i++) {
        const a = i >= bpp ? samples[o + i - bpp] : 0;
        const b = y > 0 ? samples[p + i] : 0;
        const c = y > 0 && i >= bpp ? samples[p + i - bpp] : 0;
        samples[o + i] = raw[src + i] + paeth(a, b, c);
      }
    } else throw new Error(`bad filter ${ft}`);
  }
  const n = width * height;
  const rgba = new Uint8Array(n * 4);
  if (colourType === 6) rgba.set(samples);
  else if (colourType === 2) {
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
    const entries = palette.length / 3;
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const e = samples[i];
      if (e >= entries) throw new Error('palette index out of range');
      rgba[d] = palette[e * 3];
      rgba[d + 1] = palette[e * 3 + 1];
      rgba[d + 2] = palette[e * 3 + 2];
      rgba[d + 3] = trns !== null && e < trns.length ? trns[e] : 255;
    }
  }
  return { width, height, rgba };
}

// ---------------------------------------------------------------- Filters
function filterRow(type, cur, prev, bpp, out) {
  const n = cur.length;
  if (type === 0) {
    out.set(cur);
  } else if (type === 1) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (i >= bpp ? cur[i - bpp] : 0);
  } else if (type === 2) {
    for (let i = 0; i < n; i++) out[i] = cur[i] - (prev === null ? 0 : prev[i]);
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      out[i] = cur[i] - (((i >= bpp ? cur[i - bpp] : 0) + (prev === null ? 0 : prev[i])) >> 1);
    }
  } else {
    for (let i = 0; i < n; i++) {
      const a = i >= bpp ? cur[i - bpp] : 0;
      const b = prev === null ? 0 : prev[i];
      const c = prev !== null && i >= bpp ? prev[i - bpp] : 0;
      out[i] = cur[i] - paeth(a, b, c);
    }
  }
}

function signedSum(row) {
  let s = 0;
  for (let i = 0; i < row.length; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

// Filter every row with the minimum-sum filter (lowest type on a tie).
// `choose` is 'minsum', 'minent' (minimum self-entropy of the filtered
// bytes, a Huffman-cost estimate), or a fixed filter type 0..4.
function filterImage(samples, width, height, bpp, choose) {
  const stride = width * bpp;
  const raw = new Uint8Array(height * (stride + 1));
  const trial = [];
  for (let t = 0; t < 5; t++) trial.push(new Uint8Array(stride));
  // Table of c * log2(stride / c): the self-entropy cost of a byte value
  // occurring c times in a row of `stride` bytes.
  let entTable = null;
  if (choose === 'minent') {
    entTable = new Float64Array(stride + 1);
    for (let c = 1; c <= stride; c++) entTable[c] = c * Math.log2(stride / c);
  }
  const hist = new Uint32Array(256);
  for (let y = 0; y < height; y++) {
    const cur = samples.subarray(y * stride, (y + 1) * stride);
    const prev = y === 0 ? null : samples.subarray((y - 1) * stride, y * stride);
    let type;
    if (typeof choose === 'number') {
      type = choose;
    } else if (choose === 'minent') {
      let best = Infinity;
      type = 0;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        hist.fill(0);
        const row = trial[t];
        for (let i = 0; i < stride; i++) hist[row[i]]++;
        let s = 0;
        for (let i = 0; i < 256; i++) s += entTable[hist[i]];
        if (s < best) {
          best = s;
          type = t;
        }
      }
    } else {
      let best = Infinity;
      type = 0;
      for (let t = 0; t < 5; t++) {
        filterRow(t, cur, prev, bpp, trial[t]);
        const s = signedSum(trial[t]);
        if (s < best) {
          best = s;
          type = t;
        }
      }
    }
    raw[y * (stride + 1)] = type;
    if (typeof choose === 'number') {
      filterRow(type, cur, prev, bpp, raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    } else {
      raw.set(trial[type], y * (stride + 1) + 1);
    }
  }
  return raw;
}

// ---------------------------------------------------------------- Encode
// zlib settings tried on the winning filtered data, in fixed order;
// the smallest output wins. The first entry is also used to compare
// filter strategies against each other.
const ZLIB_TRIALS = [
  { level: 9, strategy: 0, memLevel: 9 },
  { level: 9, strategy: 1, memLevel: 9 },
  { level: 9, strategy: 2, memLevel: 9 },
  { level: 9, strategy: 4, memLevel: 9 },
  { level: 9, strategy: 0, memLevel: 8 },
  { level: 9, strategy: 1, memLevel: 8 },
];

// Filter strategies tried per image, in fixed order. Fixed filters matter:
// screenshots repeat whole rows, so an unfiltered row lets the LZ77 stage
// match the previous identical row byte for byte; adaptive per-row choice
// by a magnitude heuristic can destroy exactly those matches.
const FILTER_TRIALS = [0, 1, 2, 3, 4, 'minsum', 'minent'];

function bestDeflate(raw) {
  let best = null;
  for (const opts of ZLIB_TRIALS) {
    const out = deflateSync(raw, opts);
    if (best === null || out.length < best.length) best = out;
  }
  return best;
}

// Pick the filtered encoding that deflates smallest, then squeeze that one
// with the remaining zlib settings.
function bestFiltered(samples, width, height, bpp) {
  const raws = [];
  let bestRaw = null;
  let bestSize = Infinity;
  for (const choose of FILTER_TRIALS) {
    const raw = filterImage(samples, width, height, bpp, choose);
    raws.push(raw);
    const size = deflateSync(raw, ZLIB_TRIALS[0]).length;
    if (size < bestSize) {
      bestSize = size;
      bestRaw = raw;
    }
  }
  // Per-segment filter choice: different parts of a screenshot (text,
  // gradients, photos) prefer different filters. Score each 90-row block
  // of every candidate in the context of the 32 KiB already chosen, so
  // matches reaching back across the block boundary count, then keep the
  // assembled encoding only if its full deflate beats the global best.
  // Block scoring uses zlib level 6: far cheaper than level 9, and the
  // final level-9 comparison below still guards against a bad pick.
  const segRows = 90;
  const stride = width * bpp;
  const segLen = segRows * (stride + 1);
  const totalLen = height * (stride + 1);
  const assembled = new Uint8Array(totalLen);
  const scratch = new Uint8Array(32768 + segLen);
  const SCORE_OPTS = { level: 6 };
  for (let s = 0, done = 0; s < height / segRows; s++, done += segLen) {
    const prefix = assembled.subarray(Math.max(0, done - 32768), done);
    const prefixSize = prefix.length ? deflateSync(prefix, SCORE_OPTS).length : 0;
    scratch.set(prefix, 0);
    let bi = 0;
    let bs = Infinity;
    for (let k = 0; k < raws.length; k++) {
      const seg = raws[k].subarray(done, done + segLen);
      scratch.set(seg, prefix.length);
      const joined = scratch.subarray(0, prefix.length + seg.length);
      const size = prefix.length
        ? deflateSync(joined, SCORE_OPTS).length - prefixSize
        : deflateSync(seg, SCORE_OPTS).length;
      if (size < bs) {
        bs = size;
        bi = k;
      }
    }
    assembled.set(raws[bi].subarray(done, done + segLen), done);
  }
  const assembledSize = deflateSync(assembled, ZLIB_TRIALS[0]).length;
  if (assembledSize < bestSize) {
    bestSize = assembledSize;
    bestRaw = assembled;
  }
  return bestDeflate(bestRaw);
}

function encode(rgba, width, height) {
  const n = width * height;
  // One analysis pass.
  const counts = new Map();
  let grey = true;
  let opaque = true;
  let transRgb = -1; // RGB shared by every fully-transparent pixel, -1 = none seen / mixed
  let transMixed = false;
  let partialAlpha = false;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d];
    const g = rgba[d + 1];
    const b = rgba[d + 2];
    const a = rgba[d + 3];
    if (r !== g || g !== b) grey = false;
    if (a !== 255) {
      opaque = false;
      if (a === 0) {
        const rgb = (r << 16) | (g << 8) | b;
        if (transRgb === -1) transRgb = rgb;
        else if (transRgb !== rgb) transMixed = true;
      } else partialAlpha = true;
    }
    if (counts.size <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const distinct = counts.size;
  const singleTransparent = !opaque && !partialAlpha && !transMixed && transRgb !== -1;

  let colourType;
  let samples;
  let bpp;
  let plte = null;
  let trns = null;

  if (grey && opaque) {
    // Colour type 0: one byte per pixel.
    colourType = 0;
    bpp = 1;
    samples = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) samples[i] = rgba[d];
  } else if (distinct <= 256) {
    // Palette, most frequent colours first.
    colourType = 3;
    bpp = 1;
    const entries = [...counts.entries()].sort((x, y) => y[1] - x[1] || (x[0] < y[0] ? -1 : 1));
    const indexOf = new Map();
    plte = new Uint8Array(entries.length * 3);
    const alphas = new Uint8Array(entries.length);
    let lastNonOpaque = -1;
    for (let e = 0; e < entries.length; e++) {
      const key = entries[e][0];
      indexOf.set(key, e);
      plte[e * 3] = (key >>> 24) & 0xff;
      plte[e * 3 + 1] = (key >>> 16) & 0xff;
      plte[e * 3 + 2] = (key >>> 8) & 0xff;
      alphas[e] = key & 0xff;
      if (alphas[e] !== 255) lastNonOpaque = e;
    }
    if (lastNonOpaque >= 0) trns = alphas.subarray(0, lastNonOpaque + 1);
    samples = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) {
      const key = ((rgba[d] << 24) | (rgba[d + 1] << 16) | (rgba[d + 2] << 8) | rgba[d + 3]) >>> 0;
      samples[i] = indexOf.get(key);
    }
  } else if (grey && singleTransparent) {
    // Colour type 0 + tRNS: one transparent grey value.
    colourType = 0;
    bpp = 1;
    samples = new Uint8Array(n);
    for (let i = 0, d = 0; i < n; i++, d += 4) samples[i] = rgba[d];
    trns = new Uint8Array([0, transRgb & 0xff]);
  } else if (grey) {
    // Colour type 4: grey + alpha.
    colourType = 4;
    bpp = 2;
    samples = new Uint8Array(n * 2);
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 2) {
      samples[s] = rgba[d];
      samples[s + 1] = rgba[d + 3];
    }
  } else if (singleTransparent) {
    // Colour type 2 + tRNS: one transparent RGB value.
    colourType = 2;
    bpp = 3;
    samples = new Uint8Array(n * 3);
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      samples[s] = rgba[d];
      samples[s + 1] = rgba[d + 1];
      samples[s + 2] = rgba[d + 2];
    }
    trns = new Uint8Array([0, (transRgb >>> 16) & 0xff, 0, (transRgb >>> 8) & 0xff, 0, transRgb & 0xff]);
  } else if (opaque) {
    // Colour type 2: drop the always-255 alpha channel.
    colourType = 2;
    bpp = 3;
    samples = new Uint8Array(n * 3);
    for (let i = 0, d = 0, s = 0; i < n; i++, d += 4, s += 3) {
      samples[s] = rgba[d];
      samples[s + 1] = rgba[d + 1];
      samples[s + 2] = rgba[d + 2];
    }
  } else {
    colourType = 6;
    bpp = 4;
    samples = rgba;
  }

  const compressed = bestFiltered(samples, width, height, bpp);
  const chunks = [['IHDR', ihdrOf(width, height, colourType)]];
  if (plte !== null) chunks.push(['PLTE', plte]);
  if (trns !== null) chunks.push(['tRNS', trns]);
  chunks.push(['IDAT', new Uint8Array(compressed)]);
  chunks.push(['IEND', new Uint8Array(0)]);
  return pngOf(chunks);
}

// ---------------------------------------------------------------- Main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(I).sort()) {
  const { width, height, rgba } = decodePng(new Uint8Array(readFileSync(join(I, id, 'image.png'))));
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'image.png'), encode(rgba, width, height));
}
