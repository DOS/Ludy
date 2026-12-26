// SPDX-License-Identifier: AGPL-3.0-only
// Which database test files run one at a time (#9386): the `db` project runs two files at once and `db-serial` the files
// that touch what the whole cluster shares (tools/test-db/serial-files.mjs), and setup.ts refuses a password a file running
// beside another sets that is not the shared test one.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { dbTestFiles } from '../ci/db-shards.mjs';
import { DIRECT_MIGRATE_FILES } from '../test-db/direct-migrate.ts';
import {
  dbFileParallelism,
  parallelPasswordRefusal,
  PASSWORD_HELPERS,
  serialDbFiles,
  serialReasons,
  serialReasonsOf,
  STANDARD_TEST_PASSWORDS,
} from '../test-db/serial-files.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

describe('serial database test files', () => {
  it('runs a file serially for each kind of cluster-wide state it touches', () => {
    expect(serialReasons('await admin.query(`CREATE ROLE x LOGIN`)')).toContain('role DDL');
    expect(serialReasons("await admin.query('ALTER ROLE ludy_app SET work_mem = 1')")).toContain('role DDL');
    expect(serialReasons('await admin.query(`GRANT ludy_tenant TO someone`)')).toContain('role membership');
    expect(serialReasons('await admin.query(`REVOKE ludy_tenant FROM someone`)')).toContain('role membership');
    expect(serialReasons("SELECT count(*) FROM pg_stat_activity WHERE datname = $1")).toContain('sessions and locks');
    expect(serialReasons('SELECT pg_advisory_lock(1)')).toContain('sessions and locks');
    expect(serialReasons('ALTER SYSTEM SET log_statement = all')).toContain('server settings');
    expect(serialReasons("process.env['LUDY_SHARED_DATABASE'] = 'true'")).toContain('shared-database mode');
    expect(serialReasons('server.listen(8787)')).toContain('fixed port');
    expect(serialReasons('const t = performance.now();')).toContain('wall-clock limit');
    expect(serialReasons('expect(elapsed).toBeLessThan(5000);')).toContain('wall-clock limit');
    expect(serialReasons('SELECT pg_snapshot_xmin(pg_current_snapshot())')).toContain('cluster snapshot xmin');
    expect(serialReasons("await fetch(`${base}/partner/v1/sync/delta?limit=50`)")).toContain('cluster snapshot xmin');
    expect(serialReasons('await applyRolePasswords(client, [[\'ludy_app\', \'test-app-pw\']]);')).toContain('role password without the cluster lock');
  });

  it('lets a file that grants on its own database objects and sets the shared passwords run beside others', () => {
    const src = [
      'await admin.query(`GRANT SELECT ON ludy_crm.deal TO ludy_app`);',
      'await admin.query(`REVOKE EXECUTE ON FUNCTION f() FROM PUBLIC`);',
      "await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: \"test-worker-pw\" });",
      "await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, ids);",
    ].join('\n');
    expect(serialReasons(src)).toEqual([]);
  });

  it('runs a file that sets another password, or one it computes, serially', () => {
    expect(serialReasons("await setRolePasswords(url, { ludy_app: 'app_pw' });")).toEqual(['role password ludy_app']);
    expect(serialReasons('await setRolePasswords(url, { ludy_worker: workerPw });')).toEqual(['role password ludy_worker']);
    expect(serialReasons("await setRolePasswords(url, { ludy_kernel: 'test-kernel-pw' });")).toEqual(['role password ludy_kernel']);
    expect(serialReasons("await setActiveRolePasswords(url, { [ids.role('app')]: 'ads-app-pw' }, ids);")).toEqual(['role password under a computed name']);
  });

  it('runs the files that migrate for real serially, and follows the test helpers a file imports', () => {
    for (const f of DIRECT_MIGRATE_FILES) expect(serialReasonsOf(f)).toEqual(['migrates for real']);
    expect(serialReasonsOf('packages/db/test/invariant/migrate.db.test.ts')).toEqual(['migrates for real']);
    // The password helpers' own ALTER ROLE runs under the cluster lock; they do not make every caller serial.
    for (const h of PASSWORD_HELPERS) expect(readFileSync(`${ROOT}${h}`, 'utf8')).toContain('export async function setActiveRolePasswords(');
  });

  it('splits the real files: every file in one project, a large share running beside others', () => {
    const all = dbTestFiles(ROOT);
    const serial: string[] = serialDbFiles(all, ROOT);
    expect(serial.every((f) => all.includes(f))).toBe(true);
    for (const f of DIRECT_MIGRATE_FILES) expect(serial).toContain(f);
    // Two files that set their own passwords under computed role names (codex review).
    expect(serial).toContain('apps/kernel/test/invariant/mcp-ads-attribution.db.test.ts');
    expect(serial).toContain('apps/kernel/test/invariant/mcp-ads-drafts.db.test.ts');
    // Sets random passwords through apps/kernel/load/load-test.ts (claude-review).
    expect(serialReasonsOf('apps/kernel/test/load-test.db.test.ts').some((r) => r.includes('apps/kernel/load/load-test.ts'))).toBe(true);
    // Time limits (security review): the p95 search check and the scan limits.
    for (const f of ['apps/kernel/test/finance-search.db.test.ts', 'apps/kernel/test/text-detect.db.test.ts', 'apps/kernel/test/finance-today.db.test.ts']) expect(serial).toContain(f);
    // Cluster-wide pg_snapshot_xmin visibility (/partner/v1/sync/delta, #11760).
    expect(serial).toContain('apps/kernel/test/partner-api-v1.db.test.ts');
    expect(serial.length).toBeLessThan(all.length / 2);
  });

  it('runs files at once unless shared-database mode or LUDY_DB_FILE_PARALLEL=off says otherwise', () => {
    expect(dbFileParallelism({})).toBe(true);
    expect(dbFileParallelism({ LUDY_SHARED_DATABASE: 'true' })).toBe(false);
    expect(dbFileParallelism({ LUDY_DB_FILE_PARALLEL: 'off' })).toBe(false);
  });

  it('refuses at run time a password other than the shared one, and accepts the shared ones', () => {
    expect(parallelPasswordRefusal({ ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw', ludy_prober: undefined }, STANDARD_TEST_PASSWORDS)).toBeNull();
    expect(parallelPasswordRefusal({ ludy_app: 'app_pw' }, STANDARD_TEST_PASSWORDS)).toMatch(/ludy_app.*'test-app-pw'/);
    expect(parallelPasswordRefusal({ ludy_kernel: 'x' }, STANDARD_TEST_PASSWORDS)).toMatch(/no password for that role/);
    // A helper's short role name is mapped to the role it sets.
    expect(parallelPasswordRefusal({ app: 'test-app-pw' }, STANDARD_TEST_PASSWORDS, (r) => `ludy_${r}`)).toBeNull();
  });
});
