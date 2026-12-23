// SPDX-License-Identifier: AGPL-3.0-only
// International Accounting Standards Slice 5 (#11660, Refs #11253):
// Settings > Accounting card displaying active accounting standard, chart version, fiscal year end month,
// and lock status, with owner/admin edit capability on unlocked Global organizations.
// 100% deterministic / AI-off; zero coworker chat controls (DESIGN.md 1.1 / #1210).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  ACCOUNTING_STANDARD_META,
  INTERNATIONAL_ACCOUNTING_REGIMES,
  getCountryFinancePreset,
  isInternationalRegime,
  type BooksEffective,
  type InternationalAccountingRegime,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText, RowsSkeleton } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;
type MonthNum = (typeof MONTHS)[number];

function toMonthKey(month: number): `months.m${MonthNum}` {
  const safe = (month >= 1 && month <= 12 ? Math.trunc(month) : 12) as MonthNum;
  return `months.m${safe}`;
}

export interface GlobalBooksSettingsCardProps {
  role: string | null | undefined;
  countryCode?: string | null | undefined;
  isGlobalOrg?: boolean | undefined;
  legalEntityId?: string | undefined;
  entityKind?: string | undefined;
  entityName?: string | undefined;
  hasOtherEntities?: boolean | undefined;
  ready?: boolean | undefined;
}

function configureErrorText(error: unknown, t: ReturnType<typeof useTranslations<'globalBooks'>>): string {
  const code = typeof error === 'object' && error !== null && 'code' in error ? String((error as { code?: unknown }).code ?? '') : '';
  if (code === 'FISCAL_YEAR_END_LOCKED') return t('errors.fiscalYearEndLocked');
  return errorMessage(error);
}

