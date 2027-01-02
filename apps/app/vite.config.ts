import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { cspMeta } from './vite-csp.ts';
import { i18nSplitPlugin } from './vite-i18n-split.ts';

const appRootDir = path.dirname(fileURLToPath(import.meta.url));

const api = process.env.LUDY_API_URL ?? 'http://localhost:8080';
// The build this bundle ships with (#2261). Shown in Settings > About and verified against /version by deploy.yml
// after release. Periodic /version polling and the reload banner were removed (#14198); HTML responses carry
// Cache-Control: no-cache, no-store, must-revalidate and stale lazy chunks trigger bounded silent reloads on boot or route error.
const build = process.env.VITE_BUILD ?? (process.env.VERCEL_ENV === 'production' ? process.env.VERCEL_GIT_COMMIT_SHA : undefined) ?? '';
// Always-non-empty build tag for IndexedDB query cache busting across both Vercel and self-hosted kernel builds (#13280).
// Kept separate from VITE_BUILD so kernel-served bundles leave VITE_BUILD === '' and /version behavior stays unchanged.
const cacheBuildTag =
  process.env.VITE_QUERY_CACHE_BUILD ||
  build ||
  process.env.LUDY_BUILD ||
  process.env.VERCEL_GIT_COMMIT_SHA ||
  `b${Date.now().toString(36)}`;

// In browser dev/build, swap the synchronous Node/test catalog source for the dynamic-import browser loader so users
// only download the active locale chunk instead of both vi.ts and en.ts (#8173).
function browserLocaleCatalogPlugin(): Plugin {
  return {
    name: 'ludy-browser-locale-catalog',
    enforce: 'pre',
    resolveId(source, importer) {
      if (!importer) return null;
      const normalizedImporter = importer.split('?')[0]!.replaceAll('\\', '/');
      if (
        normalizedImporter.endsWith('/src/i18n/runtime.ts') &&
        (source === './catalog-source.ts' || source.endsWith('/catalog-source.ts'))
      ) {
        return normalizedImporter.replace(/\/runtime\.ts$/, '/catalog-source.browser.ts');
      }
      return null;
    },
  };
}

function manualChunks(id: string): string | undefined {
  const normalized = id.split('?')[0]!.replaceAll('\\', '/');
  // Keep zod and zod-jitless in the same leaf vendor chunk so config({ jitless: true }) always runs before any
  // schema-defining chunk (such as @ludy/kernel-contract) executes under strict Trusted Types CSP (#681, #10089).
  if (normalized.endsWith('/src/zod-jitless.ts') || /\/node_modules\/zod\//.test(normalized)) {
    return 'vendor-zod';
  }
  if (!id.includes('node_modules')) return undefined;
  if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'vendor-react';
  if (/[\\/]node_modules[\\/]@tanstack[\\/](react-router|router-core|react-query|query-core)[\\/]/.test(id)) return 'vendor-tanstack';
  if (/[\\/]node_modules[\\/]use-intl[\\/]/.test(id)) return 'vendor-i18n';
  return undefined;
}

export default defineConfig({
  plugins: [browserLocaleCatalogPlugin(), i18nSplitPlugin(appRootDir), react(), tailwindcss(), cspMeta(process.env)],
  define: {
    'import.meta.env.VITE_BUILD': JSON.stringify(build),
    'import.meta.env.VITE_QUERY_CACHE_BUILD': JSON.stringify(cacheBuildTag),
  },
  server: {
    port: 5173,
    proxy: { '/api': api, '/auth': api },
  },
  build: {
    outDir: 'dist',
    // Emit content-hashed Vite build outputs under /assets/h/ so Vercel and the self-hosted kernel can serve them
    // with `Cache-Control: public, max-age=31536000, immutable` while fixed-name public/assets/* files stay
    // revalidated (#12173).
    assetsDir: 'assets/h',
    sourcemap: false,
    // Fonts always ship as files: the kernel's CSP (default-src 'self') would block a font inlined as a data: URI,
    // which Vite does by default for assets under 4 KB.
    assetsInlineLimit: (file) => (file.endsWith('.woff2') ? false : undefined),
    rollupOptions: {
      output: {
        entryFileNames: 'assets/h/[name]-[hash].js',
        chunkFileNames: 'assets/h/[name]-[hash].js',
        assetFileNames: 'assets/h/[name]-[hash][extname]',
        manualChunks,
      },
    },
  },
});
