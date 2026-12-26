// SPDX-License-Identifier: AGPL-3.0-only
// Period lock (#329) on the ledger screen: what is locked and who changed it last; owners and admins lock the next
// month once it has ended (the first lock may name any month that has); owners and chief accountants (#1279, or of
// that entity, #1507) unlock the last locked month with a reason and a fresh second factor (R3).
// Hardened (#12790): fail-closed orgMatchesSlug guard via useParams({ strict: false }), full form/idempotency reset on
// [slug, entity.legalEntityId], Global-safe local calendar month boundary, and >=44px (min-h-11) mobile controls.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { isGlobalPack, vietnamMonth } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { canLockPeriods, monthLabel, previousMonth } from '../lib/period-lock.ts';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { DateInput } from './date-input.tsx';
import { useChosenEntity } from './entity-switcher.tsx';
import { StepUpPrompt } from './two-factor.tsx';
import { ErrorText } from './ui.tsx';

/** Local calendar month (`YYYY-MM`) for Global organizations outside Vietnam UTC+7. */
export function localCalendarMonth(now: Date = new Date()): string {
  const month = String(now.getMonth() + 1).padStart(2, '0');
  return `${now.getFullYear()}-${month}`;
}

/**
 * Resolves the current accounting month: Vietnam time for VN books, and the earlier of local
 * calendar month and Vietnam month for Global books so neither west-of-UTC+7 local calendars nor
 * the server's Asia/Ho_Chi_Minh period-end check allow locking an unfinished month.
 */
export function resolvePeriodLockCurrentMonth(options: {
  isGlobal: boolean;
  now?: Date | undefined;
  localMonthOverride?: string | undefined;
}): string {
  const now = options.now ?? new Date();
  const vn = vietnamMonth(now);
  if (!options.isGlobal) return vn;
  const local = options.localMonthOverride ?? localCalendarMonth(now);
  return local < vn ? local : vn;
}

