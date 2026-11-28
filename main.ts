// main.ts — png-squeeze entrypoint (Node 22, erasable TS).
// Reads /input/<id>/image.png for i001..i008, squeezes each through the
// WASM module (colour-type reduction + per-row filter choice) and Node's
// built-in zlib for the DEFLATE step, and writes /output/<id>/image.png.
//
// The WASM module does the image analysis, palette reduction and filter
// selection at native speed. The DEFLATE uses Node's zlib (level 9,
// several strategies tried, smallest wins) because it is a correct,
// well-tested compressor. This file only decodes the input PNG and drives
// the module, so the per-image work in JS is an inflate + a few deflates.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync, deflateSync, constants as zlibConstants } from "node:zlib";

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? "/input";
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
const IDS = ["i001", "i002", "i003", "i004", "i005", "i006", "i007", "i008"];

const HERE = dirname(fileURLToPath(import.meta.url));

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Decode a stored RGBA PNG (colour type 6, bit depth 8) into RGBA bytes.
function decodePng(buf: Buffer): { w: number; h: number; rgba: Buffer } {
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
    throw new Error("bad PNG signature");
  }
  let off = 8;
  let w = 0;
  let h = 0;
  let colourType = 0;
  const idat: Buffer[] = [];
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      colourType = data[9];
      if (data[8] !== 8 || colourType !== 6) {
        throw new Error("expected 8-bit RGBA input");
      }
    } else if (type === "IDAT") {
      idat.push(data);
    } else if (type === "IEND") {
      break;
    }
    off += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * 4;
  const rgba = Buffer.alloc(w * h * 4);
  let src = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[src];
    const row = raw.subarray(src + 1, src + 1 + stride);
    const prev = y === 0 ? null : rgba.subarray((y - 1) * stride, y * stride);
    const out = rgba.subarray(y * stride, (y + 1) * stride);
    if (f === 0) {
      row.copy(out);
    } else if (f === 1) {
      for (let i = 0; i < stride; i++) {
        const left = i >= 4 ? out[i - 4] : 0;
        out[i] = (row[i] + left) & 0xff;
      }
    } else if (f === 2) {
      for (let i = 0; i < stride; i++) {
        out[i] = (row[i] + (prev ? prev[i] : 0)) & 0xff;
      }
    } else if (f === 3) {
      for (let i = 0; i < stride; i++) {
        const left = i >= 4 ? out[i - 4] : 0;
        const up = prev ? prev[i] : 0;
        out[i] = (row[i] + ((left + up) >> 1)) & 0xff;
      }
    } else if (f === 4) {
      for (let i = 0; i < stride; i++) {
        const left = i >= 4 ? out[i - 4] : 0;
        const up = prev ? prev[i] : 0;
        const upLeft = i >= 4 && prev ? prev[i - 4] : 0;
        out[i] = (row[i] + paeth(left, up, upLeft)) & 0xff;
      }
    } else {
      throw new Error("bad filter " + f);
    }
    src += 1 + stride;
  }
  return { w, h, rgba };
}

// CRC-32 (PNG polynomial) over a Buffer.
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf: Buffer, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, "ascii");
  data.copy(out, 8);
  const crc = crc32(out, 4, 8 + data.length);
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

