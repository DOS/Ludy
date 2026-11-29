// Built-in migration runner: applies supabase/migrations/*.sql in order, one transaction per file (but a file marked to
// build indexes concurrently, #1791), recording a ledger in ludy_meta.schema_migrations (crove_meta before #3970). Works on any PostgreSQL 17; no
// Supabase CLI.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import pg from 'pg';

function trimmedEnv(name: string): string | undefined {
  const raw = process.env[name]?.trim();
  return raw ? raw : undefined;
}

function rejectLegacySharedDatabaseEnv(
  name: 'CROVE_SHARED_DATABASE' | 'CROVE_SHARED_DATABASE_SWITCH',
  canonical: 'LUDY_SHARED_DATABASE' | 'LUDY_SHARED_DATABASE_SWITCH',
): void {
  if (trimmedEnv(name) !== undefined) {
    throw new Error(`${name} has been retired; rename it to ${canonical}`);
  }
}

const FILE_PATTERN = /^(\d{14})_(?:crove|ludy)_[a-z0-9]+_[a-z0-9_]+\.sql$/;

// Migrations that change state for the whole database, not for Ludy's roles and schemas: in a shared database one of them runs
// only through a variant (#2284). A pending one without a variant stops the run, so a missing or mislocated variants
// directory can never silently apply the original to the other system's database.
// Ludy's own roles, by name (#2284): the roles the migrations create (both canonical ludy_* and legacy crove_* transition
// aliases until #3972 drops the aliases). A shared database may hold another system's role named `ludy_something` or
// `crove_something`; only these are trusted as Ludy's.
const CANONICAL_LUDY_ROLES: readonly string[] = [
  'ludy_tenant',
  'ludy_app',
  'ludy_worker',
  'ludy_prober',
  'ludy_reporter',
  'ludy_auth_reader',
  'ludy_definer_tenant',
  'ludy_definer_system',
  'ludy_definer_einvoice',
];

const LEGACY_CROVE_ROLES: readonly string[] = [
  'crove_tenant',
  'crove_app',
  'crove_worker',
  'crove_prober',
  'crove_reporter',
  'crove_auth_reader',
  'crove_definer_tenant',
  'crove_definer_system',
  'crove_definer_einvoice',
];

const LEGACY_LOGIN_ROLES: readonly string[] = [
  'crove_app',
  'crove_worker',
  'crove_prober',
  'crove_reporter',
];

const CORE_CUTOVER_MIGRATION = '20270315090000_ludy_kernel_rebrand_core_schemas_roles_gucs.sql';
const STAGE7_CLUSTER_MARKER = 'ludy:stage7-contracted';

export type CoreCutoverClusterState = 'uncontracted' | 'contracted' | 'wiped-marker';

/** Classifies whether the 20270315090000 core cutover replay must strip transitional grants or fail closed on a missing marker. */
export function classifyCoreCutoverState(input: {
  markerPresent: boolean;
  hasLudyRoles: boolean;
  hasTransitionalGrants: boolean;
  anyLegacyLoginExpired: boolean;
  allLegacyLoginsExpired: boolean;
}): CoreCutoverClusterState {
  if (input.markerPresent) return 'contracted';
  if (input.hasLudyRoles && (input.allLegacyLoginsExpired || (!input.hasTransitionalGrants && input.anyLegacyLoginExpired))) {
    return 'wiped-marker';
  }
  return 'uncontracted';
}

export const LUDY_ROLES: readonly string[] = [...CANONICAL_LUDY_ROLES, ...LEGACY_CROVE_ROLES];

async function isDatabaseStage7Contracted(client: pg.ClientBase): Promise<boolean> {
  const { rows: metaTable } = await client.query<{ ok: boolean }>(
    "SELECT pg_catalog.to_regclass('ludy_meta.schema_migrations') IS NOT NULL AS ok",
  );
  if (!metaTable[0]?.ok) return false;
  const { rows } = await client.query<{ ok: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM ludy_meta.schema_migrations WHERE name LIKE '%\\_ludy\\_kernel\\_contract\\_crove\\_roles\\_and\\_gucs.sql') AS ok",
  );
  return rows[0]?.ok === true;
}

async function readCoreCutoverClusterState(client: pg.ClientBase): Promise<CoreCutoverClusterState> {
  const { rows: stateRows } = await client.query<{
    marker_present: boolean;
    has_ludy_roles: boolean;
    has_transitional_grants: boolean;
    any_legacy_expired: boolean;
    all_legacy_expired: boolean;
  }>(
    `SELECT
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_roles r
         WHERE r.rolname = 'crove_tenant'
           AND pg_catalog.shobj_description(r.oid, 'pg_authid') = $1
       ) AS marker_present,
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = ANY ($2::text[])
       ) AS has_ludy_roles,
       EXISTS (
         SELECT 1
         FROM pg_catalog.pg_auth_members am
         JOIN pg_catalog.pg_roles tgt ON tgt.oid = am.roleid
         JOIN pg_catalog.pg_roles mem ON mem.oid = am.member
         WHERE mem.rolname = ANY ($3::text[])
           AND tgt.rolname = ANY ($2::text[])
       ) AS has_transitional_grants,
       EXISTS (
         SELECT 1 FROM pg_catalog.pg_roles
         WHERE rolname = ANY ($4::text[])
           AND rolvaliduntil IS NOT NULL
           AND rolvaliduntil <= '1970-01-01 00:00:00+00'::timestamptz
       ) AS any_legacy_expired,
       (
         EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = ANY ($4::text[]))
         AND NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_roles
           WHERE rolname = ANY ($4::text[])
             AND (rolvaliduntil IS NULL OR rolvaliduntil > '1970-01-01 00:00:00+00'::timestamptz)
         )
       ) AS all_legacy_expired`,
    [STAGE7_CLUSTER_MARKER, CANONICAL_LUDY_ROLES, LEGACY_CROVE_ROLES, LEGACY_LOGIN_ROLES],
  );
  const s = stateRows[0];
  return classifyCoreCutoverState({
    markerPresent: s?.marker_present === true,
    hasLudyRoles: s?.has_ludy_roles === true,
    hasTransitionalGrants: s?.has_transitional_grants === true,
    anyLegacyLoginExpired: s?.any_legacy_expired === true,
    allLegacyLoginsExpired: s?.all_legacy_expired === true,
  });
}

const DEFAULT_CLUSTER_LOCK_WAIT_MS = 30_000;

// Acquires a cluster-wide tuple lock on crove_tenant in pg_authid until COMMIT so concurrent
// migrate() runs across databases serialize core cutover and Stage 7 catalog mutations.
async function lockClusterStage7Role(
  client: pg.ClientBase,
  options: { requireLock?: boolean; lockWaitMs?: number | undefined } = {},
): Promise<void> {
  const timeoutMs =
    options.lockWaitMs !== undefined && Number.isFinite(options.lockWaitMs) && options.lockWaitMs > 0
      ? Math.max(1, Math.trunc(options.lockWaitMs))
      : DEFAULT_CLUSTER_LOCK_WAIT_MS;
  const { rows: prevRows } = await client.query<{ v: string }>("SELECT pg_catalog.current_setting('lock_timeout') AS v");
  const prevLockTimeout = prevRows[0]?.v ?? '0';
  const failClause = options.requireLock
    ? `
        ELSE
          RAISE EXCEPTION 'stage 7 concurrency guard failed: role % cannot acquire cluster lock on crove_tenant (requires superuser or CREATEROLE with ADMIN OPTION on crove_tenant)', current_user;`
    : '';
  await client.query("SELECT pg_catalog.set_config('lock_timeout', $1, true)", [`${timeoutMs}ms`]);
  try {
    await client.query(`DO $$
      DECLARE
        v_is_super boolean;
        v_createrole boolean;
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crove_tenant') THEN
          SELECT COALESCE(rolsuper, false), COALESCE(rolcreaterole, false)
          INTO v_is_super, v_createrole
          FROM pg_catalog.pg_roles
          WHERE rolname = current_user;
          IF COALESCE(v_is_super, false)
             OR (COALESCE(v_createrole, false)
                 AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crove_tenant' AND rolsuper)
                 AND pg_catalog.pg_has_role(current_user, 'crove_tenant', 'MEMBER WITH ADMIN OPTION')) THEN
            EXECUTE pg_catalog.format('ALTER ROLE %I NOLOGIN', 'crove_tenant');${failClause}
          END IF;
        END IF;
      END $$`);
  } catch (error) {
    if (typeof error === 'object' && error !== null && (error as { code?: unknown }).code === '55P03') {
      throw new Error(
        `timed out after ${timeoutMs}ms waiting for cluster Stage 7 role lock on crove_tenant; another migration or password update is holding a lock on crove_tenant`,
        { cause: error },
      );
    }
    throw error;
  }
  await client.query("SELECT pg_catalog.set_config('lock_timeout', $1, true)", [prevLockTimeout]);
}

function isConcurrentCatalogUpdateError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (code === '40P01') return true;
  return code === 'XX000' && typeof message === 'string' && message.includes('tuple concurrently updated');
}

// Revokes direct privileges on ludy_* objects bestowed by another grantor (e.g., via WITH GRANT OPTION)
// by switching to the grantor role via SET LOCAL ROLE so PostgreSQL 17's object-level REVOKE removes them
// before 20270327030000's fail-closed ACL verification runs. Each object class drains leaf-first across
// bounded passes without using CASCADE so non-legacy dependents are never stripped silently. Also drains
// pg_default_acl entries owned by roles where the runner only holds SET (not USAGE).
async function revokeDelegatedLegacyObjectGrants(client: pg.ClientBase, shared: boolean): Promise<void> {
  await client.query(`DO $$
    DECLARE
      v_orig_role text := current_user;
      v_is_super boolean;
      v_shared constant boolean := ${shared ? 'true' : 'false'};
      v_pass integer;
      v_progress boolean;
      v_legacy_roles constant text[] := ARRAY[
        'crove_tenant', 'crove_app', 'crove_worker', 'crove_prober', 'crove_reporter',
        'crove_auth_reader', 'crove_definer_tenant', 'crove_definer_einvoice', 'crove_definer_system'
      ];
      r record;
    BEGIN
      SELECT COALESCE(rolsuper, false) INTO v_is_super
      FROM pg_catalog.pg_roles WHERE rolname = v_orig_role;
      v_is_super := COALESCE(v_is_super, false);

      -- Columns first so table-level REVOKE never clears attacl independently.
      v_pass := 0;
      LOOP
        v_pass := v_pass + 1;
        v_progress := false;
        FOR r IN
          SELECT DISTINCT n.nspname AS schema_name, c.relname, att.attname, gr.rolname AS grantee, src.rolname AS grantor_name, a.privilege_type, a.is_grantable
          FROM pg_catalog.pg_attribute att
          JOIN pg_catalog.pg_class c ON c.oid = att.attrelid
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN LATERAL pg_catalog.aclexplode(att.attacl) a
          JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
          JOIN pg_catalog.pg_roles src ON src.oid = a.grantor
          WHERE n.nspname LIKE 'ludy\\_%'
            AND att.attnum > 0 AND NOT att.attisdropped
            AND a.grantee <> c.relowner
            AND gr.rolname = ANY (v_legacy_roles)
            AND src.rolname <> v_orig_role
            AND (v_is_super OR pg_catalog.pg_has_role(v_orig_role, a.grantor, 'SET'))
          ORDER BY a.is_grantable ASC, n.nspname, c.relname, att.attname, gr.rolname, src.rolname, a.privilege_type
        LOOP
          BEGIN
            EXECUTE pg_catalog.format('SET LOCAL ROLE %I', r.grantor_name);
            EXECUTE pg_catalog.format('REVOKE %s (%I) ON %I.%I FROM %I', r.privilege_type, r.attname, r.schema_name, r.relname, r.grantee);
            IF v_orig_role = session_user THEN
              RESET ROLE;
            ELSE
              EXECUTE pg_catalog.format('SET LOCAL ROLE %I', v_orig_role);
            END IF;
            v_progress := true;
          EXCEPTION
            WHEN insufficient_privilege
              OR dependent_objects_still_exist
              OR dependent_privilege_descriptors_still_exist THEN
              NULL;
          END;
        END LOOP;
        EXIT WHEN NOT v_progress OR v_pass >= 16;
      END LOOP;

      v_pass := 0;
      LOOP
        v_pass := v_pass + 1;
        v_progress := false;
        FOR r IN
          SELECT DISTINCT n.nspname AS schema_name, c.relname, gr.rolname AS grantee, src.rolname AS grantor_name, a.privilege_type, a.is_grantable
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
          JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
          JOIN pg_catalog.pg_roles src ON src.oid = a.grantor
          WHERE n.nspname LIKE 'ludy\\_%'
            AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
            AND a.grantee <> c.relowner
            AND gr.rolname = ANY (v_legacy_roles)
            AND src.rolname <> v_orig_role
            AND (v_is_super OR pg_catalog.pg_has_role(v_orig_role, a.grantor, 'SET'))
          ORDER BY a.is_grantable ASC, n.nspname, c.relname, gr.rolname, src.rolname, a.privilege_type
        LOOP
          BEGIN
            EXECUTE pg_catalog.format('SET LOCAL ROLE %I', r.grantor_name);
            EXECUTE pg_catalog.format('REVOKE %s ON TABLE %I.%I FROM %I', r.privilege_type, r.schema_name, r.relname, r.grantee);
            IF v_orig_role = session_user THEN
              RESET ROLE;
            ELSE
              EXECUTE pg_catalog.format('SET LOCAL ROLE %I', v_orig_role);
            END IF;
            v_progress := true;
          EXCEPTION
            WHEN insufficient_privilege
              OR dependent_objects_still_exist
              OR dependent_privilege_descriptors_still_exist THEN
              NULL;
          END;
        END LOOP;
        EXIT WHEN NOT v_progress OR v_pass >= 16;
      END LOOP;

      v_pass := 0;
      LOOP
        v_pass := v_pass + 1;
        v_progress := false;
        FOR r IN
          SELECT DISTINCT n.nspname AS schema_name, c.relname, gr.rolname AS grantee, src.rolname AS grantor_name, a.privilege_type, a.is_grantable
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
          JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
          JOIN pg_catalog.pg_roles src ON src.oid = a.grantor
          WHERE n.nspname LIKE 'ludy\\_%'
            AND c.relkind = 'S'
            AND a.grantee <> c.relowner
            AND gr.rolname = ANY (v_legacy_roles)
            AND src.rolname <> v_orig_role
            AND (v_is_super OR pg_catalog.pg_has_role(v_orig_role, a.grantor, 'SET'))
          ORDER BY a.is_grantable ASC, n.nspname, c.relname, gr.rolname, src.rolname, a.privilege_type
        LOOP
          BEGIN
            EXECUTE pg_catalog.format('SET LOCAL ROLE %I', r.grantor_name);
            EXECUTE pg_catalog.format('REVOKE %s ON SEQUENCE %I.%I FROM %I', r.privilege_type, r.schema_name, r.relname, r.grantee);
            IF v_orig_role = session_user THEN
              RESET ROLE;
            ELSE
              EXECUTE pg_catalog.format('SET LOCAL ROLE %I', v_orig_role);
            END IF;
            v_progress := true;
          EXCEPTION
            WHEN insufficient_privilege
              OR dependent_objects_still_exist
              OR dependent_privilege_descriptors_still_exist THEN
              NULL;
          END;
        END LOOP;
        EXIT WHEN NOT v_progress OR v_pass >= 16;
      END LOOP;

      v_pass := 0;
      LOOP
        v_pass := v_pass + 1;
        v_progress := false;
        FOR r IN
          SELECT DISTINCT p.oid::pg_catalog.regprocedure::text AS fn_sig, gr.rolname AS grantee, src.rolname AS grantor_name, a.privilege_type, a.is_grantable
          FROM pg_catalog.pg_proc p
          JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
          CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) a
          JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
          JOIN pg_catalog.pg_roles src ON src.oid = a.grantor
          WHERE n.nspname LIKE 'ludy\\_%'
            AND a.grantee <> p.proowner
            AND gr.rolname = ANY (v_legacy_roles)
            AND src.rolname <> v_orig_role
            AND (v_is_super OR pg_catalog.pg_has_role(v_orig_role, a.grantor, 'SET'))
          ORDER BY a.is_grantable ASC, p.oid::pg_catalog.regprocedure::text, gr.rolname, src.rolname, a.privilege_type
        LOOP
          BEGIN
            EXECUTE pg_catalog.format('SET LOCAL ROLE %I', r.grantor_name);
            EXECUTE pg_catalog.format('REVOKE %s ON ROUTINE %s FROM %I', r.privilege_type, r.fn_sig, r.grantee);
            IF v_orig_role = session_user THEN
              RESET ROLE;
            ELSE
              EXECUTE pg_catalog.format('SET LOCAL ROLE %I', v_orig_role);
            END IF;
            v_progress := true;
          EXCEPTION
            WHEN insufficient_privilege
              OR dependent_objects_still_exist
              OR dependent_privilege_descriptors_still_exist THEN
              NULL;
          END;
        END LOOP;
        EXIT WHEN NOT v_progress OR v_pass >= 16;
      END LOOP;

      v_pass := 0;
      LOOP
        v_pass := v_pass + 1;
        v_progress := false;
        FOR r IN
          SELECT DISTINCT n.nspname AS schema_name, t.typname, gr.rolname AS grantee, src.rolname AS grantor_name, a.privilege_type, a.is_grantable
          FROM pg_catalog.pg_type t
          JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
          CROSS JOIN LATERAL pg_catalog.aclexplode(t.typacl) a
          JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
          JOIN pg_catalog.pg_roles src ON src.oid = a.grantor
          WHERE n.nspname LIKE 'ludy\\_%'
            AND t.typacl IS NOT NULL
            AND a.grantee <> t.typowner
            AND gr.rolname = ANY (v_legacy_roles)
            AND src.rolname <> v_orig_role
            AND (v_is_super OR pg_catalog.pg_has_role(v_orig_role, a.grantor, 'SET'))
          ORDER BY a.is_grantable ASC, n.nspname, t.typname, gr.rolname, src.rolname, a.privilege_type
        LOOP
          BEGIN
            EXECUTE pg_catalog.format('SET LOCAL ROLE %I', r.grantor_name);
            EXECUTE pg_catalog.format('REVOKE %s ON TYPE %I.%I FROM %I', r.privilege_type, r.schema_name, r.typname, r.grantee);
            IF v_orig_role = session_user THEN
              RESET ROLE;
            ELSE
              EXECUTE pg_catalog.format('SET LOCAL ROLE %I', v_orig_role);
            END IF;
            v_progress := true;
          EXCEPTION
            WHEN insufficient_privilege
              OR dependent_objects_still_exist
              OR dependent_privilege_descriptors_still_exist THEN
              NULL;
          END;
        END LOOP;
        EXIT WHEN NOT v_progress OR v_pass >= 16;
      END LOOP;

      v_pass := 0;
      LOOP
        v_pass := v_pass + 1;
        v_progress := false;
        FOR r IN
          SELECT DISTINCT n.nspname AS schema_name, gr.rolname AS grantee, src.rolname AS grantor_name, a.privilege_type, a.is_grantable
          FROM pg_catalog.pg_namespace n
          CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a
          JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
          JOIN pg_catalog.pg_roles src ON src.oid = a.grantor
          WHERE n.nspname LIKE 'ludy\\_%'
            AND a.grantee <> n.nspowner
            AND gr.rolname = ANY (v_legacy_roles)
            AND src.rolname <> v_orig_role
            AND (v_is_super OR pg_catalog.pg_has_role(v_orig_role, a.grantor, 'SET'))
          ORDER BY a.is_grantable ASC, n.nspname, gr.rolname, src.rolname, a.privilege_type
        LOOP
          BEGIN
            EXECUTE pg_catalog.format('SET LOCAL ROLE %I', r.grantor_name);
            EXECUTE pg_catalog.format('REVOKE %s ON SCHEMA %I FROM %I', r.privilege_type, r.schema_name, r.grantee);
            IF v_orig_role = session_user THEN
              RESET ROLE;
            ELSE
              EXECUTE pg_catalog.format('SET LOCAL ROLE %I', v_orig_role);
            END IF;
            v_progress := true;
          EXCEPTION
            WHEN insufficient_privilege
              OR dependent_objects_still_exist
              OR dependent_privilege_descriptors_still_exist THEN
              NULL;
          END;
        END LOOP;
        EXIT WHEN NOT v_progress OR v_pass >= 16;
      END LOOP;

      IF NOT v_is_super THEN
        FOR r IN
          SELECT DISTINCT
            ow.rolname AS owner_role,
            n.nspname AS schema_name,
            CASE d.defaclobjtype
              WHEN 'r' THEN 'TABLES'
              WHEN 'S' THEN 'SEQUENCES'
              WHEN 'f' THEN 'FUNCTIONS'
              WHEN 'T' THEN 'TYPES'
              WHEN 'n' THEN 'SCHEMAS'
            END AS obj_kind,
            gr.rolname AS grantee_role
          FROM pg_catalog.pg_default_acl d
          LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
          JOIN pg_catalog.pg_roles ow ON ow.oid = d.defaclrole
          CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
          JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
          WHERE d.defaclobjtype IN ('r', 'S', 'f', 'T', 'n')
            AND (n.nspname LIKE 'ludy\\_%' OR (NOT v_shared AND d.defaclnamespace = 0))
            AND gr.rolname = ANY (v_legacy_roles)
            AND ow.rolname <> v_orig_role
            AND NOT pg_catalog.pg_has_role(v_orig_role, ow.oid, 'USAGE')
            AND pg_catalog.pg_has_role(v_orig_role, ow.oid, 'SET')
          ORDER BY ow.rolname, n.nspname NULLS FIRST, obj_kind, gr.rolname
        LOOP
          BEGIN
            EXECUTE pg_catalog.format('SET LOCAL ROLE %I', r.owner_role);
            IF r.schema_name IS NULL THEN
              EXECUTE pg_catalog.format(
                'ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON %s FROM %I',
                r.owner_role, r.obj_kind, r.grantee_role
              );
            ELSE
              EXECUTE pg_catalog.format(
                'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL ON %s FROM %I',
                r.owner_role, r.schema_name, r.obj_kind, r.grantee_role
              );
            END IF;
          EXCEPTION
            WHEN insufficient_privilege THEN
              NULL;
          END;
          IF current_user <> v_orig_role THEN
            EXECUTE pg_catalog.format('SET LOCAL ROLE %I', v_orig_role);
          END IF;
        END LOOP;
      END IF;
    END $$`);
}

