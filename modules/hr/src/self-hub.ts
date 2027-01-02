// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 28B (S28B-1, #8929): Unified /hr/my Self-Service Hub query (`hr.self.hub.read`),
// AI status query (`hr.self.hub.ai_status`), and zero-PII audit command (`hr.self.hub.ai_audit`).
// Architecture & security invariants:
// - Caller-scoped STAFF_ROLES only (viewer denied 403; unlinked user returns `{ linked: false }` with zero org data).
// - Flat single-table Kysely queries strictly filtered by `org_id = ctx.orgId AND employee_id = emp.id` (zero joins).
// - Presence booleans ONLY on sealed employee columns (`*_sealed IS NOT NULL`); strictly zero `ctx.openMany` unsealing.
// - All money math via decimal.js (`@ludy/l10n-vn` `money` / `toMoney`).
import {
  mandatoryOnboardingDocumentKindsForPack,
  vietnamToday,
  zHrSelfHubAiAuditCommandInput,
  zHrSelfHubAiStatusInput,
  zHrSelfHubReadInput,
  type HrEmploymentLetterStatus,
  type HrOnboardingStatus,
  type HrPayrollInputs,
  type HrPitAuthorizationStatus,
  type HrPitEligibilityStatus,
  type HrProfileChangeStatus,
  type HrSelfHubActionItem,
  type HrSelfHubAiAuditCommandInput,
  type HrSelfHubAiStatusResult,
  type HrSelfHubReadInput,
  type HrSelfHubReadResult,
  type HrSelfLatestOnboarding,
  type HrSelfOnboardingProfileReadiness,
  type HrSelfPayslipComponents,
  type HrSelfPayslipVariance,
  type HrSelfPayslipVarianceDeltas,
  type HrSelfPitAnnualSummary,
  type HrSelfVarianceDirection,
  type HrSelfVarianceDriver,
} from '@ludy/kernel-contract';
import { money, toMoney, type DecimalValue } from '@ludy/l10n-vn';
import {
  DomainError,
  defineCommand,
  defineQuery,
  type CommandDef,
  type QueryContext,
  type QueryDef,
} from '@ludy/kernel-runtime';
import { DECLARATION_NOT_SENT } from './declarations.ts';
import { buildMandatoryChecklistForEmployee, resolveTenantLocalizationPack } from './employee-documents.ts';
import { userOf } from './employees.ts';
import { parseInputs } from './payroll-run.ts';
import { readHrSelfAiMeta } from './self-coworker.ts';
import { STAFF_ROLES } from './self-helpers.ts';

const MAX_SELF_PAYROLL_LINES = 240;
const MAX_SELF_REQUESTS_SCAN = 200;

const ELECTRONIC_03_TNCN_NOTE =
  'Chứng từ khấu trừ thuế TNCN điện tử mẫu 03/TNCN (Nghị định 70/2025/NĐ-CP) do đơn vị chi trả phát hành trên hệ thống chứng từ thuế điện tử.';

interface RawSelfPayrollLine {
  id: string;
  run_id: string;
  gross: string | null;
  employee_insurance: string | null;
  taxable_income: string | null;
  pit: string | null;
  net: string | null;
  breakdown: unknown;
  inputs: unknown;
}

interface RawSelfPayrollRun {
  id: string;
  month: string;
  status: string;
  currency: string;
  localization_pack: 'vn' | 'global';
}

function safeMoney(raw: unknown): DecimalValue {
  if (raw === null || raw === undefined) return money(0);
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return money(0);
    try {
      return money(String(raw));
    } catch {
      return money(0);
    }
  }
  if (typeof raw === 'string') {
    if (raw.trim() === '') return money(0);
    try {
      return money(raw);
    } catch {
      return money(0);
    }
  }
  return money(0);
}

function formatMoney(value: DecimalValue): string {
  return toMoney(value.isZero() ? money(0) : value);
}

