// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained catalog resolution helper for apps/kernel/test/invariant/** (#3969, #5640).
// Resolves canonical ludy_* PostgreSQL schemas, roles, GUCs, channels, and event triggers,
// and audits both canonical ludy_* and legacy crove_* roles in pg_roles.
import pg from 'pg';
import { createPool, type PoolOptions } from '@ludy/db';

export const DB_SCHEMA_DOMAINS = [
  'kernel',
  'meta',
  'jobs',
  'finance',
  'hr',
  'crm',
  'social',
  'ads',
  'notes',
  'projects',
  'meetings',
  'sign',
  'email',
  'analytics',
  'messenger',
  'mail',
] as const;
export type DbSchemaDomain = (typeof DB_SCHEMA_DOMAINS)[number];

export const DB_ROLE_NAMES = [
  'app',
  'worker',
  'tenant',
  'prober',
  'reporter',
  'auth_reader',
  'auth_reader_select',
  'definer_tenant',
  'definer_einvoice',
  'definer_system',
] as const;
export type DbRoleName = (typeof DB_ROLE_NAMES)[number];

export const DB_GUC_NAMES = [
  'ctx',
  'ctx_seal',
  'org_id',
  'user_id',
  'org_purge',
  'org_purge_hold',
  'outbox_purge',
  'inbound_rotate_limit_per_day',
  'inbound_rotate_limit_total',
] as const;
export type DbGucName = (typeof DB_GUC_NAMES)[number];

const SCHEMA_SET = new Set<string>(DB_SCHEMA_DOMAINS);
const ROLE_SET = new Set<string>(DB_ROLE_NAMES);
const ALL_KNOWN_ROLES = new Set<string>(DB_ROLE_NAMES.map((r) => `ludy_${r}`));
const SESSION_INIT = new WeakSet<object>();

export interface DbPoolOptions {
  /** Impersonates `ludy_app` or `ludy_worker` via `SET SESSION AUTHORIZATION` on each connection instead of password login. */
  readonly sessionRole?: 'ludy_app' | 'ludy_worker';
}

export interface DbIdentifiers {
  readonly presentSchemas: ReadonlySet<string>;
  readonly presentRoles: ReadonlySet<string>;
  readonly streamChannel: string;
  readonly ddlWatch: string;
  readonly lockNamespace: number;
  schema: (domain: DbSchemaDomain) => string;
  role: (name: DbRoleName) => string;
  guc: (name: DbGucName) => string;
  roleName: (name: string) => string;
  table: (qualified: string) => string;
}

export function buildDbIdentifiers(
  presentSchemasIterable: Iterable<string> = [],
  presentRolesIterable: Iterable<string> = [],
): DbIdentifiers {
  const presentSchemas = new Set<string>(presentSchemasIterable);
  const presentRoles = new Set<string>(presentRolesIterable);

  const schema = (domain: DbSchemaDomain): string => `ludy_${domain}`;
  const role = (name: DbRoleName): string => `ludy_${name}`;
  const guc = (name: DbGucName): string => `ludy.${name}`;

  const roleName = (name: string): string => {
    if (name.startsWith('crove_') || name.startsWith('ludy_')) {
      const suffix = name.slice(name.indexOf('_') + 1);
      if (ROLE_SET.has(suffix)) return role(suffix as DbRoleName);
    }
    return name;
  };

  const table = (qualified: string): string => {
    const dot = qualified.indexOf('.');
    if (dot === -1) return qualified;
    const rawSchema = qualified.slice(0, dot);
    const rest = qualified.slice(dot + 1);
    if (rawSchema.startsWith('ludy_')) {
      const domain = rawSchema.slice('ludy_'.length);
      if (SCHEMA_SET.has(domain)) return `${schema(domain as DbSchemaDomain)}.${rest}`;
    }
    return qualified;
  };

  return {
    presentSchemas,
    presentRoles,
    streamChannel: 'ludy_stream',
    ddlWatch: 'ludy_ddl_watch',
    lockNamespace: 1280656473,
    schema,
    role,
    guc,
    roleName,
    table,
  };
}

export async function resolveDbIdentifiers(adminOrUrl: string | pg.ClientBase): Promise<DbIdentifiers> {
  const queryCatalog = async (client: pg.ClientBase): Promise<DbIdentifiers> => {
    const schemas = await client.query<{ nspname: string }>(
      `SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname LIKE 'crove\\_%' OR nspname LIKE 'ludy\\_%'`,
    );
    const roles = await client.query<{ rolname: string }>(
      `SELECT rolname FROM pg_catalog.pg_roles WHERE rolname LIKE 'crove\\_%' OR rolname LIKE 'ludy\\_%'`,
    );
    return buildDbIdentifiers(
      schemas.rows.map((r) => r.nspname),
      roles.rows.map((r) => r.rolname),
    );
  };
  if (typeof adminOrUrl !== 'string') return queryCatalog(adminOrUrl);
  const client = new pg.Client({ connectionString: adminOrUrl });
  await client.connect();
  try {
    return await queryCatalog(client);
  } finally {
    await client.end();
  }
}

