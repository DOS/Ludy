// The bookings screen (#1320, plan docs/plan/calendar.md step C5): the bookings of the public booking page, upcoming and
// past. A member sees those of the event types they host or that are on their calendar (a team type's, #1373); owners
// and admins may see the whole org's. A host (or an owner or admin) cancels a booking, or moves it to another free slot
// of its type; the visitor is mailed with a new link. Times show in the viewer's own zone; each row names its hosts.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import type { BookingItem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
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
import { DataTable, Empty, ErrorText, PageHeader, TableSkeleton } from '../components/ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { visitorTimeZone } from '../lib/booking.ts';
import { SlotPicker, whenOf } from './booking-page.tsx';

type Period = 'upcoming' | 'past';
type Scope = 'mine' | 'org';

const refresh = () => queryClient.invalidateQueries({ queryKey: orpc.crm.bookings.list.key() });
// How often the list is read again while a booking's Google Meet is pending.
const MEET_POLL_MS = 5_000;

function Actions({ booking, slug, zone }: { booking: BookingItem; slug: string; zone: string }) {
  const t = useTranslations('bookings');
  const [mode, setMode] = useState<'none' | 'cancel' | 'move'>('none');
  const done = () => {
    setMode('none');
    void refresh();
  };
  const cancel = useMutation(orpc.crm.bookings.cancel.mutationOptions({ onSuccess: done }));
  const move = useMutation(orpc.crm.bookings.move.mutationOptions({ onSuccess: done }));
  // Only the error of the action shown: a failed cancel is not left on the move picker.
  const error = mode === 'cancel' ? cancel.error : mode === 'move' ? move.error : null;
  if (mode === 'cancel') {
    return (
      <div className="space-y-2">
        <p className="text-sm text-foreground">{t('cancelConfirm')}</p>
        <div className="flex gap-2">
          <Button loading={cancel.isPending} size="sm" variant="destructive" onClick={() => cancel.mutate({ bookingId: booking.id })}>
            {t('cancelYes')}
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setMode('none')}>
            {t('keep')}
          </Button>
        </div>
        {error && <ErrorText>{errorMessage(error)}</ErrorText>}
      </div>
    );
  }
  if (mode === 'move') {
    const path = `/api/booking/${encodeURIComponent(slug)}/${encodeURIComponent(booking.eventType.slug)}`;
    return (
      <div className="space-y-2">
        <p className="text-sm text-foreground">{t('movePick')}</p>
        <SlotPicker path={path} zone={zone} onPick={(s) => !move.isPending && move.mutate({ bookingId: booking.id, startsAt: s.start })} />
        <Button size="sm" variant="ghost" onClick={() => setMode('none')}>
          {t('keep')}
        </Button>
        {error && <ErrorText>{errorMessage(error)}</ErrorText>}
      </div>
    );
  }
  return (
    <div className="flex flex-wrap gap-1">
      {booking.eventType.active ? (
        <Button size="sm" variant="outline" onClick={() => setMode('move')}>
          {t('move')}
        </Button>
      ) : null}
      <Button size="sm" variant="outline" onClick={() => setMode('cancel')}>
        {t('cancel')}
      </Button>
    </div>
  );
}

