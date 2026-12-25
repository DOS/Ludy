// SPDX-License-Identifier: AGPL-3.0-only
// The account suggested for the voucher of an open bank line that names no party (#5421), under the form's "lines" heading. Code decided what is on offer (the entity's chart, the direction, a built-in keyword list) and the
// finance coworker, when asked, only picked one of those options; the suggestion is display only. Nothing is preselected: the form's account changes only when the person presses the button, they can change it again, and
// the voucher is entered and approved as before (R3, four-eyes, fresh MFA). It is shown only when the server returns one: with AI off, a spent budget, an unusable answer or a line that is not one to suggest for, nothing is
// rendered and the form is the same as without it (a built-in keyword's suggestion needs no model, so it shows whatever the state of AI). Not refetched on window focus: a model call costs and the server keeps an answer for a while.
import { useQuery } from '@tanstack/react-query';
import { highValueThresholdForCurrency } from '@ludy/l10n-vn';
import { useLocale, useTranslations } from 'use-intl';
import { Button } from '@ludy/ui/components/button';
import { normalizeOrgCurrency, useOrgCurrency } from '../i18n/provider.tsx';
import { formatMoney } from '../lib/format.ts';
import { ConfidenceReasonChips, ConfidenceTierBadge } from './proposal-badges.tsx';
import { orpc } from '../lib/api.ts';

export function BankAccountSuggestion({
  bankLineId,
  currentAccount,
  bookCurrency,
  onUse,
}: {
  bankLineId: string;
  currentAccount: string;
  bookCurrency?: string | undefined;
  onUse: (account: string) => void;
}) {
  const t = useTranslations('vouchers');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const orgCurrency = useOrgCurrency();
  const resolvedCurrency = normalizeOrgCurrency(bookCurrency ?? orgCurrency);
  const answer = useQuery({ ...orpc.bank.accountSuggest.queryOptions({ input: { bankLineId } }), retry: false, staleTime: 5 * 60_000, refetchOnWindowFocus: false });
  const suggestion = answer.data?.suggestion ?? null;
  if (!suggestion || suggestion.account === currentAccount) return null;
  const values = { code: suggestion.account, name: suggestion.name };
  const label =
    suggestion.source === 'learned'
      ? t('form.accountSuggestLearned', values)
      : suggestion.source === 'ai'
        ? t('form.accountSuggestAi', values)
        : t('form.accountSuggestKeyword', values);
  const useLabel = t('form.accountSuggestUse', { code: suggestion.account });
  const hasHighValueCap = suggestion.confidenceReasons?.includes('high_value_amount') ?? false;
  const sourceNote = t(`form.accountSuggestWhy.sources.${suggestion.source}`);
  const thresholdFormatted = formatMoney(highValueThresholdForCurrency(resolvedCurrency), locale, resolvedCurrency);
  return (
    <div role="note" className="mt-2 space-y-1.5 text-xs text-foreground" data-testid="bank-account-suggestion">
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1">{label}</p>
        <Button
          type="button"
          variant="outline"
          className="min-h-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-label={t('form.accountSuggestWhy.useAccountAria', { label: useLabel, name: suggestion.name })}
          onClick={() => onUse(suggestion.account)}
        >
          {useLabel}
        </Button>
      </div>
      {suggestion.confidenceTier && (
        <div className="space-y-1" data-testid="bank-account-suggestion-confidence">
          <div className="flex flex-wrap items-center gap-1.5">
            <ConfidenceTierBadge
              tier={suggestion.confidenceTier}
              score={suggestion.confidenceScore}
            />
            <ConfidenceReasonChips reasons={suggestion.confidenceReasons} bookCurrency={resolvedCurrency} />
          </div>
          <p className="text-xs text-subtle-foreground" data-testid="bank-account-suggestion-why">
            {hasHighValueCap
              ? t('form.accountSuggestWhy.highValueNote', { source: sourceNote, threshold: thresholdFormatted })
              : t('form.accountSuggestWhy.standardNote', { source: sourceNote })}
          </p>
        </div>
      )}
    </div>
  );
}
