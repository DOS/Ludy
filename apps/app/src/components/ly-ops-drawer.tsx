// SPDX-License-Identifier: AGPL-3.0-only
// Interactive Finance Coworker (Ly) Operations Drawer (Wave 67b, #7934).
// Desktop (>= lg): docked resizable right panel beside main Finance screens (never overlapping tables).
// Mobile/tablet (< lg): @ludy/ui Sheet with >= 44px touch targets.
// Includes Privacy Shield InfoPopover, live Tool-Trace Chips, Confirmation Action Cards, and
// Deterministic Quick-Lookup Mode when AI is off, kill-switched, or budget exhausted.
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  useEffect,
  useId,
  useReducer,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  LY_OPS_MESSAGE_MAX_CHARS,
  vietnamToday,
  type LyOpsFallbackReason,
  type LyOpsLanguage,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability, type AiAvailability } from '../lib/ai-availability.ts';
import { client, orpc } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { ApiError } from '../lib/errors.ts';
import {
  LY_DRAWER_COMPACT_WIDTH,
  LY_DRAWER_MAX_WIDTH,
  LY_DRAWER_MIN_WIDTH,
  LY_DRAWER_STEP_PX,
  LY_DRAWER_WIDE_WIDTH,
  clampLyDrawerWidth,
  createInitialLyOpsState,
  lyOpsReducer,
  readSavedLyDrawerWidth,
  saveLyDrawerWidth,
  streamLyOpsTurn,
} from '../lib/ly-ops.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useChosenEntity } from './entity-switcher.tsx';
import { LyActionCard } from './ly-action-card.tsx';
import { LyDraftActionCard } from './ly-draft-action-card.tsx';
import { LyToolTraceChips } from './ly-tool-trace.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';

type QuickLookupKey = 'overview' | 'receivables' | 'payables' | 'cashForecast' | 'vat' | 'monthClose';

const QUICK_LOOKUP_KEYS: readonly QuickLookupKey[] = [
  'overview',
  'receivables',
  'payables',
  'cashForecast',
  'vat',
  'monthClose',
];

const QUICK_PROMPT_KEYS = ['payables331', 'monthClose', 'cashForecast30d'] as const;

function useIsDesktop(): boolean {
  const [desktop, setDesktop] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(min-width: 1024px)').matches
      : true,
  );
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 1024px)');
    const onChange = () => setDesktop(mq.matches);
    onChange();
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  return desktop;
}

function resolveFallbackBanner(
  availability: AiAvailability,
  stateFallback: LyOpsFallbackReason | null,
): LyOpsFallbackReason | null {
  if (stateFallback) return stateFallback;
  if (availability.status === 'off') return 'AI_OFF';
  if (availability.status === 'budgetStop') return 'AI_BUDGET_EXHAUSTED';
  return null;
}

