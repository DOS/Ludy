// SPDX-License-Identifier: AGPL-3.0-only
// Group Classes, Workshops & Capacity-Capped Sessions workspace tab (#12628, Wave H2):
//   - Schedule capacity-capped group sessions linked to group event types (maxAttendees > 1).
//   - Live seat counter (X/Y), waitlist count, 48h underbooked warning badge.
//   - Roster Sheet with 1-tap attendance check-in (checked_in / no_show / confirmed), optional Wave G2
//     prepaid service pack credit redemption/undo, waitlist promotion, staff registration, deposit mark-paid.
//   - Dy waitlist seat-opening offer draft + human-approved send modal, and Uy workshop promo copy draft modal
//     (strictly draft-only operational coworkers; Vy remains the sole conversational Q&A interface).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import type {
  EventType,
  GroupSessionPromoChannel,
  GroupSessionPromoDraftResult,
  GroupSessionRegistrationView,
  GroupSessionView,
  GroupSessionWaitlistOfferDraftResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@ludy/ui/components/sheet';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { DataTable, Empty, ErrorText, LoadError, TableSkeleton } from './ui.tsx';
import { useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatMoney } from '../lib/format.ts';
import { copyTextToClipboard } from '../lib/sign-hash.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { whenOf } from '../routes/booking-page.tsx';

type SessionPeriod = 'upcoming' | 'past' | 'all';

const refreshSessions = (sessionId?: string) => {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.groupSessions.list.key() });
  if (sessionId) {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.groupSessions.get.key({ input: { sessionId } }) });
  } else {
    void queryClient.invalidateQueries({ queryKey: orpc.crm.groupSessions.get.key() });
  }
  void queryClient.invalidateQueries({ queryKey: orpc.crm.servicePacks.key() });
};

