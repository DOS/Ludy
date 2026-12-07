// SPDX-License-Identifier: AGPL-3.0-only
// Inline hint when a voucher or general journal voucher enters a new staff advance (debit on 141*) for a person who
// still holds an unsettled advance (#6926, follow-up of #6916). Reads finance.advance.list only when at least one
// named party has a 141* advance line; displays each person's open balance and oldest unsettled date with plain wording
// referencing Circular 133/2016/TT-BTC Art. 21 khoản 1(d). Hint only: nothing is blocked and nothing is a legal verdict.
import { useQuery } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import { isCalendarDate, type StaffAdvance, type StaffAdvancesInput } from '@ludy/kernel-contract';
import { useFormat } from '../i18n/provider.tsx';
import { orpc } from '../lib/api.ts';
import { findOpenAdvancesForParties } from '../lib/staff-advances.ts';

export function AdvanceOpenHintList({ openAdvances }: { openAdvances: readonly StaffAdvance[] }) {
  const t = useTranslations('financeOverview.staffAdvances');
  const f = useFormat();
  return (
    <div aria-live="polite" className="empty:hidden">
      {openAdvances.length > 0 ? (
        <div role="status" data-testid="advance-open-hint" className="space-y-1.5 rounded-md border border-border bg-muted/50 p-3 text-sm text-foreground">
          {openAdvances.length === 1 ? (
            <p data-testid="advance-open-hint-item">
              {openAdvances[0]!.oldestDate !== null
                ? t('openHintPerson', { name: openAdvances[0]!.name, amount: f.money(openAdvances[0]!.balance), date: f.date(openAdvances[0]!.oldestDate) })
                : t('openHintPersonUnknownDate', { name: openAdvances[0]!.name, amount: f.money(openAdvances[0]!.balance) })}
            </p>
          ) : (
            <ul className="list-disc space-y-1 pl-4">
              {openAdvances.map((person) => (
                <li key={person.partyId} data-testid="advance-open-hint-item">
                  {person.oldestDate !== null
                    ? t('openHintPerson', { name: person.name, amount: f.money(person.balance), date: f.date(person.oldestDate) })
                    : t('openHintPersonUnknownDate', { name: person.name, amount: f.money(person.balance) })}
                </li>
              ))}
            </ul>
          )}
          <p className="text-xs text-muted-foreground" data-testid="advance-open-hint-rule">
            {t('openHintRule')}
          </p>
        </div>
      ) : null}
    </div>
  );
}

export function AdvanceOpenHint({
  partyIds,
  date,
  legalEntityId,
  ready,
}: {
  partyIds: readonly string[];
  date: string;
  legalEntityId?: string | undefined;
  ready: boolean;
}) {
  const enabled = ready && partyIds.length > 0;
  const input: StaffAdvancesInput = {
    ...(isCalendarDate(date) ? { asOf: date } : {}),
    ...(legalEntityId ? { legalEntityId } : {}),
  };
  const read = useQuery({
    ...orpc.financeStaffAdvances.get.queryOptions({ input }),
    enabled,
    retry: false,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const openAdvances = enabled ? findOpenAdvancesForParties(read.data, partyIds) : [];
  return <AdvanceOpenHintList openAdvances={openAdvances} />;
}
