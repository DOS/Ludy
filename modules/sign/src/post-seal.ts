// SPDX-License-Identifier: AGPL-3.0-only
// Persistent post-seal handoff state ledger & idempotent commands for Ludy eSign Wave 54A Slice 189 (#13039).
import { sql } from 'kysely';
import {
  tableWrite,
  zSignPostSealGetInput,
  zSignPostSealPendingListInput,
  zSignPostSealRecordActionInput,
  type SignPostSealContractDirection,
  type SignPostSealGetResult,
  type SignPostSealOpsStatus,
  type SignPostSealPendingItem,
  type SignPostSealPendingListResult,
  type SignPostSealRecordActionResult,
  type SignPostSealStateRecord,
} from '@ludy/kernel-contract';
import { DomainError, defineCommand, defineQuery, type CommandContext, type QueryContext } from '@ludy/kernel-runtime';
import { applyEnvelopeVisibilityFilter, assertCanAccessEnvelopeRow } from './hr-visibility.ts';
import { signManifest } from './manifest.ts';
import {
  applyMeetingMinutesVisibilityFilter,
  assertCanAccessMeetingMinutesEnvelopeRow,
} from './meeting-visibility.ts';
import { SIGN_READERS, SIGN_WRITERS, userIdOf, type SignCommandList, type SignQueryList } from './shared.ts';

function foldDirectionText(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\u0111/g, 'd')
    .replace(/\u0110/g, 'D')
    .toLowerCase();
}

const EXPENSE_DIRECTION_PATTERNS = [
  /\bmua hang\b/,
  /\bmua sam\b/,
  /\bmua vao\b/,
  /\bnha cung cap\b/,
  /\bcung ung\b/,
  /(?<!\bcho )\bthue van phong\b/,
  /(?<!\bcho )\bthue mat bang\b/,
  /(?<!\bcho )\bthue kho\b/,
  /(?<!\bcho )\bthue nha\b/,
  /(?<!\bcho )\bthue xe\b/,
  /(?<!\bcho )\bthue thiet bi\b/,
  /\bthau phu\b/,
  /\bchi phi\b/,
  /\bpurchase\b/,
  /\bprocurement\b/,
  /\bvendor\b/,
  /\bsupplier\b/,
  /\blease\b/,
  /\bsubcontract\b/,
];

const INTERNAL_DIRECTION_PATTERNS = [
  /\bnoi bo\b/,
  /\bquyet dinh\b/,
  /\bbo nhiem\b/,
  /\bquy che\b/,
  /\binternal\b/,
];

export function inferDeterministicContractDirection(input: {
  sourceKind: string;
  title: string;
}): SignPostSealContractDirection {
  if (input.sourceKind === 'crm_quote' || input.sourceKind === 'crm_order') {
    return 'revenue';
  }
  if (input.sourceKind === 'hr_contract' || input.sourceKind === 'meeting_minutes') {
    return 'internal';
  }
  const folded = foldDirectionText(input.title);
  if (EXPENSE_DIRECTION_PATTERNS.some((re) => re.test(folded))) {
    return 'expense';
  }
  if (INTERNAL_DIRECTION_PATTERNS.some((re) => re.test(folded))) {
    return 'internal';
  }
  return 'revenue';
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value);
}

interface RawPostSealStateRow {
  envelope_id: string;
  contract_direction: SignPostSealContractDirection;
  sales_invoice_draft_id: string | null;
  expense_bill_ref_id: string | null;
  project_id: string | null;
  crm_synced_at: Date | string | null;
  ops_status: SignPostSealOpsStatus;
  updated_by: string | null;
  updated_at: Date | string;
}

function formatPersistedState(row: RawPostSealStateRow): SignPostSealStateRecord {
  return {
    envelopeId: row.envelope_id,
    contractDirection: row.contract_direction,
    salesInvoiceDraftId: row.sales_invoice_draft_id,
    expenseBillRefId: row.expense_bill_ref_id,
    projectId: row.project_id,
    crmSyncedAt: toIsoOrNull(row.crm_synced_at),
    opsStatus: row.ops_status,
    updatedBy: row.updated_by,
    updatedAt: toIsoOrNull(row.updated_at),
    persisted: true,
  };
}