export async function setActiveRolePasswords(
  adminUrl: string,
  passwords: Record<string, string | undefined>,
  ids: DbIdentifiers,
  options: { sharedDatabase?: boolean } = {},
): Promise<void> {
  const shared = options.sharedDatabase ?? (process.env['LUDY_SHARED_DATABASE'] ?? process.env['CROVE_SHARED_DATABASE']) === 'true';
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    for (const [rawRole, password] of Object.entries(passwords)) {
      if (!password) continue;
      const targetRole = ids.roleName(rawRole);
      if (shared && !ALL_KNOWN_ROLES.has(targetRole)) {
        throw new Error(`shared database: refusing to set the password of ${targetRole}, which is not a Ludy role`);
      }
      const { rows } = await client.query<{ sql: string }>('SELECT format($$ALTER ROLE %I PASSWORD %L$$, $1::text, $2::text) AS sql', [
        targetRole,
        password,
      ]);
      const stmt = rows[0]?.sql;
      if (stmt) await client.query(stmt);
    }
  } finally {
    await client.end();
  }
}

export function rewriteConnectionString(connectionString: string, ids: DbIdentifiers): string {
  try {
    const url = new URL(connectionString);
    const next = ids.roleName(url.username);
    if (next === url.username) return connectionString;
    url.username = next;
    return url.toString();
  } catch {
    return connectionString;
  }
}

export function rawQuery<R extends pg.QueryResultRow = pg.QueryResultRow>(
  client: pg.ClientBase,
  text: string,
  values?: unknown[],
): Promise<pg.QueryResult<R>> {
  return (values !== undefined ? client.query(text, values) : client.query(text)) as Promise<pg.QueryResult<R>>;
}

function roleFilterSql(scope: 'brand' | 'non_system'): string {
  return scope === 'brand'
    ? "((r.rolname LIKE 'crove\\_%' OR r.rolname LIKE 'ludy\\_%') AND r.rolname NOT LIKE '%\\_test\\_%' AND r.rolname NOT LIKE 'crove\\_test%' AND r.rolname NOT LIKE 'ludy\\_test%' AND r.rolname <> 'ludy_migrate_test') AND NOT r.rolsuper"
    : "r.rolname !~ '^pg_' AND NOT r.rolsuper";
}

export async function auditRoleFunctionExecute(
  client: pg.ClientBase,
  ids: DbIdentifiers | undefined,
  fn: string,
  allowedLegacyRoles: readonly string[],
  scope: 'brand' | 'non_system' = 'brand',
): Promise<{ rows: Array<{ rolname: string; ok: boolean; expected: boolean }>; activeAllowed: string[] }> {
  const activeAllowed = allowedLegacyRoles.map((r) => (ids ? ids.roleName(r) : r));
  const res = await rawQuery<{ rolname: string; ok: boolean; expected: boolean }>(
    client,
    `SELECT r.rolname,
            pg_catalog.has_function_privilege(r.oid, $1::regprocedure, 'EXECUTE') AS ok,
            (
              r.rolname = ANY($2::text[])
              OR EXISTS (
                SELECT 1
                FROM pg_catalog.generate_subscripts($2::text[], 1) AS i
                WHERE r.rolname = ($3::text[])[i]
                  AND pg_catalog.pg_has_role(r.oid, ($2::text[])[i], 'MEMBER')
              )
            ) AS expected
     FROM pg_catalog.pg_roles r
     WHERE ${roleFilterSql(scope)}
     ORDER BY r.rolname`,
    [fn, activeAllowed, [...allowedLegacyRoles]],
  );
  return { rows: res.rows, activeAllowed };
}

export async function auditRoleTablePrivileges(
  client: pg.ClientBase,
  ids: DbIdentifiers | undefined,
  table: string,
  rights: readonly string[],
  scope: 'brand' | 'non_system' = 'brand',
): Promise<Array<{ rolname: string; privilege: string; ok: boolean }>> {
  const activeTable = ids ? ids.table(table) : table;
  const res = await rawQuery<{ rolname: string; privilege: string; ok: boolean }>(
    client,
    `SELECT r.rolname,
            p AS privilege,
            pg_catalog.has_table_privilege(r.oid, $1::regclass, p) AS ok
     FROM pg_catalog.pg_roles r
     CROSS JOIN pg_catalog.unnest($2::text[]) AS p
     WHERE ${roleFilterSql(scope)}
     ORDER BY r.rolname, p`,
    [activeTable, [...rights]],
  );
  return res.rows;
}

