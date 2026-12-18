// SPDX-License-Identifier: AGPL-3.0-only
// Deal-scoped and contact-scoped manual activity logging (meetings, calls, notes) with unified chronological timeline (#9550).
// Works 100% deterministically with AI off; never invokes AI models or renders coworker chat triggers.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  CRM_ACTIVITY_ATTENDEES_MAX,
  CRM_ACTIVITY_ATTENDEE_NAME_MAX,
  CRM_ACTIVITY_ATTENDEE_ROLE_MAX,
  CRM_ACTIVITY_CHANNELS,
  CRM_ACTIVITY_DURATION_MAX,
  CRM_ACTIVITY_KINDS,
  CRM_ACTIVITY_NEXT_STEP_MAX,
  CRM_ACTIVITY_OUTCOMES,
  CRM_ACTIVITY_SUMMARY_MAX,
  CRM_ACTIVITY_TITLE_MAX,
  CRM_TIMELINE_FILTERS,
  type ActivityAttendee,
  type CrmActivityChannel,
  type CrmActivityCursor,
  type CrmActivityItem,
  type CrmActivityKind,
  type CrmActivityOutcome,
  type CrmDealTimeline,
  type CrmDealTimelineItem,
  type CrmPartyActivityPage,
  type CrmTimelineCursor,
  type CrmTimelineFilter,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { formatDate, formatMoney } from '../lib/format.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { Empty, ErrorText, LoadError, MoneyText, RowsSkeleton } from './ui.tsx';

export type DealActivityTimelineProps =
  | { mode: 'deal'; dealId: string; partyId: string; partyName: string; canEdit: boolean }
  | { mode: 'party'; partyId: string; partyName: string; canEdit: boolean };

interface ComposerState {
  editingId: string | null;
  kind: CrmActivityKind;
  channel: CrmActivityChannel | '';
  title: string;
  occurredAtLocal: string;
  durationMin: string;
  outcome: CrmActivityOutcome | '';
  attendees: ActivityAttendee[];
  summary: string;
  nextStepText: string;
  nextStepDueOn: string;
  createNextStepTask: boolean;
}

const TIMELINE_LIMIT = 25;
const PARTY_ACTIVITY_LIMIT = 20;

function toLocalDateTimeInputValue(isoString?: string): string {
  const d = isoString ? new Date(isoString) : new Date();
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromLocalDateTimeInputValue(localValue: string): string | undefined {
  if (!localValue.trim()) return undefined;
  const parsed = new Date(localValue);
  if (Number.isNaN(parsed.getTime())) return undefined;
  return parsed.toISOString();
}

function emptyComposer(kind: CrmActivityKind = 'meeting'): ComposerState {
  return {
    editingId: null,
    kind,
    channel: kind === 'call' ? 'phone' : kind === 'meeting' ? 'in_person' : '',
    title: '',
    occurredAtLocal: toLocalDateTimeInputValue(),
    durationMin: '',
    outcome: '',
    attendees: [],
    summary: '',
    nextStepText: '',
    nextStepDueOn: '',
    createNextStepTask: false,
  };
}

function composerFromItem(item: CrmActivityItem): ComposerState {
  return {
    editingId: item.id,
    kind: item.kind,
    channel: item.channel ?? '',
    title: item.title,
    occurredAtLocal: toLocalDateTimeInputValue(item.occurredAt),
    durationMin: item.durationMin === null ? '' : String(item.durationMin),
    outcome: item.outcome ?? '',
    attendees: [...item.attendees],
    summary: item.summary,
    nextStepText: item.nextStepText ?? '',
    nextStepDueOn: item.nextStepDueOn ?? '',
    createNextStepTask: false,
  };
}

function invalidateActivityQueries() {
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.timeline.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.activities.byParty.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.get.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.board.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.crm.deals.list.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.parties.timeline.key() });
}

