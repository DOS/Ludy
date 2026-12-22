// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 40 S40-3 (#11629, docs/plan/payroll.md section 42):
// Global Mode Voluntary Deduction & Withholding Rules Drawer (`owner`/`admin` only).
// CRUD over `hr.globalDeduction.rule.{list,upsert,archive}` with zero-setup empty state
// explaining that Global payroll runs cleanly with 0 rules by default.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  HR_GLOBAL_DEDUCTION_CALC_MODE_VALUES,
  HR_GLOBAL_DEDUCTION_RULE_KIND_VALUES,
  type HrGlobalDeductionCalcModeValue,
  type HrGlobalDeductionRuleKindValue,
  type HrGlobalDeductionRuleListResult,
  type HrGlobalDeductionRuleUpsert,
  type HrGlobalDeductionRuleView,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { CodeText, ErrorText, LoadError, MoneyText, TableSkeleton } from './ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  formatHrCanonicalForLocale,
  hrCurrencyMinorUnits,
  normalizeHrCurrency,
  normalizeHrCurrencyInput,
  sanitizeHrMoneyInput,
  useHrMoney,
} from '../lib/hr-currency.ts';
import type { Locale } from '../i18n/locale.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

const ONCE = { staleTime: Infinity, refetchOnWindowFocus: false, refetchOnReconnect: false } as const;
const PHONE_INPUT = 'max-md:min-h-11';
const PHONE_SELECT = 'max-md:min-h-11 [&_select]:max-md:min-h-11';
const CODE_RE = /^[A-Za-z0-9_-]{1,48}$/;
const RATE_PCT_RE = /^(?:100(?:\.0{1,4})?|\d{1,2}(?:\.\d{1,4})?)$/;

export interface HrGlobalDeductionRuleDraft {
  id?: string | undefined;
  currency?: string | undefined;
  code: string;
  label: string;
  kind: HrGlobalDeductionRuleKindValue;
  calcMode: HrGlobalDeductionCalcModeValue;
  flatAmount: string;
  ratePct: string;
  appliesToAll: boolean;
  employeeId: string;
  note: string;
}

export function emptyGlobalDeductionDraft(): HrGlobalDeductionRuleDraft {
  return {
    code: '',
    label: '',
    kind: 'withholding_tax',
    calcMode: 'pct_of_gross',
    flatAmount: '',
    ratePct: '',
    appliesToAll: true,
    employeeId: '',
    note: '',
  };
}

export function draftFromGlobalDeductionRule(
  rule: HrGlobalDeductionRuleView,
  locale: Locale = 'en',
): HrGlobalDeductionRuleDraft {
  return {
    id: rule.id,
    currency: rule.currency,
    code: rule.code,
    label: rule.label,
    kind: rule.kind,
    calcMode: rule.calcMode,
    flatAmount: formatHrCanonicalForLocale(rule.flatAmount, locale),
    ratePct: formatHrCanonicalForLocale(rule.ratePct, locale),
    appliesToAll: rule.appliesToAll,
    employeeId: rule.employeeId ?? '',
    note: rule.note ?? '',
  };
}

export function buildGlobalDeductionRulePayload(
  draft: HrGlobalDeductionRuleDraft,
  currency: string,
  legalEntityId?: string | undefined,
  locale: Locale = 'en',
): { payload: HrGlobalDeductionRuleUpsert } | { errorKey: string } {
  const code = draft.code.trim();
  const label = draft.label.trim();
  if (!CODE_RE.test(code)) return { errorKey: 'validation.code' };
  if (label.length === 0 || label.length > 120) return { errorKey: 'validation.label' };

  let flatAmount: string | null = null;
  let ratePct: string | null = null;
  if (draft.calcMode === 'flat') {
    const cleaned = normalizeHrCurrencyInput(draft.flatAmount, currency, locale);
    if (cleaned === '') {
      return { errorKey: 'validation.flatAmount' };
    }
    flatAmount = cleaned;
  } else {
    const rawRate = draft.ratePct.trim();
    if (rawRate.includes('.') && rawRate.includes(',')) {
      return { errorKey: 'validation.ratePct' };
    }
    const cleaned = rawRate.replace(',', '.');
    if (!RATE_PCT_RE.test(cleaned)) {
      return { errorKey: 'validation.ratePct' };
    }
    ratePct = cleaned;
  }

  if (!draft.appliesToAll && draft.employeeId.trim() === '') {
    return { errorKey: 'validation.employeeId' };
  }

  const trimmedNote = draft.note.trim();
  if (trimmedNote.length > 1000) {
    return { errorKey: 'validation.note' };
  }

  const payload: HrGlobalDeductionRuleUpsert = {
    ...(draft.id ? { id: draft.id } : {}),
    ...(legalEntityId ? { legalEntityId } : {}),
    code,
    label,
    kind: draft.kind,
    calcMode: draft.calcMode,
    flatAmount,
    ratePct,
    appliesToAll: draft.appliesToAll,
    employeeId: draft.appliesToAll ? null : draft.employeeId.trim(),
    note: trimmedNote === '' ? null : trimmedNote,
  };
  return { payload };
}

