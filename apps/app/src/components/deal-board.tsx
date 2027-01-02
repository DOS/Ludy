// SPDX-License-Identifier: AGPL-3.0-only
// The deal board (#2226, #10328, docs/plan/crm.md step K2): a column per pipeline stage, a card per deal. A member drags a card
// to another column or another place in its column (native drag events, as the Social board); every card also has an accessible
// action menu (`...`) to move stages, so the board works with a keyboard and on a phone, where columns scroll sideways. A move is
// a command: the card moves at once and goes back, with the reason, when the server refuses (a stale version, a removed stage).
// Dropping on a lost stage asks for an optional reason first. Won and Lost show deals closed in the last 30 days as separate columns.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState, type DragEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  BOARD_CLOSED_DAYS,
  DEAL_LOST_REASON_MAX,
  isMstRiskStatus,
  type Board,
  type BoardColumn,
  type CrmHygieneBatchItem,
  type Deal,
  type FilterAst,
  type SavedViewSort,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@ludy/ui/components/dropdown-menu';
import { Input } from '@ludy/ui/components/input';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { CompanyAvatar } from './company-avatar.tsx';
import { ContactHygieneBadges, indexHygieneBatch } from './crm-hygiene-badge.tsx';
import { DealPartyDuplicate, refreshDeals, type Member } from './deal-form.tsx';
import { Empty, ErrorText, Field, MoneyText } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import {
  columnCalcValue,
  columnForecast,
  dealCloseDeltaDays,
  isDealOverdue,
  isEmptyBoard,
  moveCard,
  sortBoardCards,
  type Drop,
} from '../lib/deal-board.ts';
import {
  DEAL_COLUMN_CALC_MODES,
  DEFAULT_DEAL_DISPLAY_PREFS,
  type DealCardField,
  type DealColumnCalcMode,
} from '../lib/deal-display-prefs.ts';
import { stageVisualStyle } from '../lib/deal-stage-style.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';

function MoreHorizontalIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <circle cx="12" cy="12" r="1" />
      <circle cx="19" cy="12" r="1" />
      <circle cx="5" cy="12" r="1" />
    </svg>
  );
}

function PlusIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d="M5 12h14" />
      <path d="M12 5v14" />
    </svg>
  );
}

function ChevronDownIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d="M4.5 6.5 8 10l3.5-3.5" />
    </svg>
  );
}

function MoveArrowsIcon({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={className}>
      <path d="m18 8 4 4-4 4" />
      <path d="M2 12h20" />
      <path d="m6 8-4 4 4 4" />
    </svg>
  );
}
import { toast } from '../lib/toast.ts';
import { runViewTransition } from '../lib/view-transition.ts';
import { AiWrittenBadge, isAiWritten } from './ai-written-badge.tsx';

// What an empty Deals screen offers (#3647, #10560): create a deal manually, import deals from CSV, or jump to contact import.
export function DealsEmpty({
  title,
  hint,
  canEdit,
  onAdd,
  onImportCsv,
}: {
  title: string;
  hint?: string | undefined;
  canEdit: boolean;
  onAdd: () => void;
  onImportCsv?: (() => void) | undefined;
}) {
  const t = useTranslations('deals');
  const { slug } = useParams({ strict: false }) as { slug: string };
  return (
    <div data-testid="deals-empty-state">
      <Empty
        title={title}
        hint={hint}
        action={
          canEdit ? (
            <div className="flex flex-wrap justify-center gap-2">
              <Button onClick={onAdd} className={PHONE_TARGET}>
                {t('add')}
              </Button>
              {onImportCsv && (
                <Button variant="outline" data-testid="deals-empty-import-csv-btn" className={PHONE_TARGET} onClick={onImportCsv}>
                  {t('importCsv.button')}
                </Button>
              )}
              <Link to="/$slug/contacts/import" params={{ slug }} className={buttonVariants({ variant: 'ghost' })}>
                {t('importFile')}
              </Link>
            </div>
          ) : undefined
        }
      />
    </div>
  );
}

// The columns' places while the board loads (#3647, #10328): same horizontal strip, so nothing jumps when cards arrive.
function BoardSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-busy="true" aria-label={label} className="flex min-h-0 flex-1 gap-3 overflow-x-auto pb-2">
      {[0, 1, 2, 3, 4, 5].map((i) => (
        <div key={i} className="flex min-w-[272px] flex-1 shrink-0 flex-col gap-2 rounded-xl border border-border/60 bg-muted/35 p-2.5">
          <div className="flex items-center justify-between gap-2">
            <Skeleton className="h-5 w-24 rounded-full" />
            <Skeleton className="h-5 w-6" />
          </div>
          <Skeleton className="h-24 w-full rounded-lg" />
          {i < 2 && <Skeleton className="h-24 w-full rounded-lg" />}
        </div>
      ))}
    </div>
  );
}

