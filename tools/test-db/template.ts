// SPDX-License-Identifier: AGPL-3.0-only
// A migrated template database for the `db` test project (#9386). Every ordinary database test file creates an empty
// database and runs `migrate()` over all of supabase/migrations in its beforeAll, about 10 s per file on CI and most of a
// shard's run. The project's globalSetup (global-setup.ts) names one migrated database per run, built on its first use,
// and the setup file (setup.ts) wraps `migrate()` so that a fresh, empty database asked to take the repository's migrations is replaced
// by a clone of that template (CREATE DATABASE ... TEMPLATE, well under a second), after which the real `migrate()` runs on
// the clone: it finds every file in the ledger, applies nothing, and still runs its closing steps (ledger grants, the
// PUBLIC EXECUTE revoke, the T17 hardening check, the context token key) against the clone, so a clone that differs from a
// migrated database in what that check sees fails the test as a fresh migration would.
//
// Anything that is not exactly that case runs the real `migrate()` untouched: another directory, any option beyond the
// URL, the directory and the lock wait, shared-database mode, a database that is not empty or has settings, grants or
// other sessions of its own, a server other than LUDY_TEST_ADMIN_URL's, and the files listed in setup.ts that test what
// migrations do to cluster-wide roles. A clone that fails before the drop leaves the database as it was; one that fails
// after it recreates the empty database and migrates it for real.
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import pg from 'pg';
import { sharedModeRequested } from './direct-migrate.ts';
import type { migrate as realMigrate, MigrateOptions, readMigrations as realReadMigrations } from '../../packages/db/src/migrate.ts';

export { sharedModeRequested };

export const TEMPLATE_PREFIX = 'ludy_test_tpl_';

// The options a wrapped call may carry and still take the template: anything else changes what the migration does.
const CLONABLE_OPTIONS = new Set(['adminUrl', 'dir', 'lockWaitMs']);

export interface MigrateModule {
  migrate: typeof realMigrate;
  readMigrations: typeof realReadMigrations;
}


// The template database's name: a hash of everything that decides what a fresh migration builds (the migration files,
// the shared variants, the runner itself and the context token key), so a changed input never reuses an old template.
export async function templateName(input: { dir: string; variantsDir: string; runnerFile: string; contextTokenKey: string | undefined; readMigrations: typeof realReadMigrations }): Promise<string> {
  const h = createHash('sha256');
  for (const f of await input.readMigrations(input.dir)) h.update(`m\0${f.name}\0${f.sha256}\n`);
  let variants: string[] = [];
  try {
    variants = (await readdir(input.variantsDir)).filter((n) => n.endsWith('.sql')).sort();
  } catch {
    variants = [];
  }
  for (const n of variants) h.update(`v\0${n}\0${createHash('sha256').update(await readFile(join(input.variantsDir, n))).digest('hex')}\n`);
  h.update(`r\0${createHash('sha256').update(await readFile(input.runnerFile)).digest('hex')}\n`);
  h.update(`k\0${input.contextTokenKey ?? ''}\n`);
  return `${TEMPLATE_PREFIX}${h.digest('hex').slice(0, 24)}`;
}

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${encodeURIComponent(database)}`;
  return u.toString();
}

function databaseOf(url: string): string {
  return decodeURIComponent(new URL(url).pathname.replace(/^\//, ''));
}

// Same host and port, and neither URL names another server in its parameters (pg reads `host` and `port` there too).
function sameServer(a: string, b: string): boolean {
  const x = new URL(a);
  const y = new URL(b);
  const overrides = (u: URL): boolean => ['host', 'hostaddr', 'port', 'service'].some((k) => u.searchParams.has(k));
  if (overrides(x) || overrides(y) || x.searchParams.has('options')) return false;
  // The same login too: a fresh migration as another role would own what it builds, a clone owns what root built.
  if (decodeURIComponent(x.username) !== decodeURIComponent(y.username)) return false;
  return x.hostname === y.hostname && (x.port || '5432') === (y.port || '5432');
}

const ident = (name: string): string => `"${name.replaceAll('"', '""')}"`;

