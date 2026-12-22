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

export interface GlobalBooksSettingsCardProps {
  role: string | null | undefined;
  countryCode?: string | null | undefined;
  isGlobalOrg?: boolean | undefined;
  legalEntityId?: string | undefined;
}

function GlobalBooksSettingsEditor({
  effective,
  countryCode,
  legalEntityId,
}: {
  effective: BooksEffective;
  countryCode?: string | null | undefined;
  legalEntityId?: string | undefined;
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

  const [regime, setRegime] = useState<InternationalAccountingRegime>(initialRegime);
  const [fiscalYearEndMonth, setFiscalYearEndMonth] = useState<number>(effective.fiscalYearEndMonth);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => crypto.randomUUID());
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const save = useMutation(
    orpc.booksRegime.configureGlobal.mutationOptions({
      onSuccess: (result) => {
        setIdempotencyKey(crypto.randomUUID());
        setSavedNotice(
          t('settings.saved', {
            standard: ACCOUNTING_STANDARD_META[result.regime].displayLabel,
            month: t(`months.m${result.fiscalYearEndMonth}`),
          }),
        );
        void queryClient.invalidateQueries({ queryKey: orpc.booksRegime.effective.key() });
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
    setSavedNotice(null);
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
            aria-label={t('fields.standard')}
            className="w-full [&_select]:min-h-11"
            value={regime}
            disabled={save.isPending}
            onChange={(e) => setRegime(e.target.value as InternationalAccountingRegime)}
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
            aria-label={t('fields.fiscalYearEnd')}
            className="w-full [&_select]:min-h-11"
            value={String(fiscalYearEndMonth)}
            disabled={save.isPending}
            onChange={(e) => setFiscalYearEndMonth(Number(e.target.value))}
            data-testid="global-books-settings-fy"
          >
            {MONTHS.map((m) => (
              <NativeSelectOption key={m} value={String(m)}>
                {t(`months.m${m}`)}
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

      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      <p
        className={savedNotice ? 'text-sm font-medium text-success' : 'sr-only'}
        role="status"
        aria-live="polite"
        data-testid="global-books-settings-done"
      >
        {savedNotice ?? ''}
      </p>
    </form>
  );
}

export function GlobalBooksSettingsCard({
  role,
  countryCode,
  isGlobalOrg = true,
  legalEntityId,
}: GlobalBooksSettingsCardProps) {
  const t = useTranslations('globalBooks');
  const headingId = useId();
  const effectiveQuery = useQuery(
    orpc.booksRegime.effective.queryOptions({
      input: legalEntityId ? { legalEntityId } : {},
    }),
  );

  const effective = effectiveQuery.data;
  const canConfigure = isGlobalOrg && (role === 'owner' || role === 'admin');

  return (
    <Card
      as="section"
      aria-labelledby={headingId}
      padding="md"
      className="block"
      data-testid="global-books-settings-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={headingId} className="text-sm font-semibold text-foreground">
          {t('settings.title')}
        </h2>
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

      {effectiveQuery.error && (
        <div className="mt-3">
          <ErrorText>{errorMessage(effectiveQuery.error)}</ErrorText>
        </div>
      )}
      {effectiveQuery.isPending && !effectiveQuery.error && (
        <div className="mt-3">
          <RowsSkeleton rows={2} />
        </div>
      )}

      {effective && (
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
                {t(`months.m${effective.fiscalYearEndMonth}`)}
              </dd>
            </div>
          </dl>

          {effective.locked ? (
            <p className="mt-3 text-xs text-subtle-foreground" data-testid="global-books-locked-note">
              {t('settings.lockedHint')}
            </p>
          ) : canConfigure ? (
            <GlobalBooksSettingsEditor
              key={`${effective.legalEntityId}:${effective.regime}:${effective.fiscalYearEndMonth}`}
              effective={effective}
              countryCode={countryCode}
              legalEntityId={legalEntityId ?? effective.legalEntityId}
            />
          ) : (
            <p className="mt-3 text-xs text-subtle-foreground" data-testid="global-books-readonly-note">
              {t('ownerAdminOnly')}
            </p>
          )}
        </>
      )}
    </Card>
  );
}
