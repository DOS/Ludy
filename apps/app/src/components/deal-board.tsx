// SPDX-License-Identifier: AGPL-3.0-only
// The deal board (#2226, docs/plan/crm.md step K2): a column per pipeline stage, a card per deal. A member drags a card
// to another column or another place in its column (native drag events, as the Social board); every card also has a
// stage menu, so the board works with a keyboard and on a phone, where the columns scroll sideways. A move is a command:
// the card moves at once and goes back, with the reason, when the server refuses (a stale version, a removed stage).
// Dropping on a lost stage asks for an optional reason first. Won and Lost show the deals closed in the last 30 days.
import { useMutation, useQuery } from '@tanstack/react-query';
import { runViewTransition } from '../lib/view-transition.ts';
import { toast } from '../lib/toast.ts';
import { Link, useParams } from '@tanstack/react-router';
import { useId, useMemo, useRef, useState, type DragEvent } from 'react';
import { useTranslations } from 'use-intl';
import { BOARD_CLOSED_DAYS, DEAL_LOST_REASON_MAX, type Board, type BoardColumn, type CrmHygieneBatchItem, type Deal, type FilterAst } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { CompanyAvatar } from './company-avatar.tsx';
import { ContactHygieneBadges, indexHygieneBatch } from './crm-hygiene-badge.tsx';
import { DealPartyDuplicate, refreshDeals, type Member } from './deal-form.tsx';
import { Empty, ErrorText, Field, MoneyText } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { boardForecast, columnForecast, isDealOverdue, isEmptyBoard, moveCard, type Drop } from '../lib/deal-board.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { AiWrittenBadge, isAiWritten } from './ai-written-badge.tsx';

// What an empty Deals screen offers (#3647): the one action, and the way to bring customers in first. There is no deal import; the deal needs a customer, so the file is of customers.
export function DealsEmpty({ title, hint, canEdit, onAdd }: { title: string; hint?: string | undefined; canEdit: boolean; onAdd: () => void }) {
  const t = useTranslations('deals');
  const { slug } = useParams({ strict: false }) as { slug: string };
  return (
    <Empty
      title={title}
      hint={hint}
      action={
        canEdit ? (
          <div className="flex flex-wrap justify-center gap-2">
            <Button onClick={onAdd}>{t('add')}</Button>
            <Link to="/$slug/contacts/import" params={{ slug }} className={buttonVariants({ variant: 'outline' })}>
              {t('importFile')}
            </Link>
          </div>
        ) : undefined
      }
    />
  );
}