function ActivityComposer({
  initial,
  dealId,
  partyId,
  existingLinkedTaskId,
  onDone,
  onCancel,
}: {
  initial: ComposerState;
  dealId: string | null;
  partyId: string;
  existingLinkedTaskId: string | null;
  onDone: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations('deals.timeline');
  const formId = useId();
  const [draft, setDraft] = useState<ComposerState>(initial);
  const [attendeeName, setAttendeeName] = useState('');
  const [attendeeRole, setAttendeeRole] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const save = useMutation({
    mutationFn: async () => {
      const occurredAtChanged = draft.occurredAtLocal !== initial.occurredAtLocal;
      const occurredAt = fromLocalDateTimeInputValue(draft.occurredAtLocal);
      const parsedDuration = draft.durationMin.trim() === '' ? null : Number.parseInt(draft.durationMin.trim(), 10);
      const durationMin = parsedDuration !== null && !Number.isNaN(parsedDuration) ? parsedDuration : null;
      const nextStepText = draft.nextStepText.trim() === '' ? null : draft.nextStepText.trim();
      const nextStepDueOn = draft.nextStepDueOn.trim() === '' ? null : draft.nextStepDueOn.trim();
      const channel = draft.channel === '' ? null : draft.channel;
      const outcome = draft.outcome === '' ? null : draft.outcome;

      if (draft.editingId) {
        return client.crm.activities.update({
          activityId: draft.editingId,
          kind: draft.kind,
          channel,
          title: draft.title.trim(),
          ...(occurredAtChanged && occurredAt ? { occurredAt } : {}),
          durationMin,
          attendees: draft.attendees,
          outcome,
          summary: draft.summary.trim(),
          nextStepText,
          nextStepDueOn,
          ...(existingLinkedTaskId === null && draft.createNextStepTask ? { createNextStepTask: true } : {}),
        });
      }

      return client.crm.activities.create({
        partyId,
        ...(dealId ? { dealId } : {}),
        kind: draft.kind,
        channel,
        title: draft.title.trim(),
        ...(occurredAt ? { occurredAt } : {}),
        durationMin,
        attendees: draft.attendees,
        outcome,
        summary: draft.summary.trim(),
        nextStepText,
        nextStepDueOn,
        createNextStepTask: draft.createNextStepTask,
      });
    },
    onSuccess: () => {
      setLocalError(null);
      invalidateActivityQueries();
      onDone();
    },
    onError: (err) => setLocalError(errorMessage(err)),
  });

  const addAttendee = () => {
    const name = attendeeName.trim();
    if (!name || draft.attendees.length >= CRM_ACTIVITY_ATTENDEES_MAX) return;
    const role = attendeeRole.trim();
    setDraft((prev) => ({
      ...prev,
      attendees: [...prev.attendees, role ? { name, role } : { name }],
    }));
    setAttendeeName('');
    setAttendeeRole('');
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!draft.title.trim()) return;
    save.mutate();
  };

  const canCreateTask = existingLinkedTaskId === null && draft.nextStepText.trim().length > 0;

  return (
    <Card className="p-4" data-testid="activity-composer">
      <form onSubmit={handleSubmit} className="space-y-3">
        <p className="text-sm font-medium text-foreground">
          {draft.editingId ? t('form.editHeading') : t('form.newHeading')}
        </p>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${formId}-kind`}>{t('form.kindLabel')}</Label>
            <NativeSelect
              id={`${formId}-kind`}
              value={draft.kind}
              onChange={(e) => setDraft((prev) => ({ ...prev, kind: e.target.value as CrmActivityKind }))}
              className={PHONE_TARGET}
              data-testid="activity-kind-select"
            >
              {CRM_ACTIVITY_KINDS.map((k) => (
                <NativeSelectOption key={k} value={k}>
                  {t(`kinds.${k}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="space-y-1">
            <Label htmlFor={`${formId}-channel`}>{t('form.channelLabel')}</Label>
            <NativeSelect
              id={`${formId}-channel`}
              value={draft.channel}
              onChange={(e) => setDraft((prev) => ({ ...prev, channel: e.target.value as CrmActivityChannel | '' }))}
              className={PHONE_TARGET}
              data-testid="activity-channel-select"
            >
              <NativeSelectOption value="">{t('channels.none')}</NativeSelectOption>
              {CRM_ACTIVITY_CHANNELS.map((ch) => (
                <NativeSelectOption key={ch} value={ch}>
                  {t(`channels.${ch}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>

        <div className="space-y-1">
          <Label htmlFor={`${formId}-title`}>{t('form.titleLabel')}</Label>
          <Input
            id={`${formId}-title`}
            value={draft.title}
            onChange={(e) => setDraft((prev) => ({ ...prev, title: e.target.value }))}
            placeholder={t('form.titlePlaceholder')}
            maxLength={CRM_ACTIVITY_TITLE_MAX}
            required
            className={PHONE_TARGET}
            data-testid="activity-title-input"
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-3">
          <div className="space-y-1 sm:col-span-1">
            <Label htmlFor={`${formId}-occurred`}>{t('form.occurredAtLabel')}</Label>
            <Input
              id={`${formId}-occurred`}
              type="datetime-local"
              value={draft.occurredAtLocal}
              onChange={(e) => setDraft((prev) => ({ ...prev, occurredAtLocal: e.target.value }))}
              className={PHONE_TARGET}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${formId}-duration`}>{t('form.durationLabel')}</Label>
            <Input
              id={`${formId}-duration`}
              type="number"
              min={0}
              max={CRM_ACTIVITY_DURATION_MAX}
              value={draft.durationMin}
              onChange={(e) => setDraft((prev) => ({ ...prev, durationMin: e.target.value }))}
              placeholder={t('form.durationPlaceholder')}
              className={PHONE_TARGET}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${formId}-outcome`}>{t('form.outcomeLabel')}</Label>
            <NativeSelect
              id={`${formId}-outcome`}
              value={draft.outcome}
              onChange={(e) => setDraft((prev) => ({ ...prev, outcome: e.target.value as CrmActivityOutcome | '' }))}
              className={PHONE_TARGET}
              data-testid="activity-outcome-select"
            >
              <NativeSelectOption value="">{t('outcomes.none')}</NativeSelectOption>
              {CRM_ACTIVITY_OUTCOMES.map((o) => (
                <NativeSelectOption key={o} value={o}>
                  {t(`outcomes.${o}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>

        <div className="space-y-1.5">
          <Label htmlFor={`${formId}-att-name`}>{t('form.attendeesLabel')}</Label>
          {draft.attendees.length > 0 && (
            <div className="flex flex-wrap gap-1.5">
              {draft.attendees.map((person, index) => (
                <Badge key={`${person.name}-${index}`} variant="secondary" className="gap-1.5">
                  <span>{person.role ? `${person.name} (${person.role})` : person.name}</span>
                  <button
                    type="button"
                    aria-label={t('form.removeAttendee', { name: person.name })}
                    onClick={() =>
                      setDraft((prev) => ({
                        ...prev,
                        attendees: prev.attendees.filter((_, idx) => idx !== index),
                      }))
                    }
                    className="rounded px-1 text-xs hover:text-destructive focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:inline-flex max-md:min-h-11 max-md:min-w-11 max-md:items-center max-md:justify-center"
                  >
                    x
                  </button>
                </Badge>
              ))}
            </div>
          )}
          <div className="flex flex-wrap gap-2">
            <Input
              id={`${formId}-att-name`}
              value={attendeeName}
              onChange={(e) => setAttendeeName(e.target.value)}
              placeholder={t('form.attendeeNamePlaceholder')}
              className={`min-w-36 flex-1 ${PHONE_TARGET}`}
              maxLength={CRM_ACTIVITY_ATTENDEE_NAME_MAX}
            />
            <Label htmlFor={`${formId}-att-role`} className="sr-only">
              {t('form.attendeeRoleLabel')}
            </Label>
            <Input
              id={`${formId}-att-role`}
              value={attendeeRole}
              onChange={(e) => setAttendeeRole(e.target.value)}
              placeholder={t('form.attendeeRolePlaceholder')}
              className={`min-w-32 flex-1 ${PHONE_TARGET}`}
              maxLength={CRM_ACTIVITY_ATTENDEE_ROLE_MAX}
            />
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              disabled={!attendeeName.trim() || draft.attendees.length >= CRM_ACTIVITY_ATTENDEES_MAX}
              onClick={addAttendee}
            >
              {t('form.addAttendee')}
            </Button>
          </div>
        </div>

        <div className="space-y-1">
          <Label htmlFor={`${formId}-summary`}>{t('form.summaryLabel')}</Label>
          <Textarea
            id={`${formId}-summary`}
            value={draft.summary}
            onChange={(e) => setDraft((prev) => ({ ...prev, summary: e.target.value }))}
            placeholder={t('form.summaryPlaceholder')}
            rows={3}
            maxLength={CRM_ACTIVITY_SUMMARY_MAX}
            data-testid="activity-summary-input"
          />
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <Label htmlFor={`${formId}-next-step`}>{t('form.nextStepLabel')}</Label>
            <Input
              id={`${formId}-next-step`}
              value={draft.nextStepText}
              onChange={(e) => {
                const value = e.target.value;
                setDraft((prev) => ({
                  ...prev,
                  nextStepText: value,
                  createNextStepTask: value.trim() ? prev.createNextStepTask : false,
                }));
              }}
              placeholder={t('form.nextStepPlaceholder')}
              maxLength={CRM_ACTIVITY_NEXT_STEP_MAX}
              className={PHONE_TARGET}
              data-testid="activity-next-step-input"
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor={`${formId}-due`}>{t('form.nextStepDueLabel')}</Label>
            <Input
              id={`${formId}-due`}
              type="date"
              value={draft.nextStepDueOn}
              onChange={(e) => setDraft((prev) => ({ ...prev, nextStepDueOn: e.target.value }))}
              className={PHONE_TARGET}
            />
          </div>
        </div>

        {existingLinkedTaskId === null && (
          <label className="inline-flex min-h-11 cursor-pointer items-center gap-2 text-sm text-foreground">
            <Checkbox
              checked={draft.createNextStepTask}
              disabled={!canCreateTask}
              onCheckedChange={(checked) => setDraft((prev) => ({ ...prev, createNextStepTask: checked === true }))}
              data-testid="activity-create-task-checkbox"
            />
            <span>{t('form.createTaskLabel')}</span>
          </label>
        )}

        {localError && <ErrorText>{localError}</ErrorText>}

        <div className="flex flex-wrap items-center gap-2">
          <Button type="submit" size="sm" className={PHONE_TARGET} disabled={!draft.title.trim() || save.isPending} data-testid="activity-save-btn">
            {save.isPending ? t('form.saving') : t('form.save')}
          </Button>
          <Button type="button" variant="ghost" size="sm" className={PHONE_TARGET} onClick={onCancel} disabled={save.isPending}>
            {t('form.cancel')}
          </Button>
        </div>
      </form>
    </Card>
  );
}

function ActivityEntryCard({
  item,
  slug,
  showDealBadge,
  confirmDeleteId,
  onEdit,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
  deleting,
}: {
  item: CrmActivityItem;
  slug: string;
  showDealBadge: boolean;
  confirmDeleteId: string | null;
  onEdit: (item: CrmActivityItem) => void;
  onRequestDelete: (id: string) => void;
  onConfirmDelete: (id: string) => void;
  onCancelDelete: () => void;
  deleting: boolean;
}) {
  const t = useTranslations('deals.timeline');
  const f = useFormat();
  const { locale } = useLocaleSetting();
  const attendeesText = item.attendees.map((a) => (a.role ? `${a.name} (${a.role})` : a.name)).join(', ');

  return (
    <Card className="space-y-2 p-3 text-sm" data-testid="crm-activity-entry" data-kind={item.kind}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1.5">
          <Badge variant="secondary">{t(`kinds.${item.kind}`)}</Badge>
          {item.channel && <Badge variant="outline">{t(`channels.${item.channel}`)}</Badge>}
          {item.outcome && <Badge variant="outline">{t(`outcomes.${item.outcome}`)}</Badge>}
          {showDealBadge && item.dealTitle && (
            <Badge variant="outline">{t('linkedDealBadge', { title: item.dealTitle })}</Badge>
          )}
        </div>
        <time dateTime={item.occurredAt} className="text-xs text-muted-foreground">
          {f.dateTime(item.occurredAt)}
          {item.durationMin !== null ? ` · ${t('durationMinutes', { count: String(item.durationMin) })}` : ''}
        </time>
      </div>

      <p className="font-medium text-foreground">{item.title}</p>

      {attendeesText && <p className="text-xs text-muted-foreground">{t('attendeesList', { list: attendeesText })}</p>}

      {item.summary && <p className="whitespace-pre-line text-foreground">{item.summary}</p>}

      {item.nextStepText && (
        <div className="flex flex-wrap items-center gap-2 rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5 text-xs">
          <span className="font-medium text-foreground">{t('nextStepLine', { text: item.nextStepText })}</span>
          {item.nextStepDueOn && <span className="text-muted-foreground">{t('dueOn', { date: formatDate(item.nextStepDueOn, locale) })}</span>}
          {item.linkedTaskId && (
            <Link to="/$slug/tasks/$id" params={{ slug, id: item.linkedTaskId }} className={`font-medium text-link underline underline-offset-4 ${PHONE_TARGET}`}>
              {t('linkedTaskLink')}
            </Link>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
        <span className="text-xs text-subtle-foreground">
          {item.createdByName ? t('byAuthor', { name: item.createdByName }) : ''}
        </span>
        {(item.canEdit || item.canDelete) && (
          <div className="flex flex-wrap items-center gap-1">
            {item.canEdit && (
              <Button type="button" variant="ghost" size="sm" className={PHONE_TARGET} onClick={() => onEdit(item)} data-testid="activity-edit-btn">
                {t('edit')}
              </Button>
            )}
            {item.canDelete &&
              (confirmDeleteId === item.id ? (
                <>
                  <Button
                    type="button"
                    variant="destructive"
                    size="sm"
                    className={PHONE_TARGET}
                    disabled={deleting}
                    onClick={() => onConfirmDelete(item.id)}
                    data-testid="activity-confirm-delete-btn"
                  >
                    {t('confirmDelete')}
                  </Button>
                  <Button type="button" variant="ghost" size="sm" className={PHONE_TARGET} disabled={deleting} onClick={onCancelDelete}>
                    {t('cancelDelete')}
                  </Button>
                </>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={PHONE_TARGET}
                  onClick={() => onRequestDelete(item.id)}
                  data-testid="activity-delete-btn"
                >
                  {t('delete')}
                </Button>
              ))}
          </div>
        )}
      </div>
    </Card>
  );
}

function DealEventCard({ item, slug }: { item: Exclude<CrmDealTimelineItem, { source: 'activity' }>; slug: string }) {
  const t = useTranslations('deals.timeline');
  const tm = useTranslations('meetings');
  const tb = useTranslations('bookings');
  const tc = useTranslations('conversations');
  const tq = useTranslations('quotes');
  const f = useFormat();
  const { locale } = useLocaleSetting();

  if (item.source === 'ai_meeting') {
    return (
      <Card className="space-y-1 p-3 text-sm" data-testid="timeline-ai-meeting">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline">{t('sources.ai_meeting')}</Badge>
            <Badge variant="outline">{item.visibility === 'org' ? tm('badgeOrg') : tm('badgeAttendees')}</Badge>
            {item.decisions > 0 && <Badge variant="outline">{t('decisionsCount', { count: String(item.decisions) })}</Badge>}
            {item.openItems > 0 && <Badge variant="outline">{t('openItemsCount', { count: String(item.openItems) })}</Badge>}
          </div>
          <time dateTime={item.at} className="text-xs text-muted-foreground">
            {f.dateTime(item.at)}
          </time>
        </div>
        <Link to="/$slug/meetings/$id" params={{ slug, id: item.meetingId }} className={`inline-flex items-center font-medium text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}>
          {item.title}
        </Link>
      </Card>
    );
  }

  if (item.source === 'booking') {
    return (
      <Card className="space-y-1 p-3 text-sm" data-testid="timeline-booking">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline">{t('sources.booking')}</Badge>
            <Badge variant="outline">{tb(`status.${item.status}`)}</Badge>
          </div>
          <time dateTime={item.at} className="text-xs text-muted-foreground">
            {f.dateTime(item.startsAt)}
          </time>
        </div>
        <p className="font-medium text-foreground">{item.eventTitle}</p>
        {item.visitorName && <p className="text-xs text-muted-foreground">{t('bookingVisitor', { name: item.visitorName })}</p>}
      </Card>
    );
  }

  if (item.source === 'conversation') {
    return (
      <Card className="space-y-1 p-3 text-sm" data-testid="timeline-conversation">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline">{t('sources.conversation')}</Badge>
            <Badge variant="outline">{tc(`kind.${item.kind}`)}</Badge>
            <Badge variant="outline">{tc(`status.${item.status}`)}</Badge>
          </div>
          <time dateTime={item.at} className="text-xs text-muted-foreground">
            {f.dateTime(item.at)}
          </time>
        </div>
        <Link to="/$slug/social/inbox" params={{ slug }} search={{ c: item.conversationId }} className={`inline-flex items-center font-medium text-link underline-offset-4 hover:underline ${PHONE_TARGET}`}>
          {item.channelName}
        </Link>
      </Card>
    );
  }

  if (item.source === 'quote') {
    return (
      <Card className="space-y-1 p-3 text-sm" data-testid="timeline-quote">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline">{t('sources.quote')}</Badge>
            <Badge variant="outline">{tq(`status.${item.status}`)}</Badge>
          </div>
          <time dateTime={item.at} className="text-xs text-muted-foreground">
            {f.dateTime(item.at)}
          </time>
        </div>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="font-medium text-foreground">
            {t('quoteLabel', { number: item.number ?? t('quoteDraftNumber'), revision: String(item.revision) })}
          </span>
          <MoneyText className="font-medium text-foreground">{formatMoney(item.total, locale, 'VND')}</MoneyText>
        </div>
        <p className="text-xs text-muted-foreground">{t('validUntil', { date: formatDate(item.validUntil, locale) })}</p>
      </Card>
    );
  }

  if (item.source === 'sales_order') {
    return (
      <Card className="space-y-1 p-3 text-sm" data-testid="timeline-sales-order">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant="outline">{t('sources.sales_order')}</Badge>
            <Badge variant="outline">{tq(`orders.status.${item.status}`)}</Badge>
          </div>
          <time dateTime={item.at} className="text-xs text-muted-foreground">
            {f.dateTime(item.at)}
          </time>
        </div>
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <span className="font-medium text-foreground">{t('orderLabel', { number: item.number })}</span>
          <MoneyText className="font-medium text-foreground">{formatMoney(item.total, locale, 'VND')}</MoneyText>
        </div>
      </Card>
    );
  }

  const eventLabel =
    item.eventKind === 'deal.created'
      ? t('eventCreated')
      : item.eventKind === 'deal.won'
        ? t('eventWon', { stage: item.stageName ?? '' })
        : item.eventKind === 'deal.lost'
          ? t('eventLost', { stage: item.stageName ?? '' })
          : item.eventKind === 'deal.next_step_raised'
            ? t('eventNextStepRaised', { reason: item.nextStepReason ? t(`nextStepReasons.${item.nextStepReason}`) : '' })
            : t('eventNextStepResolved', { reason: item.nextStepReason ? t(`nextStepReasons.${item.nextStepReason}`) : '' });

  return (
    <Card className="space-y-1 p-3 text-sm" data-testid="timeline-deal-event">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Badge variant="outline">{t('sources.deal_event')}</Badge>
        <time dateTime={item.at} className="text-xs text-muted-foreground">
          {f.dateTime(item.at)}
        </time>
      </div>
      <p className="text-foreground">{eventLabel}</p>
      {item.lostReason && <p className="text-xs text-muted-foreground">{t('eventLostReason', { reason: item.lostReason })}</p>}
    </Card>
  );
}

export function DealActivityTimeline(props: DealActivityTimelineProps) {
  const t = useTranslations('deals.timeline');
  const { slug } = useParams({ strict: false }) as { slug: string };
  const [filter, setFilter] = useState<CrmTimelineFilter>('all');
  const [partyKind, setPartyKind] = useState<CrmActivityKind | ''>('');
  const [composer, setComposer] = useState<ComposerState | null>(null);
  const [editingLinkedTaskId, setEditingLinkedTaskId] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [extraDealPages, setExtraDealPages] = useState<CrmDealTimelineItem[]>([]);
  const [dealCursor, setDealCursor] = useState<CrmTimelineCursor | null>(null);
  const [dealPaged, setDealPaged] = useState(false);
  const [loadingMoreDeal, setLoadingMoreDeal] = useState(false);
  const [loadMoreDealError, setLoadMoreDealError] = useState<string | null>(null);
  const [extraPartyPages, setExtraPartyPages] = useState<CrmActivityItem[]>([]);
  const [partyCursor, setPartyCursor] = useState<CrmActivityCursor | null>(null);
  const [partyPaged, setPartyPaged] = useState(false);
  const [loadingMoreParty, setLoadingMoreParty] = useState(false);
  const [loadMorePartyError, setLoadMorePartyError] = useState<string | null>(null);
  const dealLoadGenRef = useRef(0);
  const partyLoadGenRef = useRef(0);

  const dealId = props.mode === 'deal' ? props.dealId : null;

  useEffect(() => {
    setComposer(null);
    setEditingLinkedTaskId(null);
    setConfirmDeleteId(null);
    setDeleteError(null);
  }, [props.mode, props.partyId, dealId]);

  const dealTimelineQuery = useQuery({
    ...orpc.crm.deals.timeline.queryOptions({
      input: { dealId: dealId ?? '00000000-0000-0000-0000-000000000000', filter, limit: TIMELINE_LIMIT },
    }),
    enabled: props.mode === 'deal',
  });

  const partyActivityQuery = useQuery({
    ...orpc.crm.activities.byParty.queryOptions({
      input: {
        partyId: props.partyId,
        ...(partyKind ? { kind: partyKind } : {}),
        limit: PARTY_ACTIVITY_LIMIT,
      },
    }),
    enabled: props.mode === 'party',
  });

  const resetDealPaging = useCallback(() => {
    dealLoadGenRef.current += 1;
    setExtraDealPages([]);
    setDealCursor(null);
    setDealPaged(false);
    setLoadingMoreDeal(false);
    setLoadMoreDealError(null);
  }, []);

  const resetPartyPaging = useCallback(() => {
    partyLoadGenRef.current += 1;
    setExtraPartyPages([]);
    setPartyCursor(null);
    setPartyPaged(false);
    setLoadingMoreParty(false);
    setLoadMorePartyError(null);
  }, []);

  // Reset appended pages only when query identity changes, not on background refetches (#9642).
  useEffect(() => {
    resetDealPaging();
  }, [props.mode, props.partyId, dealId, filter, resetDealPaging]);

  useEffect(() => {
    resetPartyPaging();
  }, [props.mode, props.partyId, partyKind, resetPartyPaging]);

  const deleteMutation = useMutation({
    mutationFn: (activityId: string) => client.crm.activities.delete({ activityId }),
    onSuccess: () => {
      setConfirmDeleteId(null);
      setDeleteError(null);
      resetDealPaging();
      resetPartyPaging();
      invalidateActivityQueries();
    },
    onError: (err) => setDeleteError(errorMessage(err)),
  });

  const openNewComposer = () => {
    setEditingLinkedTaskId(null);
    setComposer(emptyComposer('meeting'));
  };

  const openEditComposer = (item: CrmActivityItem) => {
    setEditingLinkedTaskId(item.linkedTaskId);
    setComposer(composerFromItem(item));
  };

  const loadMoreDealTimeline = async () => {
    if (props.mode !== 'deal' || loadingMoreDeal) return;
    const firstPage = dealTimelineQuery.data as CrmDealTimeline | undefined;
    const cursor = dealPaged ? dealCursor : (firstPage?.nextCursor ?? null);
    if (!cursor) return;
    const gen = ++dealLoadGenRef.current;
    setLoadingMoreDeal(true);
    setLoadMoreDealError(null);
    try {
      const nextPage = await client.crm.deals.timeline({
        dealId: props.dealId,
        filter,
        cursor,
        limit: TIMELINE_LIMIT,
      });
      if (dealLoadGenRef.current !== gen) return;
      setExtraDealPages((prev) => [...prev, ...nextPage.items]);
      setDealCursor(nextPage.nextCursor);
      setDealPaged(true);
    } catch (err) {
      if (dealLoadGenRef.current === gen) setLoadMoreDealError(errorMessage(err));
    } finally {
      if (dealLoadGenRef.current === gen) setLoadingMoreDeal(false);
    }
  };

  const loadMorePartyActivities = async () => {
    if (props.mode !== 'party' || loadingMoreParty) return;
    const firstPage = partyActivityQuery.data as CrmPartyActivityPage | undefined;
    const cursor = partyPaged ? partyCursor : (firstPage?.nextCursor ?? null);
    if (!cursor) return;
    const gen = ++partyLoadGenRef.current;
    setLoadingMoreParty(true);
    setLoadMorePartyError(null);
    try {
      const nextPage = await client.crm.activities.byParty({
        partyId: props.partyId,
        ...(partyKind ? { kind: partyKind } : {}),
        cursor,
        limit: PARTY_ACTIVITY_LIMIT,
      });
      if (partyLoadGenRef.current !== gen) return;
      setExtraPartyPages((prev) => [...prev, ...nextPage.items]);
      setPartyCursor(nextPage.nextCursor);
      setPartyPaged(true);
    } catch (err) {
      if (partyLoadGenRef.current === gen) setLoadMorePartyError(errorMessage(err));
    } finally {
      if (partyLoadGenRef.current === gen) setLoadingMoreParty(false);
    }
  };

  if (props.mode === 'deal') {
    const firstPage = dealTimelineQuery.data as CrmDealTimeline | undefined;
    const seen = new Set<string>();
    const items: CrmDealTimelineItem[] = [];
    for (const item of [...(firstPage?.items ?? []), ...extraDealPages]) {
      const key = `${item.source}:${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
    const nextCursor = dealPaged ? dealCursor : (firstPage?.nextCursor ?? null);

    return (
      <section aria-label={t('heading')} className="space-y-3" data-testid="deal-activity-timeline">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold text-foreground">{t('heading')}</h3>
          {props.canEdit && composer === null && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              onClick={openNewComposer}
              data-testid="open-activity-composer"
            >
              {t('logAction')}
            </Button>
          )}
        </div>

        {composer && props.canEdit && (
          <ActivityComposer
            key={composer.editingId ?? 'new'}
            initial={composer}
            dealId={props.dealId}
            partyId={props.partyId}
            existingLinkedTaskId={editingLinkedTaskId}
            onDone={() => {
              setComposer(null);
              setEditingLinkedTaskId(null);
              resetDealPaging();
            }}
            onCancel={() => {
              setComposer(null);
              setEditingLinkedTaskId(null);
            }}
          />
        )}

        <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('filtersLabel')} data-testid="timeline-filters">
          {CRM_TIMELINE_FILTERS.map((fKey) => (
            <Button
              key={fKey}
              type="button"
              size="sm"
              variant={filter === fKey ? 'default' : 'outline'}
              aria-pressed={filter === fKey}
              className={PHONE_TARGET}
              onClick={() => setFilter(fKey)}
              data-testid={`timeline-filter-${fKey}`}
            >
              {t(`filters.${fKey}`)}
            </Button>
          ))}
        </div>

        {deleteError && <ErrorText>{deleteError}</ErrorText>}

        {dealTimelineQuery.isLoading ? (
          <RowsSkeleton rows={3} />
        ) : dealTimelineQuery.error ? (
          <LoadError error={dealTimelineQuery.error} refetch={dealTimelineQuery.refetch} isFetching={dealTimelineQuery.isFetching} />
        ) : items.length === 0 ? (
          <Empty compact title={t('empty')} />
        ) : (
          <div className="space-y-2" data-testid="timeline-items">
            {items.map((item) =>
              item.source === 'activity' ? (
                <ActivityEntryCard
                  key={`activity:${item.id}`}
                  item={item.activity}
                  slug={slug ?? ''}
                  showDealBadge={false}
                  confirmDeleteId={confirmDeleteId}
                  onEdit={openEditComposer}
                  onRequestDelete={setConfirmDeleteId}
                  onConfirmDelete={(id) => deleteMutation.mutate(id)}
                  onCancelDelete={() => setConfirmDeleteId(null)}
                  deleting={deleteMutation.isPending}
                />
              ) : (
                <DealEventCard key={`${item.source}:${item.id}`} item={item} slug={slug ?? ''} />
              ),
            )}
            {loadMoreDealError && <ErrorText>{loadMoreDealError}</ErrorText>}
            {nextCursor !== null && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className={PHONE_TARGET}
                disabled={loadingMoreDeal}
                onClick={() => void loadMoreDealTimeline()}
                data-testid="deal-timeline-load-more"
              >
                {t('loadMore')}
              </Button>
            )}
          </div>
        )}
      </section>
    );
  }

  const partyPage = partyActivityQuery.data as CrmPartyActivityPage | undefined;
  const seenPartyIds = new Set<string>();
  const partyItems: CrmActivityItem[] = [];
  for (const item of [...(partyPage?.items ?? []), ...extraPartyPages]) {
    if (seenPartyIds.has(item.id)) continue;
    seenPartyIds.add(item.id);
    partyItems.push(item);
  }
  const nextPartyCursor = partyPaged ? partyCursor : (partyPage?.nextCursor ?? null);

  return (
    <section aria-label={t('partyHeading')} className="space-y-3" data-testid="party-activity-log">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-muted-foreground">{t('partyHeading')}</p>
        {props.canEdit && composer === null && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className={PHONE_TARGET}
            onClick={openNewComposer}
            data-testid="open-party-activity-composer"
          >
            {t('logAction')}
          </Button>
        )}
      </div>

      {composer && props.canEdit && (
        <ActivityComposer
          key={composer.editingId ?? 'new-party'}
          initial={composer}
          dealId={null}
          partyId={props.partyId}
          existingLinkedTaskId={editingLinkedTaskId}
          onDone={() => {
            setComposer(null);
            setEditingLinkedTaskId(null);
            resetPartyPaging();
          }}
          onCancel={() => {
            setComposer(null);
            setEditingLinkedTaskId(null);
          }}
        />
      )}

      <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('partyFilterLabel')}>
        <Button
          type="button"
          size="sm"
          variant={partyKind === '' ? 'default' : 'outline'}
          aria-pressed={partyKind === ''}
          className={PHONE_TARGET}
          onClick={() => setPartyKind('')}
        >
          {t('partyAllKinds')}
        </Button>
        {CRM_ACTIVITY_KINDS.map((k) => (
          <Button
            key={k}
            type="button"
            size="sm"
            variant={partyKind === k ? 'default' : 'outline'}
            aria-pressed={partyKind === k}
            className={PHONE_TARGET}
            onClick={() => setPartyKind(k)}
          >
            {t(`kinds.${k}`)}
          </Button>
        ))}
      </div>

      {deleteError && <ErrorText>{deleteError}</ErrorText>}

      {partyActivityQuery.isLoading ? (
        <RowsSkeleton rows={2} />
      ) : partyActivityQuery.error ? (
        <LoadError error={partyActivityQuery.error} refetch={partyActivityQuery.refetch} isFetching={partyActivityQuery.isFetching} />
      ) : partyItems.length === 0 ? (
        <Empty compact title={t('partyEmpty')} />
      ) : (
        <div className="space-y-2" data-testid="party-activity-items">
          {partyItems.map((item) => (
            <ActivityEntryCard
              key={item.id}
              item={item}
              slug={slug ?? ''}
              showDealBadge
              confirmDeleteId={confirmDeleteId}
              onEdit={openEditComposer}
              onRequestDelete={setConfirmDeleteId}
              onConfirmDelete={(id) => deleteMutation.mutate(id)}
              onCancelDelete={() => setConfirmDeleteId(null)}
              deleting={deleteMutation.isPending}
            />
          ))}
          {loadMorePartyError && <ErrorText>{loadMorePartyError}</ErrorText>}
          {nextPartyCursor !== null && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              disabled={loadingMoreParty}
              onClick={() => void loadMorePartyActivities()}
              data-testid="party-activity-load-more"
            >
              {t('loadMore')}
            </Button>
          )}
        </div>
      )}
    </section>
  );
}
