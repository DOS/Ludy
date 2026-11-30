// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained catalog resolution helper for modules/sign/test/invariant/** (#3969, #5640).
// Resolves canonical ludy_* PostgreSQL schemas, roles, GUCs, channels, and event triggers,
// and audits both canonical ludy_* and legacy crove_* roles in pg_roles.
import { createPool } from '@ludy/db';

type Pool = ReturnType<typeof createPool>;
interface QueryClientLike {
  query: <R = Record<string, unknown>>(text: string, values?: unknown[]) => Promise<{ rows: R[] }>;
}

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

export async function resolveDbIdentifiers(adminOrUrl: string | QueryClientLike): Promise<DbIdentifiers> {
  const queryCatalog = async (client: QueryClientLike): Promise<DbIdentifiers> => {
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
  const pool = createPool({ connectionString: adminOrUrl, max: 1 });
  try {
    return await queryCatalog(pool);
  } finally {
    await pool.end();
  }
}

export async function setActiveRolePasswords(
  adminUrl: string,
  passwords: Record<string, string | undefined>,
  ids: DbIdentifiers,
  options: { sharedDatabase?: boolean } = {},
): Promise<void> {
  const shared = options.sharedDatabase ?? (process.env['LUDY_SHARED_DATABASE'] ?? process.env['CROVE_SHARED_DATABASE']) === 'true';
  const pool = createPool({ connectionString: adminUrl, max: 1 });
  try {
    for (const [rawRole, password] of Object.entries(passwords)) {
      if (!password) continue;
      const targetRole = ids.roleName(rawRole);
      if (shared && !ALL_KNOWN_ROLES.has(targetRole)) {
        throw new Error(`shared database: refusing to set the password of ${targetRole}, which is not a Ludy role`);
      }
      const { rows } = await pool.query<{ sql: string }>('SELECT format($$ALTER ROLE %I PASSWORD %L$$, $1::text, $2::text) AS sql', [
        targetRole,
        password,
      ]);
      const stmt = rows[0]?.sql;
      if (stmt) await pool.query(stmt);
    }
  } finally {
    await pool.end();
  }
}

export function roleUrl(adminUrl: string, roleName: string, password: string, ids: DbIdentifiers): string {
  const url = new URL(adminUrl);
  url.username = ids.roleName(roleName);
  url.password = password;
  return url.toString();
}

export async function auditRoleFunctionExecute(
  client: QueryClientLike,
  ids: DbIdentifiers | undefined,
  fn: string,
  checkedLegacyRoles: readonly string[],
  allowedLegacyRoles: readonly string[],
): Promise<{ rows: Array<{ rolname: string; ok: boolean; expected: boolean }>; activeChecked: string[] }> {
  const activeChecked = checkedLegacyRoles.map((r) => (ids ? ids.roleName(r) : r));
  const activeAllowed = allowedLegacyRoles.map((r) => (ids ? ids.roleName(r) : r));
  const checkedPairs = [
    ...new Set([
      ...checkedLegacyRoles,
      ...checkedLegacyRoles.map((r) => (r.startsWith('crove_') ? `ludy_${r.slice('crove_'.length)}` : r)),
      ...checkedLegacyRoles.map((r) => (r.startsWith('ludy_') ? `crove_${r.slice('ludy_'.length)}` : r)),
    ]),
  ];
  const res = await client.query<{ rolname: string; ok: boolean; expected: boolean }>(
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
     WHERE r.rolname = ANY($4::text[])
       AND NOT r.rolsuper
     ORDER BY r.rolname`,
    [fn, activeAllowed, [...allowedLegacyRoles], checkedPairs],
  );
  return { rows: res.rows, activeChecked };
}

export function wrapClient<T extends object>(client: T, _ids?: DbIdentifiers): T {
  return client;
}

export function wrapPool(pool: Pool, _ids?: DbIdentifiers): Pool {
  return pool;
}
