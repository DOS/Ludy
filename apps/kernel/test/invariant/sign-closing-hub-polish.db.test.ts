// SPDX-License-Identifier: AGPL-3.0-only
// Security invariant tests for eSign Wave 55C (Slice 196, #13136):
//   1. ludy_sign.sanitize_seller_contact_json allowlist sanitization (drops unknown secret keys,
//      invalid email/zaloUrl, non-ASCII phone spaces; derives zaloUrl from VN mobile when blank)
//   2. ludy_sign.public_record_view suppresses sellerContact on hr_contract and in_person sessions
//      and never leaks unknown keys stored in seller_contact_json
//   3. ludy_sign.public_quote_sign_bridge(uuid, uuid) denies EXECUTE to ludy_app;
//      ludy_sign.public_quote_sign_bridge_for_token enforces tenant isolation, accepted-only gating,
//      completed-past-expiry visibility, and zero bearer token leakage (directSignPath: null).
// Self-contained invariant test: no imports outside test/invariant/ except code under test.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, sha256Hex, type UserActor } from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { TEST_MANIFESTS } from './fixtures/manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Wave 55C closing hub security invariants (#13136)', () => {
  const dbName = `ludy_inv_sign_closing_hub_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let app: Runtime;

  const asUser = (userId: string): UserActor => ({ type: 'user', userId, aal: 'aal1' });

  async function admin<T>(fn: (client: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  let orgA = '';
  let orgB = '';
  let userA = '';
  let userB = '';
  const fileA1 = randomUUID();
  const fileHr = randomUUID();
  const quoteAcceptedId = randomUUID();
  const quoteCompletedExpiredId = randomUUID();
  const quoteSentId = randomUUID();
  const quoteAcceptedToken = `Q${'a'.repeat(42)}`;
  const quoteCompletedToken = `Q${'c'.repeat(42)}`;
  const quoteSentToken = `Q${'b'.repeat(42)}`;
  const packetRawToken = `S${'p'.repeat(42)}`;
  const inPersonRawToken = `S${'k'.repeat(42)}`;
  const hrRawToken = `S${'h'.repeat(42)}`;
  const shaA = 'a'.repeat(64);
  const shaC = 'c'.repeat(64);

  beforeAll(async () => {
    const baseUrl = new URL(ADMIN!);
    const root = new pg.Client({ connectionString: ADMIN! });
    await root.connect();
    await root.query(`CREATE DATABASE "${dbName}"`);
    await root.end();

    const targetUrl = new URL(baseUrl.toString());
    targetUrl.pathname = `/${dbName}`;
    adminUrl = targetUrl.toString();

    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, {
      ludy_app: 'test-app-pw',
      ludy_worker: 'test-worker-pw',
    });

    const roleUrl = (user: string, pw: string) => {
      const u = new URL(adminUrl);
      u.username = user;
      u.password = pw;
      return u.toString();
    };

    appPool = createPool({ connectionString: roleUrl('ludy_app', 'test-app-pw'), max: 4 });
    const appDb = createDb(appPool);

    app = new Runtime(appDb, { manifests: TEST_MANIFESTS })
      .register({ commands: kernelCommands, queries: kernelQueries({ inboundDomain: null }) })
      .register({ commands: signCommands, queries: signQueries });

    userA = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: `owner-a-${randomUUID()}`,
      email: `owner-a-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Owner A',
    });
    userB = await upsertIdentity(appDb, {
      issuer: 'test',
      subject: `owner-b-${randomUUID()}`,
      email: `owner-b-${randomUUID().slice(0, 8)}@example.com`,
      name: 'Owner B',
    });
    ({ orgId: orgA } = await createOrg(app, asUser(userA), 'Hoa Mai Co'));
    ({ orgId: orgB } = await createOrg(app, asUser(userB), 'Other Org'));

    await admin(async (c) => {
      for (const orgId of [orgA, orgB]) {
        await c.query(
          `UPDATE ludy_kernel.tenant SET apps_off = '{}'::text[], apps_version = apps_version + 1 WHERE org_id = $1`,
          [orgId],
        );
      }

      for (const [fid, sha] of [
        [fileA1, shaA],
        [fileHr, shaC],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.file (org_id, id, source, filename, storage_key, generation, sha256, content_type, size_bytes, created_by)
           VALUES ($1, $2, 'sign_document', 'doc.pdf', $3, $4, $5, 'application/pdf', 1024, $6)`,
          [orgA, fid, `org/${orgA}/${sha}`, `content:${sha}`, sha, userA],
        );
      }

      const envPacketId = randomUUID();
      const signerPacketId = randomUUID();
      const signerInPersonId = randomUUID();
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, routing_mode, source_kind, source_file_id, source_storage_key, source_generation,
           source_sha256, inspect_status, page_count, page_dimensions_json, seller_contact_json, created_by
         ) VALUES ($1, $2, 'Hop dong 2026', 'sent', 'parallel', 'standalone', $3, $4, $5, $6, 'passed', 3, '[]'::jsonb, $7::jsonb, $8)`,
        [
          orgA,
          envPacketId,
          fileA1,
          `org/${orgA}/${shaA}`,
          `content:${shaA}`,
          shaA,
          JSON.stringify({
            name: 'Le Hoang',
            role: 'Sales Lead',
            phone: '0987654321',
            email: 'hoang@example.com',
            internalSecret: 'MUST_NEVER_LEAK',
          }),
          userA,
        ],
      );
      await c.query(
        `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, routing_order, signer_role, role_label, name, email, delivery_mode, status)
         VALUES
           ($1, $2, $3, 1, 'signer', 'Ben B', 'Khach Hang', 'buyer@example.com', 'link', 'pending'),
           ($1, $4, $3, 2, 'signer', 'Ben B Kiosk', 'Khach Kiosk', 'kiosk@example.com', 'link', 'pending')`,
        [orgA, signerPacketId, envPacketId, signerInPersonId],
      );
      await c.query(
        `INSERT INTO ludy_sign.signing_token (org_id, envelope_id, signer_id, token_sha256, expires_at, created_by)
         VALUES ($1, $2, $3, $4, now() + interval '7 days', $5)`,
        [orgA, envPacketId, signerPacketId, sha256Hex(packetRawToken), userA],
      );
      await c.query(
        `INSERT INTO ludy_sign.signing_token (org_id, envelope_id, signer_id, token_sha256, expires_at, in_person_host_user_id, created_by)
         VALUES ($1, $2, $3, $4, now() + interval '7 days', $5, $5)`,
        [orgA, envPacketId, signerInPersonId, sha256Hex(inPersonRawToken), userA],
      );

      const envHrId = randomUUID();
      const signerHrId = randomUUID();
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, routing_mode, source_kind, source_file_id, source_storage_key, source_generation,
           source_sha256, inspect_status, page_count, page_dimensions_json, seller_contact_json, created_by
         ) VALUES ($1, $2, 'HDLD', 'sent', 'parallel', 'hr_contract', $3, $4, $5, $6, 'passed', 2, '[]'::jsonb, $7::jsonb, $8)`,
        [
          orgA,
          envHrId,
          fileHr,
          `org/${orgA}/${shaC}`,
          `content:${shaC}`,
          shaC,
          JSON.stringify({ name: 'HR', phone: '0912345678' }),
          userA,
        ],
      );
      await c.query(
        `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, routing_order, signer_role, role_label, name, email, delivery_mode, status)
         VALUES ($1, $2, $3, 1, 'signer', 'Nhan vien', 'NV A', 'nv@example.com', 'link', 'pending')`,
        [orgA, signerHrId, envHrId],
      );
      await c.query(
        `INSERT INTO ludy_sign.signing_token (org_id, envelope_id, signer_id, token_sha256, expires_at, created_by)
         VALUES ($1, $2, $3, $4, now() + interval '7 days', $5)`,
        [orgA, envHrId, signerHrId, sha256Hex(hrRawToken), userA],
      );

      const partyId = randomUUID();
      const stageId = randomUUID();
      const dealId = randomUUID();
      const entityId = randomUUID();
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'organization', 'Khach ABC')`, [orgA, partyId]);
      await c.query(`INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Open', 'open', 50)`, [orgA, stageId]);
      await c.query(
        `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage_id, sort_key, created_by) VALUES ($1, $2, $3, 'Deal 1', $4, 'A', $5)`,
        [orgA, dealId, partyId, stageId, userA],
      );
      await c.query(
        `INSERT INTO ludy_kernel.legal_entity (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Hoa Mai Co', 'branch', $3)`,
        [orgA, entityId, userA],
      );

      for (const [qid, qnum, qstatus, qtok] of [
        [quoteAcceptedId, 'BG-2026-101', 'accepted', quoteAcceptedToken],
        [quoteCompletedExpiredId, 'BG-2026-102', 'accepted', quoteCompletedToken],
        [quoteSentId, 'BG-2026-103', 'sent', quoteSentToken],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_crm.quote (
             org_id, id, deal_id, party_id, valid_until, created_by, status, number, sent_at, sent_via,
             issuer_entity_id, subtotal, vat_amount, total
           ) VALUES ($1, $2, $3, $4, '2031-01-31', $5, $6, $7, now(), 'link', $8, 1000000, 100000, 1100000)`,
          [orgA, qid, dealId, partyId, userA, qstatus, qnum, entityId],
        );
        await c.query(
          `INSERT INTO ludy_crm.quote_link (org_id, quote_id, token_sha256, expires_at, created_by)
           VALUES ($1, $2, $3, now() + interval '7 days', $4)`,
          [orgA, qid, sha256Hex(qtok), userA],
        );
      }

      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, routing_mode, source_kind, source_id,
           source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, page_count, created_by
         ) VALUES ($1, $2, 'HD tu BG-101', 'sent', 'parallel', 'crm_quote', $3, $4, $5, $6, $7, 'passed', 2, $8)`,
        [orgA, randomUUID(), quoteAcceptedId, fileA1, `org/${orgA}/${shaA}`, `content:${shaA}`, shaA, userA],
      );
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, routing_mode, source_kind, source_id,
           source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, page_count,
           expires_at, completed_at, created_by
         ) VALUES ($1, $2, 'HD da ky BG-102', 'completed', 'parallel', 'crm_quote', $3, $4, $5, $6, $7, 'passed', 2,
           now() - interval '30 days', now() - interval '31 days', $8)`,
        [orgA, randomUUID(), quoteCompletedExpiredId, fileA1, `org/${orgA}/${shaA}`, `content:${shaA}`, shaA, userA],
      );
    });
  });

  afterAll(async () => {
    await appPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await root.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    await root.end();
  });

  it('sanitizes seller_contact_json, drops secrets, and rejects NBSP phone spaces', async () => {
    await admin(async (c) => {
      const { rows } = await c.query<{ cleaned: Record<string, unknown> | null }>(
        `SELECT ludy_sign.sanitize_seller_contact_json($1::jsonb) AS cleaned`,
        [
          JSON.stringify({
            name: 'Le Hoang',
            role: 'Sales',
            phone: '0987654321',
            zaloUrl: '   ',
            email: 'bad?bcc=attacker@example.com',
            internalSecret: 'TOP_SECRET',
          }),
        ],
      );
      expect(rows[0]?.cleaned).toEqual({
        name: 'Le Hoang',
        role: 'Sales',
        phone: '0987654321',
        zaloUrl: 'https://zalo.me/0987654321',
      });

      const { rows: nbspRows } = await c.query<{ cleaned: Record<string, unknown> | null }>(
        `SELECT ludy_sign.sanitize_seller_contact_json($1::jsonb) AS cleaned`,
        [JSON.stringify({ name: 'Le Hoang', role: 'Sales', phone: '090\u00a0123\u00a04567' })],
      );
      expect(nbspRows[0]?.cleaned).toEqual({ name: 'Le Hoang', role: 'Sales' });
    });
  });

  it('suppresses sellerContact on hr_contract and in_person public_record_view and drops unknown keys', async () => {
    const { rows: pktRows } = await appPool.query<{ view: Record<string, unknown> }>(
      `SELECT ludy_sign.public_record_view($1, NULL, 'vitest') AS view`,
      [sha256Hex(packetRawToken)],
    );
    const pktView = pktRows[0]?.view;
    expect(pktView?.state).toBe('ready');
    expect(JSON.stringify(pktView)).not.toContain('MUST_NEVER_LEAK');

    const { rows: inPersonRows } = await appPool.query<{ view: Record<string, unknown> }>(
      `SELECT ludy_sign.public_record_view($1, NULL, 'vitest') AS view`,
      [sha256Hex(inPersonRawToken)],
    );
    expect(inPersonRows[0]?.view?.sellerContact).toBeNull();

    const { rows: hrRows } = await appPool.query<{ view: Record<string, unknown> }>(
      `SELECT ludy_sign.public_record_view($1, NULL, 'vitest') AS view`,
      [sha256Hex(hrRawToken)],
    );
    expect(hrRows[0]?.view?.sellerContact).toBeNull();
  });

  it('enforces least privilege, tenant isolation, accepted-only gating, completed visibility, and zero bearer tokens in quote sign bridge', async () => {
    await expect(
      appPool.query(`SELECT ludy_sign.public_quote_sign_bridge($1::uuid, $2::uuid)`, [orgA, quoteAcceptedId]),
    ).rejects.toThrow(/permission denied/i);

    const { rows: acceptedRows } = await appPool.query<{ bridge: Record<string, unknown> | null }>(
      `SELECT ludy_sign.public_quote_sign_bridge_for_token($1::uuid, $2) AS bridge`,
      [orgA, quoteAcceptedToken],
    );
    expect(acceptedRows[0]?.bridge).toEqual({
      envelopeTitle: 'HD tu BG-101',
      status: 'sent',
      directSignPath: null,
    });
    expect(JSON.stringify(acceptedRows[0]?.bridge)).not.toContain('#');

    const { rows: completedRows } = await appPool.query<{ bridge: Record<string, unknown> | null }>(
      `SELECT ludy_sign.public_quote_sign_bridge_for_token($1::uuid, $2) AS bridge`,
      [orgA, quoteCompletedToken],
    );
    expect(completedRows[0]?.bridge).toEqual({
      envelopeTitle: 'HD da ky BG-102',
      status: 'completed',
      directSignPath: null,
    });

    const { rows: sentRows } = await appPool.query<{ bridge: Record<string, unknown> | null }>(
      `SELECT ludy_sign.public_quote_sign_bridge_for_token($1::uuid, $2) AS bridge`,
      [orgA, quoteSentToken],
    );
    expect(sentRows[0]?.bridge).toBeNull();

    const { rows: crossOrgTokenRows } = await appPool.query<{ bridge: Record<string, unknown> | null }>(
      `SELECT ludy_sign.public_quote_sign_bridge_for_token($1::uuid, $2) AS bridge`,
      [orgB, quoteAcceptedToken],
    );
    expect(crossOrgTokenRows[0]?.bridge).toBeNull();
  });
});
