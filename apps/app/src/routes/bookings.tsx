// SPDX-License-Identifier: AGPL-3.0-only
// The bookings workspace (#1320, #10658, plan docs/plan/calendar.md step C5): full-bleed Clarify-style workspace with
// inline Bookings / Event-Types tabs (?tab=bookings|event-types), embedded FilterBar (accent-insensitive search,
// upcoming/past & mine/org scope tabs, closed-by-default Popover filter menu), slim scannable rows, and a deep-linkable
// 2-column BookingDetailSheet (?booking=<uuid>). A host (or owner/admin) cancels or moves a booking; times show in the
// viewer's own zone; each row names its hosts.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  defaultBookingEventTypeInput,
  ENGAGE_WAKE_ROWS_MAX,
  type BookingItem,
  type ReviewAskCandidate,
  type ReviewLinkItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { BookingCreateDialog } from '../components/booking-create-dialog.tsx';
import { BookingDetailSheet, type BookingDetailTab } from '../components/booking-detail-sheet.tsx';
import { BookingFeedCard } from '../components/booking-feed.tsx';
import { BookingLinkBlock, BookingSettingsLink, useBookingLink } from '../components/booking-link.tsx';
import { BookingSuggestCard } from '../components/booking-suggest.tsx';
import { GroupSessionsTab } from '../components/group-sessions-tab.tsx';
import { useMe } from '../components/conversation-inbox.tsx';
import { meetingsInstalled } from '../components/linked-meetings.tsx';
import { notesInstalled } from '../components/notes-panel.tsx';
import { ReviewAskButton } from '../components/review-ask-button.tsx';
import { DataTable, Empty, ErrorText, LoadError, ScreenTitle, TableSkeleton } from '../components/ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { visitorTimeZone } from '../lib/booking.ts';
import { useZaloZnsVisible } from '../lib/zns-visibility.ts';
import {
  BOOKING_UUID_RE,
  EMPTY_BOOKING_FILTER,
  countPopoverBookingFilters,
  filterBookings,
  hasActiveBookingFilters,
  withBookingsSearchParams,
  type BookingDealFilter,
  type BookingFilterState,
  type BookingPeriodFilter,
  type BookingReviewFilter,
  type BookingStatusFilter,
  type BookingsWorkspaceTab,
} from '../lib/booking-filter.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { SlotPicker, whenOf } from './booking-page.tsx';
import { EventTypesCard } from './event-types.tsx';

type Period = BookingPeriodFilter;
type Scope = 'mine' | 'org';

const refresh = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.bookings.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.servicePacks.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.today.key() });
};
// How often the list is read again while a booking's Google Meet is pending.
const MEET_POLL_MS = 5_000;
const NO_SHOW_UNDO_WINDOW_MS = 86_400_000;

function syncBookingsUrl(patch: { tab?: BookingsWorkspaceTab; period?: Period; booking?: string | null }): void {
  if (typeof window === 'undefined' || !window.history || typeof window.history.replaceState !== 'function') return;
  try {
    const nextSearch = withBookingsSearchParams(window.location.search, patch);
    window.history.replaceState(window.history.state, '', `${window.location.pathname}${nextSearch}${window.location.hash}`);
  } catch {
    // Ignore history write errors in sandboxed/test environments.
  }
}

function Actions({ booking, slug, zone, when }: { booking: BookingItem; slug: string; zone: string; when: string }) {
  const t = useTranslations('bookings');
  const tCommon = useTranslations('common');
  const [mode, setMode] = useState<'none' | 'cancel' | 'move'>('none');
  const close = () => {
    setMode('none');
    cancel.reset();
    move.reset();
  };
  const done = () => {
    setMode('none');
    void refresh();
  };
  const cancel = useMutation(orpc.crm.bookings.cancel.mutationOptions({ onSuccess: done }));
  const move = useMutation(orpc.crm.bookings.move.mutationOptions({ onSuccess: done }));
  const path = `/api/booking/${encodeURIComponent(slug)}/${encodeURIComponent(booking.eventType.slug)}`;
  const canMove = booking.status === 'confirmed' && booking.eventType.active;
  const canCancel = booking.status === 'confirmed' || (booking.status === 'awaiting_deposit' && booking.deposit?.status !== 'proposed');
  return (
    <>
      <div className="flex flex-wrap gap-1">
        {canMove ? (
          <Button
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => {
              move.reset();
              setMode('move');
            }}
          >
            {t('move')}
          </Button>
        ) : null}
        {canCancel ? (
          <Button
            size="sm"
            variant="outline"
            className={PHONE_TARGET}
            onClick={() => {
              cancel.reset();
              setMode('cancel');
            }}
          >
            {t('cancel')}
          </Button>
        ) : null}
      </div>
      <Dialog open={mode === 'cancel'} onOpenChange={(open) => !open && close()}>
        <DialogContent variant="destructive" closeLabel={tCommon('close')} data-testid="booking-cancel-dialog">
          <DialogHeader>
            <DialogTitle>{t('cancelYes')}</DialogTitle>
            <DialogDescription>{t('cancelConfirm')}</DialogDescription>
          </DialogHeader>
          {cancel.error && <ErrorText>{errorMessage(cancel.error)}</ErrorText>}
          <DialogFooter>
            <Button size="sm" variant="outline" className={PHONE_TARGET} onClick={close}>
              {t('keep')}
            </Button>
            <Button loading={cancel.isPending} size="sm" variant="destructive" className={PHONE_TARGET} onClick={() => cancel.mutate({ bookingId: booking.id })}>
              {t('cancelYes')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Sheet open={mode === 'move'} onOpenChange={(open) => !open && close()}>
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-md" data-testid="booking-move-sheet">
          <SheetHeader>
            <SheetTitle>{t('move')}</SheetTitle>
            <SheetDescription>
              {booking.eventType.title} · {when}
            </SheetDescription>
          </SheetHeader>
          <SheetBody className="space-y-3">
            <p className="text-sm text-foreground">{t('movePick')}</p>
            {mode === 'move' && <SlotPicker path={path} zone={zone} onPick={(s) => !move.isPending && move.mutate({ bookingId: booking.id, startsAt: s.start })} />}
            {move.error && <ErrorText>{errorMessage(move.error)}</ErrorText>}
          </SheetBody>
          <SheetFooter>
            <Button size="sm" variant="ghost" className={PHONE_TARGET} onClick={close}>
              {t('keep')}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </>
  );
}

