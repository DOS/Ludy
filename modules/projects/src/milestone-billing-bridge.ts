// SPDX-License-Identifier: AGPL-3.0-only
// Wave 28A Slice 2 (#9733, Refs #9731): Milestone Acceptance & Finance Cash-Loop Bridge.
// Strict module boundaries: NEVER imports modules/sign or modules/finance. All cross-module calls
// route through ctx.query / ctx.run gated by ctx.installed(mod) && await ctx.appEnabled(mod).
import { sql } from 'kysely';
import { kernelManifest, notifyMembers } from '@ludy/kernel';
import {
  PROJECT_AUTOMATION_COMMS_THREAD_TITLE,
  PROJECT_MILESTONE_INVOICE_REF_MAX,
  auditValue,
  tableWrite,
  vietnamToday,
  zProjectMilestoneLinkAcceptanceEnvelopeInput,
  zProjectMilestoneLiveBillingStatusInput,
  zProjectMilestoneRequestBillingProposalInput,
  zProjectMilestoneSyncCollectionInput,
  type PaymentCollectionIntentView,
  type ProjectMilestoneBillingStatus,
  type ProjectMilestoneLiveBillingStatusItem,
  type ProjectMilestoneLiveBillingStatusResult,
  type ProjectMilestoneMutateResult,
  type ProjectMilestoneRequestBillingProposalResult,
  type ProjectMilestoneSyncCollectionResult,
  type ProjectMilestoneVatRate,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal, defaultSalesVatRate, money, reducedRateApplies } from '@ludy/l10n-vn';
import { deriveDeterministicUuidV5, postSystemCommsMessage } from './automations.ts';
import { projectsManifest } from './manifest.ts';
import {
  MILESTONE_SELECT_COLUMNS,
  loadMilestoneTaskCounts,
  toMilestoneView,
  type MilestoneRow,
} from './milestones.ts';
import {
  READERS,
  WRITERS,
  assertCanManage,
  assertClientPartyExists,
  assertNotArchived,
  formatMilestoneMoneyOutput,
  loadProject,
  loadProjectMilestoneBillingSummary,
  userOf,
  type ProjectRow,
} from './shared.ts';

const TABLES = projectsManifest.tables;
const PROJECT_MILESTONE = TABLES.ludy_projects.project_milestone;
const AUTOMATION_PROPOSAL = TABLES.ludy_projects.project_automation_proposal;
const SAFE_CERTIFICATE_CODE_RE = /^[A-Za-z0-9._-]{1,64}$/;
const MILESTONE_COLLECTION_SYNC_NAMESPACE = '5d8e3f2a-4c1b-49a7-8e62-1f9a0b3c7d45';

const projectTarget = (input: { projectId: string }) => ({ type: 'projects.project', id: input.projectId });
const milestoneNotFound = () => new DomainError('MILESTONE_NOT_FOUND', 404, 'Không tìm thấy cột mốc này trong dự án');

async function isModuleActive(
  ctx: Pick<QueryContext, 'installed' | 'appEnabled'>,
  mod: 'sign' | 'finance',
): Promise<boolean> {
  if (!ctx.installed(mod)) return false;
  if (ctx.appEnabled && !(await ctx.appEnabled(mod))) return false;
  return true;
}

interface SignEnvelopeLookupResult {
  envelope: {
    id: string;
    sourceKind: string | null;
    sourceId: string | null;
    status: string;
    sealStatus: string | null;
    certificateCode: string | null;
    completedAt: string | null;
  };
}

interface FinanceDraftLookupResult {
  id: string;
  state: string;
  total: string;
  issuedNumber?: string | null;
}

const TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES = new Set(['declined', 'voided', 'expired']);

function asRecord(raw: unknown): Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

