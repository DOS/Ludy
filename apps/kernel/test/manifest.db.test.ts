// Module manifests against the catalog (plan §10 G3 "manifest matches catalog", §5.2; #1588, #1599, #1630, #1656) on
// PostgreSQL 17: after every migration, each table of a crove_* schema belongs to exactly one module manifest, under that
// manifest's schema, each table a manifest names exists, every column of those tables has a data class and every
// classified column exists, personal data the PDPL registry (#923) erases or keeps is not classified internal, and every
// permission a ludy_kernel.role_permission row grants, a command or the approval policy names, or a database function
// or policy checks is declared, with exactly the seeded rows as its default roles (manifest-permissions.ts), and every
// entity matches its table's legal_entity_id column and append-only trigger and the numbering series its table's
// triggers allocate, and every command's audit target is an entity (manifest-entities.ts). Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a
// superuser URL; each run makes its own database.
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate } from '@ludy/db/migrate';
import { PERSONAL_DATA_COLUMNS, type PersonalDataColumn, type PersonalDataHandling, type PersonalDataKind } from '@ludy/kernel';
import { DATA_CLASSES, columns, type DataClass, type ModuleManifest } from '@ludy/kernel-contract';
import { commandTargetTypes, entityProblems, numberingCalls, type NumberingCall } from './manifest-entities.ts';
import { MODULE_MANIFESTS, permissionProblems, sqlPermissionUses, staticPermissionUses, type Grant, type Manifests, type PermissionUse } from './manifest-permissions.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
// The control plane's tables in ludy_kernel (plan §3.6): no app, module or package source may name them (the
// control-plane-reads invariant), so their owner is declared here, beside the module manifests.
const CONTROL_PLANE: ModuleManifest = {
  id: 'control-plane',
  dependsOn: [],
  tables: {
    ludy_kernel: {
      // The MCP endpoint's grants (#2975): a client's name and host as it declared them, never a secret.
      agent_grant: columns(['org_id', 'id', 'user_id', 'client_id', 'client_name', 'client_host', 'scopes', 'max_risk', 'kind', 'member_id', 'oauth_grant_id', 'created_at', 'expires_at', 'revoked_at', 'last_used_at', 'created_by', 'rows_day', 'rows_used', 'drafts_day', 'drafts_used', 'engage_reads_due', 'engage_reads_told_at']),
      // The wake-up receiver of an MCP grant (#3024): the URL can carry a token in its path and the secrets are sealed; none of the three is ever returned to a member who is not an owner or admin.
      agent_grant_wake: columns(['org_id', 'id', 'grant_id', 'enabled', 'paused_reason', 'previous_until', 'secret_hint', 'schedule', 'schedule_minute', 'schedule_weekday', 'next_due_at', 'failing_since', 'consecutive_failures', 'last_delivery_at', 'last_status', 'signals_checked_at', 'created_at', 'updated_at', 'created_by'], { url: 'sensitive', secret_sealed: 'sensitive', previous_sealed: 'sensitive' }),
      // One wake-up to send (#3024): its body holds ids, dates and amounts of the org's records, no text; and the keys of the signals already sent for a grant.
      agent_wake_delivery: columns(['org_id', 'id', 'grant_id', 'type', 'status', 'attempts', 'last_code', 'created_at', 'queued_at', 'sent_at'], { body: 'sensitive' }),
      agent_wake_signal_seen: columns(['org_id', 'id', 'grant_id', 'key', 'first_seen_at', 'last_seen_at']),
      auth_email_send: columns(['id', 'client_hash', 'target_hash', 'reserved_at']),
      auth_session: columns(['user_id', 'session_id', 'status', 'first_seen_at', 'last_seen_at', 'revoked_at', 'revoked_by', 'reason', 'evidence_at']),
      // The keys of the blobs of deleted images (#2357), emptied by the worker once each object is gone: no tenant column, no personal data.
      conversation_blob_doomed: columns(['storage_key', 'queued_at', 'not_before', 'claimed_until', 'attempts']),
      conversation_deletion_request: columns(['code', 'requested_at', 'completed_at', 'connections', 'sibling_codes', 'next_attempt_at'], { user_hash: 'sensitive' }),
      // Every signed_request hash that opened or joined a Meta conversations deletion request (replay refusal, #5508).
      conversation_deletion_request_hash: columns(['code', 'seen_at'], { request_hash: 'sensitive', user_hash: 'sensitive' }),
      // Durable first-seen time of WhatsApp webhook events (#5085): only a SHA-256 key and a timestamp, no id, number or words.
      conversation_inbound_first_seen: columns(['key', 'first_seen_at']),
      conversation_inbound_pending: columns(['seq', 'provider', 'bucket_key', 'received_at', 'claimed_until', 'attempts'], { body: 'pii' }),
      // The worker's hand-off queue of gateway agent ids still to be ended after an org purge (#7291): an opaque id and retry state, no personal data.
      coworker_agent_end: columns(['org_id', 'id', 'external_agent_id', 'queued_at', 'next_attempt_at', 'failures']),
      // The org provisioning sweep's retry state (#7659): a try count and the next try time per org, no personal data.
      coworker_provision_retry: columns(['org_id', 'id', 'failures', 'next_attempt_at', 'updated_at']),
      // The Ludy extension's one-time codes and tokens (#2582): only SHA-256 hashes of secrets, a PKCE challenge, scopes and a device label.
      extension_auth_code: columns(['org_id', 'id', 'user_id', 'code_challenge_method', 'scopes', 'device_name', 'extension_id', 'created_at', 'expires_at', 'consumed_at', 'failed_attempts'], { code_hash: 'sensitive', code_challenge: 'sensitive' }),
      extension_token: columns(['org_id', 'id', 'user_id', 'device_name', 'scopes', 'created_at', 'expires_at', 'revoked_at', 'last_used_at', 'created_by', 'client'], { token_hash: 'sensitive' }),
      global_kill_switch: columns(['id', 'key', 'engaged', 'reason', 'changed_by', 'changed_at']),
      inbound_address: columns(['org_id', 'id', 'created_at', 'retired_at', 'kind'], { token: 'sensitive' }),
      inbound_pending: columns(['seq', 'blob_id', 'raw_sha256', 'size_bytes', 'received_at'], { recipient: 'sensitive' }),
      // DB-backed rate limits for /oauth/* and /mcp across API replicas (#3978): keyed only by bucket and SHA-256 hash.
      mcp_rate_limit: columns(['id', 'bucket', 'key_hash', 'created_at', 'expires_at']),
      // The embedded authorization server's records (#2975): the key is only a SHA-256, the payload holds the client's metadata and the consenting account id.
      oauth_record: columns(['model', 'grant_id', 'uid', 'created_at', 'expires_at', 'consumed_at'], { key_hash: 'sensitive', payload: 'sensitive' }),
      // Resumable storage GC cursor for prefixes with permanent live sets such as org/ (#5009): prefix name, key cursor, timestamp.
      storage_gc_cursor: columns(['prefix', 'after_key', 'updated_at']),
      stream_ticket: columns(['ticket_hash', 'user_id', 'stream_org_id', 'session_id', 'aal', 'mfa_at', 'token_expires_at', 'expires_at', 'created_at']),
      user_account: columns(['id', 'issuer', 'created_at', 'last_seen_at', 'disabled_at'], { subject: 'pii', email: 'contact', display_name: 'pii', status_reason: 'pii' }),
    },
  },
  permissions: [],
  routes: [],
  nav: [],
  entities: [],
};
// The control plane's owner and every module manifest (manifest-permissions.ts lists them).
const MANIFESTS: Manifests = {
  'control-plane': { manifest: CONTROL_PLANE, file: 'apps/kernel/test/manifest.db.test.ts (CONTROL_PLANE)' },
  ...MODULE_MANIFESTS,
};
const suite = ADMIN ? describe : describe.skip;

