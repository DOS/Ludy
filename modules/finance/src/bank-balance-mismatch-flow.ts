// SPDX-License-Identifier: AGPL-3.0-only
// System-actor read-only command for Ludy Flows Wave 43-4 (#14063):
// finance.flow.bank_balance_mismatch_candidates reuses bankBalanceChecks (modules/finance/src/bank-balance-check.ts)
// to detect imported 112* bank accounts whose running_balance drifts from the cumulative ledger balance.
// Accounts without running_balance are skipped (matching bank-balance-check.ts).
// Zero ledger edits, zero automatic journal postings, zero voucher creation.
import { createHash } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import type { BankBalanceCause } from '@ludy/kernel-contract';
import { zId } from '@ludy/kernel-contract';
import {
  BANK_BALANCE_DRIFT_BUCKET_KEYS,
  bankBalanceDriftBucket,
  type BankBalanceDriftBucketKey,
} from '@ludy/kernel';
import { DomainError, defineCommand, defineQuery, type QueryContext } from '@ludy/kernel-runtime';
import { Decimal } from '@ludy/l10n-vn';
import { bankBalanceChecks } from './bank-balance-check.ts';
import { resolveLegalEntity } from './legal-entity.ts';
import { bookCurrency } from './payment-reminders.ts';
import { databaseToday } from './period-lock.ts';

const DATE_ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

// Emit largest drift buckets first so slot-limited orgs prioritize the most material mismatches.
const DRIFT_BUCKET_PRIORITY: Readonly<Record<BankBalanceDriftBucketKey, number>> = {
  critical: 0,
  major: 1,
  moderate: 2,
  minor: 3,
};

export interface FlowBankBalanceMismatchCandidate {
  readonly legalEntityId: string;
  readonly hasData: boolean;
  readonly status: 'active' | 'no_data';
  readonly asOfDate: string;
  readonly accountCode: string;
  readonly statementDate: string;
  readonly driftBucket: BankBalanceDriftBucketKey;
  readonly currency: string;
  readonly statementBalance: string;
  readonly ledgerBalance: string;
  readonly difference: string;
  readonly absDifference: string;
  readonly likelyCause: BankBalanceCause;
  readonly manualVoucherCount: number;
  readonly duplicateLineCount: number;
  readonly balanceBreakCount: number;
  readonly runKey: string;
}

// Hash accountCode (case-preserving before outer lowercasing) so run keys stay collision-free,
// compact (<= 77 chars, fitting automation_flow_run.idempotency_key <= 160 chars), and free of
// any digits that an org might have embedded in a custom 112 sub-account code.
export function compactBankBalanceMismatchRunKey(
  legalEntityId: string,
  accountCode: string,
  statementDate: string,
  driftBucket: BankBalanceDriftBucketKey,
): string {
  const compactEntity = legalEntityId.replace(/-/g, '').toLowerCase();
  const accountHash = createHash('sha256').update(accountCode.trim()).digest('hex').slice(0, 16);
  return `${compactEntity}:${accountHash}:${statementDate}:${driftBucket}`;
}

const flowBankBalanceMismatchCandidatesInput = z.strictObject({
  legalEntityId: zId.nullable().optional(),
  legalEntityIds: z.array(zId).max(500).optional(),
  asOfDate: z.string().regex(DATE_ISO_RE).optional(),
  limit: z.number().int().min(1).max(50).default(25),
  excludeRunKeys: z.array(z.string().max(180)).max(2000).default([]),
  filterAccountCode: z.string().min(1).max(64).optional(),
  filterStatementDate: z.string().regex(DATE_ISO_RE).optional(),
  filterDriftBucket: z.enum(BANK_BALANCE_DRIFT_BUCKET_KEYS).nullable().optional(),
});