// Revokes grants and RLS policies on Supabase Auth objects that owned-database applyAuthGrants()
// gave crove_auth_reader prior to Stage 7 contraction. Never called in shared-database mode.
async function revokeLegacyAuthReaderGrants(client: pg.ClientBase): Promise<void> {
  await client.query(`DO $$
    DECLARE
      v_orig_role text := current_user;
      v_is_super boolean;
      v_remaining text;
      r record;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'crove_auth_reader')
         OR pg_catalog.to_regnamespace('auth') IS NULL THEN
        RETURN;
      END IF;
      SELECT COALESCE(rolsuper, false) INTO v_is_super
      FROM pg_catalog.pg_roles WHERE rolname = v_orig_role;
      v_is_super := COALESCE(v_is_super, false);

      FOR r IN
        SELECT n.nspname AS schema_name,
               c.relname,
               p.polname,
               ow.rolname AS owner_name,
               (NOT v_is_super AND NOT pg_catalog.pg_has_role(v_orig_role, c.relowner, 'USAGE')) AS need_set_role
        FROM pg_catalog.pg_policy p
        JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        JOIN pg_catalog.pg_roles ow ON ow.oid = c.relowner
        WHERE n.nspname = 'auth'
          AND c.relname IN ('sessions', 'users', 'mfa_factors')
          AND p.polname = 'crove_auth_reader_select'
          AND (
            v_is_super
            OR pg_catalog.pg_has_role(v_orig_role, c.relowner, 'USAGE')
            OR pg_catalog.pg_has_role(v_orig_role, c.relowner, 'SET')
          )
        ORDER BY c.relname
      LOOP
        IF r.need_set_role THEN
          BEGIN
            EXECUTE pg_catalog.format('SET LOCAL ROLE %I', r.owner_name);
            EXECUTE pg_catalog.format('DROP POLICY IF EXISTS %I ON %I.%I', r.polname, r.schema_name, r.relname);
            IF v_orig_role = session_user THEN
              RESET ROLE;
            ELSE
              EXECUTE pg_catalog.format('SET LOCAL ROLE %I', v_orig_role);
            END IF;
          EXCEPTION WHEN insufficient_privilege THEN
            NULL;
          END;
        ELSE
          EXECUTE pg_catalog.format('DROP POLICY IF EXISTS %I ON %I.%I', r.polname, r.schema_name, r.relname);
        END IF;
      END LOOP;

      FOR r IN
        SELECT DISTINCT n.nspname AS schema_name, c.relname, att.attname, src.rolname AS grantor_name, a.privilege_type
        FROM pg_catalog.pg_attribute att
        JOIN pg_catalog.pg_class c ON c.oid = att.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL pg_catalog.aclexplode(att.attacl) a
        JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
        JOIN pg_catalog.pg_roles src ON src.oid = a.grantor
        WHERE n.nspname = 'auth'
          AND c.relname IN ('sessions', 'users', 'mfa_factors')
          AND att.attnum > 0 AND NOT att.attisdropped
          AND a.grantee <> c.relowner
          AND gr.rolname = 'crove_auth_reader'
          AND (v_is_super OR src.rolname = v_orig_role OR pg_catalog.pg_has_role(v_orig_role, a.grantor, 'SET'))
        ORDER BY c.relname, att.attname, src.rolname, a.privilege_type
      LOOP
        IF r.grantor_name <> v_orig_role THEN
          BEGIN
            EXECUTE pg_catalog.format('SET LOCAL ROLE %I', r.grantor_name);
            EXECUTE pg_catalog.format(
              'REVOKE %s (%I) ON %I.%I FROM %I',
              r.privilege_type, r.attname, r.schema_name, r.relname, 'crove_auth_reader'
            );
            IF v_orig_role = session_user THEN
              RESET ROLE;
            ELSE
              EXECUTE pg_catalog.format('SET LOCAL ROLE %I', v_orig_role);
            END IF;
          EXCEPTION WHEN insufficient_privilege THEN
            NULL;
          END;
        ELSE
          EXECUTE pg_catalog.format(
            'REVOKE %s (%I) ON %I.%I FROM %I',
            r.privilege_type, r.attname, r.schema_name, r.relname, 'crove_auth_reader'
          );
        END IF;
      END LOOP;

      FOR r IN
        SELECT DISTINCT n.nspname AS schema_name, c.relname, src.rolname AS grantor_name, a.privilege_type
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
        JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
        JOIN pg_catalog.pg_roles src ON src.oid = a.grantor
        WHERE n.nspname = 'auth'
          AND c.relname IN ('sessions', 'users', 'mfa_factors')
          AND a.grantee <> c.relowner
          AND gr.rolname = 'crove_auth_reader'
          AND (v_is_super OR src.rolname = v_orig_role OR pg_catalog.pg_has_role(v_orig_role, a.grantor, 'SET'))
        ORDER BY c.relname, src.rolname, a.privilege_type
      LOOP
        IF r.grantor_name <> v_orig_role THEN
          BEGIN
            EXECUTE pg_catalog.format('SET LOCAL ROLE %I', r.grantor_name);
            EXECUTE pg_catalog.format(
              'REVOKE %s ON TABLE %I.%I FROM %I',
              r.privilege_type, r.schema_name, r.relname, 'crove_auth_reader'
            );
            IF v_orig_role = session_user THEN
              RESET ROLE;
            ELSE
              EXECUTE pg_catalog.format('SET LOCAL ROLE %I', v_orig_role);
            END IF;
          EXCEPTION WHEN insufficient_privilege THEN
            NULL;
          END;
        ELSE
          EXECUTE pg_catalog.format(
            'REVOKE %s ON TABLE %I.%I FROM %I',
            r.privilege_type, r.schema_name, r.relname, 'crove_auth_reader'
          );
        END IF;
      END LOOP;

      FOR r IN
        SELECT DISTINCT n.nspname AS schema_name, src.rolname AS grantor_name, a.privilege_type
        FROM pg_catalog.pg_namespace n
        CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a
        JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
        JOIN pg_catalog.pg_roles src ON src.oid = a.grantor
        WHERE n.nspname = 'auth'
          AND a.grantee <> n.nspowner
          AND gr.rolname = 'crove_auth_reader'
          AND (v_is_super OR src.rolname = v_orig_role OR pg_catalog.pg_has_role(v_orig_role, a.grantor, 'SET'))
        ORDER BY src.rolname, a.privilege_type
      LOOP
        IF r.grantor_name <> v_orig_role THEN
          BEGIN
            EXECUTE pg_catalog.format('SET LOCAL ROLE %I', r.grantor_name);
            EXECUTE pg_catalog.format(
              'REVOKE %s ON SCHEMA %I FROM %I',
              r.privilege_type, r.schema_name, 'crove_auth_reader'
            );
            IF v_orig_role = session_user THEN
              RESET ROLE;
            ELSE
              EXECUTE pg_catalog.format('SET LOCAL ROLE %I', v_orig_role);
            END IF;
          EXCEPTION WHEN insufficient_privilege THEN
            NULL;
          END;
        ELSE
          EXECUTE pg_catalog.format(
            'REVOKE %s ON SCHEMA %I FROM %I',
            r.privilege_type, r.schema_name, 'crove_auth_reader'
          );
        END IF;
      END LOOP;

      SELECT pg_catalog.string_agg(desc_text, ', ' ORDER BY desc_text)
      INTO v_remaining
      FROM (
        SELECT DISTINCT pg_catalog.format('policy %s on auth.%s', p.polname, c.relname) AS desc_text
        FROM pg_catalog.pg_policy p
        JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'auth'
          AND c.relname IN ('sessions', 'users', 'mfa_factors')
          AND p.polname = 'crove_auth_reader_select'
        UNION ALL
        SELECT DISTINCT pg_catalog.format('column auth.%s.%s (granted by %s)', c.relname, att.attname, src.rolname)
        FROM pg_catalog.pg_attribute att
        JOIN pg_catalog.pg_class c ON c.oid = att.attrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL pg_catalog.aclexplode(att.attacl) a
        JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
        JOIN pg_catalog.pg_roles src ON src.oid = a.grantor
        WHERE n.nspname = 'auth'
          AND c.relname IN ('sessions', 'users', 'mfa_factors')
          AND att.attnum > 0 AND NOT att.attisdropped
          AND a.grantee <> c.relowner
          AND gr.rolname = 'crove_auth_reader'
        UNION ALL
        SELECT DISTINCT pg_catalog.format('table auth.%s (granted by %s)', c.relname, src.rolname)
        FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
        JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
        JOIN pg_catalog.pg_roles src ON src.oid = a.grantor
        WHERE n.nspname = 'auth'
          AND c.relname IN ('sessions', 'users', 'mfa_factors')
          AND a.grantee <> c.relowner
          AND gr.rolname = 'crove_auth_reader'
        UNION ALL
        SELECT DISTINCT pg_catalog.format('schema auth (granted by %s)', src.rolname)
        FROM pg_catalog.pg_namespace n
        CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a
        JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
        JOIN pg_catalog.pg_roles src ON src.oid = a.grantor
        WHERE n.nspname = 'auth'
          AND a.grantee <> n.nspowner
          AND gr.rolname = 'crove_auth_reader'
      ) leftover_auth;
      IF v_remaining IS NOT NULL THEN
        RAISE EXCEPTION
          'stage 7 contraction failed: legacy role crove_auth_reader still holds auth schema privileges or policies (%): revoke as the grantor/owner or superuser before retrying',
          v_remaining;
      END IF;
    END $$`);
}

async function resolveMetaSchema(client: pg.ClientBase): Promise<'ludy_meta' | 'crove_meta'> {
  const { rows } = await client.query<{ ok: boolean }>("SELECT pg_catalog.to_regnamespace('ludy_meta') IS NOT NULL AS ok");
  return rows[0]?.ok ? 'ludy_meta' : 'crove_meta';
}

export const DATABASE_WIDE_MIGRATIONS: ReadonlySet<string> = new Set([
  '20261015120000_crove_kernel_revoke_temp.sql',
  '20270406200000_ludy_stats_pg_stat_statements.sql',
]);

// LUDY_SHARED_DATABASE (#2284): Ludy lives in a database that other systems own schemas, roles and event triggers in
// (Ludy Cloud inside DOS's Supabase project). Only the exact value `true` turns it on; unset, empty and `false` are the
// owned-database mode, the default, which keeps every guard.
export function sharedDatabaseSetting(value: string | undefined): boolean {
  const v = (value ?? '').trim();
  if (v === '' || v === 'false') return false;
  if (v === 'true') return true;
  throw new Error('LUDY_SHARED_DATABASE must be true or false');
}

export interface MigrateOptions {
  adminUrl: string;
  dir: string;
  log?: (message: string) => void;
  // Shared-database mode (#2284, docs/runbooks/shared-database.md): every effect is limited to Ludy's own roles
  // (`crove_*`) and schemas. A migration that has a variant in `sharedVariantsDir` runs the variant instead (the ledger
  // records the original file's hash, so both modes share one ledger); the foreign roles' privileges on Ludy's objects
  // are revoked after each run; the hardening guard skips the database-wide TEMPORARY rule and checks only what Ludy
  // owns. Unset: CROVE_SHARED_DATABASE from the environment.
  sharedDatabase?: boolean;
  // Where the variants live; default `shared-variants` beside the migrations directory.
  sharedVariantsDir?: string;
  // The mode is locked to the database once it is recorded (crove_meta.deployment): a run that asks for the other one is
  // refused unless this is set (CROVE_SHARED_DATABASE_SWITCH=true), a decision a person makes for that run.
  allowModeSwitch?: boolean;
  // How long to wait for another run's migration lock before failing; unset waits as long as it takes (#1803).
  lockWaitMs?: number;
  // The deployment's context token key (#1822, ADR-0028 section 9), base64 of 32 to 64 bytes, installed after the
  // migrations. Unset: CROVE_CONTEXT_TOKEN_KEY from the environment, when set; null: none is installed.
  contextTokenKey?: string | null;
}

// Decodes a context token key (base64, 32 to 64 bytes). The error never shows the value.
export function contextTokenKeyBytes(value: string): Buffer {
  const trimmed = value.trim();
  const bytes = /^[A-Za-z0-9+/_-]+={0,2}$/.test(trimmed) ? Buffer.from(trimmed, 'base64') : Buffer.alloc(0);
  if (bytes.length < 32 || bytes.length > 64) throw new Error('LUDY_CONTEXT_TOKEN_KEY must be base64 of 32 to 64 random bytes');
  return bytes;
}

