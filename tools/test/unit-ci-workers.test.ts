// SPDX-License-Identifier: AGPL-3.0-only
// Regression guard for #4072: unit CI caps worker fan-out on 4-vCPU runners without raising the global 5 s testTimeout.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { CI_UNIT_MAX_WORKERS, resolveCiMaxWorkers } from '../ci/unit-workers.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

describe('unit CI worker cap (#4072)', () => {
  it('leaves worker count uncapped outside CI', () => {
    expect(resolveCiMaxWorkers({}, 16)).toBeUndefined();
    expect(resolveCiMaxWorkers({ CI: '' }, 16)).toBeUndefined();
    expect(resolveCiMaxWorkers({ CI: 'false' }, 16)).toBeUndefined();
    expect(resolveCiMaxWorkers({ CI: '0' }, 16)).toBeUndefined();
  });

  it('caps workers at 2 on 4-vCPU and larger CI runners, and 1 on smaller runners', () => {
    expect(CI_UNIT_MAX_WORKERS).toBe(2);
    expect(resolveCiMaxWorkers({ CI: 'true' }, 4)).toBe(2);
    expect(resolveCiMaxWorkers({ CI: '1' }, 16)).toBe(2);
    expect(resolveCiMaxWorkers({ CI: 'true' }, 2)).toBe(1);
    expect(resolveCiMaxWorkers({ CI: 'true' }, 1)).toBe(1);
    expect(resolveCiMaxWorkers({ CI: 'true' }, 0)).toBe(1);
    expect(resolveCiMaxWorkers({ CI: 'true' }, Number.NaN)).toBe(1);
  });

  it('wires resolveCiMaxWorkers into vitest.config.ts without raising the global or unit testTimeout', () => {
    const config = readFileSync(`${ROOT}vitest.config.ts`, 'utf8');
    expect(config).toContain("from './tools/ci/unit-workers.mjs'");
    expect(config).toContain('resolveCiMaxWorkers()');
    expect(config).toContain('maxWorkers');

    const unitStart = config.indexOf("name: 'unit'");
    const aiStart = config.indexOf("name: 'ai'");
    expect(unitStart).toBeGreaterThan(-1);
    expect(aiStart).toBeGreaterThan(unitStart);

    // The root test options (the database projects' shared options sit in dbProject, above the root config).
    const rootBeforeProjects = config.slice(config.indexOf('export default defineConfig'), config.indexOf('projects:'));
    expect(rootBeforeProjects).not.toContain('testTimeout');
    expect(config.slice(unitStart, aiStart)).not.toContain('testTimeout');
    // The database files that touch cluster-wide state still run one at a time (#9386).
    expect(config).toMatch(/dbProject\('db-serial', \{[^\n]*parallel: false/);
  });

  it('passes --maxWorkers=2 in the CI unit workflow without raising testTimeout', () => {
    const ci = readFileSync(`${ROOT}.github/workflows/ci.yml`, 'utf8');
    const unitStep = /-\s+name:\s+Unit tests \(S3 tests against MinIO\)[\s\S]*?run:\s*([^\n]+)/.exec(ci);
    expect(unitStep).not.toBeNull();
    const runCmd = unitStep?.[1] ?? '';
    expect(runCmd).toContain('--project unit');
    expect(runCmd).toContain('--shard="$SHARD/5"');
    expect(runCmd).toContain(`--maxWorkers=${CI_UNIT_MAX_WORKERS}`);
    expect(runCmd).not.toContain('testTimeout');
  });
});
