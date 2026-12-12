// SPDX-License-Identifier: AGPL-3.0-only
// Database and runtime invariants for filling a missing contact email or phone from an Inbox conversation (#6626, epic #3857, ADR-0051):
// - ludy_kernel.mcp_write_row_ok allows narrow null-fill UPDATEs on ludy_kernel.party only with version = old.version + 1, unmerged (duplicate_of IS NULL),
//   not forgotten (name <> 'Đã xóa theo yêu cầu'), never overwriting a non-null email/phone, never clearing a field, and touching no other column;
// - in the live sealed mcp_engage_write context, agent_write_guard enforces the same bounds row by row;
// - kernel.mcp.party_fill_contact validates email/phone deterministically, verifies the conversation under RLS, honours erasure (both ERASED_PARTY_NAME and
//   erased contact_point rows), refuses merged duplicates and overwrites with zero write, refuses read-only and member-bound grants, and keeps raw PII out
//   of audit_event and activity.summary.
// Part of the invariant suite; imports only package code under test and ./fixtures/*. Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb } from '@ludy/db';
import { migrate } from '@ludy/db/migrate';
import { ERASED_PARTY_NAME, createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { DomainError, Runtime, type UserActor } from '@ludy/kernel-runtime';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';
import { createDbClient, createDbPool, resolveDbIdentifiers, setActiveRolePasswords, type DbIdentifiers } from './fixtures/db-identifiers.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;
const ENGAGE = 'ludy.engage.write';
const REFUSED = /AGENT_FORBIDDEN|[A-Z_]+_FORBIDDEN|permission denied|row-level security|violates|NO_ROW/;

suite('filling missing contact details via MCP (#6626)', () => {
  const dbName = `ludy_test_mcp_party_fill_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let dbIds: DbIdentifiers | undefined;
  const pools: pg.Pool[] = [];
  let runtime: Runtime;
  let orgA = '';
  let orgB = '';
  const users = { ownerA: '', adminA: '', memberA: '', ownerB: '' };
  let channelA = '';
  let channelB = '';
  let identA = '';
  let identB = '';
  let convUnlinkedA = '';
  let convLinkedA = '';
  let convOtherPartyA = '';
  let convB = '';
  // Step 0 (#8311): true once the per-field trust-mark migration (`email_trust`, `email_source_conversation_id`, `phone_trust`, `phone_source_conversation_id`) has landed.
  let hasTrustCols = false;

  async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const c = createDbClient({ connectionString: adminUrl }, dbIds);
    await c.connect();
    try {
      return await fn(c);
    } finally {
      await c.end();
    }
  }
  const q = <R extends pg.QueryResultRow = pg.QueryResultRow>(text: string, params: unknown[] = []) => admin((c) => c.query<R>(text, params));
  const asApp = async () => {
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const c = createDbClient({ connectionString: url.toString() }, dbIds);
    await c.connect();
    return c;
  };
  async function grant(org: string, user: string, scopes: string[] = ['ludy.read', ENGAGE], kind: 'company' | 'member' = 'company') {
    const id = randomUUID();
    await q(
      `INSERT INTO ludy_kernel.agent_grant (org_id, id, user_id, client_id, client_name, client_host, scopes, oauth_grant_id, created_at, expires_at, created_by, kind, member_id)
       VALUES ($1, $2, $3, $5, 'Dy test client', 'client.example.com', $6::text[], $4, now(), now() + interval '30 days', $3, $7, $8)`,
      [org, id, user, `oauth-${id}`, `client-${id}`, scopes, kind, kind === 'member' ? user : null],
    );
    return id;
  }
  const mcpActor = (userId: string, grantId: string, scopes: string[] = ['ludy.read', ENGAGE], kind: 'company' | 'member' = 'company'): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal1',
    mcp: { grantId, clientId: `client-${grantId}`, clientName: 'Dy test client', scopes, kind },
  });
  async function refusal(promise: Promise<unknown>): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      return error as DomainError;
    }
    throw new Error('expected a refusal');
  }
  async function inWrite<T>(grantId: string, fn: (attempt: (sql: string, params?: unknown[]) => Promise<string | null>, c: pg.Client) => Promise<T>): Promise<T> {
    const c = await asApp();
    try {
      await c.query('BEGIN');
      await c.query(`SELECT ludy_kernel.enter_mcp_company_write_context($1::uuid, $2::uuid, $3::text)`, [orgA, grantId, ENGAGE]);
      let n = 0;
      const attempt = async (sqlText: string, params: unknown[] = []) => {
        const sp = `sp_${n++}`;
        await c.query(`SAVEPOINT ${sp}`);
        try {
          const done = await c.query(sqlText, params);
          await c.query(`RELEASE SAVEPOINT ${sp}`);
          return /^\s*(UPDATE|DELETE)/i.test(sqlText) && done.rowCount === 0 ? 'NO_ROW' : null;
        } catch (error) {
          await c.query(`ROLLBACK TO SAVEPOINT ${sp}`);
          return (error as Error).message;
        }
      };
      return await fn(attempt, c);
    } finally {
      await c.query('ROLLBACK').catch(() => {});
      await c.end();
    }
  }
  async function createParty(org: string, fields: { name?: string; email?: string | null; phone?: string | null; duplicateOf?: string | null } = {}) {
    const id = randomUUID();
    await q(
      `INSERT INTO ludy_kernel.party (org_id, id, kind, name, email, phone, duplicate_of, source_trust)
       VALUES ($1, $2, 'person', $3, $4, $5, $6, 'user')`,
      [org, id, fields.name ?? 'Khách hàng', fields.email ?? null, fields.phone ?? null, fields.duplicateOf ?? null],
    );
    return id;
  }
  async function seedInboundMessage(convId: string, body: string, seq = 1) {
    await q(
      `INSERT INTO ludy_kernel.conversation_message (org_id, id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, body, tainted, author_identity_id)
       VALUES ($1, $2, $3, $4, 'direct', $5, 'in', now(), 'contact', $6, true, $7)`,
      [orgA, randomUUID(), convId, channelA, seq, body, identA],
    );
  }
  // A person-linked conversation with an inbound customer message showing the contact details under test (#8311: passes both before and after Step 1 requires a person's link and thread evidence).
  async function linkedThreadFor(partyId: string, body: string): Promise<string> {
    const convId = randomUUID();
    await q(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, last_seq, last_message_at, last_inbound_at)
       VALUES ($1, $2, $3, 'direct', $4, $5, $6, 'person', 1, now(), now())`,
      [orgA, convId, channelA, `t-${convId}`, identA, partyId],
    );
    await seedInboundMessage(convId, body, 1);
    return convId;
  }

  beforeAll(async () => {
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();
    const base = new URL(ADMIN);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    dbIds = await resolveDbIdentifiers(adminUrl);
    hasTrustCols =
      (
        await q<{ ok: boolean }>(
          `SELECT EXISTS (
             SELECT 1 FROM pg_catalog.pg_attribute a
             JOIN pg_catalog.pg_class c ON c.oid = a.attrelid
             JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'ludy_kernel' AND c.relname = 'party' AND a.attname = 'email_trust' AND NOT a.attisdropped
           ) AS ok`,
        )
      ).rows[0]?.ok === true;
    await setActiveRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' }, dbIds);
    const url = new URL(adminUrl);
    url.username = dbIds ? dbIds.roleName('ludy_app') : 'ludy_app';
    url.password = 'test-app-pw';
    const pool = createDbPool({ connectionString: url.toString(), max: 4 }, dbIds);
    pools.push(pool);
    const db = createDb(pool);
    runtime = new Runtime(db, { manifests: TEST_MANIFESTS }).register({
      commands: [...kernelCommands],
      queries: [...kernelQueries({ inboundDomain: 'in.test' })],
    });
    for (const key of Object.keys(users) as Array<keyof typeof users>) {
      users[key] = await upsertIdentity(db, { issuer: 'mcp-party-fill', subject: key, email: `${key}@mcp-party-fill.test`, name: null });
    }
    orgA = (await createOrg(runtime, { type: 'user', userId: users.ownerA, aal: 'aal1' }, 'Org A')).orgId;
    orgB = (await createOrg(runtime, { type: 'user', userId: users.ownerB, aal: 'aal1' }, 'Org B')).orgId;
    await q(`INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')`, [orgA, users.adminA, users.memberA]);

    channelA = randomUUID();
    channelB = randomUUID();
    identA = randomUUID();
    identB = randomUUID();
    convUnlinkedA = randomUUID();
    convLinkedA = randomUUID();
    convOtherPartyA = randomUUID();
    convB = randomUUID();
    const otherPartyA = await createParty(orgA, { name: 'Khách khác' });

    await q(
      `INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by)
       VALUES ($1, $2, 'facebook_page', 'ext-a', 'Trang A', $3), ($4, $5, 'facebook_page', 'ext-b', 'Trang B', $6)`,
      [orgA, channelA, users.ownerA, orgB, channelB, users.ownerB],
    );
    await q(
      `INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, display_name)
       VALUES ($1, $2, 'facebook', 'u-a-1', 'Khách A'), ($3, $4, 'facebook', 'u-b-1', 'Khách B')`,
      [orgA, identA, orgB, identB],
    );
    await q(
      `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, last_seq, last_message_at, last_inbound_at)
       VALUES
         ($1, $2, $3, 'direct', 't-unlinked', $4, NULL, NULL, 1, now(), now()),
         ($1, $5, $3, 'direct', 't-linked', $4, NULL, NULL, 1, now(), now()),
         ($1, $6, $3, 'direct', 't-other', $4, $7, 'person', 1, now(), now()),
         ($8, $9, $10, 'direct', 't-b', $11, NULL, NULL, 1, now(), now())`,
      [orgA, convUnlinkedA, channelA, identA, convLinkedA, convOtherPartyA, otherPartyA, orgB, convB, channelB, identB],
    );
  }, 240_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end()));
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await root.end();
  });

  it('pins mcp_write_row_ok and live agent_write_guard bounds on ludy_kernel.party', async () => {
    const ok = async (kind: string, op: string, oldRow: object | null, newRow: object | null): Promise<boolean> => {
      const { rows } = await q<{ ok: boolean }>(
        `SELECT ludy_kernel.mcp_write_row_ok($1, 'ludy_kernel.party', $2, $3::jsonb, $4::jsonb, $5::uuid) AS ok`,
        [kind, op, oldRow && JSON.stringify(oldRow), newRow && JSON.stringify(newRow), users.ownerA],
      );
      return rows[0]?.ok === true;
    };
    const base = hasTrustCols
      ? {
          name: 'Khách A',
          email: null,
          email_trust: null,
          email_source_conversation_id: null,
          phone: null,
          phone_trust: null,
          phone_source_conversation_id: null,
          duplicate_of: null,
          erased_at: null,
          version: 1,
          updated_at: '2026-12-05T00:00:00Z',
        }
      : { name: 'Khách A', email: null, phone: null, duplicate_of: null, erased_at: null, version: 1, updated_at: '2026-12-05T00:00:00Z' };
    const emailMark = hasTrustCols ? { email_trust: 'unverified', email_source_conversation_id: convLinkedA } : {};
    const phoneMark = hasTrustCols ? { phone_trust: 'unverified', phone_source_conversation_id: convLinkedA } : {};
    expect(await ok('mcp_engage_write', 'INSERT', null, { source_trust: 'external', erased_at: null })).toBe(true);
    expect(await ok('mcp_engage_write', 'INSERT', null, { source_trust: 'external', erased_at: '2026-12-05T00:00:00Z' })).toBe(false);
    expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, email: 'a@example.com', ...emailMark, version: 2, updated_at: '2026-12-05T00:01:00Z' })).toBe(true);
    expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, phone: '0901234567', ...phoneMark, version: 2 })).toBe(true);
    expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, email: 'a@example.com', ...emailMark, phone: '0901234567', ...phoneMark, version: 2 })).toBe(true);
    expect(await ok('mcp_engage_write', 'UPDATE', { ...base, search: "'khach':1" }, { ...base, search: null, email: 'a@example.com', ...emailMark, version: 2 })).toBe(true);
    if (hasTrustCols) {
      // Once per-field trust marks exist (#8311), MCP INSERT with email/phone and MCP UPDATE fills must carry `unverified` (and source conversation on UPDATE), and existing trust marks cannot be forged or cleared.
      expect(await ok('mcp_engage_write', 'INSERT', null, { source_trust: 'external', erased_at: null, email: 'a@example.com', email_trust: 'unverified', email_source_conversation_id: null, phone: null, phone_trust: null, phone_source_conversation_id: null })).toBe(true);
      expect(await ok('mcp_engage_write', 'INSERT', null, { source_trust: 'external', erased_at: null, email: 'a@example.com', email_trust: null, email_source_conversation_id: null, phone: null, phone_trust: null, phone_source_conversation_id: null })).toBe(false);
      expect(await ok('mcp_engage_write', 'INSERT', null, { source_trust: 'external', erased_at: null, email: 'a@example.com', email_trust: 'user', email_source_conversation_id: null, phone: null, phone_trust: null, phone_source_conversation_id: null })).toBe(false);
      expect(await ok('mcp_engage_write', 'INSERT', null, { source_trust: 'external', erased_at: null, email: null, email_trust: 'unverified', email_source_conversation_id: null, phone: null, phone_trust: null, phone_source_conversation_id: null })).toBe(false);
      expect(await ok('mcp_engage_write', 'INSERT', null, { source_trust: 'external', erased_at: null, email: null, email_trust: null, email_source_conversation_id: null, phone: '0901234567', phone_trust: 'unverified', phone_source_conversation_id: null })).toBe(true);
      expect(await ok('mcp_engage_write', 'INSERT', null, { source_trust: 'external', erased_at: null, email: null, email_trust: null, email_source_conversation_id: null, phone: '0901234567', phone_trust: null, phone_source_conversation_id: null })).toBe(false);
      expect(await ok('mcp_engage_write', 'INSERT', null, { source_trust: 'external', erased_at: null, email: null, email_trust: null, email_source_conversation_id: null, phone: '0901234567', phone_trust: 'verified', phone_source_conversation_id: null })).toBe(false);
      expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, email: 'a@example.com', version: 2 })).toBe(false);
      expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, email: 'a@example.com', email_trust: 'unverified', version: 2 })).toBe(false);
      expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, email: 'a@example.com', email_trust: 'user', email_source_conversation_id: convLinkedA, version: 2 })).toBe(false);
      expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, phone: '0901234567', version: 2 })).toBe(false);
      expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, phone: '0901234567', phone_trust: 'unverified', version: 2 })).toBe(false);
      expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, phone: '0901234567', phone_trust: 'verified', phone_source_conversation_id: convLinkedA, version: 2 })).toBe(false);
      expect(await ok('mcp_engage_write', 'UPDATE', { ...base, email: 'old@example.com', ...emailMark }, { ...base, email: 'old@example.com', email_trust: null, email_source_conversation_id: null, phone: '0901234567', ...phoneMark, version: 2 })).toBe(false);
      expect(await ok('mcp_engage_write', 'UPDATE', { ...base, email: 'old@example.com', ...emailMark }, { ...base, email: 'old@example.com', email_trust: 'unverified', email_source_conversation_id: randomUUID(), phone: '0901234567', ...phoneMark, version: 2 })).toBe(false);
    }
    // Refuses missing version bump, overwrites, clearing, other columns, forged search, merged duplicates, erased parties, no-ops, and other contexts.
    expect(await ok('mcp_engage_write', 'UPDATE', { ...base, search: "'khach':1" }, { ...base, search: "'forged':1", email: 'a@example.com', ...emailMark, version: 2 })).toBe(false);
    expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, email: 'a@example.com', ...emailMark, version: 1 })).toBe(false);
    expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, email: 'a@example.com', ...emailMark, version: 3 })).toBe(false);
    expect(await ok('mcp_engage_write', 'UPDATE', { ...base, email: 'old@example.com' }, { ...base, email: 'new@example.com', ...emailMark, version: 2 })).toBe(false);
    expect(await ok('mcp_engage_write', 'UPDATE', { ...base, phone: '0901111111' }, { ...base, phone: '0902222222', ...phoneMark, version: 2 })).toBe(false);
    expect(await ok('mcp_engage_write', 'UPDATE', { ...base, email: 'old@example.com' }, { ...base, email: null, version: 2 })).toBe(false);
    expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, name: 'Đổi tên', email: 'a@example.com', ...emailMark, version: 2 })).toBe(false);
    expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, tax_code: '0101234564', email: 'a@example.com', ...emailMark, version: 2 })).toBe(false);
    expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, source_trust: 'user', email: 'a@example.com', ...emailMark, version: 2 })).toBe(false);
    expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, erased_at: '2026-12-05T00:01:00Z', email: 'a@example.com', ...emailMark, version: 2 })).toBe(false);
    expect(await ok('mcp_engage_write', 'UPDATE', { ...base, duplicate_of: randomUUID() }, { ...base, duplicate_of: randomUUID(), email: 'a@example.com', ...emailMark, version: 2 })).toBe(false);
    expect(await ok('mcp_engage_write', 'UPDATE', { ...base, erased_at: '2026-12-05T00:00:00Z' }, { ...base, erased_at: '2026-12-05T00:00:00Z', email: 'a@example.com', ...emailMark, version: 2 })).toBe(false);
    expect(await ok('mcp_engage_write', 'UPDATE', { ...base, name: ERASED_PARTY_NAME }, { ...base, name: ERASED_PARTY_NAME, email: 'a@example.com', ...emailMark, version: 2 })).toBe(false);
    expect(await ok('mcp_engage_write', 'UPDATE', base, { ...base, version: 2 })).toBe(false);
    expect(await ok('mcp_ads_draft', 'UPDATE', base, { ...base, email: 'a@example.com', ...emailMark, version: 2 })).toBe(false);
    expect(await ok('mcp_engage_write', 'DELETE', base, null)).toBe(false);

    // Live SQL guard inside enter_mcp_company_write_context.
    const g = await grant(orgA, users.ownerA);
    const keepId = await createParty(orgA, { name: 'Giữ lại' });
    const partyId = await createParty(orgA, { name: 'Khách thật', email: 'co@example.com' });
    const dupId = await createParty(orgA, { name: 'Khách trùng', duplicateOf: keepId });
    const erasedId = await createParty(orgA, { name: ERASED_PARTY_NAME });
    const convPartyLive = await linkedThreadFor(partyId, 'Sdt 0901234567');
    const convKeepLive = await linkedThreadFor(keepId, 'Email a@example.com doi@example.com x@example.com');
    await inWrite(g, async (attempt) => {
      if (hasTrustCols) {
        expect(
          await attempt(
            `UPDATE ludy_kernel.party SET phone = '0901234567', phone_trust = 'unverified', phone_source_conversation_id = $3, version = version + 1, updated_at = now() WHERE org_id = $1 AND id = $2`,
            [orgA, partyId, convPartyLive],
          ),
        ).toBeNull();
        const missingTrust = await attempt(
          `UPDATE ludy_kernel.party SET email = 'unmarked@example.com', version = version + 1, updated_at = now() WHERE org_id = $1 AND id = $2`,
          [orgA, keepId],
        );
        expect(missingTrust, 'live fill omitting email_trust').not.toBeNull();
        expect(missingTrust as string, 'live fill omitting email_trust').toMatch(REFUSED);
        const missingSource = await attempt(
          `UPDATE ludy_kernel.party SET email = 'nosrc@example.com', email_trust = 'unverified', version = version + 1, updated_at = now() WHERE org_id = $1 AND id = $2`,
          [orgA, keepId],
        );
        expect(missingSource, 'live fill omitting email_source_conversation_id').not.toBeNull();
        expect(missingSource as string, 'live fill omitting email_source_conversation_id').toMatch(REFUSED);
      } else {
        expect(await attempt(`UPDATE ludy_kernel.party SET phone = '0901234567', version = version + 1, updated_at = now() WHERE org_id = $1 AND id = $2`, [orgA, partyId])).toBeNull();
      }
      const markKeepSql = hasTrustCols ? `, email_trust = 'unverified', email_source_conversation_id = '${convKeepLive}'::uuid` : '';
      const markPartySql = hasTrustCols ? `, email_trust = 'unverified', email_source_conversation_id = '${convPartyLive}'::uuid` : '';
      for (const [label, sqlText, params] of [
        ['without version bump', `UPDATE ludy_kernel.party SET email = 'doi@example.com'${markKeepSql} WHERE org_id = $1 AND id = $2`, [orgA, keepId]],
        ['overwriting existing email', `UPDATE ludy_kernel.party SET email = 'khac@example.com'${markPartySql}, version = version + 1 WHERE org_id = $1 AND id = $2`, [orgA, partyId]],
        ['changing name', `UPDATE ludy_kernel.party SET name = 'Đổi tên', email = 'a@example.com'${markKeepSql}, version = version + 1 WHERE org_id = $1 AND id = $2`, [orgA, keepId]],
        ['changing tax_code', `UPDATE ludy_kernel.party SET tax_code = '0312345678', email = 'a@example.com'${markKeepSql}, version = version + 1 WHERE org_id = $1 AND id = $2`, [orgA, keepId]],
        ['changing source_trust', `UPDATE ludy_kernel.party SET source_trust = 'external', email = 'x@example.com'${markKeepSql}, version = version + 1 WHERE org_id = $1 AND id = $2`, [orgA, keepId]],
        ['changing duplicate_of', `UPDATE ludy_kernel.party SET duplicate_of = $3, email = 'x@example.com'${markKeepSql}, version = version + 1 WHERE org_id = $1 AND id = $2`, [orgA, keepId, partyId]],
        ['updating merged duplicate', `UPDATE ludy_kernel.party SET email = 'x@example.com'${markKeepSql}, version = version + 1 WHERE org_id = $1 AND id = $2`, [orgA, dupId]],
        ['updating erased contact', `UPDATE ludy_kernel.party SET email = 'x@example.com'${markKeepSql}, version = version + 1 WHERE org_id = $1 AND id = $2`, [orgA, erasedId]],
      ] as const) {
        const res = await attempt(sqlText, [...params]);
        expect(res, label).not.toBeNull();
        expect(res as string, label).toMatch(REFUSED);
      }
    });
  });

  it('fills missing phone, email, or both via kernel.mcp.party_fill_contact and keeps raw PII out of audit and activity', async () => {
    const g = await grant(orgA, users.ownerA);
    const actor = mcpActor(users.ownerA, g);

    const partyOne = await createParty(orgA, { name: 'Chị Lan' });
    // A person's link with inbound customer evidence: since #8188/#8311 an MCP fill trusts only a thread whose customer link a person made and whose messages/sender show the value.
    await q(`UPDATE ludy_kernel.conversation SET party_id = $3, party_linked_by = 'person' WHERE org_id = $1 AND id = $2`, [orgA, convLinkedA, partyOne]);
    await seedInboundMessage(convLinkedA, 'Số điện thoại của chị là 090 123 4567 và email lan.nguyen@example.com nhé');
    const phoneInput = ' 090 123 4567 ';
    const r1 = await runtime.execute<{ partyId: string; version: number; filledFields: string[] }>(
      'kernel.mcp.party_fill_contact',
      { partyId: partyOne, conversationId: convLinkedA, phone: phoneInput },
      { actor, orgId: orgA },
    );
    expect(r1).toEqual({ partyId: partyOne, version: 2, filledFields: ['phone'] });

    const emailInput = ' lan.nguyen@example.com ';
    const r2 = await runtime.execute<{ partyId: string; version: number; filledFields: string[] }>(
      'kernel.mcp.party_fill_contact',
      { partyId: partyOne, conversationId: convLinkedA, email: emailInput },
      { actor, orgId: orgA },
    );
    expect(r2).toEqual({ partyId: partyOne, version: 3, filledFields: ['email'] });

    const rowOne = (await q<{ email: string; phone: string; version: number }>(`SELECT email, phone, version FROM ludy_kernel.party WHERE id = $1`, [partyOne])).rows[0];
    expect(rowOne).toEqual({ email: 'lan.nguyen@example.com', phone: '090 123 4567', version: 3 });
    if (hasTrustCols) {
      const trustOne = (
        await q<{ email_trust: string | null; email_source_conversation_id: string | null; phone_trust: string | null; phone_source_conversation_id: string | null }>(
          `SELECT email_trust, email_source_conversation_id, phone_trust, phone_source_conversation_id FROM ludy_kernel.party WHERE id = $1`,
          [partyOne],
        )
      ).rows[0];
      expect(trustOne).toEqual({
        email_trust: 'unverified',
        email_source_conversation_id: convLinkedA,
        phone_trust: 'unverified',
        phone_source_conversation_id: convLinkedA,
      });
    }

    // Filling both at once from a person-linked conversation with matching inbound customer details (#8311: unlinked threads are refused once Step 1 lands).
    const partyTwo = await createParty(orgA, { name: 'Anh Minh' });
    const bothEmail = 'minh.tran@example.com';
    const bothPhone = '+84 912 345 678';
    const convLinkedTwoA = await linkedThreadFor(partyTwo, `Liên hệ anh qua ${bothEmail} hoặc ${bothPhone}`);
    const r3 = await runtime.execute<{ partyId: string; version: number; filledFields: string[] }>(
      'kernel.mcp.party_fill_contact',
      { partyId: partyTwo, conversationId: convLinkedTwoA, email: bothEmail, phone: bothPhone },
      { actor, orgId: orgA },
    );
    expect(r3).toEqual({ partyId: partyTwo, version: 2, filledFields: ['email', 'phone'] });

    if (hasTrustCols) {
      // Step 1 (#8311): direct fill refuses an unlinked thread, a grant-linked thread (even with matching customer and evidence),
      // values absent from a person-linked thread, and multi-field fills where only one field appears in the thread.
      const partyThree = await createParty(orgA, { name: 'Chị Hương' });
      await seedInboundMessage(convUnlinkedA, 'Email huong@example.com sdt 0900000009');
      const errUnlinked = await refusal(
        runtime.execute('kernel.mcp.party_fill_contact', { partyId: partyThree, conversationId: convUnlinkedA, email: 'huong@example.com' }, { actor, orgId: orgA }),
      );
      expect([errUnlinked.status, errUnlinked.code]).toEqual([409, 'CONVERSATION_NOT_LINKED']);
      const convGrantThree = randomUUID();
      await q(
        `INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, last_seq, last_message_at, last_inbound_at)
         VALUES ($1, $2, $3, 'direct', $4, $5, $6, 'grant', 1, now(), now())`,
        [orgA, convGrantThree, channelA, `t-${convGrantThree}`, identA, partyThree],
      );
      await seedInboundMessage(convGrantThree, 'Email huong@example.com sdt 0900000009');
      const errGrantLinked = await refusal(
        runtime.execute('kernel.mcp.party_fill_contact', { partyId: partyThree, conversationId: convGrantThree, email: 'huong@example.com' }, { actor, orgId: orgA }),
      );
      expect([errGrantLinked.status, errGrantLinked.code]).toEqual([409, 'CONVERSATION_LINK_UNCONFIRMED']);
      const convThree = await linkedThreadFor(partyThree, 'Chị cần báo giá gói cơ bản, email huong@example.com');
      const errNoEvidence = await refusal(
        runtime.execute('kernel.mcp.party_fill_contact', { partyId: partyThree, conversationId: convThree, email: 'forged@example.com' }, { actor, orgId: orgA }),
      );
      expect([errNoEvidence.status, errNoEvidence.code]).toEqual([422, 'CONTACT_NOT_IN_CONVERSATION']);
      // Email appears in the thread, but phone does not: atomic refusal with zero write.
      const errPartialEvidence = await refusal(
        runtime.execute(
          'kernel.mcp.party_fill_contact',
          { partyId: partyThree, conversationId: convThree, email: 'huong@example.com', phone: '0900000008' },
          { actor, orgId: orgA },
        ),
      );
      expect([errPartialEvidence.status, errPartialEvidence.code]).toEqual([422, 'CONTACT_NOT_IN_CONVERSATION']);
      expect((await q<{ email: string | null; phone: string | null; version: number }>(`SELECT email, phone, version FROM ludy_kernel.party WHERE id = $1`, [partyThree])).rows[0]).toEqual({
        email: null,
        phone: null,
        version: 1,
      });
    }

    // Audit & timeline carry ids and field names only, zero raw email or phone.
    const audits = (
      await q<{ detail: Record<string, unknown> }>(
        `SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'kernel.mcp.party_fill_contact' AND outcome = 'ok' ORDER BY id`,
        [orgA],
      )
    ).rows;
    expect(audits).toHaveLength(3);
    expect(audits[0]?.detail).toMatchObject({ mcpCall: true, mcpGrant: g, partyId: partyOne, conversationId: convLinkedA, filledFields: ['phone'] });
    expect(audits[2]?.detail).toMatchObject({ mcpCall: true, mcpGrant: g, partyId: partyTwo, conversationId: convLinkedTwoA, filledFields: ['email', 'phone'] });
    const auditBlob = JSON.stringify(audits);
    for (const pii of ['090 123 4567', 'lan.nguyen@example.com', 'minh.tran@example.com', '+84 912 345 678']) {
      expect(auditBlob).not.toContain(pii);
    }
    const activities = (
      await q<{ summary: string; actor_id: string | null; agent_id: string | null; actor_origin: string }>(
        `SELECT summary, actor_id, agent_id, actor_origin FROM ludy_kernel.activity WHERE org_id = $1 AND record_id = ANY($2::uuid[]) ORDER BY occurred_at`,
        [orgA, [partyOne, partyTwo]],
      )
    ).rows;
    expect(activities.length).toBe(3);
    for (const act of activities) {
      expect(act.summary).toBe('Bổ sung thông tin liên hệ');
      expect(act.actor_id).toBe(users.ownerA);
      expect(act.agent_id).toBeNull();
      expect(act.actor_origin).toBe('mcp');
    }
  });

  it('refuses overwrites, bad formats, erased/merged contacts, mismatched/foreign threads, and unauthorized grants', async () => {
    const g = await grant(orgA, users.ownerA);
    const actor = mcpActor(users.ownerA, g);

    // Non-overwrite: refuses completely with zero write even when the other field is null.
    const hasEmail = await createParty(orgA, { name: 'Có email', email: 'co@example.com', phone: null });
    const convHasEmail = await linkedThreadFor(hasEmail, 'Email moi@example.com sdt 0900000003');
    const errOverwrite = await refusal(
      runtime.execute('kernel.mcp.party_fill_contact', { partyId: hasEmail, conversationId: convHasEmail, email: 'moi@example.com', phone: '0900000003' }, { actor, orgId: orgA }),
    );
    expect([errOverwrite.status, errOverwrite.code]).toEqual([409, 'PARTY_FIELD_EXISTS']);
    expect((await q<{ phone: string | null; version: number }>(`SELECT phone, version FROM ludy_kernel.party WHERE id = $1`, [hasEmail])).rows[0]).toEqual({ phone: null, version: 1 });

    const hasPhone = await createParty(orgA, { name: 'Có sđt', email: null, phone: '0901111222' });
    const convHasPhone = await linkedThreadFor(hasPhone, 'Sdt 0903333444');
    expect((await refusal(runtime.execute('kernel.mcp.party_fill_contact', { partyId: hasPhone, conversationId: convHasPhone, phone: '0903333444' }, { actor, orgId: orgA }))).code).toBe('PARTY_FIELD_EXISTS');

    // Deterministic validation (422 with exact format codes, distinct from CONTACT_NOT_IN_CONVERSATION).
    const emptyParty = await createParty(orgA, { name: 'Khách trống' });
    const convEmpty = await linkedThreadFor(emptyParty, 'Email x@example.com');
    for (const badEmail of ['not-an-email', '   ']) {
      const err = await refusal(runtime.execute('kernel.mcp.party_fill_contact', { partyId: emptyParty, conversationId: convEmpty, email: badEmail }, { actor, orgId: orgA }));
      expect([err.status, err.code], badEmail).toEqual([422, 'INVALID_EMAIL']);
    }
    for (const badPhone of ['abc', '', '---', '() -']) {
      const err = await refusal(runtime.execute('kernel.mcp.party_fill_contact', { partyId: emptyParty, conversationId: convEmpty, phone: badPhone }, { actor, orgId: orgA }));
      expect([err.status, err.code], badPhone).toEqual([422, 'INVALID_PHONE']);
    }

    // Erased (forgotten) contact + documented party with erased contact_point.
    const forgotten = await createParty(orgA, { name: ERASED_PARTY_NAME });
    const convForgotten = await linkedThreadFor(forgotten, 'Email x@example.com');
    const errForgotten = await refusal(runtime.execute('kernel.mcp.party_fill_contact', { partyId: forgotten, conversationId: convForgotten, email: 'x@example.com' }, { actor, orgId: orgA }));
    expect([errForgotten.status, errForgotten.code]).toEqual([409, 'PARTY_ERASED']);

    const documentedErased = await createParty(orgA, { name: 'Công ty có hóa đơn đã xóa email' });
    const convDocErased = await linkedThreadFor(documentedErased, 'Email x@example.com');
    await q(
      `INSERT INTO ludy_kernel.contact_point (org_id, party_id, kind, value_norm, erased_at)
       VALUES ($1, $2, 'email', NULL, now())`,
      [orgA, documentedErased],
    );
    const errDocErased = await refusal(runtime.execute('kernel.mcp.party_fill_contact', { partyId: documentedErased, conversationId: convDocErased, email: 'x@example.com' }, { actor, orgId: orgA }));
    expect([errDocErased.status, errDocErased.code]).toEqual([409, 'PARTY_ERASED']);

    // Merged duplicate.
    const merged = await createParty(orgA, { name: 'Bản trùng', duplicateOf: emptyParty });
    const convMerged = await linkedThreadFor(merged, 'Email x@example.com');
    const errMerged = await refusal(runtime.execute('kernel.mcp.party_fill_contact', { partyId: merged, conversationId: convMerged, email: 'x@example.com' }, { actor, orgId: orgA }));
    expect([errMerged.status, errMerged.code]).toEqual([409, 'PARTY_IS_DUPLICATE']);

    // Conversation linked to another party -> 409 CONVERSATION_PARTY_MISMATCH.
    const errMismatch = await refusal(runtime.execute('kernel.mcp.party_fill_contact', { partyId: emptyParty, conversationId: convOtherPartyA, email: 'x@example.com' }, { actor, orgId: orgA }));
    expect([errMismatch.status, errMismatch.code]).toEqual([409, 'CONVERSATION_PARTY_MISMATCH']);

    // Conversation of another org -> 404 CONVERSATION_NOT_FOUND; party of another org -> 404 PARTY_NOT_FOUND.
    expect((await refusal(runtime.execute('kernel.mcp.party_fill_contact', { partyId: emptyParty, conversationId: convB, email: 'x@example.com' }, { actor, orgId: orgA }))).status).toBe(404);
    const foreignParty = await createParty(orgB, { name: 'Khách Org B' });
    expect((await refusal(runtime.execute('kernel.mcp.party_fill_contact', { partyId: foreignParty, conversationId: convUnlinkedA, email: 'x@example.com' }, { actor, orgId: orgA }))).status).toBe(404);

    // Read-only grant & member-bound grant refused.
    const readGrant = await grant(orgA, users.ownerA, ['ludy.read']);
    const errRead = await refusal(
      runtime.execute('kernel.mcp.party_fill_contact', { partyId: emptyParty, conversationId: convEmpty, email: 'x@example.com' }, { actor: mcpActor(users.ownerA, readGrant, ['ludy.read']), orgId: orgA }),
    );
    expect([errRead.status, errRead.code, errRead.details]).toEqual([403, 'FORBIDDEN', expect.objectContaining({ rule: 'mcp_scope' })]);

    const memberGrant = await grant(orgA, users.memberA, ['ludy.member.read'], 'member');
    const errMember = await refusal(
      runtime.execute('kernel.mcp.party_fill_contact', { partyId: emptyParty, conversationId: convEmpty, email: 'x@example.com' }, { actor: mcpActor(users.memberA, memberGrant, ['ludy.member.read', ENGAGE], 'member'), orgId: orgA }),
    );
    expect(errMember.status).toBe(403);
  });

  it('stamps erased_at on documented parties during personal_data.erase (even with zero contact_point rows) and blocks refill at both command and SQL layers', async () => {
    const docParty = await createParty(orgA, { name: 'Công ty Có Hóa Đơn', phone: '0900000001' });
    // Link a purchase document so the party is legally retained (name kept, zero contact_point rows).
    await admin(async (c) => {
      await c.query('BEGIN');
      await c.query(`SET LOCAL session_replication_role = 'replica'`);
      await c.query(
        `INSERT INTO ludy_finance.purchase_document (org_id, party_id, invoice_series, invoice_number, invoice_date, subtotal, vat_amount, total)
         VALUES ($1, $2, 'C26TAA', '1', '2026-09-01', 100, 10, 110)`,
        [orgA, docParty],
      );
      await c.query('COMMIT');
    });
    const mfaOwner: UserActor = { type: 'user', userId: users.ownerA, aal: 'aal2', sessionId: randomUUID(), mfaAt: Math.floor(Date.now() / 1000) };
    await runtime.execute('kernel.personal_data.erase', { value: '0900000001' }, { actor: mfaOwner, orgId: orgA, idempotencyKey: randomUUID() });

    const afterErase = (await q<{ name: string; phone: string | null; erased_at: Date | null }>(
      `SELECT name, phone, erased_at FROM ludy_kernel.party WHERE id = $1`,
      [docParty],
    )).rows[0];
    expect(afterErase?.name).toBe('Công ty Có Hóa Đơn');
    expect(afterErase?.phone).toBeNull();
    expect(afterErase?.erased_at).not.toBeNull();

    const g = await grant(orgA, users.ownerA);
    const convDocParty = await linkedThreadFor(docParty, 'Email refill@example.com');
    const errCmd = await refusal(
      runtime.execute('kernel.mcp.party_fill_contact', { partyId: docParty, conversationId: convDocParty, email: 'refill@example.com' }, { actor: mcpActor(users.ownerA, g), orgId: orgA }),
    );
    expect([errCmd.status, errCmd.code]).toEqual([409, 'PARTY_ERASED']);

    await inWrite(g, async (attempt) => {
      const markSql = hasTrustCols ? `, email_trust = 'unverified', email_source_conversation_id = '${convDocParty}'::uuid` : '';
      const res = await attempt(`UPDATE ludy_kernel.party SET email = 'refill@example.com'${markSql}, version = version + 1 WHERE org_id = $1 AND id = $2`, [orgA, docParty]);
      expect(res).not.toBeNull();
      expect(res as string).toMatch(REFUSED);
    });
  });

  it('stamps tainted = true on a human party filled via MCP while preserving actor_origin = ui, and prevents non-MCP updates from clearing tainted', async () => {
    const humanParty = await createParty(orgA, { name: 'Khách Của Người' });
    const initial = (await q<{ actor_origin: string; tainted: boolean }>(`SELECT actor_origin, tainted FROM ludy_kernel.party WHERE id = $1`, [humanParty])).rows[0];
    expect(initial).toEqual({ actor_origin: 'ui', tainted: false });

    const g = await grant(orgA, users.ownerA);
    const convHuman = await linkedThreadFor(humanParty, 'Email tainted-fill@example.com');
    await runtime.execute(
      'kernel.mcp.party_fill_contact',
      { partyId: humanParty, conversationId: convHuman, email: 'tainted-fill@example.com' },
      { actor: mcpActor(users.ownerA, g), orgId: orgA },
    );
    const afterMcp = (await q<{ actor_origin: string; tainted: boolean }>(`SELECT actor_origin, tainted FROM ludy_kernel.party WHERE id = $1`, [humanParty])).rows[0];
    expect(afterMcp).toEqual({ actor_origin: 'ui', tainted: true });

    // A subsequent non-MCP update trying to clear tainted must keep tainted = true (mcp_origin_stamp_update).
    await q(`UPDATE ludy_kernel.party SET tainted = false WHERE org_id = $1 AND id = $2`, [orgA, humanParty]);
    const afterNonMcp = (await q<{ actor_origin: string; tainted: boolean }>(`SELECT actor_origin, tainted FROM ludy_kernel.party WHERE id = $1`, [humanParty])).rows[0];
    expect(afterNonMcp).toEqual({ actor_origin: 'ui', tainted: true });
  });
});
