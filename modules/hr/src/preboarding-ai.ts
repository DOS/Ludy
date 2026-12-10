// SPDX-License-Identifier: AGPL-3.0-only
// Stage 17C (#7796, S17-3): Pre-boarding readiness AI source query and audit command.
// Computes deterministic readiness flags & C1..Cn aliases without opening sealed PII or sending candidate PII to any LLM.
import { sql } from 'kysely';
import {
  HR_PREBOARDING_AI_STATES,
  zHrPreboardingAiReadinessAsk,
  zHrPreboardingAiReadinessAudit,
  type HrPreboardingAiReadinessCounts,
  type HrPreboardingAiReadinessItem,
  type HrPreboardingAiState,
  type HrPreboardingReadinessStatus,
} from '@ludy/kernel-contract';
import { defineCommand, defineQuery } from '@ludy/kernel-runtime';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  userOf,
  vietnamDay,
} from './employees.ts';

const PREBOARDING_FETCH_LIMIT = 200;
const EXPIRES_SOON_MS = 48 * 3_600_000;

export interface HrPreboardingAiSource {
  todayVn: string;
  counts: HrPreboardingAiReadinessCounts;
  invites: HrPreboardingAiReadinessItem[];
  forbiddenNames: string[];
  aiStopped: boolean;
  aiBudgetSpent: boolean;
}

function toIsoDate(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (typeof value === 'string') return /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;
  return value.toISOString().slice(0, 10);
}

function daysBetweenIsoDays(fromIso: string, toIso: string): number | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromIso) || !/^\d{4}-\d{2}-\d{2}$/.test(toIso)) {
    return null;
  }
  const [fy, fm, fd] = fromIso.split('-').map(Number);
  const [ty, tm, td] = toIso.split('-').map(Number);
  if (!fy || !fm || !fd || !ty || !tm || !td) return null;
  const fromUtc = Date.UTC(fy, fm - 1, fd);
  const toUtc = Date.UTC(ty, tm - 1, td);
  return Math.round((toUtc - fromUtc) / 86_400_000);
}

function extractDependentInfo(raw: unknown): { count: number; names: string[] } {
  if (!Array.isArray(raw)) return { count: 0, names: [] };
  let count = 0;
  const names: string[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const fullName = typeof rec.fullName === 'string' ? rec.fullName.trim() : '';
    if (fullName) {
      count += 1;
      names.push(fullName);
    }
  }
  return { count, names };
}

