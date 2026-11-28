// squeeze.ts — WASM PNG squeezer (AssemblyScript, --enable simd).
// One program answers one screenshot: main.ts hands it the RGBA pixels and
// gets back a complete PNG file, losslessly, in as few bytes as it can.
// The heavy work lives here so it runs at native speed inside the 60 s wall:
//   - colour-type reduction (palette / grey / RGB / RGBA, tRNS key)
//   - per-row filter choice (minimum-sum, static-cost, fixed)
//   - optimal-parsing DEFLATE (hash-chain matches, shortest-path DP,
//     two cost-model passes, dynamic Huffman per block)
//
// Determinism: no clock, no randomness, no environment reads. Every decision
// is a function of the input bytes and fixed work counts, so two runs write
// the same bytes.

// ---------------------------------------------------------------- utilities

const W: i32 = 1280;
const H: i32 = 720;
const NPIX: i32 = W * H;
const RGBA_BYTES: i32 = NPIX * 4;
const MAX_PNG: i32 = 4194304;

// CRC-32 (ISO 3309, PNG's) table, built once at start.
const CRC_TAB = new Int32Array(256);
function buildCrcTab(): void {
  for (let n: i32 = 0; n < 256; n++) {
    let c: i32 = n;
    for (let k: i32 = 0; k < 8; k++) c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    CRC_TAB[n] = c;
  }
}

