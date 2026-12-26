// SPDX-License-Identifier: AGPL-3.0-only
// Database tests for CRM recurring retainers and auto-renewal pipeline with Dy renewal quote and check-in proposals (#12304, Wave E2):
// - Zero-setup retainer creation on Won Deals and Confirmed Sales Orders (monthly/quarterly/annual).
// - Guards: rejects open/lost deals, duplicate active retainers, viewer role, stale versions, and deleting deals referenced by retainers.
// - Pure month-end clamped renewal date arithmetic with anchor_day preservation across short months and leap years.
// - Lifecycle controls: update, pause, resume, cancel.
// - Auto-renewal cycle opening (idempotent with dueDate, at most 1 deal per cycle, advances next_renewal_date & cycle_count & version).
// - Dy renewal quote + check-in proposal via kernel.proposal.request_system (atomically linked to cycle, 100% AI-off parity).
// - Human owner/admin approval executes crm.quote.save (draft only, zero auto-send, clean quote notes) + crm.activity.create and links quote_id.
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { createOrg, kernelCommands, kernelManifest, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  advanceRetainerDate,
  vietnamToday,
  type Deal,
  type PipelineStage,
  type Quote,
  type QuoteDecided,
  type RetainerDetail,
  type RetainerListResult,
  type RetainerView,
} from '@ludy/kernel-contract';
import { DomainError, Runtime, type Actor, type UserActor } from '@ludy/kernel-runtime';
import { crmCommands, crmManifest, crmQueries, type RetainerDueSweepItem, type RetainerOpenCycleResult } from '../src/index.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

type PoolHandle = ReturnType<typeof createPool>;

function addDaysIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + days);
  return dt.toISOString().slice(0, 10);
}

