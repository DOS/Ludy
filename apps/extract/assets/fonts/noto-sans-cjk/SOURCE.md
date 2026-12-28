# Noto Sans CJK (SC, TC, JP, KR) fallback fonts, for eSign PDF conversion (#13296)

The eSign PDF converter (`apps/extract/src/docx-to-pdf.ts`) and sealer (`apps/extract/src/seal.ts`) use these fonts lazily on demand whenever a document contains CJK ideographs, kana, Hangul, fullwidth punctuation, or symbols not covered by Be Vietnam Pro. Nothing is fetched at run time and no npm package is added to the repository dependencies: `apps/extract/src/fonts.ts` reads the eight files below from disk only when needed and verifies each file's SHA-256 digest before decoding it.

- **Fonts:** Noto Sans SC, Noto Sans TC, Noto Sans JP, and Noto Sans KR, regular (400) and bold (700), by Google Inc.
- **License:** SIL Open Font License 1.1, in `OFL.txt` next to the files. All four package tarballs carry the identical license text. Embedding the fonts in a PDF is allowed by the license; the files are not modified, renamed or sold on their own.
- **Where the files came from:** the Fontsource 5.3.2 npm packages (`files/<pkg>-<subset>-<weight>-normal.woff`), fetched on 2026-12-27 from `https://registry.npmjs.org`. Fontsource builds each subset from Google Fonts' copy of the font. The repository does not depend on these packages.
  - `@fontsource/noto-sans-sc@5.3.2`: `https://registry.npmjs.org/@fontsource/noto-sans-sc/-/noto-sans-sc-5.3.2.tgz` (tarball sha256 `99d1099540af2781b111ae3f03e09f189cb450c85e95d884c0f779d15e93d1df`)
  - `@fontsource/noto-sans-tc@5.3.2`: `https://registry.npmjs.org/@fontsource/noto-sans-tc/-/noto-sans-tc-5.3.2.tgz` (tarball sha256 `c219ec45db32c06ba5d02694a5b3cbb617cbcced7344c727d4df2215f4d43e3b`)
  - `@fontsource/noto-sans-jp@5.3.2`: `https://registry.npmjs.org/@fontsource/noto-sans-jp/-/noto-sans-jp-5.3.2.tgz` (tarball sha256 `1ff00ebe48bd43dedaa4d9b9a8318720a8b11cbfa8a2c5cd320ad220bcd3b3cf`)
  - `@fontsource/noto-sans-kr@5.3.2`: `https://registry.npmjs.org/@fontsource/noto-sans-kr/-/noto-sans-kr-5.3.2.tgz` (tarball sha256 `8658ffcd47b52ea2349e1e0052494f511ac2e03f3b764e2cbdd6fb1665804e04`)
- **Why WOFF 1 and these four subsets:** WOFF 1 is a zlib wrapper around a TrueType font (`flavor = 0x00010000`, 19 tables, each decoded SFNT <= 2.72 MiB, under `MAX_SFNT_BYTES = 4 MiB` and `MAX_TABLES = 64`), which Node's `zlib` unwraps without a library. Together the four subsets cover 10,071 CJK Unified Ideographs, CJK punctuation, fullwidth forms, Hiragana, Katakana, and all 11,172 Hangul syllables in 10.31 MiB compressed on disk (10,806,492 bytes). Latin and Vietnamese-only documents never read or embed any file in this directory.

| File | Bytes | SFNT bytes | sha256 |
| --- | --- | --- | --- |
| `noto-sans-sc-chinese-simplified-400-normal.woff` | 1,564,084 | 2,522,504 | `dc20a86875ff056a6332c353bc9a82d199bb2e5aae1d444f912c1fbff783bfa5` |
| `noto-sans-sc-chinese-simplified-700-normal.woff` | 1,586,932 | 2,523,124 | `22c4ff81e88902b3768f2f1d8b5cf8aa7de0bc134e4238792e3ac0a3ecdec11a` |
| `noto-sans-tc-chinese-traditional-400-normal.woff` | 1,363,924 | 2,232,148 | `e7db2b36ecbc23a70db88a67fc4d21c6d82b4f672e0668b3e1577f4b218f35e0` |
| `noto-sans-tc-chinese-traditional-700-normal.woff` | 1,381,432 | 2,229,260 | `9c47d3457e1fbf9057d48a68d6f176d23cf9c64addf71cc46b930bb2687477fe` |
| `noto-sans-jp-japanese-400-normal.woff` | 1,588,116 | 2,715,024 | `4623842dba69d1ef22e320c24eb9be35aa1e019d20084bb89590275d325b6baf` |
| `noto-sans-jp-japanese-700-normal.woff` | 1,605,440 | 2,714,264 | `25d79d95fa97738e81d9ffa15e242c09c16d4458256de837806c983b7696e30f` |
| `noto-sans-kr-korean-400-normal.woff` | 849,968 | 2,457,600 | `07fd06c95c93e8a1a6f5e7044751b8d05b1747a8939f577e738d13876aad2b7b` |
| `noto-sans-kr-korean-700-normal.woff` | 866,596 | 2,457,368 | `ecd9994c8d35fef9b7a411b7593bea2d3ed3556a8515a4011de34cd7070fbcaf` |

`fonts.ts` verifies these hashes when it loads a file on demand, so a changed file is refused rather than embedded.
