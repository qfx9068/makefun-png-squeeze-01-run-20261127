// Lossless PNG recompressor for 1280x720 RGBA screenshots.
//
// Strategy (Node 22, standard library only):
//   1. Decode the stored input PNG to raw RGBA.
//   2. Pick the smallest exact colour representation the PNG spec allows:
//      grey (type 0), grey+alpha (4), palette (3, with tRNS), RGB (2, with a
//      tRNS colour key when the only transparency is one colour), or RGBA (6).
//   3. Filter the rows: per-row choice among the five PNG filters by the
//      minimum-sum, byte-entropy and fewest-distinct-pairs heuristics, plus
//      fixed-filter variants, all screened by actual deflate runs.
//   4. Deflate the screened winners at level 9 and keep the smallest PNG.
// Everything is a pure function of the input bytes, so two runs of the same
// set produce byte-identical outputs.

import { deflateSync, inflateSync } from 'node:zlib';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- CRC32

const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}

function crc32(parts) {
  let c = 0xffffffff;
  for (const buf of parts) {
    for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const out = new Uint8Array(data.length + 12);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(data, 8);
  dv.setUint32(8 + data.length, crc32([out.subarray(4, 8), data]));
  return out;
}

function pngFile(chunks) {
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  let total = sig.length;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  out.set(sig, 0);
  let pos = sig.length;
  for (const c of chunks) { out.set(c, pos); pos += c.length; }
  return out;
}

function ihdr(width, height, colorType) {
  const d = new Uint8Array(13);
  const dv = new DataView(d.buffer);
  dv.setUint32(0, width);
  dv.setUint32(4, height);
  d[8] = 8; // bit depth
  d[9] = colorType;
  return d;
}

// ---------------------------------------------------------------- decode

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Decode a non-interlaced 8-bit PNG (colour types 6 or 2) to RGBA bytes. */
function decodePng(bytes) {
  let pos = 8;
  let width = 0, height = 0, colorType = -1;
  const idat = [];
  let idatLen = 0;
  while (pos < bytes.length) {
    const len = new DataView(bytes.buffer, bytes.byteOffset + pos).getUint32(0);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    const data = bytes.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      const dv = new DataView(data.buffer, data.byteOffset);
      width = dv.getUint32(0);
      height = dv.getUint32(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error('unsupported PNG encoding');
      colorType = data[9];
    } else if (type === 'IDAT') {
      idat.push(data);
      idatLen += len;
    } else if (type === 'IEND') break;
    pos += len + 12;
  }
  if (colorType !== 6 && colorType !== 2) throw new Error('unsupported colour type ' + colorType);
  const bpp = colorType === 6 ? 4 : 3;
  const joined = new Uint8Array(idatLen);
  let off = 0;
  for (const part of idat) { joined.set(part, off); off += part.length; }
  const raw = inflateSync(joined);
  const stride = width * bpp;
  const px = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    const prevOut = rowOut - stride;
    for (let x = 0; x < stride; x++) {
      const v = raw[rowIn + x];
      const left = x >= bpp ? px[rowOut + x - bpp] : 0;
      const up = y > 0 ? px[prevOut + x] : 0;
      const upLeft = y > 0 && x >= bpp ? px[prevOut + x - bpp] : 0;
      let r;
      if (f === 0) r = v;
      else if (f === 1) r = v + left;
      else if (f === 2) r = v + up;
      else if (f === 3) r = v + ((left + up) >> 1);
      else if (f === 4) r = v + paeth(left, up, upLeft);
      else throw new Error('bad filter ' + f);
      px[rowOut + x] = r & 0xff;
    }
  }
  if (bpp === 4) return { rgba: px, width, height };
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < px.length; i += 3, j += 4) {
    rgba[j] = px[i]; rgba[j + 1] = px[i + 1]; rgba[j + 2] = px[i + 2]; rgba[j + 3] = 255;
  }
  return { rgba, width, height };
}

// ---------------------------------------------------------------- analyse

/**
 * One pass over the image: is it opaque, is it grey, its colour histogram
 * (null once it passes 256 colours), and its transparency shape (a single
 * fully-transparent colour value, or partial alpha somewhere).
 */