suite('CRM recurring retainers & auto-renewal pipeline on PostgreSQL (#12304)', () => {
  const dbName = `ludy_test_crm_retainers_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let adminPool: PoolHandle;
  let appPool: PoolHandle;
  let workerPool: PoolHandle;
  let db: Db;
  let rt: Runtime;
  let workerRt: Runtime;

  const asUser = (userId: string): UserActor => ({
    type: 'user',
    userId,
    aal: 'aal2',
    mfaAt: Math.floor(Date.now() / 1000),
    sessionId: randomUUID(),
  });
  const SYSTEM: Actor = { type: 'system', component: 'crm.retainer' };

  const identity = (prefix: string, displayName: string | null = null) =>
    upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email: `${prefix}-${randomUUID().slice(0, 8)}@crm-retainers.example`,
      name: displayName,
    });

  async function createTestOrg() {
    const owner = await identity('owner', 'Nguyễn Chủ Doanh Nghiệp');
    const { orgId } = await createOrg(rt, asUser(owner), `Retainer Org ${randomUUID().slice(0, 6)}`);
    const admin = await identity('admin', 'Lê Quản Trị');
    const member = await identity('member', 'Trần Kinh Doanh');
    const viewer = await identity('viewer', 'Phạm Người Xem');
    await adminPool.query(
      "INSERT INTO ludy_kernel.tenant_member (org_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member'), ($1, $4, 'viewer')",
      [orgId, admin, member, viewer],
    );
    const stages = await rt.execute<PipelineStage[]>('crm.pipeline.setup', {}, { actor: asUser(owner), orgId, idempotencyKey: randomUUID() });
    const openStage = stages.find((s) => s.kind === 'open')!;
    const wonStage = stages.find((s) => s.kind === 'won')!;
    const lostStage = stages.find((s) => s.kind === 'lost')!;
    const party = await rt.execute<{ partyId: string }>(
      'kernel.party.create',
      { kind: 'organization', name: 'Công ty TNHH Hoa Sen', email: 'hoasen@example.test', phone: '0901234567' },
      { actor: asUser(owner), orgId, idempotencyKey: randomUUID() },
    );
    return { orgId, owner, admin, member, viewer, openStage, wonStage, lostStage, partyId: party.partyId };
  }

  type OrgCtx = Awaited<ReturnType<typeof createTestOrg>>;

  const exec = <T>(o: OrgCtx, name: string, input: unknown, actor: Actor = asUser(o.owner)) =>
    (actor.type === 'system' ? workerRt : rt).execute<T>(name, input, { actor, orgId: o.orgId, idempotencyKey: randomUUID() });

  const query = <T>(o: OrgCtx, name: string, input: unknown, actor: Actor = asUser(o.owner)) =>
    (actor.type === 'system' ? workerRt : rt).query<T>(name, input, { actor, orgId: o.orgId });

  async function expectDomainError(promise: Promise<unknown>, code: string, status: number): Promise<DomainError> {
    try {
      await promise;
    } catch (error) {
      expect(error).toBeInstanceOf(DomainError);
      const de = error as DomainError;
      expect(de.code).toBe(code);
      expect(de.status).toBe(status);
      return de;
    }
    throw new Error(`Expected DomainError ${code} (${status})`);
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

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';

    adminPool = createPool({ connectionString: adminUrl, max: 2, resetOnRelease: false });
    appPool = createPool({ connectionString: appUrl.toString(), max: 4 });
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 2 });
    db = createDb(appPool);

    const commands = [...kernelCommands, ...crmCommands];
    const queries = [...kernelQueries({ inboundDomain: null }), ...crmQueries];
    rt = new Runtime(db, { manifests: [kernelManifest.tables, crmManifest.tables] }).register({ commands, queries });
    workerRt = new Runtime(createDb(workerPool), { manifests: [kernelManifest.tables, crmManifest.tables] }).register({ commands, queries });
  }, 60_000);

  afterAll(async () => {
    await workerPool?.end();
    await appPool?.end();
    await adminPool?.end();
    if (ADMIN) {
      const rootPool = createPool({ connectionString: ADMIN, max: 1, resetOnRelease: false });
      try {
        await rootPool.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`, [dbName]);
        await rootPool.query(`DROP DATABASE IF EXISTS ${dbName}`);
      } finally {
        await rootPool.end();
      }
    }
  });

  it('clamps month-end renewal dates accurately and preserves anchorDay across short months and leap years', () => {
    expect(advanceRetainerDate('2027-01-31', 'monthly', 31)).toBe('2027-02-28');
    expect(advanceRetainerDate('2027-02-28', 'monthly', 31)).toBe('2027-03-31');
    expect(advanceRetainerDate('2028-01-31', 'monthly', 31)).toBe('2028-02-29');
    expect(advanceRetainerDate('2027-01-31', 'quarterly', 31)).toBe('2027-04-30');
    expect(advanceRetainerDate('2027-04-30', 'quarterly', 31)).toBe('2027-07-31');
    expect(advanceRetainerDate('2028-02-29', 'annual', 29)).toBe('2029-02-28');
    expect(advanceRetainerDate('2031-02-28', 'annual', 29)).toBe('2032-02-29');
  });

  it('creates retainers on won deals and confirmed sales orders, enforces source/RBAC/uniqueness/delete guards, and supports pause/resume/cancel', async () => {
    const o = await createTestOrg();

    // Open deal is refused (422).
    const openDeal = await exec<Deal>(o, 'crm.deal.create', {
      partyId: o.partyId,
      title: 'Gói bảo trì tháng',
      amount: '12000000',
      expectedClose: null,
      stageId: o.openStage.id,
    });
    await expectDomainError(
      exec(o, 'crm.retainer.create', { sourceKind: 'deal', sourceDealId: openDeal.id, cadence: 'monthly' }),
      'RETAINER_SOURCE_NOT_WON',
      422,
    );

    // Move to won -> member can enable retainer with zero setup (defaults leadDays=14, amount from deal).
    const wonDeal = await exec<Deal>(o, 'crm.deal.move', {
      dealId: openDeal.id,
      version: openDeal.version,
      stageId: o.wonStage.id,
    });
    // Viewer cannot create.
    await expectDomainError(
      exec(o, 'crm.retainer.create', { sourceKind: 'deal', sourceDealId: wonDeal.id, cadence: 'monthly' }, asUser(o.viewer)),
      'FORBIDDEN',
      403,
    );

    const created = await exec<RetainerView>(
      o,
      'crm.retainer.create',
      {
        sourceKind: 'deal',
        sourceDealId: wonDeal.id,
        cadence: 'monthly',
        nextRenewalDate: '2027-01-31',
      },
      asUser(o.member),
    );
    expect(created.sourceKind).toBe('deal');
    expect(created.sourceDealId).toBe(wonDeal.id);
    expect(created.status).toBe('active');
    expect(created.leadDays).toBe(14);
    expect(created.amount).toBe('12000000');
    expect(created.nextRenewalDate).toBe('2027-01-31');

    // Deleting a deal referenced by a retainer is refused (409 DEAL_HAS_RETAINER).
    await expectDomainError(
      exec(o, 'crm.deal.delete', { dealId: wonDeal.id, version: wonDeal.version }),
      'DEAL_HAS_RETAINER',
      409,
    );

    // Duplicate active retainer on same deal is refused.
    await expectDomainError(
      exec(o, 'crm.retainer.create', { sourceKind: 'deal', sourceDealId: wonDeal.id, cadence: 'quarterly' }),
      'RETAINER_ALREADY_EXISTS',
      409,
    );

    // Stale version on update is refused (409 RETAINER_STALE).
    const updated = await exec<RetainerView>(o, 'crm.retainer.update', {
      retainerId: created.id,
      version: created.version,
      cadence: 'quarterly',
      leadDays: 21,
      amount: '35000000',
      notes: 'Bao gồm hỗ trợ 24/7',
    });
    expect(updated.version).toBe(created.version + 1);
    expect(updated.cadence).toBe('quarterly');
    expect(updated.leadDays).toBe(21);
    expect(updated.amount).toBe('35000000');
    await expectDomainError(
      exec(o, 'crm.retainer.update', { retainerId: created.id, version: created.version, leadDays: 10 }),
      'RETAINER_STALE',
      409,
    );

    // Pause -> resume -> cancel lifecycle.
    const paused = await exec<RetainerView>(o, 'crm.retainer.pause', { retainerId: updated.id, version: updated.version });
    expect(paused.status).toBe('paused');
    expect(paused.pausedAt).not.toBeNull();

    const resumed = await exec<RetainerView>(o, 'crm.retainer.resume', {
      retainerId: paused.id,
      version: paused.version,
      nextRenewalDate: '2027-04-30',
    });
    expect(resumed.status).toBe('active');
    expect(resumed.nextRenewalDate).toBe('2027-04-30');

    const cancelled = await exec<RetainerView>(o, 'crm.retainer.cancel', {
      retainerId: resumed.id,
      version: resumed.version,
      reason: 'Khách tạm dừng dự án',
    });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.cancelReason).toBe('Khách tạm dừng dự án');

    // Cannot resume cancelled retainer.
    await expectDomainError(
      exec(o, 'crm.retainer.resume', { retainerId: cancelled.id, version: cancelled.version }),
      'RETAINER_NOT_PAUSED',
      409,
    );

    // Confirmed sales order retainer creation.
    const today = vietnamToday();
    const quote = await exec<Quote>(o, 'crm.quote.save', {
      dealId: wonDeal.id,
      validUntil: addDaysIso(today, 30),
      currency: 'VND',
      lines: [
        {
          kind: 'item',
          description: 'Dịch vụ kế toán trọn gói',
          unit: 'tháng',
          quantity: '1',
          unitPrice: '5000000',
          vatRate: '10%',
        },
      ],
    });
    const sent = await exec<{ quote: Quote; mail: 'queued' | null }>(o, 'crm.quote.send', {
      quoteId: quote.id,
      version: quote.version,
      via: 'link',
    });
    const accepted = await exec<QuoteDecided>(o, 'crm.quote.accept', {
      quoteId: sent.quote.id,
      version: sent.quote.version,
      acceptedOn: today,
      acceptedVia: 'phone',
    });
    expect(accepted.orderId).toBeTruthy();

    const orderRetainer = await exec<RetainerView>(o, 'crm.retainer.create', {
      sourceKind: 'sales_order',
      sourceOrderId: accepted.orderId!,
      cadence: 'monthly',
      nextRenewalDate: addDaysIso(today, 30),
    });
    expect(orderRetainer.sourceKind).toBe('sales_order');
    expect(orderRetainer.sourceOrderId).toBe(accepted.orderId);
    expect(orderRetainer.sourceOrderNumber).toBe(accepted.orderNumber);

    // Lookup by source and filtered list by sourceOrderIds both return the confirmed order's retainer.
    const fetchedByOrder = await query<RetainerView | null>(o, 'crm.retainer.by_source', {
      sourceKind: 'sales_order',
      sourceOrderId: accepted.orderId!,
    });
    expect(fetchedByOrder?.id).toBe(orderRetainer.id);

    const listedByOrder = await query<RetainerListResult>(o, 'crm.retainer.list', {
      sourceOrderIds: [accepted.orderId!],
    });
    expect(listedByOrder.retainers).toHaveLength(1);
    expect(listedByOrder.retainers[0]?.id).toBe(orderRetainer.id);

    const listed = await query<RetainerListResult>(o, 'crm.retainer.list', {});
    expect(listed.summary.activeCount).toBe(1);
    expect(listed.retainers.some((r) => r.id === orderRetainer.id)).toBe(true);
  });

  it('opens at most one renewal deal per cycle idempotently, atomically links Dy proposal in Inbox, and creates draft quote + check-in note on human approval (zero auto-send)', async () => {
    const o = await createTestOrg();
    const today = vietnamToday();
    const dueDate = addDaysIso(today, 5);

    const draftSourceDeal = await exec<Deal>(o, 'crm.deal.create', {
      partyId: o.partyId,
      title: 'Hợp đồng SEO định kỳ',
      amount: '18000000',
      expectedClose: null,
      stageId: o.openStage.id,
    });
    const sourceDeal = await exec<Deal>(o, 'crm.deal.move', {
      dealId: draftSourceDeal.id,
      version: draftSourceDeal.version,
      stageId: o.wonStage.id,
    });

    // Add a sent quote on the source deal so renewal quote lines copy from it.
    const q1 = await exec<Quote>(o, 'crm.quote.save', {
      dealId: sourceDeal.id,
      validUntil: addDaysIso(today, 30),
      currency: 'VND',
      lines: [
        {
          kind: 'item',
          description: 'Dịch vụ SEO tổng thể',
          unit: 'gói',
          quantity: '1',
          unitPrice: '18000000',
          vatRate: '10%',
        },
      ],
    });
    await exec<{ quote: Quote; mail: 'queued' | null }>(o, 'crm.quote.send', {
      quoteId: q1.id,
      version: q1.version,
      via: 'link',
    });

    // Create a retainer whose next_renewal_date is within lead_days of today (due immediately).
    const retainer = await exec<RetainerView>(o, 'crm.retainer.create', {
      sourceKind: 'deal',
      sourceDealId: sourceDeal.id,
      cadence: 'monthly',
      nextRenewalDate: dueDate,
      leadDays: 14,
    });

    // System sweep finds the due retainer with pre-filled lines from the prior quote.
    const dueItems = await query<RetainerDueSweepItem[]>(o, 'crm.retainer.due_for_sweep', {}, SYSTEM);
    expect(dueItems).toHaveLength(1);
    expect(dueItems[0]?.retainerId).toBe(retainer.id);
    expect(dueItems[0]?.lines).toHaveLength(1);
    expect(dueItems[0]?.lines[0]?.description).toBe('Dịch vụ SEO tổng thể');

    // Open cycle idempotently: creates renewal deal, advances next_renewal_date by 1 month, bumps cycle_count and version.
    const opened1 = await exec<RetainerOpenCycleResult>(
      o,
      'crm.retainer.open_cycle',
      { retainerId: retainer.id, dueDate },
      SYSTEM,
    );
    expect(opened1.opened).toBe(true);
    expect(opened1.cycleNo).toBe(1);
    expect(opened1.renewalDate).toBe(dueDate);
    expect(opened1.renewalDealId).not.toBe(sourceDeal.id);

    // Repeating open_cycle for the same dueDate returns opened = false (at most 1 renewal deal).
    const opened2 = await exec<RetainerOpenCycleResult>(
      o,
      'crm.retainer.open_cycle',
      { retainerId: retainer.id, dueDate },
      SYSTEM,
    );
    expect(opened2.opened).toBe(false);
    expect(opened2.cycleId).toBe(opened1.cycleId);
    expect(opened2.renewalDealId).toBe(opened1.renewalDealId);

    const anchorDay = Number(dueDate.slice(8, 10));
    const afterOpen = await query<RetainerDetail>(o, 'crm.retainer.get', { retainerId: retainer.id });
    expect(afterOpen.nextRenewalDate).toBe(advanceRetainerDate(dueDate, 'monthly', anchorDay));
    expect(afterOpen.cycleCount).toBe(1);
    expect(afterOpen.version).toBe(retainer.version + 1);
    expect(afterOpen.cycles).toHaveLength(1);

    // File Dy's renewal quote + check-in proposal via kernel.proposal.request_system (atomically linked to cycle).
    const checkinDraft = `Chào Công ty TNHH Hoa Sen, kỳ gia hạn sắp tới ngày ${dueDate} đang đến gần.`;
    const item = dueItems[0]!;
    const prop = await exec<{ proposalId: string }>(
      o,
      'kernel.proposal.request_system',
      {
        command: 'crm.retainer.renewal_approve',
        input: {
          retainerId: retainer.id,
          cycleId: opened1.cycleId,
          renewalDealId: opened1.renewalDealId,
          partyId: o.partyId,
          cadence: 'monthly',
          renewalDate: dueDate,
          currency: item.currency,
          validUntil: item.validUntil,
          lines: item.lines,
          checkinDraft,
          aiOrigin: 'deterministic',
        },
      },
      SYSTEM,
    );

    // Proposal was linked atomically in the same transaction; calling link_proposal again is an idempotent no-op.
    const relink = await exec<{ linked: boolean }>(
      o,
      'crm.retainer.link_proposal',
      {
        cycleId: opened1.cycleId,
        proposalId: prop.proposalId,
        checkinDraft,
        aiOrigin: 'deterministic',
      },
      SYSTEM,
    );
    expect(relink.linked).toBe(false);

    const afterLink = await query<RetainerDetail>(o, 'crm.retainer.get', { retainerId: retainer.id });
    expect(afterLink.latestCycle?.proposalId).toBe(prop.proposalId);
    expect(afterLink.latestCycle?.status).toBe('proposal_pending');

    // Owner/admin sees the structured Engage view in Inbox; member/viewer cannot approve.
    const inboxItem = await query<{ engage?: { command: string; about: Array<{ label: string; value: string }> } | null }>(
      o,
      'kernel.inbox.get',
      { id: prop.proposalId },
      asUser(o.owner),
    );
    expect(inboxItem.engage?.command).toBe('crm.retainer.renewal_approve');
    const aboutLabels = new Set((inboxItem.engage?.about ?? []).map((a) => a.label));
    expect(aboutLabels.has('retainerTitle')).toBe(true);
    expect(aboutLabels.has('retainerCadence')).toBe(true);
    expect(aboutLabels.has('renewalDate')).toBe(true);
    expect(aboutLabels.has('renewalDeal')).toBe(true);
    expect(aboutLabels.has('renewalLines')).toBe(true);
    expect(aboutLabels.has('renewalCheckin')).toBe(true);

    // Member and viewer are refused approval (403 FORBIDDEN).
    await expectDomainError(
      exec(o, 'kernel.proposal.approve', { id: prop.proposalId, revision: 1 }, asUser(o.member)),
      'FORBIDDEN',
      403,
    );
    await expectDomainError(
      exec(o, 'kernel.proposal.approve', { id: prop.proposalId, revision: 1 }, asUser(o.viewer)),
      'FORBIDDEN',
      403,
    );

    // Owner approves -> executes crm.quote.save as owner (status = draft, NEVER auto-sent) + logs CRM activity.
    const approved = await exec<{ quoteId: string; cycleId: string; renewalDealId: string }>(
      o,
      'kernel.proposal.approve',
      { id: prop.proposalId, revision: 1 },
      asUser(o.owner),
    );
    expect(approved.cycleId).toBe(opened1.cycleId);
    expect(approved.renewalDealId).toBe(opened1.renewalDealId);
    expect(approved.quoteId).toBeTruthy();

    // Verify quote is draft (never auto-sent), attached to renewalDealId, keeps commercial quote notes clean,
    // and preserves itemized source lines with subtotal, VAT (10%), and total intact.
    const draftQuote = await query<Quote>(o, 'crm.quote.get', { quoteId: approved.quoteId });
    expect(draftQuote.dealId).toBe(opened1.renewalDealId);
    expect(draftQuote.status).toBe('draft');
    expect(draftQuote.notes).toBeNull();
    expect(draftQuote.lines).toHaveLength(1);
    expect(draftQuote.lines[0]?.description).toBe('Dịch vụ SEO tổng thể');
    expect(draftQuote.lines[0]?.vatRate).toBe('10%');
    expect(draftQuote.subtotal).toBe('18000000');
    expect(draftQuote.vatAmount).toBe('1800000');
    expect(draftQuote.total).toBe('19800000');

    // Verify cycle status updated to 'quoted' with quote_id linked.
    const afterApprove = await query<RetainerDetail>(o, 'crm.retainer.get', { retainerId: retainer.id });
    expect(afterApprove.latestCycle?.status).toBe('quoted');
    expect(afterApprove.latestCycle?.quoteId).toBe(approved.quoteId);

    // Verify CRM activity note recorded with check-in draft and zero outbound mail queued.
    const { rows: activities } = await adminPool.query<{ title: string; summary: string }>(
      `SELECT title, summary FROM ludy_crm.activity_log WHERE org_id = $1 AND deal_id = $2`,
      [o.orgId, opened1.renewalDealId],
    );
    expect(activities).toHaveLength(1);
    expect(activities[0]?.summary).toBe(checkinDraft);

    const { rows: mails } = await adminPool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM ludy_kernel.mail_message WHERE org_id = $1`,
      [o.orgId],
    );
    expect(Number(mails[0]?.n ?? 0)).toBe(0);

    // Second approval is refused.
    await expectDomainError(
      exec(o, 'kernel.proposal.approve', { id: prop.proposalId, revision: 1 }, asUser(o.admin)),
      'PROPOSAL_DECIDED',
      409,
    );
  });

  it('rolls past next_renewal_date forward on resume without backlog, and renews zero-amount retainers across multiple cycles without saturating retries', async () => {
    const o = await createTestOrg();
    const today = vietnamToday();

    // 1. Long-paused retainer with a past next_renewal_date rolls forward on resume (no explicit nextRenewalDate).
    const d1Open = await exec<Deal>(o, 'crm.deal.create', {
      partyId: o.partyId,
      title: 'Gói tư vấn định kỳ',
      amount: '10000000',
      expectedClose: null,
      stageId: o.openStage.id,
    });
    const d1Won = await exec<Deal>(o, 'crm.deal.move', { dealId: d1Open.id, version: d1Open.version, stageId: o.wonStage.id });
    const pastDate = addDaysIso(today, -120);
    const ret1 = await exec<RetainerView>(o, 'crm.retainer.create', {
      sourceKind: 'deal',
      sourceDealId: d1Won.id,
      cadence: 'monthly',
      nextRenewalDate: pastDate,
      leadDays: 14,
    });
    const paused1 = await exec<RetainerView>(o, 'crm.retainer.pause', { retainerId: ret1.id, version: ret1.version });
    const resumed1 = await exec<RetainerView>(o, 'crm.retainer.resume', { retainerId: paused1.id, version: paused1.version });
    expect(resumed1.status).toBe('active');
    expect(resumed1.nextRenewalDate >= today).toBe(true);

    // 2. Zero-amount retainer with no prior quote opens cycle 1 (proposal_skipped = true) and still opens cycle 2 when due.
    const d2Open = await exec<Deal>(o, 'crm.deal.create', {
      partyId: o.partyId,
      title: 'Gói bảo hành miễn phí',
      amount: '0',
      expectedClose: null,
      stageId: o.openStage.id,
    });
    const d2Won = await exec<Deal>(o, 'crm.deal.move', { dealId: d2Open.id, version: d2Open.version, stageId: o.wonStage.id });
    const cycle1Date = addDaysIso(today, -20);
    const ret2 = await exec<RetainerView>(o, 'crm.retainer.create', {
      sourceKind: 'deal',
      sourceDealId: d2Won.id,
      cadence: 'monthly',
      nextRenewalDate: cycle1Date,
      leadDays: 14,
    });

    const sweep1 = await query<RetainerDueSweepItem[]>(o, 'crm.retainer.due_for_sweep', {}, SYSTEM);
    const item1 = sweep1.find((i) => i.retainerId === ret2.id);
    expect(item1).toBeDefined();
    expect(item1?.lines).toEqual([]);
    const open1 = await exec<RetainerOpenCycleResult>(
      o,
      'crm.retainer.open_cycle',
      { retainerId: ret2.id, dueDate: item1!.renewalDate, skipProposal: true },
      SYSTEM,
    );
    expect(open1.opened).toBe(true);
    expect(open1.cycleNo).toBe(1);

    // Cycle 1 is marked proposal_skipped so sweep 2 finds cycle 2 (not stuck retrying cycle 1).
    const sweep2 = await query<RetainerDueSweepItem[]>(o, 'crm.retainer.due_for_sweep', {}, SYSTEM);
    const item2 = sweep2.find((i) => i.retainerId === ret2.id);
    expect(item2).toBeDefined();
    expect(item2?.existingCycleId).toBeNull();
    expect(item2?.renewalDate).not.toBe(cycle1Date);
    const open2 = await exec<RetainerOpenCycleResult>(
      o,
      'crm.retainer.open_cycle',
      { retainerId: ret2.id, dueDate: item2!.renewalDate, expectedVersion: item2!.retainerVersion, skipProposal: true },
      SYSTEM,
    );
    expect(open2.opened).toBe(true);
    expect(open2.cycleNo).toBe(2);
    expect(open2.renewalDealId).not.toBe(open1.renewalDealId);

    // 3. Stale sweep snapshot is refused (409 RETAINER_SCHEDULE_CHANGED) if a user edits nextRenewalDate or amount
    //    between due_for_sweep and open_cycle, so the sweep never overwrites the user's schedule edit.
    const d3Open = await exec<Deal>(o, 'crm.deal.create', {
      partyId: o.partyId,
      title: 'Gói bảo trì máy chủ',
      amount: '15000000',
      expectedClose: null,
      stageId: o.openStage.id,
    });
    const d3Won = await exec<Deal>(o, 'crm.deal.move', { dealId: d3Open.id, version: d3Open.version, stageId: o.wonStage.id });
    const d3Due = addDaysIso(today, 3);
    const ret3 = await exec<RetainerView>(o, 'crm.retainer.create', {
      sourceKind: 'deal',
      sourceDealId: d3Won.id,
      cadence: 'monthly',
      nextRenewalDate: d3Due,
      leadDays: 14,
    });
    const sweepSnap = await query<RetainerDueSweepItem[]>(o, 'crm.retainer.due_for_sweep', {}, SYSTEM);
    const snap3 = sweepSnap.find((i) => i.retainerId === ret3.id);
    expect(snap3).toBeDefined();
    expect(snap3?.retainerVersion).toBe(ret3.version);

    // User reschedules and changes amount before worker calls open_cycle.
    const movedDate = addDaysIso(today, 60);
    await exec<RetainerView>(o, 'crm.retainer.update', {
      retainerId: ret3.id,
      version: ret3.version,
      nextRenewalDate: movedDate,
      amount: '20000000',
    });

    await expectDomainError(
      exec(
        o,
        'crm.retainer.open_cycle',
        { retainerId: ret3.id, dueDate: snap3!.renewalDate, expectedVersion: snap3!.retainerVersion },
        SYSTEM,
      ),
      'RETAINER_SCHEDULE_CHANGED',
      409,
    );

    const afterRefusal = await query<RetainerDetail>(o, 'crm.retainer.get', { retainerId: ret3.id });
    expect(afterRefusal.nextRenewalDate).toBe(movedDate);
    expect(afterRefusal.cycleCount).toBe(0);

    // 4. Editing an order-based retainer's pre-VAT amount overrides the renewal quote line with that pre-VAT unitPrice
    //    while preserving the source order's 10% VAT rate (no double-VAT on subtotal edits).
    const d4Open = await exec<Deal>(o, 'crm.deal.create', {
      partyId: o.partyId,
      title: 'Gói quản trị hạ tầng',
      amount: '10000000',
      expectedClose: null,
      stageId: o.openStage.id,
    });
    const q4 = await exec<{ id: string; version: number }>(o, 'crm.quote.save', {
      dealId: d4Open.id,
      validUntil: addDaysIso(today, 14),
      currency: 'VND',
      lines: [
        { kind: 'item', description: 'Quản trị hệ thống hàng tháng', unit: 'tháng', quantity: '1', unitPrice: '10000000', vatRate: '10%' },
      ],
    });
    const q4Sent = await exec<{ quote: { id: string; version: number } }>(o, 'crm.quote.send', {
      quoteId: q4.id,
      version: q4.version,
      via: 'link',
    });
    const q4Accepted = await exec<{ orderId: string }>(o, 'crm.quote.accept', {
      quoteId: q4Sent.quote.id,
      version: q4Sent.quote.version,
      acceptedVia: 'chat',
    });
    const ret4 = await exec<RetainerView>(o, 'crm.retainer.create', {
      sourceKind: 'sales_order',
      sourceOrderId: q4Accepted.orderId,
      cadence: 'monthly',
      nextRenewalDate: addDaysIso(today, 4),
      leadDays: 14,
    });
    // Default order retainer amount is pre-VAT subtotal (10,000,000), not VAT-inclusive total (11,000,000).
    expect(Number(ret4.amount)).toBe(10000000);

    // 4a. Another party + a quote preset with a lower price (7,000,000) must NOT drift Customer A's 10,000,000 retainer.
    await exec(o, 'crm.quote_preset.create', {
      name: 'Quản trị hệ thống hàng tháng',
      description: 'Quản trị hệ thống hàng tháng',
      unit: 'tháng',
      unitPrice: '7000000',
      vatRate: '10%',
    });
    const partyB = await exec<{ partyId: string }>(o, 'kernel.party.create', {
      kind: 'organization',
      name: 'Công ty TNHH Khách Hàng B',
    });
    const dealB = await exec<Deal>(o, 'crm.deal.create', {
      partyId: partyB.partyId,
      title: 'Gói quản trị cho B',
      amount: '7000000',
      expectedClose: null,
      stageId: o.openStage.id,
    });
    const quoteB = await exec<{ id: string; version: number }>(o, 'crm.quote.save', {
      dealId: dealB.id,
      validUntil: addDaysIso(today, 14),
      currency: 'VND',
      lines: [
        { kind: 'item', description: 'Quản trị hệ thống hàng tháng', unit: 'tháng', quantity: '1', unitPrice: '7000000', vatRate: '10%' },
      ],
    });
    const quoteBSent = await exec<{ quote: { id: string; version: number } }>(o, 'crm.quote.send', {
      quoteId: quoteB.id,
      version: quoteB.version,
      via: 'link',
    });
    await exec(o, 'crm.quote.accept', {
      quoteId: quoteBSent.quote.id,
      version: quoteBSent.quote.version,
      acceptedVia: 'chat',
    });

    const sweep4Base = await query<RetainerDueSweepItem[]>(o, 'crm.retainer.due_for_sweep', {}, SYSTEM);
    const item4Base = sweep4Base.find((i) => i.retainerId === ret4.id);
    expect(item4Base).toBeDefined();
    expect(item4Base?.lines).toHaveLength(1);
    const baseLine4 = item4Base!.lines[0]!;
    expect(baseLine4.kind).toBe('item');
    if (baseLine4.kind === 'item') {
      expect(Number(baseLine4.unitPrice)).toBe(10000000);
      expect(baseLine4.vatRate).toBe('10%');
    }
    expect(Number(item4Base!.total)).toBe(11000000);

    // 4b. A 10% pre-VAT price rise (10,000,000 -> 11,000,000, which equals the old VAT-inclusive total) MUST NOT be ignored.
    const ret4Raised = await exec<RetainerView>(o, 'crm.retainer.update', {
      retainerId: ret4.id,
      version: ret4.version,
      amount: '11000000',
    });
    const sweep4 = await query<RetainerDueSweepItem[]>(o, 'crm.retainer.due_for_sweep', {}, SYSTEM);
    const item4 = sweep4.find((i) => i.retainerId === ret4.id);
    expect(item4).toBeDefined();
    expect(item4?.lines).toHaveLength(1);
    const line4 = item4!.lines[0]!;
    expect(line4.kind).toBe('item');
    if (line4.kind === 'item') {
      expect(Number(line4.unitPrice)).toBe(11000000);
      expect(line4.vatRate).toBe('10%');
    }
    expect(Number(item4!.total)).toBe(12100000);

    // 4c. Setting amount to '0' on an order-based retainer suppresses priced quote lines (renewal deal stays open for manual pricing).
    const ret4Zero = await exec<RetainerView>(o, 'crm.retainer.update', {
      retainerId: ret4Raised.id,
      version: ret4Raised.version,
      amount: '0',
    });
    const sweep4Zero = await query<RetainerDueSweepItem[]>(o, 'crm.retainer.due_for_sweep', {}, SYSTEM);
    const item4Zero = sweep4Zero.find((i) => i.retainerId === ret4Zero.id);
    expect(item4Zero).toBeDefined();
    expect(item4Zero?.lines).toEqual([]);
    expect(item4Zero?.total).toBe('0');

    // 5. Cancelling the source order stops the retainer from opening new renewal cycles.
    await exec(o, 'crm.sales_order.cancel', {
      orderId: q4Accepted.orderId,
      version: 1,
      reason: 'Khách hàng hủy đơn gốc',
    });
    const sweepAfterCancel = await query<RetainerDueSweepItem[]>(o, 'crm.retainer.due_for_sweep', {}, SYSTEM);
    expect(sweepAfterCancel.find((i) => i.retainerId === ret4.id)).toBeUndefined();
    await expectDomainError(
      exec(
        o,
        'crm.retainer.open_cycle',
        { retainerId: ret4.id, dueDate: ret4Zero.nextRenewalDate, expectedVersion: ret4Zero.version },
        SYSTEM,
      ),
      'RETAINER_SOURCE_INACTIVE',
      409,
    );

    // 6. An overdue active retainer rolls nextRenewalDate forward to >= today in one open_cycle without replaying missed months.
    const d5Open = await exec<Deal>(o, 'crm.deal.create', {
      partyId: o.partyId,
      title: 'Gói bảo trì quá hạn',
      amount: '5000000',
      expectedClose: null,
      stageId: o.openStage.id,
    });
    const d5Won = await exec<Deal>(o, 'crm.deal.move', { dealId: d5Open.id, version: d5Open.version, stageId: o.wonStage.id });
    const overdueDate = addDaysIso(today, -100);
    const ret5 = await exec<RetainerView>(o, 'crm.retainer.create', {
      sourceKind: 'deal',
      sourceDealId: d5Won.id,
      cadence: 'monthly',
      nextRenewalDate: overdueDate,
      leadDays: 14,
    });
    const openOverdue = await exec<RetainerOpenCycleResult>(
      o,
      'crm.retainer.open_cycle',
      { retainerId: ret5.id, dueDate: overdueDate, expectedVersion: ret5.version, skipProposal: true },
      SYSTEM,
    );
    expect(openOverdue.opened).toBe(true);
    const afterOverdue = await query<RetainerDetail>(o, 'crm.retainer.get', { retainerId: ret5.id });
    expect(afterOverdue.nextRenewalDate >= today).toBe(true);

    // 7. AI kill switches (auto_draft=false and org/CRM kill_switch) suppress aiWordsAllowed while deterministic renewal still succeeds.
    const d6Open = await exec<Deal>(o, 'crm.deal.create', {
      partyId: o.partyId,
      title: 'Gói bảo trì kiểm tra AI kill switch',
      amount: '6000000',
      expectedClose: null,
      stageId: o.openStage.id,
    });
    const d6Won = await exec<Deal>(o, 'crm.deal.move', { dealId: d6Open.id, version: d6Open.version, stageId: o.wonStage.id });
    const ret6 = await exec<RetainerView>(o, 'crm.retainer.create', {
      sourceKind: 'deal',
      sourceDealId: d6Won.id,
      cadence: 'monthly',
      nextRenewalDate: addDaysIso(today, 3),
      leadDays: 14,
    });
    const sweepAllowed = await query<RetainerDueSweepItem[]>(o, 'crm.retainer.due_for_sweep', {}, SYSTEM);
    expect(sweepAllowed.find((i) => i.retainerId === ret6.id)?.aiWordsAllowed).toBe(true);

    await adminPool.query(
      `INSERT INTO ludy_kernel.conversation_setting (org_id, auto_draft)
       VALUES ($1, false)
       ON CONFLICT (org_id) DO UPDATE SET auto_draft = false`,
      [o.orgId],
    );
    const sweepAutoDraftOff = await query<RetainerDueSweepItem[]>(o, 'crm.retainer.due_for_sweep', {}, SYSTEM);
    expect(sweepAutoDraftOff.find((i) => i.retainerId === ret6.id)?.aiWordsAllowed).toBe(false);

    await adminPool.query(`UPDATE ludy_kernel.conversation_setting SET auto_draft = true WHERE org_id = $1`, [o.orgId]);
    await adminPool.query(
      `INSERT INTO ludy_kernel.kill_switch (org_id, scope, target, reason, engaged_by)
       VALUES ($1, 'module', 'crm', 'test crm ai kill switch', $2)`,
      [o.orgId, o.owner],
    );
    const sweepKillSwitch = await query<RetainerDueSweepItem[]>(o, 'crm.retainer.due_for_sweep', {}, SYSTEM);
    const killedItem = sweepKillSwitch.find((i) => i.retainerId === ret6.id);
    expect(killedItem?.aiWordsAllowed).toBe(false);
    // Deterministic cycle opening still works with CRM AI kill switch engaged.
    const openKilled = await exec<RetainerOpenCycleResult>(
      o,
      'crm.retainer.open_cycle',
      { retainerId: ret6.id, dueDate: killedItem!.renewalDate, expectedVersion: killedItem!.retainerVersion },
      SYSTEM,
    );
    expect(openKilled.opened).toBe(true);
  });
});
