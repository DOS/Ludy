// SPDX-License-Identifier: AGPL-3.0-only
// Regression and CI size-budget guards for build/load-time i18n catalog chunk splitting (#12172).
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  LOCALE_CHUNK_BUDGETS,
  LOCALE_CHUNK_IDS,
  allAssignedNamespaces,
  extractChunkFromCatalog,
  initialChunksForPath,
  mergeCatalogPart,
  type LocaleChunkId,
} from '../src/i18n/chunk-manifest.ts';
import { en } from '../src/i18n/messages/en.ts';
import { vi } from '../src/i18n/messages/vi.ts';

function chunkWireGzipBytes(catalog: Readonly<Record<string, unknown>>, chunkId: LocaleChunkId): number {
  const slice = extractChunkFromCatalog(catalog, chunkId);
  const code = `export default JSON.parse(${JSON.stringify(JSON.stringify(slice))});\n`;
  return gzipSync(Buffer.from(code, 'utf8')).length;
}

describe('i18n catalog chunk splitting (#12172)', () => {
  it('assigns every top-level namespace in vi.ts and en.ts to at least one chunk', () => {
    const assigned = allAssignedNamespaces();
    const unassignedVi = Object.keys(vi).filter((ns) => !assigned.has(ns));
    const unassignedEn = Object.keys(en).filter((ns) => !assigned.has(ns));
    expect(unassignedVi).toEqual([]);
    expect(unassignedEn).toEqual([]);
  });

  it('keeps initial workspace and public-page locale chunks within CI gzip budgets', () => {
    for (const [locale, catalog] of [
      ['vi', vi as unknown as Record<string, unknown>],
      ['en', en as unknown as Record<string, unknown>],
    ] as const) {
      for (const budget of LOCALE_CHUNK_BUDGETS) {
        const totalGzip = budget.chunks.reduce((sum, chunkId) => sum + chunkWireGzipBytes(catalog, chunkId), 0);
        expect(
          totalGzip,
          `[${locale}] ${budget.label} exceeded gzip budget: ${totalGzip} B > ${budget.maxGzipBytes} B`,
        ).toBeLessThanOrEqual(budget.maxGzipBytes);
      }
    }
  });

  it('reconstructs the full catalog losslessly regardless of partial/full chunk merge order', () => {
    const viObj = vi as unknown as Record<string, unknown>;
    let mergedForward: Record<string, unknown> = {};
    for (const chunkId of LOCALE_CHUNK_IDS) {
      mergedForward = mergeCatalogPart(mergedForward, extractChunkFromCatalog(viObj, chunkId));
    }
    expect(Object.keys(mergedForward).sort()).toEqual(Object.keys(viObj).sort());
    expect(mergedForward).toEqual(viObj);

    // Reverse order: full `sign` merged before partial `public-sign` must not drop workspace keys.
    const fullThenPartial = mergeCatalogPart(
      extractChunkFromCatalog(viObj, 'sign'),
      extractChunkFromCatalog(viObj, 'public-sign'),
    );
    expect(fullThenPartial['sign']).toEqual(viObj['sign']);

    // Partial `public-sign` merged before full `sign` must also equal full `sign`.
    const partialThenFull = mergeCatalogPart(
      extractChunkFromCatalog(viObj, 'public-sign'),
      extractChunkFromCatalog(viObj, 'sign'),
    );
    expect(partialThenFull['sign']).toEqual(viObj['sign']);
  });

  it('routes public token paths to minimal initial chunks and workspace paths to core', () => {
    expect(initialChunksForPath('/-/sign')).toEqual(['public-core', 'public-sign']);
    expect(initialChunksForPath('/-/sign/d')).toEqual(['public-core', 'public-sign']);
    expect(initialChunksForPath('/-/sign/p/acme')).toEqual(['public-core', 'public-sign']);
    expect(initialChunksForPath('/-/sign/verify')).toEqual(['public-core', 'public-sign']);
    expect(initialChunksForPath('/-/quote')).toEqual(['public-core', 'public-quote']);
    expect(initialChunksForPath('/-/customer')).toEqual(['public-core', 'public-quote']);
    expect(initialChunksForPath('/-/feedback')).toEqual(['public-core', 'public-quote']);
    expect(initialChunksForPath('/-/gift')).toEqual(['public-core', 'public-quote']);
    expect(initialChunksForPath('/-/review')).toEqual(['public-core', 'social']);
    expect(initialChunksForPath('/-/report')).toEqual(['public-core', 'social']);
    expect(initialChunksForPath('/-/b/acme/demo')).toEqual(['public-core', 'public-misc']);
    expect(initialChunksForPath('/-/help/acme')).toEqual(['public-core', 'public-misc']);
    expect(initialChunksForPath('/-/help/acme/doi-tra')).toEqual(['public-core', 'public-misc']);
    expect(initialChunksForPath('/-/invite')).toEqual(['public-core', 'public-misc']);
    expect(initialChunksForPath('/')).toEqual(['core']);
    expect(initialChunksForPath('/login')).toEqual(['core']);
    expect(initialChunksForPath('/acme/overview')).toEqual(['core']);
    expect(initialChunksForPath('/acme/projects')).toEqual(['core']);
  });

  it('falls back unassigned namespaces into core automatically', () => {
    const synthetic = { common: { ok: 'OK' }, brandNewFeature: { title: 'New' } };
    const coreSlice = extractChunkFromCatalog(synthetic, 'core');
    expect(coreSlice['common']).toEqual({ ok: 'OK' });
    expect(coreSlice['brandNewFeature']).toEqual({ title: 'New' });
  });

  it('covers every transitively imported useTranslations namespace for every lazyPage route in router.tsx', () => {
    const srcRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src');
    const skipFiles = new Set([
      path.join(srcRoot, 'router.tsx'),
      path.join(srcRoot, 'components/recording-chip.tsx'),
      path.join(srcRoot, 'components/recording-host.tsx'),
      path.join(srcRoot, 'i18n/chunk-manifest.ts'),
      path.join(srcRoot, 'i18n/catalog-source.ts'),
      path.join(srcRoot, 'i18n/catalog-source.browser.ts'),
    ]);

    const hasPath = (obj: Record<string, unknown>, dotPath: string): boolean => {
      let cur: unknown = obj;
      for (const part of dotPath.split('.')) {
        if (!cur || typeof cur !== 'object' || !Object.hasOwn(cur, part)) return false;
        cur = (cur as Record<string, unknown>)[part];
      }
      return true;
    };

    const collectTranslationPaths = (entryFile: string): string[] => {
      const visited = new Set<string>();
      const uses = new Set<string>();
      const queue = [entryFile];
      while (queue.length > 0) {
        const current = queue.pop()!;
        if (visited.has(current) || skipFiles.has(current) || !existsSync(current)) continue;
        visited.add(current);
        const code = readFileSync(current, 'utf8').replace(/\/\/.*$/gm, '');
        for (const match of code.matchAll(/useTranslations\(\s*['"]([^'"]+)['"]\s*\)/g)) {
          if (match[1]) uses.add(match[1]);
        }
        for (const match of code.matchAll(/(?:from\s+|import\(\s*)['"](\.[^'"]+)['"]/g)) {
          const spec = match[1];
          if (!spec) continue;
          const target = path.resolve(path.dirname(current), spec);
          if (existsSync(target) && statSync(target).isFile()) queue.push(target);
          else if (existsSync(`${target}.ts`)) queue.push(`${target}.ts`);
          else if (existsSync(`${target}.tsx`)) queue.push(`${target}.tsx`);
        }
      }
      return [...uses].sort();
    };

    const routerSrc = readFileSync(path.join(srcRoot, 'router.tsx'), 'utf8');
    const viObj = vi as unknown as Record<string, unknown>;
    const lazyMatches = [
      ...routerSrc.matchAll(/lazyPage\(\[([^\]]+)\],\s*\(\)\s*=>\s*import\(['"](\.[^'"]+\.tsx)['"]\)/g),
    ];
    expect(lazyMatches.length).toBeGreaterThan(100);

    const gaps: string[] = [];
    for (const [, chunkListRaw, rel] of lazyMatches) {
      if (!chunkListRaw || !rel) continue;
      const chunks = [...chunkListRaw.matchAll(/['"]([^'"]+)['"]/g)]
        .map((m) => m[1])
        .filter((c): c is LocaleChunkId => typeof c === 'string');
      let merged: Record<string, unknown> = {};
      for (const chunkId of chunks) {
        merged = mergeCatalogPart(merged, extractChunkFromCatalog(viObj, chunkId));
      }
      for (const usePath of collectTranslationPaths(path.join(srcRoot, rel))) {
        if (usePath.startsWith('kernelErrors')) continue;
        if (!hasPath(merged, usePath)) {
          gaps.push(`${rel} (chunks: ${chunks.join(',')}) missing "${usePath}"`);
        }
      }
    }
    expect([...new Set(gaps)]).toEqual([]);
  });

  it('includes shared upload/download ClientError keys in both core and public-core', () => {
    const viObj = vi as unknown as Record<string, unknown>;
    const sharedInboxKeys = ['fileTooLarge', 'socialFileTooLarge', 'storageUploadFailed', 'storageDownloadFailed'];
    for (const chunkId of ['core', 'public-core'] as const) {
      const slice = extractChunkFromCatalog(viObj, chunkId);
      const inbox = slice['inbox'] as Record<string, unknown> | undefined;
      for (const key of sharedInboxKeys) {
        expect(typeof inbox?.[key], `${chunkId} missing inbox.${key}`).toBe('string');
      }
    }
  });
});