// The deal's owner by name, or by email where the member has none; null for a deal nobody owns.
const ownerNameOf = (members: readonly Member[], deal: Deal): string | null => {
  const owner = members.find((m) => m.userId === deal.ownerUserId);
  return owner ? (owner.displayName ?? owner.email) : null;
};

function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return '?';
  if (words.length === 1) return Array.from(words[0]!).slice(0, 2).join('').toUpperCase();
  const first = Array.from(words[0]!)[0] ?? '';
  const last = Array.from(words[words.length - 1]!)[0] ?? '';
  return `${first}${last}`.toUpperCase();
}

const stageColumnStyle = stageVisualStyle;

interface MoveInput {
  dealId: string;
  version: number;
  stageId: string;
  beforeDealId?: string | null | undefined;
  lostReason?: string | null | undefined;
}

function Card({
  deal,
  hygiene,
  columns,
  canEdit,
  ownerName,
  cardFields,
  onDragStart,
  onDragEnd,
  onDragOver,
  onMove,
  onOpen,
  dragging,
  dropBefore,
}: {
  deal: Deal;
  hygiene?: CrmHygieneBatchItem | null;
  columns: readonly BoardColumn[];
  canEdit: boolean;
  ownerName: string | null;
  cardFields: Readonly<Record<DealCardField, boolean>>;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragOver: (e: DragEvent<HTMLElement>) => void;
  onMove: (stageId: string) => void;
  onOpen: () => void;
  dragging: boolean;
  dropBefore: boolean;
}) {
  const t = useTranslations('deals');
  const { locale } = useLocaleSetting();
  const overdue = isDealOverdue(deal);
  const deltaDays = deal.stageKind === 'open' ? dealCloseDeltaDays(deal.expectedClose) : null;
  const formattedCloseDate = deal.expectedClose ? formatDate(deal.expectedClose, locale) : null;
  const step = cardFields.nextStep && deal.followUp ? nextStepLine(deal.followUp.reason) : null;
  // The mark's long hint is the card's description, not part of its name (the name is its content): the button reads "title, AI-written, customer, amount" and the hint after.
  const hintId = useId();
  const marked = isAiWritten(deal.actorOrigin, deal.tainted);
  const showFollowUpBadge = cardFields.nextStep && Boolean(deal.followUp);
  const showMetaRow = cardFields.owner || (cardFields.closeDate && Boolean(deal.expectedClose && formattedCloseDate));
  const hasHygieneAlert =
    cardFields.hygiene &&
    Boolean(
      hygiene?.emailRisk?.suppressed ||
        (hygiene?.mstRisk && (isMstRiskStatus(hygiene.mstRisk.mstStatus) || hygiene.mstRisk.addressDrifted)),
    );
  const hasExtraFooter = hasHygieneAlert || Boolean(deal.partyDuplicateOf);

  return (
    <li
      data-testid="deal-card"
      data-deal-id={deal.id}
      data-vt-task-id={deal.id}
      draggable={canEdit}
      onDragStart={(e) => {
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', deal.id);
        onDragStart();
      }}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      data-dragging={dragging ? 'true' : undefined}
      className={cn(
        'group relative rounded-lg border border-border/80 bg-card text-sm shadow-2xs hover:border-border motion-safe:transition-[transform,box-shadow,opacity,border-color] motion-safe:duration-150',
        'data-[dragging=true]:border-primary/50 data-[dragging=true]:opacity-60 data-[dragging=true]:shadow-sm motion-safe:data-[dragging=true]:-translate-y-0.5 motion-safe:data-[dragging=true]:scale-[1.01]',
        dropBefore && 'border-t-2 border-t-primary bg-primary/5',
      )}
    >
      {/* The card is one click target: it opens the deal's sheet (details, quotes, bookings), and everything there is one tap from the card (#3648). */}
      {/* A div with the button role, not a <button>: Firefox cannot start a drag on a button inside a draggable card. Its name is its content, so the customer, the amount and the next step are read with the title. */}
      <div
        role="button"
        tabIndex={0}
        data-testid="deal-card-open"
        aria-describedby={marked ? hintId : undefined}
        onClick={onOpen}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (!e.nativeEvent.isComposing && e.keyCode !== 229 && (e.key === 'Enter' || e.key === ' ')) {
            e.preventDefault();
            onOpen();
          }
        }}
        className="block w-full cursor-pointer rounded-lg p-3 text-left outline-none hover:bg-muted/35 focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <div className={cn('space-y-1', canEdit && 'pr-12 md:pr-8')}>
          <span data-testid="deal-title" className="block leading-snug font-medium text-foreground">
            {deal.title}
          </span>
          {(marked || showFollowUpBadge) && (
            <span className="flex flex-wrap items-center gap-1">
              <AiWrittenBadge actorOrigin={deal.actorOrigin} tainted={deal.tainted} hintId={hintId} />
              {showFollowUpBadge && (
                <Badge variant="warning" data-testid="follow-up-badge">
                  {t('followUp')}
                </Badge>
              )}
            </span>
          )}
        </div>

        {cardFields.party && (
          <span className="mt-1.5 flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="deal-card-party">
            <CompanyAvatar name={deal.partyName} size="xs" />
            <span className="truncate">{deal.partyName}</span>
          </span>
        )}

        {cardFields.amount && (
          <MoneyText data-testid="deal-card-amount" className="mt-2 block text-sm font-semibold text-foreground">
            {formatMoney(deal.amount, locale, deal.currency)}
          </MoneyText>
        )}

        {showMetaRow && (
          <div className="mt-2.5 flex items-center justify-between gap-2 text-xs">
            {cardFields.owner ? (
              <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground" data-testid="deal-card-owner">
                {ownerName ? (
                  <>
                    <span
                      aria-hidden="true"
                      className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-muted text-xs font-semibold text-muted-foreground"
                    >
                      {initialsOf(ownerName)}
                    </span>
                    <span className="sr-only">{t('board.owner', { name: ownerName })}</span>
                    <span className="truncate" aria-hidden="true">
                      {ownerName}
                    </span>
                  </>
                ) : (
                  <span className="truncate text-subtle-foreground">{t('board.noOwner')}</span>
                )}
              </span>
            ) : (
              <span />
            )}
            {cardFields.closeDate && deal.expectedClose && formattedCloseDate && (
              <time
                dateTime={deal.expectedClose}
                data-testid="deal-card-close"
                aria-label={overdue ? t('board.overdueOn', { date: formattedCloseDate }) : t('board.closeOn', { date: formattedCloseDate })}
                className={cn(
                  'shrink-0 tabular-nums',
                  overdue
                    ? 'font-medium text-destructive'
                    : deal.stageKind === 'open' && deltaDays === 0
                      ? 'font-medium text-warning'
                      : 'text-muted-foreground',
                )}
              >
                {deal.stageKind === 'open' && deltaDays !== null
                  ? deltaDays < 0
                    ? t('board.overdueDays', { days: String(Math.abs(deltaDays)) })
                    : deltaDays === 0
                      ? t('board.dueToday')
                      : t('board.dueInDays', { days: String(deltaDays) })
                  : formattedCloseDate}
              </time>
            )}
          </div>
        )}

        {step && deal.followUp && (
          <span className="mt-2 block rounded-md bg-warning/10 px-2 py-1 text-xs text-foreground" data-testid="deal-card-next">
            {t(`nextSteps.${step}`, { date: formatDate(deal.followUp.sinceOn, locale) })}
          </span>
        )}
        {deal.lostReason && <span className="mt-1.5 block text-xs text-muted-foreground">{t('lostReason', { reason: deal.lostReason })}</span>}
      </div>

      {canEdit && (
        <div className="absolute top-1.5 right-1.5 z-10">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  size="icon-sm"
                  variant="ghost"
                  aria-label={t('stageOf', { title: deal.title })}
                  data-testid="deal-card-actions"
                  onClick={(e) => e.stopPropagation()}
                  className="text-muted-foreground hover:text-foreground focus-visible:opacity-100 max-md:min-h-11 max-md:min-w-11 md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100 md:data-[popup-open]:opacity-100"
                />
              }
            >
              <MoreHorizontalIcon className="size-4" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-auto min-w-48">
              <DropdownMenuItem onClick={onOpen} className="max-md:min-h-11">
                {t('board.openDetails')}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <div className="px-2 py-1 text-xs font-medium text-muted-foreground">{t('board.moveToStage')}</div>
              <DropdownMenuRadioGroup
                aria-label={t('board.moveToStage')}
                value={deal.stageId}
                onValueChange={(nextStageId) => {
                  if (typeof nextStageId === 'string' && nextStageId !== deal.stageId) onMove(nextStageId);
                }}
              >
                {columns.map((c) => (
                  <DropdownMenuRadioItem
                    key={c.stage.id}
                    value={c.stage.id}
                    data-testid="deal-stage-option"
                    data-stage-id={c.stage.id}
                    className="max-md:min-h-11"
                  >
                    {c.stage.name}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}

      {canEdit && columns.length > 1 && (
        <div className="border-t border-border/50 px-2 py-1.5 md:hidden">
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  aria-label={t('board.moveStageOf', { title: deal.title })}
                  data-testid="deal-card-move-stage"
                  onClick={(e) => e.stopPropagation()}
                  className="min-h-11 w-full justify-between gap-2 text-xs font-medium text-foreground"
                />
              }
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <MoveArrowsIcon className="size-3.5 shrink-0 text-muted-foreground" />
                <span className="truncate">{t('board.moveToStage')}</span>
              </span>
              <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground" />
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="w-auto min-w-52">
              <div className="px-2 py-1 text-xs font-medium text-muted-foreground">{t('board.moveToStage')}</div>
              <DropdownMenuRadioGroup
                aria-label={t('board.moveStageOf', { title: deal.title })}
                value={deal.stageId}
                onValueChange={(nextStageId) => {
                  if (typeof nextStageId === 'string' && nextStageId !== deal.stageId) onMove(nextStageId);
                }}
              >
                {columns.map((c) => (
                  <DropdownMenuRadioItem
                    key={c.stage.id}
                    value={c.stage.id}
                    data-testid="deal-card-move-stage-option"
                    data-stage-id={c.stage.id}
                    className="min-h-11"
                  >
                    {c.stage.name}
                  </DropdownMenuRadioItem>
                ))}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      )}

      {hasExtraFooter && (
        <div className="space-y-1.5 border-t border-border/50 px-3 py-2">
          {cardFields.hygiene && hygiene && <ContactHygieneBadges emailRisk={hygiene.emailRisk} mstRisk={hygiene.mstRisk} />}
          <DealPartyDuplicate deal={deal} canEdit={canEdit} />
        </div>
      )}
    </li>
  );
}

