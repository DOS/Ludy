// SPDX-License-Identifier: AGPL-3.0-only
// Employee self-service portal & L1 department leave approvals (issue #4300).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_LEAVE_REQUEST_KINDS,
  HR_UNPAID_LEAVE_PRECISION_RE,
  countEffectiveLeaveWorkdays,
  isGlobalPack,
  vietnamToday,
  type HrAttendanceLogView,
  type HrLeaveRequestKind,
  type HrLeaveRequestStatus,
  type HrLeaveRequestView,
  type HrPayslip,
  type HrSelfLeaveSubmitResult,
  type HrSelfPayslipReceiptView,
  type HrSelfPayslipSummary,
} from '@ludy/kernel-contract';
import { money, toMoney, type PayrollBreakdown } from '@ludy/l10n-vn';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { cn } from '@ludy/ui/lib/utils';
import { HrApprovalPeekSheet } from '../components/hr-approval-peek.tsx';
import { scrollAndHighlightTarget } from '../components/hr/hr-scroll-arrival.ts';
import { normalizeLeaveDaysInput } from '../components/hr-leave-panel.tsx';
import { HrSelfOnboardingCard, HrSelfOvertimeCard, type HrOvertimeCardPrefill } from '../components/hr-onboarding-ot-card.tsx';
import { HrSelfAdvanceTripCards, type HrSelfAdvancePrefill } from '../components/hr-stage6b-cards.tsx';
import { HrStaffExpensesQueue } from '../components/hr-staff-expenses-queue.tsx';
import { HrSelfCommissionStatementCard } from '../components/hr-self-commission-card.tsx';
import { HrSalesCommissionWorkbench } from '../components/hr-sales-commission-workbench.tsx';
import {
  HrSelfProfileLettersCard,
  type HrSelfEmploymentLetterPrefill,
  type HrSelfProfileChangePrefill,
} from '../components/hr-stage11c-cards.tsx';
import { HrSelfPitAuthorizationCard } from '../components/hr-pit-finalization-self-card.tsx';
import { HrSelfChatLinkCard } from '../components/hr-self-chat-link-card.tsx';
import { HrSelfKioskPinCard } from '../components/hr-self-kiosk-pin-card.tsx';
import { HrSelfCoworkerCard,
  type HrSelfCorrectionPrefill,
  type HrSelfEmploymentLetterDraftPrefill,
  type HrSelfLeavePrefill,
  type HrSelfOvertimePrefill,
  type HrSelfProfileChangeDraftPrefill,
  type HrSelfSalaryAdvancePrefill,
} from '../components/hr-self-coworker-card.tsx';
import { HrSelfServiceHubPanel } from '../components/hr/HrSelfServiceHubPanel.tsx';
import { HrLeaveRequestDrawer } from '../components/hr/HrLeaveRequestDrawer.tsx';
import { HrTeamManagerConsolePanel } from '../components/hr/HrTeamManagerConsolePanel.tsx';
import { HrHeadcountQuotaStrip } from '../components/hr-headcount-quota-strip.tsx';
import { HrSelfAssetsCard } from '../components/hr-stage6c-panels.tsx';
import { HrSelfCertificatesCard } from '../components/hr-certificates-panels.tsx';
import { HrSelfEmployeeDocumentsCard } from '../components/hr-employee-documents-panels.tsx';
import { HrSelfRecognitionDisciplineCard } from '../components/hr-recognition-discipline-panels.tsx';
import { HrSelfAppraisalCard } from '../components/hr-appraisal-panels.tsx';
import { HrSelfDependentsCard } from '../components/hr-dependents-cards.tsx';
import { HrSelfPayslipReceiptBar, HrSelfPoliciesCard, receiptStatusVariant } from '../components/hr-stage7e-self-cards.tsx';
import { HrSelfCompensationCard } from '../components/hr-stage8c-panels.tsx';
import { HrSelfAttendancePayCard } from '../components/hr-self-attendance-pay-card.tsx';
import { HrOkrPanel } from '../components/hr-okr-panel.tsx';
import { HrOneOnOnePanel, HrSelfPulseCard } from '../components/hr-stage8d-panels.tsx';
import { DateInput } from '../components/date-input.tsx';
import { DataTable, Empty, ErrorText, LoadError, PageCanvas, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { formatVietnamTime, HrAttendanceCheckinCard } from '../components/hr-attendance-checkin-card.tsx';
import {
  HrAttendanceCorrectionCard,
  type HrAttendanceCorrectionPrefill,
} from '../components/hr-attendance-correction-card.tsx';
import { HrSelfShiftsCard } from '../components/hr-self-shifts-card.tsx';
import { HrSelfTimesheetCard, readDeepLinkedTimesheetPeriodId } from '../components/hr-self-timesheet-card.tsx';
import { HrTeamDirectoryWorkspace, HrTeammateOverlapAlert } from '../components/hr-team-directory-panel.tsx';
import { expenseReimbursementOf, splitBonusAndRetroPay } from '../lib/hr-payslip.ts';
import { downloadBase64File, normalizeHrCurrency } from '../lib/hr-currency.ts';
import { useFormat, useOrgCurrency } from '../i18n/provider.tsx';
import { client, errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';
import { useListPeekNav } from '../lib/list-peek-nav.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const NUM = 'text-right tabular-nums';
const PHONE_SELECT_TARGET = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const PHONE_INPUT_TARGET = 'max-md:min-h-11';

export function computeSelfLeaveSpanMetrics(
  startOn: string,
  endOn: string,
  overrides: Parameters<typeof countEffectiveLeaveWorkdays>[2],
  isGlobalOrg: boolean,
  orgPackReady = true,
) {
  if (!orgPackReady || !startOn || !endOn || endOn < startOn || startOn.slice(0, 7) !== endOn.slice(0, 7)) {
    return null;
  }
  return countEffectiveLeaveWorkdays(startOn, endOn, overrides, 'mon_sat', !isGlobalOrg);
}

export function isValidSelfLeaveDays(kind: HrLeaveRequestKind, raw: string): boolean {
  if (!/^\d{1,3}(\.\d{1,2})?$/.test(raw)) return false;
  if (kind === 'unpaid_leave' && !HR_UNPAID_LEAVE_PRECISION_RE.test(raw)) return false;
  const [wholeRaw = '0', fracRaw = ''] = raw.split('.');
  const hundredths = Number(wholeRaw) * 100 + Number(fracRaw.padEnd(2, '0').slice(0, 2));
  return Number.isSafeInteger(hundredths) && hundredths > 0 && hundredths <= 3100;
}

export function buildDeterministicPayslipExplanation(
  p: HrPayslip,
  formatMoney: (value: string, currency?: string) => string,
  t: ReturnType<typeof useTranslations<'hrMy'>>,
  options?: { currency?: string | undefined; isGlobal?: boolean | undefined },
): string {
  const b = p.breakdown as unknown as PayrollBreakdown;
  const currency = normalizeHrCurrency(options?.currency ?? p.currency);
  const isGlobal =
    p.localizationPack !== undefined ? p.localizationPack === 'global' : options?.isGlobal === true;
  const { bonus: bonusAmount, retroPay: retroPayAmount, kpiCommission: kpiCommissionAmount = '0' } = splitBonusAndRetroPay(b, p.inputs);
  const reimbursementAmount = expenseReimbursementOf(b, p.inputs);
  const extrasTotal = toMoney(
    money(bonusAmount)
      .plus(money(retroPayAmount))
      .plus(money(kpiCommissionAmount))
      .plus(b.pay.allowances.reduce((acc, a) => acc.plus(money(a.paid)), money(0)))
      .plus(b.pay.overtime.reduce((acc, o) => acc.plus(money(o.pay)), money(0)))
      .plus(b.pay.nightWork ? money(b.pay.nightWork.pay) : money(0)),
  );
  const deductionsTotal = toMoney(
    money(b.deductions.advance).plus(money(b.deductions.damage)).plus(money(b.deductions.other)),
  );
  const extrasNote =
    !money(extrasTotal).isZero()
      ? t('payslips.explainExtras', { amount: formatMoney(extrasTotal, currency) })
      : '';
  const deductionsNote =
    !money(deductionsTotal).isZero()
      ? t('payslips.explainDeductions', { amount: formatMoney(deductionsTotal, currency) })
      : '';
  const reimbursementNote =
    money(reimbursementAmount).greaterThan(0)
      ? t('payslips.explainReimbursement', { amount: formatMoney(reimbursementAmount, currency) })
      : '';
  if (isGlobal) {
    return t('payslips.explainSummaryGlobal', {
      month: p.month,
      gross: formatMoney(p.figures.gross, currency),
      baseWage: formatMoney(b.pay.baseWage, currency),
      extrasNote,
      pit: formatMoney(p.figures.pit, currency),
      deductionsNote,
      reimbursementNote,
      net: formatMoney(p.figures.net, currency),
    });
  }
  return t('payslips.explainSummary', {
    month: p.month,
    gross: formatMoney(p.figures.gross, currency),
    baseWage: formatMoney(b.pay.baseWage, currency),
    extrasNote,
    insurance: formatMoney(p.figures.employeeInsurance, currency),
    pit: formatMoney(p.figures.pit, currency),
    deductionsNote,
    reimbursementNote,
    net: formatMoney(p.figures.net, currency),
  });
}

function statusVariant(status: HrLeaveRequestStatus): 'default' | 'secondary' | 'outline' | 'destructive' {
  if (status === 'approved') return 'default';
  if (status === 'rejected') return 'destructive';
  if (status === 'cancelled') return 'outline';
  return 'secondary';
}

export function SelfPayslipDetail({
  lineId,
  onClose,
  initialExplained = false,
  receipt = null,
  isGlobalOrg = false,
  currency: currencyProp,
}: {
  lineId: string;
  onClose: () => void;
  initialExplained?: boolean;
  receipt?: HrSelfPayslipReceiptView | null;
  isGlobalOrg?: boolean | undefined;
  currency?: string | undefined;
}) {
  const t = useTranslations('hrMy');
  const tp = useTranslations('hrPayroll');
  const f = useFormat();
  const orgCurrency = useOrgCurrency();
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const [explained, setExplained] = useState(initialExplained);
  const [pdfNotice, setPdfNotice] = useState<string | null>(null);

  const q = useQuery({
    ...orpc.hr.self.payslips.get.queryOptions({ input: { lineId } }),
    ...ONCE,
    gcTime: 0,
  });

  const lyExplainMut = useMutation({
    mutationFn: () => client.hr.self.payslips.explain({ lineId, lang }),
  });

  const pdfDownloadMut = useMutation({
    mutationFn: () => client.hr.self.payslips.pdf({ lineId }),
    onMutate: () => {
      setPdfNotice(null);
      return { startedOrg: getCurrentOrg() };
    },
    onSuccess: (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      downloadBase64File(res.filename, res.contentType, res.pdfBase64);
      setPdfNotice(res.filename);
      toast(t('payslips.pdfDownloaded', { filename: res.filename }), 'success');
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  if (q.isPending) return <TableSkeleton columns={2} rows={4} />;
  if (q.error) return <LoadError error={q.error} refetch={q.refetch} isFetching={q.isFetching} />;

  const p = q.data;
  const currency = normalizeHrCurrency(p.currency ?? currencyProp ?? orgCurrency);
  const isGlobalPayslip =
    p.localizationPack !== undefined ? p.localizationPack === 'global' : isGlobalOrg;
  const b = p.breakdown as unknown as PayrollBreakdown;
  const { bonus: bonusAmount, retroPay: retroPayAmount, kpiCommission: kpiCommissionAmount = '0' } = splitBonusAndRetroPay(b, p.inputs);
  const reimbursementAmount = expenseReimbursementOf(b, p.inputs);
  const line = (label: string, value: string, key: string, testId?: string) => (
    <TableRow key={key} data-testid={testId}>
      <TableCell>{label}</TableCell>
      <TableCell className={NUM}>{f.money(value, currency)}</TableCell>
    </TableRow>
  );

  return (
    <Card className="mt-4 block p-6 print:border-0 print:shadow-none" data-testid="hr-my-payslip-detail">
      <div className="mb-3 flex flex-wrap items-start justify-between gap-3 print:hidden">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-base font-medium">{t('payslips.open')}</h3>
          {isGlobalPayslip && (
            <Badge variant="outline" data-testid="hr-my-payslip-currency-badge">
              {currency}
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            className={PHONE_TARGET}
            loading={pdfDownloadMut.isPending}
            onClick={() => pdfDownloadMut.mutate()}
            data-testid="hr-my-payslip-pdf-download"
          >
            {t('payslips.downloadPdf')}
          </Button>
          <Button
            type="button"
            variant="outline"
            className={PHONE_TARGET}
            aria-expanded={explained}
            onClick={() => {
              const next = !explained;
              setExplained(next);
              if (
                next &&
                !lyExplainMut.isPending &&
                !lyExplainMut.data &&
                typeof client?.hr?.self?.payslips?.explain === 'function'
              ) {
                lyExplainMut.mutate();
              }
            }}
            data-testid="hr-my-payslip-explain"
          >
            {t('payslips.explainBtn')}
          </Button>
          <Button type="button" className={PHONE_TARGET} onClick={() => window.print()} data-testid="hr-my-payslip-print">
            {t('payslips.print')}
          </Button>
          <Button type="button" variant="ghost" className={PHONE_TARGET} onClick={onClose}>
            {t('payslips.close')}
          </Button>
        </div>
      </div>

      {pdfDownloadMut.error && (
        <div className="mb-3 print:hidden">
          <ErrorText>{errorMessage(pdfDownloadMut.error)}</ErrorText>
        </div>
      )}
      {pdfNotice && (
        <div className="mb-3 print:hidden" data-testid="hr-my-payslip-pdf-notice">
          <p className="text-xs text-muted-foreground">{t('payslips.pdfDownloaded', { filename: pdfNotice })}</p>
        </div>
      )}

      <p className="text-lg font-semibold">{p.employerName}</p>
      <p className="text-sm text-muted-foreground">{t('payslips.period', { month: p.month })}</p>
      <p className="mt-1 text-sm">{t('payslips.forEmployee', { name: p.employeeName })}</p>

      <div className="mt-4">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{t('payslips.itemCol')}</TableHead>
              <TableHead scope="col" className="text-right">
                {t('payslips.amountCol')}
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {line(tp('bd.baseWage'), b.pay.baseWage, 'base')}
            {b.pay.allowances.map((a, i) => line(a.label, a.paid, `a${i}`))}
            {b.pay.overtime.map((o, i) => line(tp('bd.overtime', { kind: tp(`dayKind.${o.dayKind}`), hours: o.hours }), o.pay, `o${i}`))}
            {b.pay.nightWork && line(tp('bd.night', { hours: b.pay.nightWork.hours }), b.pay.nightWork.pay, 'night')}
            {line(tp('bd.bonus'), bonusAmount, 'bonus')}
            {money(retroPayAmount).greaterThan(0) && line(tp('bd.retroPay'), retroPayAmount, 'retroPay', 'hr-my-payslip-retro-pay')}
            {money(kpiCommissionAmount).greaterThan(0) && line(tp('bd.kpiCommission'), kpiCommissionAmount, 'kpiCommission', 'hr-my-payslip-kpi-commission')}
            {line(tp('gross'), p.figures.gross, 'gross')}
            {!isGlobalPayslip && b.insurance.funds.map((fund) => line(tp(`fund.${fund.fund}`), fund.employee, fund.fund))}
            {line(isGlobalPayslip ? tp('bd.withholdingTax') : tp('bd.pit'), p.figures.pit, 'pit')}
            {line(tp('bd.advance'), b.deductions.advance, 'advance')}
            {line(tp('bd.damage'), b.deductions.damage, 'damage')}
            {line(tp('bd.other'), b.deductions.other, 'other')}
            {money(reimbursementAmount).greaterThan(0) && line(tp('bd.expenseReimbursement'), reimbursementAmount, 'expenseReimbursement', 'hr-my-payslip-expense-reimbursement')}
            <TableRow className="border-t font-semibold">
              <TableCell>{tp('net')}</TableCell>
              <TableCell className={NUM}>{f.money(p.figures.net, currency)}</TableCell>
            </TableRow>
          </TableBody>
        </Table>
      </div>

      {explained && (
        <div className="mt-4 space-y-2 rounded-md border bg-muted/40 p-3 text-sm print:hidden" data-testid="hr-my-payslip-explanation">
          <p className="text-xs font-medium text-muted-foreground">{t('payslips.explainTitle')}</p>
          <p className="mt-1">{buildDeterministicPayslipExplanation(p, f.money, t, { currency, isGlobal: isGlobalPayslip })}</p>
          {lyExplainMut.isPending && <p className="text-xs text-muted-foreground">{t('payslips.lyAsking')}</p>}
          {lyExplainMut.error && <ErrorText>{errorMessage(lyExplainMut.error)}</ErrorText>}
          {lyExplainMut.data?.ai === 'used' && lyExplainMut.data.text && (
            <div className="mt-2 rounded border bg-background p-2.5" data-testid="hr-my-payslip-ly-explanation">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="proposal">{t('payslips.aiDraftBadge')}</Badge>
                <p className="text-xs font-medium text-muted-foreground">{t('payslips.lyAnswerTitle')}</p>
              </div>
              <p className="mt-1 text-sm">{lyExplainMut.data.text}</p>
              <p className="mt-1 text-xs text-subtle-foreground">{t('payslips.lyDisclaimer')}</p>
            </div>
          )}
          {lyExplainMut.data &&
            lyExplainMut.data.ai !== 'used' &&
            lyExplainMut.data.ai !== 'quiet' && (
              <p className="text-xs text-subtle-foreground" data-testid="hr-my-payslip-ly-state">
                {t(`payslips.lyState.${lyExplainMut.data.ai}`)}
              </p>
            )}
        </div>
      )}
      {receipt && <HrSelfPayslipReceiptBar receipt={receipt} />}
    </Card>
  );
}

function HrMyOverviewSkeleton() {
  const tCommon = useTranslations('common');
  return (
    <div className="space-y-6" aria-busy="true" data-testid="hr-my-loading-skeleton">
      <span className="sr-only">{tCommon('loading')}</span>
      <div className="flex flex-wrap gap-2 border-b border-border pb-2">
        {[0, 1, 2, 3].map((idx) => (
          <Skeleton key={idx} className="h-8 w-28 rounded-md" />
        ))}
      </div>
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {[0, 1, 2, 3].map((idx) => (
          <Skeleton key={idx} className="h-20 w-full rounded-xl" />
        ))}
      </div>
      <div className="grid min-w-0 grid-cols-1 gap-6 xl:grid-cols-12">
        <Skeleton className="h-44 w-full rounded-xl xl:col-span-5" />
        <Skeleton className="h-44 w-full rounded-xl xl:col-span-7" />
      </div>
      <Skeleton className="h-64 w-full rounded-xl" />
    </div>
  );
}

function scheduleScrollArrival(
  selectorOrId: string,
  options: { isSelector?: boolean; focus?: boolean; onSettled?: () => void },
): () => void {
  if (typeof document === 'undefined') return () => undefined;
  let cancelled = false;
  let rafId: number | null = null;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let attempts = 0;

  const scheduleNext = (fn: () => void) => {
    if (typeof requestAnimationFrame === 'function') {
      rafId = requestAnimationFrame(fn);
    } else {
      timerId = setTimeout(fn, 0);
    }
  };

  const run = () => {
    rafId = null;
    timerId = null;
    if (cancelled) return;
    const el = options.isSelector
      ? document.querySelector(selectorOrId)
      : document.getElementById(selectorOrId);
    if (el) {
      scrollAndHighlightTarget(el, options.focus ? { focus: true } : undefined);
      options.onSettled?.();
      return;
    }
    attempts += 1;
    if (attempts >= 10) {
      options.onSettled?.();
      return;
    }
    scheduleNext(run);
  };

  scheduleNext(run);

  return () => {
    cancelled = true;
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId);
    }
    if (timerId !== null) {
      clearTimeout(timerId);
    }
  };
}

export type HrMyTab = 'overview' | 'attendance' | 'pay' | 'profile';

export function resolveHrMyTabParam(search: string, fallback: HrMyTab = 'overview'): HrMyTab {
  const qs = new URLSearchParams(search);
  const tabParam = qs.get('tab');
  if (tabParam === 'overview' || tabParam === 'attendance' || tabParam === 'pay' || tabParam === 'profile') {
    return tabParam;
  }
  if (tabParam === 'headcount_slots') return 'overview';
  if (tabParam === 'checkin' || tabParam === 'timesheet' || tabParam === 'shifts') return 'attendance';
  if (tabParam === 'payslips' || tabParam === 'staff_expenses' || tabParam === 'commissions') return 'pay';
  if (qs.get('timesheetPeriodId')) return 'attendance';
  if (qs.get('runId')) return 'pay';
  return fallback;
}

export function HrSelfServicePage({ initialTab }: { initialTab?: HrMyTab } = {}) {
  const t = useTranslations('hrMy');
  const th = useTranslations('hrEmployees');
  const f = useFormat();
  const pageOrgCurrency = useOrgCurrency();
  const teamListRef = useRef<HTMLUListElement>(null);
  const today = vietnamToday();
  const [activeTab, setActiveTab] = useState<HrMyTab>(() => {
    if (initialTab) return initialTab;
    if (typeof window !== 'undefined' && window.location) {
      return resolveHrMyTabParam(window.location.search, 'overview');
    }
    return 'overview';
  });
  const [year, setYear] = useState(today.slice(0, 4));
  const [startOn, setStartOn] = useState(today);
  const [endOn, setEndOn] = useState(today);
  const [kind, setKind] = useState<HrLeaveRequestKind>('annual_leave');
  const [days, setDays] = useState('1');
  const daysTouchedRef = useRef(false);
  const [reason, setReason] = useState('');
  const [hospitalDischargeOn, setHospitalDischargeOn] = useState('');
  const [bhxhCertificateNo, setBhxhCertificateNo] = useState('');
  const [leaveAiDrafted, setLeaveAiDrafted] = useState(false);
  const [otPrefill, setOtPrefill] = useState<HrOvertimeCardPrefill | null>(null);
  const [correctionPrefill, setCorrectionPrefill] = useState<HrAttendanceCorrectionPrefill | null>(null);
  const [advancePrefill, setAdvancePrefill] = useState<HrSelfAdvancePrefill | null>(null);
  const [profileChangePrefill, setProfileChangePrefill] = useState<HrSelfProfileChangePrefill | null>(null);
  const [employmentLetterPrefill, setEmploymentLetterPrefill] = useState<HrSelfEmploymentLetterPrefill | null>(null);
  const [lastSubmit, setLastSubmit] = useState<HrSelfLeaveSubmitResult | null>(null);
  const [leaveDrawerOpen, setLeaveDrawerOpen] = useState(false);
  const [teamNotes, setTeamNotes] = useState<Record<string, string>>({});
  const [openLineId, setOpenLineId] = useState<string | null>(null);

  const params = useParams({ strict: false }) as { slug?: string } | undefined;
  const slug = params?.slug || getCurrentOrg() || '';
  const meQ = useQuery({ ...orpc.me.get.queryOptions(), ...ONCE });
  const orgRole = meQ.data?.orgs.find((o) => o.slug === slug)?.role;
  const isOrgManagerRole = orgRole === 'owner' || orgRole === 'admin';
  const isMemberRole = orgRole === 'member';
  const currentUserId = meQ.data?.userId ?? null;

  const profileQ = useQuery({ ...orpc.hr.self.profile.get.queryOptions({ input: {} }), ...ONCE });
  const profile = profileQ.data;
  const linked = profile?.linked === true;
  const managesTeam = (profile?.managesDepartmentCount ?? 0) > 0;
  // Probe active work locations (STAFF_ROLES, HTTP 200 for members) to mount the branch expense queue
  // only for actual branch managers, avoiding HTTP 403 noise for regular employees.
  const branchLocationsProbeQ = useQuery({
    ...orpc.hr.workLocations.list.queryOptions({ input: { includeArchived: false } }),
    ...ONCE,
    enabled: Boolean(profile) && isMemberRole && Boolean(currentUserId),
    retry: false,
  });
  const managesBranch =
    Boolean(currentUserId) &&
    (branchLocationsProbeQ.data?.locations ?? []).some((loc) => loc.managerUserId === currentUserId);
  const managerConsoleProbeQ = useQuery({
    ...orpc.hr.team.managerConsole.read.queryOptions({ input: {} }),
    ...ONCE,
    gcTime: 0,
    enabled: Boolean(profile),
  });
  const managesTeamConsole = managerConsoleProbeQ.data?.managesTeam === true;
  const effectiveManagesTeam = managesTeam || managesTeamConsole;

  const orgDetailQ = useQuery({ ...orpc.org.get.queryOptions(), ...ONCE });
  const isGlobalOrg = orgDetailQ.data?.slug === slug && isGlobalPack(orgDetailQ.data);
  const balanceQ = useQuery({
    ...orpc.hr.self.leave.balance.queryOptions({ input: { year } }),
    ...ONCE,
    enabled: linked && /^\d{4}$/.test(year),
  });
  const leaveYear = /^\d{4}/.test(startOn) ? Number(startOn.slice(0, 4)) : Number(today.slice(0, 4));
  const selfHolidaysQ = useQuery({
    ...orpc.hr.self.holidays.list.queryOptions({ input: { year: leaveYear } }),
    ...ONCE,
    enabled: linked && Number.isInteger(leaveYear),
  });
  const compOffBalanceQ = useQuery({
    ...orpc.hr.self.compOff.balance.queryOptions({ input: { limit: 20 } }),
    ...ONCE,
    enabled: linked,
  });
  const requestsQ = useQuery({
    ...orpc.hr.self.leave.requests.queryOptions({ input: { scope: 'all' } }),
    ...ONCE,
    enabled: linked || managesTeam,
  });
  const payslipsQ = useQuery({
    ...orpc.hr.self.payslips.list.queryOptions({ input: { limit: 24 } }),
    ...ONCE,
    gcTime: 0,
    enabled: linked,
  });
  const payslipReceiptsQ = useQuery({
    ...orpc.hr.self.payslips.receipts.queryOptions({ input: {} }),
    ...ONCE,
    gcTime: 0,
    enabled: linked,
  });

  const refreshSelf = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.self.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.team.managerConsole.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.leaveRequests.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.leave.key() }),
    ]);

  const isBhxhKind = kind === 'sickness_bhxh' || kind === 'maternity_bhxh';
  const showVnBhxhFields = !isGlobalOrg && isBhxhKind;
  const submitMut = useMutation({
    mutationFn: () =>
      client.hr.self.leave.submit({
        startOn,
        endOn,
        kind,
        days,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
        ...(showVnBhxhFields && hospitalDischargeOn.trim() ? { hospitalDischargeOn: hospitalDischargeOn.trim() } : {}),
        ...(showVnBhxhFields && bhxhCertificateNo.trim() ? { bhxhCertificateNo: bhxhCertificateNo.trim() } : {}),
      }),
    onSuccess: async (res) => {
      setLastSubmit(res);
      setReason('');
      setHospitalDischargeOn('');
      setBhxhCertificateNo('');
      setLeaveAiDrafted(false);
      await refreshSelf();
    },
  });

  const cancelMut = useMutation({
    mutationFn: (requestId: string) => client.hr.self.leave.cancel({ requestId }),
    onSuccess: refreshSelf,
  });

  const approveL1Mut = useMutation({
    mutationFn: ({ requestId, note }: { requestId: string; note?: string }) =>
      client.hr.leaveRequests.approveL1({ requestId, ...(note ? { note } : {}) }),
    onSuccess: refreshSelf,
  });

  const rejectMut = useMutation({
    mutationFn: ({ requestId, note }: { requestId: string; note?: string }) =>
      client.hr.leaveRequests.reject({ requestId, ...(note ? { note } : {}) }),
    onSuccess: refreshSelf,
  });

  const orgPackReady = orgDetailQ.data?.slug === slug;
  const sameMonth = startOn.slice(0, 7) === endOn.slice(0, 7);
  const leaveSpanMetrics = useMemo(
    () => computeSelfLeaveSpanMetrics(startOn, endOn, selfHolidaysQ.data?.overrides, isGlobalOrg, orgPackReady),
    [startOn, endOn, selfHolidaysQ.data?.overrides, isGlobalOrg, orgPackReady],
  );

  useEffect(() => {
    if (!daysTouchedRef.current && leaveSpanMetrics && endOn > startOn) {
      setDays(String(Math.max(0.5, leaveSpanMetrics.workdays)));
    }
  }, [endOn, leaveSpanMetrics, startOn]);
  const canSubmit = linked && Boolean(startOn) && Boolean(endOn) && endOn >= startOn && sameMonth && isValidSelfLeaveDays(kind, days);
  const handleSubmit = (ev: FormEvent<HTMLFormElement>) => {
    ev.preventDefault();
    if (!canSubmit || submitMut.isPending) return;
    submitMut.mutate();
  };

  const jumpNonceRef = useRef(0);
  const [pendingJump, setPendingJump] = useState<{
    tab: HrMyTab;
    selectorOrId: string;
    isSelector: boolean;
    focus: boolean;
    nonce: number;
  } | null>(null);

  const queueTabJump = (
    targetTab: HrMyTab,
    selectorOrId: string,
    options?: { isSelector?: boolean; focus?: boolean },
  ) => {
    setActiveTab(targetTab);
    jumpNonceRef.current += 1;
    setPendingJump({
      tab: targetTab,
      selectorOrId,
      isSelector: options?.isSelector ?? false,
      focus: options?.focus ?? false,
      nonce: jumpNonceRef.current,
    });
  };

  const handleJumpToSection = (targetTab: 'pay' | 'profile', targetAnchor: string) => {
    if (teamPeek.open) {
      teamPeek.closePeek();
    }
    const id = targetAnchor.replace(/^#/, '');
    if (id) {
      queueTabJump(targetTab, id, { focus: true });
    } else {
      setActiveTab(targetTab);
      setPendingJump(null);
    }
  };

  const handleApplyLeaveDraft = (draft: HrSelfLeavePrefill) => {
    setStartOn(draft.startOn);
    setEndOn(draft.endOn);
    setKind(draft.kind);
    setDays(draft.days);
    daysTouchedRef.current = true;
    setReason(draft.reason);
    setLeaveAiDrafted(true);
    queueTabJump('attendance', 'hr-my-leave-form');
  };

  const handleApplyOvertimeDraft = (draft: HrSelfOvertimePrefill) => {
    setOtPrefill((prev) => ({
      version: (prev?.version ?? 0) + 1,
      ...draft,
    }));
    queueTabJump('attendance', 'hr-my-ot-form');
  };

  const handleApplyCorrectionDraft = (draft: HrSelfCorrectionPrefill) => {
    setCorrectionPrefill((prev) => ({
      version: (prev?.version ?? 0) + 1,
      ...draft,
      aiDrafted: true,
    }));
    queueTabJump('attendance', 'hr-my-correction-card');
  };

  const handleRowCorrectionPrefill = (row: HrAttendanceLogView) => {
    const inferredKind =
      row.checkedInAt === null && row.checkedOutAt !== null
        ? 'missed_checkin'
        : row.checkedOutAt === null
          ? 'missed_checkout'
          : 'time_adjustment';
    setCorrectionPrefill((prev) => ({
      version: (prev?.version ?? 0) + 1,
      attendanceDate: row.workDate,
      kind: inferredKind,
      requestedCheckIn: formatVietnamTime(row.checkedInAt) || '08:30',
      requestedCheckOut: formatVietnamTime(row.checkedOutAt) || '17:30',
      reason: row.note ?? '',
      aiDrafted: false,
    }));
    queueTabJump('attendance', 'hr-my-correction-card');
  };

  const handleApplySalaryAdvanceDraft = (draft: HrSelfSalaryAdvancePrefill) => {
    setAdvancePrefill({
      month: draft.month,
      amount: pageOrgCurrency === 'VND' ? draft.amount : '',
      installmentMonths: draft.installmentMonths,
      advanceReasonKind: draft.advanceReasonKind,
      reason: draft.reason,
      aiDrafted: true,
    });
    queueTabJump('pay', 'hr-self-advance-card');
  };

  const handleApplyProfileChangeDraft = (draft: HrSelfProfileChangeDraftPrefill) => {
    setProfileChangePrefill({
      key: Date.now(),
      requestKind: draft.requestKind,
      ...(draft.reason ? { reason: draft.reason } : {}),
    });
    queueTabJump('profile', '[data-testid="hr-my-profile-change-card"]', { isSelector: true });
  };

  const handleApplyEmploymentLetterDraft = (draft: HrSelfEmploymentLetterDraftPrefill) => {
    setEmploymentLetterPrefill({
      key: Date.now(),
      letterKind: draft.letterKind,
      includeSalary: draft.includeSalary,
      ...(draft.purpose ? { purpose: draft.purpose } : {}),
    });
    queueTabJump('profile', '[data-testid="hr-my-employment-letter-card"]', { isSelector: true });
  };

  const allRequests: readonly HrLeaveRequestView[] = requestsQ.data ?? [];
  const managedDeptIds = new Set((profile?.managedDepartments ?? []).map((d) => d.id));
  const myRequests = profile?.employeeId ? allRequests.filter((r) => r.employeeId === profile.employeeId) : [];
  const teamRequests = managesTeam
    ? allRequests.filter(
        (r) => r.employeeId !== profile?.employeeId && r.departmentId !== null && managedDeptIds.has(r.departmentId),
      )
    : [];
  const teamPeek = useListPeekNav({
    items: teamRequests,
    getId: (r) => r.id,
    containerRef: teamListRef,
    enabled: managesTeam && teamRequests.length > 0 && activeTab === 'attendance',
    resetKey: slug,
  });
  const activeTeamRequest = teamPeek.activeItem;

  useEffect(() => {
    approveL1Mut.reset?.();
    rejectMut.reset?.();
  }, [activeTeamRequest?.id, slug]);
  const payslips: readonly HrSelfPayslipSummary[] = payslipsQ.data ?? [];
  const receiptsByRunId = new Map<string, HrSelfPayslipReceiptView>(
    (payslipReceiptsQ.data ?? []).map((r) => [r.runId, r]),
  );
  const deepLinkedRunId =
    typeof window !== 'undefined' && window.location
      ? new URLSearchParams(window.location.search).get('runId')
      : null;
  const deepLinkedRunHandledRef = useRef<string | null>(null);
  useEffect(() => {
    if (!deepLinkedRunId || payslipsQ.isPending) return;
    if (deepLinkedRunHandledRef.current === deepLinkedRunId) return;
    const matched = payslips.find((p) => p.runId === deepLinkedRunId);
    if (matched) {
      deepLinkedRunHandledRef.current = deepLinkedRunId;
      setOpenLineId(matched.lineId);
      if (typeof document !== 'undefined') {
        scrollAndHighlightTarget(document.getElementById('hr-my-payslips-section'));
      }
    }
  }, [deepLinkedRunId, payslips, payslipsQ.isPending]);
  const deepLinkedTimesheetPeriodId = readDeepLinkedTimesheetPeriodId();
  useEffect(() => {
    if (!deepLinkedTimesheetPeriodId || !linked || activeTab !== 'attendance') return;
    return scheduleScrollArrival('hr-my-timesheet-card', {});
  }, [activeTab, deepLinkedTimesheetPeriodId, linked]);

  const deepLinkedStaffExpenses =
    typeof window !== 'undefined' && window.location
      ? new URLSearchParams(window.location.search).get('tab') === 'staff_expenses'
      : false;
  const deepLinkedCommissions =
    typeof window !== 'undefined' && window.location
      ? new URLSearchParams(window.location.search).get('tab') === 'commissions'
      : false;
  const deepLinkedHeadcountSlots =
    typeof window !== 'undefined' && window.location
      ? new URLSearchParams(window.location.search).get('tab') === 'headcount_slots'
      : false;
  useEffect(() => {
    if (!deepLinkedStaffExpenses || activeTab !== 'pay') return;
    if (!profile) return;
    // Branch queue handles its own scroll once its query resolves via scrollOnReady;
    // fallback here scrolls to the self staff expenses card for linked employees.
    if (linked) {
      const targetId =
        typeof document !== 'undefined' && document.getElementById('hr-branch-staff-expenses-queue')
          ? 'hr-branch-staff-expenses-queue'
          : 'hr-self-staff-expenses-card';
      return scheduleScrollArrival(targetId, { focus: true });
    }
    return undefined;
  }, [activeTab, deepLinkedStaffExpenses, linked, profile]);

  const openPayslip = openLineId ? payslips.find((p) => p.lineId === openLineId) : undefined;
  const openReceipt = openPayslip ? (receiptsByRunId.get(openPayslip.runId) ?? null) : null;

  const effectiveTab: HrMyTab = !initialTab && teamPeek.open ? 'attendance' : activeTab;

  useEffect(() => {
    if (!pendingJump || effectiveTab !== pendingJump.tab) return;
    const targetNonce = pendingJump.nonce;
    return scheduleScrollArrival(pendingJump.selectorOrId, {
      isSelector: pendingJump.isSelector,
      focus: pendingJump.focus,
      onSettled: () => setPendingJump((cur) => (cur?.nonce === targetNonce ? null : cur)),
    });
  }, [effectiveTab, pendingJump]);
  const latestPayslip = payslips[0];
  const pendingMyLeaveCount = myRequests.filter((r) => r.status === 'pending_l1' || r.status === 'pending_final').length;
  const pendingTeamLeaveCount = teamRequests.filter((r) => r.status === 'pending_l1').length;

  return (
    <PageCanvas>
      <PageHeader title={t('title')} subtitle={t('subtitle')} info={t('subtitleInfo')} />

      {meQ.isError && <LoadError error={meQ.error} refetch={meQ.refetch} isFetching={meQ.isFetching} />}
      {profileQ.isPending && <HrMyOverviewSkeleton />}
      {profileQ.error && <LoadError error={profileQ.error} refetch={profileQ.refetch} isFetching={profileQ.isFetching} />}
      {branchLocationsProbeQ.isError && (
        <LoadError
          error={branchLocationsProbeQ.error}
          refetch={branchLocationsProbeQ.refetch}
          isFetching={branchLocationsProbeQ.isFetching}
        />
      )}

      {profile && !linked && (
        <Card className="block p-4" data-testid="hr-my-unlinked">
          <h2 className="text-base font-medium text-foreground">{t('unlinkedTitle')}</h2>
          <p className="mt-1 text-sm text-subtle-foreground">{t('unlinkedHint')}</p>
        </Card>
      )}

      {profile && !linked && !effectiveManagesTeam && managesBranch && (
        <div className="space-y-6">
          {!isOrgManagerRole && (
            <HrHeadcountQuotaStrip
              key={`headcount-branch-${slug || 'default'}`}
              id="hr-my-headcount-quota"
              enabled={managesBranch}
              isOwnerOrAdmin={false}
              scrollOnReady={deepLinkedHeadcountSlots}
            />
          )}
          <HrStaffExpensesQueue
            key={slug || 'default'}
            mode="branch_self"
            scrollOnReady={deepLinkedStaffExpenses}
          />
        </div>
      )}

      {profile && (linked || effectiveManagesTeam || isOrgManagerRole) && (
        <Tabs
          value={effectiveTab}
          onValueChange={(next) => {
            const targetTab = next as HrMyTab;
            if (targetTab !== 'attendance' && teamPeek.open) {
              teamPeek.closePeek();
            }
            setPendingJump(null);
            setActiveTab(targetTab);
          }}
          className="space-y-6"
          data-testid="hr-my-tabs"
        >
          <TabsList variant="line" className="w-full justify-start overflow-x-auto border-b border-border pb-1.5 print:hidden" aria-label={t('tabs.label')}>
            <TabsTrigger value="overview" className="flex-none px-3" data-testid="hr-my-tab-overview">
              {t('tabs.overview')}
            </TabsTrigger>
            <TabsTrigger value="attendance" className="flex-none px-3" data-testid="hr-my-tab-attendance">
              {t('tabs.attendance')}
            </TabsTrigger>
            <TabsTrigger value="pay" className="flex-none px-3" data-testid="hr-my-tab-pay">
              {t('tabs.pay')}
            </TabsTrigger>
            <TabsTrigger value="profile" className="flex-none px-3" data-testid="hr-my-tab-profile">
              {t('tabs.profile')}
            </TabsTrigger>
          </TabsList>

          <TabsContent value="overview" className="space-y-6">
            {/* Top Action Zone */}
            <div className="space-y-6" data-testid="hr-my-action-hero">
              {linked && (
                <StatStrip columns={4} data-testid="hr-my-stat-strip">
                  <StatCard
                    label={t('leave.remaining')}
                    value={balanceQ.data?.balance?.remainingAnnualDays ?? '-'}
                  />
                  <StatCard
                    label={t('payslips.net')}
                    value={latestPayslip ? f.money(latestPayslip.net, latestPayslip.currency) : '-'}
                    {...(latestPayslip ? { hint: latestPayslip.month } : {})}
                  />
                  <StatCard
                    label={t('leave.myRequestsTitle')}
                    value={f.number(pendingMyLeaveCount)}
                  />
                  <StatCard
                    label={managesTeam ? t('teamQueue.title') : t('profile.department')}
                    value={managesTeam ? f.number(pendingTeamLeaveCount) : (profile.departmentName ?? t('profile.unassigned'))}
                  />
                </StatStrip>
              )}

              {(linked || isOrgManagerRole) && (
                <div className="grid min-w-0 grid-cols-1 gap-6 xl:grid-cols-12">
                  {linked && (
                    <div className="min-w-0 xl:col-span-5 [&>[data-slot=card]]:my-0 [&>[data-slot=card]]:h-full">
                      <HrAttendanceCheckinCard enabled={linked} onPrefillCorrection={handleRowCorrectionPrefill} />
                    </div>
                  )}
                  <div
                    className={cn(
                      'min-w-0 [&>[data-slot=card]]:my-0 [&>[data-slot=card]]:h-full',
                      linked ? 'xl:col-span-7' : 'xl:col-span-12',
                    )}
                  >
                    <HrSelfCoworkerCard
                      key={slug || 'default'}
                      linked={linked}
                      onApplyLeave={handleApplyLeaveDraft}
                      onApplyOvertime={handleApplyOvertimeDraft}
                      onApplyCorrection={handleApplyCorrectionDraft}
                      onApplySalaryAdvance={handleApplySalaryAdvanceDraft}
                      onApplyProfileChange={handleApplyProfileChangeDraft}
                      onApplyEmploymentLetter={handleApplyEmploymentLetterDraft}
                    />
                  </div>
                </div>
              )}

              <HrTeamManagerConsolePanel key={slug || 'default'} expectManagerConsole={managesTeam} />

              {(effectiveManagesTeam || managesBranch || isOrgManagerRole) && (
                <HrHeadcountQuotaStrip
                  key={`headcount-overview-${slug || 'default'}`}
                  id="hr-my-headcount-quota"
                  enabled={effectiveManagesTeam || managesBranch || isOrgManagerRole}
                  isOwnerOrAdmin={isOrgManagerRole}
                  scrollOnReady={deepLinkedHeadcountSlots}
                />
              )}

              {linked && (
                <HrSelfServiceHubPanel linked={linked} onJumpToSection={handleJumpToSection} />
              )}
            </div>

            {/* Responsive 2-Column Workspace Bento */}
            {(linked || managesTeam) && (
              <div
                className="grid min-w-0 grid-cols-1 gap-6 xl:grid-cols-2"
                data-testid="hr-my-workspace-bento"
              >
                {linked && (
                  <Card className="block min-w-0 p-4" data-testid="hr-my-profile">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h2 className="text-base font-medium text-balance text-foreground">{t('profile.title')}</h2>
                      <Badge variant={profile.status === 'active' ? 'default' : 'secondary'}>
                        {profile.status === 'ended' ? t('profile.statusEnded') : t('profile.statusActive')}
                      </Badge>
                    </div>
                    <dl className="mt-3 grid gap-3 border-t border-border/60 pt-3 text-sm sm:grid-cols-3">
                      <div>
                        <dt className="text-xs text-subtle-foreground">{t('profile.employeeName')}</dt>
                        <dd className="font-medium text-foreground" data-testid="hr-my-name">{profile.displayName}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-subtle-foreground">{t('profile.legalEntity')}</dt>
                        <dd>{profile.legalEntityName ?? t('profile.unassigned')}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-subtle-foreground">{t('profile.department')}</dt>
                        <dd>{profile.departmentName ?? t('profile.unassigned')}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-subtle-foreground">{t('profile.manager')}</dt>
                        <dd>{profile.departmentManagerName ?? t('profile.unassigned')}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-subtle-foreground">{t('profile.jobTitle')}</dt>
                        <dd>{profile.jobTitle ?? t('profile.unassigned')}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-subtle-foreground">{t('profile.hireDate')}</dt>
                        <dd>{profile.hireDate ? f.date(profile.hireDate) : t('profile.unassigned')}</dd>
                      </div>
                    </dl>
                  </Card>
                )}

                {linked && (
                  <div className="min-w-0 [content-visibility:auto] [contain-intrinsic-size:auto_320px] [&>[data-slot=card]]:my-0 [&>[data-slot=card]]:h-full">
                    <HrSelfPulseCard />
                  </div>
                )}
                {linked && (
                  <div className="min-w-0 [content-visibility:auto] [contain-intrinsic-size:auto_340px] [&>[data-slot=card]]:my-0 [&>[data-slot=card]]:h-full">
                    <HrSelfRecognitionDisciplineCard />
                  </div>
                )}
                <div className="min-w-0 [content-visibility:auto] [contain-intrinsic-size:auto_340px] [&>[data-slot=card]]:my-0 [&>[data-slot=card]]:h-full">
                  <HrSelfAppraisalCard linked={linked} managesTeam={managesTeam} />
                </div>
                <div className="min-w-0 [content-visibility:auto] [contain-intrinsic-size:auto_360px] [&>[data-slot=card]]:my-0 [&>[data-slot=card]]:h-full">
                  <HrOkrPanel mode="self" slug={slug} />
                </div>
                <div className="min-w-0 [content-visibility:auto] [contain-intrinsic-size:auto_360px] [&>[data-slot=card]]:my-0 [&>[data-slot=card]]:h-full">
                  <HrOneOnOnePanel mode="self" />
                </div>
                <div className="min-w-0 xl:col-span-2 [content-visibility:auto] [contain-intrinsic-size:auto_420px] [&>[data-slot=card]]:my-0">
                  <HrTeamDirectoryWorkspace mode="self" canViewCoverage={managesTeam} />
                </div>
              </div>
            )}
          </TabsContent>

          <TabsContent value="attendance" className="space-y-6">
            {linked && (
              <HrSelfTimesheetCard
                enabled={linked}
                onCreateCorrection={(month) => {
                  handleApplyCorrectionDraft({
                    attendanceDate: today.startsWith(month) ? today : `${month}-01`,
                    kind: 'time_adjustment',
                    requestedCheckIn: '08:30',
                    requestedCheckOut: '17:30',
                    reason: '',
                  });
                }}
              />
            )}
            {linked && <HrSelfShiftsCard enabled={linked} />}
            {linked && <HrSelfKioskPinCard enabled={linked} />}
            {linked && (
              <Card className="block space-y-4 p-4" data-testid="hr-my-leave-card">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="text-base font-medium text-foreground">{t('leave.title')}</h2>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  className={PHONE_TARGET}
                  onClick={() => setLeaveDrawerOpen(true)}
                  data-testid="hr-my-open-leave-drawer"
                >
                  {t('leave.openDrawerBtn')}
                </Button>
                <Label htmlFor="hr-my-leave-year">{t('leave.year')}</Label>
                <Input
                  id="hr-my-leave-year"
                  className={`w-24 ${PHONE_INPUT_TARGET}`}
                  inputMode="numeric"
                  value={year}
                  onChange={(ev) => setYear(ev.target.value.replace(/\D/g, '').slice(0, 4))}
                  data-testid="hr-my-leave-year"
                />
              </div>
            </div>
            <HrLeaveRequestDrawer
              open={leaveDrawerOpen}
              onOpenChange={setLeaveDrawerOpen}
              isGlobalOrg={isGlobalOrg}
              todayIso={today}
              onSubmitted={(res) => {
                setLastSubmit(res);
                void refreshSelf();
              }}
            />

            {balanceQ.isPending && <TableSkeleton columns={4} rows={1} />}
            {balanceQ.error && <LoadError error={balanceQ.error} refetch={balanceQ.refetch} isFetching={balanceQ.isFetching} />}
            {selfHolidaysQ.error && <LoadError error={selfHolidaysQ.error} refetch={selfHolidaysQ.refetch} isFetching={selfHolidaysQ.isFetching} />}
            {compOffBalanceQ.error && <LoadError error={compOffBalanceQ.error} refetch={compOffBalanceQ.refetch} isFetching={compOffBalanceQ.isFetching} />}
            {balanceQ.data && balanceQ.data.balance === null && (
              <p className="text-sm text-subtle-foreground">{t('leave.noEmploymentHint')}</p>
            )}
            {balanceQ.data?.balance && (
              <dl className="grid gap-3 rounded-md border p-3 text-sm sm:grid-cols-5" data-testid="hr-my-leave-balance">
                <div>
                  <dt className="text-xs text-subtle-foreground">{t('leave.totalEntitlement')}</dt>
                  <dd className="font-medium tabular-nums">{balanceQ.data.balance.totalEntitlementDays}</dd>
                </div>
                <div>
                  <dt className="text-xs text-subtle-foreground">{t('leave.takenAnnual')}</dt>
                  <dd className="tabular-nums">{balanceQ.data.balance.takenAnnualDays}</dd>
                </div>
                <div>
                  <dt className="text-xs text-subtle-foreground">{t('leave.remaining')}</dt>
                  <dd className="font-semibold tabular-nums" data-testid="hr-my-remaining-days">
                    {balanceQ.data.balance.remainingAnnualDays}
                  </dd>
                </div>
                <div>
                  <dt className="text-xs text-subtle-foreground">{t('leave.personalPaid')}</dt>
                  <dd className="tabular-nums">{balanceQ.data.balance.personalPaidDays}</dd>
                </div>
                {compOffBalanceQ.data && (
                  <div data-testid="hr-my-compoff-balance">
                    <dt className="text-xs text-subtle-foreground">{t('leave.compOffBalance')}</dt>
                    <dd className="font-semibold tabular-nums">
                      {t('leave.compOffBalanceUnit', {
                        days: compOffBalanceQ.data.availableLeaveDays,
                        hours: compOffBalanceQ.data.balanceHours,
                      })}
                    </dd>
                  </div>
                )}
                {Number(balanceQ.data.balance.sicknessBhxhDays) > 0 && (
                  <div>
                    <dt className="text-xs text-subtle-foreground">
                      {isGlobalOrg ? t('leave.kindsGlobal.sickness_bhxh') : t('leave.kinds.sickness_bhxh')}
                    </dt>
                    <dd className="tabular-nums">{balanceQ.data.balance.sicknessBhxhDays}</dd>
                  </div>
                )}
                {Number(balanceQ.data.balance.maternityBhxhDays) > 0 && (
                  <div>
                    <dt className="text-xs text-subtle-foreground">
                      {isGlobalOrg ? t('leave.kindsGlobal.maternity_bhxh') : t('leave.kinds.maternity_bhxh')}
                    </dt>
                    <dd className="tabular-nums">{balanceQ.data.balance.maternityBhxhDays}</dd>
                  </div>
                )}
              </dl>
            )}

            <form id="hr-my-leave-form" className="space-y-3 border-t pt-3" onSubmit={handleSubmit} data-testid="hr-my-leave-form">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-sm font-medium text-foreground">{t('leave.formTitle')}</h3>
                {leaveAiDrafted && (
                  <Badge variant="proposal" data-testid="hr-my-leave-ai-draft-badge">
                    {t('leave.aiDraftBadge')}
                  </Badge>
                )}
              </div>
              <div className="grid gap-3 sm:grid-cols-4">
                <div className="space-y-1">
                  <Label htmlFor="hr-my-start-on">{t('leave.startOn')}</Label>
                  <DateInput
                    id="hr-my-start-on"
                    inputClassName={PHONE_INPUT_TARGET}
                    value={startOn}
                    onChange={(v) => setStartOn(v)}
                    data-testid="hr-my-start-on"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-my-end-on">{t('leave.endOn')}</Label>
                  <DateInput
                    id="hr-my-end-on"
                    inputClassName={PHONE_INPUT_TARGET}
                    min={startOn}
                    value={endOn}
                    onChange={(v) => setEndOn(v)}
                    data-testid="hr-my-end-on"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-my-kind">{t('leave.kind')}</Label>
                  <NativeSelect
                    id="hr-my-kind"
                    className={`w-full ${PHONE_SELECT_TARGET}`}
                    value={kind}
                    onChange={(ev) => {
                      const next = ev.target.value as HrLeaveRequestKind;
                      setKind(next);
                      if (next !== 'sickness_bhxh' && next !== 'maternity_bhxh') {
                        setHospitalDischargeOn('');
                        setBhxhCertificateNo('');
                      }
                    }}
                    data-testid="hr-my-kind"
                  >
                    {HR_LEAVE_REQUEST_KINDS.map((k) => (
                      <NativeSelectOption key={k} value={k}>
                        {isGlobalOrg ? t(`leave.kindsGlobal.${k}`) : t(`leave.kinds.${k}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="hr-my-days">{t('leave.days')}</Label>
                  <Input
                    id="hr-my-days"
                    className={PHONE_INPUT_TARGET}
                    inputMode="decimal"
                    value={days}
                    onChange={(ev) => {
                      daysTouchedRef.current = true;
                      setDays(normalizeLeaveDaysInput(ev.target.value));
                    }}
                    data-testid="hr-my-days"
                  />
                </div>
              </div>
              {showVnBhxhFields && (
                <div className="grid gap-3 rounded-md border bg-muted/30 p-3 sm:grid-cols-2" data-testid="hr-my-bhxh-fields">
                  <div className="space-y-1">
                    <Label htmlFor="hr-my-hospital-discharge">{t('leave.hospitalDischargeOn')}</Label>
                    <DateInput
                      id="hr-my-hospital-discharge"
                      inputClassName={PHONE_INPUT_TARGET}
                      value={hospitalDischargeOn}
                      onChange={(v) => setHospitalDischargeOn(v)}
                      data-testid="hr-my-hospital-discharge"
                    />
                  </div>
                  <div className="space-y-1">
                    <Label htmlFor="hr-my-bhxh-cert">{t('leave.bhxhCertificateNo')}</Label>
                    <Input
                      id="hr-my-bhxh-cert"
                      className={PHONE_INPUT_TARGET}
                      maxLength={64}
                      placeholder={t('leave.bhxhCertificatePlaceholder')}
                      value={bhxhCertificateNo}
                      onChange={(ev) => setBhxhCertificateNo(ev.target.value)}
                      data-testid="hr-my-bhxh-cert"
                    />
                  </div>
                </div>
              )}
              <div className="flex flex-wrap items-end gap-3">
                <div className="min-w-60 flex-1 space-y-1">
                  <Label htmlFor="hr-my-reason">{t('leave.reason')}</Label>
                  <Input
                    id="hr-my-reason"
                    className={PHONE_INPUT_TARGET}
                    maxLength={2000}
                    placeholder={t('leave.reasonPlaceholder')}
                    value={reason}
                    onChange={(ev) => setReason(ev.target.value)}
                    data-testid="hr-my-reason"
                  />
                </div>
                <Button type="submit" className={PHONE_TARGET} loading={submitMut.isPending} disabled={!canSubmit} data-testid="hr-my-submit">
                  {t('leave.submit')}
                </Button>
              </div>
              {leaveSpanMetrics && (leaveSpanMetrics.excludedHolidayCount > 0 || leaveSpanMetrics.compensatoryWorkdayCount > 0) && (
                <p
                  className="rounded border border-border bg-muted/30 px-2 py-1 text-xs text-foreground"
                  data-testid="hr-my-leave-calendar-hint"
                >
                  {t('leave.calendarWorkdaysHint', {
                    workdays: String(leaveSpanMetrics.workdays),
                    holidays: String(leaveSpanMetrics.excludedHolidayCount),
                    compensatory: String(leaveSpanMetrics.compensatoryWorkdayCount),
                  })}
                </p>
              )}
              {kind === 'comp_off' &&
                compOffBalanceQ.data &&
                Number(days || '0') * Number(compOffBalanceQ.data.scheduledHoursPerDay || '8') >
                  Number(compOffBalanceQ.data.balanceHours || '0') && (
                  <p className="rounded border border-warning/40 bg-warning/10 px-2 py-1 text-xs text-foreground" data-testid="hr-my-compoff-insufficient-hint">
                    {t('leave.compOffInsufficientHint')}
                  </p>
                )}
              {submitMut.error && <ErrorText>{errorMessage(submitMut.error)}</ErrorText>}
              {lastSubmit && (
                <div className="space-y-1 text-xs" data-testid="hr-my-submit-feedback">
                  <p className="text-foreground">
                    {lastSubmit.status === 'pending_l1' ? t('leave.submittedL1') : t('leave.submittedFinal')}
                  </p>
                  {lastSubmit.overlapCount > 0 && (
                    <p className="rounded border border-warning/40 bg-warning/10 px-2 py-1 text-foreground" data-testid="hr-my-overlap-warning">
                      {t('leave.overlapWarning', { count: String(lastSubmit.overlapCount) })}
                    </p>
                  )}
                  {(lastSubmit.excludedHolidayCount ?? 0) > 0 && (
                    <p className="text-muted-foreground" data-testid="hr-my-leave-holiday-excluded-feedback">
                      {t('leave.excludedHolidaysFeedback', { count: String(lastSubmit.excludedHolidayCount ?? 0) })}
                    </p>
                  )}
                </div>
              )}
            </form>

            <div className="space-y-2 border-t pt-3">
              <h3 className="text-sm font-medium text-foreground">{t('leave.myRequestsTitle')}</h3>
              {cancelMut.error && <ErrorText>{errorMessage(cancelMut.error)}</ErrorText>}
              {requestsQ.error ? (
                <LoadError error={requestsQ.error} refetch={requestsQ.refetch} isFetching={requestsQ.isFetching} />
              ) : myRequests.length === 0 ? (
                <p className="text-sm text-subtle-foreground">{t('leave.myRequestsEmpty')}</p>
              ) : (
                <ul className="divide-y rounded-md border">
                  {myRequests.map((r) => {
                    const cancellable = r.status === 'pending_l1' || r.status === 'pending_final';
                    return (
                      <li key={r.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm" data-testid="hr-my-request-row">
                        <div className="space-y-0.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-medium">
                              {t('leave.dates', { start: f.date(r.startOn), end: f.date(r.endOn), days: r.days })}
                            </span>
                            <Badge variant="outline">{isGlobalOrg ? t(`leave.kindsGlobal.${r.kind}`) : t(`leave.kinds.${r.kind}`)}</Badge>
                            <Badge variant={statusVariant(r.status)}>{t(`leave.statuses.${r.status}`)}</Badge>
                          </div>
                          {!isGlobalOrg && (r.hospitalDischargeOn || r.bhxhCertificateNo) && (
                            <p className="text-xs text-subtle-foreground tabular-nums">
                              {[
                                r.hospitalDischargeOn ? t('leave.hospitalDischargeMeta', { date: f.date(r.hospitalDischargeOn) }) : null,
                                r.bhxhCertificateNo ? t('leave.bhxhCertificateMeta', { code: r.bhxhCertificateNo }) : null,
                              ]
                                .filter(Boolean)
                                .join(' · ')}
                            </p>
                          )}
                          {r.reason && <p className="text-xs text-subtle-foreground">{r.reason}</p>}
                          {r.decisionNote && <p className="text-xs text-muted-foreground">{r.decisionNote}</p>}
                        </div>
                        {cancellable && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className={PHONE_TARGET}
                            loading={cancelMut.isPending && cancelMut.variables === r.id}
                            onClick={() => cancelMut.mutate(r.id)}
                            data-testid="hr-my-cancel"
                          >
                            {t('leave.cancel')}
                          </Button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
              </Card>
            )}

            {managesTeam && (
              <Card className="block space-y-3 p-4" data-testid="hr-my-team-queue">
          <div>
            <h2 className="text-base font-medium text-foreground">{t('teamQueue.title')}</h2>
            <p className="mt-1 text-xs text-subtle-foreground">{t('teamQueue.subtitle')}</p>
          </div>
          {approveL1Mut.error && <ErrorText>{errorMessage(approveL1Mut.error)}</ErrorText>}
          {rejectMut.error && <ErrorText>{errorMessage(rejectMut.error)}</ErrorText>}
          {requestsQ.error ? (
            <LoadError error={requestsQ.error} refetch={requestsQ.refetch} isFetching={requestsQ.isFetching} />
          ) : teamRequests.length === 0 ? (
            <p className="text-sm text-subtle-foreground">{t('teamQueue.empty')}</p>
          ) : (
            <ul ref={teamListRef} className="divide-y rounded-md border">
              {teamRequests.map((r) => {
                const note = teamNotes[r.id]?.trim() || undefined;
                const pendingL1 = r.status === 'pending_l1';
                const selected = teamPeek.selectedId === r.id;
                return (
                  <li
                    key={r.id}
                    data-peek-row={r.id}
                    data-selected={selected ? 'true' : undefined}
                    onClick={(event) => teamPeek.onRowClick(r.id, event)}
                    className={cn(
                      'cursor-pointer space-y-2 px-3 py-3 text-sm transition-colors',
                      selected ? 'border-l-2 border-l-primary bg-primary/5' : 'hover:bg-muted/40',
                    )}
                    data-testid="hr-my-team-row"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-foreground">{r.employeeName}</span>
                        {r.departmentName && <Badge variant="outline">{r.departmentName}</Badge>}
                        <span>{t('leave.dates', { start: f.date(r.startOn), end: f.date(r.endOn), days: r.days })}</span>
                        <Badge variant="outline">{isGlobalOrg ? t(`leave.kindsGlobal.${r.kind}`) : t(`leave.kinds.${r.kind}`)}</Badge>
                        <Badge variant={statusVariant(r.status)}>{t(`leave.statuses.${r.status}`)}</Badge>
                      </div>
                      <Button
                        type="button"
                        size="xs"
                        variant="ghost"
                        data-peek-trigger={r.id}
                        data-testid="hr-my-team-peek-btn"
                        aria-label={th('peek.inspectOf', { name: r.employeeName })}
                        onClick={() => teamPeek.openPeek(r.id)}
                      >
                        {th('peek.inspect')}
                      </Button>
                    </div>
                    {!isGlobalOrg && (r.hospitalDischargeOn || r.bhxhCertificateNo) && (
                      <p className="text-xs text-subtle-foreground tabular-nums">
                        {[
                          r.hospitalDischargeOn ? t('leave.hospitalDischargeMeta', { date: f.date(r.hospitalDischargeOn) }) : null,
                          r.bhxhCertificateNo ? t('leave.bhxhCertificateMeta', { code: r.bhxhCertificateNo }) : null,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                    )}
                    {r.reason && <p className="text-xs text-subtle-foreground">{r.reason}</p>}
                    <HrTeammateOverlapAlert overlaps={r.teammateOverlaps} />
                    {pendingL1 && (
                      <div className="flex flex-wrap items-center gap-2">
                        <Input
                          className={`min-w-48 flex-1 ${PHONE_INPUT_TARGET}`}
                          aria-label={t('teamQueue.notePlaceholder')}
                          placeholder={t('teamQueue.notePlaceholder')}
                          value={teamNotes[r.id] ?? ''}
                          onChange={(ev) => setTeamNotes((cur) => ({ ...cur, [r.id]: ev.target.value }))}
                          data-testid="hr-my-team-note"
                        />
                        <Button
                          type="button"
                          size="sm"
                          className={PHONE_TARGET}
                          loading={approveL1Mut.isPending && approveL1Mut.variables?.requestId === r.id}
                          disabled={approveL1Mut.isPending || rejectMut.isPending}
                          onClick={() => approveL1Mut.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                          data-testid="hr-my-l1-approve"
                        >
                          {t('teamQueue.approveL1')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className={PHONE_TARGET}
                          loading={rejectMut.isPending && rejectMut.variables?.requestId === r.id}
                          disabled={approveL1Mut.isPending || rejectMut.isPending}
                          onClick={() => rejectMut.mutate({ requestId: r.id, ...(note ? { note } : {}) })}
                          data-testid="hr-my-l1-reject"
                        >
                          {t('teamQueue.reject')}
                        </Button>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          {activeTeamRequest ? (() => {
            const pendingL1 = activeTeamRequest.status === 'pending_l1';
            const note = teamNotes[activeTeamRequest.id]?.trim() || undefined;
            return (
              <HrApprovalPeekSheet
                peek={teamPeek}
                testId="hr-my-team-peek-sheet"
                title={activeTeamRequest.employeeName}
                description={t('leave.dates', {
                  start: f.date(activeTeamRequest.startOn),
                  end: f.date(activeTeamRequest.endOn),
                  days: activeTeamRequest.days,
                })}
                badges={
                  <>
                    <Badge variant="outline">{isGlobalOrg ? t(`leave.kindsGlobal.${activeTeamRequest.kind}`) : t(`leave.kinds.${activeTeamRequest.kind}`)}</Badge>
                    <Badge variant={statusVariant(activeTeamRequest.status)}>{t(`leave.statuses.${activeTeamRequest.status}`)}</Badge>
                  </>
                }
                fields={[
                  { label: th('peek.employee'), value: activeTeamRequest.employeeName },
                  ...(activeTeamRequest.departmentName
                    ? [{ label: th('peek.department'), value: activeTeamRequest.departmentName }]
                    : []),
                  { label: th('peek.status'), value: t(`leave.statuses.${activeTeamRequest.status}`) },
                  {
                    label: t('leave.kind'),
                    value: `${isGlobalOrg ? t(`leave.kindsGlobal.${activeTeamRequest.kind}`) : t(`leave.kinds.${activeTeamRequest.kind}`)} · ${t('leave.dates', {
                      start: f.date(activeTeamRequest.startOn),
                      end: f.date(activeTeamRequest.endOn),
                      days: activeTeamRequest.days,
                    })}`,
                  },
                  ...(!isGlobalOrg && activeTeamRequest.hospitalDischargeOn
                    ? [{ label: t('leave.hospitalDischargeOn'), value: f.date(activeTeamRequest.hospitalDischargeOn) }]
                    : []),
                  ...(!isGlobalOrg && activeTeamRequest.bhxhCertificateNo
                    ? [{ label: t('leave.bhxhCertificateNo'), value: activeTeamRequest.bhxhCertificateNo }]
                    : []),
                  ...(activeTeamRequest.reason ? [{ label: th('peek.reason'), value: activeTeamRequest.reason, span2: true }] : []),
                  ...(activeTeamRequest.teammateOverlaps?.length
                    ? [
                        {
                          label: th('overlapWarning', { count: String(activeTeamRequest.teammateOverlaps.length) }),
                          value: activeTeamRequest.teammateOverlaps
                            .map((o) => `${o.employeeName} (${o.startOn} - ${o.endOn})`)
                            .join(', '),
                          span2: true,
                        },
                      ]
                    : []),
                ]}
                noteSection={
                  pendingL1
                    ? {
                        id: `hr-my-team-peek-note-${activeTeamRequest.id}`,
                        value: teamNotes[activeTeamRequest.id] ?? '',
                        placeholder: t('teamQueue.notePlaceholder'),
                        onChange: (next) => setTeamNotes((cur) => ({ ...cur, [activeTeamRequest.id]: next })),
                        testId: 'hr-my-team-peek-note',
                      }
                    : null
                }
                errorMessage={
                  approveL1Mut.error || rejectMut.error ? errorMessage(approveL1Mut.error ?? rejectMut.error) : null
                }
                actions={
                  pendingL1
                    ? [
                        {
                          label: t('teamQueue.reject'),
                          variant: 'outline',
                          disabled: approveL1Mut.isPending || rejectMut.isPending,
                          loading: rejectMut.isPending && rejectMut.variables?.requestId === activeTeamRequest.id,
                          onClick: () => rejectMut.mutate({ requestId: activeTeamRequest.id, ...(note ? { note } : {}) }),
                          testId: 'hr-my-l1-peek-reject',
                        },
                        {
                          label: t('teamQueue.approveL1'),
                          variant: 'default',
                          disabled: approveL1Mut.isPending || rejectMut.isPending,
                          loading: approveL1Mut.isPending && approveL1Mut.variables?.requestId === activeTeamRequest.id,
                          onClick: () => approveL1Mut.mutate({ requestId: activeTeamRequest.id, ...(note ? { note } : {}) }),
                          testId: 'hr-my-l1-peek-approve',
                        },
                      ]
                    : []
                }
              />
            );
          })() : null}
              </Card>
            )}

            {(linked || managesTeam) && <HrAttendanceCorrectionCard linked={linked} managesTeam={managesTeam} prefill={correctionPrefill} />}
            {(linked || managesTeam) && <HrSelfOvertimeCard linked={linked} prefill={otPrefill} />}
          </TabsContent>

          <TabsContent value="pay" className="space-y-6">
            {linked && (
              <div id="hr-my-payslips" tabIndex={-1} className="rounded-xl outline-none">
              <Card id="hr-my-payslips-section" className="block space-y-3 p-4" data-testid="hr-my-payslips">
          <div>
            <h2 className="text-base font-medium text-foreground">{t('payslips.title')}</h2>
            <p className="mt-1 text-xs text-subtle-foreground">
              {isGlobalOrg ? t('payslips.subtitleGlobal') : t('payslips.subtitle')}
            </p>
          </div>
          {payslipReceiptsQ.error && <LoadError error={payslipReceiptsQ.error} refetch={payslipReceiptsQ.refetch} isFetching={payslipReceiptsQ.isFetching} />}
          {payslipsQ.isPending ? (
            <TableSkeleton columns={4} rows={2} />
          ) : payslipsQ.error ? (
            <LoadError error={payslipsQ.error} refetch={payslipsQ.refetch} isFetching={payslipsQ.isFetching} />
          ) : payslips.length === 0 ? (
            <Empty title={t('payslips.empty')} hint={t('payslips.emptyHint')} />
          ) : (
            <DataTable head={[t('payslips.month'), t('payslips.gross'), t('payslips.net'), '']} numeric={[1, 2]} stacked>
              {payslips.map((p) => {
                const receipt = receiptsByRunId.get(p.runId) ?? null;
                return (
                <TableRow key={p.lineId} data-testid="hr-my-payslip-row">
                  <TableCell className="font-medium tabular-nums">
                    {p.month}
                    <Badge className="ml-2" variant="secondary">
                      {t(`payslips.status.${p.status}`)}
                    </Badge>
                    {receipt && (
                      <Badge className="ml-2" variant={receiptStatusVariant(receipt.status)} data-testid="hr-my-payslip-row-receipt">
                        {t(`payslips.receiptStatus.${receipt.status}`)}
                      </Badge>
                    )}
                  </TableCell>
                  <TableCell data-label={t('payslips.gross')} className={NUM}>{f.money(p.gross, p.currency)}</TableCell>
                  <TableCell data-label={t('payslips.net')} className={NUM}>{f.money(p.net, p.currency)}</TableCell>
                  <TableCell className="text-right">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={PHONE_TARGET}
                      onClick={() => setOpenLineId(p.lineId)}
                      data-testid="hr-my-payslip-open"
                    >
                      {t('payslips.open')}
                    </Button>
                  </TableCell>
                </TableRow>
                );
              })}
            </DataTable>
          )}
          {openLineId && (
            <SelfPayslipDetail
              key={openLineId}
              lineId={openLineId}
              receipt={openReceipt}
              isGlobalOrg={isGlobalOrg}
              currency={orgDetailQ.data?.slug === slug ? orgDetailQ.data.baseCurrency : undefined}
              onClose={() => setOpenLineId(null)}
            />
          )}
              </Card>
              </div>
            )}

            {linked && <HrSelfAttendancePayCard enabled={linked} />}
            {linked && (
              <HrSelfCommissionStatementCard
                key={`self-comm-${slug || 'default'}`}
                enabled={linked}
                scrollOnReady={deepLinkedCommissions && !(managesTeam && isMemberRole)}
              />
            )}
            {managesTeam && isMemberRole && (
              <HrSalesCommissionWorkbench
                key={`dept-comm-${slug || 'default'}`}
                mode="department_self"
                currentUserId={currentUserId}
                currentEmployeeId={profile?.employeeId ?? null}
                isSoleOwnerOpc={false}
                scrollOnReady={deepLinkedCommissions}
              />
            )}
            {linked && <HrSelfCompensationCard />}
            {linked && !isGlobalOrg && (
              <div id="hr-my-pit" tabIndex={-1} className="rounded-xl outline-none">
                <HrSelfPitAuthorizationCard />
              </div>
            )}
            {linked && !isGlobalOrg && <HrSelfDependentsCard linked={linked} />}
            {(linked || managesTeam || managesBranch) && (
              <HrSelfAdvanceTripCards
                key={slug || 'default'}
                linked={linked}
                prefill={advancePrefill}
                showBranchStaffExpenseQueue={managesBranch}
                scrollBranchStaffExpenseQueue={deepLinkedStaffExpenses}
              />
            )}
          </TabsContent>

          <TabsContent value="profile" className="space-y-6">
            {linked && (
              <div id="hr-my-onboarding" tabIndex={-1} className="rounded-xl outline-none">
                <HrSelfOnboardingCard />
              </div>
            )}
            {linked && (
              <div id="hr-my-profile-letters" tabIndex={-1} className="rounded-xl outline-none">
                <HrSelfProfileLettersCard
                  linked={linked}
                  prefillProfileChange={profileChangePrefill}
                  prefillEmploymentLetter={employmentLetterPrefill}
                />
              </div>
            )}
            {linked && (
              <div id="hr-my-documents" tabIndex={-1} className="rounded-xl outline-none">
                <HrSelfEmployeeDocumentsCard isGlobalOrg={orgPackReady ? isGlobalOrg : undefined} />
              </div>
            )}
            {linked && <HrSelfCertificatesCard />}
            {linked && <HrSelfAssetsCard />}
            {linked && (
              <div id="hr-my-policies" tabIndex={-1} className="rounded-xl outline-none">
                <HrSelfPoliciesCard />
              </div>
            )}
            {linked && <HrSelfChatLinkCard />}
          </TabsContent>
        </Tabs>
      )}
    </PageCanvas>
  );
}
