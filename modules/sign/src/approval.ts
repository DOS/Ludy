// SPDX-License-Identifier: AGPL-3.0-only
// eSign Slice 9a (#6346): Pre-send internal approval workflow commands, queries,
// and deterministic readiness brief source for Vy.
import { sql } from 'kysely';
import { z } from 'zod';
import {
  SIGN_MAX_APPROVERS,
  tableWrite,
  validateSignFieldLogicGraph,
  zId,
  zSignEnvelopeApprovalConfigureInput,
  zSignEnvelopeApprovalDecideInput,
  zSignEnvelopeApprovalListInput,
  zSignEnvelopeApprovalReopenInput,
  zSignEnvelopeApprovalRequestInput,
  zSignEnvelopeApprovalWithdrawInput,
  zSignTemplateApproversSetInput,
  type SignApprovalBriefCheckItem,
  type SignApprovalMode,
  type SignApprovalStatus,
  type SignApprovalStepRecord,
  type SignApprovalStepStatus,
  type SignEnvelopeApprovalStateResult,
  type SignTemplateApproverRecord,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { isSignAiStoppedOnTrx } from './ai.ts';
import { appendSigningEvent } from './events.ts';
import { assertCanAccessEnvelopeRow } from './hr-visibility.ts';
import { signManifest } from './manifest.ts';
import {
  assertCanAccessMeetingMinutesEnvelopeRow,
  assertCanActOnMeetingMinutesEnvelope,
} from './meeting-visibility.ts';
import {
  SIGN_APPROVAL_APPROVED_EVENT,
  SIGN_APPROVAL_CHANGES_REQUESTED_EVENT,
  SIGN_APPROVAL_REQUESTED_EVENT,
} from './notifications.ts';
import {
  SIGNING_EVENT_WRITE,
  SIGN_READERS,
  SIGN_WRITERS,
  actorLabelOfCtx,
  computeEnvelopeApprovalContentHash,
  evaluateEnvelopeApprovalThreshold,
  parseFieldCondition,
  parseFieldFormula,
  userIdOf,
  type SignCommandList,
  type SignQueryList,
} from './shared.ts';

const APPROVAL_BRIEF_TEXT_BUDGET_CHARS = 24_000;

export interface SignApprovalBriefSource {
  envelopeId: string;
  title: string;
  sourceKind: string;
  status: string;
  inspectStatus: string;
  approvalStatus: SignApprovalStatus;
  approvalMode: SignApprovalMode;
  approvalRound: number;
  approvalContentHash: string;
  currentContentHash: string;
  contentChangedSinceApproval: boolean;
  aiStopped: boolean;
  pageCount: number | null;
  documentCount: number;
  signerCount: number;
  fieldCount: number;
  depositConfigured: boolean;
  depositAmount: string | null;
  depositCurrency: string | null;
  deterministicChecks: SignApprovalBriefCheckItem[];
  pages: Array<{ docIndex: number; pageNumber: number; text: string }>;
}

const envelopeTarget = (input: { envelopeId: string }) => ({ type: 'sign.envelope', id: input.envelopeId });
const templateTarget = (input: { templateId: string }) => ({ type: 'sign.template', id: input.templateId });

function normalizeApproverList(
  approvers: ReadonlyArray<{ userId: string; stepOrder: number }>,
  mode: SignApprovalMode,
): Array<{ userId: string; stepOrder: number }> {
  if (approvers.length > SIGN_MAX_APPROVERS) {
    throw new DomainError(
      'SIGN_APPROVAL_MAX_STEPS',
      422,
      `At most ${SIGN_MAX_APPROVERS} pre-send approvers can be configured`,
    );
  }
  const seenUsers = new Set<string>();
  const seenOrders = new Set<number>();
  for (const item of approvers) {
    if (seenUsers.has(item.userId)) {
      throw new DomainError('SIGN_APPROVAL_DUPLICATE_APPROVER', 422, 'Duplicate approver userId');
    }
    seenUsers.add(item.userId);
    if (mode === 'sequential') {
      if (seenOrders.has(item.stepOrder)) {
        throw new DomainError(
          'SIGN_APPROVAL_DUPLICATE_ORDER',
          422,
          'Sequential approval requires unique stepOrder per approver',
        );
      }
      seenOrders.add(item.stepOrder);
    }
  }
  return [...approvers].sort((a, b) => a.stepOrder - b.stepOrder || a.userId.localeCompare(b.userId));
}

export async function resolveMemberDisplayMap(
  trx: CommandContext['trx'] | QueryContext['trx'],
  userIds: readonly string[],
): Promise<Map<string, string>> {
  const unique = Array.from(new Set(userIds));
  if (unique.length === 0) return new Map();
  const { rows } = await sql<{ user_id: string; email: string | null; display_name: string | null }>`
    SELECT user_id, email, display_name FROM ludy_kernel.member_profiles(${unique}::uuid[])
  `.execute(trx);
  const map = new Map<string, string>();
  for (const r of rows) {
    const label = r.display_name?.trim() || r.email?.trim() || r.user_id;
    map.set(r.user_id, label);
  }
  return map;
}

async function validateApproverUsers(
  trx: CommandContext['trx'],
  orgId: string,
  approvers: ReadonlyArray<{ userId: string }>,
  envelopeScope: { sourceKind: string; sourceId: string | null; createdBy: string },
  requesterUserId?: string,
): Promise<void> {
  if (approvers.length === 0) return;
  const userIds = approvers.map((a) => a.userId);
  if (requesterUserId && userIds.includes(requesterUserId)) {
    throw new DomainError(
      'SIGN_APPROVAL_SELF_FORBIDDEN',
      422,
      'Envelope requester cannot be an internal approver on the same envelope',
    );
  }

  const { rows: memberRows } = await sql<{ user_id: string; role: string }>`
    SELECT user_id, role
    FROM ludy_sign.active_member_roles_for_users(${orgId}::uuid, ${userIds}::uuid[])
  `.execute(trx);
  const roleByUid = new Map(memberRows.map((m) => [m.user_id, m.role]));

  for (const uid of userIds) {
    const role = roleByUid.get(uid);
    if (!role) {
      throw new DomainError(
        'SIGN_APPROVAL_INVALID_APPROVER',
        422,
        'Every pre-send approver must be an active non-viewer organization member',
      );
    }
    if (
      envelopeScope.sourceKind === 'hr_contract' &&
      role !== 'owner' &&
      role !== 'admin' &&
      uid !== envelopeScope.createdBy
    ) {
      throw new DomainError(
        'SIGN_APPROVAL_INVALID_APPROVER',
        422,
        'HR contract approvers must be organization owners or admins',
      );
    }
    if (envelopeScope.sourceKind === 'meeting_minutes') {
      const { rows } = await sql<{ allowed: boolean }>`
        SELECT ludy_sign.is_meeting_minutes_reader_for_user(
          ${orgId}::uuid,
          ${envelopeScope.sourceId}::uuid,
          ${uid}::uuid
        ) AS allowed
      `.execute(trx);
      if (!rows[0]?.allowed) {
        throw new DomainError(
          'SIGN_APPROVAL_INVALID_APPROVER',
          422,
          'Meeting-minutes approvers must have access to read the source meeting minutes',
        );
      }
    }
  }
}

export async function listEnvelopeApprovalStepsWithNames(
  trx: CommandContext['trx'] | QueryContext['trx'],
  orgId: string,
  envelopeId: string,
): Promise<SignApprovalStepRecord[]> {
  const stepRows = await trx
    .selectFrom('ludy_sign.envelope_approval_step')
    .select([
      'id',
      'round',
      'step_order',
      'approver_user_id',
      'status',
      'decision_note',
      'decided_at',
      'decided_by',
      'created_at',
      'updated_at',
    ])
    .where('org_id', '=', orgId)
    .where('envelope_id', '=', envelopeId)
    .orderBy('round', 'asc')
    .orderBy('step_order', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();

  const userIds: string[] = [];
  for (const st of stepRows) {
    userIds.push(st.approver_user_id);
    if (st.decided_by) userIds.push(st.decided_by);
  }
  const names = await resolveMemberDisplayMap(trx, userIds);

  return stepRows.map((st) => ({
    id: st.id,
    round: st.round,
    stepOrder: st.step_order,
    approverUserId: st.approver_user_id,
    approverName: names.get(st.approver_user_id) ?? st.approver_user_id,
    status: st.status as SignApprovalStepStatus,
    decisionNote: st.decision_note,
    decidedAt: st.decided_at ? new Date(st.decided_at).toISOString() : null,
    decidedBy: st.decided_by,
    decidedByName: st.decided_by ? (names.get(st.decided_by) ?? st.decided_by) : null,
    createdAt: new Date(st.created_at).toISOString(),
    updatedAt: new Date(st.updated_at).toISOString(),
  }));
}

export async function buildApprovalStateResult(
  trx: CommandContext['trx'] | QueryContext['trx'],
  orgId: string,
  env: {
    id: string;
    approval_mode: SignApprovalMode;
    approval_status: SignApprovalStatus;
    approval_round: number;
    approval_content_hash: string | null;
    approval_requested_at: Date | string | null;
    approval_requested_by: string | null;
    approval_decided_at: Date | string | null;
    version: number;
  },
): Promise<SignEnvelopeApprovalStateResult> {
  const mappedSteps = await listEnvelopeApprovalStepsWithNames(trx, orgId, env.id);

  const configuredApprovers: SignApprovalStepRecord[] = [];
  const stepsByRound = new Map<number, SignApprovalStepRecord[]>();
  for (const step of mappedSteps) {
    if (step.round === 0) {
      configuredApprovers.push(step);
      continue;
    }
    const existing = stepsByRound.get(step.round);
    if (existing) existing.push(step);
    else stepsByRound.set(step.round, [step]);
  }
  const currentRoundSteps = env.approval_round > 0 ? (stepsByRound.get(env.approval_round) ?? []) : [];
  const rounds = Array.from(stepsByRound.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([round, steps]) => ({ round, steps }));

  let contentChangedSinceApproval = false;
  let precomputedLiveHash: string | undefined;
  if (env.approval_content_hash) {
    precomputedLiveHash = await computeEnvelopeApprovalContentHash(trx, orgId, env.id);
    contentChangedSinceApproval = precomputedLiveHash !== env.approval_content_hash;
  }

  const thresholdEval = await evaluateEnvelopeApprovalThreshold(
    trx,
    orgId,
    {
      id: env.id,
      approval_status: env.approval_status,
      approval_round: env.approval_round,
      approval_content_hash: env.approval_content_hash,
    },
    precomputedLiveHash,
  );

  return {
    envelopeId: env.id,
    approvalMode: env.approval_mode,
    approvalStatus: env.approval_status,
    approvalRound: env.approval_round,
    approvalContentHash: env.approval_content_hash,
    approvalRequestedAt: env.approval_requested_at
      ? new Date(env.approval_requested_at).toISOString()
      : null,
    approvalRequestedBy: env.approval_requested_by,
    approvalDecidedAt: env.approval_decided_at
      ? new Date(env.approval_decided_at).toISOString()
      : null,
    contentChangedSinceApproval,
    thresholdRequired: thresholdEval.thresholdRequired,
    thresholdVnd: thresholdEval.thresholdVnd,
    contractValueVnd: thresholdEval.contractValueVnd,
    ownerAdminApproved: thresholdEval.ownerAdminApproved,
    configuredApprovers,
    currentRoundSteps,
    rounds,
    version: env.version,
  };
}

function assertCreatorOwnerOrAdmin(
  ctx: Pick<CommandContext, 'role'>,
  row: { created_by: string },
  userId: string,
  message: string,
): void {
  if (row.created_by !== userId && ctx.role !== 'owner' && ctx.role !== 'admin') {
    throw new DomainError('SIGN_FORBIDDEN', 403, message);
  }
}

function rethrowApprovalGuardError(err: unknown): never {
  if (err && typeof err === 'object' && 'code' in err && (err as { code?: unknown }).code === '42501') {
    const msg = String((err as { message?: unknown }).message ?? '');
    if (msg.includes('SIGN_APPROVAL_SELF_FORBIDDEN')) {
      throw new DomainError('SIGN_APPROVAL_SELF_FORBIDDEN', 422, 'Requester cannot approve their own envelope');
    }
    if (msg.includes('ENVELOPE_APPROVAL_LOCKED')) {
      throw new DomainError(
        'ENVELOPE_APPROVAL_LOCKED',
        409,
        'Draft envelope is locked while internal approval is pending or approved',
      );
    }
  }
  throw err;
}

const templateApproversSet = defineCommand({
  name: 'sign.template.approvers_set',
  input: zSignTemplateApproversSetInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: templateTarget,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'template', ['approval_mode', 'version', 'updated_at']),
    tableWrite(signManifest.tables, 'ludy_sign', 'template_approver', [
      'org_id',
      'template_id',
      'step_order',
      'approver_user_id',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const tpl = await ctx.trx
      .selectFrom('ludy_sign.template')
      .select(['id', 'status', 'version', 'created_by'])
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.templateId)
      .forUpdate()
      .executeTakeFirst();
    if (!tpl) throw new DomainError('SIGN_TEMPLATE_NOT_FOUND', 404, 'Template not found');
    if (tpl.status === 'archived') {
      throw new DomainError('SIGN_TEMPLATE_ARCHIVED', 409, 'Archived templates cannot be modified');
    }

    const normalized = normalizeApproverList(input.approvers, input.approvalMode);
    if (normalized.length > 0) {
      const uidList = normalized.map((a) => a.userId);
      const members = await ctx.trx
        .selectFrom('ludy_kernel.tenant_member')
        .select(['user_id'])
        .where('org_id', '=', ctx.orgId)
        .where('user_id', 'in', uidList)
        .where('role', 'in', ['owner', 'admin', 'member'])
        .execute();
      const validSet = new Set(members.map((m) => m.user_id));
      if (uidList.some((id) => !validSet.has(id))) {
        throw new DomainError(
          'SIGN_APPROVAL_INVALID_APPROVER',
          422,
          'Every template approver must be an active non-viewer organization member',
        );
      }
    }

    const nextVersion = tpl.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.template')
      .set({
        approval_mode: input.approvalMode,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', tpl.id)
      .execute();

    await ctx.trx
      .deleteFrom('ludy_sign.template_approver')
      .where('org_id', '=', ctx.orgId)
      .where('template_id', '=', tpl.id)
      .execute();

    let approvers: SignTemplateApproverRecord[] = [];
    if (normalized.length > 0) {
      const inserted = await ctx.trx
        .insertInto('ludy_sign.template_approver')
        .values(
          normalized.map((a) => ({
            org_id: ctx.orgId,
            template_id: tpl.id,
            step_order: a.stepOrder,
            approver_user_id: a.userId,
            created_at: ctx.now,
            updated_at: ctx.now,
          })),
        )
        .returning(['id', 'step_order', 'approver_user_id'])
        .execute();

      const names = await resolveMemberDisplayMap(
        ctx.trx,
        inserted.map((r) => r.approver_user_id),
      );
      approvers = inserted.map((r) => ({
        id: r.id,
        stepOrder: r.step_order,
        approverUserId: r.approver_user_id,
        approverName: names.get(r.approver_user_id) ?? r.approver_user_id,
      }));
    }

    ctx.audit({ templateId: tpl.id, actorUserId: userId, approvalMode: input.approvalMode, count: approvers.length });
    return {
      templateId: tpl.id,
      approvalMode: input.approvalMode,
      approvers,
      version: nextVersion,
    };
  },
});

const envelopeApprovalConfigure = defineCommand({
  name: 'sign.envelope.approval.configure',
  input: zSignEnvelopeApprovalConfigureInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: envelopeTarget,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', ['approval_mode', 'version', 'updated_at']),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_approval_step', [
      'org_id',
      'envelope_id',
      'round',
      'step_order',
      'approver_user_id',
      'status',
      'created_at',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    assertCanAccessEnvelopeRow(ctx, row);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, row);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);
    assertCreatorOwnerOrAdmin(
      ctx,
      row,
      userId,
      'Only the envelope creator, owner, or admin can configure pre-send approvers',
    );
    if (row.status !== 'draft') {
      throw new DomainError('SIGN_ENVELOPE_NOT_DRAFT', 409, 'Pre-send approvers can only be configured on a draft envelope');
    }
    if (row.approval_status === 'pending' || row.approval_status === 'approved') {
      throw new DomainError(
        'ENVELOPE_APPROVAL_LOCKED',
        409,
        'Pre-send approvers cannot be changed while approval is pending or approved',
      );
    }

    const normalized = normalizeApproverList(input.approvers, input.approvalMode);
    await validateApproverUsers(ctx.trx, ctx.orgId, normalized, {
      sourceKind: row.source_kind,
      sourceId: row.source_id,
      createdBy: row.created_by,
    });

    const nextVersion = row.version + 1;
    try {
      await ctx.trx
        .updateTable('ludy_sign.envelope')
        .set({
          approval_mode: input.approvalMode,
          version: nextVersion,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();

      await ctx.trx
        .deleteFrom('ludy_sign.envelope_approval_step')
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('round', '=', 0)
        .execute();

      if (normalized.length > 0) {
        await ctx.trx
          .insertInto('ludy_sign.envelope_approval_step')
          .values(
            normalized.map((a) => ({
              org_id: ctx.orgId,
              envelope_id: row.id,
              round: 0,
              step_order: a.stepOrder,
              approver_user_id: a.userId,
              status: 'configured' as const,
              created_at: ctx.now,
              updated_at: ctx.now,
            })),
          )
          .execute();
      }
    } catch (err) {
      rethrowApprovalGuardError(err);
    }

    ctx.audit({ envelopeId: row.id, approvalMode: input.approvalMode, count: normalized.length });
    return buildApprovalStateResult(ctx.trx, ctx.orgId, {
      ...row,
      approval_mode: input.approvalMode,
      version: nextVersion,
    });
  },
});

const envelopeApprovalRequest = defineCommand({
  name: 'sign.envelope.approval.request',
  input: zSignEnvelopeApprovalRequestInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: envelopeTarget,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'approval_mode',
      'approval_status',
      'approval_round',
      'approval_content_hash',
      'approval_requested_at',
      'approval_requested_by',
      'approval_decided_at',
      'version',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_approval_step', [
      'org_id',
      'envelope_id',
      'round',
      'step_order',
      'approver_user_id',
      'status',
      'created_at',
      'updated_at',
    ]),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    assertCanAccessEnvelopeRow(ctx, row);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, row);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);
    assertCreatorOwnerOrAdmin(
      ctx,
      row,
      userId,
      'Only the envelope creator, owner, or admin can request pre-send approval',
    );
    if (row.status !== 'draft') {
      throw new DomainError('SIGN_ENVELOPE_NOT_DRAFT', 409, 'Approval can only be requested on a draft envelope');
    }
    if (row.approval_status === 'pending' || row.approval_status === 'approved') {
      throw new DomainError(
        'ENVELOPE_APPROVAL_LOCKED',
        409,
        'Envelope already has a pending or completed approval',
      );
    }
    if (row.pending_merge_values_json !== null) {
      throw new DomainError(
        'SIGN_MERGE_REVIEW_REQUIRED',
        409,
        'Merged Word document must finish rendering before requesting internal approval',
      );
    }
    if (row.inspect_status !== 'passed' || row.page_count === null) {
      throw new DomainError(
        'SIGN_DOCUMENT_NOT_INSPECTED',
        409,
        'Document must pass PDF inspection before requesting internal approval',
      );
    }

    const docRows = await ctx.trx
      .selectFrom('ludy_sign.envelope_document')
      .select(['id', 'inspect_status', 'page_count'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .forShare()
      .execute();
    if (docRows.some((d) => d.inspect_status !== 'passed' || d.page_count === null)) {
      throw new DomainError(
        'SIGN_DOCUMENT_NOT_INSPECTED',
        409,
        'All packet documents must pass PDF inspection before requesting internal approval',
      );
    }

    const signers = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'routing_order', 'signer_role'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .forShare()
      .execute();
    const activeSigners = signers.filter((s) => s.signer_role !== 'cc');
    if (activeSigners.length === 0) {
      throw new DomainError(
        'SIGN_NO_SIGNERS',
        409,
        'Envelope requires at least one signer or approver before requesting internal approval',
      );
    }

    const fields = await ctx.trx
      .selectFrom('ludy_sign.field')
      .select(['id', 'signer_id', 'field_key', 'field_type', 'condition_json', 'formula_json'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .forShare()
      .execute();
    const sigCount = new Map<string, number>();
    for (const f of fields) {
      if (f.field_type === 'signature' || f.field_type === 'stamp') {
        sigCount.set(f.signer_id, (sigCount.get(f.signer_id) ?? 0) + 1);
      }
    }
    for (const s of activeSigners) {
      if (s.signer_role === 'signer' && (sigCount.get(s.id) ?? 0) < 1) {
        throw new DomainError(
          'SIGN_SIGNATURE_FIELD_REQUIRED',
          409,
          `Signer ${s.id} requires at least one signature or stamp field`,
        );
      }
    }
    if (
      fields.some(
        (f) =>
          Boolean(f.field_key) ||
          f.field_type === 'formula' ||
          f.condition_json !== null ||
          f.formula_json !== null,
      )
    ) {
      const orderBySigner = new Map(signers.map((s) => [s.id, s.routing_order]));
      const logicCheck = validateSignFieldLogicGraph(
        fields.map((f) => ({
          id: f.id,
          fieldKey: f.field_key ?? null,
          fieldType: f.field_type,
          ownerId: f.signer_id,
          routingOrder: orderBySigner.get(f.signer_id) ?? 1,
          condition: parseFieldCondition(f.condition_json),
          formula: parseFieldFormula(f.formula_json),
        })),
        { routingMode: row.routing_mode },
      );
      if (!logicCheck.ok) {
        throw new DomainError(
          'SIGN_INVALID_FIELD',
          422,
          logicCheck.errors[0] ?? 'Invalid conditional or formula field logic',
        );
      }
    }

    const effectiveMode = input.approvalMode ?? row.approval_mode;
    let sourceApprovers: Array<{ userId: string; stepOrder: number }> = [];
    if (input.approvers && input.approvers.length > 0) {
      sourceApprovers = input.approvers;
    } else {
      const round0 = await ctx.trx
        .selectFrom('ludy_sign.envelope_approval_step')
        .select(['approver_user_id', 'step_order'])
        .where('org_id', '=', ctx.orgId)
        .where('envelope_id', '=', row.id)
        .where('round', '=', 0)
        .where('status', '=', 'configured')
        .orderBy('step_order', 'asc')
        .execute();
      if (round0.length > 0) {
        sourceApprovers = round0.map((s) => ({ userId: s.approver_user_id, stepOrder: s.step_order }));
      } else if (row.approval_round > 0) {
        const prevRound = await ctx.trx
          .selectFrom('ludy_sign.envelope_approval_step')
          .select(['approver_user_id', 'step_order'])
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', row.id)
          .where('round', '=', row.approval_round)
          .orderBy('step_order', 'asc')
          .execute();
        sourceApprovers = prevRound.map((s) => ({
          userId: s.approver_user_id,
          stepOrder: s.step_order,
        }));
      }
    }

    if (sourceApprovers.length === 0) {
      throw new DomainError(
        'SIGN_APPROVAL_APPROVERS_REQUIRED',
        422,
        'Configure at least one internal approver before requesting approval',
      );
    }

    const normalized = normalizeApproverList(sourceApprovers, effectiveMode);
    await validateApproverUsers(
      ctx.trx,
      ctx.orgId,
      normalized,
      { sourceKind: row.source_kind, sourceId: row.source_id, createdBy: row.created_by },
      userId,
    );

    const nextRound = row.approval_round + 1;
    const contentHash = await computeEnvelopeApprovalContentHash(ctx.trx, ctx.orgId, row.id);
    const nextVersion = row.version + 1;
    const firstOrder = normalized[0]!.stepOrder;
    const notifyUserIds: string[] = [];

    try {
      if (input.approvers && input.approvers.length > 0) {
        await ctx.trx
          .deleteFrom('ludy_sign.envelope_approval_step')
          .where('org_id', '=', ctx.orgId)
          .where('envelope_id', '=', row.id)
          .where('round', '=', 0)
          .execute();
        await ctx.trx
          .insertInto('ludy_sign.envelope_approval_step')
          .values(
            normalized.map((a) => ({
              org_id: ctx.orgId,
              envelope_id: row.id,
              round: 0,
              step_order: a.stepOrder,
              approver_user_id: a.userId,
              status: 'configured' as const,
              created_at: ctx.now,
              updated_at: ctx.now,
            })),
          )
          .execute();
      }

      await ctx.trx
        .insertInto('ludy_sign.envelope_approval_step')
        .values(
          normalized.map((a) => {
            const isPending = effectiveMode !== 'sequential' || a.stepOrder === firstOrder;
            if (isPending) notifyUserIds.push(a.userId);
            return {
              org_id: ctx.orgId,
              envelope_id: row.id,
              round: nextRound,
              step_order: a.stepOrder,
              approver_user_id: a.userId,
              status: isPending ? ('pending' as const) : ('waiting' as const),
              created_at: ctx.now,
              updated_at: ctx.now,
            };
          }),
        )
        .execute();

      await ctx.trx
        .updateTable('ludy_sign.envelope')
        .set({
          approval_mode: effectiveMode,
          approval_status: 'pending',
          approval_round: nextRound,
          approval_content_hash: contentHash,
          approval_requested_at: ctx.now,
          approval_requested_by: userId,
          approval_decided_at: null,
          version: nextVersion,
          updated_at: ctx.now,
        })
        .where('org_id', '=', ctx.orgId)
        .where('id', '=', row.id)
        .execute();
    } catch (err) {
      rethrowApprovalGuardError(err);
    }

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'approval_requested',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOfCtx(ctx),
      documentSha256: row.source_sha256,
      payloadJson: {
        round: nextRound,
        mode: effectiveMode,
        stepCount: normalized.length,
      },
      occurredAt: ctx.now,
    });

    await ctx.emit(SIGN_APPROVAL_REQUESTED_EVENT, {
      envelopeId: row.id,
      round: nextRound,
      userIds: notifyUserIds,
    });

    ctx.audit({ envelopeId: row.id, round: nextRound, mode: effectiveMode, stepCount: normalized.length });
    return buildApprovalStateResult(ctx.trx, ctx.orgId, {
      id: row.id,
      approval_mode: effectiveMode,
      approval_status: 'pending',
      approval_round: nextRound,
      approval_content_hash: contentHash,
      approval_requested_at: ctx.now,
      approval_requested_by: userId,
      approval_decided_at: null,
      version: nextVersion,
    });
  },
});