function DeterministicQuickLookup({
  slug,
  legalEntityId,
  onNavigate,
}: {
  readonly slug: string;
  readonly legalEntityId: string | undefined;
  readonly onNavigate?: (() => void) | undefined;
}) {
  const t = useTranslations('lyOps');
  const f = useFormat();
  const [active, setActive] = useState<QuickLookupKey | null>(null);
  const currentMonth = vietnamToday().slice(0, 7);

  const overviewQuery = useQuery({
    ...orpc.financeOverview.get.queryOptions({
      input: { range: 'last_30_days', ...(legalEntityId ? { legalEntityId } : {}) },
    }),
    enabled: active === 'overview',
  });
  const remindersQuery = useQuery({
    ...orpc.paymentReminders.list.queryOptions({
      input: legalEntityId ? { legalEntityId } : {},
    }),
    enabled: active === 'receivables',
  });
  const payablesQuery = useQuery({
    ...orpc.supplierPayment.payable.queryOptions({ input: {} }),
    enabled: active === 'payables',
  });
  const cashForecastQuery = useQuery({
    ...orpc.financeCashForecast.get.queryOptions({
      input: legalEntityId ? { legalEntityId } : {},
    }),
    enabled: active === 'cashForecast',
  });
  const vatQuery = useQuery({
    ...orpc.vat.period.queryOptions({
      input: { period: currentMonth, ...(legalEntityId ? { legalEntityId } : {}) },
    }),
    enabled: active === 'vat',
  });
  const monthCloseQuery = useQuery({
    ...orpc.financeMonthClose.get.queryOptions({
      input: { month: currentMonth, ...(legalEntityId ? { legalEntityId } : {}) },
    }),
    enabled: active === 'monthClose',
  });

  const linkClass = cn(buttonVariants({ variant: 'outline', size: 'sm' }), PHONE_TARGET, 'mt-2');

  return (
    <div className="space-y-2.5" data-testid="ly-deterministic-quick-lookup">
      <p className="text-xs font-medium text-muted-foreground">{t('quickLookupHeading')}</p>
      <div className="flex flex-wrap gap-1.5">
        {QUICK_LOOKUP_KEYS.map((key) => (
          <Button
            key={key}
            type="button"
            size="sm"
            variant={active === key ? 'default' : 'outline'}
            className={PHONE_TARGET}
            onClick={() => setActive(key)}
            data-testid={`ly-quick-lookup-${key}`}
          >
            {t(`quickLookup.${key}`)}
          </Button>
        ))}
      </div>

      {active === 'overview' && (
        <Card className="space-y-1.5 p-3 text-xs">
          {overviewQuery.isPending ? (
            <Skeleton className="h-14 w-full" />
          ) : overviewQuery.data ? (
            <>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">{t('lookupMetric.cash')}</span>
                <span className="font-mono font-semibold tabular-nums">{f.money(overviewQuery.data.cash.amount)}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">{t('lookupMetric.receivables')}</span>
                <span className="font-mono font-semibold tabular-nums">{f.money(overviewQuery.data.receivables.amount)}</span>
              </div>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">{t('lookupMetric.payables')}</span>
                <span className="font-mono font-semibold tabular-nums">{f.money(overviewQuery.data.payables.amount)}</span>
              </div>
              <Link to="/o/$slug/accounting" params={{ slug }} onClick={onNavigate} className={linkClass}>
                {t('lookupOpenScreen')}
              </Link>
            </>
          ) : (
            <p className="text-muted-foreground">{t('lookupUnavailable')}</p>
          )}
        </Card>
      )}

      {active === 'receivables' && (
        <Card className="space-y-1.5 p-3 text-xs">
          {remindersQuery.isPending ? (
            <Skeleton className="h-14 w-full" />
          ) : remindersQuery.data ? (
            <>
              <p className="font-medium text-foreground">
                {t('lookupMetric.overdueCustomers', { count: String(remindersQuery.data.customers.length) })}
              </p>
              <Link to="/o/$slug/payment-reminders" params={{ slug }} onClick={onNavigate} className={linkClass}>
                {t('lookupOpenScreen')}
              </Link>
            </>
          ) : (
            <p className="text-muted-foreground">{t('lookupUnavailable')}</p>
          )}
        </Card>
      )}

      {active === 'payables' && (
        <Card className="space-y-1.5 p-3 text-xs">
          {payablesQuery.isPending ? (
            <Skeleton className="h-14 w-full" />
          ) : payablesQuery.data ? (
            <>
              <p className="font-medium text-foreground">
                {t('lookupMetric.openSupplierInvoices', { count: String(payablesQuery.data.items.length) })}
              </p>
              <Link to="/o/$slug/vendors" params={{ slug }} onClick={onNavigate} className={linkClass}>
                {t('lookupOpenScreen')}
              </Link>
            </>
          ) : (
            <p className="text-muted-foreground">{t('lookupUnavailable')}</p>
          )}
        </Card>
      )}

      {active === 'cashForecast' && (
        <Card className="space-y-1.5 p-3 text-xs">
          {cashForecastQuery.isPending ? (
            <Skeleton className="h-14 w-full" />
          ) : cashForecastQuery.data ? (
            <>
              <div className="flex justify-between gap-2">
                <span className="text-muted-foreground">{t('lookupMetric.openingCash')}</span>
                <span className="font-mono font-semibold tabular-nums">{f.money(cashForecastQuery.data.openingCash)}</span>
              </div>
              <Link to="/o/$slug/accounting" params={{ slug }} onClick={onNavigate} className={linkClass}>
                {t('lookupOpenScreen')}
              </Link>
            </>
          ) : (
            <p className="text-muted-foreground">{t('lookupUnavailable')}</p>
          )}
        </Card>
      )}

      {active === 'vat' && (
        <Card className="space-y-1.5 p-3 text-xs">
          {vatQuery.isPending ? (
            <Skeleton className="h-14 w-full" />
          ) : vatQuery.data ? (
            <>
              <p className="font-medium text-foreground">
                {t('lookupMetric.vatPeriod', { period: vatQuery.data.period.period })}
              </p>
              <Link to="/o/$slug/vat" params={{ slug }} onClick={onNavigate} className={linkClass}>
                {t('lookupOpenScreen')}
              </Link>
            </>
          ) : (
            <p className="text-muted-foreground">{t('lookupUnavailable')}</p>
          )}
        </Card>
      )}

      {active === 'monthClose' && (
        <Card className="space-y-1.5 p-3 text-xs">
          {monthCloseQuery.isPending ? (
            <Skeleton className="h-14 w-full" />
          ) : monthCloseQuery.data ? (
            <>
              <p className="font-medium text-foreground">
                {t('lookupMetric.monthCloseItems', {
                  month: currentMonth,
                  count: String(monthCloseQuery.data.items.filter((i) => i.count > 0).length),
                })}
              </p>
              <Link to="/o/$slug/accounting" params={{ slug }} onClick={onNavigate} className={linkClass}>
                {t('lookupOpenScreen')}
              </Link>
            </>
          ) : (
            <p className="text-muted-foreground">{t('lookupUnavailable')}</p>
          )}
        </Card>
      )}
    </div>
  );
}

