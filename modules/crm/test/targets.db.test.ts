// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for Target Accounts & Contact Lifecycle Stage + Monthly/Quarterly Sales Revenue Targets (#9551 Slice 2):
// - ludy_crm.party_profile: set/get/upsert, contact list Filter AST by lifecycle_stage and target_tier,
//   viewer write refusal (403), REVOKE DELETE, cross-org RLS isolation.
// - ludy_crm.sales_target: owner/admin upsert & delete, member/viewer write refusal (403),
//   exact won revenue & attainment calculation in VND with Vietnam +07:00 boundaries, cross-org RLS isolation.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { ACTIVITY_SHORT_NUMBER_REASON, createOrg, kernelCommands, kernelManifest, kernelQueries, REDACTED_MARK, upsertIdentity } from '@ludy/kernel';
import type { ContactPage, Deal, PartyProfile, PersonalDataErasure, PersonalDataResult, PipelineStage, SalesTarget, SalesTargetProgress } from '@ludy/kernel-contract';
import { DomainError, Runtime } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

suite('crm.party_profile & crm.sales_target on PostgreSQL (#9551 Slice 2)', () => {
  const dbName = `ludy_test_crm_targets_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let db: Db;
  let rt: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });

  const identity = (name: string) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${name}-${randomUUID().slice(0, 8)}@targets.test`,
      name,
    });

  async function org(locale?: { localizationPack?: 'vn' | 'global'; countryCode?: string; baseCurrency?: string }) {
    const owner = await identity('Owner');
    const { orgId } = await createOrg(rt, asUser(owner), `Targets Org ${randomUUID().slice(0, 6)}`, undefined, 'company', locale);
    const admin = await identity('Admin');
    const member = await identity('Member');
    const viewer = await identity('Viewer');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, admin, member, viewer],
    );
    return { orgId, owner, admin, member, viewer };
  }

  type OrgCtx = Awaited<ReturnType<typeof org>>;

  const exec = <T>(o: OrgCtx, name: string, input: unknown, user = o.owner) =>
    rt.execute<T>(name, input, { actor: asUser(user), orgId: o.orgId, idempotencyKey: randomUUID() });

  const query = <T>(o: OrgCtx, name: string, input: unknown, user = o.owner) =>
    rt.query<T>(name, input, { actor: asUser(user), orgId: o.orgId });

  beforeAll(async () => {
    if (!ADMIN) return;
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`CREATE DATABASE ${dbName}`);
    await rootPool.end();
    const base = new URL(ADMIN);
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
    const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
    await rootPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await rootPool.end();
  });

  it('tracks Target Account tiers and Contact Lifecycle Stages, supports filtering, enforces RBAC and tenant isolation', async () => {
    const orgA = await org();
    const orgB = await org();

    const p1 = await exec<{ partyId: string }>(orgA, 'kernel.party.create', { kind: 'organization', name: 'Công ty Minh Phát' });
    const p2 = await exec<{ partyId: string }>(orgA, 'kernel.party.create', { kind: 'organization', name: 'Công ty An Khang' });
    const pB = await exec<{ partyId: string }>(orgB, 'kernel.party.create', { kind: 'organization', name: 'Công ty Khác' });

    // Default: no profile row yet
    expect(await query<PartyProfile | null>(orgA, 'crm.party_profile.get', { partyId: p1.partyId })).toBeNull();

    // Viewer cannot write profile
    await expect(
      exec(orgA, 'crm.party_profile.set', { partyId: p1.partyId, lifecycleStage: 'target', targetTier: 'a' }, orgA.viewer),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<DomainError>);

    // Member marks p1 as Target Account Tier A
    const saved = await exec<PartyProfile>(
      orgA,
      'crm.party_profile.set',
      {
        partyId: p1.partyId,
        lifecycleStage: 'target',
        targetTier: 'a',
        targetOwnerUserId: orgA.member,
        targetNotes: 'Ưu tiên Q2',
      },
      orgA.member,
    );
    expect(saved).toMatchObject({
      partyId: p1.partyId,
      lifecycleStage: 'target',
      targetTier: 'a',
      targetOwnerUserId: orgA.member,
      targetNotes: 'Ưu tiên Q2',
    });

    // Rejects cross-org owner userId
    await expect(
      exec(orgA, 'crm.party_profile.set', {
        partyId: p1.partyId,
        lifecycleStage: 'target',
        targetTier: 'a',
        targetOwnerUserId: orgB.owner,
      }),
    ).rejects.toMatchObject({ status: 422 } satisfies Partial<DomainError>);

    // Cross-org party is not visible (404)
    await expect(query(orgA, 'crm.party_profile.get', { partyId: pB.partyId })).rejects.toMatchObject({
      status: 404,
    } satisfies Partial<DomainError>);

    // Filter contact list by lifecycle_stage and target_tier
    const targets = await query<ContactPage>(orgA, 'crm.contact.list', {
      filters: { v: 1, all: [{ field: 'lifecycle_stage', op: 'is', value: 'target' }] },
    });
    expect(targets.items.map((c) => c.name)).toEqual(['Công ty Minh Phát']);
    expect(targets.items[0]?.profile?.targetTier).toBe('a');

    const tierA = await query<ContactPage>(orgA, 'crm.contact.list', {
      filters: { v: 1, all: [{ field: 'target_tier', op: 'is', value: 'a' }] },
    });
    expect(tierA.items.map((c) => c.id)).toEqual([p1.partyId]);

    // p2 has no party_profile row -> defaults to 'lead' in lifecycle_stage filter
    const leads = await query<ContactPage>(orgA, 'crm.contact.list', {
      filters: { v: 1, all: [{ field: 'lifecycle_stage', op: 'is', value: 'lead' }] },
    });
    expect(leads.items.map((c) => c.id)).toContain(p2.partyId);
    expect(leads.items.map((c) => c.id)).not.toContain(p1.partyId);

    // Omitting optional fields on upsert preserves existing tier/owner/notes instead of wiping them
    const stageOnly = await exec<PartyProfile>(orgA, 'crm.party_profile.set', {
      partyId: p1.partyId,
      lifecycleStage: 'prospect',
    });
    expect(stageOnly.id).toBe(saved.id);
    expect(stageOnly.lifecycleStage).toBe('prospect');
    expect(stageOnly.targetTier).toBe('a');
    expect(stageOnly.targetOwnerUserId).toBe(orgA.member);
    expect(stageOnly.targetNotes).toBe('Ưu tiên Q2');

    // Explicit null clears fields cleanly
    const updated = await exec<PartyProfile>(orgA, 'crm.party_profile.set', {
      partyId: p1.partyId,
      lifecycleStage: 'customer',
      targetTier: 'b',
      targetOwnerUserId: null,
      targetNotes: null,
    });
    expect(updated.id).toBe(saved.id);
    expect(updated.lifecycleStage).toBe('customer');
    expect(updated.targetTier).toBe('b');

    // DELETE is revoked from ludy_tenant / ludy_app
    await expect(
      appPool.query('DELETE FROM ludy_crm.party_profile WHERE org_id = $1 AND id = $2', [orgA.orgId, saved.id]),
    ).rejects.toThrow(/permission denied/);
  });

  it('enforces owner/admin RBAC on sales_target and computes exact VND attainment across Vietnam period boundaries', async () => {
    const orgA = await org();
    const orgB = await org();

    // Member and viewer cannot upsert sales targets
    await expect(
      exec(
        orgA,
        'crm.sales_target.upsert',
        { periodKind: 'month', periodStart: '2026-05-01', scopeKind: 'org', targetAmount: '500000000' },
        orgA.member,
      ),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<DomainError>);
    await expect(
      exec(
        orgA,
        'crm.sales_target.upsert',
        { periodKind: 'month', periodStart: '2026-05-01', scopeKind: 'org', targetAmount: '500000000' },
        orgA.viewer,
      ),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<DomainError>);

    // Owner sets org monthly target; admin sets member monthly target
    const orgTarget = await exec<SalesTarget>(orgA, 'crm.sales_target.upsert', {
      periodKind: 'month',
      periodStart: '2026-05-01',
      scopeKind: 'org',
      targetAmount: '500000000.00',
    });
    expect(orgTarget.periodEnd).toBe('2026-05-31');
    expect(orgTarget.targetAmount).toBe('500000000');

    const memberTarget = await exec<SalesTarget>(
      orgA,
      'crm.sales_target.upsert',
      {
        periodKind: 'month',
        periodStart: '2026-05-01',
        scopeKind: 'member',
        userId: orgA.member,
        targetAmount: '200000000.50',
      },
      orgA.admin,
    );
    expect(memberTarget.userId).toBe(orgA.member);

    // Upserting same period+scope updates in place without duplicating
    const orgTargetUpdated = await exec<SalesTarget>(orgA, 'crm.sales_target.upsert', {
      periodKind: 'month',
      periodStart: '2026-05-01',
      scopeKind: 'org',
      targetAmount: '400000000',
    });
    expect(orgTargetUpdated.id).toBe(orgTarget.id);
    expect(orgTargetUpdated.targetAmount).toBe('400000000');

    // Rejects cross-org member userId
    await expect(
      exec(orgA, 'crm.sales_target.upsert', {
        periodKind: 'month',
        periodStart: '2026-05-01',
        scopeKind: 'member',
        userId: orgB.owner,
        targetAmount: '100000000',
      }),
    ).rejects.toMatchObject({ status: 422 } satisfies Partial<DomainError>);

    // Seed pipeline & deals: 1 won inside May 2026 (Vietnam +07:00), 1 won in June 2026 (excluded), 1 open in May 2026
    const stages = await exec<PipelineStage[]>(orgA, 'crm.pipeline.setup', {});
    const openStage = stages.find((s) => s.kind === 'open')!;
    const wonStage = stages.find((s) => s.kind === 'won')!;
    const party = await exec<{ partyId: string }>(orgA, 'kernel.party.create', { kind: 'organization', name: 'Khách hàng A' });

    const dWonMay = await exec<Deal>(orgA, 'crm.deal.create', {
      partyId: party.partyId,
      title: 'Hợp đồng tháng 5',
      stageId: openStage.id,
      amount: '150000000.50',
      expectedClose: null,
      ownerUserId: orgA.member,
    });
    await exec(orgA, 'crm.deal.move', { dealId: dWonMay.id, stageId: wonStage.id, version: dWonMay.version });

    const dWonJune = await exec<Deal>(orgA, 'crm.deal.create', {
      partyId: party.partyId,
      title: 'Hợp đồng tháng 6',
      stageId: openStage.id,
      amount: '999000000',
      expectedClose: null,
      ownerUserId: orgA.member,
    });
    await exec(orgA, 'crm.deal.move', { dealId: dWonJune.id, stageId: wonStage.id, version: dWonJune.version });

    await exec<Deal>(orgA, 'crm.deal.create', {
      partyId: party.partyId,
      title: 'Cơ hội đang mở',
      stageId: openStage.id,
      amount: '80000000',
      expectedClose: '2026-05-20',
      ownerUserId: orgA.member,
    });

    // Pin exact closed_at timestamps: 2026-05-01T00:05:00+07:00 (May) vs 2026-06-01T00:05:00+07:00 (June)
    await adminPool.query(
      "UPDATE ludy_crm.deal SET closed_at = '2026-04-30T17:05:00Z'::timestamptz WHERE org_id = $1 AND id = $2",
      [orgA.orgId, dWonMay.id],
    );
    await adminPool.query(
      "UPDATE ludy_crm.deal SET closed_at = '2026-05-31T17:05:00Z'::timestamptz WHERE org_id = $1 AND id = $2",
      [orgA.orgId, dWonJune.id],
    );

    // Viewer can read progress cleanly
    const progress = await query<SalesTargetProgress>(
      orgA,
      'crm.sales_target.progress',
      { periodKind: 'month', periodStart: '2026-05-01' },
      orgA.viewer,
    );
    expect(progress.org).toMatchObject({
      targetId: orgTarget.id,
      targetAmount: '400000000',
      actualWonAmount: '150000000.5',
      wonCount: 1,
      openPipelineAmount: '80000000',
      openCount: 1,
      remainingAmount: '249999999.5',
      attainmentPct: '37.5',
    });
    expect(progress.members).toHaveLength(1);
    expect(progress.members[0]).toMatchObject({
      targetId: memberTarget.id,
      userId: orgA.member,
      targetAmount: '200000000.5',
      actualWonAmount: '150000000.5',
      remainingAmount: '50000000',
      attainmentPct: '75.0',
    });

    // Cross-org isolation: orgB sees zero targets and zero deals
    const progressB = await query<SalesTargetProgress>(orgB, 'crm.sales_target.progress', {
      periodKind: 'month',
      periodStart: '2026-05-01',
    });
    expect(progressB.org.targetId).toBeNull();
    expect(progressB.org.actualWonAmount).toBe('0');
    expect(progressB.members).toEqual([]);

    // Member cannot delete target; owner deletes it cleanly
    await expect(
      exec(orgA, 'crm.sales_target.delete', { targetId: memberTarget.id }, orgA.member),
    ).rejects.toMatchObject({ status: 403 } satisfies Partial<DomainError>);
    await expect(
      exec(orgB, 'crm.sales_target.delete', { targetId: memberTarget.id }),
    ).rejects.toMatchObject({ status: 404 } satisfies Partial<DomainError>);

    const deleted = await exec(orgA, 'crm.sales_target.delete', { targetId: memberTarget.id });
    expect(deleted).toEqual({ targetId: memberTarget.id, deleted: true });
  });

  it('enforces PDPL find deduplication, short-number redaction guard, person-note erasure, and erased-party write refusal', async () => {
    const orgA = await org();
    const subjectEmail = 'pdpl-target-subject@example.test';
    const shortProbe = '23456789';

    const person = await exec<{ partyId: string }>(orgA, 'kernel.party.create', {
      kind: 'person',
      name: 'Nguyễn Văn Thử',
      email: subjectEmail,
    });
    const company = await exec<{ partyId: string }>(orgA, 'kernel.party.create', {
      kind: 'organization',
      name: 'Công ty Mục Tiêu PDPL',
    });

    // Person's own target_notes also mentions their email -> find must emit exactly 1 row (no duplicate), plus 1 for company mention.
    const personProfile = await exec<PartyProfile>(orgA, 'crm.party_profile.set', {
      partyId: person.partyId,
      lifecycleStage: 'prospect',
      targetNotes: `Khách cá nhân liên hệ qua ${subjectEmail}`,
    });
    const companyProfile = await exec<PartyProfile>(orgA, 'crm.party_profile.set', {
      partyId: company.partyId,
      lifecycleStage: 'target',
      targetTier: 'a',
      targetNotes: `Đầu mối ${subjectEmail}, mã đơn ${shortProbe}`,
    });

    // 1. kernel.personal_data.find deduplicates party_profile.target_notes rows
    const found = await exec<PersonalDataResult>(orgA, 'kernel.personal_data.find', { value: subjectEmail });
    const profileMatches = found.matches.filter((m) => m.column === 'ludy_crm.party_profile.target_notes');
    expect(profileMatches.map((m) => m.rowId).sort()).toEqual([personProfile.id, companyProfile.id].sort());

    // 2. Short-number (8-digit) erase preserves company target_notes and reports kept with ACTIVITY_SHORT_NUMBER_REASON
    const shortErase = await exec<PersonalDataErasure>(orgA, 'kernel.personal_data.erase', { value: shortProbe });
    expect(shortErase.erased.map((e) => e.column)).not.toContain('ludy_crm.party_profile.target_notes');
    expect(shortErase.kept).toContainEqual({
      column: 'ludy_crm.party_profile.target_notes',
      rows: 1,
      reason: ACTIVITY_SHORT_NUMBER_REASON,
    });
    const companyAfterShort = await query<PartyProfile | null>(orgA, 'crm.party_profile.get', { partyId: company.partyId });
    expect(companyAfterShort?.targetNotes).toBe(`Đầu mối ${subjectEmail}, mã đơn ${shortProbe}`);

    // 3. Full email erase clears person-linked target_notes to NULL and redacts the mention in company target_notes
    const fullErase = await exec<PersonalDataErasure>(orgA, 'kernel.personal_data.erase', { value: subjectEmail });
    expect(fullErase.erased).toContainEqual({ column: 'ludy_crm.party_profile.target_notes', rows: 2 });

    const personNotesRow = await adminPool.query<{ target_notes: string | null }>(
      'SELECT target_notes FROM ludy_crm.party_profile WHERE org_id = $1 AND id = $2',
      [orgA.orgId, personProfile.id],
    );
    expect(personNotesRow.rows[0]?.target_notes).toBeNull();

    const companyAfterFull = await query<PartyProfile | null>(orgA, 'crm.party_profile.get', { partyId: company.partyId });
    expect(companyAfterFull?.targetNotes).toContain(REDACTED_MARK);
    expect(companyAfterFull?.targetNotes).not.toContain(subjectEmail);
    expect(companyAfterFull?.targetNotes).toContain(shortProbe);

    // 4. crm.party_profile.set (and get) reject the PDPL-erased person party with 404 PARTY_NOT_FOUND
    await expect(
      exec(orgA, 'crm.party_profile.set', {
        partyId: person.partyId,
        lifecycleStage: 'lead',
        targetNotes: 'Ghi chú mới sau khi xóa',
      }),
    ).rejects.toMatchObject({ code: 'PARTY_NOT_FOUND', status: 404 } satisfies Partial<DomainError>);
    await expect(query(orgA, 'crm.party_profile.get', { partyId: person.partyId })).rejects.toMatchObject({
      code: 'PARTY_NOT_FOUND',
      status: 404,
    } satisfies Partial<DomainError>);
  });

  it('stores USD sales targets for a Global Mode org and excludes non-base-currency deals from attainment (#11193)', async () => {
    const usdOrg = await org({ localizationPack: 'global', countryCode: 'US', baseCurrency: 'USD' });
    const target = await exec<SalesTarget>(usdOrg, 'crm.sales_target.upsert', {
      periodKind: 'month',
      periodStart: '2026-07-01',
      scopeKind: 'org',
      targetAmount: '10000.00',
    });
    expect(target.currency).toBe('USD');
    expect(target.targetAmount).toBe('10000');

    const stages = await exec<PipelineStage[]>(usdOrg, 'crm.pipeline.setup', {});
    const openStage = stages.find((s) => s.kind === 'open')!;
    const wonStage = stages.find((s) => s.kind === 'won')!;
    const party = await exec<{ partyId: string }>(usdOrg, 'kernel.party.create', { kind: 'organization', name: 'Global Client LLC' });

    const dUsdWon = await exec<Deal>(usdOrg, 'crm.deal.create', {
      partyId: party.partyId,
      title: 'US Q3 Contract',
      stageId: openStage.id,
      amount: '4500.50',
      expectedClose: '2026-07-15',
      ownerUserId: usdOrg.member,
    });
    await exec(usdOrg, 'crm.deal.move', { dealId: dUsdWon.id, stageId: wonStage.id, version: dUsdWon.version });

    const dEurWon = await exec<Deal>(usdOrg, 'crm.deal.create', {
      partyId: party.partyId,
      title: 'EU Contract',
      stageId: openStage.id,
      amount: '7000.00',
      currency: 'EUR',
      expectedClose: '2026-07-15',
      ownerUserId: usdOrg.member,
    });
    await exec(usdOrg, 'crm.deal.move', { dealId: dEurWon.id, stageId: wonStage.id, version: dEurWon.version });

    await exec<Deal>(usdOrg, 'crm.deal.create', {
      partyId: party.partyId,
      title: 'US Open Pipeline',
      stageId: openStage.id,
      amount: '2500.25',
      expectedClose: '2026-07-20',
      ownerUserId: usdOrg.member,
    });

    await adminPool.query(
      "UPDATE ludy_crm.deal SET closed_at = '2026-07-10T10:00:00Z'::timestamptz WHERE org_id = $1 AND id IN ($2, $3)",
      [usdOrg.orgId, dUsdWon.id, dEurWon.id],
    );

    const progress = await query<SalesTargetProgress>(
      usdOrg,
      'crm.sales_target.progress',
      { periodKind: 'month', periodStart: '2026-07-01' },
      usdOrg.viewer,
    );
    expect(progress.currency).toBe('USD');
    expect(progress.otherCurrencyCount).toBe(1);
    expect(progress.otherCurrencies).toEqual(['EUR']);
    expect(progress.org).toMatchObject({
      currency: 'USD',
      targetAmount: '10000',
      actualWonAmount: '4500.5',
      openPipelineAmount: '2500.25',
      wonCount: 1,
      openCount: 1,
    });
  });
});