const envelopeApprovalDecide = defineCommand({
  name: 'sign.envelope.approval.decide',
  input: zSignEnvelopeApprovalDecideInput,
  risk: 'R2',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: envelopeTarget,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'approval_status',
      'approval_decided_at',
      'version',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_approval_step', [
      'status',
      'decision_note',
      'decided_at',
      'decided_by',
      'updated_at',
    ]),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    assertCanAccessEnvelopeRow(ctx, row);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, row);

    if (row.status !== 'draft' || row.approval_status !== 'pending' || row.approval_round < 1) {
      throw new DomainError(
        'SIGN_APPROVAL_NOT_PENDING',
        409,
        'Envelope is not currently awaiting internal approval',
      );
    }
    if (input.expectedRound !== undefined && row.approval_round !== input.expectedRound) {
      throw new DomainError(
        'SIGN_APPROVAL_STALE',
        409,
        'Approval round changed; reload the envelope before deciding',
      );
    }
    if (row.approval_requested_by === userId) {
      throw new DomainError(
        'SIGN_APPROVAL_SELF_FORBIDDEN',
        403,
        'Requester cannot decide their own internal approval request',
      );
    }

    const roundSteps = await ctx.trx
      .selectFrom('ludy_sign.envelope_approval_step')
      .select(['id', 'step_order', 'approver_user_id', 'status'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('round', '=', row.approval_round)
      .orderBy('step_order', 'asc')
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .forUpdate()
      .execute();

    const myStep = roundSteps.find(
      (s) => s.approver_user_id === userId && s.status === 'pending' && (!input.stepId || s.id === input.stepId),
    );
    if (!myStep) {
      if (input.stepId && roundSteps.some((s) => s.id === input.stepId)) {
        throw new DomainError('SIGN_APPROVAL_STALE', 409, 'Approval step is no longer pending');
      }
      throw new DomainError('SIGN_FORBIDDEN', 403, 'No pending approval step is assigned to you');
    }

    const cleanNote = input.note ? input.note.trim() : '';
    if (input.decision === 'request_changes' && cleanNote.length === 0) {
      throw new DomainError(
        'SIGN_APPROVAL_NOTE_REQUIRED',
        422,
        'A note is required when requesting changes before sending',
      );
    }

    const nextVersion = row.version + 1;
    let nextApprovalStatus: SignApprovalStatus = row.approval_status;
    let nextDecidedAt: Date | null = row.approval_decided_at ? new Date(row.approval_decided_at) : null;

    try {
      if (input.decision === 'request_changes') {
        await ctx.trx
          .updateTable('ludy_sign.envelope_approval_step')
          .set({
            status: 'changes_requested',
            decision_note: cleanNote,
            decided_at: ctx.now,
            decided_by: userId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', myStep.id)
          .execute();

        const openOthers = roundSteps
          .filter((s) => s.id !== myStep.id && (s.status === 'waiting' || s.status === 'pending'))
          .map((s) => s.id);
        if (openOthers.length > 0) {
          await ctx.trx
            .updateTable('ludy_sign.envelope_approval_step')
            .set({ status: 'skipped', updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', 'in', openOthers)
            .execute();
        }

        nextApprovalStatus = 'changes_requested';
        nextDecidedAt = ctx.now;
        await ctx.trx
          .updateTable('ludy_sign.envelope')
          .set({
            approval_status: 'changes_requested',
            approval_decided_at: ctx.now,
            version: nextVersion,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', row.id)
          .execute();

        await appendSigningEvent(ctx.trx, {
          orgId: ctx.orgId,
          envelopeId: row.id,
          eventType: 'approval_changes_requested',
          actorType: 'user',
          actorId: userId,
          actorLabel: actorLabelOfCtx(ctx),
          documentSha256: row.source_sha256,
          payloadJson: {
            round: row.approval_round,
            stepOrder: myStep.step_order,
            noteLength: cleanNote.length,
          },
          occurredAt: ctx.now,
        });

        const notifyTarget = row.approval_requested_by ?? row.created_by;
        await ctx.emit(SIGN_APPROVAL_CHANGES_REQUESTED_EVENT, {
          envelopeId: row.id,
          round: row.approval_round,
          userIds: [notifyTarget],
        });
      } else {
        await ctx.trx
          .updateTable('ludy_sign.envelope_approval_step')
          .set({
            status: 'approved',
            decision_note: cleanNote.length > 0 ? cleanNote : null,
            decided_at: ctx.now,
            decided_by: userId,
            updated_at: ctx.now,
          })
          .where('org_id', '=', ctx.orgId)
          .where('id', '=', myStep.id)
          .execute();

        await appendSigningEvent(ctx.trx, {
          orgId: ctx.orgId,
          envelopeId: row.id,
          eventType: 'approval_step_approved',
          actorType: 'user',
          actorId: userId,
          actorLabel: actorLabelOfCtx(ctx),
          documentSha256: row.source_sha256,
          payloadJson: {
            round: row.approval_round,
            stepOrder: myStep.step_order,
          },
          occurredAt: ctx.now,
        });

        let completedRound = false;
        let nextPendingApproverId: string | null = null;

        if (row.approval_mode === 'any') {
          const openOthers = roundSteps
            .filter((s) => s.id !== myStep.id && (s.status === 'waiting' || s.status === 'pending'))
            .map((s) => s.id);
          if (openOthers.length > 0) {
            await ctx.trx
              .updateTable('ludy_sign.envelope_approval_step')
              .set({ status: 'skipped', updated_at: ctx.now })
              .where('org_id', '=', ctx.orgId)
              .where('id', 'in', openOthers)
              .execute();
          }
          completedRound = true;
        } else if (row.approval_mode === 'all') {
          const remaining = roundSteps.some(
            (s) => s.id !== myStep.id && (s.status === 'waiting' || s.status === 'pending'),
          );
          completedRound = !remaining;
        } else {
          // sequential
          const nextStep = roundSteps.find(
            (s) => s.id !== myStep.id && s.status === 'waiting' && s.step_order > myStep.step_order,
          );
          if (nextStep) {
            await ctx.trx
              .updateTable('ludy_sign.envelope_approval_step')
              .set({ status: 'pending', updated_at: ctx.now })
              .where('org_id', '=', ctx.orgId)
              .where('id', '=', nextStep.id)
              .execute();
            nextPendingApproverId = nextStep.approver_user_id;
          } else {
            const anyOpen = roundSteps.some(
              (s) => s.id !== myStep.id && (s.status === 'waiting' || s.status === 'pending'),
            );
            completedRound = !anyOpen;
          }
        }

        if (completedRound) {
          nextApprovalStatus = 'approved';
          nextDecidedAt = ctx.now;
          await ctx.trx
            .updateTable('ludy_sign.envelope')
            .set({
              approval_status: 'approved',
              approval_decided_at: ctx.now,
              version: nextVersion,
              updated_at: ctx.now,
            })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', row.id)
            .execute();

          await appendSigningEvent(ctx.trx, {
            orgId: ctx.orgId,
            envelopeId: row.id,
            eventType: 'approval_approved',
            actorType: 'user',
            actorId: userId,
            actorLabel: actorLabelOfCtx(ctx),
            documentSha256: row.source_sha256,
            payloadJson: {
              round: row.approval_round,
              mode: row.approval_mode,
            },
            occurredAt: ctx.now,
          });

          const notifyTarget = row.approval_requested_by ?? row.created_by;
          await ctx.emit(SIGN_APPROVAL_APPROVED_EVENT, {
            envelopeId: row.id,
            round: row.approval_round,
            userIds: [notifyTarget],
          });
        } else {
          await ctx.trx
            .updateTable('ludy_sign.envelope')
            .set({ version: nextVersion, updated_at: ctx.now })
            .where('org_id', '=', ctx.orgId)
            .where('id', '=', row.id)
            .execute();

          if (nextPendingApproverId) {
            await ctx.emit(SIGN_APPROVAL_REQUESTED_EVENT, {
              envelopeId: row.id,
              round: row.approval_round,
              userIds: [nextPendingApproverId],
            });
          }
        }
      }
    } catch (err) {
      rethrowApprovalGuardError(err);
    }

    ctx.audit({
      envelopeId: row.id,
      round: row.approval_round,
      decision: input.decision,
      approvalStatus: nextApprovalStatus,
    });
    return buildApprovalStateResult(ctx.trx, ctx.orgId, {
      ...row,
      approval_status: nextApprovalStatus,
      approval_decided_at: nextDecidedAt,
      version: nextVersion,
    });
  },
});

const envelopeApprovalWithdraw = defineCommand({
  name: 'sign.envelope.approval.withdraw',
  input: zSignEnvelopeApprovalWithdrawInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: envelopeTarget,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'approval_status',
      'approval_content_hash',
      'approval_decided_at',
      'version',
      'updated_at',
    ]),
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_approval_step', ['status', 'updated_at']),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    assertCanAccessEnvelopeRow(ctx, row);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, row);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);
    assertCreatorOwnerOrAdmin(
      ctx,
      row,
      userId,
      'Only the envelope creator, owner, or admin can withdraw an approval request',
    );
    if (row.status !== 'draft' || row.approval_status !== 'pending') {
      throw new DomainError(
        'SIGN_APPROVAL_NOT_PENDING',
        409,
        'Only a pending internal approval request on a draft can be withdrawn',
      );
    }

    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.envelope_approval_step')
      .set({ status: 'withdrawn', updated_at: ctx.now })
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', row.id)
      .where('round', '=', row.approval_round)
      .where('status', 'in', ['waiting', 'pending'])
      .execute();

    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({
        approval_status: 'none',
        approval_content_hash: null,
        approval_decided_at: ctx.now,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'approval_withdrawn',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOfCtx(ctx),
      documentSha256: row.source_sha256,
      payloadJson: { round: row.approval_round },
      occurredAt: ctx.now,
    });

    ctx.audit({ envelopeId: row.id, round: row.approval_round });
    return buildApprovalStateResult(ctx.trx, ctx.orgId, {
      ...row,
      approval_status: 'none',
      approval_content_hash: null,
      approval_decided_at: ctx.now,
      version: nextVersion,
    });
  },
});

const envelopeApprovalReopen = defineCommand({
  name: 'sign.envelope.approval.reopen',
  input: zSignEnvelopeApprovalReopenInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: SIGN_WRITERS,
  target: envelopeTarget,
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope', [
      'approval_status',
      'approval_content_hash',
      'approval_decided_at',
      'version',
      'updated_at',
    ]),
    SIGNING_EVENT_WRITE,
  ],
  handler: async (ctx, input) => {
    const userId = userIdOf(ctx);
    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .forUpdate()
      .executeTakeFirst();
    if (!row) throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    assertCanAccessEnvelopeRow(ctx, row);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, row);
    assertCanActOnMeetingMinutesEnvelope(ctx, row, userId);
    assertCreatorOwnerOrAdmin(
      ctx,
      row,
      userId,
      'Only the envelope creator, owner, or admin can reopen an approved draft',
    );
    if (row.status !== 'draft' || row.approval_status !== 'approved') {
      throw new DomainError(
        'SIGN_APPROVAL_NOT_APPROVED',
        409,
        'Only an approved draft envelope can be reopened for editing',
      );
    }

    const nextVersion = row.version + 1;
    await ctx.trx
      .updateTable('ludy_sign.envelope')
      .set({
        approval_status: 'none',
        approval_content_hash: null,
        approval_decided_at: null,
        version: nextVersion,
        updated_at: ctx.now,
      })
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', row.id)
      .execute();

    await appendSigningEvent(ctx.trx, {
      orgId: ctx.orgId,
      envelopeId: row.id,
      eventType: 'approval_reopened',
      actorType: 'user',
      actorId: userId,
      actorLabel: actorLabelOfCtx(ctx),
      documentSha256: row.source_sha256,
      payloadJson: { round: row.approval_round },
      occurredAt: ctx.now,
    });

    ctx.audit({ envelopeId: row.id, round: row.approval_round });
    return buildApprovalStateResult(ctx.trx, ctx.orgId, {
      ...row,
      approval_status: 'none',
      approval_content_hash: null,
      approval_decided_at: null,
      version: nextVersion,
    });
  },
});

