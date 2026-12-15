// SPDX-License-Identifier: AGPL-3.0-only
// Circular 58/2026/TT-BTC micro-enterprise opt-in card in Settings > Accounting (issue #8905, TT58-1; parent #8461).
// View-Over-TT133 pattern: TT133 remains the onboarding default and internal double-entry engine.
// Every member reads; owners and admins record append-only opt-in or non-destructive opt-out rows (R1, audited).
// Draft/Preview notice stays prominent until accountant (#61) primary-text verification is complete. Zero AI copy.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useId, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type {
  BooksRegimeEntity,
  MicroEnterpriseCitMethod,
  MicroEnterpriseVatMethod,
  Tt58ProfileView,
} from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ErrorText, RowsSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';

type GroupOption = {
  id: '1' | '2' | '3' | '4';
  vatMethod: MicroEnterpriseVatMethod;
  citMethod: MicroEnterpriseCitMethod;
};

const GROUPS: readonly GroupOption[] = [
  { id: '1', vatMethod: 'deduction', citMethod: 'income' },
  { id: '2', vatMethod: 'percentage', citMethod: 'income' },
  { id: '3', vatMethod: 'deduction', citMethod: 'percentage' },
  { id: '4', vatMethod: 'percentage', citMethod: 'percentage' },
];

function groupKeyOf(vatMethod: MicroEnterpriseVatMethod, citMethod: MicroEnterpriseCitMethod): GroupOption['id'] {
  if (vatMethod === 'deduction' && citMethod === 'income') return '1';
  if (vatMethod === 'percentage' && citMethod === 'income') return '2';
  if (vatMethod === 'deduction' && citMethod === 'percentage') return '3';
  return '4';
}

function fiscalYearChoices(earliestEffectiveFrom: string, count = 4): string[] {
  const startYear = Number(earliestEffectiveFrom.slice(0, 4));
  const suffix = earliestEffectiveFrom.slice(4);
  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    out.push(`${startYear + i}${suffix}`);
  }
  return out;
}

