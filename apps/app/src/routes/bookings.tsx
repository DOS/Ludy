// The bookings screen (#1320, plan docs/plan/calendar.md step C5): the bookings of the public booking page, upcoming and
// past. A member sees those of the event types they host or that are on their calendar (a team type's, #1373); owners
// and admins may see the whole org's. A host (or an owner or admin) cancels a booking, or moves it to another free slot
// of its type; the visitor is mailed with a new link. Times show in the viewer's own zone; each row names its hosts.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import { defaultBookingEventTypeInput, ENGAGE_WAKE_ROWS_MAX, type BookingItem, type ReviewAskCandidate, type ReviewLinkItem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Label } from '@ludy/ui/components/label';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { BookingCreateDialog } from '../components/booking-create-dialog.tsx';
import { BookingDeal } from '../components/booking-deal.tsx';
import { BookingPrepCard } from '../components/booking-prep.tsx';
import { BookingFeedCard } from '../components/booking-feed.tsx';
import { BookingLinkBlock, BookingSettingsLink, useBookingLink } from '../components/booking-link.tsx';
import { useMe } from '../components/conversation-inbox.tsx';
import { meetingsInstalled } from '../components/linked-meetings.tsx';
import { BookingSuggestCard } from '../components/booking-suggest.tsx';
import { ContactMeetingFacts } from '../components/contact-meeting-facts.tsx';
import { RecordNotesPanel, notesInstalled } from '../components/notes-panel.tsx';
import { DataTable, Empty, ErrorText, LoadError, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { visitorTimeZone } from '../lib/booking.ts';
import { toast } from '../lib/toast.ts';
import { ReviewAskButton } from '../components/review-ask-button.tsx';
import { SlotPicker, whenOf } from './booking-page.tsx';

type Period = 'upcoming' | 'past';
type Scope = 'mine' | 'org';

const refresh = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.bookings.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.today.key() });
};
// How often the list is read again while a booking's Google Meet is pending.
const MEET_POLL_MS = 5_000;
const NO_SHOW_UNDO_WINDOW_MS = 86_400_000;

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
  return (
    <>
      <div className="flex flex-wrap gap-1">
        {booking.eventType.active ? (
          <Button
            size="sm"
            variant="outline"
            className="max-md:min-h-11"
            onClick={() => {
              move.reset();
              setMode('move');
            }}
          >
            {t('move')}
          </Button>
        ) : null}
        <Button
          size="sm"
          variant="outline"
          className="max-md:min-h-11"
          onClick={() => {
            cancel.reset();
            setMode('cancel');
          }}
        >
          {t('cancel')}
        </Button>
      </div>
      <Dialog open={mode === 'cancel'} onOpenChange={(open) => !open && close()}>
        <DialogContent variant="destructive" closeLabel={tCommon('close')} data-testid="booking-cancel-dialog">
          <DialogHeader>
            <DialogTitle>{t('cancelYes')}</DialogTitle>
            <DialogDescription>{t('cancelConfirm')}</DialogDescription>
          </DialogHeader>
          {cancel.error && <ErrorText>{errorMessage(cancel.error)}</ErrorText>}
          <DialogFooter>
            <Button size="sm" variant="outline" className="max-md:min-h-11" onClick={close}>
              {t('keep')}
            </Button>
            <Button loading={cancel.isPending} size="sm" variant="destructive" className="max-md:min-h-11" onClick={() => cancel.mutate({ bookingId: booking.id })}>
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
            <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={close}>
              {t('keep')}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </>
  );
}