function analyse(rgba) {
  const n = rgba.length / 4;
  let opaque = true;
  let grey = true;
  let partialAlpha = false;
  const counts = new Map();
  let many = false;
  // The single transparent colour (as r,g,b of alpha-0 pixels), if uniform.
  let keyR = -1, keyG = -1, keyB = -1, keySeen = false, keyUniform = true;
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const r = rgba[d], g = rgba[d + 1], b = rgba[d + 2], a = rgba[d + 3];
    if (a !== 255) {
      opaque = false;
      if (a !== 0) partialAlpha = true;
      else if (!keySeen) { keySeen = true; keyR = r; keyG = g; keyB = b; }
      else if (r !== keyR || g !== keyG || b !== keyB) keyUniform = false;
    }
    if (r !== g || r !== b) grey = false;
    if (!many) {
      const word = (r | (g << 8) | (b << 16) | (a << 24)) >>> 0;
      const c = counts.get(word);
      if (c === undefined) {
        if (counts.size === 256) many = true;
        else counts.set(word, 1);
      } else counts.set(word, c + 1);
    }
  }
  // A tRNS key is only usable when no opaque pixel carries the key colour.
  let keyUsable = keySeen && keyUniform && !partialAlpha;
  if (keyUsable) {
    for (let d = 0; d < rgba.length; d += 4) {
      if (rgba[d + 3] === 255 && rgba[d] === keyR && rgba[d + 1] === keyG && rgba[d + 2] === keyB) {
        keyUsable = false;
        break;
      }
    }
  }
  return { opaque, grey, partialAlpha, counts: many ? null : counts, keyUsable, keyR, keyG, keyB };
}

// ---------------------------------------------------------------- filters

/** Filter one row with filter f into out at outPos; returns the signed-abs sum. */
function filterRowInto(src, srcPos, prev, prevPos, out, outPos, len, bpp, f) {
  let sum = 0;
  if (f === 0) {
    for (let x = 0; x < len; x++) {
      const v = src[srcPos + x];
      out[outPos + x] = v;
      sum += v < 128 ? v : 256 - v;
    }
  } else if (f === 1) {
    for (let x = 0; x < len; x++) {
      const left = x >= bpp ? src[srcPos + x - bpp] : 0;
      const v = (src[srcPos + x] - left) & 0xff;
      out[outPos + x] = v;
      sum += v < 128 ? v : 256 - v;
    }
  } else if (f === 2) {
    for (let x = 0; x < len; x++) {
      const up = prev ? prev[prevPos + x] : 0;
      const v = (src[srcPos + x] - up) & 0xff;
      out[outPos + x] = v;
      sum += v < 128 ? v : 256 - v;
    }
  } else if (f === 3) {
    for (let x = 0; x < len; x++) {
      const left = x >= bpp ? src[srcPos + x - bpp] : 0;
      const up = prev ? prev[prevPos + x] : 0;
      const v = (src[srcPos + x] - ((left + up) >> 1)) & 0xff;
      out[outPos + x] = v;
      sum += v < 128 ? v : 256 - v;
    }
  } else {
    for (let x = 0; x < len; x++) {
      const left = x >= bpp ? src[srcPos + x - bpp] : 0;
      const up = prev ? prev[prevPos + x] : 0;
      const upLeft = prev && x >= bpp ? prev[prevPos + x - bpp] : 0;
      const v = (src[srcPos + x] - paeth(left, up, upLeft)) & 0xff;
      out[outPos + x] = v;
      sum += v < 128 ? v : 256 - v;
    }
  }
  return sum;
}

/** The whole image filtered row by row, each row keeping its best filter. */
function filterAdaptive(px, width, height, bpp, fixedFilter) {
  const stride = width * bpp;
  const out = new Uint8Array((stride + 1) * height);
  const scratch = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const srcPos = y * stride;
    const prev = y > 0 ? px : null;
    const prevPos = srcPos - stride;
    const outPos = y * (stride + 1);
    if (fixedFilter >= 0) {
      out[outPos] = fixedFilter;
      filterRowInto(px, srcPos, prev, prevPos, out, outPos + 1, stride, bpp, fixedFilter);
      continue;
    }
    let bestF = 0;
    let bestSum = Infinity;
    for (let f = 0; f < 5; f++) {
      const s = filterRowInto(px, srcPos, prev, prevPos, scratch, 0, stride, bpp, f);
      if (s < bestSum) {
        bestSum = s;
        bestF = f;
        if (f === 4) out.set(scratch, outPos + 1);
      }
    }
    out[outPos] = bestF;
    if (bestF !== 4) filterRowInto(px, srcPos, prev, prevPos, out, outPos + 1, stride, bpp, bestF);
  }
  return out;
}

/**
 * Like filterAdaptive, but each row's filter is chosen by the entropy of the
 * filtered row's byte histogram. For 1-2 byte pixels (palette, grey) this
 * tracks the deflated size better than the minimum-sum heuristic.
 */
