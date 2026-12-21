// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained catalog resolution helper for packages/db/test/invariant/** (#3969, #5640).
// Resolves canonical ludy_* PostgreSQL schemas, roles, GUCs, channels, and event triggers.
import pg from 'pg';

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