export const projectMilestoneLinkAcceptanceEnvelope = defineCommand({
  name: 'projects.milestone.link_acceptance_envelope',
  input: zProjectMilestoneLinkAcceptanceEnvelopeInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_milestone', [
      'acceptance_envelope_id',
      'acceptance_certificate_code',
      'accepted_at',
      'billing_status',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMilestoneMutateResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share');
    assertCanManage(ctx, project, userId);
    assertNotArchived(project);

    if (project.visibility === 'private') {
      throw new DomainError(
        'SIGN_PRIVATE_PROJECT_ACCEPTANCE_FORBIDDEN',
        422,
        'Dự án riêng tư không lập biên bản nghiệm thu chia sẻ qua eSign',
      );
    }

    if (!(await isModuleActive(ctx, 'sign'))) {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ludy eSign chưa được bật cho công ty này', {
        module: 'sign',
      });
    }

    const envelopeLookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
      envelopeId: input.envelopeId,
    });
    if (envelopeLookup.status !== 'ok') {
      throw new DomainError('MODULE_OFF', 404, 'Ứng dụng Ludy eSign chưa được bật cho công ty này', {
        module: 'sign',
      });
    }
    const { envelope } = envelopeLookup.value;
    if (envelope.sourceKind !== 'project_acceptance' || envelope.sourceId !== project.id) {
      throw new DomainError(
        'MILESTONE_ACCEPTANCE_ENVELOPE_MISMATCH',
        422,
        'Hồ sơ eSign không thuộc biên bản nghiệm thu của dự án này',
      );
    }
    if (TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES.has(envelope.status)) {
      throw new DomainError(
        'MILESTONE_ACCEPTANCE_ENVELOPE_MISMATCH',
        422,
        'Không thể gắn hồ sơ eSign đã bị từ chối, hủy hoặc hết hạn vào cột mốc',
      );
    }

    // Serialize linking of the same envelope across milestones, change orders, and handover packs
    // in this org so concurrent calls can never bind one envelope to two distinct entities.
    const sharedEnvLockKey = `projects.esign.envelope:${ctx.orgId}:${envelope.id}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${sharedEnvLockKey}, 0))`.execute(
      ctx.trx,
    );
    const envLockKey = `projects.milestone.envelope:${ctx.orgId}:${envelope.id}`;
    await sql`SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(${envLockKey}, 0))`.execute(
      ctx.trx,
    );

    const current = (await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select(MILESTONE_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.milestoneId)
      .forUpdate()
      .executeTakeFirst()) as MilestoneRow | undefined;

    if (!current) throw milestoneNotFound();
    if (current.status === 'archived') {
      throw new DomainError('MILESTONE_ARCHIVED', 409, 'Không thể gắn biên bản nghiệm thu cho cột mốc đã lưu trữ');
    }

    const isReplacement =
      current.acceptance_envelope_id !== null && current.acceptance_envelope_id !== envelope.id;

    if (
      current.acceptance_envelope_id !== envelope.id &&
      (current.finance_draft_id !== null ||
        current.accepted_at !== null ||
        current.billing_status === 'accepted' ||
        current.billing_status === 'invoice_proposed' ||
        current.billing_status === 'invoiced' ||
        current.billing_status === 'partially_collected' ||
        current.billing_status === 'collected')
    ) {
      throw new DomainError(
        'MILESTONE_BILLING_LOCKED',
        409,
        'Không thể thay đổi biên bản nghiệm thu khi cột mốc đã nghiệm thu, đang đề xuất hóa đơn hoặc đã lập hóa đơn / thu tiền',
      );
    }

    if (isReplacement && current.acceptance_envelope_id) {
      const activeProposal = await ctx.trx
        .selectFrom('ludy_projects.project_automation_proposal')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('project_id', '=', project.id)
        .where('milestone_id', '=', current.id)
        .where('action_type', '=', 'create_milestone_invoice_draft')
        .where('status', 'in', ['pending', 'approved'])
        .limit(1)
        .executeTakeFirst();
      if (activeProposal) {
        throw new DomainError(
          'MILESTONE_BILLING_LOCKED',
          409,
          'Không thể thay đổi biên bản nghiệm thu khi cột mốc đang có đề xuất hóa đơn chờ duyệt hoặc đã duyệt',
        );
      }
      let priorStillActive = false;
      try {
        const priorLookup = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', {
          envelopeId: current.acceptance_envelope_id,
        });
        priorStillActive =
          priorLookup.status === 'ok' &&
          !TERMINAL_UNSUCCESSFUL_ENVELOPE_STATUSES.has(priorLookup.value.envelope.status);
      } catch {
        // Prior envelope was deleted or is no longer accessible: allow replacement.
        priorStillActive = false;
      }
      if (priorStillActive) {
        throw new DomainError(
          'MILESTONE_BILLING_LOCKED',
          409,
          'Cột mốc đã gắn một biên bản nghiệm thu eSign đang hoạt động; chỉ được thay thế khi hồ sơ cũ bị từ chối, hủy hoặc hết hạn',
        );
      }
    }

    const duplicateLink = await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('acceptance_envelope_id', '=', envelope.id)
      .where('id', '<>', current.id)
      .limit(1)
      .executeTakeFirst();
    if (duplicateLink) {
      throw new DomainError(
        'MILESTONE_BILLING_LOCKED',
        409,
        'Hồ sơ eSign này đã được gắn với một cột mốc khác trong dự án',
      );
    }

    const duplicateChangeOrder = await ctx.trx
      .selectFrom('ludy_projects.project_change_order')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('esign_envelope_id', '=', envelope.id)
      .limit(1)
      .executeTakeFirst();
    if (duplicateChangeOrder) {
      throw new DomainError(
        'MILESTONE_BILLING_LOCKED',
        409,
        'Hồ sơ eSign này đã được gắn với một phụ lục phát sinh trong dự án',
      );
    }

    const duplicateHandoverPack = await ctx.trx
      .selectFrom('ludy_projects.project_handover_pack')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where(sql<boolean>`snapshot_json -> 'esign' ->> 'envelopeId' = ${envelope.id}`)
      .limit(1)
      .executeTakeFirst();
    if (duplicateHandoverPack) {
      throw new DomainError(
        'MILESTONE_BILLING_LOCKED',
        409,
        'Hồ sơ eSign này đã được gắn với một hồ sơ bàn giao trong dự án',
      );
    }

    const isCompleted = envelope.status === 'completed';
    const rawCert = envelope.certificateCode?.trim() ?? '';
    const safeCert = SAFE_CERTIFICATE_CODE_RE.test(rawCert) ? rawCert : null;

    let nextBillingStatus: ProjectMilestoneBillingStatus = current.billing_status;
    if (
      isReplacement ||
      nextBillingStatus === 'none' ||
      nextBillingStatus === 'ready_for_acceptance' ||
      nextBillingStatus === 'acceptance_sent'
    ) {
      nextBillingStatus = isCompleted ? 'accepted' : 'acceptance_sent';
    }

    const nextAcceptedAt: Date | null = isCompleted
      ? isReplacement || !current.accepted_at
        ? envelope.completedAt
          ? new Date(envelope.completedAt)
          : ctx.now
        : new Date(current.accepted_at)
      : isReplacement
        ? null
        : current.accepted_at
          ? new Date(current.accepted_at)
          : null;
    const nextCertCode = isCompleted
      ? (safeCert ?? (isReplacement ? null : current.acceptance_certificate_code))
      : isReplacement
        ? null
        : current.acceptance_certificate_code;

    const updated = (await ctx.trx
      .updateTable('ludy_projects.project_milestone')
      .set({
        acceptance_envelope_id: envelope.id,
        acceptance_certificate_code: nextCertCode,
        accepted_at: nextAcceptedAt,
        billing_status: nextBillingStatus,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', current.id)
      .returning(MILESTONE_SELECT_COLUMNS)
      .executeTakeFirstOrThrow()) as MilestoneRow;

    const [countsById, milestoneBillingSummary] = await Promise.all([
      loadMilestoneTaskCounts(ctx.trx, ctx.orgId, project.id, [updated.id]),
      loadProjectMilestoneBillingSummary(ctx.trx, ctx.orgId, project.id),
    ]);
    const milestone = toMilestoneView(updated, countsById.get(updated.id), true);

    ctx.audit({
      projectId: project.id,
      milestoneId: milestone.id,
      envelopeId: envelope.id,
      billingStatus: milestone.billingStatus,
      ...(nextCertCode ? { hasCertificateCode: true } : {}),
    });
    await ctx.emit('projects.milestone.acceptance_linked', {
      projectId: project.id,
      milestoneId: milestone.id,
      envelopeId: envelope.id,
      billingStatus: updated.billing_status,
    });
    await ctx.activity('projects.project', project.id, 'projects.milestone.acceptance_linked', 'Gắn biên bản nghiệm thu eSign vào cột mốc');
    return { milestone, milestoneBillingSummary };
  },
});

