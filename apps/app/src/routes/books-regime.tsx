// SPDX-License-Identifier: AGPL-3.0-only
// The card "Chế độ kế toán" in Settings > Kế toán (issue #1403, slice B2): which regime an entity's books follow (Circular 133 or Circular 99), why a switch is not offered when it is not, and the two actions the kernel
// keeps for it (finance.books.set_regime: an owner, R3 fresh second factor, after saying the tax authority was told; finance.books.cancel_regime: an owner or an admin, R3, while no entry falls under the choice).
// Every member reads it. The kernel decides every rule again; this offers what can succeed and shows its reason otherwise. No model text: a switch of books is a legal act decided by a person.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useRef, useState, type ReactNode, type Ref } from 'react';
import { useTranslations } from 'use-intl';
import type { BooksRegimeCode, BooksRegimeEntity } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { StepUpPrompt } from '../components/two-factor.tsx';
import { ErrorText, RowsSkeleton } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { blockerWording, booksRegimeActions, scheduledMessageKey, statusKey, waitingProposalIds } from '../lib/books-regime.ts';

// What a person can do on one entity: a form with its own confirm button opens under the entity, then the step-up prompt when the kernel asks for a fresh second factor.
type Mode = 'choose' | 'takeBack';

// The form of a choice: what the switch means, the one checkbox that says the tax authority was told, and a confirm button that stays off until it is ticked (the kernel refuses without it).
// The step-up prompt and the server's reason are its children.
export function ChooseForm({
  formRef,
  date,
  targetRegime = 'tt99',
  notified,
  pending,
  onNotified,
  onConfirm,
  onClose,
  children,
}: {
  formRef?: Ref<HTMLDivElement>;
  date: string;
  targetRegime?: BooksRegimeCode;
  notified: boolean;
  pending: boolean;
  onNotified: (on: boolean) => void;
  onConfirm: () => void;
  onClose: () => void;
  children?: ReactNode;
}) {
  const t = useTranslations('booksRegime');
  const isTt133 = targetRegime === 'tt133';
  const title = t(isTt133 ? 'chooseTitle133' : 'chooseTitle', { date });
  return (
    <div ref={formRef} className="accounting-panel-reveal mt-3 space-y-3 rounded-lg border border-border p-3" role="group" aria-label={title}>
      <p className="text-sm font-medium text-foreground">{title}</p>
      <p className="text-sm text-muted-foreground">{t(isTt133 ? 'chooseWarning133' : 'chooseWarning')}</p>
      {isTt133 && (
        <p className="rounded-md border border-border bg-muted/40 p-2 text-xs text-muted-foreground" data-testid="books-regime-conversion-draft-notice">
          {t('chooseConversionDraftNotice')}
        </p>
      )}
      <label className="flex min-h-6 items-start gap-2 text-sm max-md:min-h-11 pointer-coarse:min-h-11">
        <Checkbox className="mt-0.5" checked={notified} disabled={pending} onCheckedChange={(on) => onNotified(on === true)} />
        <span className="text-foreground">{t(isTt133 ? 'ack133' : 'ack')}</span>
      </label>
      <p className="text-xs text-subtle-foreground">{t('ackHint')}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={!notified || pending} className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={onConfirm}>
          {t(isTt133 ? 'confirmChoose133' : 'confirmChoose', { date })}
        </Button>
        <Button type="button" variant="ghost" className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={onClose}>
          {t('cancel')}
        </Button>
      </div>
      {children}
    </div>
  );
}

