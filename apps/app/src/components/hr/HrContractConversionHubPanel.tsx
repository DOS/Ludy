// SPDX-License-Identifier: AGPL-3.0-only
// Stage 28A Step 2 (#8749): Unified Probation Extension & Art. 20/25 Contract Conversion Hub UI
// with 1-click conversion confirmation sheet, statutory BLLD 2019 badges, and inline Ly audit banner.
import { useMutation, useQuery } from '@tanstack/react-query';
import { startTransition, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_ART20_EXCEPTION_CODES,
  HR_CONTRACT_FORMS,
  HR_CONTRACT_ONE_CLICK_MAX_ITEMS,
  HR_CONTRACT_TYPES,
  vietnamToday,
  type HrArt20ExceptionCode,
  type HrContractConversionAiAuditResult,
  type HrContractConversionAiState,
  type HrContractConversionBucket,
  type HrContractConversionHubItem,
  type HrContractConversionHubResult,
  type HrContractForm,
  type HrContractOneClickConvertItem,
  type HrContractOneClickConvertResult,
  type HrContractOneClickMode,
  type HrContractType,
  type LegalEntity,
} from '@ludy/kernel-contract';
import { addCalendarDaysIso, deriveFixedTermEndDateIso } from '@ludy/l10n-vn';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { DateInput } from '../date-input.tsx';
import { DataTable, Empty, ErrorText, Notice } from '../ui.tsx';
import { HrHubSkeleton } from './hr-skeletons.tsx';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { toast } from '../../lib/toast.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_SELECT = 'min-h-11 [&_select]:min-h-11';
const HORIZON_DAYS = 30;

export type HubFilterGroup = 'all' | 'probation' | 'art20_overdue' | 'must_indefinite' | 'expiring';

const HUB_FILTER_GROUPS: readonly HubFilterGroup[] = [
  'all',
  'probation',
  'art20_overdue',
  'must_indefinite',
  'expiring',
];

function isForbiddenError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { status?: unknown; code?: unknown; data?: { code?: unknown } };
  return rec.status === 403 || rec.code === 'FORBIDDEN' || rec.data?.code === 'FORBIDDEN';
}

function aiBadgeVariant(state: HrContractConversionAiState): 'brand' | 'warning' | 'secondary' {
  if (state === 'used') return 'brand';
  if (state === 'over_budget') return 'warning';
  return 'secondary';
}

function bucketBadgeVariant(
  bucket: HrContractConversionBucket,
): 'destructive' | 'warning' | 'secondary' {
  if (
    bucket === 'fixed_term_past_30d_auto_indefinite' ||
    bucket === 'probation_overdue'
  ) {
    return 'destructive';
  }
  if (
    bucket === 'fixed_term_within_30d_deadline' ||
    bucket === 'final_fixed_term_must_indefinite'
  ) {
    return 'warning';
  }
  return 'secondary';
}

function matchesFilterGroup(item: HrContractConversionHubItem, group: HubFilterGroup): boolean {
  if (group === 'all') return true;
  if (group === 'probation') {
    return item.bucket === 'probation_overdue' || item.bucket === 'probation_ending';
  }
  if (group === 'art20_overdue') {
    return (
      item.bucket === 'fixed_term_past_30d_auto_indefinite' ||
      item.bucket === 'fixed_term_within_30d_deadline'
    );
  }
  if (group === 'must_indefinite') {
    return (
      item.bucket === 'final_fixed_term_must_indefinite' ||
      item.bucket === 'fixed_term_past_30d_auto_indefinite' ||
      item.mustConvertToIndefinite
    );
  }
  return (
    item.bucket === 'fixed_term_expiring' ||
    item.bucket === 'fixed_term_within_30d_deadline' ||
    item.bucket === 'final_fixed_term_must_indefinite'
  );
}

function groupCount(
  items: readonly HrContractConversionHubItem[],
  group: HubFilterGroup,
): number {
  if (group === 'all') return items.length;
  return items.filter((item) => matchesFilterGroup(item, group)).length;
}

export interface OneClickSheetState {
  item: HrContractConversionHubItem;
  mode: HrContractOneClickMode;
  effectiveFrom: string;
  extendedUntil: string;
  contractType: HrContractType;
  contractForm: HrContractForm;
  termMonths: string;
  contractEndOn: string;
  useArt20Exception: boolean;
  art20ExceptionCode: HrArt20ExceptionCode | '';
  art20ExceptionNote: string;
  note: string;
}