// The columns' places while the board loads (#3647): the same grid, so nothing jumps when the cards arrive.
function BoardSkeleton({ label }: { label: string }) {
  return (
    <div role="status" aria-busy="true" aria-label={label} className="grid auto-cols-[minmax(10rem,1fr)] grid-flow-col gap-3 overflow-x-auto pb-3">
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="space-y-2 rounded-lg bg-muted/40 p-2">
          <Skeleton className="h-5 w-24" />
          <Skeleton className="h-4 w-16" />
          <Skeleton className="h-20 w-full" />
          {i < 2 && <Skeleton className="h-20 w-full" />}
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
  const step = deal.followUp ? nextStepLine(deal.followUp.reason) : null;
  // The mark's long hint is the card's description, not part of its name (the name is its content): the button reads "title, AI-written, customer, amount" and the hint after.
  const hintId = useId();
  const marked = isAiWritten(deal.actorOrigin, deal.tainted);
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
        'rounded-lg border border-border bg-card text-sm motion-safe:transition-[transform,box-shadow,opacity,border-color] motion-safe:duration-150',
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
        className="block w-full cursor-pointer rounded-lg p-3 text-left outline-none hover:bg-muted/50 focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <span data-testid="deal-title" className="block font-medium text-foreground">
          {deal.title}
        </span>
        <AiWrittenBadge actorOrigin={deal.actorOrigin} tainted={deal.tainted} className="mt-1" hintId={hintId} />
        {deal.followUp && (
          <Badge variant="warning" className="mt-1" data-testid="follow-up-badge">
            {t('followUp')}
          </Badge>
        )}
        <span className="mt-0.5 flex items-center gap-1.5 text-xs text-muted-foreground">
          <CompanyAvatar name={deal.partyName} size="xs" />
          <span className="truncate">{deal.partyName}</span>
        </span>
        <MoneyText className="mt-1 block">{formatMoney(deal.amount, locale, deal.currency)}</MoneyText>
        {deal.expectedClose && <span className={`block text-xs ${overdue ? 'text-destructive' : 'text-muted-foreground'}`}>{overdue ? t('board.overdueOn', { date: formatDate(deal.expectedClose, locale) }) : t('board.closeOn', { date: formatDate(deal.expectedClose, locale) })}</span>}
        {step && deal.followUp && (
          <span className="mt-1 block text-xs text-foreground" data-testid="deal-card-next">
            {t(`nextSteps.${step}`, { date: formatDate(deal.followUp.sinceOn, locale) })}
          </span>
        )}
        {deal.lostReason && <span className="block text-xs text-muted-foreground">{t('lostReason', { reason: deal.lostReason })}</span>}
      </div>
      <div className="space-y-1 px-3 pb-3">
        {hygiene && <ContactHygieneBadges emailRisk={hygiene.emailRisk} mstRisk={hygiene.mstRisk} />}
        <DealPartyDuplicate deal={deal} canEdit={canEdit} />
        <p className="text-xs text-muted-foreground" data-testid="deal-card-owner">
          {ownerName ? t('board.owner', { name: ownerName }) : t('board.noOwner')}
        </p>
        {canEdit && (
          <NativeSelect size="sm" aria-label={t('stageOf', { title: deal.title })} value={deal.stageId} onChange={(e) => onMove(e.target.value)}>
            {columns.map((c) => (
              <option key={c.stage.id} value={c.stage.id}>
                {c.stage.name}
              </option>
            ))}
          </NativeSelect>
        )}
      </div>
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
  filters,
  onShowAll,
  onAdd,
  onOpen,
}: {
  members: readonly Member[];
  canEdit: boolean;
  // Opens the screen's "Thêm cơ hội"; the empty board offers it.
  onAdd: () => void;
  // Opens a deal's sheet.
  onOpen: (deal: Deal) => void;
  filters?: FilterAst | undefined;
  // Opens the list of every won or lost deal, not only the last days the board shows (the closed columns' "Xem tất cả").
  onShowAll?: ((kind: 'won' | 'lost') => void) | undefined;
}) {
  const t = useTranslations('deals');
  const common = useTranslations('common');
  const { locale } = useLocaleSetting();
  // A saved view's filter (K3): the board shows the deals the list shows for it, and its cache entry is the view's own.
  const boardInput = filters ? { filters } : {};
  const boardKey = orpc.crm.deals.board.queryKey({ input: boardInput });
  const board = useQuery(orpc.crm.deals.board.queryOptions({ input: boardInput }));
  const [dragging, setDragging] = useState<Deal | null>(null);
  const [over, setOver] = useState<Drop | null>(null);
  // A move into a lost stage waits for its reason.
  const [losing, setLosing] = useState<{ deal: Deal; drop: Drop } | null>(null);
  const [reason, setReason] = useState('');
  const [failure, setFailure] = useState<unknown>(null);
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
        await queryClient.cancelQueries({ queryKey: boardKey });
        const previous = queryClient.getQueryData<Board>(boardKey);
        const deal = previous?.columns.flatMap((c) => c.cards).find((c) => c.id === input.dealId);
        if (previous && deal) {
          runViewTransition(() => {
            queryClient.setQueryData<Board>(boardKey, moveCard(previous, deal, { stageId: input.stageId, beforeDealId: input.beforeDealId ?? null }));
          });
        }
        setFailure(null);
        return { previous };
      },
      onError: (error, _input, context) => {
        if (context?.previous) queryClient.setQueryData(boardKey, context.previous);
        toast(errorMessage(error), 'error');
        setFailure(error);
      },
      onSettled: refreshDeals,
    }),
  );

  const columns = board.data?.columns ?? [];
  const boardPartyIds = useMemo(
    () => [...new Set(columns.flatMap((col) => col.cards.map((card) => card.partyId)))].slice(0, 100),
    [columns],
  );
  const hygieneBatch = useQuery({
    ...orpc.crm.contacts.hygieneBatch.queryOptions({ input: { partyIds: boardPartyIds } }),
    enabled: boardPartyIds.length > 0,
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
    // Dropped where it already is: nothing to send.
    const cards = column.cards.filter((c) => c.id !== deal.id);
    const index = drop.beforeDealId ? cards.findIndex((c) => c.id === drop.beforeDealId) : cards.length;
    const current = column.cards.findIndex((c) => c.id === deal.id);
    if (deal.stageId === drop.stageId && current === index) return;
    if (column.stage.kind === 'lost' && deal.stageId !== column.stage.id) {
      setLosing({ deal, drop });
      return;
    }
    send(deal, drop);
  };
  const onDragOverCard = (e: DragEvent<HTMLElement>, stageId: string, cards: readonly Deal[], card: Deal) => {
    e.preventDefault();
    e.stopPropagation();
    scrollNearEdge(e.clientX);
    const box = e.currentTarget.getBoundingClientRect();
    const after = e.clientY > box.top + box.height / 2;
    const next = after ? cards[cards.findIndex((c) => c.id === card.id) + 1] : card;
    setOver({ stageId, beforeDealId: next?.id ?? null });
  };

  if (board.error) return <ErrorText>{errorMessage(board.error)}</ErrorText>;
  if (board.isPending) return <BoardSkeleton label={t('board.loading')} />;
  if (columns.length === 0) return <Empty title={t('empty')} hint={canEdit ? t('emptyHint') : undefined} />;
  // No deal at all, no filter on: five empty columns say nothing, so the screen says what to do. A deal closed more than 30 days ago is not on the board, so the words are about the board.
  if (!filters && isEmptyBoard(board.data)) return <DealsEmpty title={t('board.emptyTitle')} hint={canEdit ? t('board.emptyHint') : undefined} canEdit={canEdit} onAdd={onAdd} />;

  // The columns as cells of the board: each open stage its own, Thắng and Thua (and any closed stage) stacked in one, so the six default stages take five columns and all of them fit a 1280 px laptop (#3647).
  const cells = columns.reduce<BoardColumn[][]>((all, column) => {
    const last = all[all.length - 1];
    if (column.stage.kind !== 'open' && last && last[0]?.stage.kind !== 'open') last.push(column);
    else all.push([column]);
    return all;
  }, []);

  return (
    <div className="space-y-3">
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
      {board.data && board.data.columns.length > 0 && (
        <p className="flex flex-wrap items-baseline gap-x-2 text-sm" data-testid="deal-board-forecast">
          <span className="text-muted-foreground">{t('board.forecastTitle')}</span>
          <MoneyText className="font-semibold text-foreground">{formatMoney(boardForecast(board.data), locale)}</MoneyText>
          <span className="text-xs text-muted-foreground">{t('board.forecastHint')}</span>
        </p>
      )}
      <div ref={scroller} className={cn('scroll-fade-x grid auto-cols-[minmax(10rem,1fr)] grid-flow-col gap-3 overflow-x-auto pb-3', !dragging && 'snap-x')} data-testid="deal-board" onDragOver={(e) => scrollNearEdge(e.clientX)}>
        {cells.map((cell) => {
          const sections = cell.map((column) => (
          <section
            key={column.stage.id}
            aria-label={column.stage.name}
            data-testid="deal-column"
            data-stage-id={column.stage.id}
            className={cn(
              'min-w-0 snap-start rounded-lg bg-muted/40 p-2 [content-visibility:auto] [contain-intrinsic-size:auto_280px_auto_520px] not-supports-[content-visibility:auto]:[contain:layout_style_paint] motion-safe:transition-[background-color,box-shadow] motion-safe:duration-150',
              over?.stageId === column.stage.id && over.beforeDealId === null && 'bg-primary/5 ring-2 ring-inset ring-primary/60',
            )}
            onDragOver={(e) => {
              if (!dragging) return;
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
            <header className="mb-2 flex items-baseline justify-between gap-2 px-1">
              <h2 className="text-sm font-semibold text-foreground">{column.stage.name}</h2>
              <Badge variant="outline" className="tabular-nums">
                {column.count}
              </Badge>
            </header>
            <p className="mb-2 px-1 text-xs text-muted-foreground">
              <MoneyText>{formatMoney(column.total, locale)}</MoneyText>
            </p>
            {column.stage.kind === 'open' && (
              <p className="-mt-1 mb-2 px-1 text-xs text-muted-foreground tabular-nums" data-testid="deal-column-forecast">
                {t('board.columnForecast', { probability: String(column.stage.winProbability), amount: formatMoney(columnForecast(column), locale) })}
              </p>
            )}
            {column.stage.kind !== 'open' && (
              <p className="mb-2 flex flex-wrap items-baseline gap-x-2 px-1 text-xs text-muted-foreground">
                <span>{t('board.lastDays', { days: String(BOARD_CLOSED_DAYS) })}</span>
                {onShowAll && (
                  <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs max-md:min-h-11" aria-label={t('board.showAllLabel', { stage: column.stage.name })} onClick={() => onShowAll(column.stage.kind as 'won' | 'lost')}>
                    {t('board.showAll')}
                  </Button>
                )}
              </p>
            )}
            <ul className="space-y-2">
              {column.cards.map((deal) => (
                <Card
                  key={deal.id}
                  deal={deal}
                  hygiene={hygieneByParty.get(deal.partyId) ?? null}
                  columns={columns}
                  canEdit={canEdit}
                  ownerName={ownerNameOf(members, deal)}
                  dragging={dragging?.id === deal.id}
                  dropBefore={over?.stageId === column.stage.id && over.beforeDealId === deal.id && dragging?.id !== deal.id}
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
            </ul>
            {column.truncated && <p className="mt-2 px-1 text-xs text-muted-foreground">{t('board.truncated')}</p>}
          </section>
          ));
          const first = cell[0]!;
          return first.stage.kind === 'open' ? (
            sections[0]
          ) : (
            <div key={first.stage.id} data-testid="deal-closed-cell" className="min-w-0 snap-start space-y-3">
              {sections}
            </div>
          );
        })}
      </div>
    </div>
  );
}