const envelopeApprovalList = defineQuery({
  name: 'sign.envelope.approval.list',
  input: zSignEnvelopeApprovalListInput,
  access: SIGN_READERS,
  handler: async (ctx, input) => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('SIGN_FORBIDDEN', 403, 'Workspace user context required');
    }
    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!row) throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    assertCanAccessEnvelopeRow(ctx, row);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, row);

    return buildApprovalStateResult(ctx.trx, ctx.orgId, row);
  },
});

const envelopeApprovalBriefSource = defineQuery({
  name: 'sign.envelope.approval_brief_source',
  input: z.strictObject({
    envelopeId: zId,
    includePages: z.boolean().default(true),
  }),
  access: SIGN_WRITERS,
  handler: async (ctx, input): Promise<SignApprovalBriefSource> => {
    if (ctx.actor.type !== 'user') {
      throw new DomainError('SIGN_FORBIDDEN', 403, 'Workspace user context required');
    }
    const env = await ctx.trx
      .selectFrom('ludy_sign.envelope')
      .selectAll()
      .where('org_id', '=', ctx.orgId)
      .where('id', '=', input.envelopeId)
      .executeTakeFirst();
    if (!env) throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Envelope not found');
    assertCanAccessEnvelopeRow(ctx, env);
    await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env);

    const aiStopped = await isSignAiStoppedOnTrx(ctx.trx, ctx.orgId);
    if (!input.includePages) {
      return {
        envelopeId: env.id,
        title: env.title,
        sourceKind: env.source_kind,
        status: env.status,
        inspectStatus: env.inspect_status,
        approvalStatus: env.approval_status,
        approvalMode: env.approval_mode,
        approvalRound: env.approval_round,
        approvalContentHash: env.approval_content_hash ?? '',
        currentContentHash: env.approval_content_hash ?? '',
        contentChangedSinceApproval: false,
        aiStopped,
        pageCount: env.page_count,
        documentCount: 0,
        signerCount: 0,
        fieldCount: 0,
        depositConfigured: false,
        depositAmount: null,
        depositCurrency: null,
        deterministicChecks: [],
        pages: [],
      };
    }

    const docs = await ctx.trx
      .selectFrom('ludy_sign.envelope_document')
      .select(['id', 'inspect_status', 'page_count'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .execute();
    const signers = await ctx.trx
      .selectFrom('ludy_sign.signer')
      .select(['id', 'signer_role'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .execute();
    const fields = await ctx.trx
      .selectFrom('ludy_sign.field')
      .select(['id', 'signer_id', 'field_type'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .execute();
    const deposit = await ctx.trx
      .selectFrom('ludy_sign.envelope_deposit')
      .select(['amount', 'amount_mode', 'currency'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .executeTakeFirst();
    const playbookChecks = await ctx.trx
      .selectFrom('ludy_sign.playbook_check')
      .select(['findings_json'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    const kycChecks = await ctx.trx
      .selectFrom('ludy_sign.kyc_check')
      .select(['status'])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .execute();

    const sigSet = new Set(
      fields.filter((f) => f.field_type === 'signature' || f.field_type === 'stamp').map((f) => f.signer_id),
    );
    const activeSigners = signers.filter((s) => s.signer_role !== 'cc');
    const allSignersCovered =
      activeSigners.length > 0 &&
      activeSigners.every((s) => s.signer_role !== 'signer' || sigSet.has(s.id));
    const allDocsInspected =
      env.inspect_status === 'passed' &&
      env.page_count !== null &&
      docs.every((d) => d.inspect_status === 'passed' && d.page_count !== null);

    let playbookOk = true;
    if (playbookChecks?.findings_json && Array.isArray(playbookChecks.findings_json)) {
      const unresolvedCritical = playbookChecks.findings_json.some((item) => {
        if (!item || typeof item !== 'object') return false;
        const finding = item as {
          severity?: unknown;
          verdict?: unknown;
          overriddenAt?: unknown;
          overriddenBy?: unknown;
          overridden?: unknown;
        };
        if (finding.severity !== 'critical') return false;
        if (finding.overridden || finding.overriddenAt || finding.overriddenBy) return false;
        return finding.verdict === 'fail' || finding.verdict === 'warn';
      });
      if (unresolvedCritical) playbookOk = false;
    }

    const kycOk = !kycChecks.some((k) => k.status === 'mismatch' || k.status === 'needs_review');
    const currentHash = await computeEnvelopeApprovalContentHash(ctx.trx, ctx.orgId, env.id);
    const approvalHash = env.approval_content_hash ?? currentHash;

    const deterministicChecks: SignApprovalBriefCheckItem[] = [
      {
        kind: 'pages',
        ok: allDocsInspected,
        label: allDocsInspected
          ? `PDF inspected (${env.page_count ?? 0} page(s))`
          : 'Document inspection pending or incomplete',
      },
      {
        kind: 'signers',
        ok: activeSigners.length > 0,
        label: `Signers configured: ${activeSigners.length}`,
      },
      {
        kind: 'fields',
        ok: allSignersCovered,
        label: allSignersCovered
          ? `All ${activeSigners.filter((s) => s.signer_role === 'signer').length} signer(s) have signature fields`
          : 'Missing signature or stamp field for at least one signer',
      },
      {
        kind: 'deposit',
        ok: true,
        label: deposit
          ? `Deposit configured (${deposit.amount_mode === 'formula' ? 'formula' : `${deposit.amount ?? ''} ${deposit.currency}`})`
          : 'No deposit configured',
      },
      {
        kind: 'playbook',
        ok: playbookOk,
        label: playbookOk ? 'No unresolved critical playbook findings' : 'Unresolved critical playbook findings',
      },
      {
        kind: 'kyc',
        ok: kycOk,
        label: kycOk ? 'No KYC mismatches detected' : 'KYC check requires review',
      },
      {
        kind: 'confidentiality',
        ok: true,
        label: `Source scope: ${env.source_kind}`,
      },
    ];

    const pageRows = await ctx.trx
      .selectFrom('ludy_sign.envelope_page_text')
      .select([
        'doc_index',
        'page_number',
        sql<string>`pg_catalog.left(page_text, ${APPROVAL_BRIEF_TEXT_BUDGET_CHARS})`.as('page_text'),
      ])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .orderBy('doc_index', 'asc')
      .orderBy('page_number', 'asc')
      .limit(200)
      .execute();

    const pages: Array<{ docIndex: number; pageNumber: number; text: string }> = [];
    let budgetLeft = APPROVAL_BRIEF_TEXT_BUDGET_CHARS;
    for (const p of pageRows) {
      if (budgetLeft <= 0) break;
      const trimmed = p.page_text.slice(0, budgetLeft);
      if (trimmed.length > 0) {
        pages.push({ docIndex: p.doc_index, pageNumber: p.page_number, text: trimmed });
        budgetLeft -= trimmed.length;
      }
    }

    return {
      envelopeId: env.id,
      title: env.title,
      sourceKind: env.source_kind,
      status: env.status,
      inspectStatus: env.inspect_status,
      approvalStatus: env.approval_status,
      approvalMode: env.approval_mode,
      approvalRound: env.approval_round,
      approvalContentHash: approvalHash,
      currentContentHash: currentHash,
      contentChangedSinceApproval: Boolean(
        env.approval_content_hash && env.approval_content_hash !== currentHash,
      ),
      aiStopped,
      pageCount: env.page_count,
      documentCount: Math.max(1, docs.length),
      signerCount: activeSigners.length,
      fieldCount: fields.length,
      depositConfigured: Boolean(deposit),
      depositAmount: deposit?.amount ?? null,
      depositCurrency: deposit?.currency ?? null,
      deterministicChecks,
      pages,
    };
  },
});

export const signApprovalCommands: SignCommandList = [
  templateApproversSet,
  envelopeApprovalConfigure,
  envelopeApprovalRequest,
  envelopeApprovalDecide,
  envelopeApprovalWithdraw,
  envelopeApprovalReopen,
];

export const signApprovalQueries: SignQueryList = [envelopeApprovalList, envelopeApprovalBriefSource];
