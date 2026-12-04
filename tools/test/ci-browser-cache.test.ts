// SPDX-License-Identifier: AGPL-3.0-only
// The apt cache of the Playwright browser in ci.yml (#3756, the same cache as e2e.yml): the marketing-site job (axe and the three performance shards) and the extension job restore the .deb files of the browser's system packages
// by Playwright version and runner image, check every cached file against the signed package index (name and SHA-256, fail closed) and save the cache only on a push to dev or main. An uncached apt fetch from the runner's mirror
// hung the axe job once (run 47048105050); this keeps a pull request from ever writing the cache and keeps the check identical to the one of e2e.yml.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const read = (file: string): string => readFileSync(`${ROOT}.github/workflows/${file}`, 'utf8');
const withoutComments = (text: string): string =>
  text
    .split('\n')
    .filter((line) => !line.trim().startsWith('#'))
    .join('\n');

// A job's text, from its key to the next job's.
function job(workflow: string, name: string): string {
  const start = workflow.indexOf(`\n  ${name}:\n`);
  expect(start, `job ${name}`).toBeGreaterThan(-1);
  const rest = workflow.slice(start + 1);
  const next = rest.slice(1).search(/\n {2}[A-Za-z][\w-]*:\n/);
  return next === -1 ? rest : rest.slice(0, next + 1);
}

// The check step: from its name up to the install step.
function checkStep(text: string): string {
  const from = text.indexOf('      - name: Check the cached apt packages against the package index');
  const to = text.indexOf('      - name: Install Chromium', from);
  expect(from, 'check step').toBeGreaterThan(-1);
  expect(to, 'install step').toBeGreaterThan(from);
  return text.slice(from, to);
}

const ci = read('ci.yml');
const e2e = read('e2e.yml');

describe('the apt cache of the browser in ci.yml (#3756)', () => {
  for (const [name, pkg] of [
    ['web', '@ludy/web'],
    ['extension', '@ludy/extension'],
  ] as const) {
    it(`${name}: restores before the install, checks every cached file against the index, saves only on a push, and never writes from a pull request`, () => {
      const text = withoutComments(job(ci, name));
      // The cache actions are pinned by commit, one restore and one save, and no action that both restores and saves (a pull request would then write the cache).
      expect(text.match(/uses: actions\/cache\/restore@[0-9a-f]{40} # v\d+\.\d+\.\d+/g)).toHaveLength(1);
      expect(text.match(/uses: actions\/cache\/save@[0-9a-f]{40} # v\d+\.\d+\.\d+/g)).toHaveLength(1);
      expect(text).not.toMatch(/uses: actions\/cache@/);
      expect(text.match(/key: playwright-chromium-\$\{\{ runner\.os \}\}-\$\{\{ steps\.playwright\.outputs\.image \}\}-\$\{\{ steps\.playwright\.outputs\.version \}\}/g)).toHaveLength(2);
      expect(text.match(/path: \/var\/cache\/apt\/archives\/\*\.deb/g)).toHaveLength(2);
      expect(text).not.toContain('ms-playwright');
      expect(text).not.toContain('restore-keys');
      expect(text).not.toMatch(/allow-unauthenticated|AllowUnauthenticated|--force-yes/);
      expect(text).toContain(`pnpm --filter ${pkg} exec playwright --version`);
      expect(text).toContain(`run: pnpm --filter ${pkg} exec playwright install --with-deps chromium`);
      expect(text.match(/--with-deps chromium/g)).toHaveLength(1);
      expect(text.match(/if: github\.event_name == 'push' && steps\.browser-cache\.outputs\.cache-hit != 'true'/g)).toHaveLength(1);
      expect(text.match(/if: steps\.browser-cache\.outputs\.cache-hit == 'true'/g)).toHaveLength(1);
      expect(text.match(/sudo chown /g)).toHaveLength(1);
      // The version (the key), the chown of only the apt archives, the restore, the check, the install, then the save.
      const order = ['id: playwright', 'sudo chown "$(id -un)" /var/cache/apt/archives\n', 'uses: actions/cache/restore@', 'sha256sum "$deb"', '--with-deps chromium', 'uses: actions/cache/save@'].map((needle) => text.indexOf(needle));
      expect(order.every((at) => at > -1)).toBe(true);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      // The job holds no secret: a restored cache is only ever read in a job without one.
      expect(text).not.toMatch(/secrets\./);
      // No permissions of its own (the workflow's contents: read stands), and no environment that could carry a secret.
      expect(text).not.toMatch(/^ {4}permissions:/m);
      // The push guard sits on the save step and the hit guard on the check step.
      expect(text).toMatch(/- name: Save the apt packages for the next runs\n {8}if: github\.event_name == 'push' && steps\.browser-cache\.outputs\.cache-hit != 'true'\n {8}uses: actions\/cache\/save@/);
      expect(text).toMatch(/- name: Check the cached apt packages against the package index\n {8}if: steps\.browser-cache\.outputs\.cache-hit == 'true'\n/);
    });

    it(`${name}: runs the same check as e2e.yml, so the two cannot drift apart`, () => {
      expect(checkStep(job(ci, name))).toBe(checkStep(job(e2e, 'shard')));
    });
  }

  it('leaves the workflow permissions at read-only contents, and the other ci jobs without a browser install', () => {
    expect(ci).toMatch(/\npermissions:\n {2}contents: read\n/);
    expect(withoutComments(ci).match(/playwright install/g)).toHaveLength(2);
  });
});