async function findFlowBankBalanceMismatchCandidates(
  ctx: QueryContext,
  input: z.infer<typeof flowBankBalanceMismatchCandidatesInput>,
): Promise<FlowBankBalanceMismatchCandidate[]> {
  if (ctx.actor.type !== 'system') {
    throw new DomainError('FORBIDDEN', 403, 'Chỉ hệ thống mới được thực hiện việc này');
  }
  const { rows: appRows } = await sql<{ enabled: boolean }>`
      SELECT ludy_kernel.org_app_on(${ctx.orgId}::uuid, 'finance') AS enabled`.execute(ctx.trx);
    if (appRows[0]?.enabled !== true) {
      return [];
    }

    const today = await databaseToday(ctx.trx);
    const asOf = input.asOfDate !== undefined && input.asOfDate < today ? input.asOfDate : today;
    const month = asOf.slice(0, 7);
    const excludedRunKeys = new Set(input.excludeRunKeys.map((k) => k.toLowerCase()));
    const currency = await bookCurrency(ctx);

    const entityIds: string[] = [];
    if (input.legalEntityId) {
      entityIds.push(await resolveLegalEntity(ctx, input.legalEntityId));
    } else if (input.legalEntityIds) {
      if (input.legalEntityIds.length === 0) return [];
      const rows = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .where('id', 'in', [...input.legalEntityIds])
        .orderBy('is_default', 'desc')
        .orderBy('id', 'asc')
        .limit(50)
        .execute();
      for (const row of rows) entityIds.push(row.id);
    } else {
      const rows = await ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id'])
        .where('org_id', '=', ctx.orgId)
        .orderBy('is_default', 'desc')
        .orderBy('id', 'asc')
        .limit(50)
        .execute();
      for (const row of rows) entityIds.push(row.id);
    }

    const hasExactFilter = Boolean(
      input.filterAccountCode || input.filterStatementDate || input.filterDriftBucket,
    );
    const results: FlowBankBalanceMismatchCandidate[] = [];

    for (const entity of entityIds) {
      if (results.length >= input.limit) break;

      const checks = await bankBalanceChecks(ctx, entity, month, {
        ...(input.filterAccountCode !== undefined ? { bankAccount: input.filterAccountCode } : {}),
        asOfDate: asOf,
        diagnose: true,
      });

      const mismatched = checks
        .filter((check) => !check.matched)
        .map((check) => {
          const absDiff = new Decimal(check.difference).abs();
          const driftBucket = bankBalanceDriftBucket(check.difference, currency);
          return { check, absDiff, driftBucket };
        })
        .sort((a, b) => {
          const bucketCmp = DRIFT_BUCKET_PRIORITY[a.driftBucket] - DRIFT_BUCKET_PRIORITY[b.driftBucket];
          if (bucketCmp !== 0) return bucketCmp;
          const diffCmp = b.absDiff.comparedTo(a.absDiff);
          if (diffCmp !== 0) return diffCmp;
          return a.check.bankAccount.localeCompare(b.check.bankAccount);
        });

      for (const { check, absDiff, driftBucket } of mismatched) {
        if (results.length >= input.limit) break;
        if (input.filterStatementDate && check.asOfDate !== input.filterStatementDate) continue;
        if (input.filterDriftBucket && driftBucket !== input.filterDriftBucket) continue;

        const runKey = compactBankBalanceMismatchRunKey(
          entity,
          check.bankAccount,
          check.asOfDate,
          driftBucket,
        );
        // Apply excludeRunKeys strictly BEFORE filling input.limit so already-dispatched
        // buckets never starve freshly drifted accounts on the same or subsequent entities.
        if (!hasExactFilter && excludedRunKeys.has(runKey)) continue;

        results.push({
          legalEntityId: entity,
          hasData: true,
          status: 'active',
          asOfDate: asOf,
          accountCode: check.bankAccount,
          statementDate: check.asOfDate,
          driftBucket,
          currency,
          statementBalance: check.statementBalance,
          ledgerBalance: check.ledgerBalance,
          difference: check.difference,
          absDifference: absDiff.toFixed(),
          likelyCause: check.likelyCause ?? 'unknown',
          manualVoucherCount: check.manualVoucherCount,
          duplicateLineCount: check.duplicateLineCount,
          balanceBreakCount: check.balanceBreakCount,
          runKey,
        });
      }
    }

    return results;
}

export const financeFlowBankBalanceMismatchCandidatesCommand = defineCommand({
  name: 'finance.flow.bank_balance_mismatch_candidates',
  input: flowBankBalanceMismatchCandidatesInput,
  risk: 'R0',
  sideEffect: 'none',
  access: 'system',
  handler: findFlowBankBalanceMismatchCandidates,
});

// Read-only system query counterpart to finance.flow.bank_balance_mismatch_candidates so scheduled sweeps
// and dispatch hydration never write nested R0 audit_event rows (#14101).
export const financeFlowBankBalanceMismatchCandidatesQuery = defineQuery({
  name: 'finance.flow.bank_balance_mismatch_candidates_eval',
  input: flowBankBalanceMismatchCandidatesInput,
  access: 'system',
  handler: findFlowBankBalanceMismatchCandidates,
});

export const bankBalanceMismatchFlowCommands = [financeFlowBankBalanceMismatchCandidatesCommand];
export const bankBalanceMismatchFlowQueries = [financeFlowBankBalanceMismatchCandidatesQuery];
