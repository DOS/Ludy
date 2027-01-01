// SPDX-License-Identifier: AGPL-3.0-only
// Wave 28A Slice 2 (#9733, Refs #9731): PG17 DB integration tests for:
//   - eSign Milestone Acceptance Bridge (Sign OFF MODULE_OFF, private project 422, mismatched envelope 422, link & completed transition)
//   - System record_esign_completed -> stamps accepted_at/cert code & queues idempotent human-approval proposal (ZERO automatic Finance writes)
//   - Human-approved create_milestone_invoice_draft -> manager-only, 409 MILESTONE_ALREADY_INVOICED duplicate guard,
//     Finance draft ONLY (state = 'draft', zero journal_entry, zero GDT issuance), optional sandbox Payment Collection intent,
//     and clean manual fallback when Finance OFF or non-VND currency
//   - Manager-only live_billing_status (Sign OFF / Finance OFF degradation, member/viewer 403)
//   - Live payment collection webhook -> runProjectsAutomationDispatchJob (payment_collection_received) ->
//     projects.milestone.sync_collection_from_event (decimal.js partial -> collected, eventId replay idempotency,
//     Comms non-leakage of amounts, project owner notification, and Projects app OFF gating).
// Set LUDY_TEST_ADMIN_URL (or CROVE_TEST_ADMIN_URL) to a superuser URL; each run creates and drops its own database.
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDb, createPool, type Db } from '@ludy/db';
import { migrate, setRolePasswords } from '@ludy/db/migrate';
import { buildKernelCommands, createOrg, kernelQueries, upsertIdentity } from '@ludy/kernel';
import {
  zProjectAutomationProposalApproveResult,
  zProjectAutomationRecordEsignCompletedResult,
  zProjectMilestoneLiveBillingStatusResult,
  zProjectMilestoneMutateResult,
  zProjectMilestoneRequestBillingProposalResult,
  zProjectMilestoneSyncCollectionResult,
  type ProjectAutomationProposalApproveResult,
  type ProjectAutomationRecordEsignCompletedResult,
  type ProjectMilestoneLiveBillingStatusResult,
  type ProjectMilestoneMutateResult,
  type ProjectMilestoneRequestBillingProposalResult,
  type ProjectMilestoneSyncCollectionResult,
  type ProjectMilestonesListResult,
} from '@ludy/kernel-contract';
import { Runtime } from '@ludy/kernel-runtime';
import { financeCommands, financeManifest, financeQueries } from '@ludy/mod-finance';
import { projectsCommands, projectsQueries } from '@ludy/mod-projects';
import { signCommands, signManifest, signQueries } from '@ludy/mod-sign';
import {
  SANDBOX_COLLECTION_SECRET,
  sandboxPaymentCollection,
  signSandboxCollectionWebhook,
  vietnamTimestamp,
} from '@ludy/payment-collection';
import { acceptPaymentCollectionWebhook } from '../src/payment-collection-hook.ts';
import { runProjectsAutomationDispatchJob } from '../src/projects-automations-worker.ts';
import { TEST_MANIFESTS } from './manifests.ts';

const ADMIN = process.env.LUDY_TEST_ADMIN_URL ?? process.env.CROVE_TEST_ADMIN_URL;
const MIGRATIONS = fileURLToPath(new URL('../../../supabase/migrations', import.meta.url));
const suite = ADMIN ? describe : describe.skip;

