// SPDX-License-Identifier: AGPL-3.0-only
// Self-contained pre-cutover DB wrapper for invariant upgrade tests that seed rows on a 2026
// crove_* schema snapshot before running migrate() past the #3970/#3971 ADR-0054 cutover.
import pg from 'pg';
import { createPool, type PoolOptions } from '@ludy/db';

const CORE_SCHEMAS = 'kernel|meta|jobs|finance|hr|crm|social|ads|notes|projects|meetings|sign|email';
const CORE_ROLES = 'app|worker|tenant|prober|reporter|auth_reader_select|auth_reader|definer_tenant|definer_einvoice|definer_system';
const CORE_GUCS = 'ctx|ctx_seal|org_id|user_id|org_purge|org_purge_hold|outbox_purge|inbound_rotate_limit_per_day|inbound_rotate_limit_total';

const PRE_SCHEMA_RE = new RegExp(`\\bludy_(${CORE_SCHEMAS})\\b`, 'g');
const PRE_ROLE_RE = new RegExp(`\\bludy_(${CORE_ROLES})\\b`, 'g');
const PRE_GUC_RE = new RegExp(`\\bludy\\.(${CORE_GUCS})(?!\\.)\\b`, 'g');
const PRE_STREAM_RE = /\bludy_stream\b/g;
const PRE_DDL_WATCH_RE = /\bludy_ddl_watch(_drop)?\b/g;
const PRE_TRY_RUN_RE = /\bludy_try_run_/g;

const SCHEMA_SET = new Set(['kernel', 'meta', 'jobs', 'finance', 'hr', 'crm', 'social', 'ads', 'notes', 'projects', 'meetings', 'sign', 'email']);
const ROLE_SET = new Set([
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
]);
const GUC_SET = new Set([
  'ctx',
  'ctx_seal',
  'org_id',
  'user_id',
  'org_purge',
  'org_purge_hold',
  'outbox_purge',
  'inbound_rotate_limit_per_day',
  'inbound_rotate_limit_total',
]);
const IS_CATALOG_QUERY_RE =
  /(?:\b(?:pg_catalog|pg_roles|pg_proc|pg_class|pg_namespace|pg_attribute|pg_trigger|pg_policy|pg_policies|set_config|current_setting|to_regprocedure|to_regclass|to_regnamespace)\b|::reg(?:procedure|class)\b)/i;

const WRAPPED = new WeakSet<object>();
const SESSION_INIT = new WeakSet<object>();

function rewritePreCutoverSql(sql: string): string {
  return sql
    .replace(PRE_SCHEMA_RE, 'crove_$1')
    .replace(PRE_ROLE_RE, 'crove_$1')
    .replace(PRE_GUC_RE, 'crove.$1')
    .replace(PRE_STREAM_RE, 'crove_stream')
    .replace(PRE_DDL_WATCH_RE, (_m, drop: string | undefined) => `crove_ddl_watch${drop ?? ''}`)
    .replace(PRE_TRY_RUN_RE, 'crove_try_run_');
}

function rewritePreCutoverParam(val: unknown): unknown {
  if (typeof val === 'string') {
    if (val.startsWith('ludy_')) {
      const suffix = val.slice('ludy_'.length);
      if (SCHEMA_SET.has(suffix) || ROLE_SET.has(suffix)) return `crove_${suffix}`;
    } else if (val.startsWith('ludy.')) {
      const suffix = val.slice('ludy.'.length);
      if (GUC_SET.has(suffix)) return `crove.${suffix}`;
    }
    const dot = val.indexOf('.');
    if (dot > 0 && val.startsWith('ludy_')) {
      const domain = val.slice('ludy_'.length, dot);
      if (SCHEMA_SET.has(domain)) return `crove_${domain}.${val.slice(dot + 1)}`;
    }
    return val;
  }
  if (Array.isArray(val)) return val.map(rewritePreCutoverParam);
  return val;
}

function rewriteQueryArgs(args: unknown[]): void {
  const first = args[0];
  if (typeof first === 'string') {
    const isCat = IS_CATALOG_QUERY_RE.test(first);
    args[0] = rewritePreCutoverSql(first);
    if (isCat && Array.isArray(args[1])) args[1] = args[1].map(rewritePreCutoverParam);
  } else if (first && typeof first === 'object' && 'text' in first && typeof (first as { text: unknown }).text === 'string') {
    const cfg = first as { text: string; values?: unknown[] };
    const isCat = IS_CATALOG_QUERY_RE.test(cfg.text);
    args[0] = {
      ...cfg,
      text: rewritePreCutoverSql(cfg.text),
      ...(isCat && Array.isArray(cfg.values) ? { values: cfg.values.map(rewritePreCutoverParam) } : {}),
    };
    if (isCat && Array.isArray(args[1])) args[1] = args[1].map(rewritePreCutoverParam);
  }
}

function wrapQueryTarget<T extends object & { query: (...args: unknown[]) => unknown }>(target: T): T {
  if (WRAPPED.has(target)) return target;
  WRAPPED.add(target);
  const origQuery = target.query.bind(target) as (...args: unknown[]) => unknown;
  target.query = (...args: unknown[]) => {
    rewriteQueryArgs(args);
    return origQuery(...args);
  };
  return target;
}

export function createPreCutoverUpgradeClient(config: pg.ClientConfig): pg.Client {
  return wrapQueryTarget(new pg.Client(config));
}

export function createPreCutoverUpgradePool(
  opts: PoolOptions & { readonly sessionRole: 'crove_app' | 'crove_worker' },
): pg.Pool {
  const { sessionRole, ...poolOpts } = opts;
  const pool = wrapQueryTarget(createPool(poolOpts));
  const authSql = `SET SESSION AUTHORIZATION ${pg.escapeIdentifier(sessionRole)}; SET search_path = pg_catalog, pg_temp`;
  const initClient = async (client: pg.PoolClient) => {
    if (!SESSION_INIT.has(client)) {
      await client.query(authSql);
      SESSION_INIT.add(client);
    } else {
      await client.query('SET search_path = pg_catalog, pg_temp');
    }
    return wrapQueryTarget(client);
  };
  const origConnect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  (pool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]) => {
    if (typeof args[0] === 'function') {
      const cb = args[0] as (err: Error, client: pg.PoolClient, done: (release?: unknown) => void) => void;
      return origConnect((err: Error, client: pg.PoolClient, done: (release?: unknown) => void) => {
        if (err || !client) return cb(err, client, done);
        void initClient(client).then(
          (wrapped) => cb(err, wrapped, done),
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
  return pool;
}
