// SPDX-License-Identifier: AGPL-3.0-only
// Stage 43 S43-3 (#12520, docs/plan/payroll.md section 45): record a job or pay change for one employee, with the before and
// after figures the server computes for the draft (Vietnam or Global), the deterministic risk checks, an optional written
// brief, and an optional contract addendum draft. The change is saved as a request; a person approves it (R3, second factor).
import { useEffect, useId, useRef, useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_JOB_PAY_CHANGE_KINDS,
  HR_JOB_PAY_CHANGE_PAY_BASES,
  vietnamToday,
  type HrDepartmentView,
  type HrEmployee,
  type HrJobPayChangeCheck,
  type HrJobPayChangeKind,
  type HrJobPayChangePayBasis,
  type HrJobPayChangePreviewInput,
  type HrJobPayChangePreviewResult,
  type HrJobPayChangeView,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import type { Locale } from '../../i18n/locale.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc } from '../../lib/api.ts';
import { isVnAddendumCurrency, normalizeHrCurrencyInput, sanitizeHrMoneyInput, useHrMoney } from '../../lib/hr-currency.ts';
import { DateInput } from '../date-input.tsx';
import type { HrContractSignSource } from '../hr-contract-sign-handoff.tsx';
import { ErrorText, LoadError, TableSkeleton } from '../ui.tsx';
import {
  HrJobPayChangeActions,
  HrJobPayChangeAddendumHandoff,
  HrJobPayChangeDetails,
  JOB_PAY_ONCE,
  JOB_PAY_STATUS_BADGE,
  refreshJobPayChanges,
} from './hr-job-pay-change-actions.tsx';

const TARGET = 'min-h-11';
const SELECT_TARGET = 'w-full max-w-full [&_select]:min-h-11';
// Each preview is an audited read of pay: wait until the person stops typing.
export const JOB_PAY_PREVIEW_DELAY_MS = 500;

type ChangeField = 'title' | 'department' | 'location' | 'manager' | 'pay';

// The fields each kind of change asks for; a field of another kind is never sent.
export const JOB_PAY_KIND_FIELDS: Record<HrJobPayChangeKind, readonly ChangeField[]> = {
  raise: ['pay'],
  promotion: ['title', 'department', 'manager', 'pay'],
  transfer: ['department', 'location', 'manager'],
  title_change: ['title'],
  manager_change: ['manager'],
  location_change: ['location'],
  pay_adjustment: ['pay'],
  // Ending probation writes new contract terms, which only the conversion form does.
  probation_conversion: [],
};

/** The first day of the month after an ISO date. */
export function firstOfNextMonth(isoDate: string): string {
  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  return month === 12 ? `${year + 1}-01-01` : `${year}-${String(month + 1).padStart(2, '0')}-01`;
}

export interface JobPayDraft {
  kind: HrJobPayChangeKind;
  effectiveOn: string;
  jobTitle: string;
  departmentId: string;
  locationId: string;
  managerId: string;
  payBasis: HrJobPayChangePayBasis;
  amount: string;
}

/** The addendum PDF prints a pay rate as dong per month and nothing else, so no other pay may be written into one. */
export function addendumCanState(
  preview: Pick<HrJobPayChangePreviewResult, 'hasPayChange' | 'localizationPack' | 'currency' | 'before' | 'after'>,
): boolean {
  if (!preview.hasPayChange) return true;
  return (
    preview.localizationPack === 'vn' &&
    isVnAddendumCurrency(preview.currency) &&
    preview.before.payBasis === 'monthly' &&
    preview.after.payBasis === 'monthly'
  );
}

/** What the server is asked about: only fields of this kind that differ from today's. Null while nothing changes or an amount is unclear. */
export function jobPayDraftInput(
  employee: Pick<HrEmployee, 'id' | 'jobTitle' | 'departmentId' | 'homeLocationId' | 'current'>,
  draft: JobPayDraft,
  currency: string,
  locale: Locale,
): HrJobPayChangePreviewInput | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.effectiveOn)) return null;
  const fields = JOB_PAY_KIND_FIELDS[draft.kind];
  const input: HrJobPayChangePreviewInput = {
    employeeId: employee.id,
    changeKind: draft.kind,
    effectiveOn: draft.effectiveOn,
  };
  const title = draft.jobTitle.trim();
  if (fields.includes('title') && title && title !== employee.jobTitle) input.newJobTitle = title;
  if (fields.includes('department') && draft.departmentId && draft.departmentId !== employee.departmentId) {
    input.newDepartmentId = draft.departmentId;
  }
  if (fields.includes('location') && draft.locationId && draft.locationId !== employee.homeLocationId) {
    input.newHomeLocationId = draft.locationId;
  }
  if (fields.includes('manager') && draft.managerId) input.newManagerEmployeeId = draft.managerId;
  if (fields.includes('pay')) {
    const basisChanged = draft.payBasis !== (employee.current?.payBasis ?? 'monthly');
    if (draft.amount.trim() !== '') {
      const amount = normalizeHrCurrencyInput(draft.amount, currency, locale);
      if (!/[1-9]/.test(amount)) return null;
      // Always with its basis: the terms in force on the effective date may be paid another way than today's.
      input.newPayBasis = draft.payBasis;
      if (draft.payBasis === 'hourly') input.newHourlyRate = amount;
      else if (draft.payBasis === 'piece_rate') input.newPieceRate = amount;
      else input.newBaseWage = amount;
    } else if (basisChanged) {
      // A new pay basis means nothing without its rate.
      return null;
    }
  }
  return Object.keys(input).length > 3 ? input : null;
}