suite('Wave 28A Slice 2: eSign acceptance bridge, Finance draft proposal & live collection sync (#9733)', () => {
  const dbName = `ludy_test_w28a_s2_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  let adminUrl = '';
  let pool: pg.Pool;
  let workerPool: pg.Pool;
  let db: Db;
  let workerDb: Db;
  let rtFull: Runtime;
  let rtWorker: Runtime;
  let rtNoSign: Runtime;
  let rtNoFinance: Runtime;

  const asUser = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal1' as const,
    sessionId: randomUUID(),
  });
  const asMfa = (userId: string) => ({
    type: 'user' as const,
    userId,
    aal: 'aal2' as const,
    sessionId: randomUUID(),
    mfaAt: Math.floor(Date.now() / 1000),
  });
  const asSystem = { type: 'system' as const, component: 'projects.automations' };

  async function withAdmin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      return await fn(client);
    } finally {
      await client.end();
    }
  }

  async function person(tag: string) {
    const email = `${tag}-${randomUUID().slice(0, 8)}@w28a-s2.test`;
    const userId = await upsertIdentity(db, {
      issuer: 'test',
      subject: randomUUID(),
      email,
      name: `Person ${tag}`,
    });
    return { userId, email };
  }

  async function inviteAndJoin(
    orgId: string,
    ownerId: string,
    user: { email: string; userId: string },
    role: 'admin' | 'member' | 'viewer',
  ) {
    const inv = await rtFull.execute<{ acceptPath: string }>(
      'kernel.member.invite.create',
      { email: user.email, role },
      { actor: asMfa(ownerId), orgId, idempotencyKey: randomUUID() },
    );
    await rtFull.executeOrgless(
      'kernel.member.invite.accept',
      { token: inv.acceptPath.split('#')[1] },
      { actor: asUser(user.userId) },
    );
  }

  async function seedSignPdfFile(orgId: string, createdBy: string, tag: string): Promise<string> {
    const fileId = randomUUID();
    const sha = createHash('sha256').update(`pdf-w28a-s2-${tag}-${fileId}`).digest('hex');
    await withAdmin((c) =>
      c.query(
        `INSERT INTO ludy_kernel.file
          (org_id, id, sha256, storage_key, generation, filename, content_type, size_bytes, source, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, 'application/pdf', 2048, 'sign_document', $7)`,
        [orgId, fileId, sha, `org/${orgId}/${sha}`, `content:${sha}`, `acceptance-${tag}.pdf`, createdBy],
      ),
    );
    return fileId;
  }

  async function seedAcceptanceEnvelope(orgId: string, userId: string, projectId: string, tag: string): Promise<string> {
    const fileId = await seedSignPdfFile(orgId, userId, tag);
    const created = await rtFull.execute<{ envelopeId: string }>(
      'sign.envelope.create',
      {
        title: `Biên bản nghiệm thu ${tag}`,
        sourceKind: 'project_acceptance',
        sourceId: projectId,
        sourceFileId: fileId,
      },
      { actor: asUser(userId), orgId, idempotencyKey: randomUUID() },
    );
    return created.envelopeId;
  }

  beforeAll(async () => {
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    await root.query(`CREATE DATABASE ${dbName}`);
    await root.end();

    const base = new URL(ADMIN as string);
    base.pathname = `/${dbName}`;
    adminUrl = base.toString();
    await migrate({ adminUrl, dir: MIGRATIONS });
    await setRolePasswords(adminUrl, { ludy_app: 'test-app-pw', ludy_worker: 'test-worker-pw' });

    const appUrl = new URL(adminUrl);
    appUrl.username = 'ludy_app';
    appUrl.password = 'test-app-pw';
    pool = createPool({ connectionString: appUrl.toString(), max: 6 });
    db = createDb(pool);

    const workerUrl = new URL(adminUrl);
    workerUrl.username = 'ludy_worker';
    workerUrl.password = 'test-worker-pw';
    workerPool = createPool({ connectionString: workerUrl.toString(), max: 4 });
    workerDb = createDb(workerPool);

    const shippedFull = ['kernel', 'projects', 'sign', 'finance'] as const;
    rtFull = new Runtime(db, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedFull }),
        ...projectsCommands,
        ...signCommands,
        ...financeCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...signQueries,
        ...financeQueries,
      ],
    });

    rtWorker = new Runtime(workerDb, { manifests: TEST_MANIFESTS, stepUp: 'required' }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedFull }),
        ...projectsCommands,
        ...signCommands,
        ...financeCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedFull, deployment: shippedFull, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...signQueries,
        ...financeQueries,
      ],
    });

    const shippedNoSign = ['kernel', 'projects', 'finance'] as const;
    rtNoSign = new Runtime(db, {
      manifests: TEST_MANIFESTS.filter((m) => m !== signManifest.tables),
      stepUp: 'required',
    }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedNoSign }),
        ...projectsCommands,
        ...financeCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedNoSign, deployment: shippedNoSign, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...financeQueries,
      ],
    });

    const shippedNoFinance = ['kernel', 'projects', 'sign'] as const;
    rtNoFinance = new Runtime(db, {
      manifests: TEST_MANIFESTS.filter((m) => m !== financeManifest.tables),
      stepUp: 'required',
    }).register({
      commands: [
        ...buildKernelCommands({ shippedModules: shippedNoFinance }),
        ...projectsCommands,
        ...signCommands,
      ],
      queries: [
        ...kernelQueries({
          inboundDomain: null,
          apps: { shipped: shippedNoFinance, deployment: shippedNoFinance, entitlements: async () => ['full'] },
        }),
        ...projectsQueries,
        ...signQueries,
      ],
    });
  }, 120_000);

  afterAll(async () => {
    await pool?.end().catch(() => undefined);
    await workerPool?.end().catch(() => undefined);
    if (!ADMIN) return;
    const root = new pg.Client({ connectionString: ADMIN });
    await root.connect();
    try {
      await root.query(
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
        [dbName],
      );
      await root.query(`DROP DATABASE IF EXISTS ${dbName}`);
    } finally {
      await root.end().catch(() => undefined);
    }
  });

  it('enforces Sign OFF, private-project rejection, mismatched envelope rejection, and end-to-end eSign -> proposal -> Finance Draft -> live webhook collection sync', async () => {
    const owner = await person('owner');
    const member = await person('member');
    const viewer = await person('viewer');
    const { orgId } = await createOrg(rtFull, asUser(owner.userId), 'CashLoop Bridge Org');
    await inviteAndJoin(orgId, owner.userId, member, 'member');
    await inviteAndJoin(orgId, owner.userId, viewer, 'viewer');

    // Create a client party to link to the project.
    const partyRes = await rtFull.execute<{ partyId: string; version: number }>(
      'kernel.party.create',
      {
        kind: 'organization',
        name: 'Công ty Khách hàng Minh Anh',
        taxCode: '0312345678',
        address: '123 Nguyễn Huệ, TP.HCM',
        email: 'ketoan@example.com',
      },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    const clientPartyId = partyRes.partyId;

    // 1. Create org project + private project + second org project (for mismatch test).
    const { projectId } = await rtFull.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Triển khai Website Minh Anh', clientPartyId },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    const { projectId: otherProjectId } = await rtFull.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Dự án khác' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    const { projectId: privateProjectId } = await rtFull.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Dự án Riêng tư', visibility: 'private' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const { milestone } = await rtFull.execute<ProjectMilestoneMutateResult>(
      'projects.milestone.create',
      {
        projectId,
        name: 'Giai đoạn 1: Nghiệm thu giao diện',
        billableAmount: '25000000',
        billingCurrency: 'VND',
        billingDueOn: '2026-12-31',
      },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    const { milestone: privMilestone } = await rtFull.execute<ProjectMilestoneMutateResult>(
      'projects.milestone.create',
      {
        projectId: privateProjectId,
        name: 'Private MS',
        billableAmount: '10000000',
        billingCurrency: 'VND',
      },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const envelopeId = await seedAcceptanceEnvelope(orgId, owner.userId, projectId, 'ms1');
    const otherEnvelopeId = await seedAcceptanceEnvelope(orgId, owner.userId, otherProjectId, 'other');

    // 2. Private project refuses eSign acceptance link (422 SIGN_PRIVATE_PROJECT_ACCEPTANCE_FORBIDDEN).
    await expect(
      rtFull.execute(
        'projects.milestone.link_acceptance_envelope',
        { projectId: privateProjectId, milestoneId: privMilestone.id, envelopeId },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'SIGN_PRIVATE_PROJECT_ACCEPTANCE_FORBIDDEN', status: 422 });

    // 3. Sign OFF refuses link_acceptance_envelope with MODULE_OFF (404), and live_billing_status degrades cleanly.
    await expect(
      rtNoSign.execute(
        'projects.milestone.link_acceptance_envelope',
        { projectId, milestoneId: milestone.id, envelopeId },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'MODULE_OFF', status: 404 });

    const liveNoSign = zProjectMilestoneLiveBillingStatusResult.parse(
      await rtNoSign.query<ProjectMilestoneLiveBillingStatusResult>(
        'projects.milestone.live_billing_status',
        { projectId, milestoneIds: [milestone.id] },
        { actor: asUser(owner.userId), orgId },
      ),
    );
    expect(liveNoSign.signEnabled).toBe(false);
    expect(liveNoSign.financeEnabled).toBe(true);
    expect(liveNoSign.items[0]?.signStatus).toBeNull();

    // 4. Non-manager member/viewer cannot link envelope or query live_billing_status (403).
    await expect(
      rtFull.execute(
        'projects.milestone.link_acceptance_envelope',
        { projectId, milestoneId: milestone.id, envelopeId },
        { actor: asUser(member.userId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rtFull.query(
        'projects.milestone.live_billing_status',
        { projectId },
        { actor: asUser(member.userId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    await expect(
      rtFull.query(
        'projects.milestone.live_billing_status',
        { projectId },
        { actor: asUser(viewer.userId), orgId },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // 5. Envelope belonging to another project is rejected (422 MILESTONE_ACCEPTANCE_ENVELOPE_MISMATCH).
    await expect(
      rtFull.execute(
        'projects.milestone.link_acceptance_envelope',
        { projectId, milestoneId: milestone.id, envelopeId: otherEnvelopeId },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'MILESTONE_ACCEPTANCE_ENVELOPE_MISMATCH', status: 422 });

    // 6. Manager links acceptance envelope -> billing_status becomes 'acceptance_sent'.
    const linked = zProjectMilestoneMutateResult.parse(
      await rtFull.execute<ProjectMilestoneMutateResult>(
        'projects.milestone.link_acceptance_envelope',
        { projectId, milestoneId: milestone.id, envelopeId },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(linked.milestone.acceptanceEnvelopeId).toBe(envelopeId);
    expect(linked.milestone.billingStatus).toBe('acceptance_sent');

    // 7. System records eSign completion -> stamps accepted_at + cert code + queues idempotent pending proposal.
    //    ZERO automatic Finance drafts or journal entries are created!
    const esignEventId = randomUUID();
    const esignRec = zProjectAutomationRecordEsignCompletedResult.parse(
      await rtWorker.execute<ProjectAutomationRecordEsignCompletedResult>(
        'projects.automation.record_esign_completed',
        {
          projectId,
          envelopeId,
          eventId: esignEventId,
          certificateCode: 'CERT-2026-W28A',
        },
        { actor: asSystem, orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(esignRec.recorded).toBe(true);
    expect(esignRec.deduplicated).toBe(false);
    expect(esignRec.milestoneId).toBe(milestone.id);
    expect(esignRec.proposalId).toBeTruthy();
    expect(esignRec.notified).toBeGreaterThanOrEqual(1);
    const autoProposalId = esignRec.proposalId!;

    // Replay is strictly idempotent.
    const esignReplay = zProjectAutomationRecordEsignCompletedResult.parse(
      await rtWorker.execute<ProjectAutomationRecordEsignCompletedResult>(
        'projects.automation.record_esign_completed',
        {
          projectId,
          envelopeId,
          eventId: randomUUID(),
          certificateCode: 'CERT-2026-W28A',
        },
        { actor: asSystem, orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(esignReplay.deduplicated).toBe(true);
    expect(esignReplay.proposalId).toBe(autoProposalId);

    // Verify ZERO Finance drafts or journals exist before human approval.
    const preApprovalFinance = await withAdmin(async (c) => {
      const drafts = await c.query<{ cnt: number }>(
        'SELECT count(*)::int AS cnt FROM ludy_finance.einvoice_draft WHERE org_id = $1',
        [orgId],
      );
      const journals = await c.query<{ cnt: number }>(
        'SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1',
        [orgId],
      );
      return { drafts: drafts.rows[0]!.cnt, journals: journals.rows[0]!.cnt };
    });
    expect(preApprovalFinance).toEqual({ drafts: 0, journals: 0 });

    // 8. request_billing_proposal idempotently returns the existing pending proposal (reused: true).
    const reusedProp = zProjectMilestoneRequestBillingProposalResult.parse(
      await rtFull.execute<ProjectMilestoneRequestBillingProposalResult>(
        'projects.milestone.request_billing_proposal',
        { projectId, milestoneId: milestone.id, vatRate: '10%', createPaymentIntent: false },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(reusedProp.reused).toBe(true);
    expect(reusedProp.proposalId).toBe(autoProposalId);

    // Non-manager cannot approve or reject create_milestone_invoice_draft proposal (403).
    await expect(
      rtFull.execute(
        'projects.automation.proposal.approve',
        { projectId, proposalId: autoProposalId },
        { actor: asUser(member.userId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Reject auto proposal, verify recovery sweep does NOT resurrect it, and verify accepted milestone cannot swap envelopes.
    await rtFull.execute(
      'projects.automation.proposal.reject',
      { projectId, proposalId: autoProposalId, decisionNote: 'Đổi cấu hình sang có yêu cầu thu tiền' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const sweepAfterReject = zProjectAutomationRecordEsignCompletedResult.parse(
      await rtWorker.execute<ProjectAutomationRecordEsignCompletedResult>(
        'projects.automation.record_esign_completed',
        {
          projectId,
          envelopeId,
          eventId: randomUUID(),
          certificateCode: 'CERT-2026-W28A',
        },
        { actor: asSystem, orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(sweepAfterReject.deduplicated).toBe(true);
    expect(sweepAfterReject.proposalId).toBe(autoProposalId);

    const replacementEnvelopeId = await seedAcceptanceEnvelope(orgId, owner.userId, projectId, 'ms1-swap');
    await expect(
      rtFull.execute(
        'projects.milestone.link_acceptance_envelope',
        { projectId, milestoneId: milestone.id, envelopeId: replacementEnvelopeId },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_LOCKED', status: 409 });

    const freshProp = zProjectMilestoneRequestBillingProposalResult.parse(
      await rtFull.execute<ProjectMilestoneRequestBillingProposalResult>(
        'projects.milestone.request_billing_proposal',
        {
          projectId,
          milestoneId: milestone.id,
          vatRate: '10%',
          createPaymentIntent: true,
          invoiceRef: 'HD-W28A-001',
        },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(freshProp.reused).toBe(false);
    expect(freshProp.milestone.billingStatus).toBe('invoice_proposed');
    expect(freshProp.milestone.billingProposalId).toBe(freshProp.proposalId);

    // 9. Manager approves proposal -> creates Finance draft (state = 'draft' ONLY) + sandbox payment intent.
    const approved = zProjectAutomationProposalApproveResult.parse(
      await rtFull.execute<ProjectAutomationProposalApproveResult>(
        'projects.automation.proposal.approve',
        { projectId, proposalId: freshProp.proposalId },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(approved.appliedCount).toBe(1);
    expect(approved.proposal.status).toBe('approved');

    // Verify milestone stamped with finance_draft_id, payment_intent_id, billed_amount = 27,500,000 (25M + 10% VAT).
    const msAfterApprove = await rtFull.query<ProjectMilestonesListResult>(
      'projects.milestone.list',
      { projectId },
      { actor: asUser(owner.userId), orgId },
    );
    const invoicedMs = msAfterApprove.milestones.find((m) => m.id === milestone.id)!;
    expect(invoicedMs.billingStatus).toBe('invoiced');
    expect(invoicedMs.financeDraftId).toBeTruthy();
    expect(invoicedMs.paymentIntentId).toBeTruthy();
    expect(invoicedMs.invoiceRef).toBe('HD-W28A-001');
    expect(invoicedMs.billedAmount).toBe('27500000.0000');

    // Verify Finance draft is strictly 'draft' with ZERO journal entries and ZERO GDT issuance.
    const financeDbState = await withAdmin(async (c) => {
      const draft = await c.query<{ state: string; total: string }>(
        'SELECT state, total::text FROM ludy_finance.einvoice_draft WHERE org_id = $1 AND id = $2',
        [orgId, invoicedMs.financeDraftId],
      );
      const journals = await c.query<{ cnt: number }>(
        'SELECT count(*)::int AS cnt FROM ludy_finance.journal_entry WHERE org_id = $1',
        [orgId],
      );
      return { draft: draft.rows[0], journals: journals.rows[0]!.cnt };
    });
    expect(financeDbState.draft?.state).toBe('draft');
    expect(financeDbState.draft?.total).toBe('27500000.0000');
    expect(financeDbState.journals).toBe(0);

    // 10. Duplicate request_billing_proposal on already-invoiced milestone throws 409 MILESTONE_ALREADY_INVOICED.
    await expect(
      rtFull.execute(
        'projects.milestone.request_billing_proposal',
        { projectId, milestoneId: milestone.id, vatRate: '10%' },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'MILESTONE_ALREADY_INVOICED', status: 409 });

    // 11. live_billing_status returns live eSign + Finance draft + Payment Collection intent details.
    const liveFull = zProjectMilestoneLiveBillingStatusResult.parse(
      await rtFull.query<ProjectMilestoneLiveBillingStatusResult>(
        'projects.milestone.live_billing_status',
        { projectId, milestoneIds: [milestone.id] },
        { actor: asUser(owner.userId), orgId },
      ),
    );
    expect(liveFull.signEnabled).toBe(true);
    expect(liveFull.financeEnabled).toBe(true);
    expect(liveFull.items[0]).toMatchObject({
      milestoneId: milestone.id,
      acceptanceEnvelopeId: envelopeId,
      signStatus: 'draft',
      financeDraftId: invoicedMs.financeDraftId,
      financeDraftState: 'draft',
      financeDraftTotal: '27500000',
      paymentIntentId: invoicedMs.paymentIntentId,
      paymentIntentStatus: 'pending',
      paymentIntentAmount: '27500000.0000',
      paymentIntentPaidAmount: '0.0000',
      pendingProposalId: null,
    });

    // 12. Live Payment Collection webhook -> partial payment (10,000,000 VND) -> worker dispatch -> milestone partially_collected.
    const now = new Date('2026-12-18T10:00:00.000Z');
    const provider = sandboxPaymentCollection({ now: () => now });
    const parsedSecret = JSON.parse(SANDBOX_COLLECTION_SECRET) as { clientId: string; secretToken: string };

    const sendSandboxPayment = async (amount: string, txId: string) => {
      const ts = vietnamTimestamp(now, true);
      const bodyBytes = new TextEncoder().encode(
        JSON.stringify({
          clientId: parsedSecret.clientId,
          transactionId: txId,
          amount,
          referenceId: invoicedMs.financeDraftId,
          paidAt: now.toISOString(),
        }),
      );
      const sig = signSandboxCollectionWebhook(parsedSecret.secretToken, ts, bodyBytes);
      const outcome = await acceptPaymentCollectionWebhook(
        rtWorker,
        provider,
        SANDBOX_COLLECTION_SECRET,
        { orgId, headers: { 'x-request-timestamp': ts, 'x-signature': sig }, body: bodyBytes },
        now.getTime(),
      );
      expect(outcome.status).toBe(200);
      if (outcome.status !== 200) throw new Error('Expected 200 webhook outcome');
      expect(outcome.result.intentId).toBe(invoicedMs.paymentIntentId);
      return outcome.result;
    };

    const pay1 = await sendSandboxPayment('10000000', `TX-PARTIAL-${randomUUID().slice(0, 8)}`);
    const job1 = {
      kind: 'payment_collection_received' as const,
      orgId,
      eventId: pay1.eventId,
      intentId: pay1.intentId!,
      amount: '10000000.0000',
      currency: 'VND' as const,
      paidAt: now.toISOString(),
      provider: 'sandbox',
    };

    const dispatch1 = await runProjectsAutomationDispatchJob({ runtime: rtWorker, workerDb }, job1);
    expect(dispatch1.applied).toBe(1);

    // Replay same eventId -> strictly idempotent (applied === 0, collected_amount stays 10,000,000).
    const replay1 = await runProjectsAutomationDispatchJob({ runtime: rtWorker, workerDb }, job1);
    expect(replay1.applied).toBe(0);

    const msAfterPay1 = (
      await rtFull.query<ProjectMilestonesListResult>(
        'projects.milestone.list',
        { projectId },
        { actor: asUser(owner.userId), orgId },
      )
    ).milestones.find((m) => m.id === milestone.id)!;
    expect(msAfterPay1.billingStatus).toBe('partially_collected');
    expect(msAfterPay1.collectedAmount).toBe('10000000.0000');
    expect(msAfterPay1.collectedAt).toBeTruthy();

    // Verify Comms message was posted without exposing raw monetary amounts to non-manager members.
    const commsBodies = await withAdmin((c) =>
      c.query<{ body: string }>(
        `SELECT body FROM ludy_projects.project_comms_message WHERE org_id = $1 AND project_id = $2`,
        [orgId, projectId],
      ),
    );
    const collectionComms = commsBodies.rows.find((r) => r.body.includes('Đã thu một phần'));
    expect(collectionComms).toBeDefined();
    expect(collectionComms!.body).not.toContain('10000000');

    // Non-system user cannot invoke sync_collection_from_event directly (403).
    await expect(
      rtFull.execute(
        'projects.milestone.sync_collection_from_event',
        { eventId: randomUUID(), intentId: invoicedMs.paymentIntentId!, amount: '1000', currency: 'VND' },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN', status: 403 });

    // Second webhook payment (17,500,000 VND) completes the full 27,500,000 VND invoice -> 'collected'.
    const pay2 = await sendSandboxPayment('17500000', `TX-FINAL-${randomUUID().slice(0, 8)}`);
    const sync2 = zProjectMilestoneSyncCollectionResult.parse(
      await rtWorker.execute<ProjectMilestoneSyncCollectionResult>(
        'projects.milestone.sync_collection_from_event',
        {
          eventId: pay2.eventId,
          intentId: pay2.intentId!,
          amount: '17500000.0000',
          currency: 'VND',
          paidAt: now.toISOString(),
          provider: 'sandbox',
        },
        { actor: asSystem, orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(sync2.matched).toBe(true);
    expect(sync2.updated).toBe(true);
    expect(sync2.billingStatus).toBe('collected');
    expect(sync2.collectedAmount).toBe('27500000.0000');

    // Disable projects app -> worker relay job gates cleanly and applies nothing.
    await rtFull.execute(
      'kernel.org.set_app',
      { module: 'projects', enabled: false },
      { actor: asMfa(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    const gatedRes = await runProjectsAutomationDispatchJob(
      { runtime: rtWorker, workerDb },
      {
        kind: 'payment_collection_received',
        orgId,
        eventId: randomUUID(),
        intentId: invoicedMs.paymentIntentId!,
        amount: '500000',
        currency: 'VND',
      },
    );
    expect(gatedRes).toEqual({ applied: 0, deferredLocked: 0 });
  });

  it('degrades cleanly to manual invoice fallback when Finance is OFF or milestone currency is non-VND', async () => {
    const owner = await person('nofin-owner');
    const { orgId } = await createOrg(rtNoFinance, asUser(owner.userId), 'Standalone Projects Org');

    const { projectId } = await rtNoFinance.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Dự án Standalone Không Kế Toán' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const { milestone: vndMs } = await rtNoFinance.execute<ProjectMilestoneMutateResult>(
      'projects.milestone.create',
      {
        projectId,
        name: 'Giai đoạn 1 VND',
        billableAmount: '15000000',
        billingCurrency: 'VND',
      },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const liveNoFin = zProjectMilestoneLiveBillingStatusResult.parse(
      await rtNoFinance.query<ProjectMilestoneLiveBillingStatusResult>(
        'projects.milestone.live_billing_status',
        { projectId, milestoneIds: [vndMs.id] },
        { actor: asUser(owner.userId), orgId },
      ),
    );
    expect(liveNoFin.financeEnabled).toBe(false);
    expect(liveNoFin.items[0]?.financeDraftState).toBeNull();

    const propNoFin = zProjectMilestoneRequestBillingProposalResult.parse(
      await rtNoFinance.execute<ProjectMilestoneRequestBillingProposalResult>(
        'projects.milestone.request_billing_proposal',
        { projectId, milestoneId: vndMs.id, vatRate: '10%', createPaymentIntent: true, invoiceRef: 'MAN-001' },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    );

    const approvedNoFin = zProjectAutomationProposalApproveResult.parse(
      await rtNoFinance.execute<ProjectAutomationProposalApproveResult>(
        'projects.automation.proposal.approve',
        { projectId, proposalId: propNoFin.proposalId },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      ),
    );
    expect(approvedNoFin.appliedCount).toBe(1);

    const listAfterNoFin = await rtNoFinance.query<ProjectMilestonesListResult>(
      'projects.milestone.list',
      { projectId },
      { actor: asUser(owner.userId), orgId },
    );
    const updatedVnd = listAfterNoFin.milestones.find((m) => m.id === vndMs.id)!;
    expect(updatedVnd.billingStatus).toBe('invoiced');
    expect(updatedVnd.financeDraftId).toBeNull();
    expect(updatedVnd.paymentIntentId).toBeNull();
    expect(updatedVnd.billedAmount).toBe('15000000.0000');
    expect(updatedVnd.invoiceRef).toBe('MAN-001');

    // Non-VND (USD) milestone in Finance-ON runtime also degrades cleanly to manual fallback without touching Finance VND drafts.
    const { milestone: usdMs } = await rtFull.execute<ProjectMilestoneMutateResult>(
      'projects.milestone.create',
      {
        projectId,
        name: 'Phase 2 USD',
        billableAmount: '2500',
        billingCurrency: 'USD',
      },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    const usdProp = await rtFull.execute<ProjectMilestoneRequestBillingProposalResult>(
      'projects.milestone.request_billing_proposal',
      { projectId, milestoneId: usdMs.id, vatRate: '0%', invoiceRef: 'USD-INV-01' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    await rtFull.execute<ProjectAutomationProposalApproveResult>(
      'projects.automation.proposal.approve',
      { projectId, proposalId: usdProp.proposalId },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    const listAfterUsd = await rtFull.query<ProjectMilestonesListResult>(
      'projects.milestone.list',
      { projectId },
      { actor: asUser(owner.userId), orgId },
    );
    const updatedUsd = listAfterUsd.milestones.find((m) => m.id === usdMs.id)!;
    expect(updatedUsd.billingStatus).toBe('invoiced');
    expect(updatedUsd.financeDraftId).toBeNull();
    expect(updatedUsd.billedAmount).toBe('2500.0000');
    expect(updatedUsd.invoiceRef).toBe('USD-INV-01');
  });

  it('defaults milestone, eSign acceptance, and retainer batch proposals to 8% on 2026-12-31 VN and 10% on 2027-01-01 VN, and refuses approving an expired 8% proposal (#14177)', async () => {
    const owner = await person('vat-owner');
    const { orgId } = await createOrg(rtFull, asUser(owner.userId), 'VAT 2027 Boundary Org');
    const { projectId } = await rtFull.execute<{ projectId: string }>(
      'projects.project.create',
      { name: 'Dự án VAT 2027' },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const makeMs = async (name: string) =>
      (
        await rtFull.execute<ProjectMilestoneMutateResult>(
          'projects.milestone.create',
          { projectId, name, billableAmount: '100000000', billingCurrency: 'VND' },
          { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
        )
      ).milestone;

    const msDecManual = await makeMs('Dec Manual');
    const msDecEsign = await makeMs('Dec eSign');
    const msDecRetainer = await makeMs('Dec Retainer');
    const msJanManual = await makeMs('Jan Manual');
    const msJanEsign = await makeMs('Jan eSign');
    const msJanRetainer = await makeMs('Jan Retainer');

    await withAdmin(async (c) => {
      await c.query(
        `UPDATE ludy_projects.project_milestone SET retainer_period_key = '2026-12' WHERE org_id = $1 AND id = $2`,
        [orgId, msDecRetainer.id],
      );
      await c.query(
        `UPDATE ludy_projects.project_milestone SET retainer_period_key = '2027-01' WHERE org_id = $1 AND id = $2`,
        [orgId, msJanRetainer.id],
      );
    });

    const envDec = await seedAcceptanceEnvelope(orgId, owner.userId, projectId, 'vat-dec');
    const envJan = await seedAcceptanceEnvelope(orgId, owner.userId, projectId, 'vat-jan');
    await rtFull.execute(
      'projects.milestone.link_acceptance_envelope',
      { projectId, milestoneId: msDecEsign.id, envelopeId: envDec },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );
    await rtFull.execute(
      'projects.milestone.link_acceptance_envelope',
      { projectId, milestoneId: msJanEsign.id, envelopeId: envJan },
      { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
    );

    const readProposalVat = (proposalId: string) =>
      withAdmin(async (c) => {
        const res = await c.query<{ payload: { vatRate: string } }>(
          `SELECT payload FROM ludy_projects.project_automation_proposal WHERE org_id = $1 AND id = $2`,
          [orgId, proposalId],
        );
        return res.rows[0]?.payload.vatRate;
      });

    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      // 2026-12-31 23:59:59 VN -> reduced rate applies ('8%').
      vi.setSystemTime(new Date('2026-12-31T16:59:59Z'));
      const decManual = await rtFull.execute<ProjectMilestoneRequestBillingProposalResult>(
        'projects.milestone.request_billing_proposal',
        { projectId, milestoneId: msDecManual.id },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      );
      expect(await readProposalVat(decManual.proposalId)).toBe('8%');

      const decEsign = await rtWorker.execute<ProjectAutomationRecordEsignCompletedResult>(
        'projects.automation.record_esign_completed',
        { projectId, envelopeId: envDec, eventId: randomUUID(), certificateCode: 'CERT-DEC-8' },
        { actor: asSystem, orgId, idempotencyKey: randomUUID() },
      );
      expect(await readProposalVat(decEsign.proposalId!)).toBe('8%');

      const decRetainer = await rtFull.execute<{ items: Array<{ proposalId: string | null }> }>(
        'projects.retainer.batch_request_billing_proposals',
        { milestoneIds: [msDecRetainer.id] },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      );
      expect(await readProposalVat(decRetainer.items[0]!.proposalId!)).toBe('8%');

      // 2027-01-01 00:00:00 VN (still 2026-12-31 UTC!) -> reduced rate expired ('10%').
      vi.setSystemTime(new Date('2026-12-31T17:00:00Z'));

      // Approving December's pending 8% proposal in January must fail closed without invoicing.
      await expect(
        rtFull.execute(
          'projects.automation.proposal.approve',
          { projectId, proposalId: decManual.proposalId },
          { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_VAT_OUTSIDE_REDUCED_PERIOD', status: 422 });

      const afterRefusal = await withAdmin(async (c) => {
        const ms = await c.query<{ billing_status: string; finance_draft_id: string | null; billed_amount: string | null }>(
          `SELECT billing_status, finance_draft_id, billed_amount::text FROM ludy_projects.project_milestone WHERE org_id = $1 AND id = $2`,
          [orgId, msDecManual.id],
        );
        const drafts = await c.query<{ cnt: number }>(
          `SELECT count(*)::int AS cnt FROM ludy_finance.einvoice_draft WHERE org_id = $1`,
          [orgId],
        );
        return { ms: ms.rows[0], drafts: drafts.rows[0]!.cnt };
      });
      expect(afterRefusal.ms).toEqual({
        billing_status: 'invoice_proposed',
        finance_draft_id: null,
        billed_amount: null,
      });
      expect(afterRefusal.drafts).toBe(0);

      // Explicit 8% on a new proposal on 2027-01-01 VN is also refused before queuing.
      await expect(
        rtFull.execute(
          'projects.milestone.request_billing_proposal',
          { projectId, milestoneId: msJanManual.id, vatRate: '8%' },
          { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
        ),
      ).rejects.toMatchObject({ code: 'MILESTONE_BILLING_VAT_OUTSIDE_REDUCED_PERIOD', status: 422 });

      // New proposals created on 2027-01-01 VN default to '10%'.
      const janManual = await rtFull.execute<ProjectMilestoneRequestBillingProposalResult>(
        'projects.milestone.request_billing_proposal',
        { projectId, milestoneId: msJanManual.id },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      );
      expect(await readProposalVat(janManual.proposalId)).toBe('10%');

      const janEsign = await rtWorker.execute<ProjectAutomationRecordEsignCompletedResult>(
        'projects.automation.record_esign_completed',
        { projectId, envelopeId: envJan, eventId: randomUUID(), certificateCode: 'CERT-JAN-10' },
        { actor: asSystem, orgId, idempotencyKey: randomUUID() },
      );
      expect(await readProposalVat(janEsign.proposalId!)).toBe('10%');

      const janRetainer = await rtFull.execute<{ items: Array<{ proposalId: string | null }> }>(
        'projects.retainer.batch_request_billing_proposals',
        { milestoneIds: [msJanRetainer.id] },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      );
      expect(await readProposalVat(janRetainer.items[0]!.proposalId!)).toBe('10%');

      // Approving January's 10% proposal succeeds with 110,000,000 VND total (100M + 10% VAT).
      await rtFull.execute(
        'projects.automation.proposal.approve',
        { projectId, proposalId: janManual.proposalId },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      );
      const janList = await rtFull.query<ProjectMilestonesListResult>(
        'projects.milestone.list',
        { projectId },
        { actor: asUser(owner.userId), orgId },
      );
      const janMs = janList.milestones.find((m) => m.id === msJanManual.id)!;
      expect(janMs.billingStatus).toBe('invoiced');
      expect(janMs.billedAmount).toBe('110000000.0000');

      // Approving a legacy proposal whose payload omits vatRate stamps the resolved rate onto payload (#14183).
      const msLegacy = await makeMs('Jan Legacy Proposal');
      const legacyProp = await rtFull.execute<ProjectMilestoneRequestBillingProposalResult>(
        'projects.milestone.request_billing_proposal',
        { projectId, milestoneId: msLegacy.id },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      );
      await withAdmin(async (c) => {
        await c.query(
          `UPDATE ludy_projects.project_automation_proposal
              SET payload = payload - 'vatRate'
            WHERE org_id = $1 AND id = $2`,
          [orgId, legacyProp.proposalId],
        );
      });
      expect(await readProposalVat(legacyProp.proposalId)).toBeUndefined();
      await rtFull.execute(
        'projects.automation.proposal.approve',
        { projectId, proposalId: legacyProp.proposalId },
        { actor: asUser(owner.userId), orgId, idempotencyKey: randomUUID() },
      );
      expect(await readProposalVat(legacyProp.proposalId)).toBe('10%');
    } finally {
      vi.useRealTimers();
    }
  });
});