function EntityBooks({ entity, role, named }: { entity: BooksRegimeEntity; role: string | null | undefined; named: boolean }) {
  const t = useTranslations('booksRegime');
  const f = useFormat();
  const { slug } = useParams({ strict: false }) as { slug?: string };
  const actions = booksRegimeActions(role, entity);
  const [mode, setMode] = useState<Mode | null>(null);
  const [notified, setNotified] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  // One key per action: a retry after the step-up is the same request; a new one follows each success.
  const [setKey, setSetKey] = useState(() => crypto.randomUUID());
  const [cancelKey, setCancelKey] = useState(() => crypto.randomUUID());
  const opener = useRef<HTMLElement | null>(null);
  const form = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);

  // The books change what every screen that posts or reads postings shows, so every query is refreshed.
  const set = useMutation(
    orpc.booksRegime.set.mutationOptions({
      onSuccess: (result) => {
        setSetKey(crypto.randomUUID());
        setMode(null);
        setNotified(false);
        setDone(t(result.regime === 'tt133' ? 'doneChoose133' : 'doneChoose', { date: f.date(result.effectiveFrom) }));
        void queryClient.invalidateQueries();
      },
      // A refusal can mean the state moved since it was read (a date no longer valid, a choice locked meanwhile): read it again.
      onError: () => void queryClient.invalidateQueries({ queryKey: orpc.booksRegime.state.key() }),
    }),
  );
  const cancel = useMutation(
    orpc.booksRegime.cancel.mutationOptions({
      onSuccess: (result) => {
        setCancelKey(crypto.randomUUID());
        setMode(null);
        setDone(t(result.regime === 'tt133' ? 'doneTakeBack133' : 'doneTakeBack'));
        void queryClient.invalidateQueries();
      },
      onError: () => void queryClient.invalidateQueries({ queryKey: orpc.booksRegime.state.key() }),
    }),
  );

  // The focus moves into the form when it opens: onto the checkbox of a choice, onto "Đóng" of a take back (never onto the button that changes the books, so Enter right away does nothing).
  // Close returns focus to the opener button while it is still mounted, or falls back to the entity section when a refreshed state (such as BOOKS_PENDING_PROPOSALS) removed it.
  useEffect(() => {
    if (mode) form.current?.querySelector<HTMLElement>('[role="checkbox"], [data-initial-focus]')?.focus();
  }, [mode]);
  const open = (next: Mode, button: HTMLElement) => {
    opener.current = button;
    setDone(null);
    set.reset();
    cancel.reset();
    setMode(next);
  };
  const close = () => {
    setMode(null);
    setNotified(false);
    set.reset();
    cancel.reset();
    const target = opener.current?.isConnected ? opener.current : section.current;
    target?.focus();
  };

  const offered = entity.nextSwitchDate;
  const offeredRegime = entity.nextSwitchRegime;
  const scheduled = entity.scheduled;
  const offerKey = offered && offeredRegime ? `${entity.legalEntityId}:${offeredRegime}:${offered}` : null;
  const prevOfferKey = useRef(offerKey);
  const resetSet = set.reset;
  useEffect(() => {
    if (prevOfferKey.current === offerKey) return;
    prevOfferKey.current = offerKey;
    setNotified(false);
    resetSet();
    setMode((cur) => (cur === 'choose' ? null : cur));
  }, [offerKey, resetSet]);
  const waiting = waitingProposalIds(entity.blockers);
  const hasPendingProposals = entity.blockers.some((b) => b.code === 'PENDING_PROPOSALS');
  const stepUpSet = isStepUpRequired(set.error);
  const stepUpCancel = isStepUpRequired(cancel.error);

  return (
    <section ref={section} tabIndex={-1} aria-label={entity.name} className="rounded-sm pt-4 first:pt-0 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset" data-testid="books-regime-entity" data-regime={entity.regime}>
      {named && <h3 className="text-sm font-semibold text-foreground">{entity.name}</h3>}
      <p className="text-sm text-foreground">{entity.regime === 'tt99' ? t('current99', { date: f.date(entity.since) }) : t('current133')}</p>
      {scheduled && (
        <p className="mt-1 text-sm text-muted-foreground">
          {t(scheduledMessageKey(scheduled, hasPendingProposals), { date: f.date(scheduled.effectiveFrom) })}
        </p>
      )}
      {offered && offeredRegime && !scheduled && (
        <p className="mt-1 text-sm text-muted-foreground">{t(offeredRegime === 'tt133' ? 'offered133' : 'offered', { date: f.date(offered) })}</p>
      )}
      {entity.blockers.length > 0 && (
        <div className="mt-3">
          <p className="text-sm font-medium text-foreground">{offered && !scheduled ? t('blockersTitle') : t('notOffered')}</p>
          <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
            {entity.blockers.map((blocker) => {
              const wording = blockerWording(blocker);
              return (
                <li key={blocker.code} data-testid={`books-blocker-${blocker.code}`}>
                  {t(`blockers.${wording.key}`, { date: f.date(wording.date), count: wording.count })}
                </li>
              );
            })}
          </ul>
          {waiting.length > 0 && slug && (
            <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-sm">
              {waiting.map((id, i) => (
                <li key={id}>
                  <Link to="/$slug/inbox/$id" params={{ slug, id }} className="inline-flex min-h-6 items-center rounded-sm text-link hover:underline focus-visible:outline-none max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring">
                    {t('openProposal', { n: String(i + 1) })}
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {/* Only where a choice could be made: not once a switch is already scheduled or none is offered. */}
      {role !== 'owner' && offered && offeredRegime && !scheduled && <p className="mt-2 text-xs text-subtle-foreground">{t('ownerOnly')}</p>}

      <div className="mt-3 flex flex-wrap gap-2">
        {actions.canChoose && offered && offeredRegime && (
          <Button type="button" variant="outline" aria-expanded={mode === 'choose'} className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={(e) => open('choose', e.currentTarget)}>
            {t(offeredRegime === 'tt133' ? 'choose133' : 'choose', { date: f.date(offered) })}
          </Button>
        )}
        {actions.canTakeBack && scheduled && (
          <Button type="button" variant="ghost" aria-expanded={mode === 'takeBack'} className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={(e) => open('takeBack', e.currentTarget)}>
            {t('takeBack', { date: f.date(scheduled.effectiveFrom) })}
          </Button>
        )}
      </div>

      {mode === 'choose' && offered && offeredRegime && (
        <ChooseForm
          formRef={form}
          date={f.date(offered)}
          targetRegime={offeredRegime}
          notified={notified}
          pending={set.isPending}
          onNotified={setNotified}
          onConfirm={() => set.mutate({ legalEntityId: entity.legalEntityId, effectiveFrom: offered, regime: offeredRegime, taxAuthorityNotified: true, idempotencyKey: setKey })}
          onClose={close}>
          {stepUpSet && (
            <StepUpPrompt
              action={t(offeredRegime === 'tt133' ? 'stepUpChoose133' : 'stepUpChoose', { date: f.date(offered) })}
              onVerified={() => set.variables && set.mutate(set.variables)}
              onCancel={() => set.reset()}
            />
          )}
          {set.error && !stepUpSet && <ErrorText>{errorMessage(set.error)}</ErrorText>}
        </ChooseForm>
      )}

      {mode === 'takeBack' && scheduled && (
        <div ref={form} className="accounting-panel-reveal mt-3 space-y-3 rounded-lg border border-border p-3" role="group" aria-label={t('takeBack', { date: f.date(scheduled.effectiveFrom) })}>
          <p className="text-sm font-medium text-foreground">{t('takeBack', { date: f.date(scheduled.effectiveFrom) })}</p>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="destructive"
              disabled={cancel.isPending}
              className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => cancel.mutate({ legalEntityId: entity.legalEntityId, effectiveFrom: scheduled.effectiveFrom, idempotencyKey: cancelKey })}>
              {t('confirmTakeBack')}
            </Button>
            <Button type="button" variant="ghost" data-initial-focus className="max-md:min-h-11 pointer-coarse:min-h-11 focus-visible:ring-2 focus-visible:ring-ring" onClick={close}>
              {t('cancel')}
            </Button>
          </div>
          {stepUpCancel && (
            <StepUpPrompt
              action={t(scheduled.regime === 'tt133' ? 'stepUpTakeBack133' : 'stepUpTakeBack', { date: f.date(scheduled.effectiveFrom) })}
              onVerified={() => cancel.variables && cancel.mutate(cancel.variables)}
              onCancel={() => cancel.reset()}
            />
          )}
          {cancel.error && !stepUpCancel && <ErrorText>{errorMessage(cancel.error)}</ErrorText>}
        </div>
      )}

      {/* Always on the page, so a screen reader announces the text when it is filled in. */}
      <p className={done ? 'mt-3 text-sm text-foreground' : 'sr-only'} role="status" aria-live="polite" data-testid="books-regime-done">
        {done}
      </p>
    </section>
  );
}

// The one line the closed card shows: the regime in force and, when one is chosen, from when; with several entities, how many. A person sees where the books stand without opening the card.
function Status({ entities }: { entities: readonly BooksRegimeEntity[] }) {
  const t = useTranslations('booksRegime');
  const f = useFormat();
  const [only] = entities;
  if (!only) return null;
  const statusDate = only.scheduled ? only.scheduled.effectiveFrom : only.regime === 'tt99' ? only.since : null;
  const text =
    entities.length > 1
      ? t('statusMany', { count: entities.length })
      : t(statusKey(only), { date: f.date(statusDate) });
  return (
    <span role="status" aria-live="polite" className="accounting-status-badge text-sm text-foreground" data-testid="books-regime-status">
      {text}
    </span>
  );
}

// Closed by default, as the VAT card of marketplace sales is: a legal choice an owner makes once, so it takes one line (76 px) of the Accounting tab until opened, which keeps the tab under 1200 px at 1440 wide
// (e2e/tests/settings-tabs.spec.ts). One block per entity inside, with the entity's name only when there are several (one person, the defaults, nothing to set up).
export function BooksRegimeCard({ role }: { role: string | null | undefined }) {
  const t = useTranslations('booksRegime');
  const headingId = useId();
  const state = useQuery(orpc.booksRegime.state.queryOptions());
  const entities = state.data?.entities ?? [];
  return (
    <Card role="group" aria-labelledby={headingId} className="block p-0" data-testid="books-regime-card">
      <DisclosureCard
        title={
          <span id={headingId} className="text-sm font-medium text-muted-foreground">
            {t('title')}
          </span>
        }
        badge={<Status entities={entities} />}
        keepMounted
        className="border-0"
        data-testid="books-regime-details"
      >
        <p className="text-sm text-muted-foreground">{t('intro')}</p>
        {state.error && (
          <div className="accounting-panel-reveal mt-3">
            <ErrorText>{errorMessage(state.error)}</ErrorText>
          </div>
        )}
        {!state.data && !state.error && (
          <div aria-busy="true" className="mt-3" data-testid="books-regime-skeleton">
            <RowsSkeleton rows={2} className="mt-0 accounting-shimmer" />
          </div>
        )}
        {entities.length > 0 && (
          <div className="accounting-entry-reveal mt-4 space-y-4 divide-y divide-border">
            {entities.map((entity) => (
              <EntityBooks key={entity.legalEntityId} entity={entity} role={role} named={entities.length > 1} />
            ))}
          </div>
        )}
      </DisclosureCard>
    </Card>
  );
}