// The logging the install turns off for its own transaction where the runner may (a superuser): parameters in logged
// statements, statement logging, and the duration and sample logs that would print a slow or sampled statement.
const QUIET_INSTALL_SETTINGS: ReadonlyArray<readonly [string, string]> = [
  ['log_parameter_max_length', '0'],
  ['log_statement', "'none'"],
  ['log_min_duration_statement', '-1'],
  ['log_min_duration_sample', '-1'],
  ['log_transaction_sample_rate', '0'],
];

const QUIET_PASSWORD_SETTINGS: ReadonlyArray<readonly [string, string]> = [
  ...QUIET_INSTALL_SETTINGS,
  ['pg_stat_statements.track_utility', "'off'"],
];

// Best-effort per-transaction silencing using savepoints so non-superusers or DBs without optional GUCs continue cleanly.
async function silenceTransactionLogging(
  client: pg.ClientBase,
  settings: ReadonlyArray<readonly [string, string]>,
): Promise<string[]> {
  const skipped: string[] = [];
  for (const [name, value] of settings) {
    await client.query('SAVEPOINT quiet');
    try {
      await client.query(`SET LOCAL ${name} = ${value}`);
      await client.query('RELEASE SAVEPOINT quiet');
    } catch {
      skipped.push(name);
      await client.query('ROLLBACK TO SAVEPOINT quiet');
    }
  }
  return skipped;
}