export interface LyOpsDrawerProps {
  readonly orgId: string | undefined;
  readonly slug: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly canUseVy: boolean;
  readonly permissionsLoaded: boolean;
  readonly triggerRef?: RefObject<HTMLButtonElement | null> | undefined;
}

export function LyOpsDrawer({
  orgId,
  slug,
  open,
  onOpenChange,
  canUseVy,
  permissionsLoaded,
  triggerRef,
}: LyOpsDrawerProps) {
  const t = useTranslations('lyOps');
  const locale = useLocale();
  const language: LyOpsLanguage = locale.startsWith('en') ? 'en' : 'vi';
  const names = useCoworkerNames();
  const financeName = names.finance;
  const entity = useChosenEntity();
  const activeEntityName = entity.entities.find((e) => e.id === entity.legalEntityId)?.name;
  const isDesktop = useIsDesktop();
  const inputId = useId();
  const headingId = useId();

  const [state, dispatch] = useReducer(lyOpsReducer, undefined, createInitialLyOpsState);
  const [draft, setDraft] = useState('');
  const [width, setWidth] = useState<number>(readSavedLyDrawerWidth);
  const abortRef = useRef<AbortController | null>(null);
  const scrollEndRef = useRef<HTMLDivElement | null>(null);
  const draggingRef = useRef<{ startX: number; startWidth: number } | null>(null);

  const aiAvailability = useAiAvailability('finance', { enabled: open });
  const fallbackReason = resolveFallbackBanner(aiAvailability, state.fallbackReason);
  const noPermission = permissionsLoaded && !canUseVy;
  const isStreaming = state.streamingTurnId !== null;
  // Keep prompt input enabled even when AI is off so Tier 1 deterministic action drafts work 100% offline.
  const canSend = Boolean(orgId) && !noPermission && !isStreaming && draft.trim().length > 0;

  useEffect(() => {
    saveLyDrawerWidth(width);
  }, [width]);

  useEffect(() => {
    scrollEndRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [state.turns]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: globalThis.KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onOpenChange(false);
        triggerRef?.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onOpenChange, triggerRef]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const closeDrawer = () => {
    onOpenChange(false);
    triggerRef?.current?.focus();
  };

  const stopStreaming = () => {
    const turnId = state.streamingTurnId;
    abortRef.current?.abort();
    abortRef.current = null;
    if (turnId) {
      dispatch({ type: 'turn_aborted', turnId });
    }
  };

  const sendMessage = async (rawText: string) => {
    const trimmed = rawText.trim().slice(0, LY_OPS_MESSAGE_MAX_CHARS);
    if (!trimmed || !orgId || noPermission || isStreaming) return;

    const turnId = `ly-turn-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    setDraft('');
    dispatch({ type: 'start_turn', id: turnId, question: trimmed });

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      // Wave 68a: check Tier 1 deterministic (and optional Tier 2 metered AI) action drafts first.
      try {
        const draftRes = await client.financeLy.draftAction({
          prompt: trimmed,
          language,
          ...(entity.legalEntityId ? { legalEntityId: entity.legalEntityId } : {}),
          ...(fallbackReason ? { deterministicOnly: true } : {}),
        });
        if (controller.signal.aborted) {
          dispatch({ type: 'turn_aborted', turnId });
          return;
        }
        if (draftRes.draft) {
          dispatch({ type: 'set_action_draft', turnId, draft: draftRes.draft });
          return;
        }
      } catch {
        // Non-blocking: fall through to standard Ly Ops Q&A stream when AI is available.
      }

      if (fallbackReason) {
        dispatch({ type: 'finish_with_note', turnId, note: t('draftAction.noMatchOffline') });
        return;
      }

      for await (const event of streamLyOpsTurn({
        orgId,
        orgSlug: slug,
        message: trimmed,
        legalEntityId: entity.legalEntityId,
        language,
        signal: controller.signal,
      })) {
        dispatch({ type: 'sse_event', turnId, event });
      }
    } catch (error: unknown) {
      if (controller.signal.aborted) {
        dispatch({ type: 'turn_aborted', turnId });
      } else {
        const code = error instanceof ApiError ? error.code : 'LY_OPS_STREAM_ERROR';
        dispatch({ type: 'turn_failed', turnId, code });
      }
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void sendMessage(draft);
  };

  const handleTextareaKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      if (canSend) void sendMessage(draft);
    }
  };

  const onResizePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    draggingRef.current = { startX: e.clientX, startWidth: width };
    const onMove = (ev: PointerEvent) => {
      if (!draggingRef.current) return;
      const delta = draggingRef.current.startX - ev.clientX;
      setWidth(clampLyDrawerWidth(draggingRef.current.startWidth + delta));
    };
    const onUp = () => {
      draggingRef.current = null;
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  const onResizeKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      setWidth((w) => clampLyDrawerWidth(w + LY_DRAWER_STEP_PX));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      setWidth((w) => clampLyDrawerWidth(w - LY_DRAWER_STEP_PX));
    }
  };

  const isWide = width >= LY_DRAWER_WIDE_WIDTH - 20;

  const headerContent = (
    <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
      <div className="min-w-0 space-y-1.5">
        <CoworkerAttribution
          coworker="finance"
          title={t('drawerTitle', { name: financeName })}
          titleAs="h2"
        />
        <div className="flex flex-wrap items-center gap-1.5">
          {activeEntityName && (
            <Badge variant="outline" className="text-xs font-normal text-muted-foreground">
              {activeEntityName}
            </Badge>
          )}
          <Badge variant="secondary" className="gap-1 text-xs font-normal" data-testid="ly-privacy-shield-badge">
            <span>{t('privacyBadge')}</span>
          </Badge>
          <InfoPopover label={t('privacyInfoLabel')} side="bottom" align="start">
            <p className="text-xs text-muted-foreground">{t('privacyInfoPopover')}</p>
          </InfoPopover>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {isDesktop && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="text-xs"
            onClick={() => setWidth(isWide ? LY_DRAWER_COMPACT_WIDTH : LY_DRAWER_WIDE_WIDTH)}
            data-testid="ly-drawer-width-toggle"
          >
            {isWide ? t('widthCompact') : t('widthWide')}
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className={PHONE_TARGET}
          onClick={closeDrawer}
          aria-label={t('closeDrawer')}
          data-testid="ly-drawer-close"
        >
          ×
        </Button>
      </div>
    </div>
  );

  const bodyContent = (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-4 py-3" data-testid="ly-drawer-body">
        {noPermission && (
          <Alert>
            <AlertDescription className="text-xs">
              {t('noPermission', { name: financeName })}
            </AlertDescription>
          </Alert>
        )}

        {!noPermission && fallbackReason && (
          <ProposalSurface proposed={false} className="space-y-3 p-3.5" data-testid="ly-fallback-card">
            <p className="text-xs font-medium text-foreground">
              {t(`fallback.${fallbackReason}`, { name: financeName })}
            </p>
            <DeterministicQuickLookup
              slug={slug}
              legalEntityId={entity.legalEntityId}
              onNavigate={!isDesktop ? closeDrawer : undefined}
            />
          </ProposalSurface>
        )}

        {!noPermission && !fallbackReason && state.turns.length === 0 && (
          <div className="space-y-3" data-testid="ly-empty-state">
            <p className="text-xs text-muted-foreground">{t('emptyHint', { name: financeName })}</p>
            <div className="flex flex-wrap gap-1.5">
              {QUICK_PROMPT_KEYS.map((key) => {
                const promptText = t(`quickPrompts.${key}`);
                return (
                  <Button
                    key={key}
                    type="button"
                    variant="outline"
                    size="sm"
                    className={cn(PHONE_TARGET, 'h-auto whitespace-normal text-left text-xs')}
                    onClick={() => void sendMessage(promptText)}
                    data-testid={`ly-quick-prompt-${key}`}
                  >
                    {promptText}
                  </Button>
                );
              })}
            </div>
          </div>
        )}

        {state.turns.map((turn) => (
          <div key={turn.id} className="space-y-2.5" data-testid="ly-turn">
            <div className="ml-auto max-w-[90%] rounded-xl bg-muted px-3 py-2 text-sm text-foreground">
              {turn.question}
            </div>

            <LyToolTraceChips traces={turn.traces} />

            {turn.answer && (
              <div
                className="rounded-xl border border-border bg-card px-3.5 py-2.5 text-sm whitespace-pre-wrap text-foreground"
                data-testid="ly-turn-answer"
              >
                {turn.answer}
              </div>
            )}

            {turn.status === 'streaming' && !turn.answer && (
              <p className="text-xs text-muted-foreground" role="status" aria-live="polite">
                {t('thinking', { name: financeName })}
              </p>
            )}

            {turn.actionDraft && !turn.actionDraftDismissed && (
              <LyDraftActionCard
                slug={slug}
                draft={turn.actionDraft}
                onDismiss={() => dispatch({ type: 'dismiss_action_draft', turnId: turn.id })}
                onNavigate={!isDesktop ? closeDrawer : undefined}
              />
            )}

            {turn.cards.map((cardItem) => (
              <LyActionCard
                key={cardItem.card.id}
                slug={slug}
                item={cardItem}
                onDismiss={(cardId) => dispatch({ type: 'dismiss_card', turnId: turn.id, cardId })}
                onConfirmed={(cardId, proposalId) =>
                  dispatch({ type: 'confirm_card', turnId: turn.id, cardId, proposalId })
                }
                onNavigate={!isDesktop ? closeDrawer : undefined}
              />
            ))}

            {turn.status === 'error' && (
              <Alert variant="destructive">
                <AlertDescription className="text-xs">
                  {turn.errorCode === 'AI_BUDGET_EXHAUSTED'
                    ? t('fallback.AI_BUDGET_EXHAUSTED')
                    : turn.errorCode === 'RATE_LIMITED'
                      ? t('errorRateLimited')
                      : t('errorGeneric')}
                </AlertDescription>
              </Alert>
            )}

            {turn.status === 'done' && turn.maskedCount > 0 && (
              <p className="text-xs text-subtle-foreground" data-testid="ly-masked-count">
                {t('maskedCountNote', { count: String(turn.maskedCount) })}
              </p>
            )}
          </div>
        ))}
        <div ref={scrollEndRef} />
      </div>

      <form
        onSubmit={handleSubmit}
        className="space-y-2 border-t border-border bg-background px-4 py-3"
        data-testid="ly-drawer-form"
      >
        <label htmlFor={inputId} className="sr-only">
          {t('inputLabel', { name: financeName })}
        </label>
        <Textarea
          id={inputId}
          value={draft}
          onChange={(e) => setDraft(e.target.value.slice(0, LY_OPS_MESSAGE_MAX_CHARS))}
          onKeyDown={handleTextareaKeyDown}
          placeholder={t('inputPlaceholder', { name: financeName })}
          disabled={noPermission}
          rows={2}
          className="min-h-16 resize-none text-sm"
          data-testid="ly-drawer-input"
        />
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-subtle-foreground">
            {aiAvailability.percent !== null
              ? t('budgetHint', { percent: String(Math.round(aiAvailability.percent)) })
              : t('submitHint')}
          </span>
          <div className="flex items-center gap-1.5">
            {state.turns.length > 0 && !isStreaming && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={PHONE_TARGET}
                onClick={() => dispatch({ type: 'clear' })}
              >
                {t('clearConversation')}
              </Button>
            )}
            {isStreaming ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                onClick={stopStreaming}
                data-testid="ly-drawer-stop"
              >
                {t('stop')}
              </Button>
            ) : (
              <Button
                type="submit"
                size="sm"
                className={PHONE_TARGET}
                disabled={!canSend}
                data-testid="ly-drawer-send"
              >
                {t('send')}
              </Button>
            )}
          </div>
        </div>
      </form>
    </div>
  );

  if (!open) return null;

  if (!isDesktop) {
    return (
      <Sheet open={open} onOpenChange={(next) => (next ? onOpenChange(true) : closeDrawer())}>
        <SheetContent
          side="right"
          closeLabel={t('closeDrawer')}
          showCloseButton={false}
          className="flex w-full max-w-full flex-col p-0 sm:max-w-md"
          data-testid="ly-ops-sheet"
        >
          <SheetHeader className="sr-only">
            <SheetTitle>{t('drawerTitle', { name: financeName })}</SheetTitle>
            <SheetDescription>{t('privacyInfoPopover')}</SheetDescription>
          </SheetHeader>
          {headerContent}
          <SheetBody className="flex min-h-0 flex-1 flex-col p-0">{bodyContent}</SheetBody>
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <aside
      aria-labelledby={headingId}
      style={{ width: `${width}px` }}
      className="sticky top-12 hidden h-[calc(100dvh-3rem)] shrink-0 border-l border-border bg-background lg:flex print:hidden"
      data-testid="ly-ops-drawer"
    >
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label={t('resizeHandleLabel')}
        aria-valuemin={LY_DRAWER_MIN_WIDTH}
        aria-valuemax={LY_DRAWER_MAX_WIDTH}
        aria-valuenow={width}
        tabIndex={0}
        onPointerDown={onResizePointerDown}
        onKeyDown={onResizeKeyDown}
        className="w-1.5 cursor-col-resize bg-transparent transition-colors hover:bg-primary/20 focus-visible:bg-primary/30 focus-visible:outline-none"
        data-testid="ly-drawer-resize-handle"
      />
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        <span id={headingId} className="sr-only">
          {t('drawerTitle', { name: financeName })}
        </span>
        {headerContent}
        {bodyContent}
      </div>
    </aside>
  );
}
