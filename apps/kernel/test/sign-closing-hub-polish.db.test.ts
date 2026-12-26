// SPDX-License-Identifier: AGPL-3.0-only
// PostgreSQL 17 integration tests for eSign Wave 55C (Slice 196, #13136):
//   1. ludy_sign.envelope_document.packet_role = 'intro_deck' emitted as packetRole/isReadOnly in public_record_view
//   2. sign.field.set rejects fields targeting an intro_deck document (422)
//   3. ludy_sign.envelope.seller_contact_json allowlist sanitization (zero secret leak; suppressed on hr_contract)
//   4. ludy_sign.public_quote_sign_bridge & public_quote_sign_bridge_for_token tenant isolation,
//      accepted-only gating, non-token public-hub path only, and ZERO bearer signer token leakage.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, kernelQueries } from '@ludy/kernel';
import { Runtime, sha256Hex } from '@ludy/kernel-runtime';
import { signCommands, signQueries } from '@ludy/mod-sign';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const APP_PASSWORD = 'ludy-test-app-pw-13136';

describe.skipIf(!ADMIN)('eSign Wave 55C closing hub polish (#13136)', () => {
  let adminPool: pg.Pool;
  let appPool: pg.Pool;
  let tenantPool: pg.Pool;
  let workerPool: pg.Pool;
  let appDb: Db;
  let runtime: Runtime;

  const orgA = randomUUID();
  const orgB = randomUUID();
  const slugA = `closing-a-${orgA.slice(0, 8)}`;
  const slugB = `closing-b-${orgB.slice(0, 8)}`;
  const userA = randomUUID();
  const userB = randomUUID();
  const fileA1 = randomUUID();
  const fileA2 = randomUUID();
  const fileHr = randomUUID();

  const quoteAcceptedToken = `Q${'a'.repeat(42)}`;
  const quoteSentToken = `Q${'b'.repeat(42)}`;
  const quoteAcceptedId = randomUUID();
  const quoteSentId = randomUUID();
  const envPublicHubId = randomUUID();
  const envPersonalOnlyId = randomUUID();
  const quotePersonalOnlyId = randomUUID();
  const quotePersonalToken = `Q${'c'.repeat(42)}`;
  const envPacketId = randomUUID();
  const envHrId = randomUUID();
  const docContractId = randomUUID();
  const docIntroId = randomUUID();
  const signerPacketId = randomUUID();
  const signerHrId = randomUUID();
  const packetRawToken = `S${'p'.repeat(42)}`;
  const hrRawToken = `S${'h'.repeat(42)}`;

  beforeAll(async () => {
    const adminUrl = new URL(ADMIN!);
    await migrate(ADMIN!, MIGRATIONS);
    await setRolePasswords(ADMIN!, {
      ludy_app: APP_PASSWORD,
      ludy_tenant: APP_PASSWORD,
      ludy_worker: APP_PASSWORD,
    });

    const roleUrl = (user: string) => {
      const u = new URL(adminUrl.toString());
      u.username = user;
      u.password = APP_PASSWORD;
      return u.toString();
    };

    adminPool = new pg.Pool({ connectionString: ADMIN! });
    appPool = createPool(roleUrl('ludy_app'), 4);
    tenantPool = createPool(roleUrl('ludy_tenant'), 4);
    workerPool = createPool(roleUrl('ludy_worker'), 4);
    appDb = createDb(appPool);

    runtime = new Runtime({
      tenant: createDb(tenantPool),
      app: appDb,
      worker: createDb(workerPool),
      manifests: TEST_MANIFESTS,
      commands: [...buildKernelCommands({}), ...signCommands],
      queries: [...kernelQueries, ...signQueries],
      installed: ['kernel', 'crm', 'sign'],
    });

    const shaA = 'a'.repeat(64);
    const shaB = 'b'.repeat(64);

    // Seed tenants, users, memberships, and app enablement.
    for (const [orgId, slug, name, userId] of [
      [orgA, slugA, 'Hoa Mai Co', userA],
      [orgB, slugB, 'Other Org', userB],
    ] as const) {
      await adminPool.query(
        `INSERT INTO ludy_kernel.tenant (org_id, slug, name, status) VALUES ($1, $2, $3, 'active')`,
        [orgId, slug, name],
      );
      await adminPool.query(
        `INSERT INTO ludy_kernel.user_account (id, auth_subject, email, display_name) VALUES ($1, $2, $3, $4)`,
        [userId, `sub-${userId}`, `${slug}@example.com`, name],
      );
      await adminPool.query(
        `INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'owner')`,
        [orgId, userId],
      );
      for (const appId of ['crm', 'sign']) {
        await adminPool.query(
          `INSERT INTO ludy_kernel.org_app (org_id, app_id, enabled, updated_by) VALUES ($1, $2, true, $3)`,
          [orgId, appId, userId],
        );
      }
    }

    for (const [fid, sha] of [
      [fileA1, shaA],
      [fileA2, shaB],
      [fileHr, 'c'.repeat(64)],
    ] as const) {
      await adminPool.query(
        `INSERT INTO ludy_kernel.file (org_id, id, source, filename, storage_key, generation, sha256, content_type, size_bytes, uploaded_by)
         VALUES ($1, $2, 'sign_source', 'doc.pdf', $3, 'gen-1', $4, 'application/pdf', 1024, $5)`,
        [orgA, fid, `org/${orgA}/${fid}.pdf`, sha, userA],
      );
    }

    // Seed packet envelope with contract doc + intro_deck doc + seller contact containing forbidden secret key.
    await adminPool.query(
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
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_document (
         org_id, id, envelope_id, doc_index, title, file_id, storage_key, generation, source_sha256,
         inspect_status, page_count, page_dimensions_json, packet_role
       ) VALUES
         ($1, $2, $3, 1, 'Hop dong gioi thieu khach hang', $4, $5, 'gen-1', $6, 'passed', 3, '[]'::jsonb, 'contract'),
         ($1, $7, $3, 2, 'Ho so nang luc', $8, $9, 'gen-1', $10, 'passed', 2, '[]'::jsonb, 'intro_deck')`,
      [orgA, docContractId, envPacketId, fileA1, `org/${orgA}/${fileA1}.pdf`, shaA, docIntroId, fileA2, `org/${orgA}/${fileA2}.pdf`, shaB],
    );
    await adminPool.query(
      `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, routing_order, signer_role, role_label, name, email, delivery_mode, status)
       VALUES ($1, $2, $3, 1, 'signer', 'Ben B', 'Khach Hang', 'buyer@example.com', 'link', 'pending')`,
      [orgA, signerPacketId, envPacketId],
    );
    await adminPool.query(
      `INSERT INTO ludy_sign.signing_token (org_id, envelope_id, signer_id, token_sha256, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '7 days')`,
      [orgA, envPacketId, signerPacketId, sha256Hex(packetRawToken)],
    );

    // Seed confidential HR envelope (must NEVER emit sellerContact publicly).
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope (
         org_id, id, title, status, routing_mode, source_kind, source_file_id, source_storage_key, source_generation,
         source_sha256, inspect_status, page_count, page_dimensions_json, seller_contact_json, created_by
       ) VALUES ($1, $2, 'HDLD', 'sent', 'parallel', 'hr_contract', $3, $4, 'gen-1', $5, 'passed', 2, '[]'::jsonb, $6::jsonb, $7)`,
      [
        orgA,
        envHrId,
        fileHr,
        `org/${orgA}/${fileHr}.pdf`,
        'c'.repeat(64),
        JSON.stringify({ name: 'HR', phone: '0912345678' }),
        userA,
      ],
    );
    await adminPool.query(
      `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, routing_order, signer_role, role_label, name, email, delivery_mode, status)
       VALUES ($1, $2, $3, 1, 'signer', 'Nhan vien', 'NV A', 'nv@example.com', 'link', 'pending')`,
      [orgA, signerHrId, envHrId],
    );
    await adminPool.query(
      `INSERT INTO ludy_sign.signing_token (org_id, envelope_id, signer_id, token_sha256, expires_at)
       VALUES ($1, $2, $3, $4, now() + interval '7 days')`,
      [orgA, envHrId, signerHrId, sha256Hex(hrRawToken)],
    );

    // Seed CRM party, deal, quotes, and quote_links for quote-to-sign bridge tests.
    const partyId = randomUUID();
    const dealId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_crm.party (org_id, id, name, kind, created_by) VALUES ($1, $2, 'Khach ABC', 'company', $3)`,
      [orgA, partyId, userA],
    );
    await adminPool.query(
      `INSERT INTO ludy_crm.deal (org_id, id, party_id, title, stage, created_by) VALUES ($1, $2, $3, 'Deal 1', 'proposal', $4)`,
      [orgA, dealId, partyId, userA],
    );
    for (const [qid, qnum, qstatus, qtok] of [
      [quoteAcceptedId, 'BG-2026-101', 'accepted', quoteAcceptedToken],
      [quoteSentId, 'BG-2026-102', 'sent', quoteSentToken],
      [quotePersonalOnlyId, 'BG-2026-103', 'accepted', quotePersonalToken],
    ] as const) {
      await adminPool.query(
        `INSERT INTO ludy_crm.quote (
           org_id, id, deal_id, party_id, number, revision, status, valid_until, sent_at,
           subtotal, vat_amount, total, buyer_name, created_by
         ) VALUES ($1, $2, $3, $4, $5, 1, $6, current_date + 30, now(), 1000000, 100000, 1100000, 'Khach ABC', $7)`,
        [orgA, qid, dealId, partyId, qnum, qstatus, userA],
      );
      await adminPool.query(
        `INSERT INTO ludy_crm.quote_link (org_id, quote_id, token_sha256, expires_at, created_by)
         VALUES ($1, $2, $3, now() + interval '7 days', $4)`,
        [orgA, qid, sha256Hex(qtok), userA],
      );
    }

    // Active template + public-hub direct link for quoteAcceptedId.
    const tplId = randomUUID();
    const dlId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_sign.template (
         org_id, id, title, status, source_file_id, source_storage_key, source_generation, source_sha256,
         inspect_status, page_count, page_dimensions_json, created_by
       ) VALUES ($1, $2, 'Template Bao Gia', 'active', $3, $4, 'gen-1', $5, 'passed', 2, '[]'::jsonb, $6)`,
      [orgA, tplId, fileA1, `org/${orgA}/${fileA1}.pdf`, shaA, userA],
    );
    await adminPool.query(
      `INSERT INTO ludy_sign.template_direct_link (
         org_id, id, template_id, token_sha256, enabled, require_email_otp, listed_on_public_hub, created_by
       ) VALUES ($1, $2, $3, $4, true, true, true, $5)`,
      [orgA, dlId, tplId, sha256Hex(`D${'x'.repeat(42)}`), userA],
    );
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope (
         org_id, id, title, status, routing_mode, source_kind, source_id, direct_link_id,
         source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, page_count, created_by
       ) VALUES ($1, $2, 'HD tu BG-101', 'sent', 'parallel', 'crm_quote', $3, $4, $5, $6, 'gen-1', $7, 'passed', 2, $8)`,
      [orgA, envPublicHubId, quoteAcceptedId, dlId, fileA1, `org/${orgA}/${fileA1}.pdf`, shaA, userA],
    );

    // Personal-only envelope (no direct_link_id) for quotePersonalOnlyId.
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope (
         org_id, id, title, status, routing_mode, source_kind, source_id,
         source_file_id, source_storage_key, source_generation, source_sha256, inspect_status, page_count, created_by
       ) VALUES ($1, $2, 'HD ca nhan BG-103', 'sent', 'parallel', 'crm_quote', $3, $4, $5, 'gen-1', $6, 'passed', 2, $7)`,
      [orgA, envPersonalOnlyId, quotePersonalOnlyId, fileA1, `org/${orgA}/${fileA1}.pdf`, shaA, userA],
    );
  });

  afterAll(async () => {
    await Promise.all([
      adminPool?.end(),
      appPool?.end(),
      tenantPool?.end(),
      workerPool?.end(),
    ]);
  });

  it('sanitizes seller_contact_json and drops unknown secret keys', async () => {
    const { rows } = await adminPool.query<{ cleaned: Record<string, unknown> | null }>(
      `SELECT ludy_sign.sanitize_seller_contact_json($1::jsonb) AS cleaned`,
      [
        JSON.stringify({
          name: 'Le Hoang',
          role: 'Sales',
          phone: '0987654321',
          email: 'bad?bcc=attacker@example.com',
          zaloUrl: 'https://evil.example/x',
          internalSecret: 'TOP_SECRET',
        }),
      ],
    );
    expect(rows[0]?.cleaned).toEqual({
      name: 'Le Hoang',
      role: 'Sales',
      phone: '0987654321',
    });
  });

  it('emits packetRole/isReadOnly and sanitized sellerContact on public_record_view and suppresses contact on hr_contract', async () => {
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

    const { rows: hrRows } = await appPool.query<{ view: Record<string, unknown> }>(
      `SELECT ludy_sign.public_record_view($1, NULL, 'vitest') AS view`,
      [sha256Hex(hrRawToken)],
    );
    expect(hrRows[0]?.view?.sellerContact).toBeNull();
  });

  it('blocks sign.field.set from placing fields on an intro_deck document (422)', async () => {
    const draftEnvId = randomUUID();
    const draftDocId = randomUUID();
    const draftSignerId = randomUUID();
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope (
         org_id, id, title, status, routing_mode, source_kind, source_file_id, source_storage_key, source_generation,
         source_sha256, inspect_status, page_count, created_by
       ) VALUES ($1, $2, 'Draft Packet', 'draft', 'parallel', 'standalone', $3, $4, 'gen-1', $5, 'passed', 2, $6)`,
      [orgA, draftEnvId, fileA1, `org/${orgA}/${fileA1}.pdf`, 'a'.repeat(64), userA],
    );
    await adminPool.query(
      `INSERT INTO ludy_sign.envelope_document (
         org_id, id, envelope_id, doc_index, title, file_id, storage_key, generation, source_sha256,
         inspect_status, page_count, packet_role
       ) VALUES ($1, $2, $3, 1, 'Intro Deck', $4, $5, 'gen-1', $6, 'passed', 2, 'intro_deck')`,
      [orgA, draftDocId, draftEnvId, fileA2, `org/${orgA}/${fileA2}.pdf`, 'b'.repeat(64)],
    );
    await adminPool.query(
      `INSERT INTO ludy_sign.signer (org_id, id, envelope_id, routing_order, signer_role, role_label, name, delivery_mode, status)
       VALUES ($1, $2, $3, 1, 'signer', 'Ben B', 'Signer', 'link', 'pending')`,
      [orgA, draftSignerId, draftEnvId],
    );

    await expect(
      runtime.execute(
        'sign.field.set',
        {
          envelopeId: draftEnvId,
          fields: [
            {
              documentId: draftDocId,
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
        { orgId: orgA, userId: userA, role: 'owner' },
      ),
    ).rejects.toThrow(/intro deck/i);
  });

  it('enforces tenant isolation, accepted-only gating, and zero bearer-token exposure in public_quote_sign_bridge', async () => {
    // Active public-hub direct link returns safe non-token path /-/sign/p/<slug>.
    const { rows: hubRows } = await appPool.query<{ bridge: Record<string, unknown> | null }>(
      `SELECT ludy_sign.public_quote_sign_bridge_for_token($1::uuid, $2) AS bridge`,
      [orgA, quoteAcceptedToken],
    );
    expect(hubRows[0]?.bridge).toEqual({
      envelopeTitle: 'HD tu BG-101',
      status: 'sent',
      directSignPath: `/-/sign/p/${slugA}`,
    });

    // Personal-only envelope returns directSignPath: null (ZERO bearer token leakage).
    const { rows: personalRows } = await appPool.query<{ bridge: Record<string, unknown> | null }>(
      `SELECT ludy_sign.public_quote_sign_bridge_for_token($1::uuid, $2) AS bridge`,
      [orgA, quotePersonalToken],
    );
    expect(personalRows[0]?.bridge).toEqual({
      envelopeTitle: 'HD ca nhan BG-103',
      status: 'sent',
      directSignPath: null,
    });
    expect(JSON.stringify(personalRows[0]?.bridge)).not.toContain('#');

    // Non-accepted quote returns null.
    const { rows: sentRows } = await appPool.query<{ bridge: Record<string, unknown> | null }>(
      `SELECT ludy_sign.public_quote_sign_bridge_for_token($1::uuid, $2) AS bridge`,
      [orgA, quoteSentToken],
    );
    expect(sentRows[0]?.bridge).toBeNull();

    // Cross-tenant isolation: orgB cannot query orgA's quote or token.
    const { rows: crossOrgTokenRows } = await appPool.query<{ bridge: Record<string, unknown> | null }>(
      `SELECT ludy_sign.public_quote_sign_bridge_for_token($1::uuid, $2) AS bridge`,
      [orgB, quoteAcceptedToken],
    );
    expect(crossOrgTokenRows[0]?.bridge).toBeNull();

    const { rows: crossOrgIdRows } = await appPool.query<{ bridge: Record<string, unknown> | null }>(
      `SELECT ludy_sign.public_quote_sign_bridge($1::uuid, $2::uuid) AS bridge`,
      [orgB, quoteAcceptedId],
    );
    expect(crossOrgIdRows[0]?.bridge).toBeNull();
  });
});