function EntityTt58Profile({
  entity,
  canManage,
  named,
}: {
  entity: BooksRegimeEntity;
  canManage: boolean;
  named: boolean;
}) {
  const t = useTranslations('tt58Profile');
  const f = useFormat();
  const formHeadingId = useId();
  const effectiveSelectId = useId();
  const radioName = useId();

  const query = useQuery(orpc.tt58.profileGet.queryOptions({ input: { legalEntityId: entity.legalEntityId } }));
  const view: Tt58ProfileView | undefined = query.data;

  const [mode, setMode] = useState<'optIn' | 'optOut' | null>(null);
  const [selectedGroup, setSelectedGroup] = useState<GroupOption['id']>('1');
  const [effectiveFrom, setEffectiveFrom] = useState<string>('');
  const [done, setDone] = useState<string | null>(null);
  const [idempotencyKey, setIdempotencyKey] = useState(() => crypto.randomUUID());

  const save = useMutation(
    orpc.tt58.profileSet.mutationOptions({
      onSuccess: (result) => {
        setIdempotencyKey(crypto.randomUUID());
        setMode(null);
        const latest = result.history[0];
        if (latest) {
          setDone(
            latest.enabled
              ? t('doneOptIn', { date: f.date(latest.effectiveFrom) })
              : t('doneOptOut', { date: f.date(latest.effectiveFrom) }),
          );
        }
        void queryClient.invalidateQueries({ queryKey: orpc.tt58.profileGet.key() });
      },
      onError: () => {
        void queryClient.invalidateQueries({ queryKey: orpc.tt58.profileGet.key() });
      },
    }),
  );

  if (query.error) {
    return (
      <section className="pt-4 first:pt-0" aria-label={entity.name} data-testid="tt58-profile-entity">
        {named && <h3 className="text-sm font-semibold text-foreground">{entity.name}</h3>}
        <ErrorText>{errorMessage(query.error)}</ErrorText>
      </section>
    );
  }

  if (!view) {
    return (
      <section className="pt-4 first:pt-0" aria-label={entity.name} data-testid="tt58-profile-entity">
        {named && <h3 className="text-sm font-semibold text-foreground">{entity.name}</h3>}
        <RowsSkeleton rows={2} />
      </section>
    );
  }

  const latestRow = view.history[0] ?? null;
  const activeEnabled = view.active?.enabled === true;
  const scheduledRow = latestRow && latestRow.effectiveFrom > view.date ? latestRow : null;
  const choices = fiscalYearChoices(view.earliestEffectiveFrom, 4);
  const chosenDate = choices.includes(effectiveFrom) ? effectiveFrom : view.earliestEffectiveFrom;
  const isCurrentlyEnabledOrScheduled = activeEnabled || scheduledRow?.enabled === true;

  const openOptIn = () => {
    setDone(null);
    save.reset();
    if (latestRow) {
      setSelectedGroup(groupKeyOf(latestRow.vatMethod, latestRow.citMethod));
    } else {
      setSelectedGroup('1');
    }
    setEffectiveFrom(view.earliestEffectiveFrom);
    setMode('optIn');
  };

  const openOptOut = () => {
    setDone(null);
    save.reset();
    setEffectiveFrom(view.earliestEffectiveFrom);
    setMode('optOut');
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (mode === 'optIn') {
      const group = GROUPS.find((g) => g.id === selectedGroup) ?? {
        id: '1' as const,
        vatMethod: 'deduction' as const,
        citMethod: 'income' as const,
      };
      save.mutate({
        legalEntityId: view.legalEntityId,
        effectiveFrom: chosenDate,
        enabled: true,
        vatMethod: group.vatMethod,
        citMethod: group.citMethod,
        idempotencyKey,
      });
    } else if (mode === 'optOut') {
      const refRow = latestRow ?? view.active;
      save.mutate({
        legalEntityId: view.legalEntityId,
        effectiveFrom: chosenDate,
        enabled: false,
        vatMethod: refRow?.vatMethod ?? 'deduction',
        citMethod: refRow?.citMethod ?? 'income',
        idempotencyKey,
      });
    }
  };

  return (
    <section
      aria-label={view.entityName}
      className="pt-4 first:pt-0"
      data-testid="tt58-profile-entity"
      data-eligible={view.eligible ? 'true' : 'false'}
    >
      {named && <h3 className="text-sm font-semibold text-foreground">{view.entityName}</h3>}

      {!view.eligible && (
        <p className="mt-1 text-sm text-muted-foreground" data-testid="tt58-ineligible">
          {view.ineligibleReason === 'HOUSEHOLD' ? t('ineligibleHousehold') : t('ineligibleTt99')}
        </p>
      )}

      {view.eligible && (
        <>
          <p className="mt-1 text-sm text-foreground" data-testid="tt58-current-state">
            {view.active?.enabled
              ? t('stateEnabled', {
                  group: groupKeyOf(view.active.vatMethod, view.active.citMethod),
                  date: f.date(view.active.effectiveFrom),
                })
              : view.active && !view.active.enabled
                ? t('stateOptedOut', { date: f.date(view.active.effectiveFrom) })
                : t('stateDefaultTt133')}
          </p>

          {scheduledRow && (
            <p className="mt-1 text-sm text-muted-foreground" data-testid="tt58-scheduled-state">
              {scheduledRow.enabled
                ? t('scheduledOptIn', {
                    group: groupKeyOf(scheduledRow.vatMethod, scheduledRow.citMethod),
                    date: f.date(scheduledRow.effectiveFrom),
                  })
                : t('scheduledOptOut', { date: f.date(scheduledRow.effectiveFrom) })}
            </p>
          )}

          {!canManage && <p className="mt-2 text-xs text-subtle-foreground">{t('managersOnly')}</p>}

          {canManage && mode === null && (
            <div className="mt-3 flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                data-testid="tt58-open-opt-in"
                onClick={openOptIn}
              >
                {isCurrentlyEnabledOrScheduled ? t('changePreset') : t('optInAction')}
              </Button>
              {isCurrentlyEnabledOrScheduled && (
                <Button
                  type="button"
                  variant="ghost"
                  className="min-h-11"
                  data-testid="tt58-open-opt-out"
                  onClick={openOptOut}
                >
                  {t('optOutAction')}
                </Button>
              )}
            </div>
          )}

          {canManage && mode !== null && (
            <form
              aria-labelledby={formHeadingId}
              className="mt-3 space-y-4 rounded-lg border border-border p-3"
              data-testid="tt58-profile-form"
              onSubmit={handleSubmit}
            >
              <p id={formHeadingId} className="text-sm font-medium text-foreground">
                {mode === 'optIn' ? t('formOptInTitle') : t('formOptOutTitle')}
              </p>

              {mode === 'optOut' && <p className="text-sm text-muted-foreground">{t('formOptOutDescription')}</p>}

              {mode === 'optIn' && (
                <fieldset className="space-y-2">
                  <legend className="text-sm font-medium text-foreground">{t('groupLegend')}</legend>
                  <div className="space-y-2">
                    {GROUPS.map((group) => {
                      const radioId = `${radioName}-g${group.id}`;
                      return (
                        <label
                          key={group.id}
                          htmlFor={radioId}
                          className="flex min-h-11 cursor-pointer items-start gap-2 rounded-md border border-border p-2.5 text-sm text-foreground"
                        >
                          <input
                            id={radioId}
                            type="radio"
                            name={radioName}
                            value={group.id}
                            checked={selectedGroup === group.id}
                            disabled={save.isPending}
                            onChange={() => setSelectedGroup(group.id)}
                            className="mt-1 h-4 w-4 shrink-0"
                          />
                          <span className="space-y-0.5">
                            <span className="block font-medium text-foreground">{t(`groups.g${group.id}.title`)}</span>
                            <span className="block text-xs text-muted-foreground">{t(`groups.g${group.id}.detail`)}</span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </fieldset>
              )}

              <div className="space-y-1">
                <label htmlFor={effectiveSelectId} className="block text-sm font-medium text-foreground">
                  {t('effectiveFromLabel')}
                </label>
                <NativeSelect
                  id={effectiveSelectId}
                  name="effectiveFrom"
                  value={chosenDate}
                  disabled={save.isPending}
                  onChange={(e) => setEffectiveFrom(e.target.value)}
                  className="w-full sm:w-auto"
                >
                  {choices.map((date) => (
                    <NativeSelectOption key={date} value={date}>
                      {f.date(date)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
                <p className="text-xs text-subtle-foreground">{t('effectiveFromHint')}</p>
              </div>

              <div className="flex flex-wrap gap-2">
                <Button type="submit" disabled={save.isPending} className="min-h-11" data-testid="tt58-submit">
                  {mode === 'optIn'
                    ? t('confirmOptIn', { date: f.date(chosenDate) })
                    : t('confirmOptOut', { date: f.date(chosenDate) })}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  disabled={save.isPending}
                  className="min-h-11"
                  onClick={() => {
                    save.reset();
                    setMode(null);
                  }}
                >
                  {t('cancel')}
                </Button>
              </div>

              {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
            </form>
          )}

          {view.history.length > 0 && (
            <div className="mt-3 space-y-1" data-testid="tt58-history">
              <p className="text-xs font-medium text-muted-foreground">{t('historyTitle')}</p>
              <ul className="space-y-1 text-xs text-muted-foreground">
                {view.history.map((row) => (
                  <li key={row.id}>
                    {row.enabled
                      ? t('historyEnabledRow', {
                          date: f.date(row.effectiveFrom),
                          group: groupKeyOf(row.vatMethod, row.citMethod),
                        })
                      : t('historyDisabledRow', { date: f.date(row.effectiveFrom) })}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}

      <p className={done ? 'mt-3 text-sm text-foreground' : 'sr-only'} role="status" data-testid="tt58-profile-done">
        {done}
      </p>
    </section>
  );
}

export function Tt58ProfileCard({ role }: { role: string | null | undefined }) {
  const t = useTranslations('tt58Profile');
  const headingId = useId();
  const booksState = useQuery(orpc.booksRegime.state.queryOptions());
  const entities = booksState.data?.entities ?? [];
  const canManage = role === 'owner' || role === 'admin';

  return (
    <Card role="group" aria-labelledby={headingId} className="block p-0" data-testid="tt58-profile-card">
      <DisclosureCard
        title={
          <span id={headingId} className="text-sm font-medium text-muted-foreground">
            {t('title')}
          </span>
        }
        badge={
          <span className="text-xs font-medium text-muted-foreground" data-testid="tt58-draft-badge">
            {t('draftBadge')}
          </span>
        }
        keepMounted
        className="border-0"
        data-testid="tt58-profile-details"
      >
        <p
          className="rounded-md border border-border bg-muted/40 p-2.5 text-xs text-foreground"
          data-testid="tt58-draft-notice"
        >
          {t('draftNotice')}
        </p>
        <p className="mt-3 text-sm text-muted-foreground">{t('intro')}</p>
        {booksState.error && <ErrorText>{errorMessage(booksState.error)}</ErrorText>}
        {!booksState.data && !booksState.error && <RowsSkeleton rows={2} />}
        {entities.length > 0 && (
          <div className="mt-4 space-y-4 divide-y divide-border">
            {entities.map((entity) => (
              <EntityTt58Profile
                key={entity.legalEntityId}
                entity={entity}
                canManage={canManage}
                named={entities.length > 1}
              />
            ))}
          </div>
        )}
      </DisclosureCard>
    </Card>
  );
}