// A booking's row and, when opened, its notes below it (#1672): the notes linked to this booking and "Thêm ghi chú".
function BookingRow({
  b,
  slug,
  zone,
  locale,
  now,
  nameOf,
  editor,
}: {
  b: BookingItem;
  slug: string;
  zone: string;
  locale: Parameters<typeof whenOf>[2];
  now: number;
  nameOf: (userId: string) => string | null;
  editor: boolean;
}) {
  const t = useTranslations('bookings');
  const tn = useTranslations('notes');
  const [notesOpen, setNotesOpen] = useState(false);
  const { userId } = useMe();
  const when = whenOf({ start: b.startsAt, end: b.endsAt }, zone, locale);
  const name = `${b.eventType.title}, ${when}`;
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
        </TableCell>
        <TableCell>
          <Badge variant={b.status === 'confirmed' ? 'success' : 'outline'}>{t(`status.${b.status === 'confirmed' ? 'confirmed' : 'cancelled'}`)}</Badge>
        </TableCell>
        <TableCell>
          <div className="flex flex-wrap items-start gap-1">
            {b.status === 'confirmed' && Date.parse(b.startsAt) > now && <Actions booking={b} slug={slug} zone={zone} />}
            {/* "Ghi lại cuộc họp này" (L1, #2587): opens the new-meeting screen prefilled and linked to this booking's contact and calendar event. It creates nothing
                by itself: the recorder still confirms the recording notice there. Offered to the host whose calendar holds the booking (a link only takes the caller's own event). */}
            {meetingsInstalled() && b.status === 'confirmed' && b.hostUserId === userId && (
              <Link
                to="/o/$slug/meetings/record"
                params={{ slug }}
                search={{ title: [b.eventType.title, b.visitor.name].filter(Boolean).join(' - '), calendarEventId: b.calendarEventId, ...(b.partyId ? { partyId: b.partyId } : {}) }}
                className={buttonVariants({ size: 'sm', variant: 'outline' })}
                data-testid="booking-record-meeting"
              >
                {t('recordMeeting')}
              </Link>
            )}
            {notesInstalled() && (
              <Button size="sm" variant="ghost" onClick={() => setNotesOpen((o) => !o)} aria-expanded={notesOpen} aria-label={tn('panel.toggleOf', { name })}>
                {tn('panel.title')}
              </Button>
            )}
          </div>
        </TableCell>
      </TableRow>
      {notesOpen && (
        <TableRow>
          <TableCell colSpan={5} className="py-3">
            <RecordNotesPanel
              slug={slug}
              target={{ targetType: 'crm.booking', targetId: b.id }}
              headingId={`notes-${b.id}`}
              label={tn('panel.toggleOf', { name })}
              empty={tn('panel.emptyRecord')}
            />
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

export function BookingsPage() {
  const { slug } = useParams({ strict: false }) as { slug: string };
  const t = useTranslations('bookings');
  const { locale } = useLocaleSetting();
  const [zone] = useState(visitorTimeZone);
  const [period, setPeriod] = useState<Period>('upcoming');
  const [scope, setScope] = useState<Scope>('mine');
  const [createOpen, setCreateOpen] = useState(false);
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
  const link = useBookingLink(slug, editor);
  // Owners and admins can create bookings for any active event type; members only for active types they host.
  const selectableTypes = manager ? link.types : link.types.filter((e) => e.hostUserId === userId);
  // The link sits above the list unless the empty state of the upcoming tab carries it as its own action.
  const emptyCarriesLink = editor && period === 'upcoming' && link.loaded && bookings.data?.length === 0;
  const settingsLink = 'text-link underline-offset-4 hover:underline';

  return (
    <div>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          editor && (
            <>
              <Button size="sm" onClick={() => setCreateOpen(true)} data-testid="booking-create-open">
                {t('create.open')}
              </Button>
              <BookingSettingsLink slug={slug} className={buttonVariants({ size: 'sm', variant: 'outline' })}>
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
      {/* The link the owner sends to clients (#3643); with no booking yet it is the empty state's own action, below. */}
      {editor && link.chosen && bookings.data !== undefined && !emptyCarriesLink && (
        <Card role="region" className="mb-4 block space-y-2 p-4" aria-labelledby="booking-link-title">
          <div>
            <h2 id="booking-link-title" className="text-sm font-medium text-foreground">
              {t('link.title')}
            </h2>
            <p className="text-xs text-subtle-foreground">{t('link.hint')}</p>
          </div>
          <BookingLinkBlock link={link} />
        </Card>
      )}
      {editor && <BookingSuggestCard slug={slug} />}
      <div className="mb-4 flex flex-wrap gap-2">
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
      <p className="mb-2 text-xs text-muted-foreground">{t('zone', { zone })}</p>
      {org.error || bookings.error ? (
        <ErrorText>{errorMessage(org.error ?? bookings.error)}</ErrorText>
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
                <BookingSettingsLink slug={slug} anchor="eventTypes" className={buttonVariants({ size: 'sm' })}>
                  {t('emptyNoType.action')}
                </BookingSettingsLink>
              }
            />
          )
        ) : (
          <Empty title={t(period === 'upcoming' ? 'emptyUpcoming' : 'emptyPast')} />
        )
      ) : (
        <DataTable stacked head={[t('colWhen'), t('colType'), t('colVisitor'), t('colStatus'), '']}>
          {bookings.data.map((b) => (
            <BookingRow key={b.id} b={b} slug={slug} zone={zone} locale={locale} now={now} nameOf={nameOf} editor={editor} />
          ))}
        </DataTable>
      )}
      {/* The calendar subscription, after the bookings and closed: most owners never need it (#3643). */}
      {editor && (
        <details className="mt-6 rounded-xl bg-card p-4 ring-1 ring-foreground/10" data-testid="booking-feed-section">
          <summary className="cursor-pointer text-sm font-medium text-foreground">{t('feed.section')}</summary>
          <div className="mt-3">
            <BookingFeedCard />
          </div>
        </details>
      )}
    </div>
  );
}