// What the PDPL registry's kinds allow as a column's class (#923): personal data the registry erases or keeps is never
// internal. The handlings for data that is not a person's (the org's own identity, a keyed hash, a name that only looks
// personal) leave the class free.
const CLASS_OF_KIND: Record<PersonalDataKind, readonly DataClass[]> = {
  email: ['contact'],
  phone: ['contact'],
  address: ['contact'],
  email_list: ['contact'],
  name: ['pii'],
  tax_code: ['national_id', 'national_id_if_individual'],
  // Free text a person wrote (a note's body, #1678), or optional free-text contact fields (job_title, website, #6495).
  free_text: ['pii', 'contact'],
  // A bank account number (#2402).
  account_number: ['payment'],
  national_id: ['national_id'],
  other: ['pii', 'contact', 'payment', 'national_id', 'national_id_if_individual', 'sensitive'],
};
const PERSONAL_HANDLINGS: readonly PersonalDataHandling[] = ['erase', 'keep_legal', 'keep_record'];

// schema.table.column -> class, from every manifest.
function classified(): Map<string, { cls: DataClass; file: string }> {
  const out = new Map<string, { cls: DataClass; file: string }>();
  for (const { manifest, file } of Object.values(MANIFESTS)) {
    for (const [schema, tables] of Object.entries(manifest.tables)) {
      for (const [table, cols] of Object.entries(tables)) for (const [col, cls] of Object.entries(cols)) out.set(`${schema}.${table}.${col}`, { cls, file });
    }
  }
  return out;
}

