// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 55C (Slice 196, #13136):
//   1. sign.envelope.update / sign.envelope.get round-trip sellerContact with strict allowlist sanitization
//   2. ludy_sign.envelope_document.packet_role = 'intro_deck' emitted as packetRole/isReadOnly in public_record_view
//   3. sign.field.set rejects fields targeting an intro_deck document (422)
//   4. create_revision & duplicate preserve packet_role = 'intro_deck'; create_revision preserves seller_contact_json
//   5. sellerContact suppressed on hr_contract and in_person public_record_view sessions
//   6. ludy_sign.public_quote_sign_bridge_for_token tenant isolation, accepted-only gating, completed-past-expiry visibility,
//      directSignPath: null (ZERO bearer token leakage), and ludy_app DENIED execute on public_quote_sign_bridge(uuid, uuid).
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelQueries, upsertIdentity } from '@ludy/kernel';
import { Runtime, sha256Hex, type UserActor } from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('eSign Wave 55C closing hub polish (#13136)', () => {
  const dbName = `ludy_test_sign_closing_hub_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let appPool: pg.Pool;
  let workerPool: pg.Pool;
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
  const fileA2 = randomUUID();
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
  const shaB = 'b'.repeat(64);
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

    await migrate(adminUrl, MIGRATIONS);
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
    workerPool = createPool({ connectionString: roleUrl('ludy_worker', 'test-worker-pw'), max: 4 });
    const appDb: Db = createDb(appPool);

    app = new Runtime({
      app: appDb,
      worker: createDb(workerPool),
      manifests: TEST_MANIFESTS,
      commands: [...kernelCommands, ...signCommands],
      queries: [...kernelQueries, ...signQueries],
      installed: ['kernel', 'crm', 'sign'],
    });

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
      for (const [orgId, userId] of [
        [orgA, userA],
        [orgB, userB],
      ] as const) {
        for (const appId of ['crm', 'sign']) {
          await c.query(
            `INSERT INTO ludy_kernel.org_app (org_id, app_id, enabled, updated_by)
             VALUES ($1, $2, true, $3)
             ON CONFLICT (org_id, app_id) DO UPDATE SET enabled = true`,
            [orgId, appId, userId],
          );
        }
      }

      for (const [fid, sha] of [
        [fileA1, shaA],
        [fileA2, shaB],
        [fileHr, shaC],
      ] as const) {
        await c.query(
          `INSERT INTO ludy_kernel.file (org_id, id, source, filename, storage_key, generation, sha256, content_type, size_bytes, created_by)
           VALUES ($1, $2, 'sign_document', 'doc.pdf', $3, 'gen-1', $4, 'application/pdf', 1024, $5)`,
          [orgA, fid, `org/${orgA}/${fid}.pdf`, sha, userA],
        );
      }

      // Packet envelope with contract + intro_deck + seller contact containing forbidden secret key.
      const envPacketId = randomUUID();
      const docContractId = randomUUID();
      const docIntroId = randomUUID();
      const signerPacketId = randomUUID();
      const signerInPersonId = randomUUID();
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, routing_mode, source_kind, source_file_id, source_storage_key, source_generation,
           source_sha256, inspect_status, page_count, page_dimensions_json, seller_contact_json, created_by
         ) VALUES ($1, $2, 'Hop dong 2026', 'sent', 'parallel', 'standalone', $3, $4, 'gen-1', $5, 'passed', 5, '[]'::jsonb, $6::jsonb, $7)`,
        [
          orgA,
          envPacketId,
          fileA1,
          `org/${orgA}/${fileA1}.pdf`,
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
        `INSERT INTO ludy_sign.envelope_document (
           org_id, id, envelope_id, doc_index, title, file_id, storage_key, generation, source_sha256,
           inspect_status, page_count, page_dimensions_json, packet_role
         ) VALUES
           ($1, $2, $3, 1, 'Hop dong gioi thieu khach hang', $4, $5, 'gen-1', $6, 'passed', 3, '[]'::jsonb, 'contract'),
           ($1, $7, $3, 2, 'Ho so nang luc', $8, $9, 'gen-1', $10, 'passed', 2, '[]'::jsonb, 'intro_deck')`,
        [orgA, docContractId, envPacketId, fileA1, `org/${orgA}/${fileA1}.pdf`, shaA, docIntroId, fileA2, `org/${orgA}/${fileA2}.pdf`, shaB],
      );
      await c.query(
        `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, routing_order, signer_role, role_label, name, email, delivery_mode, status)
         VALUES
           ($1, $2, $3, 1, 'signer', 'Ben B', 'Khach Hang', 'buyer@example.com', 'link', 'pending'),
           ($1, $4, $3, 2, 'signer', 'Ben B Kiosk', 'Khach Kiosk', 'kiosk@example.com', 'link', 'pending')`,
        [orgA, signerPacketId, envPacketId, signerInPersonId],
      );
      await c.query(
        `INSERT INTO ludy_sign.signing_token (org_id, envelope_id, signer_id, token_sha256, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '7 days')`,
        [orgA, envPacketId, signerPacketId, sha256Hex(packetRawToken)],
      );
      await c.query(
        `INSERT INTO ludy_sign.signing_token (org_id, envelope_id, signer_id, token_sha256, expires_at, in_person_host_user_id)
         VALUES ($1, $2, $3, $4, now() + interval '7 days', $5)`,
        [orgA, envPacketId, signerInPersonId, sha256Hex(inPersonRawToken), userA],
      );

      // Confidential HR envelope (must NEVER emit sellerContact publicly).
      const envHrId = randomUUID();
      const signerHrId = randomUUID();
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, routing_mode, source_kind, source_file_id, source_storage_key, source_generation,
           source_sha256, inspect_status, page_count, page_dimensions_json, seller_contact_json, created_by
         ) VALUES ($1, $2, 'HDLD', 'sent', 'parallel', 'hr_contract', $3, $4, 'gen-1', $5, 'passed', 2, '[]'::jsonb, $6::jsonb, $7)`,
        [
          orgA,
          envHrId,
          fileHr,
          `org/${orgA}/${fileHr}.pdf`,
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
        `INSERT INTO ludy_sign.signing_token (org_id, envelope_id, signer_id, token_sha256, expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '7 days')`,
        [orgA, envHrId, signerHrId, sha256Hex(hrRawToken)],
      );

      // CRM seeding matching real schema (ludy_kernel.party, ludy_crm.pipeline_stage, deal with stage_id/sort_key, legal_entity).
      const partyId = randomUUID();
      const stageId = randomUUID();
      const dealId = randomUUID();
      const entityId = randomUUID();
      await c.query(`INSERT INTO ludy_kernel.party (org_id, id, kind, name) VALUES ($1, $2, 'company', 'Khach ABC')`, [orgA, partyId]);
      await c.query(`INSERT INTO ludy_crm.pipeline_stage (org_id, id, name, kind, position) VALUES ($1, $2, 'Open', 'open', 1)`, [orgA, stageId]);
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

      // Real product crm_quote envelopes (direct_link_id IS NULL).
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, routing_mode, source_kind, source_id,
           source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, page_count, created_by
         ) VALUES ($1, $2, 'HD tu BG-101', 'sent', 'parallel', 'crm_quote', $3, $4, $5, 'gen-1', $6, 'passed', 2, $7)`,
        [orgA, randomUUID(), quoteAcceptedId, fileA1, `org/${orgA}/${fileA1}.pdf`, shaA, userA],
      );
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, routing_mode, source_kind, source_id,
           source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, page_count,
           expires_at, completed_at, created_by
         ) VALUES ($1, $2, 'HD da ky BG-102', 'completed', 'parallel', 'crm_quote', $3, $4, $5, 'gen-1', $6, 'passed', 2,
           now() - interval '30 days', now() - interval '31 days', $7)`,
        [orgA, randomUUID(), quoteCompletedExpiredId, fileA1, `org/${orgA}/${fileA1}.pdf`, shaA, userA],
      );
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await workerPool?.end();
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
    await root.query(`DROP DATABASE IF EXISTS "${dbName}"`);
    await root.end();
  });

  it('sanitizes seller_contact_json, drops secrets, and derives zaloUrl from VN mobile when zaloUrl is blank', async () => {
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
    });
  });

  it('emits packetRole/isReadOnly and sanitized sellerContact on public_record_view, suppressed on hr_contract and in_person', async () => {
    const { rows: pktRows } = await appPool.query<{ view: Record<string, unknown> }>(
      `SELECT ludy_sign.public_record_view($1, NULL, 'vitest') AS view`,
      [sha256Hex(packetRawToken)],
    );
    const pktView = pktRows[0]?.view;
    expect(pktView?.state).toBe('ready');
    const docs = pktView?.documents as Array<Record<string, unknown>>;
    expect(docs[0]?.packetRole).toBe('contract');
    expect(docs[0]?.isReadOnly).toBe(false);
    expect(docs[1]?.packetRole).toBe('intro_deck');
    expect(docs[1]?.isReadOnly).toBe(true);
    expect(pktView?.sellerContact).toEqual({
      name: 'Le Hoang',
      role: 'Sales Lead',
      phone: '0987654321',
      zaloUrl: 'https://zalo.me/0987654321',
      email: 'hoang@example.com',
    });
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

  it('round-trips sellerContact via sign.envelope.update/get, blocks fields on intro_deck, and preserves flags on revision/duplicate', async () => {
    const draftEnvId = randomUUID();
    const draftDoc1Id = randomUUID();
    const draftDoc2Id = randomUUID();
    const draftSignerId = randomUUID();
    await admin(async (c) => {
      await c.query(
        `INSERT INTO ludy_sign.envelope (
           org_id, id, title, status, routing_mode, source_kind, source_file_id, source_storage_key, source_generation,
           source_sha256, inspect_status, page_count, created_by
         ) VALUES ($1, $2, 'Draft Packet', 'draft', 'parallel', 'standalone', $3, $4, 'gen-1', $5, 'passed', 2, $6)`,
        [orgA, draftEnvId, fileA1, `org/${orgA}/${fileA1}.pdf`, shaA, userA],
      );
      await c.query(
        `INSERT INTO ludy_sign.envelope_document (
           org_id, id, envelope_id, doc_index, title, file_id, storage_key, generation, source_sha256,
           inspect_status, page_count, packet_role
         ) VALUES
           ($1, $2, $3, 1, 'Contract', $4, $5, 'gen-1', $6, 'passed', 2, 'contract'),
           ($1, $7, $3, 2, 'Intro Deck', $8, $9, 'gen-1', $10, 'passed', 2, 'intro_deck')`,
        [orgA, draftDoc1Id, draftEnvId, fileA1, `org/${orgA}/${fileA1}.pdf`, shaA, draftDoc2Id, fileA2, `org/${orgA}/${fileA2}.pdf`, shaB],
      );
      await c.query(
        `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, routing_order, signer_role, role_label, name, delivery_mode, status)
         VALUES ($1, $2, $3, 1, 'signer', 'Ben B', 'Signer', 'link', 'pending')`,
        [orgA, draftSignerId, draftEnvId],
      );
    });

    await app.execute(
      'sign.envelope.update',
      {
        envelopeId: draftEnvId,
        sellerContact: { name: 'Tran Nam', role: 'Account Exec', phone: '0912345678', email: 'nam@example.com' },
      },
      { actor: asUser(userA), orgId: orgA },
    );

    const detail = await app.query<{
      envelope: { sellerContact?: Record<string, unknown> | null };
      documents?: Array<{ packetRole?: string }>;
    }>('sign.envelope.get', { envelopeId: draftEnvId }, { actor: asUser(userA), orgId: orgA });
    expect(detail.envelope.sellerContact).toEqual({
      name: 'Tran Nam',
      role: 'Account Exec',
      phone: '0912345678',
      zaloUrl: 'https://zalo.me/0912345678',
      email: 'nam@example.com',
    });
    expect(detail.documents?.[1]?.packetRole).toBe('intro_deck');

    await expect(
      app.execute(
        'sign.field.set',
        {
          envelopeId: draftEnvId,
          fields: [
            {
              documentId: draftDoc2Id,
              signerId: draftSignerId,
              fieldType: 'signature',
              pageNumber: 1,
              xNorm: 0.1,
              yNorm: 0.7,
              wNorm: 0.2,
              hNorm: 0.08,
              required: true,
            },
          ],
        },
        { actor: asUser(userA), orgId: orgA },
      ),
    ).rejects.toThrow(/intro deck/i);

    const dup = await app.execute<{ envelopeId: string }>(
      'sign.envelope.duplicate',
      { envelopeId: draftEnvId },
      { actor: asUser(userA), orgId: orgA },
    );
    const dupDetail = await app.query<{ documents?: Array<{ packetRole?: string }> }>(
      'sign.envelope.get',
      { envelopeId: dup.envelopeId },
      { actor: asUser(userA), orgId: orgA },
    );
    expect(dupDetail.documents?.[1]?.packetRole).toBe('intro_deck');

    // Mark parent sent so create_revision can copy packet_role and seller_contact_json.
    await admin((c) =>
      c.query(`UPDATE ludy_sign.envelope SET status = 'sent', sent_at = now() WHERE org_id = $1 AND id = $2`, [orgA, draftEnvId]),
    );
    const rev = await app.execute<{ envelopeId: string }>(
      'sign.envelope.create_revision',
      { parentEnvelopeId: draftEnvId },
      { actor: asUser(userA), orgId: orgA },
    );
    const revDetail = await app.query<{
      envelope: { sellerContact?: Record<string, unknown> | null };
      documents?: Array<{ packetRole?: string }>;
    }>('sign.envelope.get', { envelopeId: rev.envelopeId }, { actor: asUser(userA), orgId: orgA });
    expect(revDetail.documents?.[1]?.packetRole).toBe('intro_deck');
    expect(revDetail.envelope.sellerContact).toEqual({
      name: 'Tran Nam',
      role: 'Account Exec',
      phone: '0912345678',
      zaloUrl: 'https://zalo.me/0912345678',
      email: 'nam@example.com',
    });
  });

  it('enforces least privilege, tenant isolation, accepted-only gating, completed visibility, and zero bearer tokens in quote sign bridge', async () => {
    // ludy_app must NOT be allowed to call the internal (uuid, uuid) helper directly.
    await expect(
      appPool.query(`SELECT ludy_sign.public_quote_sign_bridge($1::uuid, $2::uuid)`, [orgA, quoteAcceptedId]),
    ).rejects.toThrow(/permission denied/i);

    // Accepted quote with active personal-only envelope returns directSignPath: null (ZERO bearer token leakage).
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

    // Completed envelope remains visible even past its original signing deadline.
    const { rows: completedRows } = await appPool.query<{ bridge: Record<string, unknown> | null }>(
      `SELECT ludy_sign.public_quote_sign_bridge_for_token($1::uuid, $2) AS bridge`,
      [orgA, quoteCompletedToken],
    );
    expect(completedRows[0]?.bridge).toEqual({
      envelopeTitle: 'HD da ky BG-102',
      status: 'completed',
      directSignPath: null,
    });

    // Non-accepted quote returns null.
    const { rows: sentRows } = await appPool.query<{ bridge: Record<string, unknown> | null }>(
      `SELECT ludy_sign.public_quote_sign_bridge_for_token($1::uuid, $2) AS bridge`,
      [orgA, quoteSentToken],
    );
    expect(sentRows[0]?.bridge).toBeNull();

    // Cross-tenant isolation: orgB cannot query orgA's token.
    const { rows: crossOrgTokenRows } = await appPool.query<{ bridge: Record<string, unknown> | null }>(
      `SELECT ludy_sign.public_quote_sign_bridge_for_token($1::uuid, $2) AS bridge`,
      [orgB, quoteAcceptedToken],
    );
    expect(crossOrgTokenRows[0]?.bridge).toBeNull();
  });
});