function crc32(buf: Uint8Array, off: i32, len: i32): u32 {
  let c: i32 = -1;
  const end: i32 = off + len;
  for (let i: i32 = off; i < end; i++) c = CRC_TAB[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return <u32>(c ^ -1);
}

function adler32(buf: Uint8Array, off: i32, len: i32): u32 {
  let a: u32 = 1;
  let b: u32 = 0;
  let i: i32 = off;
  const end: i32 = off + len;
  while (i < end) {
    const stop: i32 = min(end, i + 5552);
    while (i < stop) {
      a += buf[i];
      b += a;
      i++;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

// --------------------------------------------------------------- bit writer

// A DEFLATE bit stream: bits go in LSB-first, Huffman codes MSB-first
// (pre-reversed when the tables are built, so putBits takes them as-is).
class BitWriter {
  buf: Uint8Array;
  pos: i32 = 0; // next byte to write
  bit: u32 = 0; // pending bits, LSB first
  nbit: i32 = 0; // how many pending bits

  constructor(buf: Uint8Array) {
    this.buf = buf;
  }

  reset(): void {
    this.pos = 0;
    this.bit = 0;
    this.nbit = 0;
  }

  putBits(v: u32, n: i32): void {
    if (n === 0) return; // zero extra bits: nothing to write
    this.bit |= v << this.nbit;
    this.nbit += n;
    while (this.nbit >= 8) {
      this.buf[this.pos++] = <u8>(this.bit & 0xff);
      this.bit >>>= 8;
      this.nbit -= 8;
    }
  }

  putBit(b: i32): void {
    this.bit |= <u32>b << this.nbit;
    this.nbit++;
    if (this.nbit === 8) {
      this.buf[this.pos++] = <u8>(this.bit & 0xff);
      this.bit = 0;
      this.nbit = 0;
    }
  }

  // Align to a byte boundary, discarding the partial byte's high bits.
  align(): void {
    if (this.nbit > 0) {
      this.buf[this.pos++] = <u8>(this.bit & 0xff);
      this.bit = 0;
      this.nbit = 0;
    }
  }

  get bytes(): i32 {
    return this.pos;
  }
}

// ------------------------------------------------------- DEFLATE constants

// Length symbols 257..285: base length and extra bits.
const LEN_BASE: StaticArray<u16> = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
];
const LEN_EXT: StaticArray<u8> = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5,
  5, 5, 0,
];
// Length symbol for a match length: the largest symbol whose base <= len.
function lenSym(len: i32): i32 {
  // Binary search over LEN_BASE (29 entries, ascending).
  let lo: i32 = 0;
  let hi: i32 = 28;
  while (lo < hi) {
    const mid: i32 = (lo + hi + 1) >> 1;
    if (<i32>LEN_BASE[mid] <= len) lo = mid;
    else hi = mid - 1;
  }
  return 257 + lo;
}

// Distance symbols 0..29: base distance and extra bits.
const DIST_BASE: StaticArray<u16> = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769,
  1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
];
const DIST_EXT: StaticArray<u8> = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11,
  11, 12, 12, 13, 13,
];
function distSym(dist: i32): i32 {
  let lo: i32 = 0;
  let hi: i32 = 29;
  while (lo < hi) {
    const mid: i32 = (lo + hi + 1) >> 1;
    if (<i32>DIST_BASE[mid] <= dist) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// Order the code-length code's lengths are written in (DEFLATE spec).
const CL_ORDER: StaticArray<u8> = [
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
];

// Fixed Huffman code lengths (DEFLATE spec).
function fixedLitLen(sym: i32): i32 {
  if (sym < 144) return 8;
  if (sym < 256) return 9;
  if (sym < 280) return 7;
  return 8;
}

// ------------------------------------------------------------ Huffman build

// Reverse the low `len` bits of `code` (Huffman codes are written MSB-first).
function revBits(code: u32, len: i32): u32 {
  let r: u32 = 0;
  for (let i: i32 = 0; i < len; i++) {
    r = (r << 1) | ((code >> i) & 1);
  }
  return r;
}

// Build canonical Huffman codes from lengths. `lens` holds the code length
// of each symbol (0 = unused). Fills `codes` with the bit-reversed code for
// putBits, and returns the number of symbols with a code. Lengths must
// already be limited to 15 and form a valid prefix code.
function canonCodes(lens: Uint8Array, codes: Uint16Array, n: i32): i32 {
  const blCount = new Int32Array(16);
  for (let i: i32 = 0; i < n; i++) blCount[lens[i]]++;
  blCount[0] = 0;
  const nextCode = new Int32Array(16);
  let code: i32 = 0;
  for (let bits: i32 = 1; bits < 16; bits++) {
    code = (code + blCount[bits - 1]) << 1;
    nextCode[bits] = code;
  }
  let used: i32 = 0;
  for (let i: i32 = 0; i < n; i++) {
    const len: i32 = lens[i];
    if (len !== 0) {
      codes[i] = <u16>revBits(<u32>nextCode[len], len);
      nextCode[len]++;
      used++;
    } else {
      codes[i] = 0;
    }
  }
  return used;
}

// Small binary heap for Huffman construction (module-level so the
// push/pop helpers are plain functions, not closures).
const HEAP_F = new Int32Array(600);
const HEAP_S = new Int32Array(600);
let HEAP_N: i32 = 0;

function heapPush(f: i32, s: i32): void {
  let i: i32 = HEAP_N++;
  HEAP_F[i] = f;
  HEAP_S[i] = s;
  while (i > 0) {
    const p: i32 = (i - 1) >> 1;
    if (HEAP_F[p] < HEAP_F[i] || (HEAP_F[p] === HEAP_F[i] && HEAP_S[p] < HEAP_S[i])) break;
    const tf: i32 = HEAP_F[p]; HEAP_F[p] = HEAP_F[i]; HEAP_F[i] = tf;
    const ts: i32 = HEAP_S[p]; HEAP_S[p] = HEAP_S[i]; HEAP_S[i] = ts;
    i = p;
  }
}

function heapPop(): i32 {
  const top: i32 = HEAP_S[0];
  HEAP_N--;
  HEAP_F[0] = HEAP_F[HEAP_N];
  HEAP_S[0] = HEAP_S[HEAP_N];
  let i: i32 = 0;
  for (;;) {
    const l: i32 = i * 2 + 1;
    const r: i32 = l + 1;
    let m: i32 = i;
    if (l < HEAP_N && (HEAP_F[l] < HEAP_F[m] || (HEAP_F[l] === HEAP_F[m] && HEAP_S[l] < HEAP_S[m]))) m = l;
    if (r < HEAP_N && (HEAP_F[r] < HEAP_F[m] || (HEAP_F[r] === HEAP_F[m] && HEAP_S[r] < HEAP_S[m]))) m = r;
    if (m === i) break;
    const tf: i32 = HEAP_F[m]; HEAP_F[m] = HEAP_F[i]; HEAP_F[i] = tf;
    const ts: i32 = HEAP_S[m]; HEAP_S[m] = HEAP_S[i]; HEAP_S[i] = ts;
    i = m;
  }
  return top;
}

// Length-limited Huffman lengths from symbol frequencies (max 15 bits).
// Heap-based optimal tree, then the zlib-style overflow fix on the length
// histogram, then lengths are reassigned to symbols by frequency order
// (longest lengths to the least frequent). The result is a valid prefix
// code: every length <= 15 and the Kraft sum <= 1.
function huffLengths(freq: Int32Array, n: i32, lens: Uint8Array): void {
  for (let i: i32 = 0; i < n; i++) lens[i] = 0;
  // Live symbols.
  let live: i32 = 0;
  let lastLive: i32 = -1;
  for (let i: i32 = 0; i < n; i++) {
    if (freq[i] > 0) {
      live++;
      lastLive = i;
    }
  }
  if (live === 0) return;
  if (live === 1) {
    lens[lastLive] = 1;
    return;
  }
  // Tree nodes live past the symbols: node id = n + k.
  const nodeF = new Int32Array(n * 2 + 4);
  const nodeL = new Int32Array(n * 2 + 4);
  const nodeR = new Int32Array(n * 2 + 4);
  HEAP_N = 0;
  for (let i: i32 = 0; i < n; i++) {
    if (freq[i] > 0) {
      nodeF[i] = freq[i];
      heapPush(freq[i], i);
    }
  }
  let nodes: i32 = n;
  while (HEAP_N > 1) {
    const a: i32 = heapPop();
    const b: i32 = heapPop();
    const id: i32 = nodes++;
    nodeF[id] = nodeF[a] + nodeF[b];
    nodeL[id] = a;
    nodeR[id] = b;
    heapPush(nodeF[id], id);
  }
  const root: i32 = heapPop();
  // Depths by walking the tree, into the length histogram.
  const stack = new Int32Array(n * 2 + 4);
  const stackD = new Int32Array(n * 2 + 4);
  let sp: i32 = 0;
  stack[sp] = root;
  stackD[sp] = 0;
  sp++;
  const depth = new Int32Array(n);
  let maxDepth: i32 = 0;
  while (sp > 0) {
    sp--;
    const id: i32 = stack[sp];
    const d: i32 = stackD[sp];
    if (id < n) {
      depth[id] = d;
      if (d > maxDepth) maxDepth = d;
    } else {
      stack[sp] = nodeL[id]; stackD[sp] = d + 1; sp++;
      stack[sp] = nodeR[id]; stackD[sp] = d + 1; sp++;
    }
  }
  // No overflow: the optimal tree's depths are the code lengths.
  if (maxDepth <= 15) {
    for (let i: i32 = 0; i < n; i++) {
      if (freq[i] > 0) lens[i] = <u8>depth[i];
    }
    return;
  }
  // Overflow fallback: start every live symbol at length 15 (Kraft far
  // below 1), then greedily shorten the most frequent symbols while the
  // Kraft sum stays <= 1. Always a valid prefix code, max length 15.
  for (let i: i32 = 0; i < n; i++) {
    if (freq[i] > 0) lens[i] = 15;
  }
  let kraft: f64 = <f64>live / 32768.0;
  // Symbols sorted by frequency descending (ties by symbol id).
  const order = new Int32Array(live);
  let oi: i32 = 0;
  for (let i: i32 = 0; i < n; i++) if (freq[i] > 0) order[oi++] = i;
  for (let i: i32 = 1; i < live; i++) {
    const v: i32 = order[i];
    let j: i32 = i - 1;
    while (j >= 0 && (freq[order[j]] < freq[v] || (freq[order[j]] === freq[v] && order[j] > v))) {
      order[j + 1] = order[j];
      j--;
    }
    order[j + 1] = v;
  }
  for (let k: i32 = 0; k < live; k++) {
    const sym: i32 = order[k];
    while (lens[sym] > 1) {
      const add: f64 = 1.0 / <f64>(1 << lens[sym]);
      if (kraft + add > 1.0) break;
      kraft += add;
      lens[sym]--;
    }
  }
}

// ------------------------------------------------------- image state/buffers

// The input RGBA pixels, written by main.ts through inputPtr().
const IN_BUF = new Uint8Array(RGBA_BYTES);
// The finished PNG file, read by main.ts through outputPtr()/outputLen().
const OUT_BUF = new Uint8Array(MAX_PNG + 4096);
// The chosen form's samples (palette indices / grey / RGB / RGBA).
const SAMPLES = new Uint8Array(RGBA_BYTES);
// One strategy's filtered bytes (filter byte + row, per row).
const TRIAL = new Uint8Array(RGBA_BYTES + H);
// The chosen filtered bytes that the deflater reads.
const FILTERED = new Uint8Array(RGBA_BYTES + H);
// The deflate stream the PNG writer wraps in a zlib stream.
const DEFLATE_BUF = new Uint8Array(RGBA_BYTES + 65536);

let outLen: i32 = 0;

export function inputPtr(): usize {
  return IN_BUF.dataStart;
}
export function outputPtr(): usize {
  return OUT_BUF.dataStart;
}
export function outputLen(): i32 {
  return outLen;
}

// ------------------------------------------------------------- image analysis

let imgOpaque: bool = false;
let imgGrey: bool = false;
let imgNColour: i32 = 0; // distinct RGBA colours, capped at 257
let imgTransKey: i32 = -1; // RGB of the uniform transparent colour, or -1
let imgHasSemi: bool = false; // any pixel with 0 < alpha < 255
let imgHasAlpha: bool = false;

// Distinct colours (<= 256 for a palette) with counts.
const PAL_COL = new Int32Array(256);
const PAL_CNT = new Int32Array(256);
// Colour -> palette index (open addressing, size 1024).
const COL_HASH = new Int32Array(1024);

function colHash(c: i32): i32 {
  let h: u32 = <u32>c * 2654435761;
  h ^= h >> 16;
  return <i32>(h & 1023);
}

function analyse(): void {
  buildCrcTab();
  imgOpaque = true;
  imgGrey = true;
  imgNColour = 0;
  imgTransKey = -1;
  imgHasAlpha = false;
  imgHasSemi = false;
  for (let i: i32 = 0; i < 1024; i++) COL_HASH[i] = -1;
  let firstTrans: i32 = -1; // RGB of the first fully-transparent pixel
  let transUniform: bool = true;
  let p: i32 = 0;
  for (let px: i32 = 0; px < NPIX; px++) {
    const r: i32 = IN_BUF[p];
    const g: i32 = IN_BUF[p + 1];
    const b: i32 = IN_BUF[p + 2];
    const a: i32 = IN_BUF[p + 3];
    p += 4;
    if (a !== 255) {
      imgOpaque = false;
      imgHasAlpha = true;
      if (a === 0) {
        const rgb: i32 = (r << 16) | (g << 8) | b;
        if (firstTrans < 0) firstTrans = rgb;
        else if (firstTrans !== rgb) transUniform = false;
      } else {
        imgHasSemi = true;
      }
    }
    if (r !== g || g !== b) imgGrey = false;
    // Colour counting (stop adding past 256, but keep the count honest).
    if (imgNColour <= 256) {
      const c: i32 = (r << 24) | (g << 16) | (b << 8) | a;
      let h: i32 = colHash(c);
      while (COL_HASH[h] >= 0 && PAL_COL[COL_HASH[h]] !== c) h = (h + 1) & 1023;
      if (COL_HASH[h] < 0) {
        if (imgNColour < 256) {
          COL_HASH[h] = imgNColour;
          PAL_COL[imgNColour] = c;
          PAL_CNT[imgNColour] = 1;
        }
        imgNColour++;
      } else {
        PAL_CNT[COL_HASH[h]]++;
      }
    }
  }
  // A tRNS key works when every fully-transparent pixel shares one RGB and
  // no opaque pixel uses that RGB.
  if (firstTrans >= 0 && transUniform) {
    let ok: bool = true;
    p = 0;
    for (let px: i32 = 0; px < NPIX; px++) {
      const r: i32 = IN_BUF[p];
      const g: i32 = IN_BUF[p + 1];
      const b: i32 = IN_BUF[p + 2];
      const a: i32 = IN_BUF[p + 3];
      p += 4;
      if (a === 255) {
        const rgb: i32 = (r << 16) | (g << 8) | b;
        if (rgb === firstTrans) {
          ok = false;
          break;
        }
      }
    }
    if (ok) imgTransKey = firstTrans;
  }
}

// Luminance (integer, Rec. 601 weights) of a packed RGBA colour.
function luminance(c: i32): i32 {
  const r: i32 = (c >> 24) & 0xff;
  const g: i32 = (c >> 16) & 0xff;
  const b: i32 = (c >> 8) & 0xff;
  return (r * 77 + g * 150 + b * 29) >> 8;
}

// Rebuild COL_HASH as colour -> position in PAL_COL after PAL_COL is sorted.
function rebuildColHash(): void {
  for (let i: i32 = 0; i < 1024; i++) COL_HASH[i] = -1;
  for (let i: i32 = 0; i < imgNColour; i++) {
    let h: i32 = colHash(PAL_COL[i]);
    while (COL_HASH[h] >= 0) h = (h + 1) & 1023;
    COL_HASH[h] = i;
  }
}

// Sort PAL_COL (and PAL_CNT with it) by count descending, ties by colour.
function sortPaletteByCount(): void {
  for (let i: i32 = 1; i < imgNColour; i++) {
    const c: i32 = PAL_COL[i];
    const n: i32 = PAL_CNT[i];
    let j: i32 = i - 1;
    while (j >= 0 && (PAL_CNT[j] < n || (PAL_CNT[j] === n && PAL_COL[j] > c))) {
      PAL_COL[j + 1] = PAL_COL[j];
      PAL_CNT[j + 1] = PAL_CNT[j];
      j--;
    }
    PAL_COL[j + 1] = c;
    PAL_CNT[j + 1] = n;
  }
  rebuildColHash();
}

// Sort PAL_COL by luminance ascending, ties by colour.
function sortPaletteByLum(): void {
  for (let i: i32 = 1; i < imgNColour; i++) {
    const c: i32 = PAL_COL[i];
    const n: i32 = PAL_CNT[i];
    const l: i32 = luminance(c);
    let j: i32 = i - 1;
    while (j >= 0) {
      const lj: i32 = luminance(PAL_COL[j]);
      if (lj < l || (lj === l && PAL_COL[j] < c)) break;
      PAL_COL[j + 1] = PAL_COL[j];
      PAL_CNT[j + 1] = PAL_CNT[j];
      j--;
    }
    PAL_COL[j + 1] = c;
    PAL_CNT[j + 1] = n;
  }
  rebuildColHash();
}

function palIndex(c: i32): i32 {
  let h: i32 = colHash(c);
  while (COL_HASH[h] >= 0 && PAL_COL[COL_HASH[h]] !== c) h = (h + 1) & 1023;
  return COL_HASH[h];
}

// ------------------------------------------------------------------- filters

function paeth(a: i32, b: i32, c: i32): i32 {
  const p: i32 = a + b - c;
  const pa: i32 = p > a ? p - a : a - p;
  const pb: i32 = p > b ? p - b : b - p;
  const pc: i32 = p > c ? p - c : c - p;
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Filter one row of samples. `cur`/`prev` are offsets into SAMPLES, `out`
// an offset into a filtered buffer, `stride` the row length in samples,
// `bpp` bytes per pixel. `prev` is -1 for the first row (the previous row
// is all zeros, per the PNG spec). Filter byte is written at out[0].
function filterRow(cur: i32, prev: i32, out: i32, stride: i32, bpp: i32, f: i32, dst: Uint8Array): void {
  dst[out] = <u8>f;
  if (f === 0) {
    for (let i: i32 = 0; i < stride; i++) dst[out + 1 + i] = SAMPLES[cur + i];
    return;
  }
  if (f === 1) {
    for (let i: i32 = 0; i < stride; i++) {
      const left: i32 = i >= bpp ? SAMPLES[cur + i - bpp] : 0;
      dst[out + 1 + i] = <u8>((SAMPLES[cur + i] - left) & 0xff);
    }
    return;
  }
  if (f === 2) {
    for (let i: i32 = 0; i < stride; i++) {
      const up: i32 = prev >= 0 ? SAMPLES[prev + i] : 0;
      dst[out + 1 + i] = <u8>((SAMPLES[cur + i] - up) & 0xff);
    }
    return;
  }
  if (f === 3) {
    for (let i: i32 = 0; i < stride; i++) {
      const left: i32 = i >= bpp ? SAMPLES[cur + i - bpp] : 0;
      const up: i32 = prev >= 0 ? SAMPLES[prev + i] : 0;
      dst[out + 1 + i] = <u8>((SAMPLES[cur + i] - ((left + up) >> 1)) & 0xff);
    }
    return;
  }
  // Paeth.
  for (let i: i32 = 0; i < stride; i++) {
    const left: i32 = i >= bpp ? SAMPLES[cur + i - bpp] : 0;
    const up: i32 = prev >= 0 ? SAMPLES[prev + i] : 0;
    const upLeft: i32 = prev >= 0 && i >= bpp ? SAMPLES[prev + i - bpp] : 0;
    dst[out + 1 + i] = <u8>((SAMPLES[cur + i] - paeth(left, up, upLeft)) & 0xff);
  }
}

// Minimum-sum cost of one filtered row: sum of |signed byte|.
function rowMinSum(dst: Uint8Array, out: i32, stride: i32): i32 {
  let s: i32 = 0;
  for (let i: i32 = 1; i <= stride; i++) {
    const v: i32 = dst[out + i];
    s += v >= 128 ? 256 - v : v;
  }
  return s;
}

// Static (byte-frequency) cost of one filtered row, in 1/256-bit units.
const COST_TAB = new Int32Array(256);
function buildCostTab(freq: Int32Array, total: i32): void {
  for (let b: i32 = 0; b < 256; b++) {
    const f: i32 = freq[b] + 1;
    const p: f64 = <f64>f / <f64>(total + 256);
    let c: f64 = -Math.log2(p) * 256.0;
    if (c < 256.0) c = 256.0;
    if (c > 3840.0) c = 3840.0;
    COST_TAB[b] = <i32>c;
  }
}

function rowStaticCost(dst: Uint8Array, out: i32, stride: i32): i32 {
  let s: i32 = 0;
  for (let i: i32 = 1; i <= stride; i++) s += COST_TAB[dst[out + i]];
  return s;
}

// ------------------------------------------------------------- DEFLATE core

// The filtered bytes the deflater reads.
let DEF_IN: Uint8Array = FILTERED;
let DEF_LEN: i32 = 0;
// Hash chain for match finding (3-byte hash -> 15-bit table).
const HEAD = new Int32Array(32768);
const PREV = new Int32Array(RGBA_BYTES + H);
const CHAIN_LIMIT: i32 = 32;
const GOOD_LEN: i32 = 16;
const NICE_LEN: i32 = 64;

function hash3(p: i32): i32 {
  return ((<i32>DEF_IN[p] << 10) ^ (<i32>DEF_IN[p + 1] << 5) ^ <i32>DEF_IN[p + 2]) & 32767;
}

// Length of the match between DEF_IN[a..] and DEF_IN[b..], capped at maxLen.
function matchLenAt(a: i32, b: i32, maxLen: i32): i32 {
  let len: i32 = 0;
  // Compare 4 bytes at a time where it is safe to read that far.
  while (len + 4 <= maxLen && a + len + 4 <= DEF_LEN && b + len + 4 <= DEF_LEN) {
    const x: u32 = load<u32>(DEF_IN.dataStart + <usize>(a + len));
    const y: u32 = load<u32>(DEF_IN.dataStart + <usize>(b + len));
    if (x !== y) break;
    len += 4;
  }
  while (len < maxLen && a + len < DEF_LEN && b + len < DEF_LEN) {
    if (DEF_IN[a + len] !== DEF_IN[b + len]) break;
    len++;
  }
  return len;
}

// Longest match at `pos` (3..maxLen), by scanning the hash chain.
// Returns the length, and writes the distance into `distOut[0]`.
const distOut = new Int32Array(1);
function longestMatch(pos: i32, maxLen: i32): i32 {
  if (pos + 3 > DEF_LEN || maxLen < 3) return 0;
  const h: i32 = hash3(pos);
  let cur: i32 = HEAD[h];
  let bestLen: i32 = 2;
  let bestDist: i32 = 0;
  let limit: i32 = CHAIN_LIMIT;
  let tried: i32 = 0;
  while (cur >= 0 && tried < limit) {
    const dist: i32 = pos - cur;
    if (dist > 32768) break;
    // The first byte matches by construction of the hash; check the
    // byte just past the current best length first (cheap rejection).
    if (bestLen < maxLen && cur + bestLen < DEF_LEN && pos + bestLen < DEF_LEN) {
      if (DEF_IN[cur + bestLen] !== DEF_IN[pos + bestLen]) {
        cur = PREV[cur];
        tried++;
        continue;
      }
    }
    const l: i32 = matchLenAt(pos, cur, maxLen);
    if (l > bestLen) {
      bestLen = l;
      bestDist = dist;
      if (l >= NICE_LEN) break;
      if (l >= GOOD_LEN) limit = CHAIN_LIMIT >> 2;
    }
    cur = PREV[cur];
    tried++;
  }
  if (bestLen >= 3) {
    distOut[0] = bestDist;
    return bestLen;
  }
  return 0;
}

function insertPos(pos: i32): void {
  if (pos + 3 > DEF_LEN) return;
  const h: i32 = hash3(pos);
  PREV[pos] = HEAD[h];
  HEAD[h] = pos;
}

// Reset the match table for one parse pass over [bs, be): clear it and
// pre-insert the 32 KiB window before the block, so matches can reach
// back into the previous block but never forward into unprocessed data.
function resetChain(bs: i32): void {
  for (let i: i32 = 0; i < 32768; i++) HEAD[i] = -1;
  const from: i32 = max(0, bs - 32768);
  for (let p: i32 = from; p < bs; p++) insertPos(p);
}

// ------------------------------------------------------------ token storage

const MAX_BLOCK: i32 = 131072;
const TOK_ISMATCH = new Uint8Array(MAX_BLOCK + 2);
const TOK_LIT = new Uint8Array(MAX_BLOCK + 2);
const TOK_LEN = new Uint16Array(MAX_BLOCK + 2);
const TOK_DIST = new Uint16Array(MAX_BLOCK + 2);
let tokN: i32 = 0;

// DP arrays for one block.
const DP_COST = new Int32Array(MAX_BLOCK + 2);
const DP_LEN = new Int16Array(MAX_BLOCK + 2);
const DP_DIST = new Int32Array(MAX_BLOCK + 2);

// Frequencies for the block's Huffman tables.
const LIT_FREQ = new Int32Array(288);
const DIST_FREQ = new Int32Array(32);
const LIT_LEN = new Uint8Array(288);
const LIT_CODE = new Uint16Array(288);
const DIST_LEN = new Uint8Array(32);
const DIST_CODE = new Uint16Array(32);

// Boundary lengths (length-symbol bases + 258): the only lengths whose
// code cost can differ, so the DP only needs to try these.
const BOUNDARY: StaticArray<i32> = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67,
  83, 99, 115, 131, 163, 195, 227, 258,
];

// Cost tables for the DP (filled from the current Huffman lengths).
const DP_LIT_COST = new Int32Array(256);
const DP_LEN_COST = new Int32Array(29); // per length symbol
const DP_DIST_COST = new Int32Array(30); // per distance symbol

function fillDpCosts(): void {
  // A symbol the cost-model Huffman never saw still costs something to
  // emit (the final Huffman will give it a code); charging 0 for it
  // makes the DP prefer literals over matches on a tie and breaks
  // compression on blocks that start mid-match. Charge the max length.
  for (let b: i32 = 0; b < 256; b++) DP_LIT_COST[b] = LIT_LEN[b] > 0 ? LIT_LEN[b] : 15;
  for (let s: i32 = 0; s < 29; s++) {
    DP_LEN_COST[s] = (LIT_LEN[257 + s] > 0 ? LIT_LEN[257 + s] : 15) + LEN_EXT[s];
  }
  for (let s: i32 = 0; s < 30; s++) {
    DP_DIST_COST[s] = (DIST_LEN[s] > 0 ? DIST_LEN[s] : 15) + DIST_EXT[s];
  }
}

function fillFixedCosts(): void {
  for (let b: i32 = 0; b < 256; b++) DP_LIT_COST[b] = fixedLitLen(b);
  for (let s: i32 = 0; s < 29; s++) {
    DP_LEN_COST[s] = fixedLitLen(257 + s) + LEN_EXT[s];
  }
  for (let s: i32 = 0; s < 30; s++) DP_DIST_COST[s] = 5 + DIST_EXT[s];
}

// Cost (bits) of a match of length `len` at distance `dist`.
function matchCost(len: i32, dist: i32): i32 {
  const ls: i32 = lenSym(len);
  const ds: i32 = distSym(dist);
  return DP_LEN_COST[ls - 257] + DP_DIST_COST[ds];
}

// Greedy/lazy parse of one block: fills TOK_* and returns the token count.
// Also counts LIT_FREQ/DIST_FREQ. Used to build the first cost model.
function greedyParse(bs: i32, be: i32): i32 {
  resetChain(bs);
  tokN = 0;
  for (let i: i32 = 0; i < 288; i++) LIT_FREQ[i] = 0;
  for (let i: i32 = 0; i < 32; i++) DIST_FREQ[i] = 0;
  let pos: i32 = bs;
  while (pos < be) {
    const maxLen: i32 = min(258, be - pos);
    const l: i32 = longestMatch(pos, maxLen);
    if (l >= 3) {
      const d: i32 = distOut[0];
      TOK_ISMATCH[tokN] = 1;
      TOK_LEN[tokN] = <u16>l;
      TOK_DIST[tokN] = <u16>d;
      tokN++;
      LIT_FREQ[lenSym(l)]++;
      DIST_FREQ[distSym(d)]++;
      for (let k: i32 = pos; k < pos + l; k++) insertPos(k);
      pos += l;
    } else {
      TOK_ISMATCH[tokN] = 0;
      TOK_LIT[tokN] = DEF_IN[pos];
      tokN++;
      LIT_FREQ[DEF_IN[pos]]++;
      insertPos(pos);
      pos++;
    }
  }
  LIT_FREQ[256]++; // end of block
  return tokN;
}

// DP optimal parse of one block with the current cost tables.
// Fills TOK_* and counts frequencies. Returns the token count.
function dpParse(bs: i32, be: i32): i32 {
  resetChain(bs);
  const blen: i32 = be - bs;
  for (let i: i32 = 0; i <= blen; i++) {
    DP_COST[i] = 0x3fffffff;
    DP_LEN[i] = 0;
    DP_DIST[i] = 0;
  }
  DP_COST[0] = 0;
  for (let i: i32 = 0; i < blen; i++) {
    const base: i32 = DP_COST[i];
    if (base >= 0x3fffffff) continue;
    const pos: i32 = bs + i;
    // Literal.
    const lc: i32 = base + DP_LIT_COST[DEF_IN[pos]];
    if (lc < DP_COST[i + 1]) {
      DP_COST[i + 1] = lc;
      DP_LEN[i + 1] = 0;
    }
    // Matches.
    const maxLen: i32 = min(258, blen - i);
    const l: i32 = longestMatch(pos, maxLen);
    if (i === 0) {
    }
    if (l >= 3) {
      const d: i32 = distOut[0];
      // Try the boundary lengths up to the longest match, plus the
      // longest match itself (it may not be a boundary length).
      let prevB: i32 = 0;
      for (let bi: i32 = 0; bi < 29; bi++) {
        const b: i32 = BOUNDARY[bi];
        if (b > l) break;
        if (b === prevB) continue;
        prevB = b;
        const c: i32 = base + matchCost(b, d);
        if (c < DP_COST[i + b]) {
          DP_COST[i + b] = c;
          DP_LEN[i + b] = <i16>b;
          DP_DIST[i + b] = d;
        }
      }
      if (l !== prevB) {
        const c: i32 = base + matchCost(l, d);
        if (c < DP_COST[i + l]) {
          DP_COST[i + l] = c;
          DP_LEN[i + l] = <i16>l;
          DP_DIST[i + l] = d;
        }
      }
    }
    insertPos(pos);
  }
  // Backtrack to tokens (in reverse), then reverse into TOK_*.
  for (let i: i32 = 0; i < 288; i++) LIT_FREQ[i] = 0;
  for (let i: i32 = 0; i < 32; i++) DIST_FREQ[i] = 0;
  let rev: i32 = 0;
  let j: i32 = blen;
  while (j > 0) {
    const ml: i32 = DP_LEN[j];
    if (ml === 0) {
      TOK_ISMATCH[rev] = 0;
      TOK_LIT[rev] = DEF_IN[bs + j - 1];
      LIT_FREQ[DEF_IN[bs + j - 1]]++;
      rev++;
      j--;
    } else {
      TOK_ISMATCH[rev] = 1;
      TOK_LEN[rev] = <u16>ml;
      TOK_DIST[rev] = <u16>DP_DIST[j];
      LIT_FREQ[lenSym(ml)]++;
      DIST_FREQ[distSym(DP_DIST[j])]++;
      rev++;
      j -= ml;
    }
  }
  LIT_FREQ[256]++;
  // Reverse the token run into place.
  tokN = rev;
  for (let a: i32 = 0, b: i32 = rev - 1; a < b; a++, b--) {
    let t: i32 = TOK_ISMATCH[a]; TOK_ISMATCH[a] = TOK_ISMATCH[b]; TOK_ISMATCH[b] = <u8>t;
    t = TOK_LIT[a]; TOK_LIT[a] = TOK_LIT[b]; TOK_LIT[b] = <u8>t;
    let u: i32 = TOK_LEN[a]; TOK_LEN[a] = TOK_LEN[b]; TOK_LEN[b] = <u16>u;
    u = TOK_DIST[a]; TOK_DIST[a] = TOK_DIST[b]; TOK_DIST[b] = <u16>u;
  }
  return tokN;
}

// ------------------------------------------------------------ block encoding

// Write the dynamic-Huffman header for the current LIT_LEN/DIST_LEN.
function writeDynHeader(bw: BitWriter, hlit: i32, hdist: i32): void {
  // Count code-length-code frequencies.
  const clFreq = new Int32Array(19);
  // Emit the literal/length + distance lengths, RLE'd.
  // First pass: build the RLE symbol stream into scratch arrays.
  const syms = new Int32Array(288 + 32);
  let nsym: i32 = 0;
  // Walk the lengths and RLE them.
  const total: i32 = hlit + hdist;
  const all = new Int32Array(288 + 32);
  for (let i: i32 = 0; i < hlit; i++) all[i] = LIT_LEN[i];
  for (let i: i32 = 0; i < hdist; i++) all[hlit + i] = DIST_LEN[i];
  let i: i32 = 0;
  while (i < total) {
    const v: i32 = all[i];
    let run: i32 = 1;
    while (i + run < total && all[i + run] === v) run++;
    if (v === 0) {
      let left: i32 = run;
      while (left >= 11) {
        const take: i32 = min(left, 138);
        syms[nsym++] = 18;
        syms[nsym++] = take;
        left -= take;
      }
      if (left >= 3) {
        syms[nsym++] = 17;
        syms[nsym++] = left;
        left = 0;
      }
      while (left > 0) {
        syms[nsym++] = 0;
        left--;
      }
    } else {
      syms[nsym++] = v;
      let left: i32 = run - 1;
      while (left >= 3) {
        const take: i32 = min(left, 6);
        syms[nsym++] = 16;
        syms[nsym++] = take;
        left -= take;
      }
      while (left > 0) {
        syms[nsym++] = v;
        left--;
      }
    }
    i += run;
  }
  // Code-length-code lengths from the RLE symbols.
  for (let k: i32 = 0; k < nsym; k++) {
    const s: i32 = syms[k];
    if (s <= 15) clFreq[s]++;
    else if (s === 16) {
      clFreq[16]++;
      k++; // skip the repeat count
    } else if (s === 17) {
      clFreq[17]++;
      k++;
    } else {
      clFreq[18]++;
      k++;
    }
  }
  const clLen = new Uint8Array(19);
  huffLengths(clFreq, 19, clLen);
  const clCode = new Uint16Array(19);
  canonCodes(clLen, clCode, 19);
  // Trim trailing zero code-length lengths (at least 4 must be written).
  let hclen: i32 = 19;
  while (hclen > 4 && clLen[CL_ORDER[hclen - 1]] === 0) hclen--;
  bw.putBits(<u32>(hlit - 257), 5);
  bw.putBits(<u32>(hdist - 1), 5);
  bw.putBits(<u32>(hclen - 4), 4);
  for (let k: i32 = 0; k < hclen; k++) {
    bw.putBits(clLen[CL_ORDER[k]], 3);
  }
  // The RLE symbols, using the code-length code.
  for (let k: i32 = 0; k < nsym; k++) {
    const s: i32 = syms[k];
    if (s <= 15) {
      bw.putBits(clCode[s], clLen[s]);
    } else if (s === 16) {
      bw.putBits(clCode[16], clLen[16]);
      bw.putBits(<u32>syms[k + 1] - 3, 2);
      k++;
    } else if (s === 17) {
      bw.putBits(clCode[17], clLen[17]);
      bw.putBits(<u32>syms[k + 1] - 3, 3);
      k++;
    } else {
      bw.putBits(clCode[18], clLen[18]);
      bw.putBits(<u32>syms[k + 1] - 11, 7);
      k++;
    }
  }
}

// Encode the tokens in TOK_* (tokN of them) as one deflate block.
// `isLast` marks the final block. Returns the number of bits written.
function encodeBlock(bw: BitWriter, isLast: bool): i32 {
  const startBits: i32 = bw.bytes * 8 + bw.nbit;
  // Trim the literal/length and distance alphabets.
  let hlit: i32 = 288;
  while (hlit > 257 && LIT_LEN[hlit - 1] === 0) hlit--;
  let hdist: i32 = 32;
  while (hdist > 1 && DIST_LEN[hdist - 1] === 0) hdist--;
  // Estimate the dynamic-block size vs the fixed-block size.
  // (Fixed uses fixedLitLen for literals/lengths and 5-bit distances.)
  let dynBits: i32 = 0;
  for (let i: i32 = 0; i < tokN; i++) {
    if (TOK_ISMATCH[i] === 0) dynBits += LIT_LEN[TOK_LIT[i]];
    else {
      const ls: i32 = lenSym(TOK_LEN[i]);
      const ds: i32 = distSym(TOK_DIST[i]);
      dynBits += LIT_LEN[ls] + LEN_EXT[ls - 257] + DIST_LEN[ds] + DIST_EXT[ds];
    }
  }
  dynBits += LIT_LEN[256];
  let fixBits: i32 = 0;
  for (let i: i32 = 0; i < tokN; i++) {
    if (TOK_ISMATCH[i] === 0) fixBits += fixedLitLen(TOK_LIT[i]);
    else {
      const ls: i32 = lenSym(TOK_LEN[i]);
      const ds: i32 = distSym(TOK_DIST[i]);
      fixBits += fixedLitLen(ls) + LEN_EXT[ls - 257] + 5 + DIST_EXT[ds];
    }
  }
  fixBits += fixedLitLen(256);
  // Header cost, roughly: dynamic header vs 3 bits for fixed.
  // (Dynamic header is at least ~14 bits + the code-length table.)
  const useFixed: bool = fixBits + 3 <= dynBits + 40;
  if (useFixed) {
    bw.putBit(isLast ? 1 : 0);
    bw.putBits(1, 2); // BTYPE = 01 fixed
    for (let i: i32 = 0; i < tokN; i++) {
      if (TOK_ISMATCH[i] === 0) {
        const s: i32 = TOK_LIT[i];
        const len: i32 = fixedLitLen(s);
        // Fixed literal codes, bit-reversed for putBits.
        let code: u32;
        if (s < 144) code = <u32>(0x30 + s);
        else code = <u32>(0x190 + (s - 144));
        bw.putBits(revBits(code, len), len);
      } else {
        const l: i32 = TOK_LEN[i];
        const d: i32 = TOK_DIST[i];
        const ls: i32 = lenSym(l);
        const fl: i32 = fixedLitLen(ls);
        let code: u32;
        if (ls < 280) code = <u32>(ls - 256);
        else code = <u32>(0xc0 + (ls - 280));
        bw.putBits(revBits(code, fl), fl);
        bw.putBits(<u32>(l - LEN_BASE[ls - 257]), LEN_EXT[ls - 257]);
        const ds: i32 = distSym(d);
        bw.putBits(revBits(<u32>ds, 5), 5);
        bw.putBits(<u32>(d - DIST_BASE[ds]), DIST_EXT[ds]);
      }
    }
    const fl: i32 = fixedLitLen(256);
    bw.putBits(revBits(0, fl), fl); // end of block (256 -> code 0, 7 bits)
  } else {
    bw.putBit(isLast ? 1 : 0);
    bw.putBits(2, 2); // BTYPE = 10 dynamic
    writeDynHeader(bw, hlit, hdist);
    for (let i: i32 = 0; i < tokN; i++) {
      if (TOK_ISMATCH[i] === 0) {
        const s: i32 = TOK_LIT[i];
        bw.putBits(LIT_CODE[s], LIT_LEN[s]);
      } else {
        const l: i32 = TOK_LEN[i];
        const d: i32 = TOK_DIST[i];
        const ls: i32 = lenSym(l);
        const ds: i32 = distSym(d);
        bw.putBits(LIT_CODE[ls], LIT_LEN[ls]);
        bw.putBits(<u32>(l - LEN_BASE[ls - 257]), LEN_EXT[ls - 257]);
        bw.putBits(DIST_CODE[ds], DIST_LEN[ds]);
        bw.putBits(<u32>(d - DIST_BASE[ds]), DIST_EXT[ds]);
      }
    }
    bw.putBits(LIT_CODE[256], LIT_LEN[256]);
  }
  return bw.bytes * 8 + bw.nbit - startBits;
}

// Compress DEF_IN[0..DEF_LEN) into DEFLATE_BUF as one zlib stream.
// Returns the zlib stream length.
function deflateAll(): i32 {
  const bw = new BitWriter(DEFLATE_BUF);
  bw.reset();
  // zlib header: CMF=0x78, FLG chosen so the header is a multiple of 31
  // (0x78 0x9c is the standard level-9 header; FCHECK makes it valid).
  bw.buf[0] = 0x78;
  bw.buf[1] = 0x9c;
  bw.pos = 2;
  for (let i: i32 = 0; i < 32768; i++) HEAD[i] = -1;
  let pos: i32 = 0;
  while (pos < DEF_LEN) {
    const be: i32 = min(DEF_LEN, pos + MAX_BLOCK);
    const isLast: bool = be === DEF_LEN;
    // Pass 1: greedy parse with fixed costs -> first Huffman tables.
    greedyParse(pos, be);
    huffLengths(LIT_FREQ, 288, LIT_LEN);
    huffLengths(DIST_FREQ, 32, DIST_LEN);
    canonCodes(LIT_LEN, LIT_CODE, 288);
    canonCodes(DIST_LEN, DIST_CODE, 32);
    // Pass 2: DP optimal parse with those costs, then rebuild tables.
    fillDpCosts();
    dpParse(pos, be);
    huffLengths(LIT_FREQ, 288, LIT_LEN);
    huffLengths(DIST_FREQ, 32, DIST_LEN);
    canonCodes(LIT_LEN, LIT_CODE, 288);
    canonCodes(DIST_LEN, DIST_CODE, 32);
    encodeBlock(bw, isLast);
    pos = be;
  }
  bw.align();
  const ad: u32 = adler32(DEF_IN, 0, DEF_LEN);
  bw.buf[bw.pos++] = <u8>((ad >>> 24) & 0xff);
  bw.buf[bw.pos++] = <u8>((ad >>> 16) & 0xff);
  bw.buf[bw.pos++] = <u8>((ad >>> 8) & 0xff);
  bw.buf[bw.pos++] = <u8>(ad & 0xff);
  return bw.pos;
}

// ------------------------------------------------------------ form building

// The form being built right now.
let formType: i32 = 6; // PNG colour type
let formStride: i32 = 0; // sample bytes per row
let formBpp: i32 = 4; // sample bytes per pixel
let formTrns: i32 = 0; // 0 none, 1 palette alpha, 2 grey key, 3 RGB key
let formPalN: i32 = 0;

// formKind: 0 palette-count, 1 palette-luminance, 2 grey, 3 RGB, 4 RGBA.
// Builds SAMPLES and sets the form* fields. Returns false if not usable.
function buildSamples(kind: i32): bool {
  if (kind === 0 || kind === 1) {
    if (imgNColour > 256) return false;
    if (kind === 0) sortPaletteByCount();
    else sortPaletteByLum();
    formType = 3;
    formStride = W;
    formBpp = 1;
    formPalN = imgNColour;
    formTrns = 0;
    for (let i: i32 = 0; i < imgNColour; i++) {
      if (((PAL_COL[i] >> 0) & 0xff) !== 255) {
        formTrns = 1;
        break;
      }
    }
    let p: i32 = 0;
    for (let px: i32 = 0; px < NPIX; px++) {
      const c: i32 =
        (<i32>IN_BUF[p] << 24) | (<i32>IN_BUF[p + 1] << 16) | (<i32>IN_BUF[p + 2] << 8) | <i32>IN_BUF[p + 3];
      SAMPLES[px] = <u8>palIndex(c);
      p += 4;
    }
    return true;
  }
  if (kind === 2) {
    if (!imgGrey) return false;
    // Grey (+tRNS key) cannot represent semi-transparent pixels.
    if (imgHasSemi) return false;
    formType = 0;
    formStride = W;
    formBpp = 1;
    formPalN = 0;
    formTrns = imgTransKey >= 0 ? 2 : 0;
    let p: i32 = 0;
    for (let px: i32 = 0; px < NPIX; px++) {
      SAMPLES[px] = IN_BUF[p];
      p += 4;
    }
    return true;
  }
  if (kind === 3) {
    // RGB (+tRNS key) cannot represent semi-transparent pixels.
    if (imgHasSemi) return false;
    formType = 2;
    formStride = W * 3;
    formBpp = 3;
    formPalN = 0;
    formTrns = imgTransKey >= 0 ? 3 : 0;
    let p: i32 = 0;
    let q: i32 = 0;
    for (let px: i32 = 0; px < NPIX; px++) {
      SAMPLES[q] = IN_BUF[p];
      SAMPLES[q + 1] = IN_BUF[p + 1];
      SAMPLES[q + 2] = IN_BUF[p + 2];
      p += 4;
      q += 3;
    }
    return true;
  }
  // RGBA.
  formType = 6;
  formStride = W * 4;
  formBpp = 4;
  formPalN = 0;
  formTrns = 0;
  for (let i: i32 = 0; i < RGBA_BYTES; i++) SAMPLES[i] = IN_BUF[i];
  return true;
}

// ----------------------------------------------------- filter strategy choice

// Filter every row of SAMPLES into `dst` with the given mode and return the
// total static cost. mode: 0 minsum, 1 static-cost, 2 fixed Paeth,
// 3 fixed Up, 4 fixed None. When `countFreq` is set, the byte frequencies
// of the filtered data are accumulated into `freq`.
const FREQ_TMP = new Int32Array(256);
function filterAll(stride: i32, bpp: i32, mode: i32, dst: Uint8Array, countFreq: bool): i64 {
  let totalCost: i64 = 0;
  if (countFreq) for (let b: i32 = 0; b < 256; b++) FREQ_TMP[b] = 0;
  const rowLen: i32 = stride + 1;
  for (let y: i32 = 0; y < H; y++) {
    const cur: i32 = y * stride;
    const prev: i32 = y === 0 ? -1 : (y - 1) * stride;
    const out: i32 = y * rowLen;
    let f: i32 = 0;
    if (mode === 2) f = 4;
    else if (mode === 3) f = 2;
    else if (mode === 4) f = 0;
    else {
      // Try all five filters on this row, keep the cheapest by the mode.
      let best: i32 = 0x7fffffff;
      for (let cand: i32 = 0; cand < 5; cand++) {
        filterRow(cur, prev, out, stride, bpp, cand, TRIAL);
        const c: i32 = mode === 0 ? rowMinSum(TRIAL, out, stride) : rowStaticCost(TRIAL, out, stride);
        if (c < best) {
          best = c;
          f = cand;
        }
      }
      // Re-filter with the winner into the real destination.
      filterRow(cur, prev, out, stride, bpp, f, dst);
      totalCost += <i64>best;
      if (countFreq) {
        for (let i: i32 = 1; i <= stride; i++) FREQ_TMP[dst[out + i]]++;
      }
      continue;
    }
    filterRow(cur, prev, out, stride, bpp, f, dst);
    if (countFreq) {
      for (let i: i32 = 1; i <= stride; i++) FREQ_TMP[dst[out + i]]++;
    }
  }
  // Static cost of the whole filtered stream (for modes 2-4, and for
  // reporting the minsum mode's cost under the same table).
  if (mode !== 0 && mode !== 1) {
    totalCost = 0;
    for (let y: i32 = 0; y < H; y++) {
      totalCost += <i64>rowStaticCost(dst, y * rowLen, stride);
    }
  }
  return totalCost;
}

// Choose the best filter strategy for the current form, fill FILTERED with
// it, and return the filtered length.
function filterBest(): i32 {
  const stride: i32 = formStride;
  const bpp: i32 = formBpp;
  // Pass 1: minsum, and build the static-cost table from its bytes.
  filterAll(stride, bpp, 0, TRIAL, true);
  buildCostTab(FREQ_TMP, H * stride);
  let bestMode: i32 = 0;
  let bestCost: i64 = 0;
  for (let y: i32 = 0; y < H; y++) bestCost += <i64>rowStaticCost(TRIAL, y * (stride + 1), stride);
  // Pass 2: static-cost per row.
  let c: i64 = filterAll(stride, bpp, 1, TRIAL, false);
  if (c < bestCost) {
    bestCost = c;
    bestMode = 1;
  }
  // Passes 3-5: fixed filters.
  for (let mode: i32 = 2; mode <= 4; mode++) {
    c = filterAll(stride, bpp, mode, TRIAL, false);
    if (c < bestCost) {
      bestCost = c;
      bestMode = mode;
    }
  }
  filterAll(stride, bpp, bestMode, FILTERED, false);
  return H * (stride + 1);
}

// -------------------------------------------------------------- PNG encoding

function putU32BE(buf: Uint8Array, pos: i32, v: u32): void {
  buf[pos] = <u8>((v >>> 24) & 0xff);
  buf[pos + 1] = <u8>((v >>> 16) & 0xff);
  buf[pos + 2] = <u8>((v >>> 8) & 0xff);
  buf[pos + 3] = <u8>(v & 0xff);
}

function putU16BE(buf: Uint8Array, pos: i32, v: i32): void {
  buf[pos] = <u8>((v >>> 8) & 0xff);
  buf[pos + 1] = <u8>(v & 0xff);
}

// Write one PNG chunk (length + type + data + CRC). Returns the new pos.
function writeChunk(buf: Uint8Array, pos: i32, type: u32, data: Uint8Array, dOff: i32, dLen: i32): i32 {
  putU32BE(buf, pos, <u32>dLen);
  putU32BE(buf, pos + 4, type);
  for (let i: i32 = 0; i < dLen; i++) buf[pos + 8 + i] = data[dOff + i];
  const crc: u32 = crc32(buf, pos + 4, 4 + dLen);
  putU32BE(buf, pos + 8 + dLen, crc);
  return pos + 12 + dLen;
}

const IHDR_T: u32 = 0x49484452; // "IHDR"
const PLTE_T: u32 = 0x504c5445; // "PLTE"
const TRNS_T: u32 = 0x74524e53; // "tRNS"
const IDAT_T: u32 = 0x49444154; // "IDAT"
const IEND_T: u32 = 0x49454e44; // "IEND"

// Assemble the PNG for the current form into OUT_BUF (the deflate stream
// is already in DEFLATE_BUF, `zlen` bytes). Returns the PNG length.
function writePng(zlen: i32): i32 {
  let pos: i32 = 0;
  // Signature.
  OUT_BUF[0] = 0x89; OUT_BUF[1] = 0x50; OUT_BUF[2] = 0x4e; OUT_BUF[3] = 0x47;
  OUT_BUF[4] = 0x0d; OUT_BUF[5] = 0x0a; OUT_BUF[6] = 0x1a; OUT_BUF[7] = 0x0a;
  pos = 8;
  // IHDR.
  const ihdr = new Uint8Array(13);
  putU32BE(ihdr, 0, <u32>W);
  putU32BE(ihdr, 4, <u32>H);
  ihdr[8] = 8; // bit depth
  ihdr[9] = <u8>formType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  pos = writeChunk(OUT_BUF, pos, IHDR_T, ihdr, 0, 13);
  // PLTE for palette forms.
  if (formType === 3) {
    const plte = new Uint8Array(formPalN * 3);
    for (let i: i32 = 0; i < formPalN; i++) {
      const c: i32 = PAL_COL[i];
      plte[i * 3] = <u8>((c >> 24) & 0xff);
      plte[i * 3 + 1] = <u8>((c >> 16) & 0xff);
      plte[i * 3 + 2] = <u8>((c >> 8) & 0xff);
    }
    pos = writeChunk(OUT_BUF, pos, PLTE_T, plte, 0, formPalN * 3);
  }
  // tRNS.
  if (formTrns === 1) {
    let last: i32 = -1;
    for (let i: i32 = 0; i < formPalN; i++) {
      if ((PAL_COL[i] & 0xff) !== 255) last = i;
    }
    if (last >= 0) {
      const tr = new Uint8Array(last + 1);
      for (let i: i32 = 0; i <= last; i++) tr[i] = <u8>(PAL_COL[i] & 0xff);
      pos = writeChunk(OUT_BUF, pos, TRNS_T, tr, 0, last + 1);
    }
  } else if (formTrns === 2) {
    const tr = new Uint8Array(2);
    putU16BE(tr, 0, (imgTransKey >> 16) & 0xff);
    pos = writeChunk(OUT_BUF, pos, TRNS_T, tr, 0, 2);
  } else if (formTrns === 3) {
    const tr = new Uint8Array(6);
    putU16BE(tr, 0, (imgTransKey >> 16) & 0xff);
    putU16BE(tr, 2, (imgTransKey >> 8) & 0xff);
    putU16BE(tr, 4, imgTransKey & 0xff);
    pos = writeChunk(OUT_BUF, pos, TRNS_T, tr, 0, 6);
  }
  // IDAT.
  pos = writeChunk(OUT_BUF, pos, IDAT_T, DEFLATE_BUF, 0, zlen);
  // IEND.
  pos = writeChunk(OUT_BUF, pos, IEND_T, DEFLATE_BUF, 0, 0);
  return pos;
}

// ------------------------------------------------------------------- driver

const BEST_PNG = new Uint8Array(MAX_PNG + 4096);
let bestSize: i32 = 0x7fffffff;

// Evaluate one form: build samples, pick filters, deflate, write the PNG,
// and keep it if it is the smallest so far. Returns the PNG size.
function evalForm(kind: i32): i32 {
  if (!buildSamples(kind)) return 0x7fffffff;
  const flen: i32 = filterBest();
  DEF_IN = FILTERED;
  DEF_LEN = flen;
  const zlen: i32 = deflateAll();
  const plen: i32 = writePng(zlen);
  if (plen < bestSize) {
    bestSize = plen;
    for (let i: i32 = 0; i < plen; i++) BEST_PNG[i] = OUT_BUF[i];
  }
  return plen;
}

// Compress the RGBA pixels in IN_BUF (1280x720) and return the PNG length.
export function compress(width: i32, height: i32): i32 {
  if (width !== W || height !== H) return -1;
  analyse();
  bestSize = 0x7fffffff;
  // Screen the forms by static cost first, then deflate only the best two.
  // (Static cost of the filtered data is a good proxy for deflate size.)
  const kindCost = new Float64Array(5);
  const kindOk = new Uint8Array(5);
  for (let k: i32 = 0; k < 5; k++) {
    if (!buildSamples(k)) {
      kindOk[k] = 0;
      kindCost[k] = 1e18;
      continue;
    }
    kindOk[k] = 1;
    const flen: i32 = filterBest();
    // Static cost of the filtered data (Huffman part of the deflate size).
    let sc: f64 = 0;
    for (let i: i32 = 0; i < flen; i++) sc += <f64>COST_TAB[FILTERED[i]];
    kindCost[k] = sc;
  }
  // Pick the two cheapest forms.
  let best1: i32 = -1;
  let best2: i32 = -1;
  for (let k: i32 = 0; k < 5; k++) {
    if (kindOk[k] === 0) continue;
    if (best1 < 0 || kindCost[k] < kindCost[best1]) {
      best2 = best1;
      best1 = k;
    } else if (best2 < 0 || kindCost[k] < kindCost[best2]) {
      best2 = k;
    }
  }
  if (best1 < 0) return -1;
  evalForm(best1);
  if (best2 >= 0) evalForm(best2);
  for (let i: i32 = 0; i < bestSize; i++) OUT_BUF[i] = BEST_PNG[i];
  outLen = bestSize;
  return bestSize;
}

// Hybrid interface: analyse the image once, then prepare one form at a
// time (samples + filters) WITHOUT deflating, so the host can deflate the
// filtered bytes with its own zlib. Returns the filtered length, or -1
// when the form is not usable for this image.
export function analyseImage(): void {
  analyse();
}
let preparedLen: i32 = 0;
export function prepareForm(kind: i32): i32 {
  if (!buildSamples(kind)) return -1;
  const flen: i32 = filterBest();
  DEF_IN = FILTERED;
  DEF_LEN = flen;
  preparedLen = flen;
  return flen;
}
export function filteredPtr(): usize {
  return FILTERED.dataStart;
}
export function filteredLen(): i32 {
  return preparedLen;
}
export function formTypeOut(): i32 {
  return formType;
}
export function formPalNOut(): i32 {
  return formPalN;
}
export function formTrnsOut(): i32 {
  return formTrns;
}
export function formPalPtr(): usize {
  return PAL_COL.dataStart;
}
export function formTransKeyOut(): i32 {
  return imgTransKey;
}
// Prepare one form with a SPECIFIC filter mode (0 minsum, 1 static-cost,
// 2 Paeth, 3 Up, 4 None) instead of the static-cost-best mode, so the host
// can pick the mode by actual zlib size. Returns the filtered length, or
// -1 when the form is not usable for this image.
export function prepareFormMode(kind: i32, mode: i32): i32 {
  if (!buildSamples(kind)) return -1;
  const stride: i32 = formStride;
  const bpp: i32 = formBpp;
  if (mode === 0) {
    filterAll(stride, bpp, 0, FILTERED, true);
    buildCostTab(FREQ_TMP, H * stride);
  } else {
    filterAll(stride, bpp, 0, TRIAL, true);
    buildCostTab(FREQ_TMP, H * stride);
    filterAll(stride, bpp, mode, FILTERED, false);
  }
  DEF_IN = FILTERED;
  DEF_LEN = H * (stride + 1);
  preparedLen = DEF_LEN;
  return DEF_LEN;
}