suite('module manifests against the catalog (#1588, #1599)', () => {
  const dbName = `ludy_test_manifest_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let catalog: Array<{ schema: string; table: string }> = [];
  let columnRows: Array<{ schema: string; table: string; column: string }> = [];
  let grants: Grant[] = [];
  let sqlUses: PermissionUse[] = [];
  let sqlProblems: string[] = [];
  let appendOnly = new Set<string>();
  let numbering: NumberingCall[] = [];
  let numberingProblems: string[] = [];
  let allocators: string[] = [];

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    await migrate({ adminUrl: base.toString(), dir: MIGRATIONS });
    const c = new pg.Client({ connectionString: base.toString() });
    await c.connect();
    try {
      // Tables and partitioned tables of every ludy_* or crove_* schema; partitions belong to their parent (pg-boss makes one per
      // queue at runtime).
      catalog = (
        await c.query<{ schema: string; table: string }>(
          `SELECT n.nspname AS schema, c.relname AS table FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND (n.nspname LIKE 'ludy\\_%' OR n.nspname LIKE 'crove\\_%') ORDER BY 1, 2`,
        )
      ).rows;
      columnRows = (
        await c.query<{ schema: string; table: string; column: string }>(
          `SELECT n.nspname AS schema, c.relname AS table, a.attname AS column
             FROM pg_catalog.pg_attribute a
             JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND (n.nspname LIKE 'ludy\\_%' OR n.nspname LIKE 'crove\\_%') AND a.attnum > 0 AND NOT a.attisdropped
            ORDER BY 1, 2, a.attnum`,
        )
      ).rows;
      grants = (await c.query<Grant>('SELECT role_key, permission FROM ludy_kernel.role_permission ORDER BY 1, 2')).rows;
      // The bodies of every function of a ludy_* or crove_* schema and the expressions of every row-level security policy on its
      // tables, for the permissions they check.
      const texts = (
        await c.query<{ source: string; text: string }>(
          `SELECT 'function ' || n.nspname || '.' || p.proname AS source, p.prosrc AS text
             FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
            WHERE (n.nspname LIKE 'ludy\\_%' OR n.nspname LIKE 'crove\\_%') AND p.prosrc IS NOT NULL
           UNION ALL
           SELECT 'policy ' || schemaname || '.' || tablename || '.' || policyname, COALESCE(qual, '') || ' ' || COALESCE(with_check, '')
             FROM pg_catalog.pg_policies WHERE schemaname LIKE 'ludy\\_%' OR schemaname LIKE 'crove\\_%'
           ORDER BY 1`,
        )
      ).rows;
      const read = texts.map((t) => sqlPermissionUses(t.source, t.text));
      sqlUses = read.flatMap((r) => r.uses);
      sqlProblems = read.flatMap((r) => r.problems);
      // The tables ludy_kernel.make_append_only() guards: its row trigger refuses every UPDATE and DELETE.
      appendOnly = new Set(
        (
          await c.query<{ table: string }>(
            `SELECT n.nspname || '.' || c.relname AS table
               FROM pg_catalog.pg_trigger t
               JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
               JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
               JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
               JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace
              WHERE t.tgname = 'append_only_row' AND pn.nspname = 'ludy_kernel' AND p.proname = 'reject_mutation' AND (n.nspname LIKE 'ludy\\_%' OR n.nspname LIKE 'crove\\_%')`,
          )
        ).rows.map((r) => r.table),
      );
      // The numbering series (#1401) the triggers on ludy_* / crove_* tables allocate their rows' numbers in.
      const triggers = (
        await c.query<{ table: string; by: string; body: string }>(
          `SELECT n.nspname || '.' || c.relname AS table, 'trigger ' || t.tgname || ' (' || pn.nspname || '.' || p.proname || ')' AS by, p.prosrc AS body
             FROM pg_catalog.pg_trigger t
             JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_catalog.pg_proc p ON p.oid = t.tgfoid
             JOIN pg_catalog.pg_namespace pn ON pn.oid = p.pronamespace
            WHERE NOT t.tgisinternal AND (n.nspname LIKE 'ludy\\_%' OR n.nspname LIKE 'crove\\_%') AND p.prosrc LIKE '%ludy\\_kernel.number\\_allocate(%'
            ORDER BY 1, 2`,
        )
      ).rows;
      for (const t of triggers) {
        const found = numberingCalls(t.table, t.by, t.body);
        numbering.push(...found.calls);
        numberingProblems.push(...found.problems);
      }
      // Every other function that allocates numbers: the commands' definer only (ctx.numbering.allocate).
      allocators = (
        await c.query<{ fn: string }>(
          `SELECT n.nspname || '.' || p.proname AS fn FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
            WHERE p.prosrc LIKE '%ludy\\_kernel.number\\_allocate(%' AND p.prorettype <> 'pg_catalog.trigger'::pg_catalog.regtype ORDER BY 1`,
        )
      ).rows.map((r) => r.fn);
    } finally {
      await c.end();
    }
  }, 300_000);

  afterAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('gives every crove_* table exactly one owning module', () => {
    const owners = new Map<string, string[]>();
    for (const [id, { manifest }] of Object.entries(MANIFESTS)) {
      for (const [schema, tables] of Object.entries(manifest.tables)) for (const t of Object.keys(tables)) owners.set(`${schema}.${t}`, [...(owners.get(`${schema}.${t}`) ?? []), id]);
    }
    const unowned = catalog.filter((r) => !owners.has(`${r.schema}.${r.table}`)).map((r) => `${r.schema}.${r.table}`);
    const schemaOwner = (schema: string) => Object.entries(MANIFESTS).find(([, m]) => schema in m.manifest.tables)?.[1]?.file ?? 'the manifest of the module that owns the schema';
    expect(
      unowned.map((t) => `${t}: add it to ${schemaOwner(t.split('.')[0] as string)}`),
      'tables no module manifest names (plan §5.2): add each to its module manifest',
    ).toEqual([]);
    const shared = [...owners.entries()].filter(([, ids]) => ids.length > 1).map(([t, ids]) => `${t}: ${ids.join(', ')}`);
    expect(shared, 'tables named by more than one manifest').toEqual([]);
  });

  it('names no table that does not exist', () => {
    const existing = new Set(catalog.map((r) => `${r.schema}.${r.table}`));
    const missing: string[] = [];
    for (const { manifest, file } of Object.values(MANIFESTS)) {
      for (const [schema, tables] of Object.entries(manifest.tables)) for (const t of Object.keys(tables)) if (!existing.has(`${schema}.${t}`)) missing.push(`${schema}.${t} (${file})`);
    }
    expect(missing, 'manifest entries for tables the migrations do not create: remove them').toEqual([]);
  });

  it('classifies every column of every crove_* table, and no column that does not exist (plan §5.2)', () => {
    expect(columnRows.length).toBeGreaterThan(1000);
    const known = classified();
    const tableFile = new Map<string, string>();
    for (const { manifest, file } of Object.values(MANIFESTS)) for (const [schema, tables] of Object.entries(manifest.tables)) for (const t of Object.keys(tables)) tableFile.set(`${schema}.${t}`, file);
    const unclassified = columnRows
      .filter((r) => tableFile.has(`${r.schema}.${r.table}`) && !known.has(`${r.schema}.${r.table}.${r.column}`))
      .map((r) => `${r.schema}.${r.table}.${r.column}: classify it in ${tableFile.get(`${r.schema}.${r.table}`)}`);
    expect(unclassified, 'columns with no data class: list each under its table, internal or with its class').toEqual([]);
    const existing = new Set(columnRows.map((r) => `${r.schema}.${r.table}.${r.column}`));
    const stale = [...known.entries()].filter(([key]) => !existing.has(key)).map(([key, { file }]) => `${key} (${file})`);
    expect(stale, 'classified columns the migrations do not create: remove them').toEqual([]);
  });

  it('agrees with the personal-data registry (#923)', () => {
    const known = classified();
    const wrong: string[] = [];
    for (const [key, entry] of Object.entries(PERSONAL_DATA_COLUMNS) as Array<[string, PersonalDataColumn]>) {
      const cls = known.get(key)?.cls;
      if (!cls) continue; // A missing column fails the registry's own invariant test.
      const handlings = [entry.handling, ...(entry.override ? [entry.override.handling] : [])];
      if (!handlings.some((h) => PERSONAL_HANDLINGS.includes(h))) continue;
      if (!CLASS_OF_KIND[entry.kind].includes(cls)) wrong.push(`${key}: ${cls}, but the registry holds it as ${entry.kind} (${entry.handling}); expected ${CLASS_OF_KIND[entry.kind].join(' or ')}`);
    }
    expect(wrong, 'personal data classified as something else').toEqual([]);
  });

  it('declares every permission a role grants or something checks, with the seeded rows as its default roles (#1630)', () => {
    const { uses, problems } = staticPermissionUses();
    expect(problems).toEqual([]);
    // Every function and policy names its permissions in a form the scan attributes (#1641).
    expect(sqlProblems, 'database functions or policies that name a permission the manifest check cannot read').toEqual([]);
    // The database names six permissions on main: unlock_period(), the accountant preset's chief accountant guard,
    // vat_return_filed_guard (#1508), the conversation core's read and write of private messages (#2303, #2331) and ctx_vy_use (vy.use, ADR-0049).
    expect([...new Set(sqlUses.map((u) => u.permission))].sort()).toEqual(['finance.period.unlock', 'finance.proposal.approve', 'finance.vat.file', 'kernel.conversation.direct.read', 'kernel.conversation.direct.write', 'vy.use']);
    expect(grants.length).toBeGreaterThan(0);
    expect(
      permissionProblems(MANIFESTS, { uses: [...uses, ...sqlUses], grants }),
      'permissions the manifests do not declare as the migrations grant and the code checks them',
    ).toEqual([]);
  });

  it('declares every entity as its table, its numbering series and the commands name it (#1656)', () => {
    expect(numberingProblems).toEqual([]);
    // The voucher triggers number on main (#1401); a series numbered through ctx.numbering.allocate has no trigger, and
    // its first command extends this check.
    expect(numbering.map((n) => `${n.table} ${n.docType} ${n.targetType}`)).toEqual([
      'ludy_finance.cash_voucher finance.cash_voucher.<voucher_type> finance.cash_voucher',
      'ludy_finance.journal_voucher finance.journal_voucher finance.journal_voucher',
    ]);
    expect(allocators).toEqual(['ludy_kernel.allocate_number']);
    expect(appendOnly.has('ludy_finance.journal_entry')).toBe(true);
    const cols = new Map<string, Set<string>>();
    for (const r of columnRows) cols.set(`${r.schema}.${r.table}`, (cols.get(`${r.schema}.${r.table}`) ?? new Set()).add(r.column));
    const targets = commandTargetTypes();
    expect(targets.problems).toEqual([]);
    expect(
      entityProblems(MANIFESTS, { columns: cols, appendOnly, numbering }, targets.uses),
      'entities that do not match the catalog or the commands (plan §5.2): change the manifest',
    ).toEqual([]);
  });

  it('keeps each manifest sorted, one schema per module except the kernel infrastructure', () => {
    for (const { manifest, file } of Object.values(MANIFESTS)) {
      for (const tables of Object.values(manifest.tables)) expect(Object.keys(tables), file).toEqual(Object.keys(tables).sort());
      const types = manifest.entities.map((e) => e.type);
      expect(types, file).toEqual([...types].sort());
    }
    for (const id of ['finance', 'social', 'crm', 'notes']) expect(Object.keys(MANIFESTS[id]!.manifest.tables), id).toEqual([`ludy_${id}`]);
  });
});

describe('columns()', () => {
  it('makes the listed columns internal and refuses a column given two classes', () => {
    expect(columns(['id', 'org_id'], { email: 'contact' })).toEqual({ id: 'internal', org_id: 'internal', email: 'contact' });
    expect(() => columns(['email'], { email: 'contact' })).toThrow(/email/);
    expect(columns(['id'], Object.fromEntries([['constructor', 'pii' as const]]))).toEqual(Object.fromEntries([['id', 'internal'], ['constructor', 'pii']]));
    expect(DATA_CLASSES).toContain('national_id_if_individual');
  });
});