// Builds the template once (reused when a database of that name is already there, as on a developer's own server), with
// connections refused afterwards so no session can hold it open while a test clones it. Returns its name.
export async function buildTemplate(input: { rootUrl: string; name: string; dir: string; contextTokenKey: string | undefined; mod: MigrateModule; log?: (m: string) => void }): Promise<string> {
  const log = input.log ?? (() => {});
  const root = new pg.Client({ connectionString: input.rootUrl, application_name: 'ludy-test-template' });
  await root.connect();
  try {
    const { rows } = await root.query<{ n: number }>('SELECT count(*)::int AS n FROM pg_catalog.pg_database WHERE datname = $1', [input.name]);
    if ((rows[0]?.n ?? 0) > 0) {
      log(`template database ${input.name} already built`);
      return input.name;
    }
    const building = `${input.name}_b${process.pid}`;
    await root.query(`DROP DATABASE IF EXISTS ${ident(building)}`);
    await root.query(`CREATE DATABASE ${ident(building)}`);
    const started = Date.now();
    let renamed = false;
    try {
      await input.mod.migrate({ adminUrl: withDatabase(input.rootUrl, building), dir: input.dir, contextTokenKey: input.contextTokenKey ?? null });
      await root.query(`ALTER DATABASE ${ident(building)} WITH ALLOW_CONNECTIONS false`);
      try {
        await root.query(`ALTER DATABASE ${ident(building)} RENAME TO ${ident(input.name)}`);
        renamed = true;
      } catch (error) {
        // Another run built the same template meanwhile: use theirs.
        const { rows: again } = await root.query<{ n: number }>('SELECT count(*)::int AS n FROM pg_catalog.pg_database WHERE datname = $1', [input.name]);
        if ((again[0]?.n ?? 0) === 0) throw error;
      }
    } finally {
      // A half-built or unneeded database is never left behind.
      if (!renamed) await root.query(`DROP DATABASE IF EXISTS ${ident(building)}`).catch(() => {});
    }
    log(`template database ${input.name} ready after ${Math.round((Date.now() - started) / 100) / 10}s`);
    return input.name;
  } finally {
    await root.end();
  }
}

interface AclItem {
  grantee: string | null;
  privilege: string;
  grantable: boolean;
}

async function databaseAcl(client: pg.ClientBase, database: string): Promise<{ owner: string; acl: AclItem[] | null }> {
  const { rows } = await client.query<{ owner: string; has_acl: boolean }>(
    `SELECT pg_catalog.pg_get_userbyid(datdba) AS owner, datacl IS NOT NULL AS has_acl FROM pg_catalog.pg_database WHERE datname = $1`,
    [database],
  );
  const row = rows[0];
  if (!row) throw new Error(`database ${database} not found`);
  if (!row.has_acl) return { owner: row.owner, acl: null };
  const { rows: items } = await client.query<{ grantee: string | null; privilege: string; grantable: boolean }>(
    `SELECT CASE WHEN a.grantee = 0 THEN NULL ELSE pg_catalog.pg_get_userbyid(a.grantee) END AS grantee,
            a.privilege_type AS privilege, a.is_grantable AS grantable
       FROM pg_catalog.pg_database d, LATERAL pg_catalog.aclexplode(d.datacl) a
      WHERE d.datname = $1
      ORDER BY 1 NULLS FIRST, 2, 3`,
    [database],
  );
  return { owner: row.owner, acl: items };
}

const aclKey = (items: readonly AclItem[]): string =>
  items.map((i) => `${i.grantee ?? 'PUBLIC'}:${i.privilege}:${i.grantable}`).sort().join(',');

