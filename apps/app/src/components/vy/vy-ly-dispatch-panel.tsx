// SPDX-License-Identifier: AGPL-3.0-only
// Delegate-to-Ly draft-only operational dispatch surface strictly inside Vy (/$slug/vy, Wave 40-1, Refs #13966).
// DESIGN.md 1.1: Vy (gm) is the sole conversational Q&A and task-dispatch interface; Ly (finance) is a hired
// operational coworker, never a chatbot. Zero "Hoi Ly" / "Ask Ly" buttons, zero separate Ly chat drawer.
// Every dispatched pack creates strictly unposted/unsent R3 drafts requiring human approval.
import { useId, useMemo, useState, type FormEvent } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import {
  ACCOUNT_CODE_PATTERN,
  VY_LY_DISPATCH_KINDS,
  vietnamToday,
  type ReminderStage,
  type VyLyDispatchInput,
  type VyLyDispatchKind,
  type VyLyDispatchRpcOutcome,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat, useLocaleSetting } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { createIdempotencyKey } from '../../lib/coworker-chat.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { ErrorText } from '../ui.tsx';

export interface VyLyDispatchPanelProps {
  orgId: string;
  slug: string;
  canManageCoworkers: boolean;
  isAdminOrOwner?: boolean | undefined;
  defaultOpen?: boolean | undefined;
}

type DispatchMode = 'auto' | 'pack';

const MONTH_RE = /^(?:19|20)\d{2}-(?:0[1-9]|1[0-2])$/;
const VAT_PERIOD_RE = /^(?:20\d{2}|2100)-(?:0[1-9]|1[0-2]|Q[1-4])$/;
const CIT_EXPENSE_PERIOD_RE = /^20\d{2}-(?:0[1-9]|1[0-2]|Q[1-4])$/;
const WC_INVENTORY_PERIOD_RE = /^(20\d{2})(?:-(0[1-9]|1[0-2]|Q[1-4]))?$/;
const ISO_DATE_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const AR_STAGES: readonly ReminderStage[] = ['overdue', 'due', 'pre_due_3d'];

function packNeedsMonth(kind: VyLyDispatchKind): boolean {
  return (
    kind === 'month_end_close_pack' ||
    kind === 'tax_risk_audit_brief' ||
    kind === 'recurring_expense_draft_pack' ||
    kind === 'books_health_and_unusual_entries_pack' ||
    kind === 'close_intelligence_and_cap_guard_pack'
  );
}

function previousMonthOf(month: string): string {
  const match = month.match(/^(\d{4})-(0[1-9]|1[0-2])$/);
  if (!match) return month;
  const year = Number(match[1]);
  const m = Number(match[2]);
  if (m === 1) return `${year - 1}-12`;
  return `${year}-${String(m - 1).padStart(2, '0')}`;
}

function packNeedsDate(kind: VyLyDispatchKind): boolean {
  return (
    kind === 'ar_reminder_drafts' ||
    kind === 'ap_payout_batch_draft' ||
    kind === 'bank_unmatched_triage_pack' ||
    kind === 'bad_debt_and_cash_forecast_pack' ||
    kind === 'reconciliation_requests_and_sync_health_pack'
  );
}

