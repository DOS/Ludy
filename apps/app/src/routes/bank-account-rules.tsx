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
import { Card } from '@ludy/ui/components/card';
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
          <Button variant="ghost" size="sm" className="pointer-coarse:min-h-11" disabled={remove.isPending} onClick={() => setConfirming(true)} aria-label={t('removeOf', { account: rule.accountCode })}>
            {t('remove')}
          </Button>
        )}
      </div>
      {confirming && (
        <div className="mt-2 flex flex-wrap items-center gap-2" role="alert">
          <span className="text-sm text-foreground">{t('confirmRemove')}</span>
          <Button loading={remove.isPending} variant="destructive" size="sm" className="pointer-coarse:min-h-11" onClick={() => remove.mutate({ id: rule.id })}>
            {t('confirm')}
          </Button>
          <Button variant="ghost" size="sm" className="pointer-coarse:min-h-11" disabled={remove.isPending} onClick={() => setConfirming(false)}>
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
  const initialOpen = hash === `#${SETTINGS_CARD.bankAccountRules}` ? true : undefined;
  const content = (
    <details open={initialOpen} data-testid="bank-account-rules-details">
      <summary className="flex min-h-11 cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
        <span id={headingId} className="text-sm font-medium text-muted-foreground">
          {t('title')}
        </span>
        {rules.data && <span className="text-xs text-subtle-foreground">{t('count', { count: rules.data.length })}</span>}
      </summary>
      <p className="mt-2 text-sm text-muted-foreground">{t('intro')}</p>
      {rules.isPending ? (
        <RowsSkeleton />
      ) : rules.error ? (
        <ErrorText>{errorMessage(rules.error)}</ErrorText>
      ) : rules.data.length === 0 ? (
        <p className="mt-3 text-sm text-subtle-foreground">{t('empty')}</p>
      ) : (
        <ul className="mt-3 divide-y">
          {rules.data.map((rule) => (
            <RuleRow key={rule.id} rule={rule} canManage={canManage} />
          ))}
        </ul>
      )}
    </details>
  );
  if (embedded) {
    return (
      <section role="region" aria-labelledby={headingId} className="px-4 py-2" data-testid="bank-account-rules-card">
        {content}
      </section>
    );
  }
  return (
    <Card role="region" aria-labelledby={headingId} className="block px-4 py-2" data-testid="bank-account-rules-card">
      {content}
    </Card>
  );
}