function filterEntropy(px, width, height, bpp) {
  const stride = width * bpp;
  const out = new Uint8Array((stride + 1) * height);
  const scratch = new Uint8Array(stride);
  const hist = new Int32Array(256);
  for (let y = 0; y < height; y++) {
    const srcPos = y * stride;
    const prev = y > 0 ? px : null;
    const prevPos = srcPos - stride;
    const outPos = y * (stride + 1);
    let bestF = 0;
    let bestEst = Infinity;
    let bestBuf = null;
    for (let f = 0; f < 5; f++) {
      filterRowInto(px, srcPos, prev, prevPos, scratch, 0, stride, bpp, f);
      hist.fill(0);
      for (let x = 0; x < stride; x++) hist[scratch[x]]++;
      let est = 0;
      for (let v = 0; v < 256; v++) {
        const c = hist[v];
        if (c > 0) est -= c * Math.log2(c / stride);
      }
      if (est < bestEst) {
        bestEst = est;
        bestF = f;
        bestBuf = scratch.slice();
      }
    }
    out[outPos] = bestF;
    out.set(bestBuf, outPos + 1);
  }
  return out;
}

/**
 * Each row's filter chosen by the fewest distinct neighbouring byte pairs in
 * the filtered row. Flat user-interface areas filter into long byte runs
 * whose pair count is tiny, which the minimum-sum heuristic undervalues.
 */
function filterPairs(px, width, height, bpp) {
  const stride = width * bpp;
  const out = new Uint8Array((stride + 1) * height);
  const scratch = new Uint8Array(stride);
  const seen = new Uint32Array(65536);
  let stamp = 0;
  for (let y = 0; y < height; y++) {
    const srcPos = y * stride;
    const prev = y > 0 ? px : null;
    const prevPos = srcPos - stride;
    const outPos = y * (stride + 1);
    let bestF = 0;
    let bestCount = Infinity;
    let bestBuf = null;
    for (let f = 0; f < 5; f++) {
      filterRowInto(px, srcPos, prev, prevPos, scratch, 0, stride, bpp, f);
      stamp++;
      let count = 0;
      for (let x = 1; x < stride; x++) {
        const pair = (scratch[x - 1] << 8) | scratch[x];
        if (seen[pair] !== stamp) { seen[pair] = stamp; count++; }
      }
      if (count < bestCount) {
        bestCount = count;
        bestF = f;
        bestBuf = scratch.slice();
      }
    }
    out[outPos] = bestF;
    out.set(bestBuf, outPos + 1);
  }
  return out;
}

// ---------------------------------------------------------------- encode

function encodePng(width, height, colorType, px, bpp, middleChunks, entropyVariant = false) {
  // Filter variants: the adaptive minimum-sum choice, plus single-filter
  // variants for multi-byte pixels (a fixed Sub or Up wins on smooth
  // photo-like rows where the per-row heuristic misjudges).
  const variants = [filterAdaptive(px, width, height, bpp, -1)];
  variants.push(filterAdaptive(px, width, height, bpp, 4));
  variants.push(filterAdaptive(px, width, height, bpp, 1));
  variants.push(filterAdaptive(px, width, height, bpp, 2));
  if (bpp >= 3) variants.push(filterAdaptive(px, width, height, bpp, 0));
  variants.push(filterPairs(px, width, height, bpp));
  if (bpp <= 2 || entropyVariant) variants.push(filterEntropy(px, width, height, bpp));
  // Screen every variant with a fast deflate, then spend level 9 (and the
  // filtered-data strategy) only on the two most promising.
  const screened = variants.map((data) => ({
    data,
    size: deflateSync(data, { level: 6, strategy: 0 }).length,
  }));
  screened.sort((a, b) => a.size - b.size);
  let best = null;
  for (const { data } of screened.slice(0, 2)) {
    for (const opts of [{ level: 9, strategy: 0 }, { level: 9, strategy: 1 }]) {
      const idat = deflateSync(data, opts);
      const file = pngFile([
        chunk('IHDR', ihdr(width, height, colorType)),
        ...middleChunks,
        chunk('IDAT', new Uint8Array(idat)),
        chunk('IEND', new Uint8Array(0)),
      ]);
      if (best === null || file.length < best.length) best = file;
    }
  }
  return best;
}

function u16be(v) {
  const d = new Uint8Array(2);
  new DataView(d.buffer).setUint16(0, v);
  return d;
}

function concatBytes(parts) {
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const p of parts) { out.set(p, pos); pos += p.length; }
  return out;
}