export function buildOneClickSheetState(
  item: HrContractConversionHubItem,
  mode: HrContractOneClickMode,
  todayVn = vietnamToday(),
): OneClickSheetState {
  const nextAfterEffective = addCalendarDaysIso(item.effectiveFrom, 1) ?? todayVn;
  let effectiveFrom = todayVn > item.effectiveFrom ? todayVn : nextAfterEffective;
  if (mode === 'convert_probation' && item.probationEndOn !== null) {
    const dayAfterProb = addCalendarDaysIso(item.probationEndOn, 1) ?? todayVn;
    effectiveFrom = dayAfterProb > item.effectiveFrom ? dayAfterProb : nextAfterEffective;
  } else if ((mode === 'convert_contract' || mode === 'renew_contract') && item.contractEndOn !== null) {
    const dayAfterContract = addCalendarDaysIso(item.contractEndOn, 1) ?? todayVn;
    effectiveFrom = dayAfterContract > item.effectiveFrom ? dayAfterContract : nextAfterEffective;
  }

  let extendedUntil = '';
  if (mode === 'extend_probation') {
    if (
      item.maxProbationExtendedUntil !== null &&
      item.probationEndOn !== null &&
      item.maxProbationExtendedUntil > item.probationEndOn
    ) {
      extendedUntil = item.maxProbationExtendedUntil;
    } else if (item.probationEndOn !== null) {
      const baseDate =
        item.probationCapDays === null && todayVn > item.probationEndOn
          ? todayVn
          : item.probationEndOn;
      extendedUntil = addCalendarDaysIso(baseDate, 7) ?? todayVn;
    } else {
      extendedUntil = addCalendarDaysIso(todayVn, 7) ?? todayVn;
    }
    if (effectiveFrom > extendedUntil) {
      effectiveFrom = nextAfterEffective;
    }
  }

  let contractType: HrContractType = 'indefinite';
  if (mode === 'convert_probation') {
    contractType = item.mustConvertToIndefinite ? 'indefinite' : 'fixed_term';
  } else if (mode === 'renew_contract') {
    contractType =
      item.art20AutoIndefiniteTriggered || item.mustConvertToIndefinite
        ? 'indefinite'
        : 'fixed_term';
  } else if (mode === 'extend_probation') {
    contractType = item.contractType;
  }

  const convertingWithinActiveFixedTerm =
    mode === 'convert_probation' &&
    contractType === 'fixed_term' &&
    item.contractType === 'fixed_term' &&
    item.probationEndOn !== null &&
    item.contractEndOn !== null &&
    item.contractEndOn > effectiveFrom;
  const termMonths = contractType === 'fixed_term' ? String(item.termMonths ?? 12) : '';
  const contractEndOn = convertingWithinActiveFixedTerm
    ? item.contractEndOn!
    : contractType === 'fixed_term' && termMonths !== ''
      ? (deriveFixedTermEndDateIso(effectiveFrom, Number(termMonths)) ?? '')
      : '';

  return {
    item,
    mode,
    effectiveFrom,
    extendedUntil,
    contractType,
    contractForm:
      item.contractForm && item.contractForm !== 'oral' ? item.contractForm : 'electronic',
    termMonths,
    contractEndOn,
    useArt20Exception: false,
    art20ExceptionCode: '',
    art20ExceptionNote: '',
    note: '',
  };
}

export function buildOneClickConvertPayload(
  sheet: OneClickSheetState,
): HrContractOneClickConvertItem {
  const noteTrimmed = sheet.note.trim();
  const base: HrContractOneClickConvertItem = {
    employeeId: sheet.item.employeeId,
    mode: sheet.mode,
    expectedLatestEmploymentId: sheet.item.employmentId,
    ...(sheet.effectiveFrom ? { effectiveFrom: sheet.effectiveFrom } : {}),
    ...(noteTrimmed !== '' ? { note: noteTrimmed } : {}),
  };

  if (sheet.mode === 'extend_probation') {
    return {
      ...base,
      extendedUntil: sheet.extendedUntil,
    };
  }

  const parsedMonths =
    sheet.contractType === 'fixed_term' && /^\d+$/.test(sheet.termMonths.trim())
      ? Number(sheet.termMonths.trim())
      : null;

  return {
    ...base,
    contractType: sheet.contractType,
    contractForm: sheet.contractForm,
    ...(sheet.contractType === 'fixed_term' && parsedMonths !== null ? { termMonths: parsedMonths } : {}),
    ...(sheet.contractType !== 'indefinite' && sheet.contractEndOn.trim() !== ''
      ? { contractEndOn: sheet.contractEndOn.trim() }
      : {}),
    ...(sheet.contractType === 'fixed_term' &&
    sheet.useArt20Exception &&
    sheet.art20ExceptionCode !== ''
      ? {
          art20ExceptionCode: sheet.art20ExceptionCode,
          art20ExceptionNote: sheet.art20ExceptionNote.trim(),
        }
      : {}),
  };
}

export function getOneClickSheetValidation(sheet: OneClickSheetState): {
  confirmDisabled: boolean;
  missingExtendedUntil: boolean;
  missingArt20ExceptionCode: boolean;
  shortArt20ExceptionNote: boolean;
} {
  const missingExtendedUntil =
    sheet.mode === 'extend_probation' && sheet.extendedUntil.trim() === '';
  const needsArt20Inputs =
    sheet.mode !== 'extend_probation' &&
    sheet.contractType === 'fixed_term' &&
    sheet.useArt20Exception;
  const missingArt20ExceptionCode = needsArt20Inputs && sheet.art20ExceptionCode === '';
  const shortArt20ExceptionNote =
    needsArt20Inputs && sheet.art20ExceptionNote.trim().length < 5;
  return {
    confirmDisabled:
      missingExtendedUntil || missingArt20ExceptionCode || shortArt20ExceptionNote,
    missingExtendedUntil,
    missingArt20ExceptionCode,
    shortArt20ExceptionNote,
  };
}

export function isProbationItem(item: HrContractConversionHubItem): boolean {
  return item.bucket === 'probation_overdue' || item.bucket === 'probation_ending';
}