function GlobalBooksSettingsEditor({
  effective,
  countryCode,
  legalEntityId,
  entityKind,
  hasSavedFiscalYear,
  hasOtherEntities,
  onSaved,
}: {
  effective: BooksEffective;
  countryCode?: string | null | undefined;
  legalEntityId?: string | undefined;
  entityKind?: string | undefined;
  hasSavedFiscalYear: boolean;
  hasOtherEntities: boolean;
  onSaved: (message: string | null) => void;
}) {
  const t = useTranslations('globalBooks');
  const regimeId = useId();
  const fyId = useId();

  const preset = getCountryFinancePreset(countryCode ?? effective.countryPreset.countryCode);
  const fallbackRegime: InternationalAccountingRegime = isInternationalRegime(preset.defaultRegime)
    ? preset.defaultRegime
    : 'ifrs_sme';
  const initialRegime: InternationalAccountingRegime = isInternationalRegime(effective.regime)
    ? effective.regime
    : fallbackRegime;
  const initialFyEndMonth =
    entityKind === 'household'
      ? 12
      : effective.isInternational || hasSavedFiscalYear || hasOtherEntities
        ? effective.fiscalYearEndMonth
        : preset.fiscalYearEndMonth;

  const [regime, setRegime] = useState<InternationalAccountingRegime>(initialRegime);
  const [fiscalYearEndMonth, setFiscalYearEndMonth] = useState<number>(initialFyEndMonth);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => crypto.randomUUID());

  const save = useMutation(
    orpc.booksRegime.configureGlobal.mutationOptions({
      onSuccess: (result) => {
        setIdempotencyKey(crypto.randomUUID());
        onSaved(
          t('settings.saved', {
            standard: ACCOUNTING_STANDARD_META[result.regime].displayLabel,
            month: t(toMonthKey(result.fiscalYearEndMonth)),
          }),
        );
        void queryClient.invalidateQueries({ queryKey: orpc.booksRegime.effective.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.accounts.list.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.financeOverview.get.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.ledger.statements.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.ledger.period.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.org.taxProfile.key() });
      },
      onError: () => {
        void queryClient.invalidateQueries({ queryKey: orpc.booksRegime.effective.key() });
      },
    }),
  );

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (save.isPending) return;
    onSaved(null);
    save.mutate({
      ...(legalEntityId ? { legalEntityId } : {}),
      regime,
      fiscalYearEndMonth,
      idempotencyKey,
    });
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="mt-4 space-y-3 border-t border-border pt-4"
      data-testid="global-books-settings-form"
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <div className="min-w-0 space-y-1">
          <label htmlFor={regimeId} className="block text-xs font-medium text-muted-foreground">
            {t('fields.standard')}
          </label>
          <NativeSelect
            id={regimeId}
            className="w-full [&_select]:min-h-11"
            value={regime}
            disabled={save.isPending}
            onChange={(e) => {
              setRegime(e.target.value as InternationalAccountingRegime);
              setIdempotencyKey(crypto.randomUUID());
            }}
            data-testid="global-books-settings-regime"
          >
            {INTERNATIONAL_ACCOUNTING_REGIMES.map((code) => (
              <NativeSelectOption key={code} value={code}>
                {ACCOUNTING_STANDARD_META[code].displayLabel}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>

        <div className="min-w-0 space-y-1">
          <label htmlFor={fyId} className="block text-xs font-medium text-muted-foreground">
            {t('fields.fiscalYearEnd')}
          </label>
          <NativeSelect
            id={fyId}
            className="w-full [&_select]:min-h-11"
            value={String(fiscalYearEndMonth)}
            disabled={save.isPending}
            onChange={(e) => {
              setFiscalYearEndMonth(Number(e.target.value));
              setIdempotencyKey(crypto.randomUUID());
            }}
            data-testid="global-books-settings-fy"
          >
            {MONTHS.map((m) => (
              <NativeSelectOption key={m} value={String(m)}>
                {t(toMonthKey(m))}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <Button
          type="submit"
          className="min-h-11"
          loading={save.isPending}
          disabled={save.isPending}
          data-testid="global-books-settings-save"
        >
          {t('settings.saveButton')}
        </Button>
      </div>

      {save.error && <ErrorText>{configureErrorText(save.error, t)}</ErrorText>}
    </form>
  );
}

export function GlobalBooksSettingsCard({
  role,
  countryCode,
  isGlobalOrg = true,
  legalEntityId,
  entityKind,
  entityName,
  hasOtherEntities = false,
  ready = true,
}: GlobalBooksSettingsCardProps) {
  const t = useTranslations('globalBooks');
  const headingId = useId();
  const [savedNotice, setSavedNotice] = useState<string | null>(null);
  const effectiveQuery = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: legalEntityId ? { legalEntityId } : {},
    }),
    enabled: ready,
  });
  const taxProfileQuery = useQuery({
    ...orpc.org.taxProfile.queryOptions(),
    enabled: ready && isGlobalOrg,
  });

  const effective = effectiveQuery.data;
  const hasSavedFiscalYear = taxProfileQuery.data?.since !== null && taxProfileQuery.data?.since !== undefined;
  const canConfigure = isGlobalOrg && (role === 'owner' || role === 'admin');

  return (
    <Card
      role="region"
      aria-labelledby={headingId}
      padding="md"
      className="block"
      data-testid="global-books-settings-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <h2 id={headingId} className="text-sm font-semibold text-foreground">
            {t('settings.title')}
          </h2>
          {entityName && (
            <Badge variant="outline" data-testid="global-books-entity-name">
              {entityName}
            </Badge>
          )}
        </div>
        {effective && (
          <Badge
            variant={effective.locked ? 'secondary' : 'outline'}
            data-testid="global-books-lock-badge"
          >
            {effective.locked ? t('settings.lockedBadge') : t('settings.unlockedBadge')}
          </Badge>
        )}
      </div>
      <p className="mt-1 text-xs text-muted-foreground">{t('settings.subtitle')}</p>

      {(effectiveQuery.error || (isGlobalOrg && taxProfileQuery.error && !taxProfileQuery.data)) && (
        <div className="mt-3">
          <ErrorText>{errorMessage(effectiveQuery.error ?? taxProfileQuery.error)}</ErrorText>
        </div>
      )}
      {(!ready || (effectiveQuery.isPending && !effectiveQuery.error) || (isGlobalOrg && taxProfileQuery.isPending && !taxProfileQuery.error)) && (
        <div className="mt-3">
          <RowsSkeleton rows={2} />
        </div>
      )}

      {effective && (!isGlobalOrg || (!taxProfileQuery.isPending && (!taxProfileQuery.error || Boolean(taxProfileQuery.data)))) && (
        <>
          <dl className="mt-4 grid grid-cols-1 gap-3 text-sm sm:grid-cols-3">
            <div>
              <dt className="text-xs text-subtle-foreground">{t('fields.standard')}</dt>
              <dd className="font-medium text-foreground" data-testid="global-books-active-standard">
                {ACCOUNTING_STANDARD_META[effective.regime].displayLabel}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-subtle-foreground">{t('fields.chartVersion')}</dt>
              <dd className="font-mono text-foreground" data-testid="global-books-chart-version">
                {effective.version}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-subtle-foreground">{t('fields.fiscalYearEnd')}</dt>
              <dd className="font-medium text-foreground" data-testid="global-books-fy-end">
                {t(toMonthKey(effective.fiscalYearEndMonth))}
              </dd>
            </div>
          </dl>

          {effective.locked ? (
            <p className="mt-3 text-xs text-subtle-foreground" data-testid="global-books-locked-note">
              {t('settings.lockedHint')}
            </p>
          ) : canConfigure ? (
            <GlobalBooksSettingsEditor
              key={`${effective.legalEntityId}:${effective.regime}:${effective.fiscalYearEndMonth}:${entityKind ?? 'company'}:${hasSavedFiscalYear ? '1' : '0'}:${hasOtherEntities ? '1' : '0'}`}
              effective={effective}
              countryCode={countryCode}
              legalEntityId={legalEntityId ?? effective.legalEntityId}
              entityKind={entityKind}
              hasSavedFiscalYear={hasSavedFiscalYear}
              hasOtherEntities={hasOtherEntities}
              onSaved={setSavedNotice}
            />
          ) : (
            <p className="mt-3 text-xs text-subtle-foreground" data-testid="global-books-readonly-note">
              {t('ownerAdminOnly')}
            </p>
          )}
        </>
      )}

      <p
        className={savedNotice ? 'mt-3 text-sm font-medium text-success' : 'sr-only'}
        role="status"
        aria-live="polite"
        data-testid="global-books-settings-done"
      >
        {savedNotice ?? ''}
      </p>
    </Card>
  );
}