// Build the PNG file for one form. `zlibStream` is the deflated filtered
// bytes (a whole zlib stream). `pal` is the palette as packed RGBA ints
// (only for colour type 3). `transKey` is the transparent RGB key (only
// when trns is 2 or 3); -1 when none.
function buildPng(
  w: number,
  h: number,
  colourType: number,
  zlibStream: Buffer,
  pal: Int32Array | null,
  palN: number,
  trns: number,
  transKey: number,
): Buffer {
  const parts: Buffer[] = [];
  parts.push(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = colourType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  parts.push(chunk("IHDR", ihdr));
  if (colourType === 3 && pal) {
    const plte = Buffer.alloc(palN * 3);
    for (let i = 0; i < palN; i++) {
      const c = pal[i];
      plte[i * 3] = (c >> 24) & 0xff;
      plte[i * 3 + 1] = (c >> 16) & 0xff;
      plte[i * 3 + 2] = (c >> 8) & 0xff;
    }
    parts.push(chunk("PLTE", plte));
  }
  if (trns === 1 && pal) {
    let last = -1;
    for (let i = 0; i < palN; i++) {
      if ((pal[i] & 0xff) !== 255) last = i;
    }
    if (last >= 0) {
      const tr = Buffer.alloc(last + 1);
      for (let i = 0; i <= last; i++) tr[i] = pal[i] & 0xff;
      parts.push(chunk("tRNS", tr));
    }
  } else if (trns === 2) {
    const tr = Buffer.alloc(2);
    tr.writeUInt16BE((transKey >> 16) & 0xff, 0);
    parts.push(chunk("tRNS", tr));
  } else if (trns === 3) {
    const tr = Buffer.alloc(6);
    tr.writeUInt16BE((transKey >> 16) & 0xff, 0);
    tr.writeUInt16BE((transKey >> 8) & 0xff, 2);
    tr.writeUInt16BE(transKey & 0xff, 4);
    parts.push(chunk("tRNS", tr));
  }
  parts.push(chunk("IDAT", zlibStream));
  parts.push(chunk("IEND", Buffer.alloc(0)));
  return Buffer.concat(parts);
}

type WasmExports = {
  memory: WebAssembly.Memory;
  inputPtr: () => number;
  analyseImage: () => void;
  prepareForm: (kind: number) => number;
  prepareFormMode: (kind: number, mode: number) => number;
  filteredPtr: () => number;
  filteredLen: () => number;
  formTypeOut: () => number;
  formPalNOut: () => number;
  formTrnsOut: () => number;
  formPalPtr: () => number;
  formTransKeyOut: () => number;
};

async function main(): Promise<void> {
  const wasmBytes = readFileSync(join(HERE, "squeeze.wasm"));
  const { instance } = await WebAssembly.instantiate(wasmBytes, {
    env: {
      abort: (msg: number, file: number, line: number, col: number) => {
        throw new Error(`wasm abort at ${line}:${col}`);
      },
    },
  });
  const ex = instance.exports as unknown as WasmExports;
  const mem = ex.memory;
  for (const id of IDS) {
    const inPath = join(INPUT_DIR, id, "image.png");
    if (!existsSync(inPath)) continue;
    const { w, h, rgba } = decodePng(readFileSync(inPath));
    const inPtr = ex.inputPtr();
    new Uint8Array(mem.buffer, inPtr, rgba.length).set(rgba);
    ex.analyseImage();
    let best: Buffer | null = null;
    // Form kinds: 0 palette-count, 1 palette-luminance, 2 grey, 3 RGB, 4 RGBA.
    // Filter modes: 0 minsum, 1 static-cost, 4 None. (Fixed Paeth/Up
    // almost never win; skipping them keeps the 8-image set under the
    // 60 s wall — except on grey, where fixed filters win, so all five
    // modes are tried for the grey form.) Try every (form, mode) and pick
    // by actual zlib size — the static cost proxy picks the wrong filter
    // on alpha images (mode 4/None wins there by a wide margin).
    const MODES = [0, 1, 4];
    for (let kind = 0; kind < 5; kind++) {
      const modes = kind === 2 ? [0, 1, 2, 3, 4] : MODES;
      for (const mode of modes) {
        const flen = ex.prepareFormMode(kind, mode);
        if (flen < 0) continue;
        const fptr = ex.filteredPtr();
        const filtered = Buffer.from(new Uint8Array(mem.buffer, fptr, flen));
        const colourType = ex.formTypeOut();
        const palN = ex.formPalNOut();
        const trns = ex.formTrnsOut();
        const transKey = ex.formTransKeyOut();
        let pal: Int32Array | null = null;
        if (colourType === 3) {
          const pptr = ex.formPalPtr();
          pal = new Int32Array(mem.buffer, pptr, palN);
        }
        // Screen with level 9 default; refine the winner below.
        const stream = deflateSync(filtered, {
          level: 9,
          strategy: zlibConstants.Z_DEFAULT_STRATEGY,
          memLevel: 9,
        });
        const png = buildPng(w, h, colourType, stream, pal, palN, trns, transKey);
        if (!best || png.length < best.length) best = png;
      }
    }
    if (!best) throw new Error(`no usable form for ${id}`);
    const outDir = join(OUTPUT_DIR, id);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, "image.png"), best);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