export function PeriodLockPanel({ today }: { today?: Date | undefined } = {}) {
  const t = useTranslations('periodLock');
  const f = useFormat();
  const params = useParams({ strict: false }) as { slug?: unknown } | undefined;
  const hasSlugParam = params !== undefined && Object.prototype.hasOwnProperty.call(params, 'slug');
  const slug = typeof params?.slug === 'string' && params.slug.length > 0 ? params.slug : undefined;
  const org = useQuery(orpc.org.get.queryOptions());
  // Fail-closed org slug guard: never fire periodLock.state or trust a prior org's role before org.data.slug matches
  // the active route slug. Outside a $slug route (standalone test harness), require org.data with no conflicting slug.
  const orgMatchesSlug = hasSlugParam
    ? slug !== undefined && org.data?.slug === slug
    : Boolean(org.data) && org.data?.slug === undefined;
  const isGlobalOrg = orgMatchesSlug && isGlobalPack(org.data);
  const currentMonth = resolvePeriodLockCurrentMonth({ isGlobal: isGlobalOrg, now: today });
  const defaultPickedMonth = previousMonth(currentMonth);

  // Each legal entity locks its own months (#1280): the one chosen in the shell.
  const entity = useChosenEntity();
  const state = useQuery({
    ...orpc.periodLock.state.queryOptions({ input: { legalEntityId: entity.legalEntityId } }),
    enabled: entity.ready && orgMatchesSlug,
  });
  const [picked, setPicked] = useState(() => defaultPickedMonth);
  const [unlocking, setUnlocking] = useState(false);
  const [reason, setReason] = useState('');
  // One key per action: a retry after the step-up is the same request; a new one follows each success.
  const [lockKey, setLockKey] = useState(() => crypto.randomUUID());
  const [unlockKey, setUnlockKey] = useState(() => crypto.randomUUID());

  // Reset all local lock/unlock form state and idempotency keys immediately on tenant, legal entity, or pack change.
  const scopeSlug = slug ?? '';
  const scopeEntityId = entity.legalEntityId ?? '';
  const [seenScope, setSeenScope] = useState(() => ({
    slug: scopeSlug,
    legalEntityId: scopeEntityId,
    isGlobal: isGlobalOrg,
  }));
  if (
    seenScope.slug !== scopeSlug ||
    seenScope.legalEntityId !== scopeEntityId ||
    seenScope.isGlobal !== isGlobalOrg
  ) {
    setSeenScope({ slug: scopeSlug, legalEntityId: scopeEntityId, isGlobal: isGlobalOrg });
    setPicked(defaultPickedMonth);
    setUnlocking(false);
    setReason('');
    setLockKey(crypto.randomUUID());
    setUnlockKey(crypto.randomUUID());
  }

  // Every screen that posts or shows postings may read the lock, so all queries are refreshed.
  // A second tap while the first is on its way sends nothing: the ref answers before the mutation has had time to say it is pending (#8169).
  // Capture the active scope per mutation so a late response from a previous tenant or legal entity never mutates the new scope's form state.
  const activeScopeRef = useRef({ slug: scopeSlug, legalEntityId: scopeEntityId });
  activeScopeRef.current = { slug: scopeSlug, legalEntityId: scopeEntityId };
  const lockScopeRef = useRef<{ slug: string; legalEntityId: string } | null>(null);
  const unlockScopeRef = useRef<{ slug: string; legalEntityId: string } | null>(null);
  const isSameScope = (captured: { slug: string; legalEntityId: string } | null): boolean =>
    captured !== null &&
    captured.slug === activeScopeRef.current.slug &&
    captured.legalEntityId === activeScopeRef.current.legalEntityId;

  const lockTap = useRef(false);
  const lock = useMutation(
    orpc.periodLock.lock.mutationOptions({
      onSettled: () => {
        if (isSameScope(lockScopeRef.current)) {
          lockTap.current = false;
        }
      },
      onSuccess: () => {
        if (isSameScope(lockScopeRef.current)) {
          setLockKey(crypto.randomUUID());
        }
        void queryClient.invalidateQueries();
      },
    }),
  );
  const unlock = useMutation(
    orpc.periodLock.unlock.mutationOptions({
      onSuccess: () => {
        if (isSameScope(unlockScopeRef.current)) {
          setUnlockKey(crypto.randomUUID());
          setUnlocking(false);
          setReason('');
        }
        void queryClient.invalidateQueries();
      },
    }),
  );

  // Clear stale mutation errors, step-up prompts, and double-tap guards on tenant or entity switch.
  const lockResetRef = useRef(lock.reset);
  lockResetRef.current = lock.reset;
  const unlockResetRef = useRef(unlock.reset);
  unlockResetRef.current = unlock.reset;
  const prevScopeRef = useRef({ slug: scopeSlug, legalEntityId: scopeEntityId });
  useEffect(() => {
    if (
      prevScopeRef.current.slug === scopeSlug &&
      prevScopeRef.current.legalEntityId === scopeEntityId
    ) {
      return;
    }
    prevScopeRef.current = { slug: scopeSlug, legalEntityId: scopeEntityId };
    lockTap.current = false;
    lockResetRef.current();
    unlockResetRef.current();
  }, [scopeSlug, scopeEntityId]);

  const data = orgMatchesSlug ? state.data : undefined;
  if (orgMatchesSlug && state.error) return <ErrorText>{errorMessage(state.error)}</ErrorText>;
  if (!data) return null;
  const canLock = orgMatchesSlug && canLockPeriods(org.data?.role);
  // Per entity (#1507): an owner, or the unlock permission org-wide or for this entity.
  const canUnlock = orgMatchesSlug && data.unlockable;
  // The month a lock names: the one after the last locked month, or the one picked while nothing is locked.
  const next = data.nextMonth ?? picked;
  const ended = /^\d{4}-\d{2}$/.test(next) && next < currentMonth;
  const last = data.lastMonth;
  const stepUp = isStepUpRequired(unlock.error);

  return (
    <Card className="mb-4 block space-y-3 p-4" data-testid="period-lock-panel">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-sm font-semibold text-foreground">{t('title')}</h2>
          <p className="text-sm tabular-nums text-muted-foreground">
            {data.lockedThrough ? t('locked', { through: f.date(data.lockedThrough) }) : t('none')}
          </p>
          {data.updatedAt && (
            <p className="text-xs tabular-nums text-subtle-foreground">
              {data.updatedBy
                ? t('lastChange', { who: data.updatedBy, when: f.dateTime(data.updatedAt) })
                : t('lastChangeUnknown', { when: f.dateTime(data.updatedAt) })}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-end gap-2">
          {canLock && !data.nextMonth && (
            <label className="w-full text-xs sm:w-auto">
              <span className="text-subtle-foreground">{t('month')}</span>
              <DateInput
                kind="month"
                aria-label={t('month')}
                className="mt-1 w-full sm:w-44"
                inputClassName="min-h-11"
                value={picked}
                max={defaultPickedMonth}
                onChange={(nextPicked) => {
                  setPicked(nextPicked);
                  lock.reset();
                }}
              />
            </label>
          )}
          {canLock && (
            <ConfirmDialog
              key={`${scopeSlug}:${scopeEntityId}`}
              disabled={lock.isPending || !ended}
              title={t('lockConfirm.title', { month: monthLabel(next) })}
              description={t('lockConfirm.description', { month: monthLabel(next) })}
              confirm={t('lockConfirm.yes', { month: monthLabel(next) })}
              cancel={t('lockConfirm.keep')}
              render={<Button variant="outline" className="min-h-11" data-testid="period-lock-btn" />}
              onConfirm={() => {
                if (!orgMatchesSlug || !canLock || !ended || lockTap.current || lock.isPending) return;
                lockTap.current = true;
                lockScopeRef.current = { slug: scopeSlug, legalEntityId: scopeEntityId };
                lock.mutate({ month: next, legalEntityId: data.legalEntityId, idempotencyKey: lockKey });
              }}
            >
              {t('lock', { month: monthLabel(next) })}
            </ConfirmDialog>
          )}
          {canUnlock && last && !unlocking && (
            <Button
              type="button"
              variant="ghost"
              className="min-h-11"
              data-testid="period-unlock-btn"
              onClick={() => setUnlocking(true)}
            >
              {t('unlock', { month: monthLabel(last) })}
            </Button>
          )}
        </div>
      </div>
      {canLock && !ended && /^\d{4}-\d{2}$/.test(next) && (
        <p className="text-xs text-subtle-foreground">{t('notEnded', { month: monthLabel(next) })}</p>
      )}
      {lock.error && <ErrorText>{errorMessage(lock.error)}</ErrorText>}
      {canUnlock && unlocking && last && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (!orgMatchesSlug || !canUnlock || unlock.isPending || reason.trim() === '') return;
            unlockScopeRef.current = { slug: scopeSlug, legalEntityId: scopeEntityId };
            unlock.mutate({ month: last, reason, legalEntityId: data.legalEntityId, idempotencyKey: unlockKey });
          }}
        >
          <label className="min-w-0 w-full grow text-xs sm:w-auto sm:min-w-64">
            <span className="text-subtle-foreground">{t('reason')}</span>
            <Input
              aria-label={t('reason')}
              className="mt-1 min-h-11"
              value={reason}
              maxLength={500}
              placeholder={t('reasonPlaceholder')}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          <Button
            type="submit"
            variant="destructive"
            className="min-h-11"
            loading={unlock.isPending}
            disabled={unlock.isPending || reason.trim() === ''}
            data-testid="period-unlock-confirm-btn"
          >
            {t('confirmUnlock', { month: monthLabel(last) })}
          </Button>
          <Button
            type="button"
            variant="ghost"
            className="min-h-11"
            data-testid="period-unlock-cancel-btn"
            onClick={() => {
              setUnlocking(false);
              setReason('');
              unlock.reset();
            }}
          >
            {t('cancel')}
          </Button>
        </form>
      )}
      {canUnlock && stepUp && last && (
        <StepUpPrompt
          action={t('stepUp', { month: monthLabel(last) })}
          onVerified={() => {
            if (!orgMatchesSlug || !canUnlock || !unlock.variables) return;
            unlockScopeRef.current = { slug: scopeSlug, legalEntityId: scopeEntityId };
            unlock.mutate(unlock.variables);
          }}
          onCancel={() => unlock.reset()}
        />
      )}
      {unlock.error && !stepUp && <ErrorText>{errorMessage(unlock.error)}</ErrorText>}
    </Card>
  );
}