const CHECK_BADGE: Record<HrJobPayChangeCheck['severity'], 'success' | 'warning' | 'destructive'> = {
  info: 'success',
  warn: 'warning',
  block: 'destructive',
};

type FigureKey = keyof HrJobPayChangePreviewResult['deltas'];
const FIGURES: Record<HrJobPayChangePreviewResult['localizationPack'], readonly FigureKey[]> = {
  vn: ['gross', 'employeeDeductions', 'taxWithholding', 'net', 'employerStatutoryCost', 'totalEmployerCost'],
  global: ['gross', 'employeeDeductions', 'net', 'totalEmployerCost'],
};

function ImpactCard({ preview, stale }: { preview: HrJobPayChangePreviewResult; stale: boolean }) {
  const t = useTranslations('hrEmployees.jobPayChange');
  const f = useFormat();
  const money = useHrMoney(preview.currency);
  const pack = preview.localizationPack;
  // The server previews piece-rate pay for one piece: that is no month, so only the rates are compared.
  if (preview.before.payBasis === 'piece_rate' || preview.after.payBasis === 'piece_rate') {
    const rateOf = ({ payBasis, baseWage, hourlyRate, pieceRate }: HrJobPayChangePreviewResult['before']) =>
      t(`rate.${payBasis}`, {
        amount: money.format((payBasis === 'hourly' ? hourlyRate : payBasis === 'piece_rate' ? pieceRate : baseWage) ?? '0'),
      });
    return (
      <div className="space-y-2 rounded-md border p-3 text-sm" aria-busy={stale} data-testid="hr-job-pay-change-rates">
        <h3 className="font-medium text-foreground">{t('impact.ratesTitle')}</h3>
        <p className="tabular-nums">{t('fromTo', { before: rateOf(preview.before), after: rateOf(preview.after) })}</p>
        <p className="text-xs text-muted-foreground">{t('impact.perPiece')}</p>
      </div>
    );
  }
  return (
    <div className="space-y-2 rounded-md border p-3" aria-busy={stale} data-testid="hr-job-pay-change-impact" data-pack={pack}>
      <h3 className="text-sm font-medium text-foreground">{t('impact.title')}</h3>
      <Table className="text-xs tabular-nums">
        <TableHeader>
          <TableRow>
            <TableHead>{t('impact.figure')}</TableHead>
            <TableHead className="text-right">{t('impact.before')}</TableHead>
            <TableHead className="text-right">{t('impact.after')}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {FIGURES[pack].map((key) => (
            <TableRow key={key} data-testid={`hr-job-pay-change-impact-${key}`}>
              <TableCell className="whitespace-normal">{t(`impact.${pack}.${key}`)}</TableCell>
              <TableCell className="text-right">{money.format(preview.before[key])}</TableCell>
              <TableCell className="text-right">
                <span className="font-medium text-foreground">{money.format(preview.after[key])}</span>
                <span className="block text-muted-foreground">{money.formatSigned(preview.deltas[key])}</span>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      <p className="text-xs text-muted-foreground">
        {/* Mid-month, so no time zone moves it into the month before. */}
        {t('impact.payrollMonth', { month: f.monthYear(`${preview.payrollEffectiveMonth}-15`) })}
      </p>
      {preview.isMidMonth && preview.hasPayChange && (
        <p className="text-xs text-muted-foreground" data-testid="hr-job-pay-change-mid-month">
          {t('impact.midMonth', { amount: money.formatSigned(preview.midMonthProRataDelta) })}
        </p>
      )}
    </div>
  );
}

export function HrJobPayChangeDrawer({
  employee,
  departments,
  employer,
  signEnabled,
  onConvertProbation,
  onClose,
}: {
  employee: HrEmployee;
  departments: readonly HrDepartmentView[];
  employer: HrContractSignSource['employer'];
  signEnabled: boolean;
  onConvertProbation: () => void;
  onClose: () => void;
}) {
  const t = useTranslations('hrEmployees.jobPayChange');
  const te = useTranslations('hrEmployees');
  const f = useFormat();
  const locale: Locale = useLocale() === 'vi' ? 'vi' : 'en';
  const id = useId();
  const money = useHrMoney();
  const [draft, setDraft] = useState<JobPayDraft>(() => ({
    kind: 'raise',
    effectiveOn: firstOfNextMonth(vietnamToday()),
    jobTitle: employee.jobTitle ?? '',
    departmentId: employee.departmentId ?? '',
    locationId: employee.homeLocationId ?? '',
    managerId: '',
    payBasis: employee.current?.payBasis ?? 'monthly',
    amount: '',
  }));
  const [note, setNote] = useState('');
  const [addendum, setAddendum] = useState(false);
  const [created, setCreated] = useState<HrJobPayChangeView | null>(null);
  // The form, with the button just pressed, is gone once the change is saved: focus goes to what replaced it.
  const resultRef = useRef<HTMLDivElement>(null);
  const saved = created !== null;
  useEffect(() => {
    if (saved) resultRef.current?.focus?.();
  }, [saved]);
  // The date field keeps its last full date while a new one is half typed, and puts it back on leaving: nothing may be
  // sent on that older date until the person says it is the one they want.
  const [dateText, setDateText] = useState<'complete' | 'typing' | 'left'>('complete');
  const patch = (next: Partial<JobPayDraft>) => setDraft((cur) => ({ ...cur, ...next }));
  const fields = JOB_PAY_KIND_FIELDS[draft.kind];

  const input = jobPayDraftInput(employee, draft, money.currency, locale);
  const inputKey = input === null ? '' : JSON.stringify(input);
  const [askedKey, setAskedKey] = useState('');
  useEffect(() => {
    const timer = setTimeout(() => setAskedKey(inputKey), JOB_PAY_PREVIEW_DELAY_MS);
    return () => clearTimeout(timer);
  }, [inputKey]);
  const asked = askedKey === '' ? null : (JSON.parse(askedKey) as HrJobPayChangePreviewInput);
  const settled = inputKey !== '' && askedKey === inputKey;
  const asking = asked !== null && created === null;

  const none: HrJobPayChangePreviewInput = { employeeId: employee.id, changeKind: draft.kind, effectiveOn: draft.effectiveOn };
  const previewQ = useQuery({
    ...orpc.hr.jobPayChange.preview.queryOptions({ input: asked ?? none }),
    ...JOB_PAY_ONCE,
    enabled: asking,
    retry: false,
  });
  // The checks are code: they answer the same with AI off, and use no AI budget.
  const checksQ = useQuery({
    ...orpc.hr.jobPayChange.brief.queryOptions({ input: { draft: asked ?? none, lang: locale, checksOnly: true } }),
    ...JOB_PAY_ONCE,
    enabled: asking,
    retry: false,
  });
  const locationsQ = useQuery({
    ...orpc.hr.workLocations.list.queryOptions({ input: { legalEntityId: employee.legalEntityId } }),
    ...JOB_PAY_ONCE,
    enabled: fields.includes('location'),
  });
  const peopleQ = useQuery({
    ...orpc.hr.payroll.employees.list.queryOptions({ input: { status: 'active', limit: 200 } }),
    ...JOB_PAY_ONCE,
    enabled: fields.includes('manager'),
  });
  const managers = (peopleQ.data ?? []).filter(
    (row) => row.id !== employee.id && row.legalEntityId === employee.legalEntityId,
  );
  const ownDepartments = departments.filter(
    (row) => row.archivedAt === null && row.legalEntityId === employee.legalEntityId,
  );

  const brief = useMutation({
    mutationFn: async (key: string) => ({
      key,
      result: await client.hr.jobPayChange.brief({ draft: JSON.parse(key) as HrJobPayChangePreviewInput, lang: locale }),
    }),
  });
  // A brief of an earlier draft is not about what the form says now.
  const briefResult = brief.data?.key === inputKey ? brief.data.result : null;

  const checks = asking ? (checksQ.data?.checks ?? []) : [];
  const blocked = checks.some((check) => check.severity === 'block');
  const ready =
    input !== null &&
    dateText === 'complete' &&
    settled &&
    previewQ.data !== undefined &&
    !previewQ.error &&
    checksQ.data !== undefined &&
    !blocked;

  const addendumOk = previewQ.data === undefined || addendumCanState(previewQ.data);
  const withAddendum = addendum && addendumOk;
  // The addendum record keeps only title and pay, so the paper names the other fields in its summary.
  const addendumSummary = (sent: HrJobPayChangePreviewInput): string => {
    const lines = [t('addendumSummary', { kind: t(`kinds.${sent.changeKind}`), date: f.date(sent.effectiveOn) })];
    const add = (label: string, before: string | null | undefined, after: string | undefined) =>
      lines.push(`${label}: ${before ? t('fromTo', { before, after: after ?? t('unknownName') }) : (after ?? t('unknownName'))}.`);
    if (sent.newDepartmentId) {
      add(t('newDepartment'), employee.departmentName, ownDepartments.find((row) => row.id === sent.newDepartmentId)?.name);
    }
    if (sent.newHomeLocationId) {
      const next = locationsQ.data?.locations.find((row) => row.id === sent.newHomeLocationId);
      add(t('newLocation'), employee.homeLocationName, next?.name);
    }
    if (sent.newManagerEmployeeId) {
      add(t('newManager'), null, managers.find((row) => row.id === sent.newManagerEmployeeId)?.displayName);
    }
    return lines.join(' ');
  };

  // Someone else may settle the change while this stays open: the newer of the two states is shown.
  const savedQ = useQuery({
    ...orpc.hr.jobPayChange.list.queryOptions({ input: { employeeId: employee.id, limit: 200 } }),
    ...JOB_PAY_ONCE,
    enabled: created !== null,
  });
  const onServer = savedQ.data?.items?.find((item) => item.id === created?.id);
  const shown = created !== null && onServer && onServer.updatedAt > created.updatedAt ? onServer : created;

  const submittedRef = useRef(false);
  const create = useMutation({
    mutationFn: (draftInput: HrJobPayChangePreviewInput) =>
      client.hr.jobPayChange.create({
        ...draftInput,
        ...(note.trim() ? { note: note.trim() } : {}),
        ...(withAddendum ? { createAddendumDraft: true, addendumSummary: addendumSummary(draftInput) } : {}),
      }),
    onSuccess: async (view) => {
      setCreated(view);
      await refreshJobPayChanges();
    },
    onError: () => {
      submittedRef.current = false;
    },
  });
  const submit = () => {
    if (!ready || input === null || submittedRef.current) return;
    submittedRef.current = true;
    create.mutate(input);
  };

  const today = vietnamToday();
  const presets = [
    { key: 'today', date: today },
    { key: 'nextMonth', date: firstOfNextMonth(today) },
  ] as const;
  const current = employee.current;
  const currentRate =
    current === null
      ? null
      : current.payBasis === 'hourly'
        ? current.hourlyRate
        : current.payBasis === 'piece_rate'
          ? current.pieceRate
          : current.baseWage;
  const amountUnclear =
    fields.includes('pay') &&
    draft.amount.trim() !== '' &&
    !/[1-9]/.test(normalizeHrCurrencyInput(draft.amount, money.currency, locale));

  return (
    <Sheet
      open
      onOpenChange={(next) => {
        if (!next && !create.isPending) onClose();
      }}
    >
      <SheetContent closeLabel={te('close')} className="sm:max-w-xl" data-testid="hr-job-pay-change-drawer">
        <SheetHeader>
          <SheetTitle>{t('title')}</SheetTitle>
          <SheetDescription>{t('subtitle', { name: employee.displayName })}</SheetDescription>
        </SheetHeader>
        {shown !== null ? (
          <SheetBody className="space-y-4">
            <div
              ref={resultRef}
              tabIndex={-1}
              className="space-y-3 rounded-md border p-3 outline-none"
              role="status"
              data-testid="hr-job-pay-change-result"
            >
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant={JOB_PAY_STATUS_BADGE[shown.status]}>{t(`statuses.${shown.status}`)}</Badge>
                <span className="text-sm font-medium text-foreground">{t(`kinds.${shown.changeKind}`)}</span>
                <span className="text-xs text-muted-foreground">
                  {t('effectiveOnDate', { date: f.date(shown.effectiveOn) })}
                </span>
              </div>
              <p className="text-sm text-muted-foreground">{t(`result.${shown.status}`)}</p>
              <HrJobPayChangeDetails change={shown} />
              <HrJobPayChangeActions
                change={shown}
                onChanged={(next) => setCreated((cur) => next ?? (cur ? { ...cur, status: 'applied' } : cur))}
              />
              {shown.contractAddendumId !== null && (
                <HrJobPayChangeAddendumHandoff
                  employee={employee}
                  employer={employer}
                  addendumId={shown.contractAddendumId}
                  status={shown.status}
                  signEnabled={signEnabled}
                />
              )}
            </div>
          </SheetBody>
        ) : (
          <SheetBody className="space-y-4">
            <div className="space-y-1">
              <Label htmlFor={`${id}-kind`}>{t('kind')}</Label>
              <NativeSelect
                id={`${id}-kind`}
                className={SELECT_TARGET}
                value={draft.kind}
                onChange={(ev) => patch({ kind: ev.target.value as HrJobPayChangeKind })}
                data-testid="hr-job-pay-change-kind"
              >
                {HR_JOB_PAY_CHANGE_KINDS.map((kind) => (
                  <NativeSelectOption key={kind} value={kind}>
                    {t(`kinds.${kind}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            {draft.kind === 'probation_conversion' && (
              <div className="space-y-2 rounded-md border p-3 text-sm" data-testid="hr-job-pay-change-probation">
                <p>{t('probationHint')}</p>
                <Button
                  type="button"
                  size="sm"
                  className={TARGET}
                  onClick={onConvertProbation}
                  data-testid="hr-job-pay-change-probation-open"
                >
                  {t('probationOpen')}
                </Button>
              </div>
            )}

            <div className="space-y-2">
              <Label htmlFor={`${id}-date`}>{t('effectiveOn')}</Label>
              <div className="flex flex-wrap gap-2">
                {presets.map((preset) => (
                  <Button
                    key={preset.key}
                    type="button"
                    size="sm"
                    variant={draft.effectiveOn === preset.date ? 'default' : 'outline'}
                    className={TARGET}
                    aria-pressed={draft.effectiveOn === preset.date}
                    onClick={() => {
                      setDateText('complete');
                      patch({ effectiveOn: preset.date });
                    }}
                    data-testid={`hr-job-pay-change-date-${preset.key}`}
                  >
                    {t(`presets.${preset.key}`)}
                  </Button>
                ))}
              </div>
              <div
                onInputCapture={() => setDateText('typing')}
                onBlur={() => setDateText((cur) => (cur === 'typing' ? 'left' : cur))}
              >
                <DateInput
                  id={`${id}-date`}
                  className={TARGET}
                  value={draft.effectiveOn}
                  onChange={(effectiveOn) => {
                    setDateText('complete');
                    patch({ effectiveOn });
                  }}
                  data-testid="hr-job-pay-change-date"
                />
              </div>
              {dateText === 'left' && (
                <div role="alert" className="flex flex-wrap items-center gap-2 text-xs" data-testid="hr-job-pay-change-date-incomplete">
                  <span className="text-destructive">{t('dateIncomplete')}</span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={TARGET}
                    onClick={() => setDateText('complete')}
                    data-testid="hr-job-pay-change-date-keep"
                  >
                    {t('keepDate', { date: f.date(draft.effectiveOn) })}
                  </Button>
                </div>
              )}
            </div>

            {fields.includes('title') && (
              <div className="space-y-1">
                <Label htmlFor={`${id}-title`}>{t('newJobTitle')}</Label>
                <Input
                  id={`${id}-title`}
                  className={TARGET}
                  value={draft.jobTitle}
                  maxLength={160}
                  onChange={(ev) => patch({ jobTitle: ev.target.value })}
                  data-testid="hr-job-pay-change-job-title"
                />
              </div>
            )}
            {fields.includes('department') && (
              <div className="space-y-1">
                <Label htmlFor={`${id}-department`}>{t('newDepartment')}</Label>
                <NativeSelect
                  id={`${id}-department`}
                  className={SELECT_TARGET}
                  value={draft.departmentId}
                  onChange={(ev) => patch({ departmentId: ev.target.value })}
                  data-testid="hr-job-pay-change-department"
                >
                  <NativeSelectOption value="">{t('keepCurrent')}</NativeSelectOption>
                  {ownDepartments.map((row) => (
                    <NativeSelectOption key={row.id} value={row.id}>
                      {row.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            )}
            {fields.includes('location') && (
              <div className="space-y-1">
                <Label htmlFor={`${id}-location`}>{t('newLocation')}</Label>
                <NativeSelect
                  id={`${id}-location`}
                  className={SELECT_TARGET}
                  value={draft.locationId}
                  onChange={(ev) => patch({ locationId: ev.target.value })}
                  data-testid="hr-job-pay-change-location"
                >
                  <NativeSelectOption value="">{t('keepCurrent')}</NativeSelectOption>
                  {(locationsQ.data?.locations ?? []).map((row) => (
                    <NativeSelectOption key={row.id} value={row.id}>
                      {row.name}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                {locationsQ.error && <ErrorText>{errorMessage(locationsQ.error)}</ErrorText>}
              </div>
            )}
            {fields.includes('manager') && (
              <div className="space-y-1">
                <Label htmlFor={`${id}-manager`}>{t('newManager')}</Label>
                <NativeSelect
                  id={`${id}-manager`}
                  className={SELECT_TARGET}
                  value={draft.managerId}
                  onChange={(ev) => patch({ managerId: ev.target.value })}
                  data-testid="hr-job-pay-change-manager"
                >
                  <NativeSelectOption value="">{t('keepCurrent')}</NativeSelectOption>
                  {managers.map((row) => (
                    <NativeSelectOption key={row.id} value={row.id}>
                      {row.jobTitle ? `${row.displayName} - ${row.jobTitle}` : row.displayName}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                {peopleQ.error && <ErrorText>{errorMessage(peopleQ.error)}</ErrorText>}
              </div>
            )}
            {fields.includes('pay') && (
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={`${id}-basis`}>{t('payBasis')}</Label>
                  <NativeSelect
                    id={`${id}-basis`}
                    className={SELECT_TARGET}
                    value={draft.payBasis}
                    onChange={(ev) => patch({ payBasis: ev.target.value as HrJobPayChangePayBasis, amount: '' })}
                    data-testid="hr-job-pay-change-basis"
                  >
                    {HR_JOB_PAY_CHANGE_PAY_BASES.map((basis) => (
                      <NativeSelectOption key={basis} value={basis}>
                        {te(`payBases.${basis}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${id}-amount`}>{t(`newAmount.${draft.payBasis}`, { currency: money.currency })}</Label>
                  <Input
                    id={`${id}-amount`}
                    className={`${TARGET} tabular-nums`}
                    inputMode="decimal"
                    autoComplete="off"
                    value={draft.amount}
                    aria-invalid={amountUnclear}
                    aria-describedby={`${id}-amount-hint`}
                    onChange={(ev) => patch({ amount: sanitizeHrMoneyInput(ev.target.value) })}
                    data-testid="hr-job-pay-change-amount"
                  />
                  <p
                    id={`${id}-amount-hint`}
                    className={`text-xs ${amountUnclear ? 'text-destructive' : 'text-muted-foreground'}`}
                  >
                    {amountUnclear
                      ? t('amountUnclear')
                      : current !== null && currentRate !== null
                        ? t('currentPay', { amount: t(`rate.${current.payBasis}`, { amount: money.format(currentRate) }) })
                        : null}
                  </p>
                </div>
              </div>
            )}
            <div className="space-y-1">
              <Label htmlFor={`${id}-note`}>{t('note')}</Label>
              <Input
                id={`${id}-note`}
                className={TARGET}
                value={note}
                maxLength={1000}
                onChange={(ev) => setNote(ev.target.value)}
                data-testid="hr-job-pay-change-note"
              />
            </div>
            <label htmlFor={`${id}-addendum`} className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
              <Checkbox
                id={`${id}-addendum`}
                checked={withAddendum}
                disabled={!addendumOk}
                aria-describedby={addendumOk ? undefined : `${id}-addendum-why`}
                onCheckedChange={(checked) => setAddendum(Boolean(checked))}
                data-testid="hr-job-pay-change-addendum-check"
              />
              {signEnabled ? t('withAddendumSign') : t('withAddendum')}
            </label>
            {!addendumOk && (
              <p id={`${id}-addendum-why`} className="text-xs text-muted-foreground" data-testid="hr-job-pay-change-addendum-why">
                {t('addendumMonthlyVndOnly')}
              </p>
            )}

            <section aria-label={t('impact.title')} className="space-y-3">
              {input === null ? (
                <p className="text-sm text-muted-foreground" data-testid="hr-job-pay-change-nothing">
                  {t('nothingYet')}
                </p>
              ) : previewQ.error && settled ? (
                <LoadError error={previewQ.error} refetch={previewQ.refetch} isFetching={previewQ.isFetching} />
              ) : previewQ.data && asking ? (
                <ImpactCard preview={previewQ.data} stale={!settled} />
              ) : (
                <TableSkeleton columns={3} rows={4} />
              )}
              {input !== null && settled && (
                <div className="space-y-2" data-testid="hr-job-pay-change-checks">
                  <h3 className="text-sm font-medium text-foreground">{t('checks.title')}</h3>
                  {checksQ.error ? (
                    <LoadError error={checksQ.error} refetch={checksQ.refetch} isFetching={checksQ.isFetching} />
                  ) : (
                    <ul className="space-y-2">
                      {checks.map((check) => (
                        <li key={check.code} className="space-y-1 text-xs" data-testid={`hr-job-pay-change-check-${check.code}`}>
                          <Badge variant={CHECK_BADGE[check.severity]}>
                            {t(`checks.codes.${check.code}`)}: {t(`checks.severities.${check.severity}`)}
                          </Badge>
                          {check.severity !== 'info' && <p>{locale === 'vi' ? check.summaryVi : check.summaryEn}</p>}
                        </li>
                      ))}
                    </ul>
                  )}
                  {blocked && (
                    <p role="alert" className="text-xs text-destructive" data-testid="hr-job-pay-change-blocked">
                      {t('checks.blocked')}
                    </p>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className={TARGET}
                    loading={brief.isPending}
                    disabled={brief.isPending}
                    onClick={() => brief.mutate(inputKey)}
                    data-testid="hr-job-pay-change-brief"
                  >
                    {t('brief.button')}
                  </Button>
                  {brief.error && <ErrorText>{errorMessage(brief.error)}</ErrorText>}
                  {briefResult && (
                    <div className="space-y-2 rounded-md border p-3 text-xs" data-testid="hr-job-pay-change-brief-result">
                      <Badge variant={briefResult.ai.ok ? 'proposal' : 'outline'}>
                        {briefResult.ai.ok ? t('brief.byAi') : t('brief.byRules')}
                      </Badge>
                      <p>{briefResult.summary}</p>
                      {[...briefResult.highlights, ...briefResult.nextActions].length > 0 && (
                        <ul className="list-disc space-y-1 pl-5">
                          {[...briefResult.highlights, ...briefResult.nextActions].map((line, index) => (
                            <li key={`${index}-${line}`}>{line}</li>
                          ))}
                        </ul>
                      )}
                      <p className="text-muted-foreground">{t('brief.humanDecides')}</p>
                    </div>
                  )}
                </div>
              )}
            </section>
            {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
          </SheetBody>
        )}
        <SheetFooter className="flex-row flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" className={TARGET} disabled={create.isPending} onClick={onClose}>
            {te('close')}
          </Button>
          {created === null && (
            <Button
              type="button"
              className={TARGET}
              loading={create.isPending}
              disabled={!ready || create.isPending}
              onClick={submit}
              data-testid="hr-job-pay-change-submit"
            >
              {t('submit')}
            </Button>
          )}
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
