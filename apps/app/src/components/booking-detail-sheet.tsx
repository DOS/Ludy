// SPDX-License-Identifier: AGPL-3.0-only
// Clarify-style 2-column BookingDetailSheet (#10658):
// - Deep-linkable via ?booking=<uuid> (sm:max-w-3xl).
// - Left column (lg:w-[280px]): strictly valid HTML <dl> (<div><dt/><dd/></div> children only),
//   security verification actions (unverified contact / Zalo ZNS consent), and BookingDeal with
//   direct /$slug/deals/$dealId navigation.
// - Right column: tabbed workspace ("Chuẩn bị họp" mounting PreMeetingBriefSection + BookingPrepCard +
//   ContactMeetingFacts with deterministic AI-off fallback and zero "Hỏi Dy" chat buttons | "Ghi chú"
//   mounting RecordNotesPanel).
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import type { BookingItem } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { BookingDeal } from './booking-deal.tsx';
import { BookingDepositPanel } from './booking-deposit-panel.tsx';
import { BookingPrepCard } from './booking-prep.tsx';
import { ContactMeetingFacts } from './contact-meeting-facts.tsx';
import { isCrmAiEnabled } from './crm-hygiene-badge.tsx';
import { meetingsInstalled } from './linked-meetings.tsx';
import { RecordNotesPanel, notesInstalled } from './notes-panel.tsx';
import { PreMeetingBriefSection } from './pre-meeting-brief-card.tsx';
import { Empty, ErrorText } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { whenOf } from '../routes/booking-page.tsx';

export type BookingDetailTab = 'prep' | 'notes';

const refreshBookings = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.bookings.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.today.key() });
};

export interface BookingDetailSheetProps {
  open: boolean;
  booking: BookingItem | null;
  loading?: boolean;
  error?: unknown;
  slug: string;
  zone: string;
  userId?: string | null | undefined;
  editor: boolean;
  znsVisible?: boolean;
  nameOf: (userId: string) => string | null;
  initialTab?: BookingDetailTab;
  onClose: () => void;
}

