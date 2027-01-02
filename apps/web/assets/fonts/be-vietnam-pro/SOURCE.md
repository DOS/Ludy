# Be Vietnam Pro, for marketing site Open Graph images (#5208)

The marketing site (`apps/web`) renders static Open Graph preview images with `next/og` (Satori) during `next build`. Nothing is fetched over the network for OG fonts and no npm font package is added: the two TrueType files below are committed locally and `apps/web/src/components/og-image.tsx` reads and caches them from disk.

- **Font:** Be Vietnam Pro, Regular (400) and SemiBold (600), by the Be Vietnam Pro Project Authors, https://github.com/bettergui/BeVietnamPro
- **License:** SIL Open Font License 1.1, in `OFL.txt` next to the files. Bundling and embedding the font to render images is allowed by the license; the files are not modified, renamed or sold on their own.
- **Where the files came from:** Google Fonts repository (`google/fonts`), commit `beb9d301cb48781efa4443109be639bd0615ab8c`, directory `ofl/bevietnampro/` (`https://raw.githubusercontent.com/google/fonts/beb9d301cb48781efa4443109be639bd0615ab8c/ofl/bevietnampro/`).
- **Why full TrueType (`.ttf`) files:** Satori (`next/og`) supports TrueType, OpenType and WOFF 1, but not WOFF 2. One un-subsetted TrueType file per weight covers Latin, Latin Extended and every Vietnamese diacritic plus punctuation in a single face per weight without build-time subsetting or network fetches.

| File | sha256 |
| --- | --- |
| `BeVietnamPro-Regular.ttf` | `cd1ef6e9d7db28ad5cdb88a65ccbe693870e60d340b791f349d248342b4fe4c3` |
| `BeVietnamPro-SemiBold.ttf` | `bd8e27eb02720b9d91e59e4f10a90878643219f25ce6a8d9a4f06a8a88d3bb71` |

`apps/web/src/components/og-image.tsx` checks these hashes on first load, so a changed or corrupt file is refused rather than rendered.
