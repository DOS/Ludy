// SPDX-License-Identifier: AGPL-3.0-only
// Stage 17C (#7796, S17-3) + Stage 41 (#11945, S41-2): Onboarding & pre-boarding readiness AI source query and audit command.
// Computes Global-aware deterministic readiness flags, C1..Cn invite aliases, and E1..En active employee aliases
// without opening sealed PII or sending candidate/employee PII to any LLM.
import { sql } from 'kysely';
import {
  HR_PREBOARDING_AI_STATES,
  zHrPreboardingAiReadinessAsk,
  zHrPreboardingAiReadinessAudit,
  type HrContractType,
  type HrEmployeeDocumentKind,
  type HrOnboardingEmployeeReadinessItem,
  type HrPreboardingAiReadinessCounts,
  type HrPreboardingAiReadinessItem,
  type HrPreboardingAiState,
  type HrPreboardingReadinessStatus,
  type HrPreboardingRequestableField,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { defineCommand, defineQuery } from '@ludy/kernel-runtime';
import {
  MANAGERS,
  assertLegalEntityAllowed,
  legalEntityScopeSql,
  userOf,
  vietnamDay,
} from './employees.ts';
import { evaluateEmployeeCompleteness } from './onboarding-completeness.ts';
import { parseRequestedFieldsJson } from './preboarding.ts';

const PREBOARDING_FETCH_LIMIT = 200;
const EXPIRES_SOON_MS = 48 * 3_600_000;
const UNSUBMITTED_STALE_MS = 3 * 86_400_000;

export interface HrPreboardingAiSource {
  todayVn: string;
  localizationPack: LocalizationPack;
  counts: HrPreboardingAiReadinessCounts;
  invites: HrPreboardingAiReadinessItem[];
  employees: HrOnboardingEmployeeReadinessItem[];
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
      .leftJoin('ludy_hr.payroll_employee as emp', (join) =>
        join.onRef('emp.org_id', '=', 'pi.org_id').onRef('emp.id', '=', 'pi.employee_id'),
      )
      .select([
        'pi.id',
        'pi.legal_entity_id',
        'pi.invite_kind',
        'pi.employee_id',
        'pi.status',
        'pi.display_name',
        'pi.email',
        'pi.phone',
        'pi.address',
        'pi.emergency_contact',
        'pi.bank_name',
        'pi.bank_routing_code',
        'pi.welcome_note',
        'pi.expected_start_date',
        'pi.bank_code',
        'pi.requested_fields',
        'pi.dependents_json',
        'pi.pdpl_consent_at',
        'pi.created_at',
        'pi.expires_at',
        sql<boolean>`pi.national_id_sealed IS NOT NULL`.as('has_national_id'),
        sql<boolean>`pi.tax_code_sealed IS NOT NULL`.as('has_tax_code'),
        sql<boolean>`pi.insurance_number_sealed IS NOT NULL`.as('has_insurance_number'),
        sql<boolean>`pi.bank_account_sealed IS NOT NULL`.as('has_bank_account'),
      ])
      .where('pi.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('pi.legal_entity_id'))
      .where((eb) =>
        eb.or([
          eb('pi.employee_id', 'is', null),
          eb.and([eb('emp.erased_at', 'is', null), eb('emp.status', '=', 'active')]),
        ]),
      );
    if (input.legalEntityId !== undefined) {
      inviteQ = inviteQ.where('pi.legal_entity_id', '=', input.legalEntityId);
    }

    let countQ = ctx.trx
      .selectFrom('ludy_hr.preboarding_invite as pi')
      .leftJoin('ludy_hr.payroll_employee as emp', (join) =>
        join.onRef('emp.org_id', '=', 'pi.org_id').onRef('emp.id', '=', 'pi.employee_id'),
      )
      .select(sql<string>`COUNT(*)::text`.as('cnt'))
      .where('pi.org_id', '=', ctx.orgId)
      .where(legalEntityScopeSql('pi.legal_entity_id'))
      .where((eb) =>
        eb.or([
          eb('pi.employee_id', 'is', null),
          eb.and([eb('emp.erased_at', 'is', null), eb('emp.status', '=', 'active')]),
        ]),
      );
    if (input.legalEntityId !== undefined) {
      countQ = countQ.where('pi.legal_entity_id', '=', input.legalEntityId);
    }

    let empCountQ = ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .select(sql<string>`COUNT(*)::text`.as('cnt'))
      .where('e.org_id', '=', ctx.orgId)
      .where('e.status', '=', 'active')
      .where('e.erased_at', 'is', null)
      .where(legalEntityScopeSql('e.legal_entity_id'));
    if (input.legalEntityId !== undefined) {
      empCountQ = empCountQ.where('e.legal_entity_id', '=', input.legalEntityId);
    }

    let empQ = ctx.trx
      .selectFrom('ludy_hr.payroll_employee as e')
      .select([
        'e.id',
        'e.display_name',
        'e.birth_date',
        'e.phone',
        'e.address',
        'e.emergency_contact',
        'e.bank_code',
        sql<boolean>`e.national_id_sealed IS NOT NULL`.as('has_national_id'),
        sql<boolean>`e.tax_code_sealed IS NOT NULL`.as('has_tax_code'),
        sql<boolean>`e.insurance_number_sealed IS NOT NULL`.as('has_insurance_number'),
        sql<boolean>`e.bank_account_sealed IS NOT NULL`.as('has_bank_account'),
      ])
      .where('e.org_id', '=', ctx.orgId)
      .where('e.status', '=', 'active')
      .where('e.erased_at', 'is', null)
      .where(legalEntityScopeSql('e.legal_entity_id'));
    if (input.legalEntityId !== undefined) {
      empQ = empQ.where('e.legal_entity_id', '=', input.legalEntityId);
    }

    const [
      tenantRow,
      countRow,
      inviteRows,
      empCountRow,
      employeeRows,
      entityRows,
      { rows: aiRows },
    ] = await Promise.all([
      ctx.trx
        .selectFrom('ludy_kernel.tenant')
        .select('localization_pack')
        .where('org_id', '=', ctx.orgId)
        .executeTakeFirst(),
      countQ.executeTakeFirst(),
      inviteQ.orderBy('pi.created_at', 'desc').limit(PREBOARDING_FETCH_LIMIT).execute(),
      empCountQ.executeTakeFirst(),
      empQ.orderBy('e.created_at', 'desc').orderBy('e.id', 'desc').limit(PREBOARDING_FETCH_LIMIT).execute(),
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

    const localizationPack: LocalizationPack =
      tenantRow?.localization_pack === 'global' ? 'global' : 'vn';
    const isGlobal = localizationPack === 'global';

    const totalMatchingInvites = Math.max(
      inviteRows.length,
      Number(countRow?.cnt ?? inviteRows.length),
    );
    const activeEmployeesTotal = Math.max(
      employeeRows.length,
      Number(empCountRow?.cnt ?? employeeRows.length),
    );

    const STRUCTURAL_PROMPT_TOKENS = new Set([
      'pending',
      'submitted',
      'approved',
      'rejected',
      'revoked',
      'expired',
      'candidate',
      'employee_self_onboarding',
      'cccd',
      'mst',
      'bhxh',
      'pdpl',
      'global',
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
      activeEmployeesEvaluated: employeeRows.length,
      activeEmployeesTotal,
      employeesTruncated: activeEmployeesTotal > employeeRows.length,
      onboardingPayrollBlockersCount: 0,
      selfOnboardingReadyForApprovalCount: 0,
      selfOnboardingLinkExpiringCount: 0,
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
      addForbidden(row.emergency_contact);
      addForbidden(row.bank_name);
      addForbidden(row.bank_routing_code);
      addForbidden(row.welcome_note);
      const depInfo = extractDependentInfo(row.dependents_json);
      for (const depName of depInfo.names) addForbidden(depName);

      const inviteKind: 'candidate' | 'employee_self_onboarding' =
        row.invite_kind === 'employee_self_onboarding' ? 'employee_self_onboarding' : 'candidate';
      const expiresAt = row.expires_at instanceof Date ? row.expires_at : new Date(String(row.expires_at));
      const createdAt = row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at));
      const isExpired = row.status === 'pending' && expiresAt.getTime() <= now.getTime();
      const status: HrPreboardingReadinessStatus = isExpired ? 'expired' : row.status;
      const expiresSoon =
        status === 'pending' &&
        expiresAt.getTime() > now.getTime() &&
        expiresAt.getTime() - now.getTime() <= EXPIRES_SOON_MS;
      const unsubmittedOver3Days =
        status === 'pending' && now.getTime() - createdAt.getTime() > UNSUBMITTED_STALE_MS;

      const expectedStartDate = toIsoDate(row.expected_start_date);
      const daysUntilStart = expectedStartDate ? daysBetweenIsoDays(todayVn, expectedStartDate) : null;

      const requestedFields = parseRequestedFieldsJson(row.requested_fields);
      const requestedSet =
        inviteKind === 'employee_self_onboarding' && requestedFields && requestedFields.length > 0
          ? new Set<HrPreboardingRequestableField>(requestedFields)
          : null;
      const fieldExpected = (field: HrPreboardingRequestableField): boolean =>
        requestedSet === null || requestedSet.has(field);

      const missingCccd = fieldExpected('nationalId') && !row.has_national_id;
      const missingTaxId = fieldExpected('taxCode') && !row.has_tax_code;
      const missingBank =
        fieldExpected('bankPayout') &&
        (isGlobal ? !row.has_bank_account : !(row.has_bank_account && row.bank_code));
      const missingInsurance =
        !isGlobal && fieldExpected('insuranceNumber') && !row.has_insurance_number;
      const missingConsent = row.pdpl_consent_at === null;
      const ocrPending = status === 'pending' || missingCccd;
      const readyToApprove =
        inviteKind === 'employee_self_onboarding'
          ? status === 'submitted' && !missingConsent
          : status === 'submitted' && !missingConsent && !missingCccd && !missingBank;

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
      if (inviteKind === 'employee_self_onboarding' && status === 'submitted' && !missingConsent) {
        counts.selfOnboardingReadyForApprovalCount =
          (counts.selfOnboardingReadyForApprovalCount ?? 0) + 1;
      }
      if (
        inviteKind === 'employee_self_onboarding' &&
        status === 'pending' &&
        (expiresSoon || unsubmittedOver3Days)
      ) {
        counts.selfOnboardingLinkExpiringCount =
          (counts.selfOnboardingLinkExpiringCount ?? 0) + 1;
      }

      const urgentStart = daysUntilStart !== null && daysUntilStart <= 7 ? 1 : 0;
      const priority =
        readyToApprove
          ? 50 + urgentStart * 5
          : status === 'submitted'
            ? 40 + urgentStart * 5
            : expiresSoon || unsubmittedOver3Days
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
          inviteKind,
          employeeId: row.employee_id ?? null,
          unsubmittedOver3Days,
        },
      });
    }

    // Prioritize actionable submitted/expiring invites ahead of completed ones before assigning C1..Cn aliases.
    rawItems.sort((a, b) => b.priority - a.priority || a.daysOrder - b.daysOrder);
    const invites: HrPreboardingAiReadinessItem[] = rawItems.map((entry, idx) => ({
      alias: `C${idx + 1}`,
      ...entry.item,
    }));

    // Evaluate active non-erased employees using the shared VN/Global completeness evaluator.
    const employeeIds = employeeRows.map((e) => e.id);
    const contractByEmp = new Map<string, HrContractType>();
    const validDocKindsByEmp = new Map<string, Set<HrEmployeeDocumentKind>>();
    const pendingInviteByEmp = new Set<string>();
    const submittedInviteByEmp = new Set<string>();

    if (employeeIds.length > 0) {
      const [termsRes, docsRes, openSelfInvitesRes] = await Promise.all([
        sql<{ employee_id: string; contract_type: HrContractType }>`
          SELECT DISTINCT ON (employee_id) employee_id, contract_type
            FROM ludy_hr.payroll_employment
           WHERE org_id = ${ctx.orgId}::uuid
             AND employee_id = ANY(${employeeIds}::uuid[])
             AND effective_from <= ${todayVn}::date
           ORDER BY employee_id, effective_from DESC, created_at DESC, id DESC
        `.execute(ctx.trx),
        ctx.trx
          .selectFrom('ludy_hr.employee_document')
          .select(['employee_id', 'document_kind'])
          .where('org_id', '=', ctx.orgId)
          .where('employee_id', 'in', employeeIds)
          .where('erased_at', 'is', null)
          .where('status', '=', 'valid')
          .where((eb) => eb.or([eb('expires_on', 'is', null), eb('expires_on', '>=', todayVn)]))
          .execute(),
        sql<{ employee_id: string; status: string }>`
          SELECT employee_id, status
            FROM ludy_hr.preboarding_invite
           WHERE org_id = ${ctx.orgId}::uuid
             AND ${legalEntityScopeSql('legal_entity_id')}
             AND employee_id = ANY(${employeeIds}::uuid[])
             AND invite_kind = 'employee_self_onboarding'
             AND (status = 'submitted' OR (status = 'pending' AND expires_at > ${now}))
        `.execute(ctx.trx),
      ]);

      for (const row of termsRes.rows) {
        contractByEmp.set(row.employee_id, row.contract_type);
      }
      for (const doc of docsRes) {
        let set = validDocKindsByEmp.get(doc.employee_id);
        if (!set) {
          set = new Set<HrEmployeeDocumentKind>();
          validDocKindsByEmp.set(doc.employee_id, set);
        }
        set.add(doc.document_kind);
      }
      for (const inv of openSelfInvitesRes.rows) {
        if (inv.status === 'submitted') submittedInviteByEmp.add(inv.employee_id);
        else if (inv.status === 'pending') pendingInviteByEmp.add(inv.employee_id);
      }
    }

    const rawEmployees: Array<{
      blockerCount: number;
      hasInvite: number;
      item: Omit<HrOnboardingEmployeeReadinessItem, 'alias'>;
    }> = [];

    for (const emp of employeeRows) {
      addForbidden(emp.display_name);
      addForbidden(emp.phone);
      addForbidden(emp.address);
      addForbidden(emp.emergency_contact);

      const comp = evaluateEmployeeCompleteness({
        localizationPack,
        erased: false,
        contractType: contractByEmp.get(emp.id) ?? null,
        hasBirthDate: emp.birth_date !== null,
        hasPhone: emp.phone !== null && emp.phone.trim() !== '',
        hasAddress: emp.address !== null && emp.address.trim() !== '',
        hasEmergencyContact: emp.emergency_contact !== null && emp.emergency_contact.trim() !== '',
        hasNationalId: emp.has_national_id,
        hasTaxCode: emp.has_tax_code,
        hasInsuranceNumber: emp.has_insurance_number,
        hasBankCode: emp.bank_code !== null && emp.bank_code.trim() !== '',
        hasBankAccount: emp.has_bank_account,
        validDocumentKinds: validDocKindsByEmp.get(emp.id) ?? new Set<HrEmployeeDocumentKind>(),
      });

      if (comp.payrollBlockingMissing.length > 0) {
        const hasPendingInvite = pendingInviteByEmp.has(emp.id);
        const hasSubmittedInvite = submittedInviteByEmp.has(emp.id);
        rawEmployees.push({
          blockerCount: comp.payrollBlockingMissing.length,
          hasInvite: hasSubmittedInvite ? 2 : hasPendingInvite ? 1 : 0,
          item: {
            employeeId: emp.id,
            displayName: emp.display_name,
            completenessDone: comp.completenessDone,
            completenessTotal: comp.completenessTotal,
            payrollBlockingMissing: comp.payrollBlockingMissing,
            hasPendingInvite,
            hasSubmittedInvite,
          },
        });
      }
    }

    rawEmployees.sort((a, b) => b.blockerCount - a.blockerCount || a.hasInvite - b.hasInvite);
    const employees: HrOnboardingEmployeeReadinessItem[] = rawEmployees.map((entry, idx) => ({
      alias: `E${idx + 1}`,
      ...entry.item,
    }));
    counts.onboardingPayrollBlockersCount = employees.length;

    return {
      todayVn,
      localizationPack,
      counts,
      invites,
      employees,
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
      ...(input.localizationPack !== undefined ? { localizationPack: input.localizationPack } : {}),
      ...(input.onboardingPayrollBlockersCount !== undefined
        ? { onboardingPayrollBlockersCount: input.onboardingPayrollBlockersCount }
        : {}),
      ...(input.selfOnboardingReadyForApprovalCount !== undefined
        ? { selfOnboardingReadyForApprovalCount: input.selfOnboardingReadyForApprovalCount }
        : {}),
      ...(input.selfOnboardingLinkExpiringCount !== undefined
        ? { selfOnboardingLinkExpiringCount: input.selfOnboardingLinkExpiringCount }
        : {}),
    });
    return { ok: true };
  },
});

export const hrPreboardingAiCommands = [preboardingAiReadinessAudit];
export const hrPreboardingAiQueries = [preboardingAiReadinessSource];