// A booking's row and its notes sheet (#1672, #7075): notes open in a right-side Sheet instead of expanding inline.
function BookingRow({
  b,
  slug,
  zone,
  locale,
  now,
  nameOf,
  editor,
  reviewAsk,
  reviewLinks,
}: {
  b: BookingItem;
  slug: string;
  zone: string;
  locale: Parameters<typeof whenOf>[2];
  now: number;
  nameOf: (userId: string) => string | null;
  editor: boolean;
  reviewAsk: ReviewAskCandidate | null;
  reviewLinks: readonly ReviewLinkItem[];
}) {
  const t = useTranslations('bookings');
  const tn = useTranslations('notes');
  const tCommon = useTranslations('common');
  const [notesOpen, setNotesOpen] = useState(false);
  const [rebookOpen, setRebookOpen] = useState(false);
  const [rebookNote, setRebookNote] = useState('');
  const { userId } = useMe();
  const confirmContact = useMutation(orpc.crm.bookings.confirmContact.mutationOptions({ onSuccess: () => void refresh() }));
  const confirmZns = useMutation(orpc.crm.bookings.confirmZnsConsent.mutationOptions({ onSuccess: () => void refresh() }));
  const markNoShow = useMutation(orpc.crm.bookings.markNoShow.mutationOptions({ onSuccess: () => void refresh() }));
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
  const rowLabel = b.visitor.name ? `${b.visitor.name}, ${name}` : name;
  const ended = Date.parse(b.endsAt) <= now;
  const canUndoNoShow = b.status === 'no_show' && b.noShowAt !== null && now - Date.parse(b.noShowAt) <= NO_SHOW_UNDO_WINDOW_MS;
  const canRebookInvite = editor && (b.status === 'no_show' || b.status === 'cancelled') && b.rebookInvitedAt === null && b.eventType.active && b.visitor.email !== null;
  return (
    <>
      <TableRow data-testid="booking-row">
        <TableCell className="text-sm font-medium text-foreground">{when}</TableCell>
        <TableCell className="text-sm">
          <p>{b.eventType.title}</p>
          <p className="text-xs text-muted-foreground">
            {b.hostUserIds
              .map(nameOf)
              .filter((n): n is string => n !== null)
              .join(', ')}
          </p>
          {/* The Google Meet of the booking (C7): its link once made, that it is being made, or that Google could not make it (the booking stands). */}
          {b.status === 'confirmed' && b.meeting.state === 'ready' && b.meeting.url && (
            <a href={b.meeting.url} target="_blank" rel="noopener noreferrer" className="text-xs text-link underline-offset-4 hover:underline" data-testid="booking-meet-link">
              {t('meet.join')}
            </a>
          )}
          {b.status === 'confirmed' && b.meeting.state === 'pending' && <p className="text-xs text-muted-foreground">{t('meet.pending')}</p>}
          {/* The deal of the booking, or Dy's suggestion of one (#3103): a person links it with a click. */}
          <BookingDeal booking={b} canEdit={editor} />
          {/* Dy's brief before a booking with a known contact (#6512), when the org turned it on: the words Dy wrote and the facts this person may read. */}
          {editor && <BookingPrepCard booking={b} slug={slug} />}
          {b.status === 'confirmed' && (
            <ContactMeetingFacts
              slug={slug}
              targetKind="booking"
              targetId={b.id}
              collapsible
              rowLabel={b.visitor.name ?? b.eventType.title}
              canRead={editor}
              className="mt-2"
            />
          )}
          {b.status === 'confirmed' && b.meeting.state === 'failed' && (
            <Badge variant="warning" data-testid="booking-meet-failed">
              {t('meet.failed')}
            </Badge>
          )}
        </TableCell>
        <TableCell className="text-sm">
          <p className="font-medium text-foreground">{b.visitor.name ?? t('erased')}</p>
          {b.visitor.email && <p className="text-xs text-muted-foreground">{b.visitor.email}</p>}
          {b.visitor.phone && <p className="text-xs text-muted-foreground">{b.visitor.phone}</p>}
          {b.visitor.note && <p className="mt-1 whitespace-pre-line text-xs text-muted-foreground">{b.visitor.note}</p>}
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
                    className="max-md:min-h-11"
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
          {b.status === 'confirmed' && b.visitor.phone && b.znsConsent.recorded && (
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
                        className="max-md:min-h-11"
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
              variant={b.status === 'confirmed' ? 'success' : b.status === 'no_show' ? 'warning' : 'outline'}
              data-testid={b.status === 'no_show' ? 'booking-status-no-show' : undefined}
            >
              {t(`status.${b.status === 'confirmed' ? 'confirmed' : b.status === 'no_show' ? 'no_show' : 'cancelled'}`)}
            </Badge>
            {b.rebookInvitedAt !== null && (
              <Badge variant="outline" data-testid="booking-rebook-invited">
                {t('rebookInvited')}
              </Badge>
            )}
          </div>
        </TableCell>
        <TableCell>
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-start gap-1">
              {b.status === 'confirmed' && Date.parse(b.startsAt) > now && <Actions booking={b} slug={slug} zone={zone} when={when} />}
              {editor && b.status === 'confirmed' && ended && (
                <Button
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11"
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
                  className="max-md:min-h-11"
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
                  className="max-md:min-h-11"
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
              {/* "Ghi lại cuộc họp này" (L1, #2587): opens the new-meeting screen prefilled and linked to this booking's contact and calendar event. It creates nothing
                  by itself: the recorder still confirms the recording notice there. Offered to the host whose calendar holds the booking (a link only takes the caller's own event). */}
              {meetingsInstalled() && b.status === 'confirmed' && b.hostUserId === userId && (
                <Link
                  to="/o/$slug/meetings/record"
                  params={{ slug }}
                  search={{ title: [b.eventType.title, b.visitor.name].filter(Boolean).join(' - '), calendarEventId: b.calendarEventId, ...(b.partyId && !b.partyUnverified ? { partyId: b.partyId } : {}) }}
                  className={cn(buttonVariants({ size: 'sm', variant: 'outline' }), 'max-md:min-h-11')}
                  data-testid="booking-record-meeting"
                >
                  {t('recordMeeting')}
                </Link>
              )}
              {notesInstalled() && (
                <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setNotesOpen(true)} aria-label={tn('panel.toggleOf', { name })}>
                  {tn('panel.title')}
                </Button>
              )}
            </div>
            {markNoShow.error && <ErrorText>{errorMessage(markNoShow.error)}</ErrorText>}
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
            <Button size="sm" variant="outline" className="max-md:min-h-11" onClick={() => setRebookOpen(false)}>
              {tCommon('cancel')}
            </Button>
            <Button
              size="sm"
              className="max-md:min-h-11"
              loading={rebookInvite.isPending}
              onClick={() => rebookInvite.mutate({ bookingId: b.id, ...(rebookNote.trim() ? { note: rebookNote.trim() } : {}) })}
              data-testid="booking-rebook-send"
            >
              {t('rebookInviteSend')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {notesInstalled() && (
        <Sheet open={notesOpen} onOpenChange={setNotesOpen}>
          <SheetContent closeLabel={tCommon('close')} className="sm:max-w-lg" data-testid="booking-notes-sheet">
            <SheetHeader>
              <SheetTitle>{tn('panel.title')}</SheetTitle>
              <SheetDescription>{name}</SheetDescription>
            </SheetHeader>
            <SheetBody>
              {notesOpen && (
                <RecordNotesPanel
                  slug={slug}
                  target={{ targetType: 'crm.booking', targetId: b.id }}
                  headingId={`notes-${b.id}`}
                  label={tn('panel.toggleOf', { name })}
                  empty={tn('panel.emptyRecord')}
                />
              )}
            </SheetBody>
          </SheetContent>
        </Sheet>
      )}
    </>
  );
}

export function BookingsPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const search = useSearch({ strict: false }) as { period?: Period };
  const t = useTranslations('bookings');
  const tCommon = useTranslations('common');
  const { locale } = useLocaleSetting();
  const [zone] = useState(visitorTimeZone);
  const [period, setPeriod] = useState<Period>(search.period === 'past' ? 'past' : 'upcoming');
  useEffect(() => {
    if (search.period === 'past' || search.period === 'upcoming') setPeriod(search.period);
  }, [search.period]);
  const [scope, setScope] = useState<Scope>('mine');
  const [createOpen, setCreateOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const { userId } = useMe();
  const org = useQuery(orpc.org.get.queryOptions());
  const manager = org.data?.role === 'owner' || org.data?.role === 'admin';
  const bookings = useQuery({
    ...orpc.crm.bookings.list.queryOptions({ input: { scope: manager ? scope : 'mine', period, withSuggestions: true } }),
    enabled: org.data !== undefined,
    // A Google Meet that is still being made (C7, #1375) settles within minutes and sends no stream hint: while a listed booking waits for it, the list is read again.
    // A cancelled booking never settles, so only confirmed ones keep the poll going.
    refetchInterval: (query) => (query.state.data?.some((b) => b.status === 'confirmed' && b.meeting.state === 'pending') ? MEET_POLL_MS : false),
  });
  const now = Date.now();
  const names = new Map((org.data?.members ?? []).map((m) => [m.userId, m.displayName ?? m.email]));
  const nameOf = (userId: string) => names.get(userId) ?? null;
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
  const settingsLink = 'text-link underline-offset-4 hover:underline';

  return (
    <div>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          editor && (
            <>
              <Button size="sm" className="max-md:min-h-11" onClick={() => setCreateOpen(true)} data-testid="booking-create-open">
                {t('create.open')}
              </Button>
              <Button size="sm" variant="outline" className="max-md:min-h-11" onClick={() => setShareOpen(true)} data-testid="booking-share-open">
                {t('shareOpen')}
              </Button>
              <BookingSettingsLink slug={slug} className={cn(buttonVariants({ size: 'sm', variant: 'outline' }), 'max-md:min-h-11')}>
                {t('settingsLink')}
              </BookingSettingsLink>
            </>
          )
        }
      />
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
      {editor && <BookingSuggestCard slug={slug} />}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <Tabs value={period} onValueChange={(value) => setPeriod(value as Period)}>
            <TabsList>
              <TabsTrigger value="upcoming">{t('upcoming')}</TabsTrigger>
              <TabsTrigger value="past">{t('past')}</TabsTrigger>
            </TabsList>
          </Tabs>
          {manager && (
            <Tabs value={scope} onValueChange={(value) => setScope(value as Scope)}>
              <TabsList>
                <TabsTrigger value="mine">{t('mine')}</TabsTrigger>
                <TabsTrigger value="org">{t('org')}</TabsTrigger>
              </TabsList>
            </Tabs>
          )}
        </div>
        <p className="text-xs text-muted-foreground">{t('zone', { zone })}</p>
      </div>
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
      ) : (
        <DataTable stacked head={[t('colWhen'), t('colType'), t('colVisitor'), t('colStatus'), '']}>
          {bookings.data.map((b) => (
            <BookingRow
              key={b.id}
              b={b}
              slug={slug}
              zone={zone}
              locale={locale}
              now={now}
              nameOf={nameOf}
              editor={editor}
              reviewAsk={reviewAskByBookingId.get(b.id) ?? null}
              reviewLinks={reviewLinks}
            />
          ))}
        </DataTable>
      )}
    </div>
  );
}