export function VyLyDispatchPanel({
  orgId,
  slug,
  canManageCoworkers,
  isAdminOrOwner = true,
  defaultOpen = false,
}: VyLyDispatchPanelProps) {
  const t = useTranslations('vyWorkspace.lyDispatch');
  const tc = useTranslations('common');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const lang: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
  const qc = useQueryClient();
  const idBase = useId();

  const initialToday = useMemo(() => vietnamToday(new Date()), []);
  const initialMonth = initialToday.slice(0, 7);

  const [expanded, setExpanded] = useState(defaultOpen);
  const [mode, setMode] = useState<DispatchMode>('pack');
  const [taskText, setTaskText] = useState('');
  const [selectedKind, setSelectedKind] = useState<VyLyDispatchKind>('month_end_close_pack');
  const [month, setMonth] = useState(initialMonth);
  const [monthTouched, setMonthTouched] = useState(false);
  const [vatPeriod, setVatPeriod] = useState(initialMonth);
  const [citExpensePeriod, setCitExpensePeriod] = useState(() => previousMonthOf(initialMonth));
  const [wcInventoryPeriod, setWcInventoryPeriod] = useState(initialMonth);
  const [asOfDate, setAsOfDate] = useState(initialToday);
  const [stage, setStage] = useState<ReminderStage>('overdue');
  const [bankAccount, setBankAccount] = useState('');
  const [legalEntityId, setLegalEntityId] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<VyLyDispatchRpcOutcome | null>(null);
  const [intentKey, setIntentKey] = useState(() => createIdempotencyKey());

  const resetIntent = () => {
    setIntentKey(createIdempotencyKey());
    setValidationError(null);
    setOutcome(null);
  };

  const readinessQuery = useQuery({
    ...orpc.financeVyLy.readiness.queryOptions({ input: {} }),
    enabled: expanded && Boolean(orgId),
    staleTime: 30_000,
  });

  const entitiesQuery = useQuery({
    ...orpc.bookEntities.list.queryOptions(),
    enabled: expanded && Boolean(orgId),
    staleTime: 60_000,
  });

  const entities = entitiesQuery.data ?? [];
  const defaultEntityId = entities.find((e) => e.isDefault)?.id ?? entities[0]?.id ?? '';
  const effectiveEntityId = legalEntityId || defaultEntityId;

  const availableKinds: readonly VyLyDispatchKind[] = isAdminOrOwner
    ? VY_LY_DISPATCH_KINDS
    : ['month_end_close_pack'];

  const dispatchMutation = useMutation(
    orpc.financeVyLy.dispatch.mutationOptions({
      onMutate: () => {
        setOutcome(null);
      },
      onSuccess: (res) => {
        setOutcome(res);
        setValidationError(null);
        if (res.status === 'empty' || (res.dispatched && res.result.failedCount > 0)) {
          setIntentKey(createIdempotencyKey());
        }
        if (res.status === 'prepared') {
          void qc.invalidateQueries({ queryKey: orpc.vy.outputs.list.key() });
          void qc.invalidateQueries({ queryKey: orpc.vy.activity.list.key() });
          void qc.invalidateQueries({ queryKey: orpc.inbox.list.key() });
          void qc.invalidateQueries({ queryKey: orpc.today.list.key() });
        }
      },
    }),
  );

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (dispatchMutation.isPending || entitiesQuery.isPending || entitiesQuery.isError) return;
    setValidationError(null);

    const entityField = effectiveEntityId ? { legalEntityId: effectiveEntityId } : {};

    if (mode === 'auto') {
      const trimmed = taskText.trim();
      if (!trimmed) {
        setValidationError(t('errors.taskRequired'));
        return;
      }
      dispatchMutation.mutate({
        taskText: trimmed,
        idempotencyKey: intentKey,
        language: lang,
        ...entityField,
      });
      return;
    }

    let explicitRequest: VyLyDispatchInput;
    if (selectedKind === 'month_end_close_pack') {
      if (!MONTH_RE.test(month)) {
        setValidationError(t('errors.invalidMonth'));
        return;
      }
      explicitRequest = {
        kind: 'month_end_close_pack',
        month,
        idempotencyKey: intentKey,
        ...entityField,
      };
    } else if (selectedKind === 'tax_risk_audit_brief') {
      if (!MONTH_RE.test(month)) {
        setValidationError(t('errors.invalidMonth'));
        return;
      }
      explicitRequest = {
        kind: 'tax_risk_audit_brief',
        month,
        lang,
        idempotencyKey: intentKey,
        ...entityField,
      };
    } else if (selectedKind === 'recurring_expense_draft_pack') {
      if (!MONTH_RE.test(month)) {
        setValidationError(t('errors.invalidMonth'));
        return;
      }
      explicitRequest = {
        kind: 'recurring_expense_draft_pack',
        month,
        maxTemplates: 20,
        idempotencyKey: intentKey,
        ...entityField,
      };
    } else if (selectedKind === 'vat_tie_audit_brief') {
      const normalizedPeriod = vatPeriod.trim().toUpperCase();
      if (!VAT_PERIOD_RE.test(normalizedPeriod)) {
        setValidationError(t('errors.invalidVatPeriod'));
        return;
      }
      explicitRequest = {
        kind: 'vat_tie_audit_brief',
        period: normalizedPeriod,
        lang,
        idempotencyKey: intentKey,
        ...entityField,
      };
    } else if (selectedKind === 'ar_reminder_drafts') {
      if (!ISO_DATE_RE.test(asOfDate)) {
        setValidationError(t('errors.invalidDate'));
        return;
      }
      explicitRequest = {
        kind: 'ar_reminder_drafts',
        stage,
        asOfDate,
        maxCustomers: 10,
        idempotencyKey: intentKey,
        ...entityField,
      };
    } else if (selectedKind === 'ap_payout_batch_draft') {
      if (!ISO_DATE_RE.test(asOfDate)) {
        setValidationError(t('errors.invalidDate'));
        return;
      }
      explicitRequest = {
        kind: 'ap_payout_batch_draft',
        asOfDate,
        maxItems: 20,
        idempotencyKey: intentKey,
        ...entityField,
      };
    } else if (selectedKind === 'books_health_and_unusual_entries_pack') {
      if (!MONTH_RE.test(month)) {
        setValidationError(t('errors.invalidMonth'));
        return;
      }
      explicitRequest = {
        kind: 'books_health_and_unusual_entries_pack',
        month,
        lang,
        idempotencyKey: intentKey,
        ...entityField,
      };
    } else if (selectedKind === 'bad_debt_and_cash_forecast_pack') {
      if (!ISO_DATE_RE.test(asOfDate)) {
        setValidationError(t('errors.invalidDate'));
        return;
      }
      explicitRequest = {
        kind: 'bad_debt_and_cash_forecast_pack',
        asOfDate,
        includeTaxEstimates: true,
        lang,
        idempotencyKey: intentKey,
        ...entityField,
      };
    } else if (selectedKind === 'cit_evidence_and_expense_variance_pack') {
      const normalizedPeriod = citExpensePeriod.trim().toUpperCase();
      if (!CIT_EXPENSE_PERIOD_RE.test(normalizedPeriod)) {
        setValidationError(t('errors.invalidCitExpensePeriod'));
        return;
      }
      explicitRequest = {
        kind: 'cit_evidence_and_expense_variance_pack',
        period: normalizedPeriod,
        lang,
        idempotencyKey: intentKey,
        ...entityField,
      };
    } else if (selectedKind === 'working_capital_and_inventory_health_pack') {
      const normalizedPeriod = wcInventoryPeriod.trim().toUpperCase();
      if (normalizedPeriod.length > 0 && !WC_INVENTORY_PERIOD_RE.test(normalizedPeriod)) {
        setValidationError(t('errors.invalidWcInventoryPeriod'));
        return;
      }
      explicitRequest = {
        kind: 'working_capital_and_inventory_health_pack',
        ...(normalizedPeriod.length > 0 ? { period: normalizedPeriod } : {}),
        lang,
        idempotencyKey: intentKey,
        ...entityField,
      };
    } else if (selectedKind === 'tax_filing_and_purchase_reconcile_pack') {
      const normalizedPeriod = vatPeriod.trim().toUpperCase();
      if (!VAT_PERIOD_RE.test(normalizedPeriod)) {
        setValidationError(t('errors.invalidTaxFilingPeriod'));
        return;
      }
      explicitRequest = {
        kind: 'tax_filing_and_purchase_reconcile_pack',
        period: normalizedPeriod,
        lang,
        idempotencyKey: intentKey,
        ...entityField,
      };
    } else if (selectedKind === 'close_intelligence_and_cap_guard_pack') {
      if (!MONTH_RE.test(month)) {
        setValidationError(t('errors.invalidMonth'));
        return;
      }
      explicitRequest = {
        kind: 'close_intelligence_and_cap_guard_pack',
        month,
        lang,
        idempotencyKey: intentKey,
        ...entityField,
      };
    } else if (selectedKind === 'reconciliation_requests_and_sync_health_pack') {
      if (!ISO_DATE_RE.test(asOfDate)) {
        setValidationError(t('errors.invalidDate'));
        return;
      }
      explicitRequest = {
        kind: 'reconciliation_requests_and_sync_health_pack',
        asOfDate,
        lang,
        idempotencyKey: intentKey,
        ...entityField,
      };
    } else {
      if (!ISO_DATE_RE.test(asOfDate)) {
        setValidationError(t('errors.invalidDate'));
        return;
      }
      const trimmedAccount = bankAccount.trim().toUpperCase();
      if (trimmedAccount.length > 0 && !ACCOUNT_CODE_PATTERN.test(trimmedAccount)) {
        setValidationError(t('errors.invalidBankAccount'));
        return;
      }
      explicitRequest = {
        kind: 'bank_unmatched_triage_pack',
        asOfDate,
        maxLines: 25,
        idempotencyKey: intentKey,
        ...(trimmedAccount.length > 0 ? { bankAccount: trimmedAccount } : {}),
        ...entityField,
      };
    }

    dispatchMutation.mutate({
      taskText: '',
      idempotencyKey: intentKey,
      language: lang,
      explicitRequest,
      ...entityField,
    });
  };

  const readiness = readinessQuery.data;
  const readinessHint = readiness
    ? lang === 'en'
      ? readiness.actionHintEn
      : readiness.actionHintVi
    : null;
  const outcomeIds =
    outcome && outcome.dispatched
      ? Array.from(new Set([...outcome.result.createdProposalIds, ...outcome.result.reusedProposalIds]))
      : [];

  return (
    <section
      aria-label={t('sectionLabel')}
      data-testid="vy-ly-dispatch-panel"
      className="min-w-0 w-full overflow-x-hidden"
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={`${idBase}-body`}
        data-testid="vy-ly-dispatch-trigger"
        onClick={() => setExpanded((prev) => !prev)}
        className={cn(
          'flex w-full min-w-0 items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-xs font-medium text-muted-foreground transition-colors motion-reduce:transition-none hover:bg-muted/60 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
          PHONE_TARGET,
        )}
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <NavIcon name="ledger" className="size-3.5 shrink-0" />
          <span className="truncate">{t('trigger')}</span>
        </span>
        <NavIcon
          name="expand"
          className={cn(
            'size-3.5 shrink-0 transition-transform motion-reduce:transition-none',
            expanded && 'rotate-180',
          )}
        />
      </button>

      {expanded ? (
        <div
          id={`${idBase}-body`}
          data-testid="vy-ly-dispatch-body"
          className="mt-2 max-h-[50vh] min-w-0 space-y-2.5 overflow-y-auto rounded-lg border border-border/70 bg-muted/20 p-2.5"
        >
          {readinessQuery.isPending ? (
            <div aria-busy="true" className="space-y-2" data-testid="vy-ly-dispatch-loading">
              <span className="sr-only">{tc('loading')}</span>
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-9 w-full" />
            </div>
          ) : readinessQuery.isError ? (
            <div className="space-y-2" data-testid="vy-ly-dispatch-readiness-error">
              <ErrorText>{errorMessage(readinessQuery.error)}</ErrorText>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => void readinessQuery.refetch()}
                className={cn('h-8 text-xs', PHONE_TARGET)}
              >
                {tc('retry')}
              </Button>
            </div>
          ) : readiness && readiness.readiness !== 'active' ? (
            <div
              role="note"
              data-testid={`vy-ly-dispatch-${readiness.readiness}`}
              className="space-y-2 text-xs text-muted-foreground"
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="outline">
                  {readiness.readiness === 'unhired'
                    ? t('status.unhired')
                    : t('status.disabled')}
                </Badge>
              </div>
              <p className="break-words">{readinessHint}</p>
              {canManageCoworkers ? (
                <Link
                  to="/$slug/agents"
                  params={{ slug }}
                  className={cn(
                    'inline-flex items-center rounded-sm text-xs font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                    PHONE_TARGET,
                  )}
                >
                  {t('openAgentsSettings')}
                </Link>
              ) : null}
            </div>
          ) : readiness ? (
            <form onSubmit={handleSubmit} className="min-w-0 space-y-2.5" data-testid="vy-ly-dispatch-form">
              <p className="break-words text-xs text-muted-foreground">
                {t('safetyNote')}
              </p>

              {readiness.killSwitched ? (
                <p
                  role="note"
                  data-testid="vy-ly-dispatch-kill-switch"
                  className="rounded-md border border-border bg-muted/60 px-2 py-1.5 break-words text-xs text-foreground"
                >
                  {t('killSwitchNotice')}
                </p>
              ) : null}

              <SegmentedControl
                value={mode}
                onValueChange={(next) => {
                  setMode(next as DispatchMode);
                  resetIntent();
                }}
                size="sm"
                aria-label={t('modeLabel')}
                data-testid="vy-ly-dispatch-mode"
                className="w-full max-w-full border-0 bg-muted/60"
              >
                <SegmentedControlItem value="pack" data-testid="vy-ly-dispatch-mode-pack" className="flex-1">
                  <span className="truncate">{t('modes.pack')}</span>
                </SegmentedControlItem>
                <SegmentedControlItem value="auto" data-testid="vy-ly-dispatch-mode-auto" className="flex-1">
                  <span className="truncate">{t('modes.auto')}</span>
                </SegmentedControlItem>
              </SegmentedControl>

              {entities.length > 1 ? (
                <div className="min-w-0 space-y-1">
                  <label htmlFor={`${idBase}-entity`} className="block text-xs font-medium text-foreground">
                    {t('fields.legalEntity')}
                  </label>
                  <NativeSelect
                    id={`${idBase}-entity`}
                    value={effectiveEntityId}
                    onChange={(event) => {
                      setLegalEntityId(event.target.value);
                      resetIntent();
                    }}
                    disabled={dispatchMutation.isPending}
                    data-testid="vy-ly-dispatch-entity"
                    className={cn('w-full min-w-0 text-xs', PHONE_TARGET)}
                  >
                    {entities.map((entity) => (
                      <NativeSelectOption key={entity.id} value={entity.id}>
                        {entity.name}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              ) : null}

              {mode === 'auto' ? (
                <div className="min-w-0 space-y-1">
                  <label htmlFor={`${idBase}-task`} className="block text-xs font-medium text-foreground">
                    {t('fields.taskText')}
                  </label>
                  <Input
                    id={`${idBase}-task`}
                    value={taskText}
                    onChange={(event) => {
                      setTaskText(event.target.value);
                      resetIntent();
                    }}
                    maxLength={600}
                    disabled={dispatchMutation.isPending}
                    placeholder={t('fields.taskPlaceholder')}
                    data-testid="vy-ly-dispatch-task-input"
                    className={cn('w-full min-w-0 text-xs max-md:text-base', PHONE_TARGET)}
                  />
                </div>
              ) : (
                <div className="min-w-0 space-y-2">
                  <div className="min-w-0 space-y-1">
                    <label htmlFor={`${idBase}-kind`} className="block text-xs font-medium text-foreground">
                      {t('fields.pack')}
                    </label>
                    <NativeSelect
                      id={`${idBase}-kind`}
                      value={selectedKind}
                      onChange={(event) => {
                        const nextKind = event.target.value as VyLyDispatchKind;
                        setSelectedKind(nextKind);
                        if (!monthTouched) {
                          setMonth(
                            nextKind === 'books_health_and_unusual_entries_pack'
                              ? previousMonthOf(initialMonth)
                              : initialMonth,
                          );
                        }
                        resetIntent();
                      }}
                      disabled={dispatchMutation.isPending}
                      data-testid="vy-ly-dispatch-kind"
                      className={cn('w-full min-w-0 text-xs', PHONE_TARGET)}
                    >
                      {availableKinds.map((kind) => (
                        <NativeSelectOption key={kind} value={kind}>
                          {t(`packs.${kind}`)}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>

                  {packNeedsMonth(selectedKind) ? (
                    <div className="min-w-0 space-y-1">
                      <label htmlFor={`${idBase}-month`} className="block text-xs font-medium text-foreground">
                        {t('fields.month')}
                      </label>
                      <Input
                        id={`${idBase}-month`}
                        type="month"
                        value={month}
                        onChange={(event) => {
                          setMonth(event.target.value);
                          setMonthTouched(true);
                          resetIntent();
                        }}
                        disabled={dispatchMutation.isPending}
                        data-testid="vy-ly-dispatch-month"
                        className={cn('w-full min-w-0 text-xs tabular-nums max-md:text-base', PHONE_TARGET)}
                      />
                    </div>
                  ) : null}

                  {selectedKind === 'vat_tie_audit_brief' ||
                  selectedKind === 'tax_filing_and_purchase_reconcile_pack' ? (
                    <div className="min-w-0 space-y-1">
                      <label htmlFor={`${idBase}-vat-period`} className="block text-xs font-medium text-foreground">
                        {selectedKind === 'tax_filing_and_purchase_reconcile_pack'
                          ? t('fields.taxFilingPeriod')
                          : t('fields.vatPeriod')}
                      </label>
                      <Input
                        id={`${idBase}-vat-period`}
                        value={vatPeriod}
                        onChange={(event) => {
                          setVatPeriod(event.target.value);
                          resetIntent();
                        }}
                        placeholder="2026-12 / 2026-Q4"
                        disabled={dispatchMutation.isPending}
                        data-testid="vy-ly-dispatch-vat-period"
                        className={cn('w-full min-w-0 text-xs tabular-nums max-md:text-base', PHONE_TARGET)}
                      />
                    </div>
                  ) : null}

                  {selectedKind === 'cit_evidence_and_expense_variance_pack' ? (
                    <div className="min-w-0 space-y-1">
                      <label htmlFor={`${idBase}-cit-expense-period`} className="block text-xs font-medium text-foreground">
                        {t('fields.citExpensePeriod')}
                      </label>
                      <Input
                        id={`${idBase}-cit-expense-period`}
                        value={citExpensePeriod}
                        onChange={(event) => {
                          setCitExpensePeriod(event.target.value);
                          resetIntent();
                        }}
                        placeholder="2026-11 / 2026-Q4"
                        disabled={dispatchMutation.isPending}
                        data-testid="vy-ly-dispatch-cit-expense-period"
                        className={cn('w-full min-w-0 text-xs tabular-nums max-md:text-base', PHONE_TARGET)}
                      />
                    </div>
                  ) : null}

                  {selectedKind === 'working_capital_and_inventory_health_pack' ? (
                    <div className="min-w-0 space-y-1">
                      <label htmlFor={`${idBase}-wc-inventory-period`} className="block text-xs font-medium text-foreground">
                        {t('fields.wcInventoryPeriod')}
                      </label>
                      <Input
                        id={`${idBase}-wc-inventory-period`}
                        value={wcInventoryPeriod}
                        onChange={(event) => {
                          setWcInventoryPeriod(event.target.value);
                          resetIntent();
                        }}
                        placeholder="2026-12 / 2026-Q4 / 2026"
                        disabled={dispatchMutation.isPending}
                        data-testid="vy-ly-dispatch-wc-inventory-period"
                        className={cn('w-full min-w-0 text-xs tabular-nums max-md:text-base', PHONE_TARGET)}
                      />
                    </div>
                  ) : null}

                  {selectedKind === 'ar_reminder_drafts' ? (
                    <div className="min-w-0 space-y-1">
                      <label htmlFor={`${idBase}-stage`} className="block text-xs font-medium text-foreground">
                        {t('fields.stage')}
                      </label>
                      <NativeSelect
                        id={`${idBase}-stage`}
                        value={stage}
                        onChange={(event) => {
                          setStage(event.target.value as ReminderStage);
                          resetIntent();
                        }}
                        disabled={dispatchMutation.isPending}
                        data-testid="vy-ly-dispatch-stage"
                        className={cn('w-full min-w-0 text-xs', PHONE_TARGET)}
                      >
                        {AR_STAGES.map((item) => (
                          <NativeSelectOption key={item} value={item}>
                            {t(`stages.${item}`)}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                  ) : null}

                  {packNeedsDate(selectedKind) ? (
                    <div className="min-w-0 space-y-1">
                      <label htmlFor={`${idBase}-date`} className="block text-xs font-medium text-foreground">
                        {t('fields.asOfDate')}
                      </label>
                      <Input
                        id={`${idBase}-date`}
                        type="date"
                        value={asOfDate}
                        onChange={(event) => {
                          setAsOfDate(event.target.value);
                          resetIntent();
                        }}
                        disabled={dispatchMutation.isPending}
                        data-testid="vy-ly-dispatch-date"
                        className={cn('w-full min-w-0 text-xs tabular-nums max-md:text-base', PHONE_TARGET)}
                      />
                    </div>
                  ) : null}

                  {selectedKind === 'bank_unmatched_triage_pack' ? (
                    <div className="min-w-0 space-y-1">
                      <label htmlFor={`${idBase}-bank-account`} className="block text-xs font-medium text-foreground">
                        {t('fields.bankAccount')}
                      </label>
                      <Input
                        id={`${idBase}-bank-account`}
                        value={bankAccount}
                        onChange={(event) => {
                          setBankAccount(event.target.value);
                          resetIntent();
                        }}
                        placeholder="1121 / 1121.VCB"
                        maxLength={31}
                        disabled={dispatchMutation.isPending}
                        data-testid="vy-ly-dispatch-bank-account"
                        className={cn('w-full min-w-0 text-xs font-mono max-md:text-base', PHONE_TARGET)}
                      />
                    </div>
                  ) : null}
                </div>
              )}

              {entitiesQuery.isError ? (
                <div role="alert" data-testid="vy-ly-dispatch-entities-error" className="space-y-1.5">
                  <ErrorText>{errorMessage(entitiesQuery.error)}</ErrorText>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => void entitiesQuery.refetch()}
                    className={cn('h-8 text-xs', PHONE_TARGET)}
                  >
                    {tc('retry')}
                  </Button>
                </div>
              ) : null}

              {validationError ? (
                <p role="alert" data-testid="vy-ly-dispatch-validation-error" className="break-words text-xs text-destructive">
                  {validationError}
                </p>
              ) : null}

              {dispatchMutation.isError ? (
                <div role="alert" data-testid="vy-ly-dispatch-error">
                  <ErrorText>{errorMessage(dispatchMutation.error)}</ErrorText>
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  type="submit"
                  size="sm"
                  disabled={dispatchMutation.isPending || entitiesQuery.isPending || entitiesQuery.isError}
                  data-testid="vy-ly-dispatch-submit"
                  className={cn('min-w-0 flex-1 text-xs', PHONE_TARGET)}
                >
                  {dispatchMutation.isPending
                    ? t('submitting')
                    : t('submit')}
                </Button>
                {outcome ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={dispatchMutation.isPending}
                    onClick={() => {
                      setOutcome(null);
                      resetIntent();
                    }}
                    data-testid="vy-ly-dispatch-new"
                    className={cn('text-xs', PHONE_TARGET)}
                  >
                    {t('newRequest')}
                  </Button>
                ) : null}
              </div>
            </form>
          ) : null}

          {outcome ? (
            <div
              role={outcome.dispatched && outcome.result.failedCount > 0 ? 'alert' : 'status'}
              data-testid="vy-ly-dispatch-outcome"
              className="min-w-0 space-y-2 rounded-md border border-border/70 bg-background p-2.5 text-xs"
            >
              {outcome.status === 'unhired' || outcome.status === 'disabled' ? (
                <>
                  <Badge variant="outline">
                    {outcome.status === 'unhired'
                      ? t('status.unhired')
                      : t('status.disabled')}
                  </Badge>
                  <p className="break-words text-muted-foreground">
                    {lang === 'en' ? outcome.actionHintEn : outcome.actionHintVi}
                  </p>
                  {canManageCoworkers ? (
                    <Link
                      to="/$slug/agents"
                      params={{ slug }}
                      className={cn(
                        'inline-flex items-center rounded-sm text-xs font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                        PHONE_TARGET,
                      )}
                    >
                      {t('openAgentsSettings')}
                    </Link>
                  ) : null}
                </>
              ) : outcome.status === 'no_match' ? (
                <>
                  <Badge variant="outline">{t('status.noMatch')}</Badge>
                  <p className="break-words text-muted-foreground">{outcome.rationale}</p>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={() => {
                      setMode('pack');
                      resetIntent();
                    }}
                    className={cn('h-8 text-xs', PHONE_TARGET)}
                  >
                    {t('choosePack')}
                  </Button>
                </>
              ) : (() => {
                const failedCount = outcome.result.failedCount;
                const failedOnly = outcome.status === 'empty' && failedCount > 0;
                const hasAiReviewInput =
                  outcome.ai === 'used' ||
                  Boolean(outcome.cashRiskNote) ||
                  Boolean(outcome.taxRiskExplanationNote);
                return (
                  <>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge
                        variant={
                          failedOnly
                            ? 'destructive'
                            : outcome.status === 'empty'
                              ? 'outline'
                              : outcome.status === 'prepared'
                                ? 'proposal'
                                : 'secondary'
                        }
                      >
                        {failedOnly
                          ? t('status.failed')
                          : outcome.status === 'empty'
                            ? t('status.empty')
                            : outcome.status === 'prepared'
                              ? t('status.prepared')
                              : t('status.reused')}
                      </Badge>
                      <Badge variant="outline">{t(`ai.${outcome.ai}`)}</Badge>
                      {outcome.tainted ? (
                        <Badge
                          variant="outline"
                          data-testid={
                            hasAiReviewInput
                              ? 'vy-ly-dispatch-ai-review-badge'
                              : 'vy-ly-dispatch-deterministic-review-badge'
                          }
                        >
                          {hasAiReviewInput ? t('taintedBadge') : t('deterministicReviewBadge')}
                        </Badge>
                      ) : null}
                    </div>
                    <p className="font-medium text-foreground">{t(`packs.${outcome.result.kind}`)}</p>
                    <p className="break-words text-muted-foreground">{outcome.rationale}</p>
                    {failedOnly ? (
                      <p
                        data-testid="vy-ly-dispatch-failed-note"
                        className="break-words text-destructive"
                      >
                        {t('failedNote', { count: failedCount })}
                      </p>
                    ) : outcome.status === 'empty' ? (
                      <p data-testid="vy-ly-dispatch-empty-note" className="break-words text-muted-foreground">
                        {t('emptyNote')}
                      </p>
                    ) : (
                      <div className="space-y-1">
                        <p className="font-medium text-foreground tabular-nums">
                          {t('summaryLine', {
                            count: String(outcome.result.itemCount),
                            amount: f.money(outcome.result.totalAmount, outcome.result.currency),
                          })}
                        </p>
                        {failedCount > 0 ? (
                          <p
                            data-testid="vy-ly-dispatch-failed-note"
                            className="break-words text-destructive"
                          >
                            {t('partialFailedNote', { count: failedCount })}
                          </p>
                        ) : null}
                        <p className="break-words text-subtle-foreground">{t('noSideEffects')}</p>
                      </div>
                    )}
                    {outcomeIds.length > 0 ? (
                      <ul className="space-y-1 pt-1" data-testid="vy-ly-dispatch-proposal-links">
                        {outcomeIds.map((proposalId) => (
                          <li key={proposalId} className="min-w-0">
                            <Link
                              to="/$slug/inbox/$id"
                              params={{ slug, id: proposalId }}
                              className={cn(
                                'inline-flex max-w-full items-center gap-1 rounded-sm text-xs font-medium text-link hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                                PHONE_TARGET,
                              )}
                            >
                              <NavIcon name="inbox" className="size-3.5 shrink-0" />
                              <span className="truncate">{t('openProposalInInbox')}</span>
                            </Link>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </>
                );
              })()}
            </div>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