export const preboardingAiReadinessSource = defineQuery({
  name: 'hr.preboarding.ai_readiness_source',
  input: zHrPreboardingAiReadinessAsk,
  access: MANAGERS,
  sensitive: true,
  handler: async (ctx, input): Promise<HrPreboardingAiSource> => {
    userOf(ctx.actor);
    if (input.legalEntityId !== undefined) {
      await assertLegalEntityAllowed(ctx, input.legalEntityId);
    }

    const now = new Date();
    const todayVn = vietnamDay(now);

    let inviteQ = ctx.trx
      .selectFrom('ludy_hr.preboarding_invite as pi')
      .select([
        'pi.id',
        'pi.legal_entity_id',
        'pi.status',
        'pi.display_name',
        'pi.email',
        'pi.phone',
        'pi.address',
        'pi.welcome_note',
        'pi.expected_start_date',
        'pi.bank_code',
        'pi.dependents_json',
        'pi.pdpl_consent_at',
        'pi.expires_at',
        sql<boolean>`pi.national_id_sealed IS NOT NULL`.as('has_national_id'),
        sql<boolean>`pi.tax_code_sealed IS NOT NULL`.as('has_tax_code'),
        sql<boolean>`pi.insurance_number_sealed IS NOT NULL`.as('has_insurance_number'),
        sql<boolean>`pi.bank_account_sealed IS NOT NULL`.as('has_bank_account'),
      ])
      .where('pi.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('pi.legal_entity_id'));
    if (input.legalEntityId !== undefined) {
      inviteQ = inviteQ.where('pi.legal_entity_id', '=', input.legalEntityId);
    }

    let countQ = ctx.trx
      .selectFrom('ludy_hr.preboarding_invite as pi')
      .select(sql<string>`COUNT(*)::text`.as('cnt'))
      .where('pi.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('pi.legal_entity_id'));
    if (input.legalEntityId !== undefined) {
      countQ = countQ.where('pi.legal_entity_id', '=', input.legalEntityId);
    }

    const [countRow, inviteRows, entityRows, { rows: aiRows }] = await Promise.all([
      countQ.executeTakeFirst(),
      inviteQ.orderBy('pi.created_at', 'desc').limit(PREBOARDING_FETCH_LIMIT).execute(),
      ctx.trx
        .selectFrom('ludy_kernel.legal_entity')
        .select(['id', 'name'])
        .where('org_id', '=', ctx.orgId)
        .execute(),
      sql<{ ai_stopped: boolean; budget_spent: boolean }>`
        SELECT
          (
            ludy_kernel.global_kill_switch_on('ai')
            OR EXISTS (
              SELECT 1 FROM ludy_kernel.kill_switch k
               WHERE k.org_id = ${ctx.orgId}::uuid
                 AND k.released_at IS NULL
                 AND (k.scope = 'org' OR (k.scope = 'module' AND k.target = 'hr'))
            )
          ) AS ai_stopped,
          ludy_kernel.ai_budget_exhausted(${ctx.orgId}::uuid, 'hr', NULL::uuid) AS budget_spent
      `.execute(ctx.trx),
    ]);

    const totalMatchingInvites = Math.max(
      inviteRows.length,
      Number(countRow?.cnt ?? inviteRows.length),
    );

    const STRUCTURAL_PROMPT_TOKENS = new Set([
      'pending',
      'submitted',
      'approved',
      'rejected',
      'revoked',
      'expired',
      'cccd',
      'mst',
      'bhxh',
      'pdpl',
      'none',
      'hr',
    ]);
    const forbiddenSet = new Set<string>();
    const addForbidden = (raw: string | null | undefined, minLength = 2) => {
      const trimmed = raw?.trim();
      if (
        trimmed &&
        trimmed.length >= minLength &&
        !STRUCTURAL_PROMPT_TOKENS.has(trimmed.toLowerCase())
      ) {
        forbiddenSet.add(trimmed);
      }
    };
    for (const ent of entityRows) {
      addForbidden(ent.name, 3);
    }

    const counts: HrPreboardingAiReadinessCounts = {
      totalInvites: inviteRows.length,
      totalMatchingInvites,
      truncated: totalMatchingInvites > inviteRows.length,
      pendingCount: 0,
      readyToApproveCount: 0,
      submittedIncompleteCount: 0,
      approvedCount: 0,
      expiredCount: 0,
      rejectedOrRevokedCount: 0,
      missingCccdCount: 0,
      missingTaxIdCount: 0,
      missingBankCount: 0,
      missingInsuranceCount: 0,
      missingConsentCount: 0,
      expiresSoonCount: 0,
    };

    const rawItems: Array<{
      priority: number;
      daysOrder: number;
      item: Omit<HrPreboardingAiReadinessItem, 'alias'>;
    }> = [];

    for (const row of inviteRows) {
      addForbidden(row.display_name);
      addForbidden(row.email);
      addForbidden(row.phone);
      addForbidden(row.address);
      addForbidden(row.welcome_note);
      const depInfo = extractDependentInfo(row.dependents_json);
      for (const depName of depInfo.names) addForbidden(depName);

      const expiresAt = row.expires_at instanceof Date ? row.expires_at : new Date(String(row.expires_at));
      const isExpired = row.status === 'pending' && expiresAt.getTime() <= now.getTime();
      const status: HrPreboardingReadinessStatus = isExpired ? 'expired' : row.status;
      const expiresSoon =
        status === 'pending' &&
        expiresAt.getTime() > now.getTime() &&
        expiresAt.getTime() - now.getTime() <= EXPIRES_SOON_MS;

      const expectedStartDate = toIsoDate(row.expected_start_date);
      const daysUntilStart = expectedStartDate ? daysBetweenIsoDays(todayVn, expectedStartDate) : null;

      const missingCccd = !row.has_national_id;
      const missingTaxId = !row.has_tax_code;
      const missingBank = !(row.has_bank_account && row.bank_code);
      const missingInsurance = !row.has_insurance_number;
      const missingConsent = row.pdpl_consent_at === null;
      const ocrPending = status === 'pending' || missingCccd;
      const readyToApprove =
        status === 'submitted' && !missingConsent && !missingCccd && !missingBank;

      if (status === 'pending') counts.pendingCount += 1;
      else if (status === 'submitted') {
        if (readyToApprove) counts.readyToApproveCount += 1;
        else counts.submittedIncompleteCount += 1;
      } else if (status === 'approved') counts.approvedCount += 1;
      else if (status === 'expired') counts.expiredCount += 1;
      else counts.rejectedOrRevokedCount += 1;

      if (status === 'pending' || status === 'submitted') {
        if (missingCccd) counts.missingCccdCount += 1;
        if (missingTaxId) counts.missingTaxIdCount += 1;
        if (missingBank) counts.missingBankCount += 1;
        if (missingInsurance) counts.missingInsuranceCount += 1;
        if (missingConsent) counts.missingConsentCount += 1;
      }
      if (expiresSoon) counts.expiresSoonCount += 1;

      const urgentStart = daysUntilStart !== null && daysUntilStart <= 7 ? 1 : 0;
      const priority =
        readyToApprove
          ? 50 + urgentStart * 5
          : status === 'submitted'
            ? 40 + urgentStart * 5
            : expiresSoon
              ? 30 + urgentStart * 5
              : status === 'pending'
                ? 20 + urgentStart * 5
                : status === 'expired'
                  ? 10
                  : 0;

      rawItems.push({
        priority,
        daysOrder: daysUntilStart ?? 9999,
        item: {
          inviteId: row.id,
          displayName: row.display_name,
          status,
          expectedStartDate,
          daysUntilStart,
          missingCccd,
          missingTaxId,
          missingBank,
          missingInsurance,
          missingConsent,
          ocrPending,
          expiresSoon,
          readyToApprove,
          dependentsCount: depInfo.count,
        },
      });
    }

    // Prioritize actionable submitted/expiring invites ahead of completed ones before assigning C1..Cn aliases.
    rawItems.sort((a, b) => b.priority - a.priority || a.daysOrder - b.daysOrder);
    const invites: HrPreboardingAiReadinessItem[] = rawItems.map((entry, idx) => ({
      alias: `C${idx + 1}`,
      ...entry.item,
    }));

    return {
      todayVn,
      counts,
      invites,
      forbiddenNames: [...forbiddenSet],
      aiStopped: aiRows[0]?.ai_stopped === true,
      aiBudgetSpent: aiRows[0]?.budget_spent === true,
    };
  },
});

export const preboardingAiReadinessAudit = defineCommand({
  name: 'hr.preboarding.ai_readiness',
  input: zHrPreboardingAiReadinessAudit,
  risk: 'R0',
  sideEffect: 'none',
  access: MANAGERS,
  handler: async (ctx, input): Promise<{ ok: true }> => {
    const aiStatus = (HR_PREBOARDING_AI_STATES as readonly string[]).includes(input.aiStatus)
      ? (input.aiStatus as HrPreboardingAiState)
      : 'failed';
    ctx.audit({
      aiStatus,
      totalInvites: input.totalInvites,
      readyToApproveCount: input.readyToApproveCount,
      submittedIncompleteCount: input.submittedIncompleteCount,
      missingCccdCount: input.missingCccdCount,
      missingTaxIdCount: input.missingTaxIdCount,
      missingBankCount: input.missingBankCount,
      missingConsentCount: input.missingConsentCount,
      expiresSoonCount: input.expiresSoonCount,
    });
    return { ok: true };
  },
});

export const hrPreboardingAiCommands = [preboardingAiReadinessAudit];
export const hrPreboardingAiQueries = [preboardingAiReadinessSource];