function formatPercent(delta: DecimalValue, baseline: DecimalValue): string | null {
  if (baseline.isZero()) return null;
  const pct = delta.div(baseline.abs()).times(100).toDecimalPlaces(1);
  if (pct.abs().greaterThan('9999.9')) return null;
  return pct.isZero() ? '0.0' : pct.toFixed(1);
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
}

function safeParseInputs(raw: unknown): HrPayrollInputs | null {
  try {
    return parseInputs(raw);
  } catch {
    return null;
  }
}

function isoTimestamp(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function extractPayslipComponents(
  line: RawSelfPayrollLine,
  run: Pick<RawSelfPayrollRun, 'month' | 'currency' | 'localization_pack'>,
): HrSelfPayslipComponents {
  const gross = safeMoney(line.gross);
  const employeeInsurance = safeMoney(line.employee_insurance);
  const pit = safeMoney(line.pit);
  const net = safeMoney(line.net);

  const breakdown = parseJsonObject(line.breakdown);
  const pay = parseJsonObject(breakdown?.pay);
  const deductionsObj = parseJsonObject(breakdown?.deductions);
  const parsedInputs = safeParseInputs(line.inputs);

  let baseWage = money(0);
  let allowances = money(0);
  let overtimeAndNight = money(0);
  let bonusAndRetro = money(0);
  let expenseReimbursement = money(0);

  if (pay) {
    baseWage = safeMoney(pay.baseWage).plus(safeMoney(pay.otherRegularPay));
    if (Array.isArray(pay.allowances)) {
      for (const item of pay.allowances) {
        const obj = parseJsonObject(item);
        allowances = allowances.plus(safeMoney(obj?.paid));
      }
    }
    if (Array.isArray(pay.overtime)) {
      for (const item of pay.overtime) {
        const obj = parseJsonObject(item);
        overtimeAndNight = overtimeAndNight.plus(safeMoney(obj?.pay));
      }
    }
    const nightWork = parseJsonObject(pay.nightWork);
    if (nightWork) {
      overtimeAndNight = overtimeAndNight.plus(safeMoney(nightWork.pay));
    }
    bonusAndRetro = safeMoney(pay.bonus)
      .plus(safeMoney(pay.retroPay))
      .plus(safeMoney(pay.kpiCommission))
      .plus(safeMoney(pay.offboardingLeavePayout))
      .plus(safeMoney(pay.offboardingSeverance));
    if (pay.expenseReimbursement !== undefined && pay.expenseReimbursement !== null) {
      expenseReimbursement = safeMoney(pay.expenseReimbursement);
    } else if (parsedInputs?.expenseReimbursement) {
      expenseReimbursement = safeMoney(parsedInputs.expenseReimbursement);
    }
  } else {
    baseWage = gross;
    if (parsedInputs?.expenseReimbursement) {
      expenseReimbursement = safeMoney(parsedInputs.expenseReimbursement);
    }
  }

  let deductions = money(0);
  if (deductionsObj) {
    deductions = safeMoney(deductionsObj.total);
  } else if (parsedInputs) {
    deductions = safeMoney(parsedInputs.advance).plus(safeMoney(parsedInputs.offsetDeduction));
    for (const d of parsedInputs.deductions) {
      deductions = deductions.plus(safeMoney(d.amount));
    }
  }

  return {
    lineId: line.id,
    runId: line.run_id,
    month: run.month,
    currency: run.currency,
    localizationPack: run.localization_pack,
    gross: formatMoney(gross),
    baseWage: formatMoney(baseWage),
    allowances: formatMoney(allowances),
    overtimeAndNight: formatMoney(overtimeAndNight),
    bonusAndRetro: formatMoney(bonusAndRetro),
    employeeInsurance: formatMoney(employeeInsurance),
    pit: formatMoney(pit),
    deductions: formatMoney(deductions),
    expenseReimbursement: formatMoney(expenseReimbursement),
    net: formatMoney(net),
  };
}

function buildPayslipVariance(
  current: HrSelfPayslipComponents | null,
  previous: HrSelfPayslipComponents | null,
  unconfirmedCount: number,
  disputedCount: number,
): HrSelfPayslipVariance {
  if (!current || !previous) {
    return {
      hasComparison: false,
      current,
      previous: null,
      deltas: null,
      direction: null,
      netChangePct: null,
      grossChangePct: null,
      drivers: [],
      unconfirmedCount,
      disputedCount,
    };
  }

  const diff = (a: string, b: string): DecimalValue => money(a).minus(money(b));
  const grossDelta = diff(current.gross, previous.gross);
  const baseWageDelta = diff(current.baseWage, previous.baseWage);
  const allowancesDelta = diff(current.allowances, previous.allowances);
  const overtimeDelta = diff(current.overtimeAndNight, previous.overtimeAndNight);
  const bonusDelta = diff(current.bonusAndRetro, previous.bonusAndRetro);
  const insuranceDelta = diff(current.employeeInsurance, previous.employeeInsurance);
  const pitDelta = diff(current.pit, previous.pit);
  const deductionsDelta = diff(current.deductions, previous.deductions);
  const reimbursementDelta = diff(current.expenseReimbursement, previous.expenseReimbursement);
  const netDelta = diff(current.net, previous.net);

  const deltas: HrSelfPayslipVarianceDeltas = {
    gross: formatMoney(grossDelta),
    baseWage: formatMoney(baseWageDelta),
    allowances: formatMoney(allowancesDelta),
    overtimeAndNight: formatMoney(overtimeDelta),
    bonusAndRetro: formatMoney(bonusDelta),
    employeeInsurance: formatMoney(insuranceDelta),
    pit: formatMoney(pitDelta),
    deductions: formatMoney(deductionsDelta),
    expenseReimbursement: formatMoney(reimbursementDelta),
    net: formatMoney(netDelta),
  };

  const direction: HrSelfVarianceDirection = netDelta.greaterThan(0)
    ? 'up'
    : netDelta.lessThan(0)
      ? 'down'
      : 'flat';

  const drivers: HrSelfVarianceDriver[] = [];
  if (!baseWageDelta.isZero()) drivers.push('base_wage_changed');
  if (!overtimeDelta.isZero()) drivers.push('overtime_changed');
  if (!bonusDelta.isZero()) drivers.push('bonus_retro_changed');
  if (!allowancesDelta.isZero()) drivers.push('allowance_changed');
  if (!insuranceDelta.isZero()) drivers.push('insurance_changed');
  if (!pitDelta.isZero()) drivers.push('pit_changed');
  if (!deductionsDelta.isZero()) drivers.push('deduction_changed');
  if (!reimbursementDelta.isZero()) drivers.push('reimbursement_changed');
  if (drivers.length === 0 && netDelta.isZero()) {
    drivers.push('net_unchanged');
  }

  return {
    hasComparison: true,
    current,
    previous,
    deltas,
    direction,
    netChangePct: formatPercent(netDelta, money(previous.net)),
    grossChangePct: formatPercent(grossDelta, money(previous.gross)),
    drivers,
    unconfirmedCount,
    disputedCount,
  };
}

function assertStaffRole(ctx: Pick<QueryContext, 'role'>): void {
  if (ctx.role === 'viewer') {
    throw new DomainError(
      'FORBIDDEN',
      403,
      'Chỉ thành viên nội bộ mới sử dụng được trung tâm tự phục vụ nhân sự',
    );
  }
}

export async function loadSelfHub(
  ctx: Pick<QueryContext, 'trx' | 'orgId' | 'actor' | 'role'>,
  rawInput: HrSelfHubReadInput,
): Promise<HrSelfHubReadResult> {
  const callerUserId = userOf(ctx.actor);
  assertStaffRole(ctx);

  const parsed = zHrSelfHubReadInput.parse(rawInput);
  const asOf = vietnamToday();
  const taxYear = parsed.taxYear ?? Number(asOf.slice(0, 4));

  const emp = await ctx.trx
    .selectFrom('ludy_hr.payroll_employee')
    .select([
      'id',
      'legal_entity_id',
      'status',
      'erased_at',
      'national_id_sealed',
      'tax_code_sealed',
      'insurance_number_sealed',
      'bank_account_sealed',
    ])
    .where('org_id', '=', ctx.orgId)
    .where('user_id', '=', callerUserId)
    .where('erased_at', 'is', null)
    .executeTakeFirst();

  if (!emp) {
    return {
      linked: false,
      taxYear,
      asOf,
      payslipVariance: null,
      pitSummary: null,
      onboardingProfile: null,
      readiness: {
        scorePct: 0,
        pendingActionCount: 0,
        actionItems: [],
      },
    };
  }

  const [
    localizationPack,
    rawPayLines,
    receiptRows,
    pitItemRow,
    latestOnboardingRow,
    docRows,
    profileChangeRows,
    letterRows,
    pendingPolicyRows,
  ] = await Promise.all([
    resolveTenantLocalizationPack(ctx),
    ctx.trx
      .selectFrom('ludy_hr.payroll_line')
      .select([
        'id',
        'run_id',
        'gross',
        'employee_insurance',
        'taxable_income',
        'pit',
        'net',
        'breakdown',
        'inputs',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('kind', '=', 'pay')
      .where('status', '=', 'calculated')
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(MAX_SELF_PAYROLL_LINES)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.payslip_receipt')
      .select(['status'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('status', 'in', ['published', 'viewed', 'disputed'])
      .limit(MAX_SELF_REQUESTS_SCAN)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.pit_finalization_item')
      .select([
        'eligibility_status',
        'authorization_status',
        'single_income_attested',
        'continuous_12m',
        'certificate_03_issued',
        'certificate_03_ref',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('tax_year', '=', taxYear)
      .where('erased_at', 'is', null)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.onboarding_submission')
      .select([
        'id',
        'status',
        'contact_confirmed',
        'id_confirmed',
        'bank_confirmed',
        'handbook_confirmed',
        'created_at',
      ])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(1)
      .executeTakeFirst(),
    ctx.trx
      .selectFrom('ludy_hr.employee_document')
      .select(['id', 'employee_id', 'document_kind', 'status', 'expires_on', 'erased_at'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('erased_at', 'is', null)
      .limit(MAX_SELF_REQUESTS_SCAN)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.employee_profile_change_request')
      .select(['status', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(MAX_SELF_REQUESTS_SCAN)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.employment_letter_request')
      .select(['status', 'created_at'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(MAX_SELF_REQUESTS_SCAN)
      .execute(),
    ctx.trx
      .selectFrom('ludy_hr.policy_acknowledgement')
      .select(['status'])
      .where('org_id', '=', ctx.orgId)
      .where('employee_id', '=', emp.id)
      .where('status', '=', 'pending')
      .limit(MAX_SELF_REQUESTS_SCAN)
      .execute(),
  ]);

  const runIds = [...new Set(rawPayLines.map((l) => l.run_id))];
  const approvedRuns: RawSelfPayrollRun[] =
    runIds.length > 0
      ? await ctx.trx
          .selectFrom('ludy_hr.payroll_run')
          .select(['id', 'month', 'status', 'currency', 'localization_pack'])
          .where('org_id', '=', ctx.orgId)
          .where('id', 'in', runIds)
          .where('status', 'in', ['approved', 'paid', 'closed'])
          .execute()
      : [];

  const approvedRunById = new Map(approvedRuns.map((r) => [r.id, r]));
  const approvedLines = (rawPayLines as RawSelfPayrollLine[])
    .map((line) => {
      const payrollRun = approvedRunById.get(line.run_id);
      return payrollRun ? { line, month: payrollRun.month, payrollRun } : null;
    })
    .filter((item): item is { line: RawSelfPayrollLine; month: string; payrollRun: RawSelfPayrollRun } => item !== null)
    .sort((a, b) => b.month.localeCompare(a.month) || b.line.id.localeCompare(a.line.id));

  const currentComp =
    approvedLines[0] !== undefined
      ? extractPayslipComponents(approvedLines[0].line, approvedLines[0].payrollRun)
      : null;
  const previousComp =
    approvedLines[1] !== undefined
      ? extractPayslipComponents(approvedLines[1].line, approvedLines[1].payrollRun)
      : null;

  let unconfirmedCount = 0;
  let disputedCount = 0;
  for (const r of receiptRows) {
    if (r.status === 'published' || r.status === 'viewed') unconfirmedCount += 1;
    else if (r.status === 'disputed') disputedCount += 1;
  }

  const payslipVariance = buildPayslipVariance(
    currentComp,
    previousComp,
    unconfirmedCount,
    disputedCount,
  );

  // Annual 03/TNCN & 08/UQ-QTT-TNCN summary for requested taxYear
  const yearPrefix = `${taxYear}-`;
  const yearLines = approvedLines.filter((item) => item.month.startsWith(yearPrefix));
  let grossYtd = money(0);
  let employeeInsuranceYtd = money(0);
  let taxableIncomeYtd = money(0);
  let pitWithheldYtd = money(0);
  let netYtd = money(0);
  for (const item of yearLines) {
    grossYtd = grossYtd.plus(safeMoney(item.line.gross));
    employeeInsuranceYtd = employeeInsuranceYtd.plus(safeMoney(item.line.employee_insurance));
    taxableIncomeYtd = taxableIncomeYtd.plus(safeMoney(item.line.taxable_income));
    pitWithheldYtd = pitWithheldYtd.plus(safeMoney(item.line.pit));
    netYtd = netYtd.plus(safeMoney(item.line.net));
  }

  const pitSummary: HrSelfPitAnnualSummary = {
    taxYear,
    approvedMonthsCount: yearLines.length,
    grossYtd: formatMoney(grossYtd),
    employeeInsuranceYtd: formatMoney(employeeInsuranceYtd),
    taxableIncomeYtd: formatMoney(taxableIncomeYtd),
    pitWithheldYtd: formatMoney(pitWithheldYtd),
    netYtd: formatMoney(netYtd),
    eligibilityStatus:
      (pitItemRow?.eligibility_status as HrPitEligibilityStatus | undefined) ?? null,
    authorizationStatus:
      (pitItemRow?.authorization_status as HrPitAuthorizationStatus | undefined) ?? null,
    singleIncomeAttested: pitItemRow?.single_income_attested === true,
    continuous12m: pitItemRow?.continuous_12m === true,
    certificate03Issued: pitItemRow?.certificate_03_issued === true,
    certificate03Ref: pitItemRow?.certificate_03_ref ?? null,
    electronicCertificateNote: ELECTRONIC_03_TNCN_NOTE,
    notSentNotice: DECLARATION_NOT_SENT,
  };

  // Presence-only onboarding & profile readiness (zero ctx.openMany unsealing)
  const hasNationalId = emp.national_id_sealed !== null;
  const hasTaxCode = emp.tax_code_sealed !== null;
  const hasInsuranceNumber = emp.insurance_number_sealed !== null;
  const hasBankAccount = emp.bank_account_sealed !== null;

  const latestOnboarding: HrSelfLatestOnboarding | null = latestOnboardingRow
    ? {
        id: latestOnboardingRow.id,
        status: latestOnboardingRow.status as HrOnboardingStatus,
        contactConfirmed: latestOnboardingRow.contact_confirmed,
        idConfirmed: latestOnboardingRow.id_confirmed,
        bankConfirmed: latestOnboardingRow.bank_confirmed,
        handbookConfirmed: latestOnboardingRow.handbook_confirmed,
        createdAt: isoTimestamp(latestOnboardingRow.created_at),
      }
    : null;

  const mandatoryKinds = mandatoryOnboardingDocumentKindsForPack(localizationPack);
  const docChecklist = buildMandatoryChecklistForEmployee(
    docRows as Parameters<typeof buildMandatoryChecklistForEmployee>[0],
    asOf,
    localizationPack,
  );

  const pendingProfileChangeCount = profileChangeRows.filter((r) => r.status === 'pending').length;
  const latestProfileChangeStatus =
    (profileChangeRows[0]?.status as HrProfileChangeStatus | undefined) ?? null;

  const pendingLetterRequestCount = letterRows.filter((r) => r.status === 'pending').length;
  const latestLetterRequestStatus =
    (letterRows[0]?.status as HrEmploymentLetterStatus | undefined) ?? null;

  const pendingPolicyCount = pendingPolicyRows.length;

  const onboardingProfile: HrSelfOnboardingProfileReadiness = {
    hasNationalId,
    hasTaxCode,
    hasInsuranceNumber,
    hasBankAccount,
    latestOnboarding,
    mandatoryDocuments: {
      totalRequired: mandatoryKinds.length,
      verifiedCount: docChecklist.completedCount,
      pendingCount: docChecklist.pendingReviewKinds.length,
      expiredCount: docChecklist.expiredKinds.length,
      missingKinds: docChecklist.missingKinds,
    },
    pendingProfileChangeCount,
    latestProfileChangeStatus,
    pendingLetterRequestCount,
    latestLetterRequestStatus,
    pendingPolicyCount,
  };

  // Deterministic readiness score & ordered action items
  const onboardingSubmissionComplete =
    latestOnboarding !== null &&
    latestOnboarding.status === 'approved' &&
    latestOnboarding.contactConfirmed &&
    latestOnboarding.idConfirmed &&
    latestOnboarding.bankConfirmed &&
    latestOnboarding.handbookConfirmed;

  const totalChecks = 7 + mandatoryKinds.length;
  let completedChecks = 0;
  if (hasNationalId) completedChecks += 1;
  if (hasTaxCode) completedChecks += 1;
  if (hasInsuranceNumber) completedChecks += 1;
  if (hasBankAccount) completedChecks += 1;
  if (onboardingSubmissionComplete) completedChecks += 1;
  completedChecks += docChecklist.completedCount;
  if (pendingPolicyCount === 0) completedChecks += 1;
  if (unconfirmedCount === 0 && disputedCount === 0) completedChecks += 1;
  const scorePct = Math.round((completedChecks / totalChecks) * 100);

  const actionItems: HrSelfHubActionItem[] = [];
  if (disputedCount > 0) {
    actionItems.push({
      kind: 'disputed_payslips',
      severity: 'high',
      count: disputedCount,
      targetTab: 'pay',
      targetAnchor: '#hr-my-payslips',
    });
  }
  if (unconfirmedCount > 0) {
    actionItems.push({
      kind: 'unconfirmed_payslips',
      severity: 'medium',
      count: unconfirmedCount,
      targetTab: 'pay',
      targetAnchor: '#hr-my-payslips',
    });
  }
  if (
    pitSummary.authorizationStatus === 'pending_employee' ||
    pitSummary.authorizationStatus === 'pending_sign'
  ) {
    actionItems.push({
      kind: 'pit_authorization_pending',
      severity: 'high',
      count: 1,
      targetTab: 'pay',
      targetAnchor: '#hr-my-pit',
    });
  }
  const missingOrExpiredDocsCount =
    docChecklist.missingKinds.length + docChecklist.expiredKinds.length;
  if (missingOrExpiredDocsCount > 0) {
    actionItems.push({
      kind: 'mandatory_documents_missing',
      severity: 'high',
      count: missingOrExpiredDocsCount,
      targetTab: 'profile',
      targetAnchor: '#hr-my-documents',
    });
  }
  const missingSealedCount =
    (hasNationalId ? 0 : 1) +
    (hasTaxCode ? 0 : 1) +
    (hasInsuranceNumber ? 0 : 1) +
    (hasBankAccount ? 0 : 1);
  const onboardingGapCount = missingSealedCount + (onboardingSubmissionComplete ? 0 : 1);
  if (onboardingGapCount > 0) {
    actionItems.push({
      kind: 'onboarding_incomplete',
      severity: 'medium',
      count: onboardingGapCount,
      targetTab: 'profile',
      targetAnchor: '#hr-my-onboarding',
    });
  }
  if (pendingPolicyCount > 0) {
    actionItems.push({
      kind: 'pending_policies',
      severity: 'medium',
      count: pendingPolicyCount,
      targetTab: 'profile',
      targetAnchor: '#hr-my-policies',
    });
  }
  if (pendingProfileChangeCount > 0) {
    actionItems.push({
      kind: 'pending_profile_changes',
      severity: 'info',
      count: pendingProfileChangeCount,
      targetTab: 'profile',
      targetAnchor: '#hr-my-profile-letters',
    });
  }
  if (pendingLetterRequestCount > 0) {
    actionItems.push({
      kind: 'pending_letters',
      severity: 'info',
      count: pendingLetterRequestCount,
      targetTab: 'profile',
      targetAnchor: '#hr-my-profile-letters',
    });
  }

  const pendingActionCount = actionItems.reduce((sum, item) => sum + item.count, 0);

  return {
    linked: true,
    taxYear,
    asOf,
    payslipVariance,
    pitSummary,
    onboardingProfile,
    readiness: {
      scorePct,
      pendingActionCount,
      actionItems,
    },
  };
}

export const selfHubRead = defineQuery({
  name: 'hr.self.hub.read',
  input: zHrSelfHubReadInput,
  access: STAFF_ROLES,
  sensitive: true,
  handler: async (ctx, input): Promise<HrSelfHubReadResult> => loadSelfHub(ctx, input),
});

export const selfHubAiStatus = defineQuery({
  name: 'hr.self.hub.ai_status',
  input: zHrSelfHubAiStatusInput,
  access: STAFF_ROLES,
  handler: async (ctx): Promise<HrSelfHubAiStatusResult> => {
    const callerUserId = userOf(ctx.actor);
    assertStaffRole(ctx);
    if (ctx.role === 'member') {
      const linked = await ctx.trx
        .selectFrom('ludy_hr.payroll_employee')
        .select('id')
        .where('org_id', '=', ctx.orgId)
        .where('user_id', '=', callerUserId)
        .where('erased_at', 'is', null)
        .executeTakeFirst();
      if (!linked) {
        return { aiStopped: false, aiBudgetSpent: false };
      }
    }
    const meta = await readHrSelfAiMeta(ctx, false);
    return {
      aiStopped: meta.aiStopped,
      aiBudgetSpent: meta.aiBudgetSpent,
    };
  },
});

export const selfHubAiAudit = defineCommand({
  name: 'hr.self.hub.ai_audit',
  input: zHrSelfHubAiAuditCommandInput,
  risk: 'R1',
  sideEffect: 'internal',
  access: STAFF_ROLES,
  writes: [],
  handler: async (ctx, input: HrSelfHubAiAuditCommandInput): Promise<{ ok: true }> => {
    userOf(ctx.actor);
    assertStaffRole(ctx);
    const parsed = zHrSelfHubAiAuditCommandInput.parse(input);
    ctx.audit({
      taxYear: parsed.taxYear,
      hasComparison: parsed.hasComparison,
      aiMode: parsed.aiMode,
      driverCount: parsed.driverCount,
    });
    return { ok: true };
  },
});

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() command collection shape.
export const hrSelfHubCommands: CommandDef<any, any>[] = [selfHubAiAudit];

// oxlint-disable-next-line typescript/no-explicit-any -- matches Runtime.register() query collection shape.
export const hrSelfHubQueries: QueryDef<any, any>[] = [selfHubRead, selfHubAiStatus];