// Slim scannable booking row (#10658): keeps inline Hủy / Đổi giờ and security verification badges/buttons
// while delegating heavy preparation, deal linking, and notes panels into BookingDetailSheet.
function BookingRow({
  b,
  slug,
  zone,
  locale,
  now,
  nameOf,
  editor,
  znsVisible,
  reviewAsk,
  reviewLinks,
  onOpenDetail,
}: {
  b: BookingItem;
  slug: string;
  zone: string;
  locale: Parameters<typeof whenOf>[2];
  now: number;
  nameOf: (userId: string) => string | null;
  editor: boolean;
  znsVisible: boolean;
  reviewAsk: ReviewAskCandidate | null;
  reviewLinks: readonly ReviewLinkItem[];
  onOpenDetail: (bookingId: string, tab?: BookingDetailTab) => void;
}) {
  const t = useTranslations('bookings');
  const tn = useTranslations('notes');
  const tCommon = useTranslations('common');
  const [rebookOpen, setRebookOpen] = useState(false);
  const [rebookNote, setRebookNote] = useState('');
  const { userId } = useMe();
  const confirmContact = useMutation(orpc.crm.bookings.confirmContact.mutationOptions({ onSuccess: () => void refresh() }));
  const confirmZns = useMutation(orpc.crm.bookings.confirmZnsConsent.mutationOptions({ onSuccess: () => void refresh() }));
  const markNoShow = useMutation(orpc.crm.bookings.markNoShow.mutationOptions({ onSuccess: () => void refresh() }));
  const markAttended = useMutation(
    orpc.crm.bookings.markAttended.mutationOptions({
      onSuccess: (res) => {
        void refresh();
        if (res.attended) {
          toast(res.redeemedPackId ? t('attendedWithPack') : t('attendedSaved'), 'success');
        } else {
          toast(res.undoneLedgerEntryId ? t('attendedUndoneWithPack') : t('attendedUndone'), 'success');
        }
      },
    }),
  );
  const rebookInvite = useMutation(
    orpc.crm.bookings.rebookInvite.mutationOptions({
      onSuccess: () => {
        setRebookOpen(false);
        setRebookNote('');
        void refresh();
      },
    }),
  );
  const when = whenOf({ start: b.startsAt, end: b.endsAt }, zone, locale);
  const name = `${b.eventType.title}, ${when}`;
  const rowLabel = `${b.visitor.name ?? t('erased')}, ${name}`;
  const ended = Date.parse(b.endsAt) <= now;
  const canUndoNoShow = b.status === 'no_show' && b.noShowAt !== null && now - Date.parse(b.noShowAt) <= NO_SHOW_UNDO_WINDOW_MS;
  const canRebookInvite = editor && (b.status === 'no_show' || b.status === 'cancelled') && b.rebookInvitedAt === null && b.eventType.active && b.visitor.email !== null;
  const hosts = b.hostUserIds
    .map(nameOf)
    .filter((n): n is string => n !== null)
    .join(', ');
  return (
    <>
      <TableRow data-testid="booking-row">
        <TableCell className="text-sm font-medium text-foreground">
          <div className="space-y-1">
            <span>{when}</span>
            {b.status === 'confirmed' && b.meeting.state === 'ready' && b.meeting.url && (
              <div>
                <a
                  href={b.meeting.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={cn('text-xs text-link underline-offset-4 hover:underline', PHONE_TARGET)}
                  data-testid="booking-meet-link"
                >
                  {t('meet.join')}
                </a>
              </div>
            )}
            {b.status === 'confirmed' && b.meeting.state === 'pending' && (
              <p className="text-xs text-muted-foreground">{t('meet.pending')}</p>
            )}
            {b.status === 'confirmed' && b.meeting.state === 'failed' && (
              <div>
                <Badge variant="warning" data-testid="booking-meet-failed">
                  {t('meet.failed')}
                </Badge>
              </div>
            )}
          </div>
        </TableCell>
        <TableCell className="text-sm">
          <p className="font-medium text-foreground">{b.eventType.title}</p>
          {hosts && <p className="text-xs text-muted-foreground">{hosts}</p>}
          {b.deal ? (
            <div className="mt-1 flex flex-wrap items-center gap-1">
              <Link
                to="/$slug/deals/$dealId"
                params={{ slug, dealId: b.deal.id }}
                search={{}}
                className={cn('text-xs text-link underline-offset-4 hover:underline', PHONE_TARGET)}
                data-testid="booking-row-deal-link"
              >
                {b.deal.title}
              </Link>
              <Badge variant="outline">{b.deal.stage}</Badge>
            </div>
          ) : b.dealSuggestions.length > 0 && editor ? (
            <div className="mt-1">
              <Badge variant="proposal" data-testid="booking-row-deal-suggested">
                {t('detail.dealSuggestedBadge', { count: b.dealSuggestions.length })}
              </Badge>
            </div>
          ) : null}
        </TableCell>
        <TableCell className="text-sm">
          <button
            type="button"
            onClick={() => onOpenDetail(b.id, 'prep')}
            aria-label={t('detail.openOf', { name: rowLabel })}
            className={cn(
              'rounded-sm text-left font-medium text-foreground outline-none hover:underline focus-visible:ring-3 focus-visible:ring-ring/50',
              PHONE_TARGET,
            )}
            data-testid="booking-row-open"
          >
            {b.visitor.name ?? t('erased')}
          </button>
          {b.visitor.email && <p className="break-all text-xs text-muted-foreground">{b.visitor.email}</p>}
          {b.visitor.phone && <p className="text-xs text-muted-foreground">{b.visitor.phone}</p>}
          {b.partyId && b.partyUnverified && (
            <div className="mt-2 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge variant="warning" data-testid="booking-contact-unverified">
                  {t('contactUnverified')}
                </Badge>
                {editor && b.status === 'confirmed' && (
                  <Button
                    size="sm"
                    variant="outline"
                    className={PHONE_TARGET}
                    loading={confirmContact.isPending}
                    onClick={() => confirmContact.mutate({ bookingId: b.id })}
                    aria-label={t('confirmContactOf', { name: rowLabel })}
                    data-testid="booking-confirm-contact"
                  >
                    {t('confirmContact')}
                  </Button>
                )}
              </div>
              <p className="text-xs text-muted-foreground" data-testid="booking-contact-unverified-hint">
                {t('contactUnverifiedHint')}
              </p>
              {confirmContact.error && <ErrorText>{errorMessage(confirmContact.error)}</ErrorText>}
            </div>
          )}
          {znsVisible && b.status === 'confirmed' && b.visitor.phone && b.znsConsent.recorded && (
            <div className="mt-2 space-y-1">
              <div className="flex flex-wrap items-center gap-1.5">
                {b.znsConsent.proven ? (
                  <Badge variant="success" data-testid="booking-zns-proven">
                    {t('znsProven')}
                  </Badge>
                ) : (
                  <>
                    <Badge variant="warning" data-testid="booking-zns-unproven">
                      {t('znsUnproven')}
                    </Badge>
                    {editor && (
                      <Button
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        loading={confirmZns.isPending}
                        onClick={() => confirmZns.mutate({ bookingId: b.id })}
                        aria-label={t('confirmZnsOf', { name: rowLabel })}
                        data-testid="booking-confirm-zns"
                      >
                        {t('confirmZns')}
                      </Button>
                    )}
                  </>
                )}
              </div>
              {confirmZns.error && <ErrorText>{errorMessage(confirmZns.error)}</ErrorText>}
            </div>
          )}
        </TableCell>
        <TableCell>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge
              variant={
                b.status === 'confirmed'
                  ? 'success'
                  : b.status === 'no_show' || b.status === 'awaiting_deposit'
                    ? 'warning'
                    : 'outline'
              }
              data-testid={
                b.status === 'no_show'
                  ? 'booking-status-no-show'
                  : b.status === 'awaiting_deposit'
                    ? 'booking-status-awaiting-deposit'
                    : b.status === 'deposit_expired'
                      ? 'booking-status-deposit-expired'
                      : undefined
              }
            >
              {t(
                `status.${
                  b.status === 'confirmed'
                    ? 'confirmed'
                    : b.status === 'no_show'
                      ? 'no_show'
                      : b.status === 'awaiting_deposit'
                        ? 'awaiting_deposit'
                        : b.status === 'deposit_expired'
                          ? 'deposit_expired'
                          : 'cancelled'
                }`,
              )}
            </Badge>
            {b.deposit && b.deposit.status !== 'none' && (
              <Badge
                variant={
                  b.deposit.status === 'paid'
                    ? 'success'
                    : b.deposit.status === 'proposed' || b.deposit.status === 'late_received'
                      ? 'warning'
                      : 'outline'
                }
                data-testid="booking-row-deposit-badge"
              >
                {t(`deposit.status.${b.deposit.status}`)}
              </Badge>
            )}
            {b.rebookInvitedAt !== null && (
              <Badge variant="outline" data-testid="booking-rebook-invited">
                {t('rebookInvited')}
              </Badge>
            )}
            {Boolean(b.attendedAt) && (
              <Badge variant="success" data-testid="booking-attended-badge">
                {b.redeemedPackId ? t('attendedPackDeducted') : t('attendedBadge')}
              </Badge>
            )}
          </div>
          {b.deposit?.paymentCode && (
            <p className="mt-1 font-mono text-xs text-muted-foreground" data-testid="booking-row-deposit-code">
              {b.deposit.paymentCode}
            </p>
          )}
        </TableCell>
        <TableCell>
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-start gap-1">
              <Button
                size="sm"
                variant="outline"
                className={PHONE_TARGET}
                onClick={() => onOpenDetail(b.id, 'prep')}
                aria-label={t('detail.openOf', { name: rowLabel })}
                data-testid="booking-detail-open"
              >
                {t('detail.open')}
              </Button>
              {(b.status === 'confirmed' || b.status === 'awaiting_deposit') && !b.attendedAt && Date.parse(b.startsAt) > now && (
                <Actions booking={b} slug={slug} zone={zone} when={when} />
              )}
              {editor && b.status === 'confirmed' && !b.attendedAt && (
                <Button
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  loading={markAttended.isPending}
                  onClick={() => markAttended.mutate({ bookingId: b.id, attended: true })}
                  aria-label={t('markAttendedOf', { name: rowLabel })}
                  data-testid="booking-mark-attended"
                >
                  {t('markAttended')}
                </Button>
              )}
              {editor && b.status === 'confirmed' && Boolean(b.attendedAt) && (
                <Button
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  loading={markAttended.isPending}
                  onClick={() => markAttended.mutate({ bookingId: b.id, attended: false })}
                  aria-label={t('undoAttendedOf', { name: rowLabel })}
                  data-testid="booking-undo-attended"
                >
                  {t('undoAttended')}
                </Button>
              )}
              {editor && b.status === 'confirmed' && !b.attendedAt && ended && (
                <Button
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  loading={markNoShow.isPending}
                  onClick={() => markNoShow.mutate({ bookingId: b.id, noShow: true })}
                  aria-label={t('markNoShowOf', { name: rowLabel })}
                  data-testid="booking-mark-no-show"
                >
                  {t('markNoShow')}
                </Button>
              )}
              {editor && canUndoNoShow && (
                <Button
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  loading={markNoShow.isPending}
                  onClick={() => markNoShow.mutate({ bookingId: b.id, noShow: false })}
                  aria-label={t('undoNoShowOf', { name: rowLabel })}
                  data-testid="booking-undo-no-show"
                >
                  {t('undoNoShow')}
                </Button>
              )}
              {canRebookInvite && (
                <Button
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => {
                    rebookInvite.reset();
                    setRebookNote('');
                    setRebookOpen(true);
                  }}
                  aria-label={t('rebookInviteOf', { name: rowLabel })}
                  data-testid="booking-rebook-invite"
                >
                  {t('rebookInvite')}
                </Button>
              )}
              {editor && b.status === 'confirmed' && reviewAsk && reviewLinks.length > 0 && (
                <ReviewAskButton
                  slug={slug}
                  conversationId={reviewAsk.conversationId}
                  reviewLinks={reviewLinks}
                  draftForUrl={(url) => t('reviewAskDraft', { url })}
                  label={t('reviewAsk')}
                  ariaLabel={t('reviewAskOf', { name: rowLabel })}
                  locationLabel={t('reviewAskLocation')}
                  handoffError={t('reviewAskHandoffError')}
                  testId="booking-review-ask"
                />
              )}
              {/* "Ghi lại cuộc họp này" (L1, #2587): opens the new-meeting screen prefilled and linked to this booking's contact and calendar event. */}
              {meetingsInstalled() && b.status === 'confirmed' && b.hostUserId === userId && (
                <Link
                  to="/$slug/meetings/record"
                  params={{ slug }}
                  search={{
                    title: [b.eventType.title, b.visitor.name].filter(Boolean).join(' - '),
                    calendarEventId: b.calendarEventId,
                    ...(b.partyId && !b.partyUnverified ? { partyId: b.partyId } : {}),
                  }}
                  className={cn(buttonVariants({ size: 'sm', variant: 'outline' }), PHONE_TARGET)}
                  data-testid="booking-record-meeting"
                >
                  {t('recordMeeting')}
                </Link>
              )}
              {notesInstalled() && (
                <Button
                  size="sm"
                  variant="ghost"
                  className={PHONE_TARGET}
                  onClick={() => onOpenDetail(b.id, 'notes')}
                  aria-label={tn('panel.toggleOf', { name })}
                  data-testid="booking-notes-open"
                >
                  {tn('panel.title')}
                </Button>
              )}
            </div>
            {markNoShow.error && <ErrorText>{errorMessage(markNoShow.error)}</ErrorText>}
            {markAttended.error && <ErrorText>{errorMessage(markAttended.error)}</ErrorText>}
          </div>
        </TableCell>
      </TableRow>
      <Dialog open={rebookOpen} onOpenChange={(open) => !open && setRebookOpen(false)}>
        <DialogContent closeLabel={tCommon('close')} data-testid="booking-rebook-dialog">
          <DialogHeader>
            <DialogTitle>{t('rebookInviteTitle')}</DialogTitle>
            <DialogDescription>{t('rebookInviteDesc', { title: b.eventType.title })}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label htmlFor={`rebook-note-${b.id}`}>{t('rebookInviteNote')}</Label>
            <Textarea
              id={`rebook-note-${b.id}`}
              value={rebookNote}
              onChange={(event) => setRebookNote(event.target.value)}
              maxLength={500}
              rows={3}
              placeholder={t('rebookInviteNotePlaceholder')}
              data-testid="booking-rebook-note"
            />
          </div>
          {rebookInvite.error && <ErrorText>{errorMessage(rebookInvite.error)}</ErrorText>}
          <DialogFooter>
            <Button size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setRebookOpen(false)}>
              {tCommon('cancel')}
            </Button>
            <Button
              size="sm"
              className={PHONE_TARGET}
              loading={rebookInvite.isPending}
              onClick={() => rebookInvite.mutate({ bookingId: b.id, ...(rebookNote.trim() ? { note: rebookNote.trim() } : {}) })}
              data-testid="booking-rebook-send"
            >
              {t('rebookInviteSend')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function BookingsPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const search = useSearch({ strict: false }) as { period?: Period; tab?: BookingsWorkspaceTab; booking?: string };
  const t = useTranslations('bookings');
  const tCommon = useTranslations('common');
  const { locale } = useLocaleSetting();
  const [zone] = useState(visitorTimeZone);
  const [activeTab, setActiveTab] = useState<BookingsWorkspaceTab>(
    search.tab === 'event-types'
      ? 'event-types'
      : search.tab === 'group-sessions'
        ? 'group-sessions'
        : 'bookings',
  );
  const [period, setPeriod] = useState<Period>(search.period === 'past' ? 'past' : 'upcoming');
  const [selectedBookingId, setSelectedBookingId] = useState<string | null>(() =>
    typeof search.booking === 'string' && BOOKING_UUID_RE.test(search.booking) ? search.booking.toLowerCase() : null,
  );
  const [detailTab, setDetailTab] = useState<BookingDetailTab>('prep');

  const prevSearchRef = useRef({ period: search.period, tab: search.tab, booking: search.booking });
  useEffect(() => {
    const prev = prevSearchRef.current;
    if (search.period !== prev.period) {
      setPeriod(search.period === 'past' ? 'past' : 'upcoming');
    }
    if (search.tab !== prev.tab) {
      setActiveTab(
        search.tab === 'event-types'
          ? 'event-types'
          : search.tab === 'group-sessions'
            ? 'group-sessions'
            : 'bookings',
      );
    }
    if (search.booking !== prev.booking) {
      setSelectedBookingId(
        typeof search.booking === 'string' && BOOKING_UUID_RE.test(search.booking) ? search.booking.toLowerCase() : null,
      );
    }
    prevSearchRef.current = { period: search.period, tab: search.tab, booking: search.booking };
  }, [search.period, search.tab, search.booking]);

  const [scope, setScope] = useState<Scope>('mine');
  const [filter, setFilter] = useState<BookingFilterState>(EMPTY_BOOKING_FILTER);
  const [filterOpen, setFilterOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [suggestOpen, setSuggestOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);

  const { userId } = useMe();
  const org = useQuery(orpc.org.get.queryOptions());
  const znsVisible = useZaloZnsVisible({ localizationPack: org.data?.localizationPack });
  const manager = org.data?.role === 'owner' || org.data?.role === 'admin';
  const bookings = useQuery({
    ...orpc.crm.bookings.list.queryOptions({ input: { scope: manager ? scope : 'mine', period, withSuggestions: true } }),
    enabled: org.data !== undefined && (activeTab === 'bookings' || selectedBookingId !== null),
    // A Google Meet that is still being made (C7, #1375) settles within minutes and sends no stream hint: while a listed booking waits for it, the list is read again.
    // A cancelled booking never settles, so only confirmed ones keep the poll going.
    refetchInterval: (query) => (query.state.data?.some((b) => b.status === 'confirmed' && b.meeting.state === 'pending') ? MEET_POLL_MS : false),
  });
  const now = Date.now();
  const names = useMemo(() => new Map((org.data?.members ?? []).map((m) => [m.userId, m.displayName ?? m.email])), [org.data?.members]);
  const nameOf = (id: string) => names.get(id) ?? null;
  // A viewer changes no bookings and no event types: no link, no settings.
  const editor = org.data !== undefined && org.data.role !== 'viewer';
  const reviewBookingIds = (bookings.data ?? []).filter((b) => b.status === 'confirmed').map((b) => b.id).slice(0, ENGAGE_WAKE_ROWS_MAX);
  const reviewAsks = useQuery({
    ...orpc.crm.reviewAsks.list.queryOptions({ input: { source: 'booking', sourceIds: reviewBookingIds } }),
    enabled: period === 'past' && editor && reviewBookingIds.length > 0,
    retry: false,
  });
  const reviewAskByBookingId = new Map((reviewAsks.data?.items ?? []).filter((r) => r.source === 'booking').map((r) => [r.sourceId, r] as const));
  const reviewLinks = reviewAsks.data?.reviewLinks ?? [];
  const link = useBookingLink(slug, editor);
  const quickCreate = useMutation(
    orpc.crm.eventTypes.create.mutationOptions({
      onSuccess: async (created) => {
        link.pick(created.id);
        await queryClient.invalidateQueries({ queryKey: orpc.crm.eventTypes.list.key() });
        toast(t('emptyNoType.quickCreated'), 'success');
      },
    }),
  );
  const createDefaultType = () => {
    if (!userId || !org.data || quickCreate.isPending) return;
    quickCreate.mutate(
      defaultBookingEventTypeInput({
        orgName: org.data.name ?? slug,
        orgSlug: slug,
        hostUserId: userId,
        existingSlugs: link.allSlugs,
      }),
    );
  };
  // Owners and admins can create bookings for any active event type; members only for active types they host.
  const selectableTypes = manager ? link.types : link.types.filter((e) => e.hostUserId === userId);
  const settingsLink = cn('text-link underline-offset-4 hover:underline', PHONE_TARGET);

  const eventTypeOptions = useMemo(() => {
    const byId = new Map<string, string>();
    for (const et of link.types) byId.set(et.id, et.title);
    for (const item of bookings.data ?? []) {
      if (!byId.has(item.eventType.id)) byId.set(item.eventType.id, item.eventType.title);
    }
    return [...byId.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [link.types, bookings.data]);

  useEffect(() => {
    if (!filter.eventTypeId || !bookings.isSuccess) return;
    if (!eventTypeOptions.some(([id]) => id === filter.eventTypeId)) {
      setFilter((prev) => (prev.eventTypeId === filter.eventTypeId ? { ...prev, eventTypeId: '' } : prev));
    }
  }, [filter.eventTypeId, bookings.isSuccess, eventTypeOptions]);

  const popoverFilterCount = countPopoverBookingFilters(filter);
  const activeFilters = hasActiveBookingFilters(filter);
  const filteredBookings = useMemo(
    () => filterBookings(bookings.data ?? [], filter, nameOf, { znsVisible }),
    [bookings.data, filter, names, znsVisible],
  );
  const selectedBooking = useMemo(
    () => (selectedBookingId ? ((bookings.data ?? []).find((b) => b.id === selectedBookingId) ?? null) : null),
    [bookings.data, selectedBookingId],
  );

  const handleTabChange = (next: string) => {
    const tabValue: BookingsWorkspaceTab =
      next === 'event-types' ? 'event-types' : next === 'group-sessions' ? 'group-sessions' : 'bookings';
    setActiveTab(tabValue);
    syncBookingsUrl({ tab: tabValue });
  };

  const handlePeriodChange = (next: Period) => {
    setPeriod(next);
    syncBookingsUrl({ period: next });
  };

  const openBookingDetail = (bookingId: string, nextTab: BookingDetailTab = 'prep') => {
    setDetailTab(nextTab);
    setSelectedBookingId(bookingId);
    syncBookingsUrl({ booking: bookingId });
  };

  const closeBookingDetail = () => {
    setSelectedBookingId(null);
    syncBookingsUrl({ booking: null });
  };

  return (
    <div className="px-4 py-3 md:px-6" data-testid="bookings-workspace">
      <ScreenTitle name={t('title')} />
      <Tabs value={activeTab} onValueChange={handleTabChange}>
        <header className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-3">
            <h1 className="text-xl font-semibold tracking-tight text-foreground">{t('title')}</h1>
            <TabsList aria-label={t('workspace.tabsLabel')} className="scroll-fade-x max-w-full justify-start overflow-x-auto">
              <TabsTrigger value="bookings" className={PHONE_TARGET} data-testid="bookings-tab-bookings">
                {t('workspace.tabBookings')}
              </TabsTrigger>
              <TabsTrigger value="group-sessions" className={PHONE_TARGET} data-testid="bookings-tab-group-sessions">
                {t('workspace.tabGroupSessions')}
              </TabsTrigger>
              <TabsTrigger value="event-types" className={PHONE_TARGET} data-testid="bookings-tab-event-types">
                {t('workspace.tabEventTypes')}
              </TabsTrigger>
            </TabsList>
          </div>
          {editor && (
            <div className="flex max-w-full flex-wrap items-center gap-2">
              <Button size="sm" className={PHONE_TARGET} onClick={() => setCreateOpen(true)} data-testid="booking-create-open">
                {t('create.open')}
              </Button>
              <Button size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setSuggestOpen(true)} data-testid="booking-suggest-open">
                {t('suggest.openShort')}
              </Button>
              <Button size="sm" variant="outline" className={PHONE_TARGET} onClick={() => setShareOpen(true)} data-testid="booking-share-open">
                {t('shareOpen')}
              </Button>
              <BookingSettingsLink slug={slug} className={cn(buttonVariants({ size: 'sm', variant: 'outline' }), PHONE_TARGET)}>
                {t('settingsLink')}
              </BookingSettingsLink>
            </div>
          )}
        </header>

        {editor && createOpen && (
          <BookingCreateDialog
            slug={slug}
            zone={zone}
            eventTypes={selectableTypes}
            typesLoaded={link.loaded}
            manager={manager}
            onClose={() => setCreateOpen(false)}
          />
        )}

        {editor && (
          <Sheet open={suggestOpen} onOpenChange={setSuggestOpen}>
            <SheetContent closeLabel={tCommon('close')} className="sm:max-w-lg" data-testid="booking-suggest-sheet">
              <SheetHeader>
                <SheetTitle>{t('suggest.title')}</SheetTitle>
                <SheetDescription>{t('suggest.sheetDesc')}</SheetDescription>
              </SheetHeader>
              <SheetBody>
                {suggestOpen && <BookingSuggestCard slug={slug} startOpen onClose={() => setSuggestOpen(false)} />}
              </SheetBody>
            </SheetContent>
          </Sheet>
        )}

        {editor && (
          <Sheet open={shareOpen} onOpenChange={setShareOpen}>
            <SheetContent closeLabel={tCommon('close')} className="sm:max-w-lg" data-testid="booking-share-sheet">
              <SheetHeader>
                <SheetTitle>{t('shareTitle')}</SheetTitle>
                <SheetDescription>{t('shareHint')}</SheetDescription>
              </SheetHeader>
              <SheetBody className="space-y-5">
                {link.chosen ? (
                  <div className="space-y-2">
                    <div>
                      <h2 className="text-sm font-medium text-foreground">{t('link.title')}</h2>
                      <p className="text-xs text-subtle-foreground">{t('link.hint')}</p>
                    </div>
                    <BookingLinkBlock link={link} />
                  </div>
                ) : link.loaded ? (
                  <div className="space-y-3">
                    <div className="space-y-1">
                      <p className="text-sm font-medium text-foreground">{t('emptyNoType.title')}</p>
                      <p className="text-xs text-subtle-foreground">{t('emptyNoType.hint')}</p>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        className="min-h-11"
                        loading={quickCreate.isPending}
                        disabled={!userId || !org.data || quickCreate.isPending}
                        onClick={createDefaultType}
                        data-testid="booking-share-quick-create"
                      >
                        {quickCreate.isPending ? t('emptyNoType.quickCreating') : t('emptyNoType.quickCreate')}
                      </Button>
                      <BookingSettingsLink slug={slug} anchor="eventTypes" className={cn(buttonVariants({ size: 'sm', variant: 'outline' }), 'min-h-11')}>
                        {t('emptyNoType.action')}
                      </BookingSettingsLink>
                    </div>
                    {quickCreate.error && <ErrorText>{errorMessage(quickCreate.error)}</ErrorText>}
                  </div>
                ) : null}
                <div className={cn(link.loaded && 'border-t border-border pt-4')}>{shareOpen && <BookingFeedCard />}</div>
              </SheetBody>
            </SheetContent>
          </Sheet>
        )}

        <TabsContent value="bookings">
          <FilterBar
            variant="embedded"
            className="mb-4 rounded-xl border border-border"
            role="search"
            aria-label={t('filters.label')}
            hasActiveFilters={activeFilters}
            onClearAll={() => setFilter(EMPTY_BOOKING_FILTER)}
            clearLabel={t('filters.clear')}
            search={
              <div className="w-full basis-full sm:w-auto sm:basis-auto sm:min-w-56 sm:flex-1 sm:max-w-xs">
                <Input
                  id="booking-search"
                  type="search"
                  aria-label={t('filters.search')}
                  placeholder={t('filters.searchPlaceholder')}
                  maxLength={100}
                  value={filter.search}
                  onChange={(e) => setFilter((prev) => ({ ...prev, search: e.target.value }))}
                  data-testid="booking-search-input"
                />
              </div>
            }
            filters={
              <div className="flex w-full max-w-full flex-wrap items-center gap-2 sm:w-auto sm:flex-1">
                <Tabs value={period} onValueChange={(value) => handlePeriodChange(value as Period)}>
                  <TabsList>
                    <TabsTrigger value="upcoming" className={cn(PHONE_TARGET, 'max-md:min-w-11')}>
                      {t('upcoming')}
                    </TabsTrigger>
                    <TabsTrigger value="past" className={cn(PHONE_TARGET, 'max-md:min-w-11')}>
                      {t('past')}
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
                {manager && (
                  <Tabs value={scope} onValueChange={(value) => setScope(value as Scope)}>
                    <TabsList>
                      <TabsTrigger value="mine" className={cn(PHONE_TARGET, 'max-md:min-w-11')}>
                        {t('mine')}
                      </TabsTrigger>
                      <TabsTrigger value="org" className={cn(PHONE_TARGET, 'max-md:min-w-11')}>
                        {t('org')}
                      </TabsTrigger>
                    </TabsList>
                  </Tabs>
                )}
                <Popover open={filterOpen} onOpenChange={setFilterOpen}>
                  <PopoverTrigger
                    data-testid="booking-filter-button"
                    aria-label={popoverFilterCount > 0 ? t('filters.buttonCount', { count: String(popoverFilterCount) }) : t('filters.button')}
                    render={<Button type="button" variant="outline" size="sm" className={cn('shrink-0 max-md:min-w-11', PHONE_TARGET)} />}
                  >
                    <ProjectIcon name="filters" className="size-3.5 shrink-0" />
                    {t('filters.button')}
                    {popoverFilterCount > 0 && (
                      <Badge variant="secondary" className="ml-1 tabular-nums" data-testid="booking-filter-count">
                        {popoverFilterCount}
                      </Badge>
                    )}
                  </PopoverTrigger>
                  <PopoverContent data-testid="booking-filter-popover">
                    <PopoverTitle>{t('filters.button')}</PopoverTitle>
                    {filterOpen && (
                      <div className="mt-3 flex flex-col gap-3">
                        <div className="flex flex-col gap-1">
                          <Label htmlFor="booking-filter-status" className="text-xs text-subtle-foreground">
                            {t('filters.status')}
                          </Label>
                          <NativeSelect
                            id="booking-filter-status"
                            size="sm"
                            className="w-full"
                            value={filter.status}
                            onChange={(e) => setFilter((prev) => ({ ...prev, status: e.target.value as BookingStatusFilter }))}
                            data-testid="booking-filter-status"
                          >
                            <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
                            <NativeSelectOption value="awaiting_deposit">{t('status.awaiting_deposit')}</NativeSelectOption>
                            <NativeSelectOption value="confirmed">{t('status.confirmed')}</NativeSelectOption>
                            <NativeSelectOption value="cancelled">{t('status.cancelled')}</NativeSelectOption>
                            <NativeSelectOption value="no_show">{t('status.no_show')}</NativeSelectOption>
                            <NativeSelectOption value="deposit_expired">{t('status.deposit_expired')}</NativeSelectOption>
                          </NativeSelect>
                        </div>

                        <div className="flex flex-col gap-1">
                          <Label htmlFor="booking-filter-event-type" className="text-xs text-subtle-foreground">
                            {t('filters.eventType')}
                          </Label>
                          <NativeSelect
                            id="booking-filter-event-type"
                            size="sm"
                            className="w-full"
                            value={filter.eventTypeId}
                            onChange={(e) => setFilter((prev) => ({ ...prev, eventTypeId: e.target.value }))}
                            data-testid="booking-filter-event-type"
                          >
                            <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
                            {eventTypeOptions.map(([id, title]) => (
                              <NativeSelectOption key={id} value={id}>
                                {title}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </div>

                        <div className="flex flex-col gap-1">
                          <Label htmlFor="booking-filter-deal" className="text-xs text-subtle-foreground">
                            {t('filters.deal')}
                          </Label>
                          <NativeSelect
                            id="booking-filter-deal"
                            size="sm"
                            className="w-full"
                            value={filter.deal}
                            onChange={(e) => setFilter((prev) => ({ ...prev, deal: e.target.value as BookingDealFilter }))}
                            data-testid="booking-filter-deal"
                          >
                            <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
                            <NativeSelectOption value="linked">{t('filters.dealLinked')}</NativeSelectOption>
                            <NativeSelectOption value="suggested">{t('filters.dealSuggested')}</NativeSelectOption>
                            <NativeSelectOption value="unlinked">{t('filters.dealUnlinked')}</NativeSelectOption>
                          </NativeSelect>
                        </div>

                        <div className="flex flex-col gap-1">
                          <Label htmlFor="booking-filter-review" className="text-xs text-subtle-foreground">
                            {t('filters.review')}
                          </Label>
                          <NativeSelect
                            id="booking-filter-review"
                            size="sm"
                            className="w-full"
                            value={filter.review}
                            onChange={(e) => setFilter((prev) => ({ ...prev, review: e.target.value as BookingReviewFilter }))}
                            data-testid="booking-filter-review"
                          >
                            <NativeSelectOption value="">{t('filters.any')}</NativeSelectOption>
                            <NativeSelectOption value="needs_review">
                              {znsVisible ? t('filters.reviewNeeds') : t('filters.reviewNeedsContact')}
                            </NativeSelectOption>
                          </NativeSelect>
                        </div>

                        {popoverFilterCount > 0 && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className={PHONE_TARGET}
                            onClick={() => setFilter((prev) => ({ ...EMPTY_BOOKING_FILTER, search: prev.search }))}
                            data-testid="booking-filter-popover-reset"
                          >
                            {t('filters.clearPopover')}
                          </Button>
                        )}
                      </div>
                    )}
                  </PopoverContent>
                </Popover>
                <p
                  className="w-full basis-full pt-1 text-xs text-muted-foreground sm:ml-auto sm:w-auto sm:basis-auto sm:pt-0"
                  data-testid="booking-timezone-note"
                >
                  {t('zone', { zone })}
                </p>
              </div>
            }
          />

          {org.error || bookings.error ? (
            <LoadError
              error={org.error ?? bookings.error}
              refetch={() => Promise.all([org.error ? org.refetch() : Promise.resolve(), bookings.error ? bookings.refetch() : Promise.resolve()])}
              isFetching={org.isFetching || bookings.isFetching}
            />
          ) : !bookings.data ? (
            <TableSkeleton columns={5} />
          ) : bookings.data.length === 0 ? (
            editor && period === 'upcoming' && link.loaded ? (
              link.chosen ? (
                <Empty
                  title={t('emptyLink.title')}
                  hint={t('emptyLink.hint')}
                  action={
                    <div className="flex w-full max-w-xl flex-col items-center gap-3">
                      <BookingLinkBlock link={link} />
                      <BookingSettingsLink slug={slug} className={settingsLink}>
                        {t('emptyLink.settings')}
                      </BookingSettingsLink>
                    </div>
                  }
                />
              ) : (
                <Empty
                  title={t('emptyNoType.title')}
                  hint={t('emptyNoType.hint')}
                  action={
                    <div className="flex flex-col items-center gap-2">
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          className="min-h-11"
                          loading={quickCreate.isPending}
                          disabled={!userId || !org.data || quickCreate.isPending}
                          onClick={createDefaultType}
                          data-testid="booking-quick-create"
                        >
                          {quickCreate.isPending ? t('emptyNoType.quickCreating') : t('emptyNoType.quickCreate')}
                        </Button>
                        <BookingSettingsLink slug={slug} anchor="eventTypes" className={cn(buttonVariants({ size: 'sm', variant: 'outline' }), 'min-h-11')}>
                          {t('emptyNoType.action')}
                        </BookingSettingsLink>
                      </div>
                      {quickCreate.error && <ErrorText>{errorMessage(quickCreate.error)}</ErrorText>}
                    </div>
                  }
                />
              )
            ) : (
              <Empty title={t(period === 'upcoming' ? 'emptyUpcoming' : 'emptyPast')} />
            )
          ) : filteredBookings.length === 0 ? (
            <Empty
              title={t('filters.emptyTitle')}
              hint={t('filters.emptyHint')}
              action={
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className={PHONE_TARGET}
                  onClick={() => setFilter(EMPTY_BOOKING_FILTER)}
                  data-testid="booking-filter-empty-clear"
                >
                  {t('filters.clear')}
                </Button>
              }
            />
          ) : (
            <DataTable stacked head={[t('colWhen'), t('colType'), t('colVisitor'), t('colStatus'), '']}>
              {filteredBookings.map((b) => (
                <BookingRow
                  key={b.id}
                  b={b}
                  slug={slug}
                  zone={zone}
                  locale={locale}
                  now={now}
                  nameOf={nameOf}
                  editor={editor}
                  znsVisible={znsVisible}
                  reviewAsk={reviewAskByBookingId.get(b.id) ?? null}
                  reviewLinks={reviewLinks}
                  onOpenDetail={openBookingDetail}
                />
              ))}
            </DataTable>
          )}
        </TabsContent>

        <TabsContent value="group-sessions">
          {activeTab === 'group-sessions' ? (
            <GroupSessionsTab
              eventTypes={link.types}
              zone={zone}
              editor={editor}
              manager={manager}
              currentUserId={userId ?? null}
              onOpenEventTypes={() => handleTabChange('event-types')}
            />
          ) : null}
        </TabsContent>

        <TabsContent value="event-types">
          {activeTab === 'event-types' ? (
            org.error ? (
              <LoadError error={org.error} refetch={org.refetch} isFetching={org.isFetching} />
            ) : !org.data || !userId ? (
              <TableSkeleton columns={4} />
            ) : (
              <EventTypesCard
                key={`event-types:${slug}`}
                variant="workspace"
                slug={slug}
                orgName={org.data.name}
                members={org.data.members}
                me={userId}
                role={org.data.role}
              />
            )
          ) : null}
        </TabsContent>
      </Tabs>

      {selectedBookingId !== null && (
        <BookingDetailSheet
          key={selectedBookingId}
          open={selectedBookingId !== null}
          booking={selectedBooking}
          loading={!org.error && !bookings.error && (org.isPending || bookings.isPending)}
          error={org.error ?? bookings.error}
          slug={slug}
          zone={zone}
          userId={userId}
          editor={editor}
          znsVisible={znsVisible}
          nameOf={nameOf}
          initialTab={detailTab}
          onClose={closeBookingDetail}
        />
      )}
    </div>
  );
}