// Installs the context token key in the database (#1822). The runner first asks whether the database's current key
// signed a fixed message as this key does, and sends the key only when it does not (a first install or a rotation), so
// an ordinary deploy sends nothing secret. The key goes as a bind parameter, never in a statement's text (which
// pg_stat_statements and statement logs keep), in a transaction that turns parameter and statement logging off for
// itself where the runner may (a superuser); a server that logs every parameter regardless (pgaudit, settings a
// runner cannot override) logs it on that run only. The function keeps the key it replaces as the previous one.
export async function installContextTokenKey(client: pg.ClientBase, key: string, log: (message: string) => void = () => {}): Promise<void> {
  const bytes = contextTokenKeyBytes(key);
  // A database migrated only up to a version before the key's migration (tests of older states) has no installer.
  const { rows: found } = await client.query<{ schema: 'ludy_kernel' | 'crove_kernel' | null }>(
    `SELECT CASE
       WHEN pg_catalog.to_regprocedure('ludy_kernel.context_token_key_install(bytea)') IS NOT NULL THEN 'ludy_kernel'
       WHEN pg_catalog.to_regprocedure('crove_kernel.context_token_key_install(bytea)') IS NOT NULL THEN 'crove_kernel'
       ELSE NULL
     END AS schema`,
  );
  const kernel = found[0]?.schema ?? null;
  if (kernel === null) {
    log('context token key not installed: the database has no ludy_kernel.context_token_key_install yet');
    return;
  }
  const check = createHmac('sha256', bytes).update('crove context token key check', 'utf8').digest('hex');
  const { rows: same } = await client.query<{ matches: boolean }>(`SELECT ${kernel}.context_token_key_matches($1) AS matches`, [check]);
  if (same[0]?.matches === true) {
    log('context token key unchanged');
    return;
  }
  await client.query('BEGIN');
  try {
    const loud = await silenceTransactionLogging(client, QUIET_INSTALL_SETTINGS);
    // A runner that is not a superuser may not change these: the server's own settings for them apply to the install.
    if (loud.length > 0) log(`context token key: the runner may not turn off ${loud.join(', ')} for the install; the server's logging of them stays on`);
    const { rows } = await client.query<{ result: string }>(`SELECT ${kernel}.context_token_key_install($1::bytea) AS result`, [bytes]);
    await client.query('COMMIT');
    log(`context token key ${rows[0]?.result ?? 'not installed'}`);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

export interface MigrationFile {
  version: string;
  name: string;
  sql: string;
  sha256: string;
}

export async function readMigrations(dir: string): Promise<MigrationFile[]> {
  const names = (await readdir(dir)).filter((n) => n.endsWith('.sql')).sort();
  const files: MigrationFile[] = [];
  const seen = new Map<string, string>();
  for (const name of names) {
    const match = FILE_PATTERN.exec(name);
    if (!match?.[1]) throw new Error(`migration file name does not match the naming rule: ${name}`);
    // The 14-digit prefix is the ledger version: two files sharing it would fail on a fresh database.
    const other = seen.get(match[1]);
    if (other) throw new Error(`duplicate migration version ${match[1]}: ${other} and ${name}`);
    seen.set(match[1], name);
    // Normalize line endings so a Windows checkout (CRLF) and Linux (LF) hash the same file identically.
    const sql = (await readFile(join(dir, name), 'utf8')).replaceAll('\r\n', '\n');
    files.push({ version: match[1], name, sql, sha256: createHash('sha256').update(sql).digest('hex') });
  }
  return files;
}

// The shared-database variants (#2284): `<variantsDir>/<migration file name>` holds the SQL that runs in place of that
// migration when the database is shared. Applied migration files cannot be edited (the ledger holds their hash), so a
// migration whose effect reaches beyond Ludy's own roles and schemas gets a variant instead; the ledger records the
// original's hash either way. A missing directory means no variant. A variant needs its migration, and a migration
// whose indexes build outside a transaction cannot have one.
export interface SharedVariant {
  sql: string;
  sha256: string;
}

export async function readSharedVariants(dir: string, files: readonly MigrationFile[]): Promise<Map<string, SharedVariant>> {
  const names = await readdir(dir).catch((error: { code?: string }) => {
    if (error?.code === 'ENOENT') return [] as string[];
    throw error;
  });
  const byName = new Map(files.map((f) => [f.name, f]));
  const variants = new Map<string, SharedVariant>();
  for (const name of names.filter((n) => n.endsWith('.sql')).sort()) {
    const original = byName.get(name);
    if (!original) throw new Error(`shared-database variant ${name} has no migration of that name`);
    if (concurrentIndexes(name, original.sql) !== null) throw new Error(`shared-database variant ${name}: a migration that builds indexes concurrently cannot have one`);
    // Only a migration that changes the whole database may have one: a variant of any other could differ from it in what the
    // invariant suite (which runs the originals) checks, such as row-level security.
    if (!DATABASE_WIDE_MIGRATIONS.has(name)) throw new Error(`shared-database variant ${name}: only a migration that changes state for the whole database may have one (DATABASE_WIDE_MIGRATIONS)`);
    const sql = (await readFile(join(dir, name), 'utf8')).replaceAll('\r\n', '\n');
    variants.set(name, { sql, sha256: createHash('sha256').update(sql).digest('hex') });
  }
  return variants;
}

// The mode the database was last migrated in, for the SQL that behaves differently in a shared database (the DDL watch's
// event function reads it). Written after the pipeline session is marked, so creating the table is not DDL outside the
// pipeline.
async function recordDeploymentMode(client: pg.ClientBase, shared: boolean, allowSwitch: boolean, log: (message: string) => void): Promise<void> {
  const meta = await resolveMetaSchema(client);
  await client.query(`CREATE TABLE IF NOT EXISTS ${meta}.deployment (
    key text PRIMARY KEY,
    value text NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
  )`);
  // The mode the database was last migrated in. A database with a ledger and no mode is an owned one that predates the mode.
  const recorded = (await client.query<{ value: string }>(`SELECT value FROM ${meta}.deployment WHERE key = 'shared_database'`)).rows[0]?.value ?? null;
  const known = recorded ?? ((await client.query(`SELECT 1 FROM ${meta}.schema_migrations LIMIT 1`)).rowCount ? 'false' : null);
  const wanted = shared ? 'true' : 'false';
  if (known !== null && known !== wanted) {
    if (!allowSwitch) {
      throw new Error(
        `this database was migrated in ${known === 'true' ? 'shared' : 'owned'}-database mode and LUDY_SHARED_DATABASE asks for ${shared ? 'shared' : 'owned'}: ` +
          'the mode is locked to the database because the two differ in the guards they keep (docs/runbooks/shared-database.md, "Switching modes"); set LUDY_SHARED_DATABASE_SWITCH=true for a run that changes it on purpose',
      );
    }
    log(`switching the database from ${known === 'true' ? 'shared' : 'owned'} to ${shared ? 'shared' : 'owned'}-database mode (LUDY_SHARED_DATABASE_SWITCH)`);
  }
  await client.query(
    `INSERT INTO ${meta}.deployment (key, value) VALUES ('shared_database', $1)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now() WHERE ${meta}.deployment.value IS DISTINCT FROM excluded.value`,
    [shared ? 'true' : 'false'],
  );
}

// Roles that hold a privilege on an object of a `ludy_*` or `crove_*` schema although they are not Ludy's: not in
// LUDY_ROLES, not the object's owner, not the role running the check, not a superuser (which needs no grant), not a
// built-in `pg_*` role, and not PUBLIC (a function's PUBLIC EXECUTE is the runner's own revoke; vendored jobs keeps
// its default). Explicit entries only: that is where another system's default privileges land. One row per (schema, role).
const FOREIGN_PRIVILEGES_SQL = `
  WITH ludy_ns AS (SELECT n.oid, n.nspname, n.nspowner AS owner FROM pg_catalog.pg_namespace n WHERE n.nspname LIKE 'ludy\\_%' OR n.nspname LIKE 'crove\\_%'),
  acls AS (
    SELECT n.nspname AS schema, a.grantee, n.owner FROM ludy_ns n
      JOIN pg_catalog.pg_namespace s ON s.oid = n.oid, LATERAL pg_catalog.aclexplode(s.nspacl) a
    UNION ALL
    SELECT n.nspname, a.grantee, c.relowner FROM pg_catalog.pg_class c
      JOIN ludy_ns n ON n.oid = c.relnamespace, LATERAL pg_catalog.aclexplode(c.relacl) a
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    UNION ALL
    SELECT n.nspname, a.grantee, p.proowner FROM pg_catalog.pg_proc p
      JOIN ludy_ns n ON n.oid = p.pronamespace, LATERAL pg_catalog.aclexplode(p.proacl) a
  )
  SELECT DISTINCT x.schema, r.rolname::text AS role FROM acls x
  JOIN pg_catalog.pg_roles r ON r.oid = x.grantee
  WHERE x.grantee <> x.owner AND r.rolname <> ALL ($1::text[]) AND r.rolname NOT LIKE 'pg\\_%'
    AND r.rolname <> current_user AND NOT r.rolsuper
  ORDER BY 1, 2`;

async function foreignPrivileges(client: pg.ClientBase, contracted?: boolean): Promise<Array<{ schema: string; role: string }>> {
  const stage7Done = contracted ?? (await isDatabaseStage7Contracted(client));
  const trustedRoles = stage7Done ? CANONICAL_LUDY_ROLES : LUDY_ROLES;
  const { rows } = await client.query<{ schema: string; role: string }>(FOREIGN_PRIVILEGES_SQL, [trustedRoles]);
  return rows;
}

// Shared database (#2284): the roles of the host that can read and write every org's data whatever row-level security says, or
// can make themselves able to. Ludy cannot stop them; the run reports them so the owner knows who they are (the runbook says
// so too). Not a violation: a Supabase project's own admin roles are among them.
// An SQL identifier for a message that shows a statement to run.
function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export async function sharedPrivilegedRoles(client: pg.ClientBase): Promise<Array<{ role: string; why: string }>> {
  const { rows } = await client.query<{ role: string; why: string }>(
    `SELECT r.rolname::text AS role,
            pg_catalog.concat_ws(', ',
              CASE WHEN r.rolsuper THEN 'superuser' END,
              CASE WHEN r.rolbypassrls THEN 'BYPASSRLS' END,
              CASE WHEN pg_catalog.pg_has_role(r.oid, 'pg_read_all_data', 'MEMBER') THEN 'pg_read_all_data' END,
              CASE WHEN pg_catalog.pg_has_role(r.oid, 'pg_write_all_data', 'MEMBER') THEN 'pg_write_all_data' END,
              CASE WHEN r.rolcreaterole THEN 'CREATEROLE' END) AS why
     FROM pg_catalog.pg_roles r
     WHERE r.rolname <> ALL ($1::text[]) AND r.rolname NOT LIKE 'pg\\_%'
       AND (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole
            OR pg_catalog.pg_has_role(r.oid, 'pg_read_all_data', 'MEMBER') OR pg_catalog.pg_has_role(r.oid, 'pg_write_all_data', 'MEMBER'))
     ORDER BY 1`,
    [LUDY_ROLES],
  );
  return rows;
}

// Shared database (#2284): takes back, from every role that is not Ludy's, what another system's default privileges
// granted on Ludy's objects (Supabase grants each new table, sequence and function of its admin roles to anon,
// authenticated and service_role), so a foreign role can read none of Ludy's data and run none of its functions. Only
// Ludy's own schemas are touched; nothing of the other system's.
async function isolateFromForeignRoles(client: pg.ClientBase, log: (message: string) => void): Promise<void> {
  for (const { schema, role } of await foreignPrivileges(client)) {
    const { rows } = await client.query<{ sql: string }>(
      `SELECT pg_catalog.format(
         'REVOKE ALL ON ALL TABLES IN SCHEMA %1$I FROM %2$I; REVOKE ALL ON ALL SEQUENCES IN SCHEMA %1$I FROM %2$I; ' ||
         'REVOKE ALL ON ALL ROUTINES IN SCHEMA %1$I FROM %2$I; REVOKE ALL ON SCHEMA %1$I FROM %2$I', $1::text, $2::text) AS sql`,
      [schema, role],
    );
    const sql = rows[0]?.sql;
    if (sql) await client.query(sql);
    log(`took back ${role}'s privileges on the objects of ${schema}`);
  }
}

export async function migrate(options: MigrateOptions): Promise<string[]> {
  const log = options.log ?? (() => {});
  const files = await readMigrations(options.dir);
  if (options.sharedDatabase === undefined) rejectLegacySharedDatabaseEnv('CROVE_SHARED_DATABASE', 'LUDY_SHARED_DATABASE');
  const shared = options.sharedDatabase ?? sharedDatabaseSetting(trimmedEnv('LUDY_SHARED_DATABASE'));
  const variantsDir = options.sharedVariantsDir ?? join(dirname(options.dir), 'shared-variants');
  // Read in both modes: a ledger hash of a database-wide migration may be the original's or its variant's.
  const variants = await readSharedVariants(variantsDir, files);
  if (shared) log('shared-database mode: effects are limited to ludy_* and crove_* roles and schemas');
  const client = new pg.Client({ connectionString: options.adminUrl, application_name: 'ludy-migrate' });
  await client.connect();
  const applied: string[] = [];
  try {
    await takeMigrateLock(client, { log, maxWaitMs: options.lockWaitMs });
    // Resolve the ledger schema before creating anything: a pre-cutover database uses crove_meta, a cut-over or
    // migrated database uses ludy_meta.
    let meta = await resolveMetaSchema(client);
    // Once they exist, these statements change nothing, so the DDL watch has nothing to record before the mark below.
    await client.query(`
      CREATE SCHEMA IF NOT EXISTS ${meta};
      CREATE TABLE IF NOT EXISTS ${meta}.schema_migrations (
        version text PRIMARY KEY,
        name text NOT NULL,
        sha256 text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE TABLE IF NOT EXISTS ${meta}.pipeline_session (
        pid integer NOT NULL,
        backend_start timestamptz NOT NULL,
        step text NOT NULL,
        marked_at timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (pid, backend_start)
      );`);
    await markPipelineSession(client, 'migrate');
    if (options.allowModeSwitch === undefined) {
      rejectLegacySharedDatabaseEnv('CROVE_SHARED_DATABASE_SWITCH', 'LUDY_SHARED_DATABASE_SWITCH');
    }
    const modeSwitch = trimmedEnv('LUDY_SHARED_DATABASE_SWITCH');
    await recordDeploymentMode(client, shared, options.allowModeSwitch ?? modeSwitch === 'true', log);
    const { rows } = await client.query<{ version: string; name: string; sha256: string }>(
      `SELECT version, name, sha256 FROM ${meta}.schema_migrations`,
    );
    const ledger = new Map(rows.map((r) => [r.version, { name: r.name, sha256: r.sha256 }]));
    for (const file of files) {
      const known = ledger.get(file.version);
      const variantOf = variants.get(file.name);
      if (known !== undefined) {
        if (known.sha256 !== file.sha256 && known.sha256 !== variantOf?.sha256) {
          throw new Error(`migration ${file.name} was edited after it was applied; add a new migration instead`);
        }
        if (known.name !== file.name) {
          throw new Error(
            `migration ledger mismatch for version ${file.version}: recorded as ${known.name} but repository has ${file.name}`,
          );
        }
        continue;
      }
      const indexes = concurrentIndexes(file.name, file.sql);
      if (indexes !== null) {
        log(`applying ${file.name} (index builds outside a transaction)`);
        await applyConcurrentIndexes(client, file.name, indexes, log);
        // Recorded only once every index is built and valid: a run that failed halfway records nothing, and the next
        // run builds what is missing (IF NOT EXISTS) after dropping what a failed build left INVALID.
        meta = await resolveMetaSchema(client);
        await client.query(`INSERT INTO ${meta}.schema_migrations (version, name, sha256) VALUES ($1, $2, $3)`, [
          file.version,
          file.name,
          file.sha256,
        ]);
        applied.push(file.name);
        continue;
      }
      const variant = shared ? variantOf : undefined;
      if (shared && variant === undefined && DATABASE_WIDE_MIGRATIONS.has(file.name)) {
        throw new Error(`shared database: ${file.name} changes state for the whole database and has no shared-database variant (looked in ${variantsDir}); refusing to apply it`);
      }
      log(variant === undefined ? `applying ${file.name}` : `applying ${file.name} (shared-database variant)`);
      const isClusterCutoverMigration =
        file.name === CORE_CUTOVER_MIGRATION || file.name.endsWith('_ludy_kernel_contract_crove_roles_and_gucs.sql');
      const maxAttempts = isClusterCutoverMigration ? 3 : 1;
      for (let attempt = 1; ; attempt++) {
        let coreCutoverState: CoreCutoverClusterState = 'uncontracted';
        await client.query('BEGIN');
        try {
          if (file.name === CORE_CUTOVER_MIGRATION) {
            await lockClusterStage7Role(client, { requireLock: true, lockWaitMs: options.lockWaitMs });
            coreCutoverState = await readCoreCutoverClusterState(client);
            if (coreCutoverState === 'wiped-marker') {
              throw new Error(
                'stage 7 replay guard failed: canonical ludy_* roles and expired crove_* login role(s) already exist on this cluster without the Stage 7 marker on crove_tenant; refusing to re-grant crove_* -> ludy_* memberships (restore COMMENT ON ROLE "crove_tenant" IS \'ludy:stage7-contracted\' if Stage 7 already completed)',
              );
            }
          } else if (file.name.endsWith('_ludy_kernel_contract_crove_roles_and_gucs.sql')) {
            await lockClusterStage7Role(client, { lockWaitMs: options.lockWaitMs });
            await revokeDelegatedLegacyObjectGrants(client, shared);
          }
          await client.query(variant?.sql ?? file.sql);
          if (!shared && file.name.endsWith('_ludy_kernel_contract_crove_roles_and_gucs.sql')) {
            await revokeLegacyAuthReaderGrants(client);
          }
        if (!shared && file.name === '20261015120000_crove_kernel_revoke_temp.sql') {
          // Immutable 20261015120000 predates ADR-0054's ludy_* roles (its filter is NOT LIKE 'crove\_%'), so on a
          // cluster where ludy_* roles already exist it grants them TEMPORARY before revoking PUBLIC. Take TEMPORARY
          // back from ludy_* roles in the same transaction when this runner is superuser or database owner.
          await client.query(`DO $$ DECLARE r record; BEGIN
            IF (SELECT rolsuper FROM pg_catalog.pg_roles WHERE rolname = current_user)
               OR pg_catalog.pg_has_role(
                    current_user,
                    (SELECT datdba FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database()),
                    'USAGE') THEN
              FOR r IN
                SELECT rolname FROM pg_catalog.pg_roles
                WHERE rolname LIKE 'ludy\\_%' AND rolname <> current_user AND NOT rolsuper
              LOOP
                EXECUTE pg_catalog.format('REVOKE TEMPORARY ON DATABASE %I FROM %I', pg_catalog.current_database(), r.rolname);
              END LOOP;
            END IF;
          END $$;`);
        }
        if (file.name === CORE_CUTOVER_MIGRATION && coreCutoverState === 'contracted') {
          // Immutable 20270315090000 grants cluster-wide transitional ludy_* memberships to legacy crove_* roles.
          // Once Stage 7 contraction is already active on the cluster, revoke those transitional grants before COMMIT
          // so replaying 20270315090000 for a new database never re-exposes legacy roles on existing databases (while
          // leaving uncontracted clusters untouched until Stage 7 itself commits).
          await client.query(`DO $$
            DECLARE
              r record;
              v_is_super boolean;
              v_legacy_roles constant text[] := ARRAY[
                'crove_tenant', 'crove_app', 'crove_worker', 'crove_prober', 'crove_reporter',
                'crove_auth_reader', 'crove_definer_tenant', 'crove_definer_einvoice', 'crove_definer_system'
              ];
              v_ludy_roles constant text[] := ARRAY[
                'ludy_tenant', 'ludy_app', 'ludy_worker', 'ludy_prober', 'ludy_reporter',
                'ludy_auth_reader', 'ludy_definer_tenant', 'ludy_definer_einvoice', 'ludy_definer_system'
              ];
            BEGIN
              SELECT COALESCE(ro.rolsuper, false) INTO v_is_super
              FROM pg_catalog.pg_roles ro WHERE ro.rolname = current_user;
              v_is_super := COALESCE(v_is_super, false);
              FOR r IN
                SELECT tgt.rolname AS target_role, mem.rolname AS member_role, gr.rolname AS grantor_role
                FROM pg_catalog.pg_auth_members am
                JOIN pg_catalog.pg_roles tgt ON tgt.oid = am.roleid
                JOIN pg_catalog.pg_roles mem ON mem.oid = am.member
                JOIN pg_catalog.pg_roles gr ON gr.oid = am.grantor
                WHERE mem.rolname = ANY (v_legacy_roles)
                  AND tgt.rolname = ANY (v_ludy_roles)
                  AND (v_is_super OR gr.rolname = current_user)
                ORDER BY tgt.rolname, mem.rolname, gr.rolname
              LOOP
                EXECUTE pg_catalog.format('REVOKE %I FROM %I GRANTED BY %I', r.target_role, r.member_role, r.grantor_role);
              END LOOP;
              IF EXISTS (
                SELECT 1
                FROM pg_catalog.pg_auth_members am
                JOIN pg_catalog.pg_roles tgt ON tgt.oid = am.roleid
                JOIN pg_catalog.pg_roles mem ON mem.oid = am.member
                WHERE mem.rolname = ANY (v_legacy_roles)
                  AND tgt.rolname = ANY (v_ludy_roles)
              ) THEN
                RAISE EXCEPTION 'stage 7 replay guard failed: legacy crove_* role still holds ludy_* membership before COMMIT';
              END IF;
            END $$;`);
        }
        // Re-resolve after running the migration so the #3970 schema rename writes its own ledger row into ludy_meta.
        meta = await resolveMetaSchema(client);
        // A variant's own hash is what the ledger records, so a database-wide migration that ran in shared mode shows it.
        await client.query(`INSERT INTO ${meta}.schema_migrations (version, name, sha256) VALUES ($1, $2, $3)`, [
          file.version,
          file.name,
          variant?.sha256 ?? file.sha256,
        ]);
          await client.query('COMMIT');
          break;
        } catch (error) {
          await client.query('ROLLBACK');
          if (attempt < maxAttempts && isConcurrentCatalogUpdateError(error)) {
            continue;
          }
          throw new Error(`migration ${file.name} failed: ${(error as Error).message}`, { cause: error });
        }
      }
      applied.push(file.name);
    }
    meta = await resolveMetaSchema(client);
    // Let the app roles read the ledger for /readyz (after cutover crove_tenant inherits ludy_tenant).
    const tenantRole = meta === 'ludy_meta' ? 'ludy_tenant' : 'crove_tenant';
    await client.query(`DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${tenantRole}') THEN
        GRANT USAGE ON SCHEMA ${meta} TO ${tenantRole};
        GRANT SELECT ON ${meta}.schema_migrations TO ${tenantRole};
      END IF;
    END $$;`);
    // PostgreSQL grants EXECUTE to PUBLIC on every new function. Module schemas only expose what a
    // migration grants explicitly, so a definer function added later without a REVOKE stays closed.
    await client.query(`DO $$ DECLARE s text; BEGIN
      FOR s IN SELECT nspname FROM pg_namespace WHERE (nspname LIKE 'ludy\\_%' OR nspname LIKE 'crove\\_%') AND nspname NOT IN ('ludy_meta', 'ludy_jobs', 'crove_meta', 'crove_jobs') LOOP
        EXECUTE format('REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA %I FROM PUBLIC', s);
      END LOOP;
    END $$;`);
    // Shared database: the other systems' default privileges (Supabase grants every new object of its admin roles to its API
    // roles) reach Ludy's new objects, so each run takes them back from every role that is not Ludy's own.
    if (shared) {
      await isolateFromForeignRoles(client, log);
      const privileged = await sharedPrivilegedRoles(client);
      if (privileged.length > 0) {
        log(`warning: these roles of the host can read and write the data of every org whatever row-level security says: ${privileged.map((p) => `${p.role} (${p.why})`).join('; ')}`);
      }
    }
    // Fails the run (and so the deploy) when a function or a privilege reopens the pg_temp hijack. The
    // files are already committed, so a function fix is a new forward migration; each item names its fix.
    const violations = await hardeningViolations(client, { shared });
    if (violations.length > 0) {
      throw new Error(`database hardening check failed (External-tenant gate T17):\n  - ${violations.join('\n  - ')}`);
    }
    const contextTokenKey = options.contextTokenKey === undefined
      ? trimmedEnv('LUDY_CONTEXT_TOKEN_KEY')
      : options.contextTokenKey;
    if (contextTokenKey?.trim()) await installContextTokenKey(client, contextTokenKey, log);
  } finally {
    // A run that failed halfway still leaves the tables it committed: the other system's default grants must not stay on them.
    if (shared) await isolateFromForeignRoles(client, log).catch(() => {});
    await unmarkPipelineSession(client).catch(() => {});
    await client.query("SELECT pg_advisory_unlock(hashtext('ludy_migrate'))").catch(() => {});
    await client.end();
  }
  return applied;
}

export interface MigrateLockOptions {
  log?: (message: string) => void;
  // Fails after this long; unset waits as long as it takes.
  maxWaitMs?: number | undefined;
  pollMs?: number;
  // How often a wait is logged again.
  logEveryMs?: number;
}

// Takes the session-level lock that keeps two runs apart. Polled rather than waited for (#1791): a session that waits in
// pg_advisory_lock holds a snapshot all the while, and a concurrent index build of the run that holds the lock waits for
// every older snapshot, so the two would deadlock. A wait is logged with the sessions holding the lock (#1803).
export async function takeMigrateLock(client: pg.ClientBase, options: MigrateLockOptions = {}): Promise<void> {
  const { log = () => {}, maxWaitMs, pollMs = 1000, logEveryMs = 30_000 } = options;
  const started = Date.now();
  let loggedAt: number | undefined;
  for (;;) {
    const { rows: lock } = await client.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtext('ludy_migrate')) AS ok");
    if (lock[0]?.ok) {
      if (loggedAt !== undefined) log(`took the migration lock after ${Math.round((Date.now() - started) / 1000)}s`);
      return;
    }
    const waited = Date.now() - started;
    if (maxWaitMs !== undefined && waited >= maxWaitMs) {
      throw new Error(`another run has held the migration lock for longer than ${Math.round(maxWaitMs / 1000)}s (${await lockHolders(client)}); try again once it ends`);
    }
    if (loggedAt === undefined || Date.now() - loggedAt >= logEveryMs) {
      log(`waiting for the migration lock, held by ${await lockHolders(client)} (waited ${Math.round(waited / 1000)}s)`);
      loggedAt = Date.now();
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

// The sessions holding the migration lock, as `pid 123 (ludy-migrate, active)`, for the log.
async function lockHolders(client: pg.ClientBase): Promise<string> {
  try {
    const { rows } = await client.query<{ holder: string }>(
      `SELECT format('pid %s (%s, %s)', l.pid, coalesce(nullif(a.application_name, ''), 'no application name'), coalesce(a.state, 'state hidden')) AS holder
       FROM pg_catalog.pg_locks l LEFT JOIN pg_catalog.pg_stat_activity a ON a.pid = l.pid
       WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1
         AND l.database = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())
         AND l.classid::bigint = (hashtext('ludy_migrate')::bigint >> 32) & 4294967295
         AND l.objid::bigint = hashtext('ludy_migrate')::bigint & 4294967295`,
    );
    return rows.length > 0 ? rows.map((r) => r.holder).join(', ') : 'a session that just let it go';
  } catch {
    return 'another session';
  }
}

// A migration that builds indexes without blocking writes (#1791). CREATE INDEX holds a SHARE lock on the table for the
// whole build, so every write to a hot table (audit_event, the outbox) waits; CREATE INDEX CONCURRENTLY does not, but
// it cannot run in a transaction. A file whose leading comment lines include CONCURRENT_INDEX_MARKER is applied outside
// one, and may hold nothing but `CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS <name> ON <schema>.<table> ...;`
// statements, one per index, with no comment, dollar quote, quoted identifier or backslash among them: a file applied
// statement by statement must not do anything that would leave the database half changed. For the same reason an index
// uses a built-in access method, names nothing of a schema other than pg_catalog, and depends on nothing outside it on
// a probe build in a transaction rolled back first (INDEX_USER_CODE), so no user code runs during a build (#1803). The migration lint checks the same shape (tools/ci/migration-lint.mjs). Each build first drops an
// INVALID index of the same name, which an earlier build left when it failed (a unique violation, a cancel), and drops
// what it leaves INVALID itself when it fails; an index already there under the name must have the definition the
// statement asks for, or IF NOT EXISTS would keep another index in its place (#1803).
export const CONCURRENT_INDEX_MARKER = '-- crove:concurrent-index';
const LUDY_CONCURRENT_INDEX_MARKER = '-- ludy:concurrent-index';

export interface ConcurrentIndex {
  sql: string;
  schema: string;
  name: string;
  table: string;
  unique: boolean;
  // What follows the table: [USING method] (columns) [INCLUDE (columns)] [WHERE predicate].
  definition: string;
}

const CONCURRENT_INDEX =
  /^CREATE\s+(UNIQUE\s+)?INDEX\s+CONCURRENTLY\s+IF\s+NOT\s+EXISTS\s+([a-z_][a-z0-9_]*)\s+ON\s+([a-z_][a-z0-9_]*)\.([a-z_][a-z0-9_]*)\s*((?:USING\s+([a-z_]+)\s*)?\(.*\)(?:\s+INCLUDE\s*\(.*\))?(?:\s+WHERE\s+.*)?)$/is;

// The access methods PostgreSQL ships; an index may use no other (#1803).
export const BUILT_IN_INDEX_METHODS: readonly string[] = ['btree', 'hash', 'gist', 'spgist', 'gin', 'brin'];

// A schema-qualified name outside pg_catalog in an index's columns, expression or predicate: a function, a type in a
// cast, an operator class, an operator or a collation of a schema, or null when there is none (#1803). A marked file
// runs outside a transaction, so user code an index build calls could leave changes nothing rolls back. Unqualified
// names are left: the builds run with search_path pinned to pg_catalog, pg_temp, PostgreSQL never looks up functions,
// operators or operator classes in pg_temp, and the runner refuses to build while the session has temporary types.
export function qualifiedOutsideCatalog(definition: string): string | null {
  const code = definition.replace(/'(?:[^']|'')*'/g, "''");
  // The name after the dot is only looked at, not consumed, so `pg_catalog.text::public.t` reaches public too.
  // A whole word as PostgreSQL reads one, where every character beyond ASCII is an identifier character (as in the
  // lint's tokenizer): `äpg_catalog.f` and `€pg_catalog.f` name the schemas äpg_catalog and €pg_catalog.
  for (const match of code.matchAll(/(?<![a-z0-9_$\u0080-￿])([a-z_\u0080-￿][a-z0-9_$\u0080-￿]*)\s*\.(?=\s*([^\s(),:]*))/gi)) {
    if ((match[1] ?? '').toLowerCase() !== 'pg_catalog') return `${match[1]}.${match[2]}`;
  }
  return null;
}

// The index builds of a marked file, or null for an ordinary (transactional) file. Throws on a marked file that holds
// anything else.
export function concurrentIndexes(name: string, sql: string): ConcurrentIndex[] | null {
  const lines = sql.split('\n');
  let first = 0;
  let marked = false;
  for (; first < lines.length; first++) {
    const line = (lines[first] ?? '').trim();
    if (line === '') continue;
    if (!line.startsWith('--')) break;
    if (line === CONCURRENT_INDEX_MARKER || line === LUDY_CONCURRENT_INDEX_MARKER) marked = true;
  }
  if (!marked) return null;
  const refuse = (why: string) => new Error(`migration ${name} is marked ${CONCURRENT_INDEX_MARKER} but ${why}`);
  const body = lines.slice(first).join('\n');
  if (/--|\/\*|\$|\\|"/.test(body)) throw refuse('holds a comment, dollar quote, quoted identifier or backslash after its first statement');
  const statements = body.split(';').map((s) => s.trim()).filter((s) => s !== '');
  if (statements.length === 0) throw refuse('builds no index');
  return statements.map((statement) => {
    const match = CONCURRENT_INDEX.exec(statement);
    // A semicolon inside a string would split a statement in two; an odd count of quotes shows it.
    if (!match || (statement.match(/'/g)?.length ?? 0) % 2 !== 0) {
      throw refuse(`holds a statement other than CREATE [UNIQUE] INDEX CONCURRENTLY IF NOT EXISTS <name> ON <schema>.<table>: ${statement.slice(0, 80)}`);
    }
    // Unquoted names fold to lower case, as PostgreSQL folds them. One longer than 63 bytes it would cut short, and the
    // index built under the shorter name would never be found.
    const [name, schema, table] = [match[2], match[3], match[4]].map((part) => (part ?? '').toLowerCase());
    const long = [name, schema, table].find((part) => Buffer.byteLength(part ?? '') > 63);
    if (long !== undefined) throw refuse(`names ${long}, longer than the 63 bytes PostgreSQL keeps of a name`);
    const method = match[6]?.toLowerCase();
    if (method !== undefined && !BUILT_IN_INDEX_METHODS.includes(method)) {
      throw refuse(`builds ${name} with the access method ${method}, which PostgreSQL does not ship (${BUILT_IN_INDEX_METHODS.join(', ')})`);
    }
    const definition = (match[5] ?? '').trim();
    const qualified = qualifiedOutsideCatalog(definition);
    if (qualified !== null) {
      throw refuse(`builds ${name} with ${qualified}, a name of a schema other than pg_catalog: no user function, type, operator class or operator in an index built outside a transaction`);
    }
    return { sql: statement, name: name ?? '', schema: schema ?? '', table: table ?? '', unique: match[1] !== undefined, definition };
  });
}

// The index named `schema.name`: whether it is valid and ready, and its table; null when there is no such index.
async function indexState(client: pg.ClientBase, index: ConcurrentIndex): Promise<{ valid: boolean; schema: string; table: string; indexdef: string } | null> {
  const { rows } = await client.query<{ valid: boolean; schema: string; table: string; indexdef: string }>(
    `SELECT i.indisvalid AND i.indisready AS valid, tn.nspname AS schema, t.relname AS table, pg_catalog.pg_get_indexdef(c.oid) AS indexdef
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     JOIN pg_catalog.pg_index i ON i.indexrelid = c.oid
     JOIN pg_catalog.pg_class t ON t.oid = i.indrelid
     JOIN pg_catalog.pg_namespace tn ON tn.oid = t.relnamespace
     WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('i', 'I')`,
    [index.schema, index.name],
  );
  return rows[0] ?? null;
}

// Builds the indexes of a marked file, one statement at a time and outside any transaction (the client must not be in
// one). Throws when a build fails, after dropping the INVALID index it left, or when the index it names ends up missing,
// invalid or on another table (IF NOT EXISTS also skips when another relation has the name).
export async function applyConcurrentIndexes(
  client: pg.ClientBase,
  file: string,
  indexes: ConcurrentIndex[],
  log: (message: string) => void = () => {},
): Promise<void> {
  // For the builds, the session runs with the pinned search_path (an index expression or predicate resolves no name
  // through the caller's schemas) and no statement or lock timeout: a build waits out every older transaction, and a
  // timeout a hosting provider sets on the role would cancel it on every run. Restored afterwards.
  const { rows: before } = await client.query<{ path: string; statement: string; lock: string }>(
    "SELECT current_setting('search_path') AS path, current_setting('statement_timeout') AS statement, current_setting('lock_timeout') AS lock",
  );
  await client.query("SELECT set_config('search_path', 'pg_catalog, pg_temp', false), set_config('statement_timeout', '0', false), set_config('lock_timeout', '0', false)");
  let buildError: unknown;
  try {
    for (const index of indexes) await buildConcurrentIndex(client, file, index, log);
  } catch (error) {
    buildError = error ?? new Error(`migration ${file}: an index build failed`);
  }
  let restoreError: unknown;
  try {
    await client.query('SELECT set_config($1, $2, false), set_config($3, $4, false), set_config($5, $6, false)', [
      'search_path',
      before[0]?.path ?? '"$user", public',
      'statement_timeout',
      before[0]?.statement ?? '0',
      'lock_timeout',
      before[0]?.lock ?? '0',
    ]);
  } catch (error) {
    restoreError = error;
  }
  // After a failed build the build's error is the one to report. After a good one, the later files must not run with
  // the pinned search_path and no timeouts, so the run stops.
  if (buildError !== undefined) throw buildError;
  if (restoreError !== undefined) {
    throw new Error(`migration ${file}: could not restore the session's settings after the index builds: ${(restoreError as Error).message}`, { cause: restoreError });
  }
}

async function buildConcurrentIndex(client: pg.ClientBase, file: string, index: ConcurrentIndex, log: (message: string) => void): Promise<void> {
  const qualified = `${client.escapeIdentifier(index.schema)}.${client.escapeIdentifier(index.name)}`;
  // Only an INVALID index of this name on this table is a failed build's leftover; one on another table is someone
  // else's index, and is never dropped here.
  const dropInvalid = async () => {
    const state = await indexState(client, index);
    if (state === null || state.valid) return;
    if (state.schema !== index.schema || state.table !== index.table) {
      throw new Error(`migration ${file}: ${index.schema}.${index.name} is an INVALID index on ${state.schema}.${state.table}, not on ${index.schema}.${index.table}; drop or rename it by hand`);
    }
    log(`dropping the INVALID index ${index.schema}.${index.name} a failed build left`);
    await client.query(`DROP INDEX CONCURRENTLY IF EXISTS ${qualified}`);
  };
  // CREATE INDEX CONCURRENTLY cannot build on a partitioned table: its index is built per partition and attached.
  const { rows: target } = await client.query<{ kind: string }>(
    `SELECT c.relkind::text AS kind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = $2`,
    [index.schema, index.table],
  );
  if (target[0]?.kind === 'p') {
    throw new Error(`migration ${file}: ${index.schema}.${index.table} is partitioned, where an index cannot be built concurrently; build it on each partition`);
  }
  // With the pinned search_path an unqualified type is looked up in pg_temp after pg_catalog, so a temporary type of
  // this session could stand in for one the expression names (#1803).
  const { rows: temp } = await client.query<{ found: boolean }>(
    'SELECT EXISTS (SELECT 1 FROM pg_catalog.pg_type WHERE typnamespace = pg_catalog.pg_my_temp_schema()) AS found',
  );
  if (temp[0]?.found) throw new Error(`migration ${file}: this session has temporary types, which an index expression could resolve to; run it in a new session`);
  // The definition the statement asks for, as PostgreSQL prints it (#1803), taken before the build so that an index
  // already there under the name, which IF NOT EXISTS keeps, can be compared with it.
  const wanted = await intendedDefinition(client, file, index);
  await dropInvalid();
  try {
    await client.query(index.sql);
  } catch (error) {
    await dropInvalid().catch(() => {});
    throw new Error(`migration ${file} failed building ${index.schema}.${index.name}: ${(error as Error).message}`, { cause: error });
  }
  const built = await indexState(client, index);
  if (built === null || !built.valid || built.schema !== index.schema || built.table !== index.table) {
    throw new Error(
      `migration ${file}: ${index.schema}.${index.name} is not a valid index on ${index.schema}.${index.table} after the build` +
        (built === null ? ' (another relation may have the name)' : ''),
    );
  }
  const actual = definitionOf(built.indexdef);
  if (actual !== wanted) {
    throw new Error(
      `migration ${file}: an index ${index.schema}.${index.name} already exists with another definition, so IF NOT EXISTS kept it: ${actual} instead of ${wanted}; drop or rename it by hand`,
    );
  }
}

// `[UNIQUE ]USING method (columns) ...` of a pg_get_indexdef: what follows the name and the table, which the caller
// already compared, and whether it is unique.
function definitionOf(indexdef: string): string {
  const match = /^CREATE (UNIQUE )?INDEX \S+ ON \S+ (USING .*)$/s.exec(indexdef);
  return match ? `${match[1] ?? ''}${match[2]}` : indexdef;
}

// What an index depends on outside pg_catalog, which the build would call (#1803): a function (a cast's function too,
// which PostgreSQL finds by the types, not by a name in the statement), an operator, an operator class, a collation or
// a type; and a column of a range, multirange or composite type (through a domain too) outside pg_catalog, whose
// comparisons call that type's own functions (a range's subtype_diff).
const INDEX_USER_CODE = `
  SELECT pg_catalog.pg_describe_object(d.refclassid, d.refobjid, 0) AS what
  FROM pg_catalog.pg_depend d
  WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = $1::pg_catalog.regclass
    AND CASE d.refclassid
      WHEN 'pg_catalog.pg_proc'::pg_catalog.regclass THEN (SELECT pronamespace FROM pg_catalog.pg_proc WHERE oid = d.refobjid)
      WHEN 'pg_catalog.pg_operator'::pg_catalog.regclass THEN (SELECT oprnamespace FROM pg_catalog.pg_operator WHERE oid = d.refobjid)
      WHEN 'pg_catalog.pg_opclass'::pg_catalog.regclass THEN (SELECT opcnamespace FROM pg_catalog.pg_opclass WHERE oid = d.refobjid)
      WHEN 'pg_catalog.pg_collation'::pg_catalog.regclass THEN (SELECT collnamespace FROM pg_catalog.pg_collation WHERE oid = d.refobjid)
      WHEN 'pg_catalog.pg_type'::pg_catalog.regclass THEN (SELECT typnamespace FROM pg_catalog.pg_type WHERE oid = d.refobjid)
    END <> 'pg_catalog'::pg_catalog.regnamespace
  UNION ALL
  SELECT pg_catalog.format('column %s of type %s', a.attname, pg_catalog.format_type(a.atttypid, a.atttypmod))
  FROM pg_catalog.pg_depend d
  JOIN pg_catalog.pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
  JOIN pg_catalog.pg_type t ON t.oid = a.atttypid
  JOIN pg_catalog.pg_type b ON b.oid = CASE WHEN t.typtype = 'd' THEN t.typbasetype ELSE t.oid END
  WHERE d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.objid = $1::pg_catalog.regclass
    AND d.refclassid = 'pg_catalog.pg_class'::pg_catalog.regclass AND d.refobjsubid > 0
    AND b.typtype IN ('r', 'm', 'c') AND b.typnamespace <> 'pg_catalog'::pg_catalog.regnamespace`;

// The definition PostgreSQL prints for the statement's index, built on an empty copy of the table's columns in a
// transaction that is rolled back: a plain build on no rows, which leaves nothing behind and locks the table only
// against DDL while it runs. Throws when the index would call user code (INDEX_USER_CODE), before the real build does.
async function intendedDefinition(client: pg.ClientBase, file: string, index: ConcurrentIndex): Promise<string> {
  const table = `${client.escapeIdentifier(index.schema)}.${client.escapeIdentifier(index.table)}`;
  const meta = await resolveMetaSchema(client);
  await client.query('BEGIN');
  let userCode: string[];
  let def: string;
  try {
    await client.query(`CREATE TABLE ${meta}.concurrent_index_probe (LIKE ${table})`);
    await client.query(`CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX concurrent_index_probe_idx ON ${meta}.concurrent_index_probe ${index.definition}`);
    const { rows } = await client.query<{ def: string }>(
      `SELECT pg_catalog.pg_get_indexdef('${meta}.concurrent_index_probe_idx'::pg_catalog.regclass) AS def`,
    );
    def = definitionOf(rows[0]?.def ?? '');
    userCode = (await client.query<{ what: string }>(INDEX_USER_CODE, [`${meta}.concurrent_index_probe_idx`])).rows.map((r) => r.what);
  } catch (error) {
    throw new Error(`migration ${file}: could not check the definition of ${index.schema}.${index.name}: ${(error as Error).message}`, { cause: error });
  } finally {
    await client.query('ROLLBACK');
  }
  if (userCode.length > 0) {
    throw new Error(`migration ${file}: ${index.schema}.${index.name} would run code outside pg_catalog while it builds outside a transaction: ${userCode.join(', ')}`);
  }
  return def;
}

// The DDL watch (issue #1202): ludy_kernel.ddl_watch() records DDL from every session except the pipeline's own,
// which list their backend (pid and start time) in ludy_meta.pipeline_session (crove_* pre-#3970) for as long as they
// run. Only the runner's role (the owner of the meta schema) and superusers may write that table, so a login role cannot
// pass its own DDL off as the pipeline's; a row a crashed run left behind matches no later session, since a reused pid
// has another start time. Rows of sessions that are gone are cleared on the way. A role that may not write the table
// (an auth-grants admin URL other than the runner's) marks nothing, and its DDL is recorded like any other.
async function pipelineMetaSchema(client: pg.ClientBase): Promise<'ludy_meta' | 'crove_meta' | null> {
  const { rows } = await client.query<{ schema: 'ludy_meta' | 'crove_meta' | null }>(
    // By OID: has_table_privilege raises for a table name that does not exist, and to_regclass returns NULL without raising.
    `SELECT CASE
       WHEN COALESCE(pg_catalog.has_table_privilege(pg_catalog.to_regclass('ludy_meta.pipeline_session'), 'INSERT, DELETE'), false) THEN 'ludy_meta'
       WHEN COALESCE(pg_catalog.has_table_privilege(pg_catalog.to_regclass('crove_meta.pipeline_session'), 'INSERT, DELETE'), false) THEN 'crove_meta'
       ELSE NULL
     END AS schema`,
  );
  return rows[0]?.schema ?? null;
}

async function markPipelineSession(client: pg.ClientBase, step: string): Promise<void> {
  const meta = await pipelineMetaSchema(client);
  if (meta === null) return;
  await client.query(
    `DELETE FROM ${meta}.pipeline_session m
     WHERE NOT EXISTS (SELECT 1 FROM pg_catalog.pg_stat_activity a WHERE a.pid = m.pid)`,
  );
  await client.query(
    `INSERT INTO ${meta}.pipeline_session (pid, backend_start, step)
     SELECT a.pid, a.backend_start, $1 FROM pg_catalog.pg_stat_activity a WHERE a.pid = pg_catalog.pg_backend_pid()
     ON CONFLICT DO NOTHING`,
    [step],
  );
}

async function unmarkPipelineSession(client: pg.ClientBase): Promise<void> {
  const meta = await pipelineMetaSchema(client);
  if (meta === null) return;
  await client.query(`DELETE FROM ${meta}.pipeline_session m WHERE m.pid = pg_catalog.pg_backend_pid()`);
}

export interface DdlWatchOptions {
  adminUrl: string;
  log?: (message: string) => void;
}

/**
 * Creates (again) the event triggers of the DDL watch (issue #1202) on ludy_kernel.ddl_watch() (or crove_kernel before
 * #3970): ludy_ddl_watch on ddl_command_end and ludy_ddl_watch_drop on sql_drop, both ENABLE ALWAYS so that a session
 * in replica mode is recorded too. Creating an event trigger needs a superuser (or, on hosted Supabase, the supautils
 * privileged role `postgres`), which the migration runner is not required to be (T17), so `migrate` runs this step
 * after the files with the same admin URL. Idempotent: it drops and recreates both triggers in one transaction, which
 * also repairs a trigger that was disabled or pointed elsewhere. Resolves to 'installed', or to 'skipped' when the role
 * may not create event triggers (42501): the step logs why and the deployment runs without the watch. Refuses when the
 * function is owned by a role that is neither a superuser nor the installing role, which could change the body that
 * every session's DDL then runs.
 */
export async function installDdlWatch(options: DdlWatchOptions): Promise<'installed' | 'skipped'> {
  const log = options.log ?? (() => {});
  const client = new pg.Client({ connectionString: options.adminUrl, application_name: 'ludy-migrate' });
  await client.connect();
  try {
    const { rows: foundKernel } = await client.query<{ schema: 'ludy_kernel' | 'crove_kernel' | null }>(
      `SELECT CASE
         WHEN pg_catalog.to_regprocedure('ludy_kernel.ddl_watch()') IS NOT NULL THEN 'ludy_kernel'
         WHEN pg_catalog.to_regprocedure('crove_kernel.ddl_watch()') IS NOT NULL THEN 'crove_kernel'
         ELSE NULL
       END AS schema`,
    );
    const kernel = foundKernel[0]?.schema ?? 'ludy_kernel';
    const prefix = kernel === 'ludy_kernel' ? 'ludy' : 'crove';
    // A superuser attaches event triggers to this function, which then runs for every session, so its owner must not be
    // a role with less than the installer has: only a superuser or the installing role itself.
    const { rows: owner } = await client.query<{ owner: string; ok: boolean }>(
      `SELECT r.rolname AS owner, r.rolsuper OR r.rolname = current_user AS ok
       FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_roles r ON r.oid = p.proowner
       WHERE p.oid = $1::pg_catalog.regprocedure`,
      [`${kernel}.ddl_watch()`],
    );
    if (!owner[0]?.ok) {
      throw new Error(
        `${kernel}.ddl_watch() is owned by ${owner[0]?.owner ?? 'nobody'}, neither a superuser nor the installing role; ` +
          'refusing to attach the DDL watch to it (run migrate with the role that applied the migrations)',
      );
    }
    await client.query('BEGIN');
    try {
      await client.query(`
        DROP EVENT TRIGGER IF EXISTS crove_ddl_watch;
        DROP EVENT TRIGGER IF EXISTS crove_ddl_watch_drop;
        DROP EVENT TRIGGER IF EXISTS ludy_ddl_watch;
        DROP EVENT TRIGGER IF EXISTS ludy_ddl_watch_drop;
        CREATE EVENT TRIGGER ${prefix}_ddl_watch ON ddl_command_end EXECUTE FUNCTION ${kernel}.ddl_watch();
        CREATE EVENT TRIGGER ${prefix}_ddl_watch_drop ON sql_drop EXECUTE FUNCTION ${kernel}.ddl_watch();
        ALTER EVENT TRIGGER ${prefix}_ddl_watch ENABLE ALWAYS;
        ALTER EVENT TRIGGER ${prefix}_ddl_watch_drop ENABLE ALWAYS;`);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      if ((error as { code?: string } | null)?.code !== '42501') throw error;
      log(
        `DDL watch skipped: ${(error as Error).message}. Schema changes outside the migration pipeline are not recorded ` +
          'on this database (docs/runbooks/alerts.md, "DDL outside the migration pipeline")',
      );
      return 'skipped';
    }
    log('DDL watch installed: schema changes outside the migration pipeline are recorded and alerted');
    return 'installed';
  } finally {
    await client.end();
  }
}

// The only accepted function settings. pg_catalog first so built-in names win; pg_temp last so the
// caller's temporary schema is searched after it. An empty path is not enough: PostgreSQL still resolves
// type names in the caller's temporary schema first, so a caller could substitute its own types and casts.
export const PINNED_SEARCH_PATH = 'search_path=pg_catalog, pg_temp';

/**
 * Lists every way the current database breaks the definer hardening (T17), or [] when it holds:
 * - every function and procedure in a `crove_*` schema has exactly `PINNED_SEARCH_PATH` as its settings.
 *   This covers SECURITY INVOKER functions too: an invoker function called from a definer body (a trigger
 *   on a table the definer writes, a helper) runs with the definer's privileges, so `SET search_path = ''`
 *   there is the same hole, and a later `ALTER FUNCTION ... SECURITY DEFINER` keeps the old settings.
 *   Excluded: extension members (their scripts own them; extensions live in `extensions` anyway) and the
 *   pg-boss schema `crove_jobs`, vendored from pg-boss's own SQL (`pnpm db:vendor:pgboss`, #25; the vendored
 *   functions pin the same search_path) and version-checked by pg-boss; its functions are SECURITY INVOKER,
 *   so a SECURITY DEFINER function appearing there is still reported.
 * - the `crove_jobs` exemption holds only while no role but the runner (roles that act as it, and superusers)
 *   may CREATE in that schema; otherwise such a role could plant an unscanned function there. A role that acts
 *   as the runner already has everything the runner has, as in the TEMPORARY check below.
 * - every function outside the `crove_*` schemas that a `crove_*` object reaches without naming it through
 *   search_path either pins `PINNED_SEARCH_PATH`, or sets no search_path and is SECURITY INVOKER (it then runs
 *   with its caller's path, which inside a definer is the pinned one). Reached means a function, or an
 *   operator's `oprcode`, that `pg_depend` binds by OID to: a `crove_*` object or one of its parts (a trigger
 *   and its WHEN clause, column defaults, generated columns, CHECK constraints, index expressions, RLS
 *   policies, view rules, SQL-standard bodies); a type a `crove_*` object uses, followed through domains,
 *   arrays, ranges and composite attributes (its input, output, receive, send, typmod, analyze and subscript
 *   functions, range canonical and subtype_diff, domain defaults) or a CHECK constraint of such a domain; or an
 *   aggregate reached that way (its support functions). Also the function of any cast to or from such a type:
 *   casts are found by type, and a body can name the other side in pg_catalog. Triggers fire on whatever
 *   writes the table, and casts and type support are found by type, so a definer runs them without naming
 *   them. A function or operator named in a body resolves through the pinned path, which reaches only
 *   pg_catalog (functions and operators are never looked up in pg_temp), so an outside one is reachable only
 *   when bound by OID. Built-in objects are pinned and have no `pg_depend` rows; none is SECURITY DEFINER or
 *   sets a search_path. Not covered: an explicitly schema-qualified call inside a PL/pgSQL body, which the
 *   catalog does not record; functions an outside function calls in turn; and triggers, defaults and
 *   constraints of tables outside `crove_*` that a definer writes (no definer does today).
 * - no Crove role (every role named `crove_*`: login, group, definer-owner and module roles) other than the
 *   one running the check can create temporary objects in this database. Without TEMPORARY a session has no
 *   temporary schema to plant types, casts or functions in.
 * - no other role that can act as a Crove role (use its privileges, SET ROLE to it, or hold ADMIN OPTION on
 *   it and so grant it to itself; directly or through other roles, per `pg_auth_members`) can create
 *   temporary objects either: its session would carry a temporary schema into that Crove role's rights, and
 *   from there into the owner of any `crove_*` SECURITY DEFINER function the role may run. This matters
 *   because 20261015120000_crove_kernel_revoke_temp granted TEMPORARY directly to every non-Crove role that
 *   held it. Skipped: a role that can already act as every owner of a `crove_*` SECURITY DEFINER function,
 *   since a planted object gains it nothing.
 *
 * There is deliberately no bypass (no environment flag, no warn-only mode): a deploy that fails this check is
 * fixed with a forward migration or by the database owner, never skipped. A skipped check leaves a privilege
 * escalation open in that database, and a warning nobody acts on is the same as no check.
 *
 * Shared-database mode (`shared`, #2284), for a database other systems own schemas and roles in: the guard checks what
 * Ludy owns and reaches, and nothing of the others'.
 * - The database-wide TEMPORARY rules (the two above) are skipped: PUBLIC keeps TEMPORARY there (revoking it would change
 *   every other role's session), so the pinned search_path of every function is the only layer against a planted
 *   temporary object.
 * - Casts are found by Ludy's own types only, not by built-in types such as text: another system's cast on a built-in
 *   type is not reached by anything Ludy defines.
 * - No role that is not Ludy's (not `crove_*`, not a superuser, not the owner) holds an explicit privilege on a `crove_*`
 *   schema, table, sequence or function; the runner takes such privileges back after each run.
 */
export async function hardeningViolations(client: pg.ClientBase, options: { shared?: boolean } = {}): Promise<string[]> {
  const shared = options.shared === true;
  // The catalog queries below cost enough to start JIT compilation, which took 0.8-0.9 s per call on the postgres:17
  // image (30-45 ms without it, issue #179) and gains nothing for a one-off query. Off for this session while the
  // check runs, then restored. In a transaction that an error here aborted, the restore fails too, but the caller's
  // rollback undoes the change anyway, so that failure is ignored and the original error propagates. A caller's
  // `SET LOCAL jit` is restored as a session value, so it outlives that transaction; that affects speed only.
  const { rows } = await client.query<{ jit: string }>("SELECT pg_catalog.current_setting('jit') AS jit");
  await client.query("SELECT pg_catalog.set_config('jit', 'off', false)");
  try {
    return await listHardeningViolations(client, shared);
  } finally {
    await client.query("SELECT pg_catalog.set_config('jit', $1, false)", [rows[0]?.jit ?? 'on']).catch(() => {});
  }
}

async function listHardeningViolations(client: pg.ClientBase, shared: boolean): Promise<string[]> {
  // The types a cast is found by (see the shared-database note on hardeningViolations).
  const castTypes = shared
    ? 'SELECT u.t FROM used_types u JOIN pg_catalog.pg_type ty ON ty.oid = u.t WHERE ty.typnamespace IN (SELECT oid FROM ludy_ns)'
    : 'SELECT t FROM used_types';
  const { rows: functions } = await client.query<{ fn: string; kind: string; config: string | null; extra: boolean }>(
    `SELECT p.oid::pg_catalog.regprocedure::text AS fn, p.prokind::text AS kind,
            pg_catalog.array_to_string(p.proconfig, '; ') AS config,
            EXISTS (SELECT 1 FROM pg_catalog.unnest(p.proconfig) c WHERE c NOT LIKE 'search\\_path=%') AS extra
     FROM pg_catalog.pg_proc p
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     WHERE (n.nspname LIKE 'ludy\\_%' OR n.nspname LIKE 'crove\\_%')
       AND p.prokind IN ('f', 'p')
       AND (n.nspname NOT IN ('ludy_jobs', 'crove_jobs') OR p.prosecdef)
       AND NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_depend d
         WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND d.objid = p.oid AND d.deptype = 'e')
       AND p.proconfig IS DISTINCT FROM ARRAY[$1]::text[]
     ORDER BY 1`,
    [PINNED_SEARCH_PATH],
  );
  const { rows: reachable } = await client.query<{ fn: string; kind: string; path: string | null; via: string }>(
    `WITH RECURSIVE ludy_ns AS (
       SELECT n.oid FROM pg_catalog.pg_namespace n WHERE n.nspname LIKE 'ludy\\_%' OR n.nspname LIKE 'crove\\_%'
     ),
     used_types(t) AS (
       SELECT a.atttypid FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
       WHERE c.relnamespace IN (SELECT oid FROM ludy_ns) AND a.attnum > 0 AND NOT a.attisdropped
       UNION
       SELECT t.oid FROM pg_catalog.pg_type t WHERE t.typnamespace IN (SELECT oid FROM ludy_ns)
       UNION
       SELECT u.t FROM pg_catalog.pg_proc p,
         LATERAL pg_catalog.unnest(p.prorettype || COALESCE(p.proallargtypes, p.proargtypes::pg_catalog.oid[])) u(t)
       WHERE p.pronamespace IN (SELECT oid FROM ludy_ns)
       UNION
       SELECT n.t FROM used_types u JOIN pg_catalog.pg_type t ON t.oid = u.t
       CROSS JOIN LATERAL (
         SELECT t.typbasetype UNION ALL SELECT t.typelem
         UNION ALL SELECT r.rngsubtype FROM pg_catalog.pg_range r WHERE r.rngtypid = t.oid
         UNION ALL SELECT r.rngtypid FROM pg_catalog.pg_range r WHERE r.rngmultitypid = t.oid
         UNION ALL SELECT a.atttypid FROM pg_catalog.pg_attribute a
           WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped
       ) n(t)
       WHERE n.t <> 0
     ),
     bound AS MATERIALIZED (
       SELECT d.classid, d.objid, d.objsubid, d.refclassid, d.refobjid FROM pg_catalog.pg_depend d
       WHERE d.refclassid IN ('pg_catalog.pg_proc'::pg_catalog.regclass, 'pg_catalog.pg_operator'::pg_catalog.regclass)
     ),
     direct(fn, via) AS (
       SELECT CASE WHEN b.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass THEN b.refobjid ELSE o.oprcode::pg_catalog.oid END,
              pg_catalog.pg_describe_object(b.classid, b.objid, b.objsubid)
       FROM bound b
       LEFT JOIN pg_catalog.pg_operator o ON b.refclassid = 'pg_catalog.pg_operator'::pg_catalog.regclass AND o.oid = b.refobjid
       WHERE (b.classid = 'pg_catalog.pg_type'::pg_catalog.regclass AND b.objid IN (SELECT t FROM used_types))
          OR (b.classid = 'pg_catalog.pg_constraint'::pg_catalog.regclass AND EXISTS (
                SELECT 1 FROM pg_catalog.pg_constraint k WHERE k.oid = b.objid AND k.contypid IN (SELECT t FROM used_types)))
          OR (pg_catalog.pg_identify_object_as_address(b.classid, b.objid, b.objsubid)).object_names[1] LIKE 'ludy\\_%'
          OR (pg_catalog.pg_identify_object_as_address(b.classid, b.objid, b.objsubid)).object_names[1] LIKE 'crove\\_%'
       UNION ALL
       SELECT k.castfunc, pg_catalog.pg_describe_object('pg_catalog.pg_cast'::pg_catalog.regclass, k.oid, 0)
       FROM pg_catalog.pg_cast k
       WHERE k.castfunc <> 0 AND (k.castsource IN (${castTypes}) OR k.casttarget IN (${castTypes}))
     ),
     reached(fn, via) AS (
       SELECT fn, via FROM direct
       UNION ALL
       SELECT b.refobjid, pg_catalog.pg_describe_object(b.classid, b.objid, b.objsubid)
       FROM direct r
       JOIN pg_catalog.pg_proc a ON a.oid = r.fn AND a.prokind = 'a'
       JOIN bound b ON b.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass AND b.objid = a.oid
         AND b.refclassid = 'pg_catalog.pg_proc'::pg_catalog.regclass
     )
     SELECT x.fn, x.kind, x.path, x.via FROM (
       SELECT p.oid::pg_catalog.regprocedure::text AS fn, p.prokind::text AS kind, p.prosecdef AS definer,
              (SELECT c FROM pg_catalog.unnest(p.proconfig) c WHERE c LIKE 'search\\_path=%' LIMIT 1) AS path,
              pg_catalog.string_agg(DISTINCT r.via COLLATE "C", '; ' ORDER BY r.via COLLATE "C") AS via
       FROM reached r
       JOIN pg_catalog.pg_proc p ON p.oid = r.fn
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname NOT LIKE 'ludy\\_%' AND n.nspname NOT LIKE 'crove\\_%'
       GROUP BY p.oid, p.prokind, p.prosecdef, p.proconfig
     ) x
     WHERE x.path IS DISTINCT FROM $1 AND (x.definer OR x.path IS NOT NULL)
     ORDER BY x.fn COLLATE "C"`,
    [PINNED_SEARCH_PATH],
  );
  // TEMPORARY is database-wide: in a shared database PUBLIC keeps it, so the two TEMPORARY rules do not apply (see above).
  const none = { rows: [] as never[] };
  const { rows: roles } = shared
    ? (none as { rows: Array<{ rolname: string }> })
    : await client.query<{ rolname: string }>(
        `SELECT r.rolname FROM pg_catalog.pg_roles r
     WHERE (r.rolname LIKE 'ludy\\_%' OR r.rolname LIKE 'crove\\_%') AND r.rolname <> current_user AND NOT r.rolsuper
       AND pg_catalog.has_database_privilege(r.oid, pg_catalog.current_database(), 'TEMPORARY')
       AND NOT (
         r.rolname LIKE 'crove\\_%'
         AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_roles twin
           WHERE twin.rolname = 'ludy_' || pg_catalog.substr(r.rolname, 7)
             AND twin.rolname <> current_user AND NOT twin.rolsuper
             AND pg_catalog.pg_has_role(r.oid, twin.oid, 'USAGE')
             AND pg_catalog.has_database_privilege(twin.oid, pg_catalog.current_database(), 'TEMPORARY')
         )
       )
     ORDER BY 1`,
      );
  // "Acts as" y: uses y's privileges, may SET ROLE to y, or holds ADMIN OPTION on y and so may grant y to itself.
  const actsAs = (x: string, y: string) =>
    `(pg_catalog.pg_has_role(${x}, ${y}, 'USAGE') OR pg_catalog.pg_has_role(${x}, ${y}, 'SET')` +
    ` OR pg_catalog.pg_has_role(${x}, ${y}, 'MEMBER WITH ADMIN OPTION'))`;
  const { rows: members } = shared
    ? (none as { rows: Array<{ rolname: string; via: string; grants: string }> })
    : await client.query<{ rolname: string; via: string; grants: string }>(
    `WITH ludy AS (SELECT c.oid, c.rolname FROM pg_catalog.pg_roles c WHERE c.rolname LIKE 'ludy\\_%' OR c.rolname LIKE 'crove\\_%'),
     owners AS (
       SELECT DISTINCT p.proowner AS oid FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE (n.nspname LIKE 'ludy\\_%' OR n.nspname LIKE 'crove\\_%') AND p.prosecdef
     )
     SELECT r.rolname,
            (SELECT pg_catalog.string_agg(c.rolname::text, ', ' ORDER BY c.rolname::text COLLATE "C")
             FROM ludy c WHERE ${actsAs('r.oid', 'c.oid')}) AS via,
            (SELECT pg_catalog.string_agg(DISTINCT g.rolname::text COLLATE "C", ', ' ORDER BY g.rolname::text COLLATE "C")
             FROM pg_catalog.pg_auth_members m JOIN pg_catalog.pg_roles g ON g.oid = m.roleid
             WHERE m.member = r.oid AND EXISTS (SELECT 1 FROM ludy c WHERE g.oid = c.oid OR ${actsAs('g.oid', 'c.oid')})) AS grants
     FROM pg_catalog.pg_roles r
     WHERE r.rolname NOT LIKE 'ludy\\_%' AND r.rolname NOT LIKE 'crove\\_%' AND r.rolname <> current_user AND NOT r.rolsuper
       AND pg_catalog.has_database_privilege(r.oid, pg_catalog.current_database(), 'TEMPORARY')
       AND EXISTS (SELECT 1 FROM ludy c WHERE ${actsAs('r.oid', 'c.oid')})
       AND EXISTS (SELECT 1 FROM owners o WHERE NOT ${actsAs('r.oid', 'o.oid')})
     ORDER BY r.rolname::text COLLATE "C"`,
  );
  const { rows: jobCreators } = await client.query<{ schema: string; rolname: string }>(
    `SELECT n.nspname AS schema, r.rolname
     FROM pg_catalog.pg_namespace n
     CROSS JOIN pg_catalog.pg_roles r
     WHERE n.nspname IN ('ludy_jobs', 'crove_jobs')
       AND r.rolname <> current_user AND NOT r.rolsuper
       AND NOT ${actsAs('r.oid', 'current_user')}
       AND pg_catalog.has_schema_privilege(r.oid, n.oid, 'CREATE')
       AND NOT (
         r.rolname LIKE 'crove\\_%'
         AND EXISTS (
           SELECT 1 FROM pg_catalog.pg_roles twin
           WHERE twin.rolname = 'ludy_' || pg_catalog.substr(r.rolname, 7)
             AND twin.rolname <> current_user AND NOT twin.rolsuper
             AND NOT ${actsAs('twin.oid', 'current_user')}
             AND pg_catalog.pg_has_role(r.oid, twin.oid, 'USAGE')
             AND pg_catalog.has_schema_privilege(twin.oid, n.oid, 'CREATE')
         )
       )
     ORDER BY 1, 2`,
  );
  const contracted = await isDatabaseStage7Contracted(client);
  const foreign = shared ? await foreignPrivileges(client, contracted) : [];
  // The membership rule without its TEMPORARY condition: in a shared database every role holds TEMPORARY, so what must
  // still be refused is a role that is not Ludy's, not a superuser and not the runner acting as a Ludy role (a membership,
  // SET, or ADMIN OPTION, directly or through other roles): it would carry that role's rights into the definer owners.
  const { rows: actors } = shared
    ? await client.query<{ rolname: string; via: string }>(
        `SELECT r.rolname::text AS rolname,
                (SELECT pg_catalog.string_agg(c.rolname::text, ', ' ORDER BY c.rolname::text COLLATE "C")
                 FROM pg_catalog.pg_roles c WHERE c.rolname = ANY ($1::text[]) AND ${actsAs('r.oid', 'c.oid')}) AS via
         FROM pg_catalog.pg_roles r
         WHERE r.rolname <> ALL ($1::text[]) AND r.rolname NOT LIKE 'pg\\_%' AND r.rolname <> current_user AND NOT r.rolsuper
           AND EXISTS (SELECT 1 FROM pg_catalog.pg_roles c WHERE c.rolname = ANY ($1::text[]) AND ${actsAs('r.oid', 'c.oid')})
         ORDER BY r.rolname::text COLLATE "C"`,
        [LUDY_ROLES],
      )
    : { rows: [] as Array<{ rolname: string; via: string }> };
  let legacyMemberships: Array<{ member: string; target: string; grantor: string }> = [];
  let legacyIndirectMemberships: Array<{ member: string; target: string; via: string | null }> = [];
  let legacyObjectPrivileges: Array<{ schema: string; role: string; kind: string }> = [];
  let legacyLiveLogins: Array<{ role: string; valid_until: string | null }> = [];
  let legacyPasswordsPresent: Array<{ role: string }> = [];
  let legacyClusterMarkerMissing = false;
  let legacyDefaultAcls: Array<{ owner: string; schema: string | null; kind: string; grantee: string }> = [];
  let legacyOwnedObjects: Array<{ schema: string; owner: string; kind: string; object: string }> = [];
  let legacyAuthGrants: Array<{ kind: string; object: string }> = [];
  let legacyActiveSessions: Array<{ pid: number; role: string; database: string | null; application: string | null }> = [];
  if (contracted) {
    const { rows: activeSessions } = await client.query<{
      pid: number;
      role: string;
      database: string | null;
      application: string | null;
    }>(
      `SELECT a.pid,
              a.usename::text AS role,
              a.datname::text AS database,
              NULLIF(a.application_name, '')::text AS application
       FROM pg_catalog.pg_stat_activity a
       WHERE a.pid <> pg_catalog.pg_backend_pid()
         AND a.usename = ANY ($1::text[])
       ORDER BY a.datname::text COLLATE "C" NULLS FIRST, a.usename::text COLLATE "C", a.pid`,
      [LEGACY_CROVE_ROLES],
    );
    legacyActiveSessions = activeSessions;
    const { rows: markerRows } = await client.query<{ missing: boolean }>(
      `SELECT NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_roles r
         WHERE r.rolname = 'crove_tenant'
           AND pg_catalog.shobj_description(r.oid, 'pg_authid') = $1
       ) AS missing`,
      [STAGE7_CLUSTER_MARKER],
    );
    legacyClusterMarkerMissing = markerRows[0]?.missing === true;
    const { rows } = await client.query<{ member: string; target: string; grantor: string }>(
      `SELECT mem.rolname::text AS member, tgt.rolname::text AS target, gr.rolname::text AS grantor
       FROM pg_catalog.pg_auth_members am
       JOIN pg_catalog.pg_roles mem ON mem.oid = am.member
       JOIN pg_catalog.pg_roles tgt ON tgt.oid = am.roleid
       JOIN pg_catalog.pg_roles gr ON gr.oid = am.grantor
       WHERE mem.rolname = ANY ($1::text[])
         AND tgt.rolname = ANY ($2::text[])
       ORDER BY tgt.rolname::text COLLATE "C", mem.rolname::text COLLATE "C", gr.rolname::text COLLATE "C"`,
      [LEGACY_CROVE_ROLES, CANONICAL_LUDY_ROLES],
    );
    legacyMemberships = rows;
    const { rows: indirect } = await client.query<{ member: string; target: string; via: string | null }>(
      `SELECT mem.rolname::text AS member,
              tgt.rolname::text AS target,
              (SELECT pg_catalog.string_agg(DISTINCT g.rolname::text COLLATE "C", ', ' ORDER BY g.rolname::text COLLATE "C")
               FROM pg_catalog.pg_auth_members am
               JOIN pg_catalog.pg_roles g ON g.oid = am.roleid
               WHERE am.member = mem.oid
                 AND am.roleid <> tgt.oid
                 AND (
                   pg_catalog.pg_has_role(am.roleid, tgt.oid, 'MEMBER')
                   OR pg_catalog.pg_has_role(am.roleid, tgt.oid, 'USAGE')
                   OR pg_catalog.pg_has_role(am.roleid, tgt.oid, 'SET')
                 )) AS via
       FROM pg_catalog.pg_roles mem
       CROSS JOIN pg_catalog.pg_roles tgt
       WHERE mem.rolname = ANY ($1::text[])
         AND tgt.rolname = ANY ($2::text[])
         AND (
           pg_catalog.pg_has_role(mem.oid, tgt.oid, 'MEMBER')
           OR pg_catalog.pg_has_role(mem.oid, tgt.oid, 'USAGE')
           OR pg_catalog.pg_has_role(mem.oid, tgt.oid, 'SET')
         )
         AND NOT EXISTS (
           SELECT 1 FROM pg_catalog.pg_auth_members direct
           WHERE direct.member = mem.oid AND direct.roleid = tgt.oid
         )
       ORDER BY tgt.rolname::text COLLATE "C", mem.rolname::text COLLATE "C"`,
      [LEGACY_CROVE_ROLES, CANONICAL_LUDY_ROLES],
    );
    legacyIndirectMemberships = indirect;
    const { rows: liveLogins } = await client.query<{ role: string; valid_until: string | null }>(
      `SELECT r.rolname::text AS role, r.rolvaliduntil::text AS valid_until
       FROM pg_catalog.pg_roles r
       WHERE r.rolname = ANY ($1::text[])
         AND (r.rolvaliduntil IS NULL OR r.rolvaliduntil > '1970-01-01 00:00:00+00'::timestamptz)
       ORDER BY r.rolname::text COLLATE "C"`,
      [LEGACY_LOGIN_ROLES],
    );
    legacyLiveLogins = liveLogins;
    const { rows: authidReadable } = await client.query<{ ok: boolean }>(
      "SELECT pg_catalog.has_table_privilege(current_user, 'pg_catalog.pg_authid', 'SELECT') AS ok",
    );
    if (authidReadable[0]?.ok === true) {
      const { rows: pwRows } = await client.query<{ role: string }>(
        `SELECT r.rolname::text AS role
         FROM pg_catalog.pg_authid r
         WHERE r.rolname = ANY ($1::text[])
           AND r.rolpassword IS NOT NULL
         ORDER BY r.rolname::text COLLATE "C"`,
        [LEGACY_LOGIN_ROLES],
      );
      legacyPasswordsPresent = pwRows;
    }
    const { rows: defaultAclRows } = await client.query<{ owner: string; schema: string | null; kind: string; grantee: string }>(
      `SELECT DISTINCT ow.rolname::text AS owner,
              n.nspname::text AS schema,
              CASE d.defaclobjtype
                WHEN 'r' THEN 'tables'
                WHEN 'S' THEN 'sequences'
                WHEN 'f' THEN 'functions'
                WHEN 'T' THEN 'types'
                WHEN 'n' THEN 'schemas'
                ELSE d.defaclobjtype::text
              END AS kind,
              gr.rolname::text AS grantee
       FROM pg_catalog.pg_default_acl d
       LEFT JOIN pg_catalog.pg_namespace n ON n.oid = d.defaclnamespace
       JOIN pg_catalog.pg_roles ow ON ow.oid = d.defaclrole
       CROSS JOIN LATERAL pg_catalog.aclexplode(d.defaclacl) a
       JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
       WHERE (n.nspname LIKE 'ludy\\_%' OR (NOT $2::boolean AND d.defaclnamespace = 0))
         AND gr.rolname = ANY ($1::text[])
       ORDER BY 1, 2 NULLS FIRST, 3, 4`,
      [LEGACY_CROVE_ROLES, shared],
    );
    legacyDefaultAcls = defaultAclRows;
    const { rows: directObjectAcls } = await client.query<{ schema: string; role: string; kind: string }>(
      `SELECT DISTINCT x.schema, gr.rolname::text AS role, x.kind
       FROM (
         SELECT n.nspname::text AS schema, a.grantee, 'schema'::text AS kind
         FROM pg_catalog.pg_namespace n
         CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a
         WHERE n.nspname LIKE 'ludy\\_%'
         UNION ALL
         SELECT n.nspname::text, a.grantee, 'relation'::text
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
         WHERE n.nspname LIKE 'ludy\\_%' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
         UNION ALL
         SELECT n.nspname::text, a.grantee, 'column'::text
         FROM pg_catalog.pg_attribute att
         JOIN pg_catalog.pg_class c ON c.oid = att.attrelid
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         CROSS JOIN LATERAL pg_catalog.aclexplode(att.attacl) a
         WHERE n.nspname LIKE 'ludy\\_%' AND att.attnum > 0 AND NOT att.attisdropped AND att.attacl IS NOT NULL
         UNION ALL
         SELECT n.nspname::text, a.grantee, 'routine'::text
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) a
         WHERE n.nspname LIKE 'ludy\\_%' AND a.grantee <> p.proowner
         UNION ALL
         SELECT n.nspname::text, a.grantee, 'type'::text
         FROM pg_catalog.pg_type t
         JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
         CROSS JOIN LATERAL pg_catalog.aclexplode(t.typacl) a
         WHERE n.nspname LIKE 'ludy\\_%' AND t.typacl IS NOT NULL AND a.grantee <> t.typowner
       ) x
       JOIN pg_catalog.pg_roles gr ON gr.oid = x.grantee
       WHERE gr.rolname = ANY ($1::text[])
       ORDER BY 1, 2, 3`,
      [LEGACY_CROVE_ROLES],
    );
    legacyObjectPrivileges = directObjectAcls;
    const { rows: ownedObjects } = await client.query<{ schema: string; owner: string; kind: string; object: string }>(
      `SELECT DISTINCT x.schema, ow.rolname::text AS owner, x.kind, x.object
       FROM (
         SELECT n.nspname::text AS schema, n.nspowner AS owner_oid, 'schema'::text AS kind, n.nspname::text AS object
         FROM pg_catalog.pg_namespace n
         WHERE n.nspname LIKE 'ludy\\_%'
         UNION ALL
         SELECT n.nspname::text, c.relowner, CASE WHEN c.relkind = 'S' THEN 'sequence'::text ELSE 'relation'::text END, pg_catalog.format('%I.%I', n.nspname, c.relname)
         FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname LIKE 'ludy\\_%' AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
         UNION ALL
         SELECT n.nspname::text, p.proowner, 'routine'::text, p.oid::pg_catalog.regprocedure::text
         FROM pg_catalog.pg_proc p
         JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
         WHERE n.nspname LIKE 'ludy\\_%'
         UNION ALL
         SELECT n.nspname::text, t.typowner, 'type'::text, pg_catalog.format('%I.%I', n.nspname, t.typname)
         FROM pg_catalog.pg_type t
         JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
         WHERE n.nspname LIKE 'ludy\\_%'
           AND (
             t.typrelid = 0
             OR EXISTS (SELECT 1 FROM pg_catalog.pg_class rc WHERE rc.oid = t.typrelid AND rc.relkind = 'c')
           )
           AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_type elem WHERE elem.typarray = t.oid)
         UNION ALL
         SELECT addr.object_names[1]::text,
                d.refobjid,
                addr.type::text,
                pg_catalog.array_to_string(addr.object_names, '.')
                  || CASE WHEN pg_catalog.cardinality(addr.object_args) > 0
                          THEN '(' || pg_catalog.array_to_string(addr.object_args, ', ') || ')'
                          ELSE ''
                     END
         FROM pg_catalog.pg_shdepend d
         CROSS JOIN LATERAL pg_catalog.pg_identify_object_as_address(d.classid, d.objid, d.objsubid) addr
         WHERE d.dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = pg_catalog.current_database())
           AND d.refclassid = 'pg_catalog.pg_authid'::pg_catalog.regclass
           AND d.deptype = 'o'
           AND d.classid NOT IN (
             'pg_catalog.pg_namespace'::pg_catalog.regclass,
             'pg_catalog.pg_class'::pg_catalog.regclass,
             'pg_catalog.pg_proc'::pg_catalog.regclass,
             'pg_catalog.pg_type'::pg_catalog.regclass
           )
           AND addr.object_names[1] LIKE 'ludy\\_%'
       ) x
       JOIN pg_catalog.pg_roles ow ON ow.oid = x.owner_oid
       WHERE ow.rolname = ANY ($1::text[])
       ORDER BY 1, 2, 3, 4`,
      [LEGACY_CROVE_ROLES],
    );
    legacyOwnedObjects = ownedObjects;
    if (!shared) {
      const { rows: authGrants } = await client.query<{ kind: string; object: string }>(
        `SELECT DISTINCT x.kind, x.object
         FROM (
           SELECT 'policy'::text AS kind, pg_catalog.format('auth.%I (%s)', c.relname, p.polname) AS object
           FROM pg_catalog.pg_policy p
           JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'auth'
             AND c.relname IN ('sessions', 'users', 'mfa_factors')
             AND p.polname = 'crove_auth_reader_select'
           UNION ALL
           SELECT 'column privilege'::text, pg_catalog.format('auth.%I.%I', c.relname, att.attname)
           FROM pg_catalog.pg_attribute att
           JOIN pg_catalog.pg_class c ON c.oid = att.attrelid
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           CROSS JOIN LATERAL pg_catalog.aclexplode(att.attacl) a
           JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
           WHERE n.nspname = 'auth'
             AND c.relname IN ('sessions', 'users', 'mfa_factors')
             AND att.attnum > 0 AND NOT att.attisdropped
             AND a.grantee <> c.relowner
             AND gr.rolname = 'crove_auth_reader'
           UNION ALL
           SELECT 'table privilege'::text, pg_catalog.format('auth.%I', c.relname)
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) a
           JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
           WHERE n.nspname = 'auth'
             AND c.relname IN ('sessions', 'users', 'mfa_factors')
             AND a.grantee <> c.relowner
             AND gr.rolname = 'crove_auth_reader'
           UNION ALL
           SELECT 'schema privilege'::text, 'auth'::text
           FROM pg_catalog.pg_namespace n
           CROSS JOIN LATERAL pg_catalog.aclexplode(n.nspacl) a
           JOIN pg_catalog.pg_roles gr ON gr.oid = a.grantee
           WHERE n.nspname = 'auth'
             AND a.grantee <> n.nspowner
             AND gr.rolname = 'crove_auth_reader'
         ) x
         ORDER BY 1, 2`,
      );
      legacyAuthGrants = authGrants;
    }
  }
  const { rows: dbRows } = await client.query<{ name: string }>('SELECT pg_catalog.quote_ident(pg_catalog.current_database()) AS name');
  const dbName = dbRows[0]?.name ?? 'current_database';
  return [
    ...legacyActiveSessions.map(
      (s) =>
        `legacy role ${s.role} still has an active PostgreSQL session (pid ${s.pid} on ${s.database ?? '<no database>'}${s.application ? `, ${s.application}` : ''}) after Stage 7 contraction; ` +
        `fix: disconnect that service and switch it to the corresponding ludy_* role`,
    ),
    ...(legacyClusterMarkerMissing
      ? [
          `cluster Stage 7 contraction marker is missing from crove_tenant after Stage 7 contraction; ` +
            `fix as the role owner or superuser: COMMENT ON ROLE "crove_tenant" IS '${STAGE7_CLUSTER_MARKER}'`,
        ]
      : []),
    ...legacyMemberships.map(
      (m) =>
        `legacy role ${m.member} still holds membership in ${m.target} (granted by ${m.grantor}) after Stage 7 contraction; ` +
        `fix: REVOKE ${quoteIdent(m.target)} FROM ${quoteIdent(m.member)} GRANTED BY ${quoteIdent(m.grantor)}`,
    ),
    ...legacyIndirectMemberships.map(
      (m) =>
        `legacy role ${m.member} still holds indirect membership in ${m.target}` +
        `${m.via ? ` via ${m.via}` : ''} after Stage 7 contraction; ` +
        `fix: revoke the intermediate role grant${m.via ? ` (REVOKE ${m.via.split(', ').map(quoteIdent).join(', ')} FROM ${quoteIdent(m.member)})` : ''} so ${m.member} cannot act as ${m.target}`,
    ),
    ...legacyLiveLogins.map(
      (r) =>
        `legacy login role ${r.role} does not have an expired VALID UNTIL after Stage 7 contraction (rolvaliduntil=${r.valid_until ?? 'NULL'}); ` +
        `fix as the role owner or superuser: ALTER ROLE ${quoteIdent(r.role)} WITH PASSWORD NULL VALID UNTIL '-infinity'`,
    ),
    ...legacyPasswordsPresent.map(
      (r) =>
        `legacy login role ${r.role} still has a password verifier in pg_authid after Stage 7 contraction; ` +
        `fix as the role owner or superuser: ALTER ROLE ${quoteIdent(r.role)} WITH PASSWORD NULL VALID UNTIL '-infinity'`,
    ),
    ...legacyDefaultAcls.map(
      (d) =>
        `legacy role ${d.grantee} still holds default privileges on ${d.kind} in ${d.schema ?? 'all schemas'} for role ${d.owner} after Stage 7 contraction; ` +
        `fix: ALTER DEFAULT PRIVILEGES FOR ROLE ${quoteIdent(d.owner)}${d.schema ? ` IN SCHEMA ${quoteIdent(d.schema)}` : ''} REVOKE ALL ON ${d.kind.toUpperCase()} FROM ${quoteIdent(d.grantee)}`,
    ),
    ...legacyObjectPrivileges.map(
      (p) =>
        `legacy role ${p.role} still holds direct ${p.kind} privileges in ${p.schema} after Stage 7 contraction; ` +
        `fix: revoke ${p.kind} privileges in ${quoteIdent(p.schema)} from ${quoteIdent(p.role)}`,
    ),
    ...legacyAuthGrants.map(
      (a) =>
        `legacy role crove_auth_reader still holds ${a.kind} on ${a.object} after Stage 7 contraction; ` +
        `fix: revoke crove_auth_reader grants and drop crove_auth_reader_select policies on auth`,
    ),
    ...legacyOwnedObjects.map(
      (o) =>
        `legacy role ${o.owner} still owns ${o.kind} ${o.object} in ${o.schema} after Stage 7 contraction; ` +
        `fix: reassign ownership of ${o.kind} ${o.object} away from ${quoteIdent(o.owner)}`,
    ),
    ...functions.map((f) => {
      const alter = `ALTER ${f.kind === 'p' ? 'PROCEDURE' : 'FUNCTION'} ${f.fn}`;
      const fix = `${f.extra ? `${alter} RESET ALL; ` : ''}${alter} SET search_path = pg_catalog, pg_temp`;
      return `function ${f.fn} has settings ${f.config === null ? '(none)' : `"${f.config}"`}, expected "${PINNED_SEARCH_PATH}"; fix in a new migration: ${fix}`;
    }),
    ...reachable.map((f) => {
      const setting = f.path === null ? 'is SECURITY DEFINER with no search_path setting' : `sets "${f.path}"`;
      return (
        `function ${f.fn} is reached from ludy_* objects (${f.via}) and ${setting}, expected "${PINNED_SEARCH_PATH}"; ` +
        `fix in a new migration as its owner: ALTER ${f.kind === 'p' ? 'PROCEDURE' : 'FUNCTION'} ${f.fn} SET search_path = pg_catalog, pg_temp, ` +
        'or stop using it from ludy_* objects'
      );
    }),
    ...jobCreators.map(
      (r) =>
        `role ${r.rolname} may CREATE in schema ${r.schema}, so functions there cannot stay exempt; fix: REVOKE CREATE ON SCHEMA ${r.schema} FROM ${r.rolname}`,
    ),
    ...foreign.map((f) => {
      const schema = quoteIdent(f.schema);
      const role = quoteIdent(f.role);
      return (
        `role ${f.role} holds privileges on objects of the Ludy schema ${f.schema} and is not a Ludy role (a shared database); fix (migrate does it on every run): ` +
        `REVOKE ALL ON ALL TABLES IN SCHEMA ${schema} FROM ${role}; REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${schema} FROM ${role}; ` +
        `REVOKE ALL ON ALL ROUTINES IN SCHEMA ${schema} FROM ${role}; REVOKE ALL ON SCHEMA ${schema} FROM ${role}`
      );
    }),
    ...actors.map(
      (r) =>
        `role ${r.rolname} is not a Ludy role but can act as ${r.via} (a shared database); fix as the owner of that membership: ` +
        `REVOKE ${r.via} FROM ${r.rolname}`,
    ),
    ...roles.map(
      (r) =>
        `role ${r.rolname} can create temporary objects (TEMPORARY on database ${dbName}); fix as the database owner or a superuser: ` +
        `GRANT TEMPORARY ON DATABASE ${dbName} directly to any non-Ludy role that needs it, then ` +
        `REVOKE TEMPORARY ON DATABASE ${dbName} FROM PUBLIC, ${r.rolname}`,
    ),
    ...members.map(
      (r) =>
        `role ${r.rolname} can create temporary objects (TEMPORARY on database ${dbName}) and can act as ${r.via}; ` +
        `fix as the database owner or a superuser: REVOKE ${r.grants} FROM ${r.rolname}, or take TEMPORARY away from ${r.rolname} ` +
        `(REVOKE TEMPORARY ON DATABASE ${dbName} FROM ${r.rolname}, and from PUBLIC or any role it inherits TEMPORARY from)`,
    ),
  ];
}

// Versions present in the repo but missing from the database ledger (used by /readyz and /version). A database with no
// ledger yet misses every migration; any other error (a lost connection, say) is thrown, so the caller answers that
// the database failed rather than that the schema is behind.
export async function schemaMissing(client: pg.ClientBase, dir: string): Promise<string[]> {
  const files = await readMigrations(dir);
  const readLedger = (schema: string) =>
    client.query<{ version: string }>(`SELECT version FROM ${schema}.schema_migrations`).catch((error: { code?: string }) => {
      // 42P01 undefined_table, 3F000 invalid_schema_name: schema or ledger not created yet.
      if (error?.code === '42P01' || error?.code === '3F000') return null;
      throw error;
    });
  const result = (await readLedger('ludy_meta')) ?? (await readLedger('crove_meta')) ?? { rows: [] as { version: string }[] };
  const have = new Set(result.rows.map((r) => r.version));
  return files.filter((f) => !have.has(f.version)).map((f) => f.name);
}

export interface AuthGrantsOptions {
  adminUrl: string;
  // Unset: CROVE_SHARED_DATABASE from the environment. True refuses the step.
  sharedDatabase?: boolean;
  // How long to wait for Supabase Auth to create the tables and columns Crove reads (ADR-0028: 2 minutes).
  timeoutMs?: number;
  pollMs?: number;
  log?: (message: string) => void;
}

// What the session check (auth.sessions, auth.users, auth.mfa_factors) and the invite definers
// (auth.users.email_confirmed_at, #208) read from Supabase Auth; `auth-grants` waits for all of them.
const AUTH_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ['auth.sessions', 'id'],
  ['auth.sessions', 'user_id'],
  ['auth.sessions', 'not_after'],
  ['auth.users', 'id'],
  ['auth.users', 'banned_until'],
  ['auth.users', 'deleted_at'],
  ['auth.users', 'email_confirmed_at'],
  ['auth.mfa_factors', 'user_id'],
  ['auth.mfa_factors', 'status'],
];

// The `auth-grants` one-shot step (ADR-0028, self-host db adapter). Waits until Supabase Auth has created its
// tables, then lets crove_auth_reader select exactly the columns the session check reads (column grants plus a
// SELECT policy, because Supabase Auth turns on row-level security): auth.sessions, auth.users and, for the MFA
// check (issue #126), auth.mfa_factors (user_id, status), never the factor secrets; plus
// auth.users.email_confirmed_at for the invite definers (#134); plus auth.sessions.oauth_client_id, when Supabase Auth
// has it, for the OAuth session check (issue #276). Supabase Auth creates auth.mfa_factors and
// auth.users.email_confirmed_at before it adds auth.sessions.not_after, so all of them exist together; without
// auth.mfa_factors the session check fails closed with 503 (issue #180), and without email_confirmed_at invite
// acceptance and preview do (issue #208), so the wait covers both. Needs a superuser or the owner of
// the auth tables (supabase_auth_admin), so it runs with the admin URL, like `migrate`. Safe to run on every start:
// it re-applies the grant if Supabase Auth ever recreated a table.
export async function applyAuthGrants(options: AuthGrantsOptions): Promise<void> {
  const log = options.log ?? (() => {});
  // It adds policies and column grants to the tables of Supabase Auth: in a shared database those belong to the other
  // system, and its sessions are read by the JWT check (AUTH_SESSION_CHECK=jwt), which needs none of this (#2284).
  if (options.sharedDatabase === undefined) rejectLegacySharedDatabaseEnv('CROVE_SHARED_DATABASE', 'LUDY_SHARED_DATABASE');
  if (options.sharedDatabase ?? sharedDatabaseSetting(trimmedEnv('LUDY_SHARED_DATABASE'))) {
    throw new Error('auth-grants is not available in a shared database (LUDY_SHARED_DATABASE=true): it would change the other system\'s auth tables; use AUTH_SESSION_CHECK=jwt');
  }
  const deadline = Date.now() + (options.timeoutMs ?? 120_000);
  const client = new pg.Client({ connectionString: options.adminUrl, application_name: 'ludy-auth-grants' });
  await client.connect();
  try {
    // Its grants and policies on the auth tables are the pipeline's own DDL (#1202).
    await markPipelineSession(client, 'auth-grants');
    for (;;) {
      // Every column the checks read, not just the tables: Supabase Auth adds some (not_after) in later migrations.
      // Lists what is still missing: a table that does not exist by its name, a missing column as table.column.
      // auth.sessions.oauth_client_id (issue #276) is required only where Supabase Auth runs the OAuth server
      // (auth.oauth_clients exists): there a session without it could not be told apart, so the check would be blind.
      const { rows: missing } = await client.query<{ name: string }>(
        `SELECT DISTINCT CASE WHEN to_regclass(r.tbl) IS NULL THEN r.tbl ELSE r.tbl || '.' || r.col END AS name
         FROM unnest($1::text[], $2::text[]) AS r (tbl, col)
         WHERE (r.col <> 'oauth_client_id' OR to_regclass('auth.oauth_clients') IS NOT NULL)
           AND NOT EXISTS (
             SELECT 1 FROM pg_attribute a
             WHERE a.attrelid = to_regclass(r.tbl) AND a.attname = r.col AND a.attnum > 0 AND NOT a.attisdropped)
         ORDER BY 1`,
        [
          [...AUTH_COLUMNS.map(([table]) => table), 'auth.sessions'],
          [...AUTH_COLUMNS.map(([, column]) => column), 'oauth_client_id'],
        ],
      );
      if (missing.length === 0) break;
      if (Date.now() >= deadline) {
        // "<names> do not exist": operators and the invariant suite match on that wording.
        throw new Error(
          `${missing.map((m) => m.name).join(', ')} do not exist (the session check and the invite check read them); ` +
            'start Supabase Auth and run auth-grants again',
        );
      }
      log(`waiting for Supabase Auth to create ${missing.map((m) => m.name).join(', ')}`);
      await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 2000));
    }
    const { rows: resolved } = await client.query<{ kernel: 'ludy_kernel' | 'crove_kernel' }>(
      `SELECT CASE WHEN pg_catalog.to_regprocedure('ludy_kernel.auth_grants_ready()') IS NOT NULL THEN 'ludy_kernel' ELSE 'crove_kernel' END AS kernel`,
    );
    const kernel = resolved[0]?.kernel ?? 'crove_kernel';
    const readerRole = kernel === 'ludy_kernel' ? 'ludy_auth_reader' : 'crove_auth_reader';
    const policyName = readerRole === 'ludy_auth_reader' ? 'ludy_auth_reader_select' : 'crove_auth_reader_select';
    await client.query('BEGIN');
    try {
      await client.query(`
        GRANT USAGE ON SCHEMA auth TO ${readerRole};
        GRANT SELECT (id, user_id, not_after) ON auth.sessions TO ${readerRole};
        GRANT SELECT (id, banned_until, deleted_at) ON auth.users TO ${readerRole};
        -- Read only by the invite definers in db mode (#134); without it invites answer 503 (#208).
        GRANT SELECT (email_confirmed_at) ON auth.users TO ${readerRole};
        -- Supabase Auth enables row-level security on its tables without policies, so a grant alone shows no rows.
        -- These policies let only the reader see rows (still only the granted columns).
        DROP POLICY IF EXISTS crove_auth_reader_select ON auth.sessions;
        DROP POLICY IF EXISTS ludy_auth_reader_select ON auth.sessions;
        CREATE POLICY ${policyName} ON auth.sessions AS PERMISSIVE FOR SELECT TO ${readerRole} USING (true);
        DROP POLICY IF EXISTS crove_auth_reader_select ON auth.users;
        DROP POLICY IF EXISTS ludy_auth_reader_select ON auth.users;
        CREATE POLICY ${policyName} ON auth.users AS PERMISSIVE FOR SELECT TO ${readerRole} USING (true);
        GRANT SELECT (user_id, status) ON auth.mfa_factors TO ${readerRole};
        DROP POLICY IF EXISTS crove_auth_reader_select ON auth.mfa_factors;
        DROP POLICY IF EXISTS ludy_auth_reader_select ON auth.mfa_factors;
        CREATE POLICY ${policyName} ON auth.mfa_factors AS PERMISSIVE FOR SELECT TO ${readerRole} USING (true);
        -- The OAuth session check (issue #276): only when this Supabase Auth has the column. Waited for above only
        -- where the OAuth server exists, since older releases never get it; once it exists, auth_grants_ready()
        -- requires this grant.
        DO $grant$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM pg_catalog.pg_attribute a
            WHERE a.attrelid = pg_catalog.to_regclass('auth.sessions') AND a.attname = 'oauth_client_id'
              AND a.attnum > 0 AND NOT a.attisdropped
          ) THEN
            GRANT SELECT (oauth_client_id) ON auth.sessions TO ${readerRole};
          END IF;
        END $grant$;`);
      if (readerRole === 'ludy_auth_reader') {
        await revokeLegacyAuthReaderGrants(client);
      }
      const { rows } = await client.query<{ ok: boolean; invites: boolean }>(
        `SELECT ${kernel}.auth_grants_ready() AS ok, ${kernel}.auth_email_check_ready() AS invites`,
      );
      if (!rows[0]?.ok) throw new Error('the session check still cannot read auth.sessions, auth.users and auth.mfa_factors after the grant');
      if (!rows[0]?.invites) throw new Error('the invite check still cannot read auth.users.email_confirmed_at after the grant');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
    log(`${readerRole} may read auth.sessions (with oauth_client_id when present), auth.users and auth.mfa_factors (user_id, status)`);
  } finally {
    await unmarkPipelineSession(client).catch(() => {});
    await client.end();
  }
}

const SCRAM_SHA256_ITERATIONS = 4096;

/**
 * Formats a PostgreSQL SCRAM-SHA-256 verifier (RFC 7677) so plaintext passwords never appear in SQL or query stats.
 */
export function scramSha256Password(password: string, salt?: Buffer): string {
  if (password.length === 0) throw new Error('password must not be empty');
  const saltBytes = salt ?? randomBytes(16);
  if (saltBytes.length === 0) throw new Error('salt must not be empty');
  const normalized = password.normalize('NFKC');
  const saltedPassword = pbkdf2Sync(Buffer.from(normalized, 'utf8'), saltBytes, SCRAM_SHA256_ITERATIONS, 32, 'sha256');
  const clientKey = createHmac('sha256', saltedPassword).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', saltedPassword).update('Server Key').digest();
  return `SCRAM-SHA-256$${SCRAM_SHA256_ITERATIONS}:${saltBytes.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/**
 * Applies role passwords on an open database client using SCRAM-SHA-256 verifiers and best-effort utility untracking.
 */
export async function applyRolePasswords(
  client: pg.ClientBase,
  entries: ReadonlyArray<readonly [string, string]>,
  options: { lockWaitMs?: number } = {},
): Promise<void> {
  if (entries.length === 0) return;
  const applyAll = async (): Promise<void> => {
    await silenceTransactionLogging(client, QUIET_PASSWORD_SETTINGS);
    for (const [role, password] of entries) {
      const verifier = scramSha256Password(password);
      // PostgreSQL's get_password_type recognizes 'SCRAM-SHA-256$...' and stores the verifier without re-hashing.
      await client.query(`ALTER ROLE ${pg.escapeIdentifier(role)} PASSWORD ${pg.escapeLiteral(verifier)}`);
    }
  };
  const firstLegacyRole = entries.find(([role]) => LEGACY_CROVE_ROLES.includes(role))?.[0];
  if (!firstLegacyRole) {
    await client.query('BEGIN');
    try {
      await applyAll();
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    }
    return;
  }
  const assertLegacyAllowed = async (): Promise<void> => {
    if ((await isDatabaseStage7Contracted(client)) || (await readCoreCutoverClusterState(client)) !== 'uncontracted') {
      throw new Error(
        `refusing to set a password on legacy role ${firstLegacyRole} after Stage 7 contraction; use the canonical ludy_* role instead`,
      );
    }
  };
  for (let attempt = 1; ; attempt++) {
    await client.query('BEGIN');
    try {
      await assertLegacyAllowed();
      await lockClusterStage7Role(client, { requireLock: true, lockWaitMs: options.lockWaitMs });
      await assertLegacyAllowed();
      await applyAll();
      await client.query('COMMIT');
      break;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      if (attempt < 3 && isConcurrentCatalogUpdateError(error)) {
        continue;
      }
      throw error;
    }
  }
}

// Sets login-role passwords from configuration. Values never appear in migrations or logs, and are pre-hashed to
// SCRAM-SHA-256 in Node while turning off pg_stat_statements.track_utility where permitted (#2181).
// In a shared database (#2284) a role that is not Ludy's (supabase_auth_admin, say) belongs to the other system: a password
// for it is refused, never applied.
export async function setRolePasswords(
  adminUrl: string,
  passwords: Record<string, string | undefined>,
  options: { sharedDatabase?: boolean; lockWaitMs?: number } = {},
): Promise<void> {
  if (options.sharedDatabase === undefined) rejectLegacySharedDatabaseEnv('CROVE_SHARED_DATABASE', 'LUDY_SHARED_DATABASE');
  const shared = options.sharedDatabase ?? sharedDatabaseSetting(trimmedEnv('LUDY_SHARED_DATABASE'));
  const entries = Object.entries(passwords).filter((entry): entry is [string, string] => Boolean(entry[1]));
  if (entries.length === 0) return;
  for (const [role] of entries) {
    if (shared && !LUDY_ROLES.includes(role)) {
      throw new Error(`shared database: refusing to set the password of ${role}, which is not a Ludy role`);
    }
  }
  const client = new pg.Client({ connectionString: adminUrl, application_name: 'ludy-migrate' });
  await client.connect();
  try {
    await applyRolePasswords(client, entries, options.lockWaitMs === undefined ? {} : { lockWaitMs: options.lockWaitMs });
  } finally {
    await client.end();
  }
}