export function BookingDetailSheet({
  open,
  booking,
  loading = false,
  error,
  slug,
  zone,
  userId,
  editor,
  znsVisible = true,
  nameOf,
  initialTab = 'prep',
  onClose,
}: BookingDetailSheetProps) {
  const t = useTranslations('bookings');
  const tn = useTranslations('notes');
  const tCommon = useTranslations('common');
  const { locale } = useLocaleSetting();
  const hasNotes = notesInstalled();
  const [tab, setTab] = useState<BookingDetailTab>(initialTab === 'notes' && hasNotes ? 'notes' : 'prep');

  const bookingId = booking?.id ?? null;
  useEffect(() => {
    setTab(initialTab === 'notes' && hasNotes ? 'notes' : 'prep');
  }, [bookingId, initialTab, hasNotes]);

  const confirmContact = useMutation(orpc.crm.bookings.confirmContact.mutationOptions({ onSuccess: refreshBookings }));
  const confirmZns = useMutation(orpc.crm.bookings.confirmZnsConsent.mutationOptions({ onSuccess: refreshBookings }));

  if (!open) return null;

  const aiEnabled = isCrmAiEnabled();
  const when = booking ? whenOf({ start: booking.startsAt, end: booking.endsAt }, zone, locale) : '';
  const name = booking ? `${booking.eventType.title}, ${when}` : '';
  const rowLabel = booking ? `${booking.visitor.name ?? t('erased')}, ${name}` : '';
  const hosts = booking
    ? booking.hostUserIds
        .map(nameOf)
        .filter((n): n is string => n !== null)
        .join(', ')
    : '';
  const showSecurity = Boolean(
    booking &&
      ((booking.partyId && booking.partyUnverified) ||
        (znsVisible && booking.status === 'confirmed' && booking.visitor.phone && booking.znsConsent.recorded)),
  );

  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      <SheetContent closeLabel={tCommon('close')} className="sm:max-w-3xl" data-testid="booking-detail-sheet">
        <SheetHeader>
          <div className="flex flex-wrap items-center gap-2">
            <SheetTitle>{booking ? (booking.visitor.name ?? t('erased')) : t('detail.summaryHeading')}</SheetTitle>
            {booking && (
              <Badge
                variant={
                  booking.status === 'confirmed'
                    ? 'success'
                    : booking.status === 'no_show' || booking.status === 'awaiting_deposit'
                      ? 'warning'
                      : 'outline'
                }
                data-testid="booking-detail-status"
              >
                {t(
                  `status.${
                    booking.status === 'confirmed'
                      ? 'confirmed'
                      : booking.status === 'no_show'
                        ? 'no_show'
                        : booking.status === 'awaiting_deposit'
                          ? 'awaiting_deposit'
                          : booking.status === 'deposit_expired'
                            ? 'deposit_expired'
                            : 'cancelled'
                  }`,
                )}
              </Badge>
            )}
            {booking?.deposit && booking.deposit.status !== 'none' && (
              <Badge
                variant={
                  booking.deposit.status === 'paid'
                    ? 'success'
                    : booking.deposit.status === 'proposed' || booking.deposit.status === 'late_received'
                      ? 'warning'
                      : 'outline'
                }
                data-testid="booking-detail-deposit-badge"
              >
                {t(`deposit.status.${booking.deposit.status}`)}
              </Badge>
            )}
            {booking?.rebookInvitedAt !== null && booking && (
              <Badge variant="outline" data-testid="booking-detail-rebook-invited">
                {t('rebookInvited')}
              </Badge>
            )}
          </div>
          <SheetDescription>
            {booking ? `${booking.eventType.title} · ${when}` : loading ? tCommon('loading') : t('detail.notFoundTitle')}
          </SheetDescription>
          {booking && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              {booking.status === 'confirmed' && booking.meeting.state === 'ready' && booking.meeting.url && (
                <a
                  href={booking.meeting.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={buttonVariants({ size: 'sm', variant: 'default', className: PHONE_TARGET })}
                  data-testid="booking-detail-meet-link"
                >
                  {t('meet.join')}
                </a>
              )}
              {meetingsInstalled() && booking.status === 'confirmed' && userId && booking.hostUserId === userId && (
                <Link
                  to="/$slug/meetings/record"
                  params={{ slug }}
                  search={{
                    title: [booking.eventType.title, booking.visitor.name].filter(Boolean).join(' - '),
                    calendarEventId: booking.calendarEventId,
                    ...(booking.partyId && !booking.partyUnverified ? { partyId: booking.partyId } : {}),
                  }}
                  className={buttonVariants({ size: 'sm', variant: 'outline', className: PHONE_TARGET })}
                  data-testid="booking-detail-record-meeting"
                >
                  {t('recordMeeting')}
                </Link>
              )}
              {booking.partyId && !booking.partyUnverified && (
                <Link
                  to="/$slug/contacts/$contactId"
                  params={{ slug, contactId: booking.partyId }}
                  search={{}}
                  className={buttonVariants({ size: 'sm', variant: 'outline', className: PHONE_TARGET })}
                  data-testid="booking-detail-open-contact"
                >
                  {t('detail.openContact')}
                </Link>
              )}
            </div>
          )}
        </SheetHeader>

        <SheetBody>
          {error ? (
            <ErrorText>{errorMessage(error)}</ErrorText>
          ) : loading ? (
            <p className="text-sm text-muted-foreground" role="status">
              {tCommon('loading')}
            </p>
          ) : !booking ? (
            <Empty title={t('detail.notFoundTitle')} hint={t('detail.notFoundHint')} compact />
          ) : (
            <div className="flex flex-col gap-5 lg:flex-row lg:items-start" data-testid="booking-detail-layout">
              {/* Left column: structured metadata (<dl>), security verifications, and deal links */}
              <aside className="w-full shrink-0 space-y-4 lg:w-[280px]" data-testid="booking-detail-sidebar">
                <section className="rounded-lg border border-border bg-muted/20 p-3.5" aria-label={t('detail.summaryHeading')}>
                  <h3 className="mb-3 text-xs font-semibold text-muted-foreground">
                    {t('detail.summaryHeading')}
                  </h3>
                  <dl className="space-y-2.5 text-sm" data-testid="booking-detail-meta">
                    <div className="space-y-0.5">
                      <dt className="text-xs text-muted-foreground">{t('colWhen')}</dt>
                      <dd className="font-medium text-foreground">{when}</dd>
                    </div>
                    <div className="space-y-0.5">
                      <dt className="text-xs text-muted-foreground">{t('colType')}</dt>
                      <dd className="text-foreground">{booking.eventType.title}</dd>
                    </div>
                    {hosts && (
                      <div className="space-y-0.5">
                        <dt className="text-xs text-muted-foreground">{t('detail.hosts')}</dt>
                        <dd className="text-foreground">{hosts}</dd>
                      </div>
                    )}
                    <div className="space-y-0.5">
                      <dt className="text-xs text-muted-foreground">{t('colVisitor')}</dt>
                      <dd className="font-medium text-foreground">{booking.visitor.name ?? t('erased')}</dd>
                    </div>
                    {booking.visitor.email && (
                      <div className="space-y-0.5">
                        <dt className="text-xs text-muted-foreground">{t('detail.email')}</dt>
                        <dd className="break-all text-foreground">
                          <a href={`mailto:${booking.visitor.email}`} className={`inline-flex items-center text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}>
                            {booking.visitor.email}
                          </a>
                        </dd>
                      </div>
                    )}
                    {booking.visitor.phone && (
                      <div className="space-y-0.5">
                        <dt className="text-xs text-muted-foreground">{t('detail.phone')}</dt>
                        <dd className="text-foreground">
                          <a href={`tel:${booking.visitor.phone.replace(/[^\d+]/g, '')}`} className={`inline-flex items-center text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}>
                            {booking.visitor.phone}
                          </a>
                        </dd>
                      </div>
                    )}
                    {booking.status === 'confirmed' && booking.meeting.state !== 'none' && (
                      <div className="space-y-0.5">
                        <dt className="text-xs text-muted-foreground">{t('detail.meetingLink')}</dt>
                        <dd className="text-foreground">
                          {booking.meeting.state === 'ready' && booking.meeting.url ? (
                            <a
                              href={booking.meeting.url}
                              target="_blank"
                              rel="noopener noreferrer"
                              className={`inline-flex items-center text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}
                            >
                              {t('meet.join')}
                            </a>
                          ) : booking.meeting.state === 'pending' ? (
                            <span className="text-xs text-muted-foreground">{t('meet.pending')}</span>
                          ) : (
                            <Badge variant="warning">{t('meet.failed')}</Badge>
                          )}
                        </dd>
                      </div>
                    )}
                    {booking.visitor.note && (
                      <div className="space-y-0.5">
                        <dt className="text-xs text-muted-foreground">{t('detail.visitorNote')}</dt>
                        <dd className="whitespace-pre-line break-words text-xs text-foreground">{booking.visitor.note}</dd>
                      </div>
                    )}
                  </dl>
                </section>

                {booking.deposit && booking.deposit.status !== 'none' && (
                  <BookingDepositPanel booking={booking} canEdit={editor} />
                )}

                {showSecurity && (
                  <section className="space-y-3 rounded-lg border border-border p-3.5" aria-label={t('detail.securityHeading')} data-testid="booking-detail-security">
                    <h3 className="text-xs font-semibold text-muted-foreground">
                      {t('detail.securityHeading')}
                    </h3>
                    {booking.partyId && booking.partyUnverified && (
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="warning">{t('contactUnverified')}</Badge>
                          {editor && booking.status === 'confirmed' && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className={PHONE_TARGET}
                              loading={confirmContact.isPending}
                              onClick={() => confirmContact.mutate({ bookingId: booking.id })}
                              aria-label={t('confirmContactOf', { name: rowLabel })}
                              data-testid="booking-detail-confirm-contact"
                            >
                              {t('confirmContact')}
                            </Button>
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground">{t('contactUnverifiedHint')}</p>
                        {confirmContact.error && <ErrorText>{errorMessage(confirmContact.error)}</ErrorText>}
                      </div>
                    )}
                    {znsVisible && booking.status === 'confirmed' && booking.visitor.phone && booking.znsConsent.recorded && (
                      <div className="space-y-1.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          {booking.znsConsent.proven ? (
                            <Badge variant="success">{t('znsProven')}</Badge>
                          ) : (
                            <>
                              <Badge variant="warning">{t('znsUnproven')}</Badge>
                              {editor && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className={PHONE_TARGET}
                                  loading={confirmZns.isPending}
                                  onClick={() => confirmZns.mutate({ bookingId: booking.id })}
                                  aria-label={t('confirmZnsOf', { name: rowLabel })}
                                  data-testid="booking-detail-confirm-zns"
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
                  </section>
                )}

                {(booking.deal || editor) && (
                  <section className="rounded-lg border border-border p-3.5" aria-label={t('detail.dealHeading')} data-testid="booking-detail-deal">
                    <h3 className="text-xs font-semibold text-muted-foreground">
                      {t('detail.dealHeading')}
                    </h3>
                    <BookingDeal booking={booking} slug={slug} canEdit={editor} />
                  </section>
                )}
              </aside>

              {/* Right column: tabbed preparation & notes workspace */}
              <div className="min-w-0 flex-1 space-y-4" data-testid="booking-detail-main">
                <Tabs value={tab} onValueChange={(next) => setTab(next as BookingDetailTab)}>
                  <TabsList aria-label={t('detail.tabsLabel')} className="mb-3 max-w-full justify-start overflow-x-auto">
                    <TabsTrigger value="prep" className={PHONE_TARGET} data-testid="booking-detail-tab-prep">
                      {t('detail.tabPrep')}
                    </TabsTrigger>
                    {hasNotes && (
                      <TabsTrigger value="notes" className={PHONE_TARGET} data-testid="booking-detail-tab-notes">
                        {t('detail.tabNotes')}
                      </TabsTrigger>
                    )}
                  </TabsList>

                  <TabsContent value="prep" className="space-y-4" data-testid="booking-detail-prep-panel">
                    {!aiEnabled && (
                      <div
                        role="status"
                        className="rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground"
                        data-testid="booking-detail-ai-off-fallback"
                      >
                        <p className="font-medium text-foreground">{t('detail.aiOffTitle')}</p>
                        <p className="mt-1">{t('detail.aiOffHint')}</p>
                      </div>
                    )}

                    {booking.status !== 'confirmed' ? (
                      <p className="text-sm text-muted-foreground" data-testid="booking-detail-prep-unavailable">
                        {t('detail.prepUnavailable')}
                      </p>
                    ) : (
                      <>
                        <div className="rounded-lg border border-border bg-muted/20 p-3 text-xs text-muted-foreground" data-testid="booking-detail-prep-context">
                          <p className="font-medium text-foreground">{booking.eventType.title}</p>
                          <p className="mt-0.5">{t('detail.prepReadyHint', { when })}</p>
                        </div>
                        <PreMeetingBriefSection slug={slug} bookingId={booking.id} canEdit={editor} compact />
                        {editor && <BookingPrepCard booking={booking} slug={slug} />}
                        <ContactMeetingFacts
                          slug={slug}
                          targetKind="booking"
                          targetId={booking.id}
                          rowLabel={booking.visitor.name ?? booking.eventType.title}
                          canRead={editor}
                        />
                      </>
                    )}
                  </TabsContent>

                  {hasNotes && (
                    <TabsContent value="notes" className="space-y-3" data-testid="booking-detail-notes-panel">
                      <RecordNotesPanel
                        slug={slug}
                        target={{ targetType: 'crm.booking', targetId: booking.id }}
                        headingId={`booking-detail-notes-${booking.id}`}
                        label={tn('panel.toggleOf', { name })}
                        empty={tn('panel.emptyRecord')}
                      />
                    </TabsContent>
                  )}
                </Tabs>
              </div>
            </div>
          )}
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
