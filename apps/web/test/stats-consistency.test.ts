// SPDX-License-Identifier: AGPL-3.0-only
// Marketing copy, generated STATS, and README module-count consistency tests (#13469):
// ensures ludy.vn (Trust stats, AppCards, Pricing in VI/EN/globalEn) and README.md always agree
// on the exact switchable module count present under `modules/`, without breaking unrelated PRs
// when volatile counts (migrations, operations, tests) change.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { Trust } from '../src/components/landing/trust';
import { en } from '../src/content/en';
import { globalEn } from '../src/content/global-en';
import { STATS } from '../src/content/stats';
import { vi } from '../src/content/vi';

const REPO_ROOT = join(import.meta.dirname, '..', '..', '..');

function readRepoModuleDirs(): string[] {
  return readdirSync(join(REPO_ROOT, 'modules'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function readSwitchableModuleIds(): string[] {
  const src = readFileSync(join(REPO_ROOT, 'packages', 'kernel-contract', 'src', 'apps.ts'), 'utf8');
  const match = src.match(/export const SWITCHABLE_MODULE_IDS = \[([^\]]+)\] as const/);
  if (!match?.[1]) throw new Error('SWITCHABLE_MODULE_IDS not found in packages/kernel-contract/src/apps.ts');
  return [...match[1].matchAll(/'([^']+)'/g)].map((m) => m[1]!).sort();
}

describe('module count consistency across STATS, ludy.vn copy, and README (#13469)', () => {
  it('keeps STATS.modules aligned with modules/ directories and kernel-contract SWITCHABLE_MODULE_IDS', () => {
    const repoModules = readRepoModuleDirs();
    const switchableIds = readSwitchableModuleIds();

    expect(repoModules).toEqual(switchableIds);
    expect(STATS.modules).toBe(repoModules.length);
  });

  it('shows one consistent module count across Trust, AppCards, and Pricing in VI, EN, and globalEn', () => {
    const moduleCount = STATS.modules;
    const expectedPhrase = new RegExp(`\\b${moduleCount} (?:phân hệ|modules)(?![\\p{L}\\p{N}_])`, 'u');

    for (const [label, dict] of [
      ['vi', vi],
      ['en', en],
      ['globalEn', globalEn],
    ] as const) {
      expect(dict.appCards.desc, `${label} appCards.desc`).toMatch(expectedPhrase);
      expect(dict.pricing.lead, `${label} pricing.lead`).toMatch(expectedPhrase);

      const trustHtml = renderToStaticMarkup(createElement(Trust, { dict }));
      const modulesMetric = dict.trust.metrics.find((m) => m.key === 'modules');
      expect(modulesMetric, `${label} trust modules metric`).toBeDefined();
      expect(trustHtml, `${label} trust HTML renders STATS.modules`).toContain(`>${moduleCount}</dd>`);
      expect(trustHtml, `${label} trust HTML renders modules label`).toContain(modulesMetric!.label);
    }
  });

  it('keeps README.md and generated numbers SVGs aligned with STATS.modules and every modules/ directory', () => {
    const repoModules = readRepoModuleDirs();
    const readme = readFileSync(join(REPO_ROOT, 'README.md'), 'utf8');

    const countRow = readme.match(/^\| (\d+) modules \| (.+) \|$/m);
    expect(countRow, 'README "How these numbers are counted" modules row').not.toBeNull();
    expect(Number(countRow![1])).toBe(STATS.modules);
    for (const mod of repoModules) {
      expect(countRow![2], `README count row lists \`${mod}\``).toContain(`\`${mod}\``);
      expect(readme, `README repository layout lists modules/${mod}`).toMatch(new RegExp(`^modules/${mod}\\b`, 'm'));
    }

    for (const theme of ['light', 'dark'] as const) {
      const svg = readFileSync(join(REPO_ROOT, 'docs', 'assets', 'readme', `numbers-${theme}.svg`), 'utf8');
      expect(svg, `numbers-${theme}.svg module count`).toContain(`>${STATS.modules}</text>`);
    }
  });
});