function kindBadgeVariant(
  kind: HrGlobalDeductionRuleKindValue,
): 'brand' | 'secondary' | 'outline' {
  if (kind === 'withholding_tax') return 'brand';
  if (kind === 'benefit_deduction') return 'secondary';
  return 'outline';
}

export interface HrGlobalDeductionRulesDrawerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isOwnerOrAdmin: boolean;
  legalEntityId?: string | undefined;
  currency?: string | undefined;
  employees?: ReadonlyArray<{ id: string; name: string }> | undefined;
  onChanged?: (() => void | Promise<void>) | undefined;
  /** Optional pre-populated rule list for SSR and unit tests. */
  listOverride?: HrGlobalDeductionRuleListResult | undefined;
}

export function HrGlobalDeductionRulesDrawer({
  open,
  onOpenChange,
  isOwnerOrAdmin,
  legalEntityId,
  currency: currencyProp,
  employees = [],
  onChanged,
  listOverride,
}: HrGlobalDeductionRulesDrawerProps) {
  const t = useTranslations('hrPayroll.globalDeductionRules');
  const tCommon = useTranslations('common');
  const locale: Locale = useLocale() === 'vi' ? 'vi' : 'en';
  const uid = useId();
  const [showInactive, setShowInactive] = useState(false);
  const [draft, setDraft] = useState<HrGlobalDeductionRuleDraft>(() => emptyGlobalDeductionDraft());
  const [validationErrorKey, setValidationErrorKey] = useState<string | null>(null);

  const listQuery = useQuery({
    ...orpc.hr.globalDeduction.rule.list.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        includeInactive: showInactive,
      },
    }),
    enabled: open && isOwnerOrAdmin && listOverride === undefined,
    ...ONCE,
  });

  const data = listOverride ?? listQuery.data;
  const activeCurrency = normalizeHrCurrency(currencyProp ?? data?.currency);
  const formCurrency = normalizeHrCurrency(draft.id ? (draft.currency ?? activeCurrency) : activeCurrency);
  const hrMoney = useHrMoney(activeCurrency);
  const formMinorUnits = hrCurrencyMinorUnits(formCurrency);

  const invalidate = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.hr.globalDeduction.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.hr.payroll.key() }),
    ]);
    await onChanged?.();
  };

  const upsertMut = useMutation({
    mutationFn: (payload: HrGlobalDeductionRuleUpsert) =>
      client.hr.globalDeduction.rule.upsert(payload),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      const wasEdit = Boolean(vars.id);
      setDraft(emptyGlobalDeductionDraft());
      setValidationErrorKey(null);
      toast(wasEdit ? t('toastUpdated') : t('toastCreated'), 'success');
      await invalidate();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  const archiveMut = useMutation({
    mutationFn: (id: string) => client.hr.globalDeduction.rule.archive({ id }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, archivedId, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      if (draft.id === archivedId) {
        setDraft(emptyGlobalDeductionDraft());
      }
      toast(t('toastArchived'), 'success');
      await invalidate();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(errorMessage(err), 'error');
    },
  });

  if (!isOwnerOrAdmin) return null;

  const rules = data?.rules ?? [];
  const activeCount = rules.filter((r) => r.active).length;

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    const built = buildGlobalDeductionRulePayload(draft, formCurrency, legalEntityId, locale);
    if ('errorKey' in built) {
      setValidationErrorKey(built.errorKey);
      return;
    }
    setValidationErrorKey(null);
    upsertMut.mutate(built.payload);
  };

  const validationErrorMessage = validationErrorKey
    ? validationErrorKey === 'validation.flatAmount'
      ? t('validation.flatAmount', { currency: formCurrency, decimals: String(formMinorUnits) })
      : t(validationErrorKey as never)
    : null;

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        closeLabel={tCommon('close')}
        className="w-full sm:max-w-xl"
        data-testid="hr-global-deduction-rules-drawer"
      >
        <SheetHeader>
          <div className="flex flex-wrap items-center gap-2">
            <SheetTitle>{t('title')}</SheetTitle>
            <Badge variant="outline" data-testid="hr-global-deduction-currency-badge">
              {activeCurrency}
            </Badge>
          </div>
          <SheetDescription>{t('subtitle')}</SheetDescription>
        </SheetHeader>

        <SheetBody className="space-y-5">
          {/* Existing Rules List or Zero-Setup Empty State */}
          <section className="space-y-3" aria-labelledby={`${uid}-list-heading`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 id={`${uid}-list-heading`} className="text-sm font-semibold text-foreground">
                  {t('listTitle')}
                </h3>
                <Badge variant="secondary" data-testid="hr-global-deduction-active-count">
                  {t('activeCountBadge', { count: String(activeCount) })}
                </Badge>
              </div>
              <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                <Checkbox
                  checked={showInactive}
                  onCheckedChange={(checked) => setShowInactive(Boolean(checked))}
                  data-testid="hr-global-deduction-show-inactive"
                />
                <span>{t('showArchivedLabel')}</span>
              </label>
            </div>

            {listQuery.isPending && listOverride === undefined ? (
              <TableSkeleton columns={3} rows={2} />
            ) : listQuery.error && listOverride === undefined ? (
              <LoadError
                error={listQuery.error}
                refetch={listQuery.refetch}
                isFetching={listQuery.isFetching}
              />
            ) : rules.length === 0 ? (
              <Alert data-testid="hr-global-deduction-empty">
                <AlertTitle>{t('emptyTitle')}</AlertTitle>
                <AlertDescription>{t('emptyHint')}</AlertDescription>
              </Alert>
            ) : (
              <ul className="space-y-2.5" data-testid="hr-global-deduction-rule-list">
                {rules.map((rule) => {
                  const valueDisplay =
                    rule.calcMode === 'flat' && rule.flatAmount !== null
                      ? hrMoney.format(rule.flatAmount, rule.currency)
                      : rule.ratePct !== null
                        ? t('pctValueLabel', { rate: rule.ratePct })
                        : '-';
                  return (
                    <li key={rule.id} data-testid="hr-global-deduction-rule-row">
                      <Card padding="sm" className="block space-y-2">
                        <div className="flex flex-wrap items-start justify-between gap-2">
                          <div className="min-w-0 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <CodeText>{rule.code}</CodeText>
                              <span className="font-medium text-foreground">{rule.label}</span>
                              <Badge variant={kindBadgeVariant(rule.kind)}>
                                {t(`kinds.${rule.kind}`)}
                              </Badge>
                              {!rule.active && (
                                <Badge variant="outline" data-testid={`hr-global-rule-archived-${rule.code}`}>
                                  {t('archivedBadge')}
                                </Badge>
                              )}
                            </div>
                            <p className="text-xs text-muted-foreground">
                              <MoneyText className="font-medium text-foreground">{valueDisplay}</MoneyText>
                              {' / '}
                              {rule.appliesToAll
                                ? t('scopeAllEmployees')
                                : t('scopeSingleEmployee', {
                                    name: rule.employeeName ?? rule.employeeId ?? '',
                                  })}
                            </p>
                            {rule.note && (
                              <p className="text-xs text-subtle-foreground">{rule.note}</p>
                            )}
                          </div>
                          {rule.active && (
                            <div className="flex shrink-0 flex-wrap gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className={PHONE_TARGET}
                                aria-label={t('editRuleAria', { label: rule.label })}
                                onClick={() => {
                                  setDraft(draftFromGlobalDeductionRule(rule, locale));
                                  setValidationErrorKey(null);
                                }}
                                data-testid={`hr-global-rule-edit-${rule.code}`}
                              >
                                {t('editBtn')}
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className={PHONE_TARGET}
                                aria-label={t('archiveRuleAria', { label: rule.label })}
                                loading={archiveMut.isPending && archiveMut.variables === rule.id}
                                disabled={archiveMut.isPending}
                                onClick={() => archiveMut.mutate(rule.id)}
                                data-testid={`hr-global-rule-archive-${rule.code}`}
                              >
                                {t('archiveBtn')}
                              </Button>
                            </div>
                          )}
                        </div>
                      </Card>
                    </li>
                  );
                })}
              </ul>
            )}

            {archiveMut.error && <ErrorText>{errorMessage(archiveMut.error)}</ErrorText>}
          </section>

          {/* Add / Edit Rule Form */}
          <Card padding="md" className="block space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 id={`${uid}-form-heading`} className="text-sm font-semibold text-foreground">
                {draft.id ? t('editFormTitle') : t('createFormTitle')}
              </h3>
              {draft.id && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  onClick={() => {
                    setDraft(emptyGlobalDeductionDraft());
                    setValidationErrorKey(null);
                  }}
                  data-testid="hr-global-rule-cancel-edit"
                >
                  {t('cancelEditBtn')}
                </Button>
              )}
            </div>

            <form
              onSubmit={handleSubmit}
              className="space-y-3"
              aria-labelledby={`${uid}-form-heading`}
              data-testid="hr-global-deduction-rule-form"
            >
              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={`${uid}-code`}>{t('codeLabel')}</Label>
                  <Input
                    id={`${uid}-code`}
                    value={draft.code}
                    maxLength={48}
                    placeholder={t('codePlaceholder')}
                    aria-invalid={validationErrorKey === 'validation.code'}
                    aria-describedby={validationErrorKey === 'validation.code' ? `${uid}-form-error` : undefined}
                    onChange={(e) => setDraft((cur) => ({ ...cur, code: e.target.value }))}
                    className={PHONE_INPUT}
                    data-testid="hr-global-rule-code"
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`${uid}-label`}>{t('labelLabel')}</Label>
                  <Input
                    id={`${uid}-label`}
                    value={draft.label}
                    maxLength={120}
                    placeholder={t('labelPlaceholder')}
                    aria-invalid={validationErrorKey === 'validation.label'}
                    aria-describedby={validationErrorKey === 'validation.label' ? `${uid}-form-error` : undefined}
                    onChange={(e) => setDraft((cur) => ({ ...cur, label: e.target.value }))}
                    className={PHONE_INPUT}
                    data-testid="hr-global-rule-label"
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={`${uid}-kind`}>{t('kindLabel')}</Label>
                  <NativeSelect
                    id={`${uid}-kind`}
                    value={draft.kind}
                    onChange={(e) =>
                      setDraft((cur) => ({
                        ...cur,
                        kind: e.target.value as HrGlobalDeductionRuleKindValue,
                      }))
                    }
                    className={`w-full ${PHONE_SELECT}`}
                    data-testid="hr-global-rule-kind"
                  >
                    {HR_GLOBAL_DEDUCTION_RULE_KIND_VALUES.map((k) => (
                      <NativeSelectOption key={k} value={k}>
                        {t(`kinds.${k}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={`${uid}-calc-mode`}>{t('calcModeLabel')}</Label>
                  <NativeSelect
                    id={`${uid}-calc-mode`}
                    value={draft.calcMode}
                    onChange={(e) =>
                      setDraft((cur) => ({
                        ...cur,
                        calcMode: e.target.value as HrGlobalDeductionCalcModeValue,
                      }))
                    }
                    className={`w-full ${PHONE_SELECT}`}
                    data-testid="hr-global-rule-calc-mode"
                  >
                    {HR_GLOBAL_DEDUCTION_CALC_MODE_VALUES.map((mode) => (
                      <NativeSelectOption key={mode} value={mode}>
                        {t(`calcModes.${mode}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              </div>

              {draft.calcMode === 'flat' ? (
                <div className="space-y-1">
                  <Label htmlFor={`${uid}-flat-amount`}>
                    {t('flatAmountLabel', { currency: formCurrency })}
                  </Label>
                  <Input
                    id={`${uid}-flat-amount`}
                    value={draft.flatAmount}
                    inputMode="decimal"
                    placeholder={formMinorUnits === 0 ? '5000' : locale === 'vi' ? '150,00' : '150.00'}
                    aria-invalid={validationErrorKey === 'validation.flatAmount'}
                    aria-describedby={validationErrorKey === 'validation.flatAmount' ? `${uid}-form-error` : undefined}
                    onChange={(e) =>
                      setDraft((cur) => ({
                        ...cur,
                        flatAmount: sanitizeHrMoneyInput(e.target.value),
                      }))
                    }
                    className={PHONE_INPUT}
                    data-testid="hr-global-rule-flat-amount"
                  />
                  <p className="text-xs text-muted-foreground">
                    {t('flatAmountHint', { currency: formCurrency, decimals: String(formMinorUnits) })}
                  </p>
                </div>
              ) : (
                <div className="space-y-1">
                  <Label htmlFor={`${uid}-rate-pct`}>{t('ratePctLabel')}</Label>
                  <Input
                    id={`${uid}-rate-pct`}
                    value={draft.ratePct}
                    inputMode="decimal"
                    placeholder="10"
                    aria-invalid={validationErrorKey === 'validation.ratePct'}
                    aria-describedby={validationErrorKey === 'validation.ratePct' ? `${uid}-form-error` : undefined}
                    onChange={(e) =>
                      setDraft((cur) => ({
                        ...cur,
                        ratePct: e.target.value.replace(/[^\d.,]/g, ''),
                      }))
                    }
                    className={PHONE_INPUT}
                    data-testid="hr-global-rule-rate-pct"
                  />
                  <p className="text-xs text-muted-foreground">{t('ratePctHint')}</p>
                </div>
              )}

              <div className="space-y-2">
                <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
                  <Checkbox
                    checked={draft.appliesToAll}
                    onCheckedChange={(checked) =>
                      setDraft((cur) => ({
                        ...cur,
                        appliesToAll: Boolean(checked),
                        employeeId: checked ? '' : cur.employeeId,
                      }))
                    }
                    data-testid="hr-global-rule-applies-all"
                  />
                  <span>{t('appliesToAllLabel')}</span>
                </label>

                {!draft.appliesToAll && (
                  <div className="space-y-1">
                    <Label htmlFor={`${uid}-employee`}>{t('employeeLabel')}</Label>
                    <NativeSelect
                      id={`${uid}-employee`}
                      value={draft.employeeId}
                      aria-invalid={validationErrorKey === 'validation.employeeId'}
                      aria-describedby={validationErrorKey === 'validation.employeeId' ? `${uid}-form-error` : undefined}
                      onChange={(e) => setDraft((cur) => ({ ...cur, employeeId: e.target.value }))}
                      className={`w-full ${PHONE_SELECT}`}
                      data-testid="hr-global-rule-employee"
                    >
                      <NativeSelectOption value="">{t('employeePlaceholder')}</NativeSelectOption>
                      {employees.map((emp) => (
                        <NativeSelectOption key={emp.id} value={emp.id}>
                          {emp.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </div>
                )}
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${uid}-note`}>{t('noteLabel')}</Label>
                <Textarea
                  id={`${uid}-note`}
                  value={draft.note}
                  maxLength={1000}
                  rows={2}
                  placeholder={t('notePlaceholder')}
                  onChange={(e) => setDraft((cur) => ({ ...cur, note: e.target.value }))}
                  data-testid="hr-global-rule-note"
                />
              </div>

              {validationErrorMessage && (
                <div id={`${uid}-form-error`} role="alert" data-testid="hr-global-rule-validation-error">
                  <ErrorText>{validationErrorMessage}</ErrorText>
                </div>
              )}
              {upsertMut.error && <ErrorText>{errorMessage(upsertMut.error)}</ErrorText>}

              <div className="flex flex-wrap gap-2 pt-1">
                <Button
                  type="submit"
                  loading={upsertMut.isPending}
                  className={PHONE_TARGET}
                  data-testid="hr-global-rule-submit"
                >
                  {draft.id ? t('saveEditBtn') : t('addRuleBtn')}
                </Button>
              </div>
            </form>
          </Card>
        </SheetBody>

        <SheetFooter>
          <Button
            type="button"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => onOpenChange(false)}
            data-testid="hr-global-deduction-close"
          >
            {tCommon('close')}
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
