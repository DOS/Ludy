import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig, type Plugin } from 'vite';
import { cspMeta } from './vite-csp.ts';

const api = process.env.LUDY_API_URL ?? 'http://localhost:8080';
// The build this bundle ships with (#2261). On Vercel Production the release commit; the page compares it with the API's
// /version and asks for a reload on a mismatch. Unset (the kernel's own image serves the matching bundle, and a Preview
// is no release): no comparison.
const build = process.env.VITE_BUILD ?? (process.env.VERCEL_ENV === 'production' ? process.env.VERCEL_GIT_COMMIT_SHA : undefined) ?? '';

const nodeCatalogSource = fileURLToPath(new URL('./src/i18n/catalog-source.ts', import.meta.url)).replaceAll('\\', '/');
const browserCatalogSource = fileURLToPath(new URL('./src/i18n/catalog-source.browser.ts', import.meta.url)).replaceAll('\\', '/');

// In browser dev/build, swap the synchronous Node/test catalog source for the dynamic-import browser loader so users
// only download the active locale chunk instead of both vi.ts and en.ts (#8173).
function browserLocaleCatalogPlugin(): Plugin {
  return {
    name: 'ludy-browser-locale-catalog',
    async resolveId(source, importer, options) {
      if (!importer || !source.endsWith('catalog-source.ts')) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      const resolvedPath = resolved?.id.split('?')[0]?.replaceAll('\\', '/');
      if (resolvedPath === nodeCatalogSource) {
        return browserCatalogSource;
      }
      return null;
    },
  };
}

function manualChunks(id: string): string | undefined {
  if (!id.includes('node_modules')) return undefined;
  if (/[\\/]node_modules[\\/](react|react-dom|scheduler)[\\/]/.test(id)) return 'vendor-react';
  if (/[\\/]node_modules[\\/]@tanstack[\\/](react-router|router-core|react-query|query-core)[\\/]/.test(id)) return 'vendor-tanstack';
  if (/[\\/]node_modules[\\/]use-intl[\\/]/.test(id)) return 'vendor-i18n';
  return undefined;
}

export default defineConfig({
  plugins: [browserLocaleCatalogPlugin(), react(), tailwindcss(), cspMeta(process.env)],
  define: { 'import.meta.env.VITE_BUILD': JSON.stringify(build) },
  server: {
    port: 5173,
    proxy: { '/api': api, '/auth': api },
  },
  build: {
    outDir: 'dist',
    sourcemap: false,
    // Fonts always ship as files: the kernel's CSP (default-src 'self') would block a font inlined as a data: URI,
    // which Vite does by default for assets under 4 KB.
    assetsInlineLimit: (file) => (file.endsWith('.woff2') ? false : undefined),
    rollupOptions: {
      output: {
        manualChunks,
      },
    },
  },
});
