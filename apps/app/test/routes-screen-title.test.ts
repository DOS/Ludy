// SPDX-License-Identifier: AGPL-3.0-only
// Every screen names itself in the browser tab (WCAG 2.4.2, DESIGN.md section 7, #6230): a route file that renders an <h1> also sets the screen's name through the shell's `PageHeader`, `ScreenTitle` or `useScreenTitle`,
// a branded page's `useBrandTitle`, or a `document.title` of its own. A new screen with a heading and no tab title fails here, not in an audit.
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROUTES = fileURLToPath(new URL('../src/routes/', import.meta.url));
// Call-shaped, so an import or a type named alike does not count, and read without comments, so a note about a title is not one.
const NAMES_ITSELF = /useScreenTitle\(|<PageHeader|<ScreenTitle|useBrandTitle\(|document\.title\s*=/;
const code = (file: string): string => readFileSync(`${ROUTES}${file}`, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

const routeFiles = readdirSync(ROUTES).filter((file) => file.endsWith('.tsx'));

describe('every route that renders a heading names its screen in the tab (#6230)', () => {
  it('finds the route files and the ones that render an <h1>', () => {
    expect(routeFiles.length).toBeGreaterThan(50);
    expect(routeFiles.filter((file) => code(file).includes('<h1')).length).toBeGreaterThan(10);
  });

  it('has no route with an <h1> and no tab title', () => {
    const missing = routeFiles.filter((file) => {
      const source = code(file);
      return source.includes('<h1') && !NAMES_ITSELF.test(source);
    });
    expect(missing).toEqual([]);
  });

  it('names the public interview booking page by the words of its heading, in each state', () => {
    const source = code('interview-booking-public.tsx');
    expect(source).toMatch(/const heading = confirmed \? confirmed\.openingTitle : view \? view\.orgName : t\('title'\);/);
    expect(source).toContain('useScreenTitle(heading);');
    expect(source).toContain("useScreenTitle(token === null ? t('title') : null);");
    expect(source.match(/\{heading\}/g)).toHaveLength(1);
  });

  it('names the public careers page by the words of its heading, in each state', () => {
    const source = code('careers-public.tsx');
    expect(source).toMatch(/const heading = [^;]*view\.orgName[^;]*notFoundTitle[^;]*badge[^;]*;/);
    expect(source).toContain('useScreenTitle(heading);');
    expect(source.match(/\{heading\}/g)).toHaveLength(1);
  });
});