export function wrapClient<T extends pg.ClientBase>(client: T, _ids?: DbIdentifiers): T {
  return client;
}

export function wrapPool(pool: pg.Pool, _ids?: DbIdentifiers): pg.Pool {
  return pool;
}

export function createDbClient(config: string | pg.ClientConfig, ids?: DbIdentifiers): pg.Client {
  if (!ids) return new pg.Client(config);
  if (typeof config === 'string') {
    return new pg.Client(rewriteConnectionString(config, ids));
  }
  const next: pg.ClientConfig = {
    ...config,
    ...(typeof config.connectionString === 'string' ? { connectionString: rewriteConnectionString(config.connectionString, ids) } : {}),
    ...(typeof config.user === 'string' ? { user: ids.roleName(config.user) } : {}),
  };
  return new pg.Client(next);
}

export function createDbPool(opts: PoolOptions, ids?: DbIdentifiers, options?: DbPoolOptions): pg.Pool {
  const sessionRole = options?.sessionRole;
  const connectionString = !ids || sessionRole ? opts.connectionString : rewriteConnectionString(opts.connectionString, ids);
  const pool = createPool({ ...opts, connectionString });
  if (sessionRole) {
    const targetRole = ids ? ids.roleName(sessionRole) : sessionRole;
    const authSql = `SET SESSION AUTHORIZATION ${pg.escapeIdentifier(targetRole)}; SET search_path = pg_catalog, pg_temp`;
    const initClient = async (client: pg.PoolClient) => {
      if (!SESSION_INIT.has(client)) {
        await client.query(authSql);
        SESSION_INIT.add(client);
      } else {
        await client.query('SET search_path = pg_catalog, pg_temp');
      }
      return client;
    };
    const origConnect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
    (pool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]) => {
      if (typeof args[0] === 'function') {
        const cb = args[0] as (err: Error, client: pg.PoolClient, done: (release?: unknown) => void) => void;
        return origConnect((err: Error, client: pg.PoolClient, done: (release?: unknown) => void) => {
          if (err || !client) return cb(err, client, done);
          void initClient(client).then(
            (initialized) => cb(err, initialized, done),
            (initErr: unknown) => {
              const failure = initErr instanceof Error ? initErr : new Error(String(initErr));
              done(failure);
              cb(failure, undefined as unknown as pg.PoolClient, () => {});
            },
          );
        });
      }
      const p = origConnect(...args) as Promise<pg.PoolClient>;
      return p.then(async (client) => {
        try {
          return await initClient(client);
        } catch (initErr) {
          const failure = initErr instanceof Error ? initErr : new Error(String(initErr));
          client.release(failure);
          throw failure;
        }
      });
    };
  }
  return pool;
}

export function createRawPool(config: pg.PoolConfig, ids?: DbIdentifiers): pg.Pool {
  const pool = !ids
    ? new pg.Pool(config)
    : new pg.Pool({
        ...config,
        ...(typeof config.connectionString === 'string' ? { connectionString: rewriteConnectionString(config.connectionString, ids) } : {}),
        ...(typeof config.user === 'string' ? { user: ids.roleName(config.user) } : {}),
      });
  // Attach an idle-client error listener (matching packages/db createPool) so an idle backend
  // receiving 57P01 during test-DB teardown never throws an unhandled EventEmitter error after
  // all tests pass. Active query errors still reject their own query promises.
  pool.on('error', (error: Error) => {
    if ((error as { code?: string }).code === '57P01') return;
    console.error('[invariant-db] idle client error', error.message);
  });
  return pool;
}

export async function dropTestDatabase(adminConnectionString: string, dbName: string): Promise<void> {
  const root = new pg.Client({ connectionString: adminConnectionString });
  await root.connect();
  try {
    // pool.end() can resolve on the client side before PostgreSQL finishes closing every backend
    // for dbName. Drain remaining sessions briefly before DROP DATABASE ... WITH (FORCE) so
    // backends close cleanly without racing into 57P01 termination errors.
    for (let i = 0; i < 50; i += 1) {
      const { rows } = await root.query<{ n: number }>(
        'SELECT count(*)::int AS n FROM pg_catalog.pg_stat_activity WHERE datname = $1 AND pid <> pg_catalog.pg_backend_pid()',
        [dbName],
      );
      if ((rows[0]?.n ?? 0) === 0) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await root.query(`DROP DATABASE IF EXISTS ${pg.escapeIdentifier(dbName)} WITH (FORCE)`);
  } finally {
    await root.end();
  }
}