// The words of a card's next step, by the reason the server gave (the same lines as the next steps list).
const NEXT_STEP = { no_activity: 'noActivity', past_close: 'pastClose', quote_unanswered: 'quoteUnanswered', quote_expiring: 'quoteExpiring' } as const;
const nextStepLine = (reason: keyof typeof NEXT_STEP) => NEXT_STEP[reason];

// How close to an edge of the board a drag starts to scroll it, and how far each dragover scrolls.
const EDGE = 80;
const SCROLL_STEP = 24;

export function DealBoard({
  members,
  canEdit,
  enabled = true,
  orgSlug,
  pipelineId,
  filters,
  sort = null,
  cardFields,
  columnCalc,
  onColumnCalcChange,
  onShowAll,
  onAdd,
  onImportCsv,
  onOpen,
}: {
  members: readonly Member[];
  canEdit: boolean;
  // Wait for initial pipeline setup on a brand-new org so the board does not cache empty columns before stages exist.
  enabled?: boolean | undefined;
  orgSlug?: string | undefined;
  pipelineId?: string | undefined;
  // Opens the screen's "Thêm deal"; clicking a column's `+` button passes that stage's id.
  onAdd: (stageId?: string) => void;
  // Opens the Deals CSV import modal (#10560) from the empty board state.
  onImportCsv?: (() => void) | undefined;
  // Opens a deal's sheet.
  onOpen: (deal: Deal) => void;
  filters?: FilterAst | undefined;
  // Optional within-column client sort; cross-column stage drags remain enabled while within-column manual reorder pauses.
  sort?: SavedViewSort | null | undefined;
  // Visible card field preferences (defaults all visible when omitted).
  cardFields?: Readonly<Record<DealCardField, boolean>> | undefined;
  // Selected per-column footer Calculate metric (defaults to 'total').
  columnCalc?: DealColumnCalcMode | undefined;
  onColumnCalcChange?: ((mode: DealColumnCalcMode) => void) | undefined;
  // Opens the list of every won or lost deal, not only the last days the board shows (the closed columns' "Xem tất cả").
  onShowAll?: ((kind: 'won' | 'lost') => void) | undefined;
}) {
  const t = useTranslations('deals');
  const common = useTranslations('common');
  const { locale } = useLocaleSetting();
  const [localCalc, setLocalCalc] = useState<DealColumnCalcMode>(columnCalc ?? DEFAULT_DEAL_DISPLAY_PREFS.columnCalc);
  const activeCalc: DealColumnCalcMode = columnCalc ?? localCalc;
  const activeCardFields = cardFields ?? DEFAULT_DEAL_DISPLAY_PREFS.cardFields;
  const isSorted = sort !== null;
  const handleCalcChange = (next: DealColumnCalcMode) => {
    setLocalCalc(next);
    onColumnCalcChange?.(next);
  };
  // A saved view's filter (K3): the board shows the deals the list shows for it, and its cache entry is the view's own.
  const boardInput = {
    ...(filters ? { filters } : {}),
    ...(pipelineId ? { pipelineId } : {}),
  };
  const boardKey = orpc.crm.deals.board.queryKey({ input: boardInput });
  const board = useQuery({ ...orpc.crm.deals.board.queryOptions({ input: boardInput }), enabled });
  const [dragging, setDragging] = useState<Deal | null>(null);
  const [over, setOver] = useState<Drop | null>(null);
  // A move into a lost stage waits for its reason.
  const [losing, setLosing] = useState<{ deal: Deal; drop: Drop } | null>(null);
  const [reason, setReason] = useState('');
  const [failure, setFailure] = useState<unknown>(null);
  const activeOrgRef = useRef(orgSlug ?? '');
  const boardEpochRef = useRef(0);
  useEffect(() => {
    const nextOrg = orgSlug ?? '';
    if (activeOrgRef.current !== nextOrg) {
      activeOrgRef.current = nextOrg;
      boardEpochRef.current += 1;
      setFailure(null);
      setLosing(null);
      setReason('');
      setDragging(null);
      setOver(null);
    }
  }, [orgSlug]);
  // Near either edge of the board the columns scroll by themselves, so a card can be dragged to a column out of sight. The
  // snap points are off while dragging, or they would pull the scroll back.
  const scroller = useRef<HTMLDivElement>(null);
  const scrollNearEdge = (clientX: number) => {
    const el = scroller.current;
    if (!el || !dragging) return;
    const box = el.getBoundingClientRect();
    if (clientX > box.right - EDGE) el.scrollLeft += SCROLL_STEP;
    else if (clientX < box.left + EDGE) el.scrollLeft -= SCROLL_STEP;
  };
  const move = useMutation(
    orpc.crm.deals.move.mutationOptions({
      onMutate: async (input: MoveInput) => {
        const snapshotKey = boardKey;
        const snapshotOrg = activeOrgRef.current;
        const snapshotEpoch = boardEpochRef.current;
        await queryClient.cancelQueries({ queryKey: snapshotKey });
        const previous = queryClient.getQueryData<Board>(snapshotKey);
        const deal = previous?.columns.flatMap((c) => c.cards).find((c) => c.id === input.dealId);
        if (previous && deal && activeOrgRef.current === snapshotOrg && boardEpochRef.current === snapshotEpoch) {
          runViewTransition(() => {
            queryClient.setQueryData<Board>(snapshotKey, moveCard(previous, deal, { stageId: input.stageId, beforeDealId: input.beforeDealId ?? null }));
          });
        }
        setFailure(null);
        return { previous, snapshotKey, snapshotOrg, snapshotEpoch };
      },
      onError: (error, _input, context) => {
        if (context?.previous && context.snapshotEpoch === boardEpochRef.current) {
          queryClient.setQueryData(context.snapshotKey, context.previous);
        }
        if (!context || (context.snapshotOrg === activeOrgRef.current && context.snapshotEpoch === boardEpochRef.current)) {
          toast(errorMessage(error), 'error');
          setFailure(error);
        }
      },
      onSettled: (_data, _error, _input, context) => {
        if (!context || context.snapshotEpoch === boardEpochRef.current) {
          refreshDeals();
        }
      },
    }),
  );

  const columns = board.data?.columns ?? [];
  const displayedColumns = useMemo(
    () => (sort ? columns.map((col) => ({ ...col, cards: sortBoardCards(col.cards, sort) })) : columns),
    [columns, sort],
  );
  const boardPartyIds = useMemo(
    () => [...new Set(columns.flatMap((col) => col.cards.map((card) => card.partyId)))].slice(0, 100),
    [columns],
  );
  const hygieneBatch = useQuery({
    ...orpc.crm.contacts.hygieneBatch.queryOptions({ input: { partyIds: boardPartyIds } }),
    enabled: activeCardFields.hygiene && boardPartyIds.length > 0,
    retry: false,
    staleTime: 60_000,
  });
  const hygieneByParty = useMemo(() => indexHygieneBatch(hygieneBatch.data), [hygieneBatch.data]);
  const send = (deal: Deal, drop: Drop, lostReason?: string | null) => {
    const input: MoveInput = { dealId: deal.id, version: deal.version, stageId: drop.stageId, ...(drop.beforeDealId ? { beforeDealId: drop.beforeDealId } : {}), ...(lostReason ? { lostReason } : {}) };
    move.mutate(input);
  };
  const place = (deal: Deal, drop: Drop) => {
    const column = columns.find((c) => c.stage.id === drop.stageId);
    if (!column || drop.beforeDealId === deal.id) return;
    // Manual within-column reorder pauses while an explicit sort is active; cross-column stage drops stay enabled.
    if (isSorted && deal.stageId === drop.stageId) return;
    const effectiveDrop: Drop = isSorted ? { stageId: drop.stageId, beforeDealId: null } : drop;
    // Dropped where it already is: nothing to send.
    const cards = column.cards.filter((c) => c.id !== deal.id);
    const index = effectiveDrop.beforeDealId ? cards.findIndex((c) => c.id === effectiveDrop.beforeDealId) : cards.length;
    const current = column.cards.findIndex((c) => c.id === deal.id);
    if (deal.stageId === effectiveDrop.stageId && current === index) return;
    if (column.stage.kind === 'lost' && deal.stageId !== column.stage.id) {
      setLosing({ deal, drop: effectiveDrop });
      return;
    }
    send(deal, effectiveDrop);
  };
  const onDragOverCard = (e: DragEvent<HTMLElement>, stageId: string, cards: readonly Deal[], card: Deal) => {
    if (isSorted && dragging?.stageId === stageId) {
      setOver(null);
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    scrollNearEdge(e.clientX);
    if (isSorted) {
      setOver({ stageId, beforeDealId: null });
      return;
    }
    const box = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > box.top + box.height / 2;
    const next = after ? cards[cards.findIndex((c) => c.id === card.id) + 1] : card;
    setOver({ stageId, beforeDealId: next?.id ?? null });
  };

  if (board.error) return <ErrorText>{errorMessage(board.error)}</ErrorText>;
  if (!enabled || board.isPending) return <BoardSkeleton label={t('board.loading')} />;
  if (columns.length === 0) return <Empty title={t('empty')} hint={canEdit ? t('emptyHint') : undefined} />;
  // No deal at all, no filter on: empty columns say nothing, so the screen says what to do. A deal closed more than 30 days ago is not on the board.
  if (!filters && isEmptyBoard(board.data)) return <DealsEmpty title={t('board.emptyTitle')} hint={canEdit ? t('board.emptyHint') : undefined} canEdit={canEdit} onAdd={() => onAdd()} onImportCsv={onImportCsv} />;

  let openStageIndex = 0;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <Dialog
        open={losing !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setLosing(null);
            setReason('');
          }
        }}
      >
        <DialogContent closeLabel={common('close')} data-testid="deal-lost-dialog">
          <DialogHeader>
            <DialogTitle>{t('markLost')}</DialogTitle>
            {losing && <DialogDescription>{losing.deal.title}</DialogDescription>}
          </DialogHeader>
          {losing && (
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                send(losing.deal, losing.drop, reason.trim() || null);
                setLosing(null);
                setReason('');
              }}
            >
              <Field label={t('board.lostFor', { title: losing.deal.title })}>
                {(c) => <Input {...c} autoFocus maxLength={DEAL_LOST_REASON_MAX} value={reason} onChange={(e) => setReason(e.target.value)} />}
              </Field>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  className="max-md:min-h-11"
                  onClick={() => {
                    setLosing(null);
                    setReason('');
                  }}
                >
                  {t('form.cancel')}
                </Button>
                <Button type="submit" className="max-md:min-h-11">
                  {t('markLost')}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
      {failure !== null && <ErrorText>{errorMessage(failure)}</ErrorText>}
      {isSorted && (
        <p data-testid="deal-board-sort-notice" className="shrink-0 text-xs text-muted-foreground">
          {t('calc.sortedNotice')}
        </p>
      )}
      {(board.data?.otherCurrencyCount ?? 0) > 0 && (
        <p data-testid="deal-board-other-currency-notice" role="status" className="shrink-0 text-xs text-muted-foreground">
          {t('board.otherCurrencyNotice', {
            currency: board.data?.currency ?? 'VND',
            count: board.data?.otherCurrencyCount ?? 0,
            currencies: (board.data?.otherCurrencies ?? []).join(', '),
          })}
        </p>
      )}
      <div
        ref={scroller}
        className={cn('scroll-fade-x flex min-h-0 flex-1 gap-3 overflow-x-auto pb-2', !dragging && 'snap-x')}
        data-testid="deal-board"
        onDragOver={(e) => scrollNearEdge(e.clientX)}
      >
        {displayedColumns.map((column) => {
          const boardCurrency = board.data?.currency ?? 'VND';
          const style = stageColumnStyle(column.stage.kind, column.stage.kind === 'open' ? openStageIndex++ : 0);
          const calcRaw = columnCalcValue(column, activeCalc, boardCurrency);
          const calcTriggerLabel =
            activeCalc === 'total'
              ? t('board.totalLabel')
              : activeCalc === 'weighted'
                ? column.stage.kind === 'open'
                  ? t('board.forecastLabel', { probability: String(column.stage.winProbability) })
                  : t('calc.weighted')
                : activeCalc === 'count'
                  ? t('calc.count')
                  : t('calc.average');
          const calcFormatted =
            activeCalc === 'count' ? (
              <span className="font-medium text-foreground tabular-nums" data-testid="deal-column-calc-value">
                {t('calc.countValue', { count: column.count })}
              </span>
            ) : (
              <MoneyText className="font-medium text-foreground" data-testid="deal-column-calc-value">
                {formatMoney(calcRaw, locale, boardCurrency)}
              </MoneyText>
            );
          const calcSelector = (
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    data-testid="deal-column-calc"
                    data-calc-mode={activeCalc}
                    aria-label={`${calcTriggerLabel}, ${t('calc.selectFor', { stage: column.stage.name })}`}
                    className="-ml-1.5 h-auto gap-1 px-1.5 py-0.5 text-xs font-normal text-muted-foreground hover:text-foreground max-md:min-h-11"
                  />
                }
              >
                <span>{calcTriggerLabel}</span>
                <ChevronDownIcon className="size-3 shrink-0 opacity-70" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="w-auto min-w-44">
                <div className="px-2 py-1 text-xs font-medium text-muted-foreground">{t('calc.title')}</div>
                <DropdownMenuRadioGroup
                  aria-label={t('calc.title')}
                  value={activeCalc}
                  onValueChange={(nextMode) => {
                    if (
                      typeof nextMode === 'string' &&
                      (DEAL_COLUMN_CALC_MODES as readonly string[]).includes(nextMode)
                    ) {
                      handleCalcChange(nextMode as DealColumnCalcMode);
                    }
                  }}
                >
                  {DEAL_COLUMN_CALC_MODES.map((mode) => (
                    <DropdownMenuRadioItem
                      key={mode}
                      value={mode}
                      data-testid="deal-calc-option"
                      data-calc-mode={mode}
                    >
                      {t(`calc.${mode}`)}
                    </DropdownMenuRadioItem>
                  ))}
                </DropdownMenuRadioGroup>
              </DropdownMenuContent>
            </DropdownMenu>
          );
          return (
            <section
              key={column.stage.id}
              aria-label={column.stage.name}
              data-testid="deal-column"
              data-stage-id={column.stage.id}
              data-stage-kind={column.stage.kind}
              className={cn(
                'flex min-w-[272px] flex-1 shrink-0 snap-start flex-col rounded-xl border sm:min-w-[280px] md:h-full md:min-h-0 [content-visibility:auto] [contain-intrinsic-size:auto_280px_auto_520px] not-supports-[content-visibility:auto]:[contain:layout_style_paint] motion-safe:transition-[background-color,box-shadow] motion-safe:duration-150',
                style.column,
                over?.stageId === column.stage.id && over.beforeDealId === null && 'bg-primary/5 ring-2 ring-inset ring-primary/60',
              )}
              onDragOver={(e) => {
                if (!dragging) return;
                if (isSorted && dragging.stageId === column.stage.id) {
                  setOver(null);
                  return;
                }
                e.preventDefault();
                setOver({ stageId: column.stage.id, beforeDealId: null });
              }}
              onDrop={(e) => {
                e.preventDefault();
                const target = over;
                const deal = dragging;
                setDragging(null);
                setOver(null);
                if (deal && target) place(deal, target.stageId === column.stage.id ? target : { stageId: column.stage.id, beforeDealId: null });
              }}
            >
              <header className="flex shrink-0 items-center justify-between gap-2 px-2.5 pt-2.5 pb-2">
                <div className="flex min-w-0 items-center gap-1.5">
                  <h2 className={cn('inline-flex min-w-0 items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-semibold', style.pill)}>
                    <span className={cn('size-2 shrink-0 rounded-full', style.dot)} aria-hidden="true" />
                    <span className="truncate">{column.stage.name}</span>
                  </h2>
                  <span className="shrink-0 text-xs font-medium text-muted-foreground tabular-nums" data-testid="deal-column-count">
                    {column.count}
                  </span>
                </div>
                {canEdit && column.stage.kind === 'open' && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    data-testid="deal-column-add"
                    aria-label={t('board.addInStage', { stage: column.stage.name })}
                    className="shrink-0 text-muted-foreground hover:text-foreground max-md:size-11"
                    onClick={() => onAdd(column.stage.id)}
                  >
                    <PlusIcon className="size-4" />
                  </Button>
                )}
              </header>

              <ul className="min-h-0 flex-1 space-y-2 overflow-y-auto px-2 pb-2">
                {column.cards.map((deal) => (
                  <Card
                    key={deal.id}
                    deal={deal}
                    hygiene={hygieneByParty.get(deal.partyId) ?? null}
                    columns={columns}
                    canEdit={canEdit}
                    ownerName={ownerNameOf(members, deal)}
                    cardFields={activeCardFields}
                    dragging={dragging?.id === deal.id}
                    dropBefore={!isSorted && over?.stageId === column.stage.id && over.beforeDealId === deal.id && dragging?.id !== deal.id}
                    onDragStart={() => setDragging(deal)}
                    onDragEnd={() => {
                      setDragging(null);
                      setOver(null);
                    }}
                    onDragOver={(e) => (dragging ? onDragOverCard(e, column.stage.id, column.cards, deal) : undefined)}
                    onMove={(stageId) => place(deal, { stageId, beforeDealId: null })}
                    onOpen={() => onOpen(deal)}
                  />
                ))}
                {column.truncated && (
                  <li className="px-1 pt-1 text-xs text-muted-foreground">
                    {t('board.truncated')}
                  </li>
                )}
              </ul>

              <footer className="mt-auto shrink-0 space-y-0.5 border-t border-border/60 px-2.5 py-2 text-xs" data-testid="deal-column-footer">
                {column.stage.kind === 'open' ? (
                  <>
                    <div
                      className="flex items-center justify-between gap-2 tabular-nums"
                      data-testid={activeCalc === 'weighted' ? 'deal-column-forecast' : undefined}
                    >
                      {calcSelector}
                      {calcFormatted}
                    </div>
                    {activeCalc === 'total' && (
                      <div className="flex items-baseline justify-between gap-2 text-muted-foreground tabular-nums" data-testid="deal-column-forecast">
                        <span>{t('board.forecastLabel', { probability: String(column.stage.winProbability) })}</span>
                        <MoneyText>{formatMoney(columnForecast(column, boardCurrency), locale, boardCurrency)}</MoneyText>
                      </div>
                    )}
                  </>
                ) : (
                  <>
                    <div className="flex items-center justify-between gap-2 tabular-nums">
                      <span className="flex min-w-0 items-center gap-1 text-muted-foreground">
                        <span className="truncate">{t('board.lastDaysShort', { days: String(BOARD_CLOSED_DAYS) })}</span>
                        <span aria-hidden="true">·</span>
                        {calcSelector}
                      </span>
                      {calcFormatted}
                    </div>
                    {onShowAll && (
                      <div className="flex justify-end">
                        <Button
                          type="button"
                          variant="link"
                          size="sm"
                          className="h-auto p-0 text-xs max-md:min-h-11"
                          aria-label={t('board.showAllLabel', { stage: column.stage.name })}
                          onClick={() => onShowAll(column.stage.kind as 'won' | 'lost')}
                        >
                          {t('board.showAll')}
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </footer>
            </section>
          );
        })}
      </div>
    </div>
  );
}