function formatDefaultState(envelope: {
  id: string;
  source_kind: string;
  title: string;
}): SignPostSealStateRecord {
  return {
    envelopeId: envelope.id,
    contractDirection: inferDeterministicContractDirection({
      sourceKind: envelope.source_kind,
      title: envelope.title,
    }),
    salesInvoiceDraftId: null,
    expenseBillRefId: null,
    projectId: null,
    crmSyncedAt: null,
    opsStatus: 'pending',
    updatedBy: null,
    updatedAt: null,
    persisted: false,
  };
}

async function loadEnvelopeForPostSeal(
  ctx: CommandContext | QueryContext,
  envelopeId: string,
  lock = false,
) {
  let query = ctx.trx
    .selectFrom('ludy_sign.envelope')
    .select([
      'id',
      'title',
      'status',
      'seal_status',
      'source_kind',
      'source_id',
      'created_by',
      'retained_org_visible',
      'retained_reader_ids',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('id', '=', envelopeId);
  if (lock) {
    query = query.forUpdate();
  }
  const env = await query.executeTakeFirst();
  if (!env) {
    throw new DomainError('SIGN_ENVELOPE_NOT_FOUND', 404, 'Signing envelope not found');
  }
  assertCanAccessEnvelopeRow(ctx, env, 'Signing envelope not found');
  await assertCanAccessMeetingMinutesEnvelopeRow(ctx, env, 'Signing envelope not found');
  if (env.source_kind === 'hr_contract' || env.source_kind === 'meeting_minutes') {
    throw new DomainError(
      'SIGN_CONFIDENTIAL_POST_SEAL_FORBIDDEN',
      403,
      'Post-seal handoff state is not permitted on HR contract or meeting minutes envelopes',
    );
  }
  return env;
}

const signPostSealGet = defineQuery({
  name: 'sign.post_seal.get',
  input: zSignPostSealGetInput,
  access: SIGN_READERS,
  handler: async (ctx, input): Promise<SignPostSealGetResult> => {
    const env = await loadEnvelopeForPostSeal(ctx, input.envelopeId);
    const row = await ctx.trx
      .selectFrom('ludy_sign.envelope_post_seal_state')
      .select([
        'envelope_id',
        'contract_direction',
        'sales_invoice_draft_id',
        'expense_bill_ref_id',
        'project_id',
        'crm_synced_at',
        'ops_status',
        'updated_by',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .executeTakeFirst();

    return {
      state: row ? formatPersistedState(row) : formatDefaultState(env),
    };
  },
});

const signPostSealRecordAction = defineCommand({
  name: 'sign.post_seal.record_action',
  input: zSignPostSealRecordActionInput,
  access: SIGN_WRITERS,
  risk: 'R1',
  sideEffect: 'internal',
  writes: [
    tableWrite(signManifest.tables, 'ludy_sign', 'envelope_post_seal_state', [
      'org_id',
      'envelope_id',
      'contract_direction',
      'sales_invoice_draft_id',
      'expense_bill_ref_id',
      'project_id',
      'crm_synced_at',
      'ops_status',
      'updated_by',
      'updated_at',
    ]),
  ],
  handler: async (ctx, input): Promise<SignPostSealRecordActionResult> => {
    const env = await loadEnvelopeForPostSeal(ctx, input.envelopeId, true);
    if (env.status !== 'completed' || env.seal_status !== 'sealed') {
      throw new DomainError(
        'SIGN_ENVELOPE_NOT_SEALED',
        409,
        'Post-seal handoff actions can only be recorded on completed, sealed envelopes',
      );
    }

    const existing = await ctx.trx
      .selectFrom('ludy_sign.envelope_post_seal_state')
      .select([
        'envelope_id',
        'contract_direction',
        'sales_invoice_draft_id',
        'expense_bill_ref_id',
        'project_id',
        'crm_synced_at',
        'ops_status',
        'updated_by',
        'updated_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('envelope_id', '=', env.id)
      .forUpdate()
      .executeTakeFirst();

    const defaultDirection = inferDeterministicContractDirection({
      sourceKind: env.source_kind,
      title: env.title,
    });
    const nextDirection: SignPostSealContractDirection =
      env.source_kind === 'crm_quote' || env.source_kind === 'crm_order'
        ? 'revenue'
        : (input.contractDirection ?? existing?.contract_direction ?? defaultDirection);

    if (
      input.salesInvoiceDraftId !== undefined &&
      input.salesInvoiceDraftId !== null &&
      existing?.sales_invoice_draft_id &&
      existing.sales_invoice_draft_id !== input.salesInvoiceDraftId
    ) {
      throw new DomainError(
        'SIGN_POST_SEAL_INVOICE_ALREADY_RECORDED',
        409,
        'A sales e-invoice draft is already recorded for this envelope; clear it explicitly before recording another',
      );
    }
    if (
      input.expenseBillRefId !== undefined &&
      input.expenseBillRefId !== null &&
      existing?.expense_bill_ref_id &&
      existing.expense_bill_ref_id !== input.expenseBillRefId
    ) {
      throw new DomainError(
        'SIGN_POST_SEAL_EXPENSE_ALREADY_RECORDED',
        409,
        'An expense bill reference is already recorded for this envelope; clear it explicitly before recording another',
      );
    }
    if (
      input.projectId !== undefined &&
      input.projectId !== null &&
      existing?.project_id &&
      existing.project_id !== input.projectId
    ) {
      throw new DomainError(
        'SIGN_POST_SEAL_PROJECT_ALREADY_RECORDED',
        409,
        'A kickoff project is already recorded for this envelope; clear it explicitly before recording another',
      );
    }

    const nextSalesInvoiceDraftId =
      input.salesInvoiceDraftId !== undefined
        ? input.salesInvoiceDraftId
        : (existing?.sales_invoice_draft_id ?? null);
    const nextExpenseBillRefId =
      input.expenseBillRefId !== undefined
        ? input.expenseBillRefId
        : (existing?.expense_bill_ref_id ?? null);
    const nextProjectId =
      input.projectId !== undefined ? input.projectId : (existing?.project_id ?? null);
    const nextCrmSyncedAt =
      input.crmSyncedAt !== undefined
        ? input.crmSyncedAt
        : toIsoOrNull(existing?.crm_synced_at ?? null);
    const nextOpsStatus: SignPostSealOpsStatus =
      input.opsStatus ?? existing?.ops_status ?? 'pending';
    const actorUserId = userIdOf(ctx);
    const now = new Date();

    const upserted = await ctx.trx
      .insertInto('ludy_sign.envelope_post_seal_state')
      .values({
        org_id: ctx.orgId,
        envelope_id: env.id,
        contract_direction: nextDirection,
        sales_invoice_draft_id: nextSalesInvoiceDraftId,
        expense_bill_ref_id: nextExpenseBillRefId,
        project_id: nextProjectId,
        crm_synced_at: nextCrmSyncedAt,
        ops_status: nextOpsStatus,
        updated_by: actorUserId,
        updated_at: now,
      })
      .onConflict((oc) =>
        oc.columns(['org_id', 'envelope_id']).doUpdateSet({
          contract_direction: nextDirection,
          sales_invoice_draft_id: nextSalesInvoiceDraftId,
          expense_bill_ref_id: nextExpenseBillRefId,
          project_id: nextProjectId,
          crm_synced_at: nextCrmSyncedAt,
          ops_status: nextOpsStatus,
          updated_by: actorUserId,
          updated_at: now,
        }),
      )
      .returning([
        'envelope_id',
        'contract_direction',
        'sales_invoice_draft_id',
        'expense_bill_ref_id',
        'project_id',
        'crm_synced_at',
        'ops_status',
        'updated_by',
        'updated_at',
      ])
      .executeTakeFirstOrThrow();

    return { state: formatPersistedState(upserted) };
  },
});

const signPostSealPendingList = defineQuery({
  name: 'sign.post_seal.pending_list',
  input: zSignPostSealPendingListInput,
  access: SIGN_READERS,
  handler: async (ctx, input): Promise<SignPostSealPendingListResult> => {
    const limit = Math.min(Math.max(input.limit ?? 50, 1), 100);
    const includeSkipped = input.includeSkipped === true;

    const buildBaseQuery = () => {
      let query = ctx.trx
        .selectFrom('ludy_sign.envelope as e')
        .leftJoin('ludy_sign.envelope_post_seal_state as s', (join) =>
          join.onRef('s.org_id', '=', 'e.org_id').onRef('s.envelope_id', '=', 'e.id'),
        )
        .select([
          'e.id as envelope_id',
          'e.title',
          'e.source_kind',
          'e.source_id',
          'e.certificate_code',
          'e.completed_at',
          's.envelope_id as state_envelope_id',
          's.contract_direction',
          's.sales_invoice_draft_id',
          's.expense_bill_ref_id',
          's.project_id',
          's.crm_synced_at',
          's.ops_status',
          's.updated_by',
          's.updated_at',
        ])
        .where('e.org_id', '=', ctx.orgId)
        .where(sql<boolean>`ludy_kernel.org_app_on(e.org_id, 'sign')`)
        .where('e.status', '=', 'completed')
        .where('e.seal_status', '=', 'sealed')
        .where('e.source_kind', 'not in', ['hr_contract', 'meeting_minutes']);

      query = applyEnvelopeVisibilityFilter(ctx, query, 'e');
      query = applyMeetingMinutesVisibilityFilter(ctx, query, 'e');

      if (includeSkipped) {
        query = query.where((eb) =>
          eb.or([
            eb('s.ops_status', 'is', null),
            eb('s.ops_status', 'in', ['pending', 'skipped']),
          ]),
        );
      } else {
        query = query.where((eb) =>
          eb.or([eb('s.ops_status', 'is', null), eb('s.ops_status', '=', 'pending')]),
        );
      }

      if (input.contractDirection) {
        query = query.where((eb) =>
          eb.or([
            eb('s.contract_direction', 'is', null),
            eb('s.contract_direction', '=', input.contractDirection!),
          ]),
        );
      }
      return query;
    };

    const items: SignPostSealPendingItem[] = [];
    const batchSize = input.contractDirection ? Math.min(Math.max(limit * 2, 50), 100) : limit;
    const maxBatches = input.contractDirection ? 10 : 1;
    let cursorCompletedAt: Date | string | null = null;
    let cursorId: string | null = null;
    let hasCursor = false;

    for (let batch = 0; batch < maxBatches && items.length < limit; batch += 1) {
      let query = buildBaseQuery();
      if (hasCursor && cursorId !== null) {
        if (cursorCompletedAt !== null) {
          const cursorIso = toIsoOrNull(cursorCompletedAt);
          query = query.where(
            sql<boolean>`(e.completed_at IS NULL OR e.completed_at < ${cursorIso}::timestamptz OR (e.completed_at = ${cursorIso}::timestamptz AND e.id < ${cursorId}::uuid))`,
          );
        } else {
          query = query.where(sql<boolean>`(e.completed_at IS NULL AND e.id < ${cursorId}::uuid)`);
        }
      }

      const rows = await query
        .orderBy(sql`e.completed_at DESC NULLS LAST`)
        .orderBy('e.id', 'desc')
        .limit(batchSize)
        .execute();

      if (rows.length === 0) {
        break;
      }

      for (const row of rows) {
        const state: SignPostSealStateRecord =
          row.state_envelope_id !== null &&
          row.contract_direction !== null &&
          row.ops_status !== null &&
          row.updated_at !== null
            ? formatPersistedState({
                envelope_id: row.state_envelope_id,
                contract_direction: row.contract_direction,
                sales_invoice_draft_id: row.sales_invoice_draft_id,
                expense_bill_ref_id: row.expense_bill_ref_id,
                project_id: row.project_id,
                crm_synced_at: row.crm_synced_at,
                ops_status: row.ops_status,
                updated_by: row.updated_by,
                updated_at: row.updated_at,
              })
            : formatDefaultState({
                id: row.envelope_id,
                source_kind: row.source_kind,
                title: row.title,
              });

        if (input.contractDirection && state.contractDirection !== input.contractDirection) {
          continue;
        }

        items.push({
          envelopeId: row.envelope_id,
          title: row.title,
          sourceKind: row.source_kind,
          sourceId: row.source_id,
          certificateCode: row.certificate_code,
          completedAt: toIsoOrNull(row.completed_at),
          state,
        });

        if (items.length >= limit) {
          break;
        }
      }

      if (rows.length < batchSize) {
        break;
      }
      const last = rows[rows.length - 1]!;
      cursorCompletedAt = last.completed_at;
      cursorId = last.envelope_id;
      hasCursor = true;
    }

    return { items };
  },
});

export const signPostSealCommands: SignCommandList = [signPostSealRecordAction];
export const signPostSealQueries: SignQueryList = [signPostSealGet, signPostSealPendingList];