// Why the target database cannot take the template, or null when it can: it must be empty, on the template's server, with
// the template's owner, encoding and locale, the default grants, no settings of its own and no session but ours.
async function cloneBlocker(root: pg.ClientBase, adminUrl: string, target: string, template: string): Promise<string | null> {
  const { rows } = await root.query<{ owner_match: boolean; locale_match: boolean; has_acl: boolean; sessions: number; settings: number }>(
    `SELECT t.datdba = s.datdba AS owner_match,
            (t.encoding = s.encoding AND t.datcollate = s.datcollate AND t.datctype = s.datctype
             AND t.datlocprovider = s.datlocprovider AND t.datlocale IS NOT DISTINCT FROM s.datlocale
             AND t.daticurules IS NOT DISTINCT FROM s.daticurules) AS locale_match,
            t.datacl IS NOT NULL AS has_acl,
            (SELECT count(*)::int FROM pg_catalog.pg_stat_activity a WHERE a.datname = t.datname) AS sessions,
            (SELECT count(*)::int FROM pg_catalog.pg_db_role_setting r WHERE r.setdatabase IN (t.oid, s.oid))
              + (SELECT count(*)::int FROM pg_catalog.pg_shdescription d WHERE d.objoid IN (t.oid, s.oid) AND d.classoid = 'pg_catalog.pg_database'::regclass)
              + (SELECT count(*)::int FROM pg_catalog.pg_shseclabel l WHERE l.objoid IN (t.oid, s.oid) AND l.classoid = 'pg_catalog.pg_database'::regclass)
              + (CASE WHEN t.datconnlimit <> s.datconnlimit THEN 1 ELSE 0 END) AS settings
       FROM pg_catalog.pg_database t, pg_catalog.pg_database s
      WHERE t.datname = $1 AND s.datname = $2`,
    [target, template],
  );
  const row = rows[0];
  if (!row) return 'database or template missing';
  if (!row.owner_match) return 'owner differs from the template';
  if (!row.locale_match) return 'encoding or locale differs from the template';
  if (row.has_acl) return 'database has grants of its own';
  // Database-level settings, comments and labels are not copied by CREATE DATABASE ... TEMPLATE, on either side.
  if (row.settings > 0) return 'database or template has database-level settings, comments or labels';
  if (row.sessions > 0) return 'database has open sessions';
  const probe = new pg.Client({ connectionString: adminUrl, application_name: 'ludy-test-template-probe' });
  await probe.connect();
  try {
    const { rows: objects } = await probe.query<{ n: number }>(
      `SELECT ((SELECT count(*) FROM pg_catalog.pg_namespace n
                 WHERE n.nspname NOT IN ('pg_catalog', 'information_schema', 'public', 'pg_toast')
                   AND n.nspname NOT LIKE 'pg\\_temp\\_%' AND n.nspname NOT LIKE 'pg\\_toast\\_temp\\_%')
             + (SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public')
             + (SELECT count(*) FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public')
             + (SELECT count(*) FROM pg_catalog.pg_extension WHERE extname <> 'plpgsql')
             + (SELECT count(*) FROM pg_catalog.pg_event_trigger))::int AS n`,
    );
    if ((objects[0]?.n ?? 1) > 0) return 'database is not empty';
  } finally {
    await probe.end();
  }
  return null;
}

// Replaces the empty `target` with a clone of `template` and gives it the template's database grants (CREATE DATABASE
// copies the contents, not pg_database.datacl, and the migrations revoke TEMPORARY from PUBLIC there).
async function cloneInto(root: pg.ClientBase, target: string, template: string, onDropped: () => void): Promise<void> {
  const { owner, acl } = await databaseAcl(root, template);
  await root.query(`DROP DATABASE ${ident(target)}`);
  onDropped();
  await root.query(`CREATE DATABASE ${ident(target)} TEMPLATE ${ident(template)} OWNER ${ident(owner)}`);
  if (acl === null) return;
  await root.query(`REVOKE ALL ON DATABASE ${ident(target)} FROM PUBLIC`);
  for (const item of acl) {
    if (item.grantee === owner) continue;
    const to = item.grantee === null ? 'PUBLIC' : ident(item.grantee);
    await root.query(`GRANT ${item.privilege} ON DATABASE ${ident(target)} TO ${to}${item.grantable ? ' WITH GRANT OPTION' : ''}`);
  }
  const copied = await databaseAcl(root, target);
  const want = aclKey(acl.filter((i) => i.grantee !== owner));
  const got = aclKey((copied.acl ?? []).filter((i) => i.grantee !== owner));
  if (want !== got) throw new Error(`database grants of the clone differ from the template's: ${got} instead of ${want}`);
}

export interface WrapOptions {
  // The repository's migrations directory: only a call for it can take the template.
  dir: string;
  // The template's name, or undefined when the globalSetup turned the template off. It is built on the first clone, so
  // a file that migrates for real before any clone still starts from a cluster no migration has touched (#9386 review).
  template: string | undefined;
  contextTokenKey: string | undefined;
  // LUDY_TEST_ADMIN_URL: the server and the maintenance database the clone is made from.
  rootUrl: string | undefined;
  // True when the running test file migrates for real (setup.ts lists them).
  optedOut: () => boolean;
  log?: (m: string) => void;
}

const templateReady = new Set<string>();