export interface MilestoneBillingProposalCoreResult {
  projectId: string;
  updatedRow: MilestoneRow;
  proposalId: string;
  reused: boolean;
}

export async function executeMilestoneRequestBillingProposalCore(
  ctx: CommandContext,
  input: (typeof zProjectMilestoneRequestBillingProposalInput)['_output'],
  options: {
    skipAudit?: boolean;
    preloadedProject?: ProjectRow;
    skipClientPartyCheck?: boolean;
  } = {},
): Promise<MilestoneBillingProposalCoreResult> {
    const userId = userOf(ctx.actor);
    const project =
      options.preloadedProject ?? (await loadProject(ctx.trx, ctx.orgId, input.projectId, 'share'));
    if (!options.preloadedProject) {
      assertCanManage(ctx, project, userId);
      assertNotArchived(project);
    }

    const current = (await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select(MILESTONE_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', input.milestoneId)
      .forUpdate()
      .executeTakeFirst()) as MilestoneRow | undefined;

    if (!current) throw milestoneNotFound();
    if (current.status === 'archived') {
      throw new DomainError('MILESTONE_ARCHIVED', 409, 'Không thể đề xuất hóa đơn cho cột mốc đã lưu trữ');
    }
    if (current.billable_amount === null || money(current.billable_amount).lessThanOrEqualTo(0)) {
      throw new DomainError(
        'MILESTONE_NOT_BILLABLE',
        422,
        'Cột mốc chưa có giá trị thanh toán; hãy thiết lập số tiền thanh toán trước',
      );
    }
    if (
      current.finance_draft_id !== null ||
      current.billing_status === 'invoiced' ||
      current.billing_status === 'partially_collected' ||
      current.billing_status === 'collected'
    ) {
      throw new DomainError(
        'MILESTONE_ALREADY_INVOICED',
        409,
        'Cột mốc này đã được lập hóa đơn hoặc đã gắn bản nháp hóa đơn',
      );
    }

    const resolvedClientPartyId =
      input.clientPartyId !== undefined ? input.clientPartyId : project.client_party_id;
    if (resolvedClientPartyId && !options.skipClientPartyCheck) {
      await assertClientPartyExists(ctx.trx, ctx.orgId, resolvedClientPartyId);
    }

    // Read without FOR UPDATE to avoid AB-BA lock inversion with proposal.approve/proposal.reject;
    // the milestone FOR UPDATE lock plus project_automation_proposal_milestone_invoice_uq enforce uniqueness.
    const existingProposal = await ctx.trx
      .selectFrom('ludy_projects.project_automation_proposal')
      .select(['id', 'status', 'expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('milestone_id', '=', current.id)
      .where('action_type', '=', 'create_milestone_invoice_draft')
      .where('status', 'in', ['pending', 'approved'])
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();

    if (existingProposal) {
      if (existingProposal.status === 'approved') {
        throw new DomainError(
          'MILESTONE_ALREADY_INVOICED',
          409,
          'Đề xuất tạo hóa đơn nháp cho cột mốc này đã được duyệt trước đó',
        );
      }
      const isExpired =
        existingProposal.expires_at !== null &&
        new Date(existingProposal.expires_at).getTime() <= ctx.now.getTime();
      if (isExpired) {
        await ctx.trx
          .updateTable('ludy_projects.project_automation_proposal')
          .set({ status: 'expired', updated_at: ctx.now })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', existingProposal.id)
          .execute();
      } else {
        let updatedRow = current;
        if (current.billing_proposal_id !== existingProposal.id || current.billing_status !== 'invoice_proposed') {
          updatedRow = (await ctx.trx
            .updateTable('ludy_projects.project_milestone')
            .set({
              billing_status: 'invoice_proposed',
              billing_proposal_id: existingProposal.id,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('project_id', '=', project.id)
            .where('id', '=', current.id)
            .returning(MILESTONE_SELECT_COLUMNS)
            .executeTakeFirstOrThrow()) as MilestoneRow;
        }
        return {
          projectId: project.id,
          updatedRow,
          proposalId: existingProposal.id,
          reused: true,
        };
      }
    }

    const rawCert = input.acceptanceCertificateCode?.trim() ?? '';
    const resolvedCertCode =
      (SAFE_CERTIFICATE_CODE_RE.test(rawCert) ? rawCert : null) ?? current.acceptance_certificate_code ?? null;
    const resolvedInvoiceRef =
      input.invoiceRef !== undefined && input.invoiceRef !== null && input.invoiceRef.trim() !== ''
        ? input.invoiceRef.trim().slice(0, PROJECT_MILESTONE_INVOICE_REF_MAX)
        : current.invoice_ref;
    const proposalDate = vietnamToday(ctx.now);
    const vatRate: ProjectMilestoneVatRate =
      input.vatRate ?? defaultSalesVatRate(proposalDate);
    if (vatRate === '8%' && !reducedRateApplies(proposalDate) && current.billing_currency === 'VND') {
      const financeOn =
        ctx.installed('finance') && (!ctx.appEnabled || (await ctx.appEnabled('finance')));
      if (financeOn) {
        const tenant = await ctx.trx
          .selectFrom('ludy_kernel.tenant')
          .select('localization_pack')
          .where('org_id', '=', ctx.orgId)
          .executeTakeFirst();
        if (tenant?.localization_pack !== 'global') {
          throw new DomainError(
            'MILESTONE_BILLING_VAT_OUTSIDE_REDUCED_PERIOD',
            422,
            `Thuế suất GTGT 8% không còn hiệu lực vào ngày ${proposalDate}. Vui lòng chọn thuế suất phù hợp (ví dụ 10%).`,
          );
        }
      }
    }

    const proposalPayload = {
      milestoneId: current.id,
      milestoneName: current.name,
      billableAmount: formatMilestoneMoneyOutput(current.billable_amount)!,
      billingCurrency: current.billing_currency,
      vatRate,
      createPaymentIntent: Boolean(input.createPaymentIntent),
      clientPartyId: resolvedClientPartyId ?? null,
      acceptanceEnvelopeId: current.acceptance_envelope_id ?? null,
      acceptanceCertificateCode: resolvedCertCode,
      invoiceRef: resolvedInvoiceRef ?? null,
      billingDueOn: current.billing_due_on ?? null,
    };

    const title = `Đề xuất tạo hóa đơn nháp: ${current.name}`.slice(0, 200);
    const reason = resolvedCertCode
      ? `Tạo bản nháp hóa đơn cho cột mốc đã nghiệm thu (${resolvedCertCode}). Chờ người phụ trách xác nhận.`
      : 'Tạo bản nháp hóa đơn cho cột mốc dự án. Chờ người phụ trách xác nhận.';

    const inserted = await ctx.trx
      .insertInto('ludy_projects.project_automation_proposal')
      .values({
        org_id: ctx.orgId,
        project_id: project.id,
        milestone_id: current.id,
        action_type: 'create_milestone_invoice_draft',
        title,
        reason,
        payload: JSON.stringify(proposalPayload),
        status: 'pending',
        tainted: true,
        created_by: userId,
        created_at: ctx.now,
        updated_at: ctx.now,
      })
      .returning('id')
      .executeTakeFirstOrThrow()
      .catch((error: unknown) => {
        const pg = error as { code?: string; constraint?: string } | null | undefined;
        if (pg?.code === '23505' && pg.constraint === 'project_automation_proposal_milestone_invoice_uq') {
          throw new DomainError(
            'MILESTONE_BILLING_LOCKED',
            409,
            'Cột mốc này đã có đề xuất tạo hóa đơn nháp đang chờ duyệt hoặc đã duyệt',
          );
        }
        throw error;
      });

    const updatedRow = (await ctx.trx
      .updateTable('ludy_projects.project_milestone')
      .set({
        billing_status: 'invoice_proposed',
        billing_proposal_id: inserted.id,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('id', '=', current.id)
      .returning(MILESTONE_SELECT_COLUMNS)
      .executeTakeFirstOrThrow()) as MilestoneRow;

    if (!options.skipAudit) {
      ctx.audit({
        projectId: project.id,
        milestoneId: updatedRow.id,
        proposalId: inserted.id,
        vatRate,
        createPaymentIntent: Boolean(input.createPaymentIntent),
        title: auditValue(AUTOMATION_PROPOSAL, 'title', title),
      });
    }
    await ctx.emit('projects.milestone.billing_proposal_requested', {
      projectId: project.id,
      milestoneId: updatedRow.id,
      proposalId: inserted.id,
    });
    await ctx.activity(
      'projects.project',
      project.id,
      'projects.milestone.billing_proposal_requested',
      'Tạo đề xuất lập hóa đơn nháp cho cột mốc',
    );

    return {
      projectId: project.id,
      updatedRow,
      proposalId: inserted.id,
      reused: false,
    };
}

export async function executeMilestoneRequestBillingProposal(
  ctx: CommandContext,
  input: (typeof zProjectMilestoneRequestBillingProposalInput)['_output'],
  options: { skipAudit?: boolean } = {},
): Promise<ProjectMilestoneRequestBillingProposalResult> {
  const core = await executeMilestoneRequestBillingProposalCore(ctx, input, options);
  const [countsById, milestoneBillingSummary] = await Promise.all([
    loadMilestoneTaskCounts(ctx.trx, ctx.orgId, core.projectId, [core.updatedRow.id]),
    loadProjectMilestoneBillingSummary(ctx.trx, ctx.orgId, core.projectId),
  ]);
  const milestone = toMilestoneView(core.updatedRow, countsById.get(core.updatedRow.id), true);
  return {
    milestone,
    proposalId: core.proposalId,
    proposalStatus: 'pending',
    reused: core.reused,
    milestoneBillingSummary,
  };
}

export const projectMilestoneRequestBillingProposal = defineCommand({
  name: 'projects.milestone.request_billing_proposal',
  input: zProjectMilestoneRequestBillingProposalInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: WRITERS,
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_milestone', [
      'billing_status',
      'billing_proposal_id',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_automation_proposal', [
      'org_id',
      'project_id',
      'milestone_id',
      'action_type',
      'title',
      'reason',
      'payload',
      'status',
      'tainted',
      'created_by',
      'created_at',
      'updated_at',
    ]),
  ],
  target: projectTarget,
  handler: async (ctx, input): Promise<ProjectMilestoneRequestBillingProposalResult> =>
    executeMilestoneRequestBillingProposal(ctx, input),
});

export const projectMilestoneLiveBillingStatus = defineQuery({
  name: 'projects.milestone.live_billing_status',
  input: zProjectMilestoneLiveBillingStatusInput,
  access: READERS,
  handler: async (ctx, input): Promise<ProjectMilestoneLiveBillingStatusResult> => {
    const userId = userOf(ctx.actor);
    const project = await loadProject(ctx.trx, ctx.orgId, input.projectId, false);
    assertCanManage(ctx, project, userId);

    const [signEnabled, financeEnabled] = await Promise.all([
      isModuleActive(ctx, 'sign'),
      isModuleActive(ctx, 'finance'),
    ]);

    let msQuery = ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select([
        'id',
        'acceptance_envelope_id',
        'finance_draft_id',
        'payment_intent_id',
        'invoice_ref',
        'billing_proposal_id',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id);

    if (input.milestoneIds && input.milestoneIds.length > 0) {
      msQuery = msQuery.where('id', 'in', [...new Set(input.milestoneIds)]);
    } else {
      msQuery = msQuery.where('status', '<>', 'archived');
    }

    const milestones = await msQuery.orderBy('sort_key', 'asc').orderBy('id', 'asc').limit(50).execute();
    if (milestones.length === 0) {
      return { projectId: project.id, signEnabled, financeEnabled, items: [] };
    }

    const milestoneIds = milestones.map((m) => m.id);
    const pendingProposals = await ctx.trx
      .selectFrom('ludy_projects.project_automation_proposal')
      .select(['id', 'milestone_id', 'payload', 'expires_at'])
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', project.id)
      .where('action_type', '=', 'create_milestone_invoice_draft')
      .where('status', '=', 'pending')
      .where('milestone_id', 'in', milestoneIds)
      .orderBy('created_at', 'desc')
      .execute();

    const nowMs = Date.now();
    const pendingByMilestone = new Map<string, { id: string; payload: Record<string, unknown> }>();
    for (const p of pendingProposals) {
      if (!p.milestone_id || pendingByMilestone.has(p.milestone_id)) continue;
      if (p.expires_at !== null && new Date(p.expires_at).getTime() <= nowMs) continue;
      pendingByMilestone.set(p.milestone_id, { id: p.id, payload: asRecord(p.payload) });
    }

    const signByEnvelopeId = new Map<
      string,
      { status: string; sealStatus: string | null; certificateCode: string | null }
    >();
    if (signEnabled) {
      const envelopeIds = [
        ...new Set(
          milestones
            .map((m) => m.acceptance_envelope_id)
            .filter((id): id is string => typeof id === 'string'),
        ),
      ];
      for (const envelopeId of envelopeIds) {
        try {
          const res = await ctx.query<SignEnvelopeLookupResult>('sign.envelope.get', { envelopeId });
          if (
            res.status === 'ok' &&
            res.value.envelope.sourceKind === 'project_acceptance' &&
            res.value.envelope.sourceId === project.id
          ) {
            signByEnvelopeId.set(envelopeId, {
              status: res.value.envelope.status,
              sealStatus: res.value.envelope.sealStatus ?? null,
              certificateCode: res.value.envelope.certificateCode ?? null,
            });
          }
        } catch {
          // Envelope deleted or inaccessible: degrade gracefully to null live fields.
        }
      }
    }

    const draftById = new Map<
      string,
      { state: string; total: string; invoiceNumber: string | null }
    >();
    const intentById = new Map<string, PaymentCollectionIntentView>();

    if (financeEnabled) {
      const draftIds = [
        ...new Set(
          milestones
            .map((m) => m.finance_draft_id)
            .filter((id): id is string => typeof id === 'string'),
        ),
      ];
      for (const draftId of draftIds) {
        try {
          const draftLookup = await ctx.query<FinanceDraftLookupResult>('finance.einvoice_draft.get', { draftId });
          if (draftLookup.status === 'ok') {
            const draft = draftLookup.value;
            draftById.set(draftId, {
              state: draft.state,
              total: draft.total,
              invoiceNumber: draft.issuedNumber ?? null,
            });
          }
        } catch {
          // Draft deleted or outside legal-entity scope: degrade gracefully.
        }
      }

      const wantedIntentIds = new Set(
        milestones
          .map((m) => m.payment_intent_id)
          .filter((id): id is string => typeof id === 'string'),
      );
      if (wantedIntentIds.size > 0) {
        const refCandidates = [
          ...new Set(
            milestones.flatMap((m) =>
              [m.finance_draft_id, m.invoice_ref].filter(
                (v): v is string => typeof v === 'string' && v.trim().length > 0 && v.trim().length <= 128,
              ),
            ),
          ),
        ].slice(0, 50);

        try {
          if (refCandidates.length > 0) {
            const intentsLookup = await ctx.query<PaymentCollectionIntentView[]>(
              'finance.payment_collection.list_intents',
              { referenceIds: refCandidates, limit: 100 },
            );
            if (intentsLookup.status === 'ok') {
              for (const intent of intentsLookup.value) {
                if (wantedIntentIds.has(intent.id)) {
                  intentById.set(intent.id, intent);
                }
              }
            }
          }
          if (intentById.size < wantedIntentIds.size) {
            const fallbackLookup = await ctx.query<PaymentCollectionIntentView[]>(
              'finance.payment_collection.list_intents',
              { limit: 100 },
            );
            if (fallbackLookup.status === 'ok') {
              for (const intent of fallbackLookup.value) {
                if (wantedIntentIds.has(intent.id)) {
                  intentById.set(intent.id, intent);
                }
              }
            }
          }
        } catch {
          // Legal entity restricted or collection list unavailable: degrade gracefully.
        }
      }
    }

    const items: ProjectMilestoneLiveBillingStatusItem[] = milestones.map((m) => {
      const sign = m.acceptance_envelope_id ? signByEnvelopeId.get(m.acceptance_envelope_id) : undefined;
      const draft = m.finance_draft_id ? draftById.get(m.finance_draft_id) : undefined;
      const intent = m.payment_intent_id ? intentById.get(m.payment_intent_id) : undefined;
      const pending = pendingByMilestone.get(m.id);
      return {
        milestoneId: m.id,
        acceptanceEnvelopeId: m.acceptance_envelope_id,
        signStatus: sign?.status ?? null,
        signSealStatus: sign?.sealStatus ?? null,
        signCertificateCode: sign?.certificateCode ?? null,
        financeDraftId: m.finance_draft_id,
        financeDraftState: draft?.state ?? null,
        financeDraftTotal: draft?.total ?? null,
        financeDraftInvoiceNumber: draft?.invoiceNumber ?? null,
        paymentIntentId: m.payment_intent_id,
        paymentIntentStatus: intent?.status ?? null,
        paymentIntentAmount: intent?.amount ?? null,
        paymentIntentPaidAmount: intent?.paidAmount ?? null,
        pendingProposalId: pending?.id ?? null,
        pendingProposalPayload: pending?.payload ?? null,
      };
    });

    return {
      projectId: project.id,
      signEnabled,
      financeEnabled,
      items,
    };
  },
});

export const projectMilestoneSyncCollectionFromEvent = defineCommand({
  name: 'projects.milestone.sync_collection_from_event',
  input: zProjectMilestoneSyncCollectionInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: 'system',
  writes: [
    tableWrite(TABLES, 'ludy_projects', 'project_milestone', [
      'collected_amount',
      'collected_at',
      'billing_status',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_channel', [
      'org_id',
      'project_id',
      'slug',
      'name',
      'description',
      'is_default',
      'archived_at',
      'created_by',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_thread', [
      'org_id',
      'project_id',
      'channel_id',
      'title',
      'status',
      'pinned',
      'linked_task_id',
      'created_by',
      'last_message_at',
      'message_count',
      'archived_at',
      'created_at',
      'updated_at',
    ]),
    tableWrite(TABLES, 'ludy_projects', 'project_comms_message', [
      'org_id',
      'id',
      'project_id',
      'thread_id',
      'author_user_id',
      'body',
      'mentions',
      'linked_task_id',
      'reactions',
      'edited_at',
      'deleted_at',
      'scheduled_for',
      'published_at',
      'created_at',
      'updated_at',
    ]),
    tableWrite(kernelManifest.tables, 'ludy_kernel', 'notification', [
      'org_id',
      'id',
      'user_id',
      'kind',
      'dedupe_key',
      'event_id',
      'subject_type',
      'subject_id',
      'detail',
      'created_at',
    ]),
  ],
  handler: async (ctx, input): Promise<ProjectMilestoneSyncCollectionResult> => {
    if (ctx.actor.type !== 'system') {
      throw new DomainError('FORBIDDEN', 403, 'Chỉ tác vụ hệ thống mới đồng bộ khoản thu cho cột mốc');
    }

    const milestone = (await ctx.trx
      .selectFrom('ludy_projects.project_milestone')
      .select(MILESTONE_SELECT_COLUMNS)
      .where('org_id', '=', ctx.orgId)
      .where('payment_intent_id', '=', input.intentId)
      .forUpdate()
      .executeTakeFirst()) as MilestoneRow | undefined;

    if (!milestone || milestone.status === 'archived') {
      return {
        matched: false,
        updated: false,
        deduplicated: false,
        projectId: null,
        milestoneId: null,
        billingStatus: null,
        collectedAmount: null,
        notified: 0,
      };
    }

    const projectRow = await ctx.trx
      .selectFrom('ludy_projects.project')
      .select(['id', 'owner_user_id', 'status', 'is_template'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', milestone.project_id)
      .forShare()
      .executeTakeFirst();

    if (!projectRow || projectRow.is_template || projectRow.status === 'archived') {
      return {
        matched: false,
        updated: false,
        deduplicated: false,
        projectId: null,
        milestoneId: null,
        billingStatus: null,
        collectedAmount: null,
        notified: 0,
      };
    }

    const deltaDec = money(input.amount);
    if (deltaDec.lessThanOrEqualTo(0) || input.currency !== milestone.billing_currency) {
      return {
        matched: true,
        updated: false,
        deduplicated: false,
        projectId: projectRow.id,
        milestoneId: milestone.id,
        billingStatus: milestone.billing_status,
        collectedAmount: formatMilestoneMoneyOutput(milestone.collected_amount),
        notified: 0,
      };
    }

    // Strictly idempotent per (org_id, milestone_id, event_id) under the FOR UPDATE milestone lock.
    const deterministicMessageId = deriveDeterministicUuidV5(
      MILESTONE_COLLECTION_SYNC_NAMESPACE,
      `${ctx.orgId}:${milestone.id}:${input.eventId}`,
    );
    const alreadySynced = await ctx.trx
      .selectFrom('ludy_projects.project_comms_message')
      .select('id')
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', deterministicMessageId)
      .executeTakeFirst();
    if (alreadySynced) {
      return {
        matched: true,
        updated: false,
        deduplicated: true,
        projectId: projectRow.id,
        milestoneId: milestone.id,
        billingStatus: milestone.billing_status,
        collectedAmount: formatMilestoneMoneyOutput(milestone.collected_amount),
        notified: 0,
      };
    }

    const prevCollectedDec =
      milestone.collected_amount !== null ? money(milestone.collected_amount) : money('0');
    const nextCollectedDec = prevCollectedDec
      .plus(deltaDec)
      .toDecimalPlaces(4, Decimal.ROUND_HALF_UP);
    const nextCollectedStr = nextCollectedDec.toFixed(4);

    const billedDec = milestone.billed_amount !== null ? money(milestone.billed_amount) : null;
    const billableDec = milestone.billable_amount !== null ? money(milestone.billable_amount) : null;
    const targetDec = billedDec !== null && billedDec.greaterThan(0) ? billedDec : billableDec;
    const nextBillingStatus: ProjectMilestoneBillingStatus =
      targetDec !== null && targetDec.greaterThan(0) && nextCollectedDec.greaterThanOrEqualTo(targetDec)
        ? 'collected'
        : 'partially_collected';

    const collectedAt = input.paidAt ? new Date(input.paidAt) : ctx.now;

    await ctx.trx
      .updateTable('ludy_projects.project_milestone')
      .set({
        collected_amount: nextCollectedStr,
        collected_at: collectedAt,
        billing_status: nextBillingStatus,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('project_id', '=', projectRow.id)
      .where('id', '=', milestone.id)
      .execute();

    const statusLabel = nextBillingStatus === 'collected' ? 'Đã thu đủ' : 'Đã thu một phần';
    // Keep exact monetary amounts out of shared team Comms to preserve manager-only financial redaction.
    const body = `Đã ghi nhận khoản thu mới cho cột mốc "${milestone.name}" (${statusLabel}).`;

    await postSystemCommsMessage(ctx, {
      projectId: projectRow.id,
      threadTitle: PROJECT_AUTOMATION_COMMS_THREAD_TITLE,
      body,
      linkedTaskId: null,
      deterministicMessageId,
    });

    let notified = 0;
    if (projectRow.owner_user_id) {
      notified = await notifyMembers(ctx, {
        kind: 'projects.automation_alert',
        users: [projectRow.owner_user_id],
        key: `projects:milestone_collection:${milestone.id}:${input.eventId}`,
        subject: { type: 'projects.project', id: projectRow.id },
        detail: {
          projectId: projectRow.id,
          milestoneId: milestone.id,
          paymentIntentId: input.intentId,
          billingStatus: nextBillingStatus,
          triggerEvent: 'finance.payment_collection.received',
        },
        eventId: input.eventId,
      });
    }

    ctx.audit({
      projectId: projectRow.id,
      milestoneId: milestone.id,
      paymentIntentId: input.intentId,
      eventId: input.eventId,
      previousBillingStatus: milestone.billing_status,
      billingStatus: nextBillingStatus,
      collectedAmount: nextCollectedStr,
      notified,
      name: auditValue(PROJECT_MILESTONE, 'name', milestone.name),
    });
    await ctx.emit('projects.milestone.billing_updated', {
      projectId: projectRow.id,
      milestoneId: milestone.id,
      billingStatus: nextBillingStatus,
      previousBillingStatus: milestone.billing_status,
    });

    return {
      matched: true,
      updated: true,
      deduplicated: false,
      projectId: projectRow.id,
      milestoneId: milestone.id,
      billingStatus: nextBillingStatus,
      collectedAmount: nextCollectedStr,
      notified,
    };
  },
});

export const projectMilestoneBridgeCommands = [
  projectMilestoneLinkAcceptanceEnvelope,
  projectMilestoneRequestBillingProposal,
  projectMilestoneSyncCollectionFromEvent,
];

export const projectMilestoneBridgeQueries = [
  projectMilestoneLiveBillingStatus,
];