/** Build the palette representation, or null when the image has >256 colours. */
function paletteRep(rgba, counts, orderMode) {
  const entries = [...counts.entries()].map(([word, count]) => ({
    word,
    count,
    r: word & 0xff,
    g: (word >> 8) & 0xff,
    b: (word >> 16) & 0xff,
    a: (word >> 24) & 0xff,
  }));
  // Entries with alpha < 255 come first so the tRNS chunk stays short; the
  // rest follow the requested ordering. Ties break on the colour word so the
  // result does not depend on encounter order.
  const lum = (e) => 2126 * e.r + 7152 * e.g + 722 * e.b;
  entries.sort((x, y) => {
    const tx = x.a < 255 ? 0 : 1;
    const ty = y.a < 255 ? 0 : 1;
    if (tx !== ty) return tx - ty;
    if (orderMode === 'lum') {
      const d = lum(x) - lum(y);
      if (d !== 0) return d;
    } else {
      if (x.count !== y.count) return y.count - x.count;
    }
    return x.word - y.word;
  });
  const indexOf = new Map();
  entries.forEach((e, i) => indexOf.set(e.word, i));
  const n = rgba.length / 4;
  const px = new Uint8Array(n);
  for (let i = 0, d = 0; i < n; i++, d += 4) {
    const word = (rgba[d] | (rgba[d + 1] << 8) | (rgba[d + 2] << 16) | (rgba[d + 3] << 24)) >>> 0;
    px[i] = indexOf.get(word);
  }
  const plte = new Uint8Array(entries.length * 3);
  entries.forEach((e, i) => { plte[i * 3] = e.r; plte[i * 3 + 1] = e.g; plte[i * 3 + 2] = e.b; });
  const chunks = [chunk('PLTE', plte)];
  let lastAlpha = -1;
  entries.forEach((e, i) => { if (e.a < 255) lastAlpha = i; });
  if (lastAlpha >= 0) {
    const trns = new Uint8Array(lastAlpha + 1);
    entries.forEach((e, i) => { if (i <= lastAlpha) trns[i] = e.a; });
    chunks.push(chunk('tRNS', trns));
  }
  return { px, chunks };
}

function squeeze(image) {
  const { rgba, width, height } = image;
  const info = analyse(rgba);
  const n = width * height;
  let best = null;
  const consider = (file) => { if (best === null || file.length < best.length) best = file; };

  if (info.grey) {
    if (info.opaque) {
      const px = new Uint8Array(n);
      for (let i = 0, d = 0; i < n; i++, d += 4) px[i] = rgba[d];
      consider(encodePng(width, height, 0, px, 1, []));
    } else if (info.keyUsable) {
      const px = new Uint8Array(n);
      for (let i = 0, d = 0; i < n; i++, d += 4) px[i] = rgba[d];
      consider(encodePng(width, height, 0, px, 1, [chunk('tRNS', concatBytes([u16be(info.keyR)]))]));
    } else {
      const px = new Uint8Array(n * 2);
      for (let i = 0, d = 0, j = 0; i < n; i++, d += 4, j += 2) { px[j] = rgba[d]; px[j + 1] = rgba[d + 3]; }
      consider(encodePng(width, height, 4, px, 2, []));
      if (info.counts) {
        for (const mode of ['count', 'lum']) {
          const rep = paletteRep(rgba, info.counts, mode);
          consider(encodePng(width, height, 3, rep.px, 1, rep.chunks));
        }
      }
    }
    return best;
  }

  if (info.counts) {
    // At most 256 colours and not grey: a palette is a third of the bytes of
    // RGB before compression, so the true-colour forms are not worth trying.
    let bestRep = null;
    for (const mode of ['count', 'lum']) {
      const rep = paletteRep(rgba, info.counts, mode);
      const data = filterAdaptive(rep.px, width, height, 1, -1);
      const idat = deflateSync(data, { level: 6, strategy: 0 });
      if (bestRep === null || idat.length < bestRep.idatLen) bestRep = { rep, idatLen: idat.length };
    }
    consider(encodePng(width, height, 3, bestRep.rep.px, 1, bestRep.rep.chunks));
    return best;
  }

  if (info.opaque) {
    const px = new Uint8Array(n * 3);
    for (let i = 0, d = 0, j = 0; i < n; i++, d += 4, j += 3) {
      px[j] = rgba[d]; px[j + 1] = rgba[d + 1]; px[j + 2] = rgba[d + 2];
    }
    consider(encodePng(width, height, 2, px, 3, []));
    return best;
  }

  if (info.keyUsable) {
    const px = new Uint8Array(n * 3);
    for (let i = 0, d = 0, j = 0; i < n; i++, d += 4, j += 3) {
      px[j] = rgba[d]; px[j + 1] = rgba[d + 1]; px[j + 2] = rgba[d + 2];
    }
    const trns = chunk('tRNS', concatBytes([u16be(info.keyR), u16be(info.keyG), u16be(info.keyB)]));
    consider(encodePng(width, height, 2, px, 3, [trns]));
    return best;
  }

  consider(encodePng(width, height, 6, rgba, 4, [], info.partialAlpha));
  return best;
}

// ---------------------------------------------------------------- main

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

for (const id of readdirSync(INPUT_DIR).sort()) {
  const bytes = new Uint8Array(readFileSync(join(INPUT_DIR, id, 'image.png')));
  const image = decodePng(bytes);
  const out = squeeze(image);
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'image.png'), out);
}