export function wrapMigrate(mod: MigrateModule, opts: WrapOptions): typeof realMigrate {
  const log = opts.log ?? (() => {});
  return async function migrate(options: MigrateOptions): Promise<string[]> {
    const passThrough = (): Promise<string[]> => mod.migrate(options);
    const template = opts.template;
    const rootUrl = opts.rootUrl;
    if (template === undefined || rootUrl === undefined) return passThrough();
    if (resolve(options.dir) !== resolve(opts.dir)) return passThrough();
    if (Object.entries(options).some(([k, v]) => v !== undefined && !CLONABLE_OPTIONS.has(k))) return passThrough();
    if (sharedModeRequested() || opts.optedOut()) return passThrough();
    if (!sameServer(options.adminUrl, rootUrl)) return passThrough();
    const target = databaseOf(options.adminUrl);
    if (target === '' || target === databaseOf(rootUrl) || target.startsWith(TEMPLATE_PREFIX)) return passThrough();

    if (!templateReady.has(template)) {
      try {
        await buildTemplate({ rootUrl, name: template, dir: opts.dir, contextTokenKey: opts.contextTokenKey, mod, log });
        templateReady.add(template);
      } catch (error) {
        log(`template ${template} not built (${(error as Error).message}); migrating for real`);
        return passThrough();
      }
    }
    const root = new pg.Client({ connectionString: rootUrl, application_name: 'ludy-test-template-clone' });
    await root.connect();
    try {
      let blocker: string | null;
      try {
        blocker = await cloneBlocker(root, options.adminUrl, target, template);
      } catch (error) {
        blocker = `check failed (${(error as Error).message})`;
      }
      if (blocker !== null) {
        log(`migrating ${target} for real: ${blocker}`);
        return await passThrough();
      }
      let dropped = false;
      try {
        await cloneInto(root, target, template, () => {
          dropped = true;
        });
      } catch (error) {
        // Before the drop the database is untouched; after it, put back an empty one. Either way migrate for real, so the
        // test still gets what it asked for.
        log(`clone of ${template} into ${target} failed (${(error as Error).message}); migrating for real`);
        if (dropped) {
          await root.query(`DROP DATABASE IF EXISTS ${ident(target)}`);
          await root.query(`CREATE DATABASE ${ident(target)}`);
        }
        return await passThrough();
      }
    } finally {
      await root.end();
    }
    // The real runner on the clone: nothing to apply, but its closing steps and the hardening check run on this database.
    const pending = await mod.migrate(options);
    if (pending.length > 0) throw new Error(`template ${template} is stale: ${pending.length} migration(s) applied on its clone (${pending.slice(0, 3).join(', ')})`);
    // What a fresh run reports: every file applied.
    return (await mod.readMigrations(options.dir)).map((f) => f.name);
  };
}

// The cluster-wide lock of the database tests (#9386): the `db` project runs two files at once, and the writes they share
// the cluster for (a migration, which creates and grants roles, builds the template and clones it, and a role password)
// run under one session-level advisory lock taken on the maintenance database, so two of them never update the same role
// at once ("tuple concurrently updated") or build the template twice. Closing the lock's session releases it, whatever
// happens in `fn`. Without a server to lock on, `fn` runs as is.
export const CLUSTER_LOCK = 'ludy_test_cluster';

export async function withClusterLock<T>(rootUrl: string | undefined, fn: () => Promise<T>): Promise<T> {
  if (rootUrl === undefined) return fn();
  const lock = new pg.Client({ connectionString: rootUrl, application_name: 'ludy-test-cluster-lock' });
  await lock.connect();
  try {
    await lock.query('SELECT pg_catalog.pg_advisory_lock(pg_catalog.hashtext($1))', [CLUSTER_LOCK]);
    return await fn();
  } finally {
    await lock.end().catch(() => {});
  }
}

// The password a parallel file may set for a role, or a reason it may not (serial-files.mjs keeps the files that set other
// passwords in the `db-serial` project; this is the run-time check of that list).
export function parallelPasswordRefusal(
  passwords: Record<string, string | undefined>,
  standard: Readonly<Record<string, string>>,
  roleName: (role: string) => string = (r) => r,
): string | null {
  for (const [raw, value] of Object.entries(passwords)) {
    if (!value) continue;
    const role = roleName(raw);
    if (standard[role] !== value) {
      return `a database test running beside another file set the password of ${role} to a value other than the shared test password; other files' connections as ${role} would fail. Use ${standard[role] === undefined ? 'no password for that role' : `'${standard[role]}'`} or let tools/test-db/serial-files.mjs run the file in the db-serial project (#9386)`;
    }
  }
  return null;
}