function defaultStartLocal(): string {
  const d = new Date(Date.now() + 24 * 3_600_000);
  d.setMinutes(0, 0, 0);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function localInputToIso(value: string): string | null {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function CreateSessionDialog({
  open,
  groupTypes,
  onClose,
  onCreated,
}: {
  open: boolean;
  groupTypes: readonly EventType[];
  onClose: () => void;
  onCreated: (session: GroupSessionView) => void;
}) {
  const t = useTranslations('bookings.groupSessions');
  const tCommon = useTranslations('common');
  const firstType = groupTypes[0] ?? null;
  const [eventTypeId, setEventTypeId] = useState(firstType?.id ?? '');
  const [title, setTitle] = useState('');
  const [startsAtLocal, setStartsAtLocal] = useState(defaultStartLocal);
  const [maxAttendees, setMaxAttendees] = useState(String(firstType?.maxAttendees ?? 10));
  const [waitlistEnabled, setWaitlistEnabled] = useState(firstType?.waitlistEnabled ?? true);
  const [locationText, setLocationText] = useState(firstType?.locationValue ?? '');
  const [blockHostCalendar, setBlockHostCalendar] = useState(true);

  const selectedType = useMemo(
    () => groupTypes.find((et) => et.id === eventTypeId) ?? groupTypes[0] ?? null,
    [groupTypes, eventTypeId],
  );

  const create = useMutation({
    mutationFn: () => {
      if (!selectedType) throw new Error('Missing group event type');
      const isoStart = localInputToIso(startsAtLocal);
      if (!isoStart) throw new Error('Invalid start time');
      const parsedCap = Number(maxAttendees.trim());
      return client.crm.groupSessions.create({
        eventTypeId: selectedType.id,
        ...(title.trim() ? { title: title.trim() } : {}),
        startsAt: isoStart,
        ...(Number.isInteger(parsedCap) && parsedCap >= 2 ? { maxAttendees: parsedCap } : {}),
        waitlistEnabled,
        ...(locationText.trim() ? { locationText: locationText.trim() } : {}),
        blockHostCalendar,
      });
    },
    onSuccess: (created) => {
      refreshSessions(created.id);
      toast(t('createdToast'), 'success');
      onCreated(created);
      onClose();
    },
  });

  const handleTypeChange = (nextId: string) => {
    setEventTypeId(nextId);
    const matched = groupTypes.find((et) => et.id === nextId);
    if (matched) {
      setMaxAttendees(String(matched.maxAttendees ?? 10));
      setWaitlistEnabled(matched.waitlistEnabled ?? true);
      setLocationText(matched.locationValue ?? '');
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!selectedType || create.isPending) return;
    create.mutate();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent closeLabel={tCommon('close')} data-testid="group-session-create-dialog">
        <DialogHeader>
          <DialogTitle>{t('createTitle')}</DialogTitle>
          <DialogDescription>{t('createHint')}</DialogDescription>
        </DialogHeader>
        <form className="space-y-3" onSubmit={handleSubmit}>
          <div className="space-y-1">
            <Label htmlFor="gs-event-type">{t('fields.eventType')}</Label>
            <NativeSelect
              id="gs-event-type"
              className="w-full"
              value={selectedType?.id ?? ''}
              onChange={(e) => handleTypeChange(e.target.value)}
            >
              {groupTypes.map((et) => (
                <NativeSelectOption key={et.id} value={et.id}>
                  {et.title} ({t('seatsMax', { count: String(et.maxAttendees ?? 1) })})
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="space-y-1">
            <Label htmlFor="gs-title">{t('fields.title')}</Label>
            <Input
              id="gs-title"
              maxLength={160}
              placeholder={selectedType?.title ?? ''}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="gs-starts-at">{t('fields.startsAt')}</Label>
              <Input
                id="gs-starts-at"
                type="datetime-local"
                required
                value={startsAtLocal}
                onChange={(e) => setStartsAtLocal(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="gs-max">{t('fields.maxAttendees')}</Label>
              <Input
                id="gs-max"
                type="number"
                min={2}
                max={500}
                required
                value={maxAttendees}
                onChange={(e) => setMaxAttendees(e.target.value)}
              />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="gs-location">{t('fields.locationText')}</Label>
            <Input
              id="gs-location"
              maxLength={500}
              value={locationText}
              onChange={(e) => setLocationText(e.target.value)}
            />
          </div>
          <label className={cn('flex cursor-pointer items-center gap-2 text-sm text-foreground', PHONE_TARGET)}>
            <Checkbox checked={waitlistEnabled} onCheckedChange={(c) => setWaitlistEnabled(c === true)} />
            <span>{t('fields.waitlistEnabled')}</span>
          </label>
          <label className={cn('flex cursor-pointer items-center gap-2 text-sm text-foreground', PHONE_TARGET)}>
            <Checkbox checked={blockHostCalendar} onCheckedChange={(c) => setBlockHostCalendar(c === true)} />
            <span>{t('fields.blockHostCalendar')}</span>
          </label>
          {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
          <DialogFooter>
            <Button type="button" variant="outline" className={PHONE_TARGET} onClick={onClose}>
              {tCommon('cancel')}
            </Button>
            <Button type="submit" loading={create.isPending} className={PHONE_TARGET} disabled={!selectedType}>
              {t('createSubmit')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function PromoDraftDialog({
  session,
  onClose,
}: {
  session: GroupSessionView | null;
  onClose: () => void;
}) {
  const t = useTranslations('bookings.groupSessions');
  const tCommon = useTranslations('common');
  const { locale } = useLocaleSetting();
  const [channel, setChannel] = useState<GroupSessionPromoChannel>('social');
  const [audienceNote, setAudienceNote] = useState('');
  const [draft, setDraft] = useState<GroupSessionPromoDraftResult | null>(null);

  const generate = useMutation({
    mutationFn: (targetChannel: GroupSessionPromoChannel) =>
      client.crm.groupSessions.draftPromo({
        sessionId: session!.id,
        channel: targetChannel,
        language: locale === 'en' ? 'en' : 'vi',
        ...(audienceNote.trim() ? { audienceNote: audienceNote.trim() } : {}),
      }),
    onSuccess: (res) => setDraft(res),
  });

  useEffect(() => {
    setDraft(null);
    setAudienceNote('');
    generate.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session?.id]);

  const handleCopy = async () => {
    if (!draft) return;
    const origin = typeof window !== 'undefined' ? window.location.origin : '';
    const fullLink = `${origin}${draft.bookingPath}`;
    const fullText = `${draft.headline}\n\n${draft.body}\n\n${draft.ctaLabel}: ${fullLink}`;
    const ok = await copyTextToClipboard(fullText);
    toast(ok ? t('promo.copied') : t('promo.copyFailed'), ok ? 'success' : 'error');
  };

  return (
    <Dialog open={session !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogContent closeLabel={tCommon('close')} className="sm:max-w-lg" data-testid="group-session-promo-dialog">
        <DialogHeader>
          <DialogTitle>{t('promo.title')}</DialogTitle>
          <DialogDescription>
            {session ? t('promo.hint', { title: session.title, remaining: String(session.remainingSeats), max: String(session.maxAttendees) }) : ''}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="gs-promo-channel">{t('promo.channelLabel')}</Label>
              <NativeSelect
                id="gs-promo-channel"
                className="w-full"
                value={channel}
                onChange={(e) => setChannel(e.target.value as GroupSessionPromoChannel)}
              >
                <NativeSelectOption value="social">{t('promo.channelSocial')}</NativeSelectOption>
                <NativeSelectOption value="email">{t('promo.channelEmail')}</NativeSelectOption>
              </NativeSelect>
            </div>
            <div className="flex items-end">
              <Button
                type="button"
                className={cn('w-full', PHONE_TARGET)}
                loading={generate.isPending}
                disabled={!session}
                onClick={() => generate.mutate(channel)}
                data-testid="group-session-promo-generate"
              >
                {t('promo.generateButton')}
              </Button>
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="gs-promo-audience">{t('promo.audienceNoteLabel')}</Label>
            <Input
              id="gs-promo-audience"
              maxLength={300}
              placeholder={t('promo.audienceNotePlaceholder')}
              value={audienceNote}
              onChange={(e) => setAudienceNote(e.target.value)}
            />
          </div>
          {generate.error && <ErrorText>{errorMessage(generate.error)}</ErrorText>}
          {draft && (
            <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3 text-sm" data-testid="group-session-promo-result">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-foreground">{draft.headline}</span>
                <Badge variant={draft.ai === 'used' ? 'secondary' : 'outline'}>
                  {draft.ai === 'used' ? t('promo.aiDraftBadge') : t('fallbackDraftBadge')}
                </Badge>
              </div>
              <p className="whitespace-pre-line text-foreground">{draft.body}</p>
              <p className="text-xs text-muted-foreground">
                {draft.ctaLabel} · <span className="font-mono">{draft.bookingPath}</span>
              </p>
            </div>
          )}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" className={PHONE_TARGET} onClick={onClose}>
            {tCommon('close')}
          </Button>
          {draft && (
            <Button type="button" className={PHONE_TARGET} onClick={() => void handleCopy()} data-testid="group-session-promo-copy">
              {t('promo.copyButton')}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function WaitlistOfferDialog({
  registration,
  sessionId,
  onClose,
}: {
  registration: GroupSessionRegistrationView | null;
  sessionId: string;
  onClose: () => void;
}) {
  const t = useTranslations('bookings.groupSessions');
  const tCommon = useTranslations('common');
  const { locale } = useLocaleSetting();
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [draftMeta, setDraftMeta] = useState<GroupSessionWaitlistOfferDraftResult | null>(null);

  const loadDraft = useMutation({
    mutationFn: (regId: string) =>
      client.crm.groupSessions.draftWaitlistOffer({
        registrationId: regId,
        locale: locale === 'en' ? 'en' : 'vi',
      }),
    onSuccess: (res) => {
      setDraftMeta(res);
      setSubject(res.subject);
      setBody(res.body);
    },
  });

  const sendOffer = useMutation({
    mutationFn: () =>
      client.crm.groupSessions.sendWaitlistOffer({
        registrationId: registration!.id,
        subject: subject.trim(),
        body: body.trim(),
        locale: locale === 'en' ? 'en' : 'vi',
      }),
    onSuccess: () => {
      refreshSessions(sessionId);
      toast(t('waitlistOffer.sentToast'), 'success');
      onClose();
    },
  });

  useEffect(() => {
    setSubject('');
    setBody('');
    setDraftMeta(null);
    loadDraft.reset();
    sendOffer.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [registration?.id]);

  const handleOpenDraft = () => {
    if (!registration || loadDraft.isPending) return;
    loadDraft.mutate(registration.id);
  };

  return (
    <Dialog open={registration !== null} onOpenChange={(next) => !next && onClose()}>
      <DialogContent closeLabel={tCommon('close')} className="sm:max-w-lg" data-testid="group-session-waitlist-offer-dialog">
        <DialogHeader>
          <DialogTitle>{t('waitlistOffer.title')}</DialogTitle>
          <DialogDescription>
            {registration
              ? t('waitlistOffer.hint', { name: registration.visitorName ?? registration.email ?? '' })
              : ''}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className={PHONE_TARGET}
              loading={loadDraft.isPending}
              disabled={!registration}
              onClick={handleOpenDraft}
              data-testid="group-session-waitlist-draft-btn"
            >
              {t('waitlistOffer.draftButton')}
            </Button>
            {draftMeta && (
              <Badge variant={draftMeta.ai === 'used' ? 'secondary' : 'outline'}>
                {draftMeta.ai === 'used' ? t('waitlistOffer.aiDraftBadge') : t('fallbackDraftBadge')}
              </Badge>
            )}
          </div>
          {loadDraft.error && <ErrorText>{errorMessage(loadDraft.error)}</ErrorText>}
          <div className="space-y-1">
            <Label htmlFor="gs-offer-subject">{t('waitlistOffer.subjectLabel')}</Label>
            <Input
              id="gs-offer-subject"
              maxLength={200}
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="gs-offer-body">{t('waitlistOffer.bodyLabel')}</Label>
            <Textarea
              id="gs-offer-body"
              rows={6}
              maxLength={4000}
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          </div>
          <p className="text-xs text-muted-foreground">{t('waitlistOffer.approvalNote')}</p>
          {sendOffer.error && <ErrorText>{errorMessage(sendOffer.error)}</ErrorText>}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" className={PHONE_TARGET} onClick={onClose}>
            {tCommon('cancel')}
          </Button>
          <Button
            type="button"
            className={PHONE_TARGET}
            loading={sendOffer.isPending}
            disabled={!registration || !subject.trim() || !body.trim()}
            onClick={() => sendOffer.mutate()}
            data-testid="group-session-waitlist-send-btn"
          >
            {t('waitlistOffer.sendButton')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function RosterSheet({
  sessionId,
  zone,
  editor,
  onClose,
}: {
  sessionId: string | null;
  zone: string;
  editor: boolean;
  onClose: () => void;
}) {
  const t = useTranslations('bookings.groupSessions');
  const tCommon = useTranslations('common');
  const { locale } = useLocaleSetting();
  const [addOpen, setAddOpen] = useState(false);
  const [addForm, setAddForm] = useState({ name: '', email: '', phone: '', note: '' });
  const [packSelection, setPackSelection] = useState<Record<string, string>>({});
  const [offerTarget, setOfferTarget] = useState<GroupSessionRegistrationView | null>(null);
  const [cancelConfirmOpen, setCancelConfirmOpen] = useState(false);

  const detail = useQuery({
    ...orpc.crm.groupSessions.get.queryOptions({ input: { sessionId: sessionId ?? '' } }),
    enabled: sessionId !== null,
  });

  const registerStaff = useMutation({
    mutationFn: () =>
      client.crm.groupSessions.registerStaff({
        sessionId: sessionId!,
        visitorName: addForm.name.trim(),
        email: addForm.email.trim(),
        phone: addForm.phone.trim() || null,
        note: addForm.note.trim() || null,
        allowWaitlist: true,
      }),
    onSuccess: () => {
      setAddOpen(false);
      setAddForm({ name: '', email: '', phone: '', note: '' });
      refreshSessions(sessionId ?? undefined);
      toast(t('roster.addedToast'), 'success');
    },
  });

  const checkIn = useMutation({
    mutationFn: (vars: {
      registrationId: string;
      status: 'checked_in' | 'no_show' | 'confirmed';
      partyId?: string | null;
      redeemServicePackId?: string | null;
      undoServicePackCredit?: boolean;
    }) => client.crm.groupSessions.checkIn(vars),
    onSuccess: () => {
      refreshSessions(sessionId ?? undefined);
      toast(t('roster.checkInSaved'), 'success');
    },
  });

  const promote = useMutation({
    mutationFn: (registrationId: string) => client.crm.groupSessions.promoteWaitlist({ registrationId }),
    onSuccess: () => {
      refreshSessions(sessionId ?? undefined);
      toast(t('roster.promotedToast'), 'success');
    },
  });

  const cancelReg = useMutation({
    mutationFn: (registrationId: string) => client.crm.groupSessions.cancelRegistration({ registrationId }),
    onSuccess: () => {
      refreshSessions(sessionId ?? undefined);
      toast(t('roster.cancelledRegToast'), 'success');
    },
  });

  const markDeposit = useMutation({
    mutationFn: (vars: { registrationId: string; waive?: boolean }) =>
      client.crm.groupSessions.markDepositPaid(vars),
    onSuccess: () => {
      refreshSessions(sessionId ?? undefined);
      toast(t('roster.depositUpdated'), 'success');
    },
  });

  const cancelSession = useMutation({
    mutationFn: () => client.crm.groupSessions.cancel({ sessionId: sessionId! }),
    onSuccess: () => {
      setCancelConfirmOpen(false);
      refreshSessions(sessionId ?? undefined);
      toast(t('cancelledToast'), 'success');
    },
  });

  const session = detail.data?.session ?? null;
  const registrations = detail.data?.registrations ?? [];
  const confirmedList = registrations.filter((r) => r.status === 'confirmed' || r.status === 'checked_in' || r.status === 'no_show');
  const waitlistedList = registrations
    .filter((r) => r.status === 'waitlisted')
    .sort((a, b) => (a.waitlistPosition ?? 9999) - (b.waitlistPosition ?? 9999));
  const cancelledDepositList = registrations.filter(
    (r) => r.status === 'cancelled' && (r.depositStatus === 'pending' || r.depositStatus === 'paid'),
  );

  return (
    <>
      <Sheet open={sessionId !== null} onOpenChange={(next) => !next && onClose()}>
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-2xl" data-testid="group-session-roster-sheet">
          <SheetHeader>
            <SheetTitle>{session?.title ?? t('roster.title')}</SheetTitle>
            <SheetDescription>
              {session
                ? `${whenOf({ start: session.startsAt, end: session.endsAt }, zone, locale)} · ${t('seatCounter', {
                    confirmed: String(session.confirmedCount),
                    max: String(session.maxAttendees),
                  })}`
                : ''}
            </SheetDescription>
          </SheetHeader>
          <SheetBody className="space-y-4">
            {detail.isPending ? (
              <TableSkeleton columns={3} rows={3} />
            ) : detail.error ? (
              <LoadError error={detail.error} refetch={detail.refetch} isFetching={detail.isFetching} />
            ) : session ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 p-3">
                  <div className="flex flex-wrap items-center gap-2 text-xs">
                    <Badge variant={session.status === 'cancelled' ? 'outline' : session.isFull ? 'warning' : 'success'}>
                      {session.status === 'cancelled'
                        ? t('statusCancelled')
                        : session.isFull
                          ? t('statusFull')
                          : t('remainingSeatsBadge', { remaining: String(session.remainingSeats) })}
                    </Badge>
                    <Badge variant="outline">
                      {t('checkedInBadge', { count: String(session.checkedInCount) })}
                    </Badge>
                    {session.waitlistCount > 0 && (
                      <Badge variant="secondary">
                        {t('waitlistBadge', { count: String(session.waitlistCount) })}
                      </Badge>
                    )}
                  </div>
                  {editor && session.status === 'scheduled' && (
                    <div className="flex flex-wrap gap-2">
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        onClick={() => setAddOpen((prev) => !prev)}
                        data-testid="group-session-add-attendee-toggle"
                      >
                        {t('roster.addAttendee')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className={PHONE_TARGET}
                        onClick={() => setCancelConfirmOpen(true)}
                      >
                        {t('cancelSession')}
                      </Button>
                    </div>
                  )}
                </div>

                {addOpen && editor && session.status === 'scheduled' && (
                  <Card className="block space-y-3 p-3" data-testid="group-session-add-attendee-form">
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor="gs-add-name">{t('roster.visitorName')}</Label>
                        <Input
                          id="gs-add-name"
                          value={addForm.name}
                          onChange={(e) => setAddForm({ ...addForm, name: e.target.value })}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="gs-add-email">{t('roster.visitorEmail')}</Label>
                        <Input
                          id="gs-add-email"
                          type="email"
                          value={addForm.email}
                          onChange={(e) => setAddForm({ ...addForm, email: e.target.value })}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="gs-add-phone">{t('roster.visitorPhone')}</Label>
                        <Input
                          id="gs-add-phone"
                          value={addForm.phone}
                          onChange={(e) => setAddForm({ ...addForm, phone: e.target.value })}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="gs-add-note">{t('roster.visitorNote')}</Label>
                        <Input
                          id="gs-add-note"
                          value={addForm.note}
                          onChange={(e) => setAddForm({ ...addForm, note: e.target.value })}
                        />
                      </div>
                    </div>
                    {registerStaff.error && <ErrorText>{errorMessage(registerStaff.error)}</ErrorText>}
                    <div className="flex justify-end gap-2">
                      <Button type="button" size="sm" variant="ghost" className={PHONE_TARGET} onClick={() => setAddOpen(false)}>
                        {tCommon('cancel')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        className={PHONE_TARGET}
                        loading={registerStaff.isPending}
                        disabled={!addForm.name.trim() || !addForm.email.trim()}
                        onClick={() => registerStaff.mutate()}
                      >
                        {t('roster.saveAttendee')}
                      </Button>
                    </div>
                  </Card>
                )}

                {(checkIn.error || promote.error || cancelReg.error || markDeposit.error) && (
                  <ErrorText>
                    {errorMessage(checkIn.error ?? promote.error ?? cancelReg.error ?? markDeposit.error)}
                  </ErrorText>
                )}

                <section className="space-y-2" aria-label={t('roster.confirmedHeading')}>
                  <h3 className="text-sm font-semibold text-foreground">
                    {t('roster.confirmedHeading')} ({confirmedList.length})
                  </h3>
                  {confirmedList.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t('roster.emptyConfirmed')}</p>
                  ) : (
                    <ul className="space-y-2">
                      {confirmedList.map((reg) => {
                        const selectedPackId =
                          packSelection[reg.id] ?? (reg.partyId !== null ? (reg.eligiblePacks[0]?.packId ?? '') : '');
                        return (
                          <li
                            key={reg.id}
                            className="space-y-2 rounded-lg border border-border bg-card p-3 text-sm"
                            data-testid="group-session-reg-row"
                          >
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="min-w-0">
                                <p className="font-medium text-foreground">
                                  {reg.visitorName ?? t('roster.erasedGuest')}
                                </p>
                                <p className="text-xs text-muted-foreground">
                                  {[reg.email, reg.phone].filter(Boolean).join(' · ')}
                                </p>
                                {reg.depositStatus !== 'none' && reg.depositPaymentCode && (
                                  <p
                                    className="font-mono text-xs text-muted-foreground tabular-nums"
                                    data-testid="group-session-deposit-code"
                                  >
                                    {t('roster.depositPaymentCode', { code: reg.depositPaymentCode })}
                                  </p>
                                )}
                              </div>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge
                                  variant={
                                    reg.status === 'checked_in'
                                      ? 'success'
                                      : reg.status === 'no_show'
                                        ? 'destructive'
                                        : 'secondary'
                                  }
                                >
                                  {t(`regStatus.${reg.status}`)}
                                </Badge>
                                {reg.creditLedgerId && (
                                  <Badge variant="outline">{t('roster.packRedeemedBadge')}</Badge>
                                )}
                                {reg.depositStatus !== 'none' && (
                                  <Badge
                                    variant={
                                      session.status === 'cancelled' && reg.depositStatus === 'paid'
                                        ? 'warning'
                                        : reg.depositStatus === 'paid'
                                          ? 'success'
                                          : 'warning'
                                    }
                                  >
                                    {session.status === 'cancelled' && reg.depositStatus === 'paid'
                                      ? t('roster.refundNeededBadge')
                                      : t(`depositStatus.${reg.depositStatus}`)}
                                    {reg.depositAmount ? ` · ${formatMoney(reg.depositAmount, locale, reg.depositCurrency || 'VND')}` : ''}
                                  </Badge>
                                )}
                              </div>
                            </div>
                            {editor && session.status === 'scheduled' && (
                              <div className="flex flex-wrap items-center gap-2 pt-1">
                                {reg.status !== 'checked_in' && (
                                  <>
                                    {reg.eligiblePacks.length > 0 && !reg.creditLedgerId && (
                                      <NativeSelect
                                        aria-label={t('roster.selectPackAria')}
                                        className="max-w-xs text-xs"
                                        value={selectedPackId}
                                        onChange={(e) =>
                                          setPackSelection((prev) => ({ ...prev, [reg.id]: e.target.value }))
                                        }
                                      >
                                        <NativeSelectOption value="">{t('roster.noPackRedeem')}</NativeSelectOption>
                                        {reg.eligiblePacks.map((pack) => (
                                          <NativeSelectOption key={pack.packId} value={pack.packId}>
                                            {pack.name} ({pack.remainingSessions}/{pack.totalSessions})
                                            {reg.partyId === null && reg.suggestedPartyName ? ` · ${reg.suggestedPartyName}` : ''}
                                          </NativeSelectOption>
                                        ))}
                                      </NativeSelect>
                                    )}
                                    <Button
                                      type="button"
                                      size="sm"
                                      className={PHONE_TARGET}
                                      disabled={checkIn.isPending}
                                      onClick={() =>
                                        checkIn.mutate({
                                          registrationId: reg.id,
                                          status: 'checked_in',
                                          ...(selectedPackId && !reg.creditLedgerId
                                            ? {
                                                redeemServicePackId: selectedPackId,
                                                ...(reg.partyId === null && reg.suggestedPartyId
                                                  ? { partyId: reg.suggestedPartyId }
                                                  : {}),
                                              }
                                            : {}),
                                        })
                                      }
                                      data-testid="group-session-checkin-btn"
                                    >
                                      {t('roster.checkInBtn')}
                                    </Button>
                                  </>
                                )}
                                {reg.status !== 'no_show' && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className={PHONE_TARGET}
                                    disabled={checkIn.isPending}
                                    onClick={() =>
                                      checkIn.mutate({
                                        registrationId: reg.id,
                                        status: 'no_show',
                                        ...(reg.creditLedgerId ? { undoServicePackCredit: true } : {}),
                                      })
                                    }
                                    data-testid="group-session-noshow-btn"
                                  >
                                    {t('roster.noShowBtn')}
                                  </Button>
                                )}
                                {reg.status !== 'confirmed' && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    className={PHONE_TARGET}
                                    disabled={checkIn.isPending}
                                    onClick={() =>
                                      checkIn.mutate({
                                        registrationId: reg.id,
                                        status: 'confirmed',
                                        ...(reg.creditLedgerId ? { undoServicePackCredit: true } : {}),
                                      })
                                    }
                                  >
                                    {t('roster.undoStatusBtn')}
                                  </Button>
                                )}
                                {reg.depositStatus === 'pending' && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className={PHONE_TARGET}
                                    disabled={markDeposit.isPending}
                                    onClick={() => markDeposit.mutate({ registrationId: reg.id })}
                                  >
                                    {t('roster.markDepositPaid')}
                                  </Button>
                                )}
                                {reg.status === 'confirmed' && (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="ghost"
                                    className={PHONE_TARGET}
                                    disabled={cancelReg.isPending}
                                    onClick={() => cancelReg.mutate(reg.id)}
                                  >
                                    {t('roster.cancelRegBtn')}
                                  </Button>
                                )}
                              </div>
                            )}
                            {editor && session.status === 'cancelled' && reg.depositStatus === 'pending' && (
                              <div className="flex flex-wrap items-center gap-2 pt-1">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className={PHONE_TARGET}
                                  disabled={markDeposit.isPending}
                                  onClick={() => markDeposit.mutate({ registrationId: reg.id })}
                                >
                                  {t('roster.markDepositPaid')}
                                </Button>
                              </div>
                            )}
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>

                <section className="space-y-2" aria-label={t('roster.waitlistHeading')}>
                  <h3 className="text-sm font-semibold text-foreground">
                    {t('roster.waitlistHeading')} ({waitlistedList.length})
                  </h3>
                  {waitlistedList.length === 0 ? (
                    <p className="text-xs text-muted-foreground">{t('roster.emptyWaitlist')}</p>
                  ) : (
                    <ul className="space-y-2">
                      {waitlistedList.map((reg) => (
                        <li
                          key={reg.id}
                          className="space-y-2 rounded-lg border border-border bg-muted/15 p-3 text-sm"
                          data-testid="group-session-waitlist-row"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="font-medium text-foreground">
                                #{reg.waitlistPosition ?? '-'} · {reg.visitorName ?? t('roster.erasedGuest')}
                              </p>
                              <p className="text-xs text-muted-foreground">
                                {[reg.email, reg.phone].filter(Boolean).join(' · ')}
                              </p>
                            </div>
                            {reg.waitlistOfferedAt && (
                              <Badge variant="outline">{t('roster.offeredBadge')}</Badge>
                            )}
                          </div>
                          {editor && session.status === 'scheduled' && (
                            <div className="flex flex-wrap gap-2">
                              <Button
                                type="button"
                                size="sm"
                                className={PHONE_TARGET}
                                disabled={promote.isPending || session.remainingSeats <= 0}
                                onClick={() => promote.mutate(reg.id)}
                                data-testid="group-session-promote-btn"
                              >
                                {t('roster.promoteBtn')}
                              </Button>
                              {session.remainingSeats > 0 && reg.email && (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className={PHONE_TARGET}
                                  onClick={() => setOfferTarget(reg)}
                                  data-testid="group-session-offer-open-btn"
                                >
                                  {t('roster.offerSeatBtn')}
                                </Button>
                              )}
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className={PHONE_TARGET}
                                disabled={cancelReg.isPending}
                                onClick={() => cancelReg.mutate(reg.id)}
                              >
                                {t('roster.cancelRegBtn')}
                              </Button>
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </section>

                {cancelledDepositList.length > 0 && (
                  <section className="space-y-2" data-testid="group-session-cancelled-deposits">
                    <h3 className="text-xs font-semibold tracking-wide text-muted-foreground">
                      {t('roster.cancelledDepositsHeading')} ({cancelledDepositList.length})
                    </h3>
                    {markDeposit.error && <ErrorText>{errorMessage(markDeposit.error)}</ErrorText>}
                    <ul className="space-y-2">
                      {cancelledDepositList.map((reg) => (
                        <li
                          key={reg.id}
                          className="space-y-2 rounded-lg border border-border bg-muted/10 p-3"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-sm font-medium text-foreground">
                                {reg.visitorName ?? t('roster.erasedGuest')}
                              </p>
                              <p className="text-xs text-muted-foreground">
                                {[reg.email, reg.phone].filter(Boolean).join(' · ') || '-'}
                              </p>
                              {reg.depositPaymentCode && (
                                <p
                                  className="font-mono text-xs text-muted-foreground tabular-nums"
                                  data-testid="group-session-cancelled-deposit-code"
                                >
                                  {t('roster.depositPaymentCode', { code: reg.depositPaymentCode })}
                                </p>
                              )}
                            </div>
                            <Badge variant={reg.depositStatus === 'paid' ? 'warning' : 'outline'}>
                              {reg.depositStatus === 'paid'
                                ? t('roster.refundNeededBadge')
                                : t('roster.depositHoldExpiredBadge')}
                            </Badge>
                          </div>
                          {editor &&
                            (session.status === 'scheduled' || session.status === 'cancelled') &&
                            reg.depositStatus === 'pending' && (
                            <div className="flex flex-wrap items-center gap-2">
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className={PHONE_TARGET}
                                disabled={markDeposit.isPending}
                                onClick={() => markDeposit.mutate({ registrationId: reg.id })}
                              >
                                {t('roster.markDepositPaid')}
                              </Button>
                            </div>
                          )}
                        </li>
                      ))}
                    </ul>
                  </section>
                )}
              </>
            ) : null}
          </SheetBody>
          <SheetFooter>
            <Button type="button" variant="outline" className={PHONE_TARGET} onClick={onClose}>
              {tCommon('close')}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>

      {sessionId && (
        <WaitlistOfferDialog
          registration={offerTarget}
          sessionId={sessionId}
          onClose={() => setOfferTarget(null)}
        />
      )}

      <Dialog open={cancelConfirmOpen} onOpenChange={(next) => !next && setCancelConfirmOpen(false)}>
        <DialogContent variant="destructive" closeLabel={tCommon('close')}>
          <DialogHeader>
            <DialogTitle>{t('cancelSession')}</DialogTitle>
            <DialogDescription>
              {session && (session.confirmedCount > 0 || session.waitlistCount > 0)
                ? t('cancelSessionConfirmWithAttendees', {
                    confirmed: String(session.confirmedCount),
                    paid: String(
                      (detail.data?.registrations ?? []).filter((r) => r.depositStatus === 'paid').length,
                    ),
                    waitlist: String(session.waitlistCount),
                  })
                : t('cancelSessionConfirm')}
            </DialogDescription>
          </DialogHeader>
          {cancelSession.error && <ErrorText>{errorMessage(cancelSession.error)}</ErrorText>}
          <DialogFooter>
            <Button type="button" variant="outline" className={PHONE_TARGET} onClick={() => setCancelConfirmOpen(false)}>
              {tCommon('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className={PHONE_TARGET}
              loading={cancelSession.isPending}
              onClick={() => cancelSession.mutate()}
            >
              {t('cancelSessionYes')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

export function GroupSessionsTab({
  eventTypes,
  zone,
  editor,
  manager,
  currentUserId,
  onOpenEventTypes,
}: {
  eventTypes: readonly EventType[];
  zone: string;
  editor: boolean;
  manager: boolean;
  currentUserId: string | null;
  onOpenEventTypes: () => void;
}) {
  const t = useTranslations('bookings.groupSessions');
  const { locale } = useLocaleSetting();
  const [period, setPeriod] = useState<SessionPeriod>('upcoming');
  const [createOpen, setCreateOpen] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [promoTarget, setPromoTarget] = useState<GroupSessionView | null>(null);
  const canAccessSession = (s: GroupSessionView) =>
    editor && (manager || (currentUserId !== null && s.hostUserId === currentUserId));

  const groupTypes = useMemo(
    () => eventTypes.filter((et) => et.active && (et.maxAttendees ?? 1) > 1),
    [eventTypes],
  );

  const list = useQuery(orpc.crm.groupSessions.list.queryOptions({ input: { period, limit: 100 } }));
  const sessions = list.data?.sessions ?? [];

  return (
    <div className="space-y-3" data-testid="group-sessions-tab">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Tabs value={period} onValueChange={(v) => setPeriod(v as SessionPeriod)}>
          <TabsList>
            <TabsTrigger value="upcoming" className={PHONE_TARGET}>
              {t('periodUpcoming')}
            </TabsTrigger>
            <TabsTrigger value="past" className={PHONE_TARGET}>
              {t('periodPast')}
            </TabsTrigger>
            <TabsTrigger value="all" className={PHONE_TARGET}>
              {t('periodAll')}
            </TabsTrigger>
          </TabsList>
        </Tabs>
        {editor && (
          <Button
            type="button"
            size="sm"
            className={PHONE_TARGET}
            disabled={groupTypes.length === 0}
            onClick={() => setCreateOpen(true)}
            data-testid="group-session-create-open"
          >
            {t('createButton')}
          </Button>
        )}
      </div>

      {groupTypes.length === 0 && sessions.length === 0 && !list.isPending ? (
        <Empty
          title={t('noGroupEventTypesTitle')}
          hint={t('noGroupEventTypesHint')}
          action={
            editor ? (
              <Button type="button" size="sm" variant="outline" className={PHONE_TARGET} onClick={onOpenEventTypes}>
                {t('openEventTypesAction')}
              </Button>
            ) : undefined
          }
        />
      ) : list.isPending ? (
        <TableSkeleton columns={5} rows={3} />
      ) : list.error ? (
        <LoadError error={list.error} refetch={list.refetch} isFetching={list.isFetching} />
      ) : sessions.length === 0 ? (
        <Empty title={t('emptySessions')} />
      ) : (
        <DataTable stacked head={[t('colWhen'), t('colSession'), t('colCapacity'), t('colStatus'), '']}>
          {sessions.map((s) => (
            <TableRow key={s.id} data-testid="group-session-row">
              <TableCell className="text-sm font-medium text-foreground">
                {whenOf({ start: s.startsAt, end: s.endsAt }, zone, locale)}
              </TableCell>
              <TableCell className="text-sm">
                <p className="font-medium text-foreground">{s.title}</p>
                <p className="text-xs text-muted-foreground">{s.eventTypeTitle}</p>
              </TableCell>
              <TableCell className="text-sm tabular-nums">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={s.isFull ? 'warning' : 'secondary'}>
                    {t('seatCounter', { confirmed: String(s.confirmedCount), max: String(s.maxAttendees) })}
                  </Badge>
                  {s.waitlistCount > 0 && (
                    <Badge variant="outline">{t('waitlistBadge', { count: String(s.waitlistCount) })}</Badge>
                  )}
                  {s.underbooked48h && (
                    <Badge variant="warning" data-testid="group-session-underbooked-badge">
                      {t('underbooked48hBadge')}
                    </Badge>
                  )}
                </div>
              </TableCell>
              <TableCell className="text-sm">
                <Badge variant={s.status === 'cancelled' ? 'outline' : 'success'}>
                  {s.status === 'cancelled' ? t('statusCancelled') : t('statusScheduled')}
                </Badge>
              </TableCell>
              <TableCell className="text-right">
                <div className="flex flex-wrap justify-end gap-1.5">
                  {canAccessSession(s) && (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className={PHONE_TARGET}
                      onClick={() => setSelectedSessionId(s.id)}
                      data-testid="group-session-open-roster"
                    >
                      {t('openRoster')}
                    </Button>
                  )}
                  {canAccessSession(s) && s.status === 'scheduled' && s.remainingSeats > 0 && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className={PHONE_TARGET}
                      onClick={() => setPromoTarget(s)}
                      data-testid="group-session-open-promo"
                    >
                      {t('promoButton')}
                    </Button>
                  )}
                </div>
              </TableCell>
            </TableRow>
          ))}
        </DataTable>
      )}

      {createOpen && (
        <CreateSessionDialog
          open={createOpen}
          groupTypes={groupTypes}
          onClose={() => setCreateOpen(false)}
          onCreated={(created) => setSelectedSessionId(created.id)}
        />
      )}

      <RosterSheet
        sessionId={selectedSessionId}
        zone={zone}
        editor={editor}
        onClose={() => setSelectedSessionId(null)}
      />

      <PromoDraftDialog session={promoTarget} onClose={() => setPromoTarget(null)} />
    </div>
  );
}
