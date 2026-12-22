// SPDX-License-Identifier: AGPL-3.0-only
// International Accounting Standards Slice 5 (#11660, Refs #11253):
// 1-tap first-time finance setup card mounted on Accounting Overview for unlocked Global organizations.
// Hidden completely for Vietnam (vn) organizations and once books are locked after the first journal entry.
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
import { ErrorText } from '../ui.tsx';
import { errorMessage, orpc, queryClient } from '../../lib/api.ts';

const MONTHS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

export interface GlobalFinanceSetupCardProps {
  isGlobalOrg: boolean;
  role: string | null | undefined;
  countryCode?: string | null | undefined;
  legalEntityId?: string | undefined;
  ready?: boolean | undefined;
}

function GlobalFinanceSetupForm({
  effective,
  canConfigure,
  countryCode,
  legalEntityId,
}: {
  effective: BooksEffective;
  canConfigure: boolean;
  countryCode?: string | null | undefined;
  legalEntityId?: string | undefined;
}) {
  const t = useTranslations('globalBooks');
  const headingId = useId();
  const regimeId = useId();
  const fyId = useId();

  const preset = getCountryFinancePreset(countryCode ?? effective.countryPreset.countryCode);
  const recommendedRegime: InternationalAccountingRegime = isInternationalRegime(preset.defaultRegime)
    ? preset.defaultRegime
    : 'ifrs_sme';
  const initialRegime: InternationalAccountingRegime = isInternationalRegime(effective.regime)
    ? effective.regime
    : recommendedRegime;
  const initialFyEndMonth = effective.fiscalYearEndMonth || preset.fiscalYearEndMonth || 12;

  const [regime, setRegime] = useState<InternationalAccountingRegime>(initialRegime);
  const [fiscalYearEndMonth, setFiscalYearEndMonth] = useState<number>(initialFyEndMonth);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => crypto.randomUUID());
  const [confirmed, setConfirmed] = useState<string | null>(null);

  const configure = useMutation(
    orpc.booksRegime.configureGlobal.mutationOptions({
      onSuccess: (result) => {
        setIdempotencyKey(crypto.randomUUID());
        setConfirmed(
          t('setup.done', {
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
    if (!canConfigure || configure.isPending) return;
    setConfirmed(null);
    configure.mutate({
      ...(legalEntityId ? { legalEntityId } : {}),
      regime,
      fiscalYearEndMonth,
      idempotencyKey,
    });
  };

  const recommendedLabel = ACCOUNTING_STANDARD_META[recommendedRegime].shortLabel;

  return (
    <Card
      as="section"
      aria-labelledby={headingId}
      className="mb-4 p-4"
      data-testid="global-finance-setup-card"
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 id={headingId} className="text-sm font-semibold text-foreground">
              {t('setup.title')}
            </h2>
            <Badge variant="secondary" data-testid="global-finance-setup-preset-badge">
              {t('setup.recommendedBadge', { country: preset.countryName, standard: recommendedLabel })}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('setup.subtitle')}</p>
        </div>
      </div>

      {canConfigure ? (
        <form onSubmit={handleSubmit} className="mt-4 space-y-3" data-testid="global-finance-setup-form">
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
                disabled={configure.isPending}
                onChange={(e) => setRegime(e.target.value as InternationalAccountingRegime)}
                data-testid="global-finance-setup-regime"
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
                disabled={configure.isPending}
                onChange={(e) => setFiscalYearEndMonth(Number(e.target.value))}
                data-testid="global-finance-setup-fy"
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
              loading={configure.isPending}
              disabled={configure.isPending}
              data-testid="global-finance-setup-submit"
            >
              {t('setup.confirmButton', { standard: ACCOUNTING_STANDARD_META[regime].shortLabel })}
            </Button>
            <p className="text-xs text-subtle-foreground">{t('setup.lockHint')}</p>
          </div>

          {configure.error && <ErrorText>{errorMessage(configure.error)}</ErrorText>}
        </form>
      ) : (
        <div className="mt-3 space-y-2" data-testid="global-finance-setup-readonly">
          <dl className="grid grid-cols-1 gap-2 text-sm sm:grid-cols-2">
            <div>
              <dt className="text-xs text-subtle-foreground">{t('fields.standard')}</dt>
              <dd className="font-medium text-foreground">{ACCOUNTING_STANDARD_META[initialRegime].displayLabel}</dd>
            </div>
            <div>
              <dt className="text-xs text-subtle-foreground">{t('fields.fiscalYearEnd')}</dt>
              <dd className="font-medium text-foreground">{t(`months.m${initialFyEndMonth}`)}</dd>
            </div>
          </dl>
          <p className="text-xs text-subtle-foreground">{t('ownerAdminOnly')}</p>
        </div>
      )}

      <p
        className={confirmed ? 'mt-3 text-sm font-medium text-success' : 'sr-only'}
        role="status"
        aria-live="polite"
        data-testid="global-finance-setup-done"
      >
        {confirmed ?? ''}
      </p>
    </Card>
  );
}

export function GlobalFinanceSetupCard({
  isGlobalOrg,
  role,
  countryCode,
  legalEntityId,
  ready = true,
}: GlobalFinanceSetupCardProps) {
  const effectiveQuery = useQuery({
    ...orpc.booksRegime.effective.queryOptions({
      input: legalEntityId ? { legalEntityId } : {},
    }),
    enabled: isGlobalOrg && ready,
  });

  if (!isGlobalOrg) return null;
  if (effectiveQuery.isPending || !effectiveQuery.data) return null;
  if (effectiveQuery.data.locked) return null;

  const effective = effectiveQuery.data;
  const canConfigure = role === 'owner' || role === 'admin';

  return (
    <GlobalFinanceSetupForm
      key={`${effective.legalEntityId}:${effective.regime}:${effective.fiscalYearEndMonth}`}
      effective={effective}
      canConfigure={canConfigure}
      countryCode={countryCode}
      legalEntityId={legalEntityId ?? effective.legalEntityId}
    />
  );
}
