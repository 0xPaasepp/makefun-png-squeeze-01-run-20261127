# png-squeeze — Squeeze screenshots into the smallest PNG

Entry for make.fun's "Squeeze screenshots into the smallest PNG, 27 November
2026" bounty. Lossless PNG recompression for 1280x720 RGBA screenshots:
colour-type reduction (palette / grey / RGB / RGBA, with a tRNS key when every
fully-transparent pixel shares one colour), per-row filter choice, and
DEFLATE via Node's built-in zlib.

## How it works

- `squeeze.ts` (AssemblyScript, compiled to `squeeze.wasm`) analyses each
  image (opaque / grey / distinct colours / transparent key / semi-transparent
  pixels), builds the candidate sample forms, and filters every row with a
  chosen filter mode. It is deterministic: no clock, no randomness.
- `main.ts` (Node 22, erasable TS) decodes each input PNG, drives the WASM
  module over every (form, filter-mode) combination, deflates each filtered
  stream with Node's zlib (level 9), and keeps the smallest valid PNG.
  Semi-transparent pixels are never dropped: RGB and grey forms are only
  used when no pixel has 0 < alpha < 255.

## Layout

- `main.ts` — entrypoint. Reads `/input/<id>/image.png` for i001..i008,
  writes `/output/<id>/image.png`.
- `squeeze.ts` — AssemblyScript source for the analysis / filter module.
- `squeeze.wasm` — compiled module (SIMD128, `--optimize`).
- `LICENSE` — MIT.

## Local run

```sh
mkdir -p out
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

## Practice-set result

Score 696,177 / 1,000,000 on the kit practice set (all 8 instances exact,
~48 s wall for the set). Scale baseline is 666,667; the house fixed-Paeth
baseline is 420,399.
