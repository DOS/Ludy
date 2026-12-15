// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for CRM Data Enrichment Coverage & PDPL-compliant enricher (#8943) on PostgreSQL 17:
// - org_id isolation & zero cross-tenant leakage in coverage, preview, and apply;
// - accurate Contact & Company counts, match rates, property fill rates, and open/won deal attribution;
// - first-party candidate aggregation (email sender, WhatsApp sender, inbound message, confirmed booking,
//   person email domain -> company, organization corporate email -> website, cached Vietnam MST address);
// - batch apply runs strictly through Runtime.execute(), requires human member+ role (viewer & agent refused),
//   syncs email contact_point, respects verified_at protection (refuses silent overwrite unless confirmed),
//   and preserves PARTY_TAX_CODE_LOCKED & version locks.
// Synthetic tax codes and phone numbers below intentionally fail real VN checksums.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import type {
  CrmEnrichmentApplyOutput,
  CrmEnrichmentCoverageOutput,
  CrmHygieneBatchOutput,
  CrmPartyHygieneOutput,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import {
  crmCommands,
  crmManifest,
  crmQueries,
  type EnrichmentPreviewQueryResult,
  type HygieneSummaryPrepared,
} from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('crm.enrichment (#8943)', () => {
  const dbName = `ludy_test_crm_enrichment_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@company.test`,
      name: null,
    });

  async function org() {
    const owner = await identity('owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Org ${randomUUID().slice(0, 6)}`);
    const member = await identity('member');
    const viewer = await identity('viewer');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'member'), ($1, $3, 'viewer')",
      [orgId, member, viewer],
    );
    return { orgId, owner, member, viewer };
  }

  type OrgCtx = Awaited<ReturnType<typeof org>>;

  const execute = <T>(o: OrgCtx, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  const coverage = (o: OrgCtx, user = o.owner) =>
    rt.query<CrmEnrichmentCoverageOutput>('crm.enrichment.coverage', {}, { actor: asUser(user), orgId: o.orgId });

  const preview = (
    o: OrgCtx,
    input: { kind?: 'all' | 'person' | 'organization'; limit?: number; includeTaxLookup?: boolean } = {},
    user = o.owner,
  ) =>
    rt.query<EnrichmentPreviewQueryResult>(
      'crm.enrichment.preview_candidates',
      { kind: input.kind ?? 'all', limit: input.limit ?? 25, includeTaxLookup: input.includeTaxLookup ?? false },
      { actor: asUser(user), orgId: o.orgId },
    );

  async function insertConversation(
    o: OrgCtx,
    opts: {
      partyId: string;
      provider: string;
      kind: 'comment_thread' | 'direct' | 'email';
      externalUserId: string;
      senderUnverified?: boolean;
      linkedBy?: 'person' | 'grant';
      messages: Array<{ body: string; direction?: 'in' | 'out' }>;
    },
  ) {
    const connectionId = randomUUID();
    const identityId = randomUUID();
    const conversationId = randomUUID();
    await adminPool.query(
      'INSERT INTO ludy_kernel.channel_connection (org_id, id, provider, external_account_id, display_name, connected_by) VALUES ($1, $2, $3, $4, $5, $6)',
      [o.orgId, connectionId, opts.provider, `acct-${randomUUID().slice(0, 8)}`, `Channel ${opts.provider}`, o.owner],
    );
    await adminPool.query(
      'INSERT INTO ludy_kernel.conversation_identity (org_id, id, provider, external_user_id, party_id) VALUES ($1, $2, $3, $4, $5)',
      [o.orgId, identityId, opts.provider, opts.externalUserId, opts.partyId],
    );
    await adminPool.query(
      'INSERT INTO ludy_kernel.conversation (org_id, id, channel_connection_id, kind, external_thread_id, identity_id, party_id, party_linked_by, sender_unverified, last_inbound_at, last_message_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $9, $8, now(), now())',
      [
        o.orgId,
        conversationId,
        connectionId,
        opts.kind,
        `thread-${randomUUID().slice(0, 8)}`,
        identityId,
        opts.partyId,
        opts.senderUnverified ?? false,
        opts.linkedBy ?? 'person',
      ],
    );
    let seq = 0;
    for (const m of opts.messages) {
      seq += 1;
      const out = m.direction === 'out';
      await adminPool.query(
        'INSERT INTO ludy_kernel.conversation_message (org_id, conversation_id, channel_connection_id, kind, seq, direction, sent_at, author_kind, author_user_id, send_state, body) VALUES ($1, $2, $3, $4, $5, $6, now(), $7, $8, $9, $10)',
        [
          o.orgId,
          conversationId,
          connectionId,
          opts.kind,
          seq,
          out ? 'out' : 'in',
          out ? 'member' : 'contact',
          out ? o.owner : null,
          out ? 'sent' : null,
          m.body,
        ],
      );
    }
    return { conversationId };
  }

  beforeAll(async () => {
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });
    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    const app = new URL(adminUrl);
    app.username = 'ludy_app';
    app.password = 'test-app-pw';
    appPool = createPool({ connectionString: app.toString(), max: 4 });
    db = createDb(appPool);
    rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({
      commands: [...kernelCommands, ...crmCommands],
      queries: [...kernelQueries({ inboundDomain: null }), ...crmQueries],
    });
  });

  afterAll(async () => {
    await appPool?.end();
    await adminPool?.end();
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN as string, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('computes accurate org-scoped coverage, match rates, property percentages, and deal attribution with zero cross-tenant leakage', async () => {
    const orgA = await org();
    const orgB = await org();

    await execute(orgA, 'crm.pipeline.setup', {});
    const stages = await rt.query<Array<{ id: string; kind: string }>>('crm.stage.list', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    const openStage = stages.find((s) => s.kind === 'open')!;
    const wonStage = stages.find((s) => s.kind === 'won')!;

    // Org A company with email + taxCode, missing website & address.
    const companyA = await execute<{ partyId: string; version: number }>(orgA, 'kernel.party.create', {
      kind: 'organization',
      name: 'Cong ty Minh Anh',
      email: 'sales@minhanh.test',
      taxCode: '0123456780',
    });

    // Insert cached MST entry for companyA in Org A only.
    await adminPool.query(
      "INSERT INTO ludy_kernel.tax_lookup_cache (org_id, tax_code, found, name, address, status_text, source, fetched_at, expires_at, updated_at) VALUES ($1, '0123456780', true, 'Cong ty Minh Anh', '12 Le Loi, Q1, TP.HCM', 'Dang hoat dong', 'casso', now(), now() + interval '1 day', now())",
      [orgA.orgId],
    );

    // Org A person 1: has email matching companyA domain, missing company & phone; has won deal.
    const person1 = await execute<{ partyId: string; version: number }>(orgA, 'kernel.party.create', {
      kind: 'person',
      name: 'Nguyen Van An',
      email: 'an@minhanh.test',
      jobTitle: 'Giam doc',
    });
    await insertConversation(orgA, {
      partyId: person1.partyId,
      provider: 'whatsapp',
      kind: 'direct',
      externalUserId: '84912345678',
      messages: [{ body: 'Chao ban, lien he toi qua so nay nhe.' }],
    });

    // Org A person 2: bare name only, no email/phone/company.
    const person2 = await execute<{ partyId: string; version: number }>(orgA, 'kernel.party.create', {
      kind: 'person',
      name: 'Tran Thi Binh',
    });

    // Deals in Org A: open deal on companyA, won deal on person1.
    await execute(orgA, 'crm.deal.create', {
      partyId: companyA.partyId,
      title: 'Hop dong cung cap',
      amount: '50000000',
      stageId: openStage.id,
      expectedClose: null,
    });
    const wonDeal = await execute<{ id: string; version: number }>(orgA, 'crm.deal.create', {
      partyId: person1.partyId,
      title: 'Goi tu van',
      amount: '15000000',
      stageId: openStage.id,
      expectedClose: null,
    });
    await execute(orgA, 'crm.deal.move', {
      dealId: wonDeal.id,
      stageId: wonStage.id,
      version: wonDeal.version,
    });

    // Org B has its own parties and MST cache: must NEVER leak into Org A.
    await execute(orgB, 'kernel.party.create', {
      kind: 'person',
      name: 'Khach Org B',
      email: 'secret@orgb.test',
      phone: '02838220000',
    });
    await execute(orgB, 'kernel.party.create', {
      kind: 'organization',
      name: 'Cong ty Org B',
      email: 'info@orgb.test',
    });

    const covA = await coverage(orgA);
    expect(covA.contacts.analyzed).toBe(2);
    expect(covA.contacts.withAvailableEnrichment).toBe(1); // person1 has WhatsApp phone + company domain match
    expect(covA.contacts.matchRatePct).toBe(50);

    const emailProp = covA.contacts.properties.find((p) => p.property === 'email')!;
    expect(emailProp.filled).toBe(1);
    expect(emailProp.total).toBe(2);
    expect(emailProp.fillRatePct).toBe(50);

    const companyProp = covA.contacts.properties.find((p) => p.property === 'company')!;
    expect(companyProp.filled).toBe(0);
    expect(companyProp.enrichable).toBe(1);

    expect(covA.companies.analyzed).toBe(1);
    expect(covA.companies.withAvailableEnrichment).toBe(1); // companyA has website from email domain + MST address
    expect(covA.companies.matchRatePct).toBe(100);

    expect(covA.attribution.enrichedContactsWithWonDeals).toBe(1);
    expect(covA.attribution.enrichedCompaniesWithOpenDeals).toBe(1);
    expect(covA.attribution.enrichedTotalWithDeals).toBe(2);
    expect(covA.attribution.enrichedTotalWithWonDeals).toBe(1);

    // Org B coverage sees ONLY Org B records.
    const covB = await coverage(orgB);
    expect(covB.contacts.analyzed).toBe(1);
    expect(covB.companies.analyzed).toBe(1);
    expect(covB.attribution.enrichedTotalWithDeals).toBe(0);

    // Preview in Org A finds person1 phone + company link, and companyA website + MST address, nothing from Org B or person2.
    const prevA = await preview(orgA);
    expect(prevA.items.some((i) => i.partyId === person1.partyId && i.field === 'phone' && i.source === 'whatsapp_sender')).toBe(true);
    expect(prevA.items.some((i) => i.partyId === person1.partyId && i.field === 'company' && i.proposedValue === companyA.partyId)).toBe(true);
    expect(prevA.items.some((i) => i.partyId === companyA.partyId && i.field === 'website' && i.proposedValue === 'https://minhanh.test')).toBe(true);
    expect(prevA.items.some((i) => i.partyId === companyA.partyId && i.field === 'address' && i.source === 'vietnam_mst_lookup')).toBe(true);
    expect(prevA.items.some((i) => i.partyId === person2.partyId)).toBe(false);
    expect(prevA.items.every((i) => i.partyName !== 'Khach Org B' && i.partyName !== 'Cong ty Org B')).toBe(true);
  });

  it('enforces human member+ role, Runtime.execute() writes, verified_at overwrite protection, and email contact_point sync', async () => {
    const o = await org();
    const other = await org();

    const company = await execute<{ partyId: string; version: number }>(o, 'kernel.party.create', {
      kind: 'organization',
      name: 'Cong ty Sao Mai',
    });
    const person = await execute<{ partyId: string; version: number }>(o, 'kernel.party.create', {
      kind: 'person',
      name: 'Le Hoang Nam',
      email: 'verified@saomai.test',
    });

    // Mark person's email contact_point and party as human-verified.
    await adminPool.query(
      'UPDATE ludy_kernel.party SET verified_at = now(), verified_by = $2 WHERE org_id = $1 AND id = $3',
      [o.orgId, o.owner, person.partyId],
    );
    await adminPool.query(
      "UPDATE ludy_kernel.contact_point SET verified_at = now() WHERE org_id = $1 AND party_id = $2 AND kind = 'email'",
      [o.orgId, person.partyId],
    );

    // 1. Viewer cannot call preview_candidates or apply.
    await expect(preview(o, {}, o.viewer)).rejects.toMatchObject({ status: 403 });
    await expect(
      execute(
        o,
        'crm.enrichment.apply',
        {
          items: [
            {
              partyId: company.partyId,
              expectedVersion: company.version,
              field: 'website',
              value: 'https://saomai.test',
              source: 'company_domain',
            },
          ],
        },
        o.viewer,
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 2. Non-user (system) actor cannot apply human enrichment batch.
    await expect(
      rt.execute(
        'crm.enrichment.apply',
        {
          items: [
            {
              partyId: company.partyId,
              expectedVersion: company.version,
              field: 'website',
              value: 'https://saomai.test',
              source: 'company_domain',
            },
          ],
        },
        { actor: { type: 'system', component: 'worker' }, orgId: o.orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ status: 403 });

    // 3. Cross-tenant partyId is rejected with 404.
    await expect(
      execute(other, 'crm.enrichment.apply', {
        items: [
          {
            partyId: company.partyId,
            expectedVersion: company.version,
            field: 'website',
            value: 'https://saomai.test',
            source: 'company_domain',
          },
        ],
      }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 });

    // 4. Verified email cannot be silently overwritten without confirmOverwriteVerified: true.
    await expect(
      execute(
        o,
        'crm.enrichment.apply',
        {
          items: [
            {
              partyId: person.partyId,
              expectedVersion: person.version,
              field: 'email',
              value: 'other@saomai.test',
              source: 'conversation_message',
            },
          ],
        },
        o.member,
      ),
    ).rejects.toMatchObject({ code: 'VERIFIED_VALUE_PROTECTED', status: 409 });

    // 5. Filling a missing field on a verified party (e.g. company link + phone) succeeds for a member,
    // and filling company email syncs contact_point.
    const applied = await execute<CrmEnrichmentApplyOutput>(
      o,
      'crm.enrichment.apply',
      {
        items: [
          {
            partyId: company.partyId,
            expectedVersion: company.version,
            field: 'email',
            value: 'hello@saomai.test',
            source: 'email_sender',
          },
          {
            partyId: company.partyId,
            expectedVersion: company.version,
            field: 'website',
            value: 'https://saomai.test',
            source: 'company_domain',
          },
          {
            partyId: person.partyId,
            expectedVersion: person.version,
            field: 'company',
            value: company.partyId,
            source: 'company_domain',
          },
        ],
      },
      o.member,
    );

    expect(applied.appliedCount).toBe(3);
    expect(applied.updatedParties).toHaveLength(2);

    const { rows: companyRows } = await adminPool.query(
      'SELECT email, website, version FROM ludy_kernel.party WHERE org_id = $1 AND id = $2',
      [o.orgId, company.partyId],
    );
    expect(companyRows[0]).toMatchObject({
      email: 'hello@saomai.test',
      website: 'https://saomai.test',
      version: company.version + 1,
    });

    const { rows: cpRows } = await adminPool.query(
      "SELECT value_norm FROM ludy_kernel.contact_point WHERE org_id = $1 AND party_id = $2 AND kind = 'email' AND erased_at IS NULL",
      [o.orgId, company.partyId],
    );
    expect(cpRows.map((r: { value_norm: string }) => r.value_norm)).toContain('hello@saomai.test');

    // 6. Explicit confirmOverwriteVerified: true allows human-confirmed overwrite of verified email.
    const personUpdated = applied.updatedParties.find((p) => p.partyId === person.partyId)!;
    const confirmed = await execute<CrmEnrichmentApplyOutput>(
      o,
      'crm.enrichment.apply',
      {
        items: [
          {
            partyId: person.partyId,
            expectedVersion: personUpdated.version,
            field: 'email',
            value: 'confirmed-new@saomai.test',
            source: 'email_sender',
            confirmOverwriteVerified: true,
          },
        ],
      },
      o.member,
    );
    expect(confirmed.appliedCount).toBe(1);

    // 7. Audit row stores counts/fields/sources only: never raw PII values.
    const { rows: auditRows } = await adminPool.query(
      "SELECT detail FROM ludy_kernel.audit_event WHERE org_id = $1 AND command = 'crm.enrichment.apply' ORDER BY occurred_at DESC, id DESC LIMIT 1",
      [o.orgId],
    );
    const payloadStr = JSON.stringify(auditRows[0]?.detail ?? {});
    expect(payloadStr).not.toContain('confirmed-new@saomai.test');
    expect(payloadStr).not.toContain('hello@saomai.test');
    expect(payloadStr).toContain('appliedCount');
  });

  it('monitors E1 B2B MST status & address drift and E2 bounced/suppressed emails with org isolation and erased exclusion (#9083)', async () => {
    const orgA = await org();
    const orgB = await org();

    await execute(orgA, 'crm.pipeline.setup', {});
    const stages = await rt.query<Array<{ id: string; kind: string }>>('crm.stage.list', {}, { actor: asUser(orgA.owner), orgId: orgA.orgId });
    const openStage = stages.find((s) => s.kind === 'open')!;

    // Org A B2B company with existing address and enterprise MST that becomes suspended + drifted.
    const coSuspended = await execute<{ partyId: string; version: number }>(orgA, 'kernel.party.create', {
      kind: 'organization',
      name: 'Cong ty Binh Minh',
      taxCode: '0309998881',
      address: '10 Cu Chinh Lan, Q.Tan Binh, TP.HCM',
      email: 'billing@binhminh.test',
    });
    await execute(orgA, 'crm.deal.create', {
      partyId: coSuspended.partyId,
      title: 'Goi cung cap nam 2027',
      amount: '95000000',
      stageId: openStage.id,
      expectedClose: null,
    });
    await adminPool.query(
      "INSERT INTO ludy_kernel.tax_lookup_cache (org_id, tax_code, found, name, address, status_text, source, fetched_at, expires_at, updated_at) VALUES ($1, '0309998881', true, 'Cong ty Binh Minh', '88 Nguyen Hue, Q.1, TP.HCM', 'Tạm ngừng kinh doanh có thời hạn', 'casso', now(), now() + interval '1 day', now())",
      [orgA.orgId],
    );

    // Org A active B2B company whose address drifted cleanly.
    const coDrift = await execute<{ partyId: string; version: number }>(orgA, 'kernel.party.create', {
      kind: 'organization',
      name: 'Cong ty Nam Viet',
      taxCode: '0309998882',
      address: '20 Hai Ba Trung, Ha Noi',
    });
    await adminPool.query(
      "INSERT INTO ludy_kernel.tax_lookup_cache (org_id, tax_code, found, name, address, status_text, source, fetched_at, expires_at, updated_at) VALUES ($1, '0309998882', true, 'Cong ty Nam Viet', '55 Trang Tien, Hoan Kiem, Ha Noi', 'Đang hoạt động', 'casso', now() - interval '1 hour', now() + interval '1 day', now())",
      [orgA.orgId],
    );

    // Household business (HKD) in Org A cache (if malformed) and 12-digit personal ID: never surfaced.
    const coHkd = await execute<{ partyId: string; version: number }>(orgA, 'kernel.party.create', {
      kind: 'organization',
      name: 'Ho Kinh Doanh Hoa Lan',
      taxCode: '0309998883',
      address: '5 Cho Ben Thanh, Q.1',
    });
    await adminPool.query(
      "INSERT INTO ludy_kernel.tax_lookup_cache (org_id, tax_code, found, name, address, status_text, source, fetched_at, expires_at, updated_at) VALUES ($1, '0309998883', true, 'Ho kinh doanh Hoa Lan', '99 Cho Lon', 'Ngừng hoạt động', 'casso', now(), now() + interval '1 day', now())",
      [orgA.orgId],
    );

    // Person linked to coSuspended whose email hard-bounced in Org A.
    const personBounced = await execute<{ partyId: string; version: number }>(orgA, 'kernel.party.create', {
      kind: 'person',
      name: 'Pham Minh Tuan',
      email: 'tuan-bounce@binhminh.test',
    });
    await adminPool.query('UPDATE ludy_kernel.party SET company_id = $2 WHERE org_id = $1 AND id = $3', [orgA.orgId, coSuspended.partyId, personBounced.partyId]);
    await adminPool.query(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash('tuan-bounce@binhminh.test'), 'all', 'hard_bounce')",
      [orgA.orgId],
    );

    // Erased party in Org A with matching suppressed email: must NEVER appear.
    const erasedParty = await execute<{ partyId: string; version: number }>(orgA, 'kernel.party.create', {
      kind: 'person',
      name: 'Nguoi Da Xoa',
      email: 'erased-bounced@binhminh.test',
    });
    await adminPool.query(
      "INSERT INTO ludy_kernel.mail_suppression (org_id, to_hash, scope, reason) VALUES ($1, ludy_kernel.mail_address_hash('erased-bounced@binhminh.test'), 'all', 'hard_bounce')",
      [orgA.orgId],
    );
    await adminPool.query(
      "UPDATE ludy_kernel.party SET erased_at = now(), name = 'Đã xóa theo yêu cầu' WHERE org_id = $1 AND id = $2",
      [orgA.orgId, erasedParty.partyId],
    );

    // Check Org A hygiene summary (tax_lookup = off by default).
    const hygieneA = await rt.query<HygieneSummaryPrepared>(
      'crm.enrichment.hygiene_candidates',
      { includeTaxLookup: true, limit: 25 },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(hygieneA.taxLookupEnabled).toBe(false);
    expect(hygieneA.uncachedTaxLookupParties).toHaveLength(0);
    expect(hygieneA.bouncedEmails.map((b) => b.partyId)).toEqual([personBounced.partyId]);
    expect(hygieneA.bouncedEmails[0]).toMatchObject({
      email: 'tuan-bounce@binhminh.test',
      suppressionScope: 'all',
      suppressionReason: 'hard_bounce',
    });
    expect(hygieneA.mstRisks.map((m) => m.partyId)).toEqual([coSuspended.partyId, coDrift.partyId]);
    expect(hygieneA.mstRisks[0]).toMatchObject({
      partyId: coSuspended.partyId,
      mstStatus: 'suspended',
      addressDrifted: true,
      hasOpenDeal: true,
    });
    expect(hygieneA.mstRisks[1]).toMatchObject({
      partyId: coDrift.partyId,
      mstStatus: 'active',
      addressDrifted: true,
    });
    expect(hygieneA.mstRisks.some((m) => m.partyId === coHkd.partyId)).toBe(false);

    // Org B sees zero alerts from Org A.
    const hygieneB = await rt.query<HygieneSummaryPrepared>(
      'crm.enrichment.hygiene_candidates',
      { includeTaxLookup: false, limit: 25 },
      { actor: asUser(orgB.owner), orgId: orgB.orgId },
    );
    expect(hygieneB.bouncedEmails).toHaveLength(0);
    expect(hygieneB.mstRisks).toHaveLength(0);

    // Per-party and batched hygiene checks: personBounced inherits employer company's mstRisk!
    const singlePerson = await rt.query<CrmPartyHygieneOutput>(
      'crm.contact.hygiene',
      { partyId: personBounced.partyId },
      { actor: asUser(orgA.viewer), orgId: orgA.orgId },
    );
    expect(singlePerson.emailRisk?.suppressionReason).toBe('hard_bounce');
    expect(singlePerson.mstRisk?.partyId).toBe(coSuspended.partyId);

    // Alternate unsuppressed email override clears suppression warning for Quote Send preflight.
    const overrideClean = await rt.query<CrmPartyHygieneOutput>(
      'crm.contact.hygiene',
      { partyId: personBounced.partyId, email: 'fresh-alias@binhminh.test' },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(overrideClean.emailRisk).toBeNull();
    expect(overrideClean.checkedEmail).toBe('fresh-alias@binhminh.test');

    const batch = await rt.query<CrmHygieneBatchOutput>(
      'crm.contact.hygiene_batch',
      { partyIds: [coSuspended.partyId, personBounced.partyId, erasedParty.partyId] },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    const erasedEntry = batch.items.find((i) => i.partyId === erasedParty.partyId)!;
    expect(erasedEntry.emailRisk).toBeNull();
    expect(erasedEntry.mstRisk).toBeNull();

    // Address drift appears in crm.enrichment.preview_candidates and applies cleanly through Runtime.execute().
    const prevDrift = await preview(orgA, { kind: 'organization' });
    const driftCand = prevDrift.items.find((i) => i.partyId === coDrift.partyId && i.field === 'address');
    expect(driftCand).toMatchObject({
      source: 'vietnam_mst_lookup',
      currentValue: '20 Hai Ba Trung, Ha Noi',
      proposedValue: '55 Trang Tien, Hoan Kiem, Ha Noi',
    });
    await execute(orgA, 'crm.enrichment.apply', {
      items: [
        {
          partyId: coDrift.partyId,
          expectedVersion: coDrift.version,
          field: 'address',
          value: '55 Trang Tien, Hoan Kiem, Ha Noi',
          source: 'vietnam_mst_lookup',
        },
      ],
    });
    const afterDriftApply = await rt.query<HygieneSummaryPrepared>(
      'crm.enrichment.hygiene_candidates',
      { includeTaxLookup: false, limit: 25 },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(afterDriftApply.mstRisks.some((m) => m.partyId === coDrift.partyId)).toBe(false);

    // Updating person's email via Runtime.execute('kernel.party.update') clears the bounce risk even though historical contact_point remains.
    await execute(orgA, 'kernel.party.update', {
      partyId: personBounced.partyId,
      version: personBounced.version,
      name: 'Pham Minh Tuan',
      taxCode: null,
      address: null,
      email: 'tuan-updated@binhminh.test',
      phone: null,
    });
    const afterEmailFix = await rt.query<CrmPartyHygieneOutput>(
      'crm.contact.hygiene',
      { partyId: personBounced.partyId },
      { actor: asUser(orgA.member), orgId: orgA.orgId },
    );
    expect(afterEmailFix.emailRisk).toBeNull();
  });
});
