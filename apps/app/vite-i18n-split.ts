// SPDX-License-Identifier: AGPL-3.0-only
// Vite plugin that splits vi.ts and en.ts into namespace chunks at build/dev time and enforces CI gzip budgets (#12172).
// Source TypeScript catalogs and their types stay intact to avoid TS2589 regressions (#11162, #11923).
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Plugin } from 'vite';
import {
  LOCALE_CHUNK_BUDGETS,
  LOCALE_CHUNK_IDS,
  extractChunkFromCatalog,
  type LocaleChunkId,
} from './src/i18n/chunk-manifest.ts';
import type { Locale } from './src/i18n/locale.ts';

const VIRTUAL_PREFIX = 'virtual:ludy-i18n/';
const RESOLVED_PREFIX = '\0virtual:ludy-i18n/';
const LOCALES: readonly Locale[] = ['vi', 'en'];
const CHUNK_ID_SET: ReadonlySet<string> = new Set(LOCALE_CHUNK_IDS);

function parseVirtualId(id: string): { locale: Locale; chunkId: LocaleChunkId } | null {
  const raw = id.startsWith(RESOLVED_PREFIX)
    ? id.slice(RESOLVED_PREFIX.length)
    : id.startsWith(VIRTUAL_PREFIX)
      ? id.slice(VIRTUAL_PREFIX.length)
      : null;
  if (!raw) return null;
  const slash = raw.indexOf('/');
  if (slash <= 0) return null;
  const locale = raw.slice(0, slash);
  const chunkId = raw.slice(slash + 1);
  if ((locale !== 'vi' && locale !== 'en') || !CHUNK_ID_SET.has(chunkId)) return null;
  return { locale, chunkId: chunkId as LocaleChunkId };
}

export function i18nSplitPlugin(appRootDir: string): Plugin {
  const messagesDir = path.resolve(appRootDir, 'src/i18n/messages');
  const catalogCache = new Map<Locale, Promise<Record<string, unknown>>>();
  let cacheEpoch = 0;

  async function loadFullCatalog(locale: Locale): Promise<Record<string, unknown>> {
    let cached = catalogCache.get(locale);
    if (!cached) {
      const filePath = path.join(messagesDir, `${locale}.ts`);
      const fileUrl = `${pathToFileURL(filePath).href}?v=${cacheEpoch}`;
      cached = import(fileUrl)
        .then((mod: Record<string, unknown>) => {
          const catalog = mod[locale];
          if (!catalog || typeof catalog !== 'object') {
            throw new Error(`Expected named export "${locale}" in ${filePath}`);
          }
          return catalog as Record<string, unknown>;
        })
        .catch((error: unknown) => {
          if (catalogCache.get(locale) === cached) catalogCache.delete(locale);
          throw error;
        });
      catalogCache.set(locale, cached);
    }
    return cached;
  }

  return {
    name: 'ludy-i18n-split',
    enforce: 'pre',

    resolveId(source) {
      if (!source.startsWith(VIRTUAL_PREFIX)) return null;
      const parsed = parseVirtualId(source);
      if (!parsed) return null;
      return `${RESOLVED_PREFIX}${parsed.locale}/${parsed.chunkId}`;
    },

    async load(id) {
      if (!id.startsWith(RESOLVED_PREFIX)) return null;
      const parsed = parseVirtualId(id);
      if (!parsed) return null;
      const fullCatalog = await loadFullCatalog(parsed.locale);
      const slice = extractChunkFromCatalog(fullCatalog, parsed.chunkId);
      const json = JSON.stringify(slice);
      return `export default JSON.parse(${JSON.stringify(json)});\n`;
    },

    configureServer(server) {
      const viFile = path.join(messagesDir, 'vi.ts');
      const enFile = path.join(messagesDir, 'en.ts');
      server.watcher.on('change', (changedPath) => {
        const resolved = path.resolve(changedPath);
        if (resolved !== viFile && resolved !== enFile) return;
        const locale: Locale = resolved === viFile ? 'vi' : 'en';
        cacheEpoch += 1;
        catalogCache.delete(locale);
        for (const chunkId of LOCALE_CHUNK_IDS) {
          const mod = server.moduleGraph.getModuleById(`${RESOLVED_PREFIX}${locale}/${chunkId}`);
          if (mod) server.moduleGraph.invalidateModule(mod);
        }
        server.ws.send({ type: 'full-reload' });
      });
    },

    generateBundle(_options, bundle) {
      const sizes = new Map<string, { raw: number; gzip: number; fileName: string }>();

      for (const output of Object.values(bundle)) {
        if (output.type !== 'chunk') continue;
        for (const modId of Object.keys(output.modules)) {
          const normalized = modId.replaceAll('\\', '/');
          if (normalized.endsWith('/src/i18n/messages/vi.ts') || normalized.endsWith('/src/i18n/messages/en.ts')) {
            this.error(
              `Monolith locale catalog "${normalized}" was bundled into "${output.fileName}". Browser builds must only import split virtual:ludy-i18n/* chunks (#12172).`,
            );
          }
          const parsed = parseVirtualId(modId);
          if (!parsed) continue;
          const buf = Buffer.from(output.code, 'utf8');
          sizes.set(`${parsed.locale}/${parsed.chunkId}`, {
            raw: buf.length,
            gzip: gzipSync(buf).length,
            fileName: output.fileName,
          });
        }
      }

      const violations: string[] = [];
      const reportLines: string[] = [];

      for (const locale of LOCALES) {
        for (const budget of LOCALE_CHUNK_BUDGETS) {
          let totalGzip = 0;
          let totalRaw = 0;
          const missing: string[] = [];
          for (const chunkId of budget.chunks) {
            const entry = sizes.get(`${locale}/${chunkId}`);
            if (!entry) {
              missing.push(`${locale}/${chunkId}`);
            } else {
              totalGzip += entry.gzip;
              totalRaw += entry.raw;
            }
          }
          if (missing.length > 0) {
            violations.push(`Missing emitted locale chunk(s) for ${locale} ${budget.label}: ${missing.join(', ')}`);
            continue;
          }
          reportLines.push(
            `  [${locale}] ${budget.label}: ${(totalGzip / 1024).toFixed(1)} KB gzip (${totalGzip} B) / ${(budget.maxGzipBytes / 1024).toFixed(0)} KB budget (${(totalRaw / 1024).toFixed(1)} KB raw)`,
          );
          if (totalGzip > budget.maxGzipBytes) {
            violations.push(
              `Locale chunk budget exceeded for [${locale}] ${budget.label}: ${totalGzip} B gzip > ${budget.maxGzipBytes} B (${(budget.maxGzipBytes / 1024).toFixed(0)} KB) limit.`,
            );
          }
        }
      }

      if (reportLines.length > 0) {
        console.log(`\n[ludy-i18n-split] Initial locale chunk wire sizes:\n${reportLines.join('\n')}\n`);
      }

      if (violations.length > 0) {
        this.error(`i18n locale chunk budget check failed (#12172):\n${violations.join('\n')}`);
      }
    },
  };
}