export function HrContractConversionHubPanel({
  entities,
  focus = '',
  dataOverride,
  errorOverride,
  initialAuditOverride,
  onInspectEmployee,
}: {
  entities?: readonly Pick<LegalEntity, 'id' | 'name'>[] | undefined;
  focus?: '' | 'probation' | 'expiring' | undefined;
  dataOverride?: HrContractConversionHubResult | undefined;
  errorOverride?: unknown;
  initialAuditOverride?: HrContractConversionAiAuditResult | null | undefined;
  onInspectEmployee?: ((employeeId: string) => void) | undefined;
}) {
  const uid = useId();
  const t = useTranslations('hrEmployees.contractConversionHub');
  const tHr = useTranslations('hrEmployees');
  const lang = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();

  const [legalEntityId, setLegalEntityId] = useState('');
  const [filterGroup, setFilterGroup] = useState<HubFilterGroup>(() =>
    focus === 'probation' ? 'probation' : focus === 'expiring' ? 'expiring' : 'all',
  );
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [sheetState, setSheetState] = useState<OneClickSheetState | null>(null);
  const [successNotice, setSuccessNotice] = useState<string | null>(null);

  useEffect(() => {
    if (focus === 'probation') setFilterGroup('probation');
    else if (focus === 'expiring') setFilterGroup('expiring');
  }, [focus]);

  const scopeKey = `${legalEntityId}:${lang}`;
  const scopeKeyRef = useRef(scopeKey);
  const auditReqRef = useRef(0);
  useEffect(() => {
    scopeKeyRef.current = scopeKey;
  }, [scopeKey]);

  const [auditState, setAuditState] = useState<{
    scopeKey: string;
    data: HrContractConversionAiAuditResult;
  } | null>(initialAuditOverride ? { scopeKey, data: initialAuditOverride } : null);

  const hubQuery = useQuery({
    ...orpc.hr.contract.conversionHub.queryOptions({
      input: {
        horizonDays: HORIZON_DAYS,
        ...(legalEntityId ? { legalEntityId } : {}),
      },
    }),
    enabled: dataOverride === undefined && errorOverride === undefined,
    ...ONCE,
  });

  const auditMut = useMutation({
    mutationFn: async (vars: {
      legalEntityId: string;
      lang: 'vi' | 'en';
      scopeKey: string;
      requestId: number;
    }) =>
      client.hr.contract.conversionAiAudit({
        horizonDays: HORIZON_DAYS,
        ...(vars.legalEntityId ? { legalEntityId: vars.legalEntityId } : {}),
        lang: vars.lang,
        withAi: true,
      }),
    onSuccess: (res, vars) => {
      if (vars.requestId !== auditReqRef.current || vars.scopeKey !== scopeKeyRef.current) return;
      setAuditState({ scopeKey: vars.scopeKey, data: res });
      toast(t('auditReadyToast'));
    },
    onError: (err, vars) => {
      if (vars.scopeKey !== scopeKeyRef.current) return;
      toast(errorMessage(err), 'error');
    },
  });

  const convertMut = useMutation({
    onMutate: () => setSuccessNotice(null),
    mutationFn: (items: HrContractOneClickConvertItem[]) =>
      client.hr.contract.oneClickConvert({ items }),
    onSuccess: async (res: HrContractOneClickConvertResult) => {
      setSheetState(null);
      setSelectedIds([]);
      const addendums = res.results.map((r) => r.addendumNumber).join(', ');
      const message = t('successNotice', {
        count: f.number(res.convertedCount),
        addendums,
      });
      setSuccessNotice(message);
      const invalidation = Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.hr.contract.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.hr.key() }),
      ]);
      toast(message, 'success', { holdUntil: invalidation });
      await invalidation;
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });

  const data = dataOverride ?? hubQuery.data;
  const queryError = errorOverride ?? hubQuery.error;
  const isPending = dataOverride === undefined && errorOverride === undefined && hubQuery.isPending;
  const entityOptions = entities ?? [];

  const auditError =
    auditMut.error && auditMut.variables?.scopeKey === scopeKey ? auditMut.error : undefined;
  const auditResult =
    auditState && auditState.scopeKey === scopeKey ? auditState.data : null;

  const visibleItems = useMemo(() => {
    if (!data) return [];
    const q = deferredSearchQuery.trim().toLowerCase();
    return data.items.filter((item) => {
      if (!matchesFilterGroup(item, filterGroup)) return false;
      if (!q) return true;
      return (
        item.displayName.toLowerCase().includes(q) ||
        item.employeeCode.toLowerCase().includes(q) ||
        (item.departmentName ?? '').toLowerCase().includes(q) ||
        (item.jobTitle ?? '').toLowerCase().includes(q) ||
        (item.latestAddendumNumber ?? '').toLowerCase().includes(q)
      );
    });
  }, [data, filterGroup, deferredSearchQuery]);

  const batchEligibleIds = useMemo(
    () =>
      visibleItems
        .filter((item) => !isProbationItem(item) && selectedIds.includes(item.employeeId))
        .map((item) => item.employeeId),
    [visibleItems, selectedIds],
  );

  if (
    dataOverride === undefined &&
    queryError &&
    isForbiddenError(queryError) &&
    !legalEntityId &&
    entityOptions.length <= 1
  ) {
    return null;
  }

  const openConfirmationSheet = (item: HrContractConversionHubItem, mode: HrContractOneClickMode) => {
    convertMut.reset();
    setSheetState(buildOneClickSheetState(item, mode));
  };

  const toggleSelect = (employeeId: string, checked: boolean) => {
    setSelectedIds((prev) => {
      if (!checked) return prev.filter((id) => id !== employeeId);
      if (prev.includes(employeeId) || prev.length >= HR_CONTRACT_ONE_CLICK_MAX_ITEMS) return prev;
      return [...prev, employeeId];
    });
  };

  const handleBatchConvertIndefinite = () => {
    if (!data || batchEligibleIds.length === 0) return;
    const itemMap = new Map(data.items.map((item) => [item.employeeId, item]));
    const payload: HrContractOneClickConvertItem[] = [];
    for (const employeeId of batchEligibleIds.slice(0, HR_CONTRACT_ONE_CLICK_MAX_ITEMS)) {
      const item = itemMap.get(employeeId);
      if (!item) continue;
      const built = buildOneClickSheetState(item, 'convert_contract');
      payload.push(buildOneClickConvertPayload(built));
    }
    if (payload.length > 0) {
      convertMut.mutate(payload);
    }
  };

  const capExceededLocally = Boolean(
    sheetState &&
      sheetState.mode === 'extend_probation' &&
      sheetState.item.maxProbationExtendedUntil !== null &&
      sheetState.extendedUntil !== '' &&
      sheetState.extendedUntil > sheetState.item.maxProbationExtendedUntil,
  );
  const sheetValidation = sheetState ? getOneClickSheetValidation(sheetState) : null;

  const addendumPreviewKey:
    | 'extend_probation'
    | 'convert_probation'
    | 'convert_contract'
    | 'renew_contract'
    | 'art20_override' = sheetState
    ? sheetState.useArt20Exception && sheetState.art20ExceptionCode !== ''
      ? 'art20_override'
      : sheetState.mode
    : 'convert_contract';

  return (
    <Card
      id="hr-contract-conversion-hub"
      className="block space-y-4 p-4 print:hidden"
      data-testid="hr-contract-conversion-hub-panel"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-foreground">{t('title')}</h2>
          <p className="mt-1 text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {batchEligibleIds.length > 0 && (
            <Button
              type="button"
              size="sm"
              className={`${PHONE_TARGET} min-h-11 max-w-full max-sm:h-auto max-sm:whitespace-normal`}
              loading={convertMut.isPending}
              onClick={handleBatchConvertIndefinite}
              data-testid="hr-contract-conversion-batch-btn"
            >
              {t('batchConvertBtn', { count: f.number(batchEligibleIds.length) })}
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={`${PHONE_TARGET} min-h-11`}
            loading={isPending || hubQuery.isFetching}
            onClick={() => {
              auditReqRef.current += 1;
              setAuditState(null);
              auditMut.reset();
              setSuccessNotice(null);
              void hubQuery.refetch();
            }}
            data-testid="hr-contract-conversion-refresh-btn"
          >
            {t('refreshBtn')}
          </Button>
          <Button
            type="button"
            size="sm"
            className={`${PHONE_TARGET} min-h-11 max-w-full max-sm:h-auto max-sm:whitespace-normal`}
            loading={auditMut.isPending}
            disabled={isPending || !data}
            onClick={() => {
              const requestId = ++auditReqRef.current;
              auditMut.mutate({
                legalEntityId,
                lang,
                scopeKey,
                requestId,
              });
            }}
            data-testid="hr-contract-conversion-audit-btn"
          >
            {auditMut.isPending ? t('auditingBtn') : t('auditBtn')}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-52 flex-1 space-y-1">
          <Label htmlFor={`${uid}-search`}>{t('searchLabel')}</Label>
          <Input
            id={`${uid}-search`}
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={t('searchPlaceholder')}
            className={`${PHONE_TARGET} min-h-11`}
            data-testid="hr-contract-conversion-search"
          />
        </div>

        {entityOptions.length > 1 && (
          <div className="min-w-0 max-w-full space-y-1">
            <Label htmlFor={`${uid}-entity`}>{t('entityLabel')}</Label>
            <NativeSelect
              id={`${uid}-entity`}
              value={legalEntityId}
              onChange={(e) => {
                const nextEntity = e.target.value;
                startTransition(() => {
                  setLegalEntityId(nextEntity);
                  setAuditState(null);
                  setSelectedIds([]);
                  setSuccessNotice(null);
                });
              }}
              className={`max-w-full ${PHONE_SELECT}`}
              data-testid="hr-contract-conversion-entity"
            >
              <NativeSelectOption value="">{t('allEntities')}</NativeSelectOption>
              {entityOptions.map((ent) => (
                <NativeSelectOption key={ent.id} value={ent.id}>
                  {ent.name}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        )}
      </div>

      {Boolean(queryError) && (
        <div role="alert" data-testid="hr-contract-conversion-error">
          <ErrorText>{errorMessage(queryError)}</ErrorText>
        </div>
      )}
      {auditError && (
        <div role="alert" data-testid="hr-contract-conversion-audit-error">
          <ErrorText>{errorMessage(auditError)}</ErrorText>
        </div>
      )}
      {convertMut.error && !sheetState && (
        <div role="alert" data-testid="hr-contract-conversion-action-error">
          <ErrorText>{errorMessage(convertMut.error)}</ErrorText>
        </div>
      )}
      {successNotice && (
        <div data-testid="hr-contract-conversion-hub-notice">
          <Notice>{successNotice}</Notice>
        </div>
      )}

      {isPending && !data && (
        <HrHubSkeleton columns={5} rows={3} testId="hr-contract-conversion-skeleton" />
      )}

      {data && (
        <div className="space-y-4">
          <StatStrip columns={4} data-testid="hr-contract-conversion-kpi-strip">
            <StatCard
              density="compact"
              label={t('kpi.past30d')}
              value={
                <span className="tabular-nums">
                  {f.number(data.summary.fixedTermPast30dAutoIndefiniteCount)}
                </span>
              }
              active={filterGroup === 'art20_overdue'}
              onClick={() =>
                startTransition(() =>
                  setFilterGroup((cur) => (cur === 'art20_overdue' ? 'all' : 'art20_overdue')),
                )
              }
              data-testid="hr-contract-conversion-kpi-past30"
            />
            <StatCard
              density="compact"
              label={t('kpi.mustIndefinite')}
              value={
                <span className="tabular-nums">
                  {f.number(data.summary.finalFixedTermMustIndefiniteCount)}
                </span>
              }
              active={filterGroup === 'must_indefinite'}
              onClick={() =>
                startTransition(() =>
                  setFilterGroup((cur) => (cur === 'must_indefinite' ? 'all' : 'must_indefinite')),
                )
              }
              data-testid="hr-contract-conversion-kpi-must-indefinite"
            />
            <StatCard
              density="compact"
              label={t('kpi.probation')}
              value={
                <span className="tabular-nums">
                  {f.number(data.summary.probationOverdueCount + data.summary.probationEndingCount)}
                </span>
              }
              active={filterGroup === 'probation'}
              onClick={() =>
                startTransition(() =>
                  setFilterGroup((cur) => (cur === 'probation' ? 'all' : 'probation')),
                )
              }
              data-testid="hr-contract-conversion-kpi-probation"
            />
            <StatCard
              density="compact"
              label={t('kpi.expiring30d')}
              value={
                <span className="tabular-nums">
                  {f.number(
                    data.summary.fixedTermWithin30dDeadlineCount + data.summary.fixedTermExpiringCount,
                  )}
                </span>
              }
              active={filterGroup === 'expiring'}
              onClick={() =>
                startTransition(() =>
                  setFilterGroup((cur) => (cur === 'expiring' ? 'all' : 'expiring')),
                )
              }
              data-testid="hr-contract-conversion-kpi-expiring"
            />
          </StatStrip>

          <SegmentedControl
            value={filterGroup}
            onValueChange={(next) =>
              startTransition(() => setFilterGroup(next as HubFilterGroup))
            }
            aria-label={t('title')}
            className="flex h-auto max-w-full flex-wrap"
            data-testid="hr-contract-conversion-filters"
          >
            {HUB_FILTER_GROUPS.map((group) => {
              const labelKey =
                group === 'all'
                  ? 'filters.all'
                  : group === 'probation'
                    ? 'filters.probation'
                    : group === 'art20_overdue'
                      ? 'filters.art20Overdue'
                      : group === 'must_indefinite'
                        ? 'filters.mustIndefinite'
                        : 'filters.expiring';
              return (
                <SegmentedControlItem
                  key={group}
                  value={group}
                  className="h-auto min-h-7 max-md:min-h-11 whitespace-normal py-1 text-left sm:text-center"
                  data-testid={`hr-contract-conversion-filter-${group}`}
                >
                  {t(labelKey, { count: f.number(groupCount(data.items, group)) })}
                </SegmentedControlItem>
              );
            })}
          </SegmentedControl>

          {visibleItems.length === 0 ? (
            <Empty title={t('emptyTitle')} hint={t('emptyHint')} compact />
          ) : (
            <div data-testid="hr-contract-conversion-table">
              <DataTable
                stacked
                head={[
                  t('cols.select'),
                  t('cols.employee'),
                  t('cols.contractAndDeadline'),
                  t('cols.statutoryStatus'),
                  t('cols.actions'),
                ]}
              >
                {visibleItems.map((item) => {
                  const probation = isProbationItem(item);
                  const canExtendProbation =
                    probation &&
                    !item.probationExceedsCap &&
                    (item.probationCapDays === null || (item.probationRemainingCapDays ?? 0) > 0);
                  const checked = selectedIds.includes(item.employeeId);
                  const deltaBadgeText =
                    item.daysDelta < 0
                      ? t('overdueDays', { days: f.number(Math.abs(item.daysDelta)) })
                      : item.daysDelta === 0
                        ? t('dueToday')
                        : t('daysRemaining', { days: f.number(item.daysDelta) });

                  return (
                    <TableRow
                      key={item.employeeId}
                      data-testid={`hr-contract-conversion-row-${item.employeeId}`}
                    >
                      <TableCell data-label={t('cols.select')}>
                        <label
                          htmlFor={`${uid}-sel-${item.employeeId}`}
                          className="inline-flex min-h-11 min-w-11 cursor-pointer items-center justify-center"
                        >
                          <Checkbox
                            id={`${uid}-sel-${item.employeeId}`}
                            checked={checked}
                            disabled={
                              probation ||
                              (!checked && selectedIds.length >= HR_CONTRACT_ONE_CLICK_MAX_ITEMS)
                            }
                            aria-label={t('selectEmployeeAria', { name: item.displayName })}
                            onCheckedChange={(val) => toggleSelect(item.employeeId, val === true)}
                            data-testid={`hr-contract-conversion-select-${item.employeeId}`}
                          />
                        </label>
                      </TableCell>
                      <TableCell data-label={t('cols.employee')}>
                        <div className="space-y-0.5">
                          <div className="font-medium text-foreground">{item.displayName}</div>
                          <p className="text-xs text-muted-foreground tabular-nums">
                            {item.employeeCode}
                            {' - '}
                            {[item.departmentName, item.jobTitle].filter(Boolean).join(' - ') ||
                              t('noDept')}
                          </p>
                        </div>
                      </TableCell>
                      <TableCell data-label={t('cols.contractAndDeadline')}>
                        <div className="space-y-1 text-xs tabular-nums">
                          <div className="font-medium text-foreground">
                            {t(`contractTypeShort.${item.contractType}`)}
                            {item.consecutiveFixedTermCount > 0 && (
                              <span className="ml-1.5 text-muted-foreground">
                                ({t('fixedTermSeqHint', { count: f.number(item.consecutiveFixedTermCount) })})
                              </span>
                            )}
                          </div>
                          {item.probationEndOn && (
                            <p className="text-muted-foreground">
                              {t('probationEndHint', { date: f.date(item.probationEndOn) })}
                            </p>
                          )}
                          {item.contractEndOn && (
                            <p className="text-muted-foreground">
                              {t('contractEndHint', { date: f.date(item.contractEndOn) })}
                            </p>
                          )}
                          {item.conversionDeadlineOn && (
                            <p className="text-muted-foreground">
                              {t('deadlineHint', { date: f.date(item.conversionDeadlineOn) })}
                            </p>
                          )}
                          {item.latestAddendumNumber && (
                            <Badge variant={item.latestAddendumStatus === 'issued' ? 'success' : 'secondary'}>
                              {t(
                                item.latestAddendumStatus === 'issued'
                                  ? 'badges.issuedAddendum'
                                  : 'badges.draftAddendum',
                                { number: item.latestAddendumNumber },
                              )}
                            </Badge>
                          )}
                        </div>
                      </TableCell>
                      <TableCell data-label={t('cols.statutoryStatus')}>
                        <div className="space-y-1.5">
                          <div className="flex flex-wrap gap-1">
                            <Badge
                              variant={bucketBadgeVariant(item.bucket)}
                              data-testid={`hr-contract-conversion-bucket-${item.bucket}`}
                            >
                              {t(`buckets.${item.bucket}`)}
                            </Badge>
                            <Badge variant="outline">{deltaBadgeText}</Badge>
                            {probation ? (
                              item.probationCapDays !== null && (
                                <Badge variant="secondary" data-testid="hr-contract-conversion-art25-badge">
                                  {t('badges.art25Law')}
                                </Badge>
                              )
                            ) : (
                              <Badge variant="secondary" data-testid="hr-contract-conversion-art20-badge">
                                {t('badges.art20Law')}
                              </Badge>
                            )}
                            {item.art20AutoIndefiniteTriggered && (
                              <Badge variant="destructive">{t('badges.art20AutoIndefinite')}</Badge>
                            )}
                            {!item.art20AutoIndefiniteTriggered && item.mustConvertToIndefinite && (
                              <Badge variant="warning">{t('badges.mustIndefinite')}</Badge>
                            )}
                            {probation && item.probationCapDays !== null && (
                              <Badge variant={item.probationExceedsCap ? 'destructive' : 'outline'}>
                                {item.probationExceedsCap
                                  ? t('badges.probationCapExceeded', {
                                      used: f.number(item.probationUsedDays ?? 0),
                                      cap: f.number(item.probationCapDays),
                                    })
                                  : t('badges.probationCapRemaining', {
                                      days: f.number(item.probationRemainingCapDays ?? 0),
                                      cap: f.number(item.probationCapDays),
                                    })}
                              </Badge>
                            )}
                          </div>
                          <p className="text-xs text-muted-foreground">{item.statutoryReason}</p>
                        </div>
                      </TableCell>
                      <TableCell className="text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          {probation ? (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                className={`${PHONE_TARGET} min-h-11`}
                                onClick={() => openConfirmationSheet(item, 'convert_probation')}
                                data-testid={`hr-contract-conversion-convert-probation-${item.employeeId}`}
                              >
                                {t('actions.convertProbation')}
                              </Button>
                              {canExtendProbation && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className={`${PHONE_TARGET} min-h-11`}
                                  onClick={() => openConfirmationSheet(item, 'extend_probation')}
                                  data-testid={`hr-contract-conversion-extend-probation-${item.employeeId}`}
                                >
                                  {t('actions.extendProbation')}
                                </Button>
                              )}
                            </>
                          ) : item.art20AutoIndefiniteTriggered || item.mustConvertToIndefinite ? (
                            <Button
                              type="button"
                              size="sm"
                              className={`${PHONE_TARGET} min-h-11`}
                              onClick={() => openConfirmationSheet(item, 'convert_contract')}
                              data-testid={`hr-contract-conversion-convert-indefinite-${item.employeeId}`}
                            >
                              {t('actions.convertIndefinite')}
                            </Button>
                          ) : (
                            <>
                              <Button
                                type="button"
                                size="sm"
                                className={`${PHONE_TARGET} min-h-11`}
                                onClick={() => openConfirmationSheet(item, 'renew_contract')}
                                data-testid={`hr-contract-conversion-renew-${item.employeeId}`}
                              >
                                {t('actions.renewContract')}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className={`${PHONE_TARGET} min-h-11`}
                                onClick={() => openConfirmationSheet(item, 'convert_contract')}
                                data-testid={`hr-contract-conversion-convert-indefinite-${item.employeeId}`}
                              >
                                {t('actions.convertIndefinite')}
                              </Button>
                            </>
                          )}
                          {onInspectEmployee && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className={`${PHONE_TARGET} min-h-11`}
                              onClick={() => onInspectEmployee(item.employeeId)}
                              data-testid={`hr-contract-conversion-inspect-${item.employeeId}`}
                            >
                              {t('actions.inspect')}
                            </Button>
                          )}
                        </div>
                      </TableCell>
                    </TableRow>
                  );
                })}
              </DataTable>
            </div>
          )}

          {auditResult && (
            <div
              className="space-y-3 rounded-lg bg-muted/30 p-4"
              data-testid="hr-contract-conversion-hub-ai-box"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-foreground">{t('ai.heading')}</h3>
                <Badge variant={aiBadgeVariant(auditResult.ai)}>
                  {t(`ai.states.${auditResult.ai}`)}
                </Badge>
              </div>
              <p className="text-sm text-foreground">{auditResult.summary}</p>
              {auditResult.highlights.length > 0 && (
                <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                  {auditResult.highlights.map((item, idx) => (
                    <li key={`${idx}-${item}`}>{item}</li>
                  ))}
                </ul>
              )}
              {auditResult.nextActions.length > 0 && (
                <div>
                  <p className="mb-1 text-xs font-medium text-foreground">{t('ai.nextActions')}</p>
                  <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                    {auditResult.nextActions.map((act, idx) => (
                      <li key={`${idx}-${act}`}>{act}</li>
                    ))}
                  </ul>
                </div>
              )}
              <p className="text-xs text-muted-foreground">{t('ai.advisoryInfo')}</p>
            </div>
          )}
        </div>
      )}

      {sheetState && (
        <Sheet
          open={true}
          onOpenChange={(next) => {
            if (!next && !convertMut.isPending) setSheetState(null);
          }}
        >
          <SheetContent
            closeLabel={t('sheet.cancelBtn')}
            className="sm:max-w-xl"
            data-testid="hr-contract-conversion-sheet"
          >
            <SheetHeader>
              <SheetTitle>
                {sheetState.mode === 'extend_probation' && sheetState.item.probationCapDays === null
                  ? t('actions.extendProbation')
                  : t(`sheet.titles.${sheetState.mode}`)}
              </SheetTitle>
              <SheetDescription>
                {t('sheet.subtitle', { name: sheetState.item.displayName })}
              </SheetDescription>
            </SheetHeader>

            <SheetBody className="space-y-4">
              <div className="space-y-1">
                <Label htmlFor={`${uid}-sheet-effective`}>{t('sheet.effectiveFromLabel')}</Label>
                <DateInput
                  id={`${uid}-sheet-effective`}
                  value={sheetState.effectiveFrom}
                  onChange={(val) =>
                    setSheetState((cur) => {
                      if (!cur) return cur;
                      const preserveMidTermEnd =
                        cur.mode === 'convert_probation' &&
                        cur.contractType === 'fixed_term' &&
                        cur.item.contractType === 'fixed_term' &&
                        cur.item.probationEndOn !== null &&
                        cur.item.contractEndOn !== null &&
                        cur.item.contractEndOn > val;
                      const nextMonths =
                        cur.contractType === 'fixed_term' && /^\d+$/.test(cur.termMonths.trim())
                          ? Number(cur.termMonths.trim())
                          : null;
                      return {
                        ...cur,
                        effectiveFrom: val,
                        ...(preserveMidTermEnd
                          ? { contractEndOn: cur.item.contractEndOn! }
                          : nextMonths !== null
                            ? { contractEndOn: deriveFixedTermEndDateIso(val, nextMonths) ?? cur.contractEndOn }
                            : {}),
                      };
                    })
                  }
                  className={PHONE_TARGET}
                  data-testid="hr-contract-conversion-sheet-effective"
                />
              </div>

              {sheetState.mode === 'extend_probation' ? (
                <div className="space-y-2">
                  <Label htmlFor={`${uid}-sheet-extended-until`}>
                    {t('sheet.extendedUntilLabel')}
                  </Label>
                  <DateInput
                    id={`${uid}-sheet-extended-until`}
                    value={sheetState.extendedUntil}
                    onChange={(val) =>
                      setSheetState((cur) => (cur ? { ...cur, extendedUntil: val } : cur))
                    }
                    className={PHONE_TARGET}
                    data-testid="hr-contract-conversion-sheet-extended-until"
                  />
                  {sheetState.item.probationCapDays !== null && (
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {t('sheet.maxExtendedHint', {
                        tier: tHr(
                          `probationTiersShort.${sheetState.item.probationRoleTier ?? 'other'}`,
                        ),
                        used: f.number(sheetState.item.probationUsedDays ?? 0),
                        cap: f.number(sheetState.item.probationCapDays),
                        maxDate: sheetState.item.maxProbationExtendedUntil
                          ? f.date(sheetState.item.maxProbationExtendedUntil)
                          : '-',
                      })}
                    </p>
                  )}
                  {capExceededLocally && sheetState.item.maxProbationExtendedUntil && (
                    <Alert variant="destructive" data-testid="hr-contract-conversion-cap-warning">
                      <AlertDescription>
                        {t('sheet.capExceededWarning', {
                          maxDate: f.date(sheetState.item.maxProbationExtendedUntil),
                        })}
                      </AlertDescription>
                    </Alert>
                  )}
                </div>
              ) : (
                <>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="space-y-1">
                      <Label htmlFor={`${uid}-sheet-contract-type`}>
                        {t('sheet.contractTypeLabel')}
                      </Label>
                      <NativeSelect
                        id={`${uid}-sheet-contract-type`}
                        value={sheetState.contractType}
                        onChange={(e) => {
                          const nextType = e.target.value as HrContractType;
                          setSheetState((cur) => {
                            if (!cur) return cur;
                            const nextMonths =
                              nextType === 'fixed_term' ? (cur.termMonths || '12') : '';
                            const preserveMidTermEnd =
                              cur.mode === 'convert_probation' &&
                              nextType === 'fixed_term' &&
                              cur.item.contractType === 'fixed_term' &&
                              cur.item.probationEndOn !== null &&
                              cur.item.contractEndOn !== null &&
                              cur.item.contractEndOn > cur.effectiveFrom;
                            const nextEnd = preserveMidTermEnd
                              ? cur.item.contractEndOn!
                              : nextType === 'fixed_term' && /^\d+$/.test(nextMonths)
                                ? (deriveFixedTermEndDateIso(cur.effectiveFrom, Number(nextMonths)) ??
                                  '')
                                : '';
                            return {
                              ...cur,
                              contractType: nextType,
                              termMonths: nextMonths,
                              contractEndOn: nextEnd,
                              ...(nextType !== 'fixed_term' ? { useArt20Exception: false } : {}),
                            };
                          });
                        }}
                        className={PHONE_SELECT}
                        data-testid="hr-contract-conversion-sheet-contract-type"
                      >
                        {HR_CONTRACT_TYPES.filter((k) => k !== 'none').map((k) => (
                          <NativeSelectOption key={k} value={k}>
                            {t(`contractTypeShort.${k}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>

                    <div className="space-y-1">
                      <Label htmlFor={`${uid}-sheet-contract-form`}>
                        {t('sheet.contractFormLabel')}
                      </Label>
                      <NativeSelect
                        id={`${uid}-sheet-contract-form`}
                        value={sheetState.contractForm}
                        onChange={(e) =>
                          setSheetState((cur) =>
                            cur ? { ...cur, contractForm: e.target.value as HrContractForm } : cur,
                          )
                        }
                        className={PHONE_SELECT}
                        data-testid="hr-contract-conversion-sheet-contract-form"
                      >
                        {HR_CONTRACT_FORMS.filter((k) => k !== 'oral').map((k) => (
                          <NativeSelectOption key={k} value={k}>
                            {tHr(`contractForms.${k}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                  </div>

                  {sheetState.contractType === 'fixed_term' && (
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor={`${uid}-sheet-term-months`}>
                          {t('sheet.termMonthsLabel')}
                        </Label>
                        <Input
                          id={`${uid}-sheet-term-months`}
                          inputMode="numeric"
                          value={sheetState.termMonths}
                          onChange={(e) => {
                            const raw = e.target.value.replace(/[^\d]/g, '');
                            setSheetState((cur) => {
                              if (!cur) return cur;
                              const n = /^\d+$/.test(raw) ? Number(raw) : null;
                              const nextEnd =
                                n !== null && n >= 1 && n <= 36
                                  ? (deriveFixedTermEndDateIso(cur.effectiveFrom, n) ??
                                    cur.contractEndOn)
                                  : cur.contractEndOn;
                              return { ...cur, termMonths: raw, contractEndOn: nextEnd };
                            });
                          }}
                          className={`${PHONE_TARGET} min-h-11 tabular-nums`}
                          data-testid="hr-contract-conversion-sheet-term-months"
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor={`${uid}-sheet-contract-end`}>
                          {t('sheet.contractEndOnLabel')}
                        </Label>
                        <DateInput
                          id={`${uid}-sheet-contract-end`}
                          value={sheetState.contractEndOn}
                          onChange={(val) =>
                            setSheetState((cur) => (cur ? { ...cur, contractEndOn: val } : cur))
                          }
                          className={PHONE_TARGET}
                          data-testid="hr-contract-conversion-sheet-contract-end"
                        />
                      </div>
                    </div>
                  )}

                  {(sheetState.item.art20AutoIndefiniteTriggered ||
                    sheetState.item.mustConvertToIndefinite) &&
                    sheetState.contractType === 'fixed_term' && (
                      <Alert variant="destructive" className="space-y-2">
                        <AlertTitle>{t('sheet.art20OverrideTitle')}</AlertTitle>
                        <AlertDescription className="space-y-2">
                          <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs">
                            <Checkbox
                              checked={sheetState.useArt20Exception}
                              onCheckedChange={(val) =>
                                setSheetState((cur) =>
                                  cur ? { ...cur, useArt20Exception: val === true } : cur,
                                )
                              }
                              data-testid="hr-contract-conversion-sheet-art20-override"
                            />
                            <span>{t('sheet.art20OverrideCheckbox')}</span>
                          </label>
                          {sheetState.useArt20Exception && (
                            <div className="space-y-2">
                              <div className="space-y-1">
                                <Label htmlFor={`${uid}-sheet-art20-code`}>
                                  {t('sheet.art20ExceptionCodeLabel')}
                                </Label>
                                <NativeSelect
                                  id={`${uid}-sheet-art20-code`}
                                  value={sheetState.art20ExceptionCode}
                                  onChange={(e) =>
                                    setSheetState((cur) =>
                                      cur
                                        ? {
                                            ...cur,
                                            art20ExceptionCode: e.target.value as
                                              | HrArt20ExceptionCode
                                              | '',
                                          }
                                        : cur,
                                    )
                                  }
                                  className={PHONE_SELECT}
                                >
                                  <NativeSelectOption value="">
                                    {tHr('renewal.exceptionCodeUnset')}
                                  </NativeSelectOption>
                                  {HR_ART20_EXCEPTION_CODES.map((code) => (
                                    <NativeSelectOption key={code} value={code}>
                                      {tHr(`renewal.exceptionCodes.${code}`)}
                                    </NativeSelectOption>
                                  ))}
                                </NativeSelect>
                              </div>
                              <div className="space-y-1">
                                <Label htmlFor={`${uid}-sheet-art20-note`}>
                                  {t('sheet.art20ExceptionNoteLabel')}
                                </Label>
                                <Textarea
                                  id={`${uid}-sheet-art20-note`}
                                  rows={2}
                                  value={sheetState.art20ExceptionNote}
                                  placeholder={t('sheet.art20ExceptionNotePlaceholder')}
                                  aria-describedby={`${uid}-sheet-art20-note-hint`}
                                  onChange={(e) =>
                                    setSheetState((cur) =>
                                      cur ? { ...cur, art20ExceptionNote: e.target.value } : cur,
                                    )
                                  }
                                />
                                <p
                                  id={`${uid}-sheet-art20-note-hint`}
                                  className={`text-xs ${
                                    sheetValidation?.shortArt20ExceptionNote ||
                                    sheetValidation?.missingArt20ExceptionCode
                                      ? 'text-destructive'
                                      : 'text-muted-foreground'
                                  }`}
                                  data-testid="hr-contract-conversion-sheet-art20-note-hint"
                                >
                                  {t('sheet.art20ExceptionNoteHint')}
                                </p>
                              </div>
                            </div>
                          )}
                        </AlertDescription>
                      </Alert>
                    )}
                </>
              )}

              <div className="space-y-1">
                <Label htmlFor={`${uid}-sheet-note`}>{t('sheet.noteLabel')}</Label>
                <Textarea
                  id={`${uid}-sheet-note`}
                  rows={2}
                  value={sheetState.note}
                  placeholder={t('sheet.notePlaceholder')}
                  onChange={(e) =>
                    setSheetState((cur) => (cur ? { ...cur, note: e.target.value } : cur))
                  }
                  data-testid="hr-contract-conversion-sheet-note"
                />
              </div>

              <div
                className="rounded-md bg-muted/30 p-3 text-xs"
                data-testid="hr-contract-conversion-sheet-addendum-preview"
              >
                <p className="font-medium text-foreground">{t('sheet.addendumPreviewLabel')}</p>
                <p className="mt-1 text-muted-foreground">
                  {t(`sheet.addendumPrefixes.${addendumPreviewKey}`)}
                </p>
              </div>

              {convertMut.error && (
                <div role="alert" data-testid="hr-contract-conversion-sheet-error">
                  <ErrorText>{errorMessage(convertMut.error)}</ErrorText>
                </div>
              )}
            </SheetBody>

            <SheetFooter>
              <Button
                type="button"
                variant="ghost"
                className={`${PHONE_TARGET} min-h-11`}
                disabled={convertMut.isPending}
                onClick={() => setSheetState(null)}
                data-testid="hr-contract-conversion-sheet-cancel"
              >
                {t('sheet.cancelBtn')}
              </Button>
              <Button
                type="button"
                className={`${PHONE_TARGET} min-h-11`}
                disabled={convertMut.isPending || Boolean(sheetValidation?.confirmDisabled)}
                loading={convertMut.isPending}
                onClick={() => convertMut.mutate([buildOneClickConvertPayload(sheetState)])}
                data-testid="hr-contract-conversion-sheet-confirm"
              >
                {convertMut.isPending ? t('sheet.confirmingBtn') : t('sheet.confirmBtn')}
              </Button>
            </SheetFooter>
          </SheetContent>
        </Sheet>
      )}
    </Card>
  );
}
