// SPDX-License-Identifier: AGPL-3.0-only
// Learned bank-line account rules in Settings (#5427): which chart account a bank statement line's words (with no
// party) point at, learned when an approver approved a bank line voucher without a party. Each row names the account,
// who confirmed it, when, and the voucher that taught it; only a keyed hash is stored, so no statement text is kept or
// shown. Owners and admins remove a rule (R1 audited); every role reads them.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { BankAccountRule } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { useChosenEntity } from '../components/entity-switcher.tsx';
import { ErrorText, RowsSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { SETTINGS_CARD } from './settings/tabs.ts';

const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.bankAccountRules.list.key() });

function RuleRow({ rule, canManage }: { rule: BankAccountRule; canManage: boolean }) {
  const t = useTranslations('bankAccountRules');
  const tc = useTranslations('common');
  const f = useFormat();
  const [confirming, setConfirming] = useState(false);
  const remove = useMutation(orpc.bankAccountRules.remove.mutationOptions({ onSuccess: refresh }));
  const name = rule.confirmedBy ?? t('formerMember');
  const account = rule.accountName ? `${rule.accountCode} (${rule.accountName})` : rule.accountCode;
  return (
    <li className="py-2 text-sm">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="break-words text-foreground">{t('forAccount', { account })}</p>
          <p className="mt-1 text-xs text-subtle-foreground">{t('learnedFrom', { name, date: f.date(rule.confirmedAt), code: rule.voucher.code })}</p>
        </div>
        {canManage && !confirming && (
          <Button
            variant="ghost"
            size="sm"
            className="pointer-coarse:min-h-11 max-md:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            disabled={remove.isPending}
            onClick={() => setConfirming(true)}
            aria-label={t('removeOf', { account: rule.accountCode })}
          >
            {t('remove')}
          </Button>
        )}
      </div>
      {confirming && (
        <div className="accounting-panel-reveal mt-2 flex flex-wrap items-center gap-2" role="alert">
          <span className="text-sm text-foreground">{t('confirmRemove')}</span>
          <Button
            loading={remove.isPending}
            variant="destructive"
            size="sm"
            className="pointer-coarse:min-h-11 max-md:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => remove.mutate({ id: rule.id })}
          >
            {t('confirm')}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="pointer-coarse:min-h-11 max-md:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
            disabled={remove.isPending}
            onClick={() => setConfirming(false)}
          >
            {tc('cancel')}
          </Button>
        </div>
      )}
      {remove.error && <ErrorText>{errorMessage(remove.error)}</ErrorText>}
    </li>
  );
}

// Closed by default so the Accounting Settings sub-page stays compact under 1200 px; opens automatically when jumped to via #bank-account-rules.
export function BankAccountRulesCard({ canManage, embedded = false }: { canManage: boolean; embedded?: boolean }) {
  const t = useTranslations('bankAccountRules');
  const headingId = useId();
  const { hash } = useLocation();
  const entity = useChosenEntity();
  const rules = useQuery({ ...orpc.bankAccountRules.list.queryOptions({ input: { legalEntityId: entity.legalEntityId } }), enabled: entity.ready });
  const initialOpen = hash === `#${SETTINGS_CARD.bankAccountRules}`;
  const content = (
    <DisclosureCard
      defaultOpen={initialOpen}
      title={<span id={headingId}>{t('title')}</span>}
      badge={rules.data ? <span className="accounting-status-badge text-xs text-subtle-foreground">{t('count', { count: rules.data.length })}</span> : undefined}
      className={embedded ? 'border-0 rounded-none bg-transparent' : undefined}
      data-testid="bank-account-rules-details"
    >
      <p className="text-sm text-muted-foreground">{t('intro')}</p>
      {rules.data && (
        <p className="sr-only" role="status" aria-live="polite" data-testid="bank-account-rules-live-status">
          {`${t('title')}: ${t('count', { count: rules.data.length })}`}
        </p>
      )}
      {rules.isPending ? (
        <div className="mt-3" data-testid="bank-account-rules-skeleton">
          <RowsSkeleton rows={4} className="mt-0 accounting-shimmer" />
        </div>
      ) : rules.error ? (
        <div className="accounting-panel-reveal mt-3">
          <ErrorText>{errorMessage(rules.error)}</ErrorText>
        </div>
      ) : rules.data.length === 0 ? (
        <p className="mt-3 text-sm text-subtle-foreground">{t('empty')}</p>
      ) : (
        <div className="accounting-table-region accounting-entry-reveal -mx-1 px-1">
          <ul className="mt-3 divide-y">
            {rules.data.map((rule) => (
              <RuleRow key={rule.id} rule={rule} canManage={canManage} />
            ))}
          </ul>
        </div>
      )}
    </DisclosureCard>
  );
  return (
    <section aria-labelledby={headingId} data-testid="bank-account-rules-card">
      {content}
    </section>
  );
}
