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
import { MailSourceLinks } from './mail-source-links.tsx';
import { Empty, ErrorText, LoadError, MoneyText, RowsSkeleton } from './ui.tsx';

export const DEAL_TIMELINE_FILTER_PILLS = [
  'all',
  'emails',
  'calls',
  'conversations',
  'meetings',
  'notes',
  'tasks',
  'events',
] as const satisfies readonly CrmTimelineFilter[];
export type TimelineFilterPill = (typeof DEAL_TIMELINE_FILTER_PILLS)[number];
export type PartyActivityFilterPill = 'all' | 'tasks' | 'note' | 'call' | 'meeting';

export const PARTY_TIMELINE_FILTER_PILLS: readonly PartyActivityFilterPill[] = ['all', 'tasks', 'note', 'call', 'meeting'];

export type DealActivityComposerRequest = {
  kind: CrmActivityKind | 'task';
  createNextStepTask?: boolean | undefined;
  seq: number;
};

export type DealTimelineFilterRequest = {
  filter: TimelineFilterPill;
  seq: number;
};

export function isTaskPartyActivityItem(item: CrmActivityItem): boolean {
  return item.linkedTaskId !== null || !!item.nextStepText;
}

export function isTaskTimelineItem(item: CrmDealTimelineItem): boolean {
  if (item.source === 'activity') {
    return item.activity.linkedTaskId !== null || !!item.activity.nextStepText;
  }
  if (item.source === 'deal_event') {
    return item.eventKind === 'deal.next_step_raised' || item.eventKind === 'deal.next_step_resolved';
  }
  if (item.source === 'ai_meeting') {
    return item.openItems > 0;
  }
  return false;
}

function PartyFilterIcon({ pill }: { pill: PartyActivityFilterPill }) {
  const cls = 'size-3.5 shrink-0';
  if (pill === 'all') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <line x1="8" y1="6" x2="21" y2="6" />
        <line x1="8" y1="12" x2="21" y2="12" />
        <line x1="8" y1="18" x2="21" y2="18" />
        <line x1="3" y1="6" x2="3.01" y2="6" />
        <line x1="3" y1="12" x2="3.01" y2="12" />
        <line x1="3" y1="18" x2="3.01" y2="18" />
      </svg>
    );
  }
  if (pill === 'tasks') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <polyline points="9 11 12 14 22 4" />
        <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
      </svg>
    );
  }
  if (pill === 'note') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
        <polyline points="14 2 14 8 20 8" />
        <line x1="16" y1="13" x2="8" y2="13" />
        <line x1="16" y1="17" x2="8" y2="17" />
      </svg>
    );
  }
  if (pill === 'call') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
      <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
      <line x1="16" y1="2" x2="16" y2="6" />
      <line x1="8" y1="2" x2="8" y2="6" />
      <line x1="3" y1="10" x2="21" y2="10" />
    </svg>
  );
}

function TimelineFilterIcon({ pill }: { pill: TimelineFilterPill }) {
  const cls = 'size-3.5 shrink-0';
  if (pill === 'all') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <line x1="8" y1="6" x2="21" y2="6" />
        <line x1="8" y1="12" x2="21" y2="12" />
        <line x1="8" y1="18" x2="21" y2="18" />
        <line x1="3" y1="6" x2="3.01" y2="6" />
        <line x1="3" y1="12" x2="3.01" y2="12" />
        <line x1="3" y1="18" x2="3.01" y2="18" />
      </svg>
    );
  }
  if (pill === 'emails') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <rect x="2" y="4" width="20" height="16" rx="2" />
        <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
      </svg>
    );
  }
  if (pill === 'calls') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
      </svg>
    );
  }
  if (pill === 'conversations') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
      </svg>
    );
  }
  if (pill === 'meetings') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
        <line x1="16" y1="2" x2="16" y2="6" />
        <line x1="8" y1="2" x2="8" y2="6" />
        <line x1="3" y1="10" x2="21" y2="10" />
      </svg>
    );
  }
  if (pill === 'notes') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
        <polyline points="14 2 14 8 20 8" />
        <line x1="16" y1="13" x2="8" y2="13" />
        <line x1="16" y1="17" x2="8" y2="17" />
      </svg>
    );
  }
  if (pill === 'tasks') {
    return (
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
        <polyline points="9 11 12 14 22 4" />
        <path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" />
      </svg>
    );
  }
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className={cls}>
      <circle cx="12" cy="12" r="10" />
      <polyline points="12 6 12 12 16 14" />
    </svg>
  );
}

export type DealActivityTimelineProps =
  | {
      mode: 'deal';
      dealId: string;
      partyId: string;
      partyName: string;
      canEdit: boolean;
      composerRequest?: DealActivityComposerRequest | null | undefined;
      filterRequest?: DealTimelineFilterRequest | null | undefined;
      maxItems?: number | undefined;
      hideFilters?: boolean | undefined;
      hideHeading?: boolean | undefined;
      onViewAll?: (() => void) | undefined;
    }
  | {
      mode: 'party';
      partyId: string;
      partyName: string;
      canEdit: boolean;
      composerRequest?: DealActivityComposerRequest | null | undefined;
      filterMode?: PartyActivityFilterPill | undefined;
      maxItems?: number | undefined;
      hideFilters?: boolean | undefined;
      onViewAll?: (() => void) | undefined;
    };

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

function emptyComposer(kind: CrmActivityKind = 'meeting', createNextStepTask = false): ComposerState {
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
    createNextStepTask,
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
  autoFocusTitle = false,
  onDone,
  onCancel,
}: {
  initial: ComposerState;
  dealId: string | null;
  partyId: string;
  existingLinkedTaskId: string | null;
  autoFocusTitle?: boolean;
  onDone: () => void;
  onCancel: () => void;
}) {
  const t = useTranslations('deals.timeline');
  const tDetail = useTranslations('deals.detail');
  const formId = useId();
  const titleInputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<ComposerState>(initial);
  const [attendeeName, setAttendeeName] = useState('');
  const [attendeeRole, setAttendeeRole] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  useEffect(() => {
    if (autoFocusTitle) {
      titleInputRef.current?.focus();
    }
  }, [autoFocusTitle]);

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
    if (existingLinkedTaskId === null && draft.createNextStepTask && !draft.nextStepText.trim()) {
      setLocalError(tDetail('taskNextStepRequired'));
      return;
    }
    setLocalError(null);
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
            ref={titleInputRef}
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
                if (localError && value.trim()) setLocalError(null);
                setDraft((prev) => ({
                  ...prev,
                  nextStepText: value,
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
              disabled={!canCreateTask && !draft.createNextStepTask}
              onCheckedChange={(checked) => {
                setLocalError(null);
                setDraft((prev) => ({ ...prev, createNextStepTask: checked === true }));
              }}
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
      <MailSourceLinks text={item.summary} slug={slug} />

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
  const [filterPill, setFilterPill] = useState<TimelineFilterPill>('all');
  const serverFilter: CrmTimelineFilter = filterPill;
  const controlledPartyFilter = props.mode === 'party' ? props.filterMode : undefined;
  const [partyFilter, setPartyFilter] = useState<PartyActivityFilterPill>(controlledPartyFilter ?? 'all');
  const activePartyFilter: PartyActivityFilterPill = controlledPartyFilter ?? partyFilter;
  const partyKind: CrmActivityKind | '' =
    activePartyFilter === 'note' || activePartyFilter === 'call' || activePartyFilter === 'meeting'
      ? activePartyFilter
      : '';
  const [composer, setComposer] = useState<ComposerState | null>(null);
  const [composerKey, setComposerKey] = useState('new');
  const [autoFocusComposer, setAutoFocusComposer] = useState(false);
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
  const handledComposerSeqRef = useRef<number>(0);
  const handledFilterSeqRef = useRef<number>(0);

  const dealId = props.mode === 'deal' ? props.dealId : null;
  const composerRequest = props.composerRequest ?? null;
  const filterRequest = props.mode === 'deal' ? (props.filterRequest ?? null) : null;

  useEffect(() => {
    setComposer(null);
    setEditingLinkedTaskId(null);
    setConfirmDeleteId(null);
    setDeleteError(null);
  }, [props.mode, props.partyId, dealId]);

  useEffect(() => {
    if (!composerRequest || !props.canEdit || composerRequest.seq <= handledComposerSeqRef.current) return;
    handledComposerSeqRef.current = composerRequest.seq;
    setEditingLinkedTaskId(null);
    const nextKind: CrmActivityKind = composerRequest.kind === 'task' ? 'note' : composerRequest.kind;
    const precheckTask = composerRequest.kind === 'task' || composerRequest.createNextStepTask === true;
    setComposer(emptyComposer(nextKind, precheckTask));
    setComposerKey(`req-${composerRequest.seq}`);
    setAutoFocusComposer(true);
  }, [composerRequest, props.canEdit]);

  useEffect(() => {
    if (props.mode !== 'deal' || !filterRequest || filterRequest.seq <= handledFilterSeqRef.current) return;
    handledFilterSeqRef.current = filterRequest.seq;
    setFilterPill(filterRequest.filter);
  }, [props.mode, filterRequest]);

  const dealTimelineQuery = useQuery({
    ...orpc.crm.deals.timeline.queryOptions({
      input: { dealId: dealId ?? '00000000-0000-0000-0000-000000000000', filter: serverFilter, limit: TIMELINE_LIMIT },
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
  }, [props.mode, props.partyId, dealId, serverFilter, resetDealPaging]);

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
    const defaultKind: CrmActivityKind =
      props.mode === 'party'
        ? activePartyFilter === 'note' || activePartyFilter === 'call' || activePartyFilter === 'meeting'
          ? activePartyFilter
          : 'meeting'
        : filterPill === 'calls'
          ? 'call'
          : filterPill === 'notes' || filterPill === 'tasks'
            ? 'note'
            : 'meeting';
    const precheckTask = props.mode === 'deal' && filterPill === 'tasks';
    setEditingLinkedTaskId(null);
    setComposerKey('new');
    setAutoFocusComposer(true);
    setComposer(emptyComposer(defaultKind, precheckTask));
  };

  const openEditComposer = (item: CrmActivityItem) => {
    setEditingLinkedTaskId(item.linkedTaskId);
    setComposerKey(item.id);
    setAutoFocusComposer(false);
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
        filter: serverFilter,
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
    const visibleItems = props.maxItems !== undefined ? items.slice(0, props.maxItems) : items;
    const nextCursor = dealPaged ? dealCursor : (firstPage?.nextCursor ?? null);

    return (
      <section aria-label={t('heading')} className="space-y-3" data-testid="deal-activity-timeline">
        {(!props.hideHeading || props.onViewAll || (props.canEdit && composer === null)) && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            {!props.hideHeading ? (
              <h3 className="text-sm font-semibold text-foreground">{t('heading')}</h3>
            ) : (
              <span />
            )}
            <div className="flex flex-wrap items-center gap-2">
              {props.onViewAll && (
                <Button type="button" variant="ghost" size="sm" className={PHONE_TARGET} onClick={props.onViewAll} data-testid="deal-timeline-view-all">
                  {t('viewAll')}
                </Button>
              )}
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
          </div>
        )}

        {composer && props.canEdit && (
          <ActivityComposer
            key={composer.editingId ?? composerKey}
            initial={composer}
            dealId={props.dealId}
            partyId={props.partyId}
            existingLinkedTaskId={editingLinkedTaskId}
            autoFocusTitle={autoFocusComposer}
            onDone={() => {
              setComposer(null);
              setAutoFocusComposer(false);
              setEditingLinkedTaskId(null);
              resetDealPaging();
            }}
            onCancel={() => {
              setComposer(null);
              setAutoFocusComposer(false);
              setEditingLinkedTaskId(null);
            }}
          />
        )}

        {!props.hideFilters && (
          <div
            className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-lg border border-border/70 bg-muted/40 p-1"
            role="group"
            aria-label={t('filtersLabel')}
            data-testid="timeline-filters"
          >
            {DEAL_TIMELINE_FILTER_PILLS.map((fKey) => {
              const active = filterPill === fKey;
              return (
                <Button
                  key={fKey}
                  type="button"
                  size="sm"
                  variant={active ? 'default' : 'ghost'}
                  aria-pressed={active}
                  className={`gap-1.5 rounded-md ${PHONE_TARGET}`}
                  onClick={() => setFilterPill(fKey)}
                  data-testid={`timeline-filter-${fKey}`}
                >
                  <TimelineFilterIcon pill={fKey} />
                  <span>{t(`filters.${fKey}`)}</span>
                </Button>
              );
            })}
          </div>
        )}

        {deleteError && <ErrorText>{deleteError}</ErrorText>}

        {dealTimelineQuery.isLoading ? (
          <RowsSkeleton rows={3} />
        ) : dealTimelineQuery.error ? (
          <LoadError error={dealTimelineQuery.error} refetch={dealTimelineQuery.refetch} isFetching={dealTimelineQuery.isFetching} />
        ) : visibleItems.length === 0 ? (
          <div className="space-y-2">
            <Empty compact title={t('empty')} />
            {loadMoreDealError && <ErrorText>{loadMoreDealError}</ErrorText>}
            {props.maxItems === undefined && nextCursor !== null && (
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
        ) : (
          <div className="space-y-2" data-testid="timeline-items">
            {visibleItems.map((item) =>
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
            {props.maxItems === undefined && nextCursor !== null && (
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
  const rawPartyItems: CrmActivityItem[] = [];
  for (const item of [...(partyPage?.items ?? []), ...extraPartyPages]) {
    if (seenPartyIds.has(item.id)) continue;
    seenPartyIds.add(item.id);
    rawPartyItems.push(item);
  }
  const filteredPartyItems =
    activePartyFilter === 'tasks' ? rawPartyItems.filter(isTaskPartyActivityItem) : rawPartyItems;
  const nextPartyCursor = partyPaged ? partyCursor : (partyPage?.nextCursor ?? null);
  const visiblePartyItems = props.maxItems ? filteredPartyItems.slice(0, props.maxItems) : filteredPartyItems;
  const showPartyViewAll = Boolean(
    props.maxItems && props.onViewAll && (filteredPartyItems.length > props.maxItems || nextPartyCursor !== null),
  );

  const partyPillLabel = (pill: PartyActivityFilterPill): string => {
    if (pill === 'all') return t('filters.all');
    if (pill === 'tasks') return t('filters.tasks');
    return t(`kinds.${pill}`);
  };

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
          key={composer.editingId ?? composerKey}
          initial={composer}
          dealId={null}
          partyId={props.partyId}
          existingLinkedTaskId={editingLinkedTaskId}
          autoFocusTitle={autoFocusComposer}
          onDone={() => {
            setComposer(null);
            setEditingLinkedTaskId(null);
            setAutoFocusComposer(false);
            resetPartyPaging();
          }}
          onCancel={() => {
            setComposer(null);
            setEditingLinkedTaskId(null);
            setAutoFocusComposer(false);
          }}
        />
      )}

      {!props.hideFilters && (
        <div
          className="flex flex-wrap gap-1.5"
          role="group"
          aria-label={t('partyFilterLabel')}
          data-testid="party-timeline-filters"
        >
          {PARTY_TIMELINE_FILTER_PILLS.map((pill) => {
            const active = activePartyFilter === pill;
            return (
              <Button
                key={pill}
                type="button"
                size="sm"
                variant={active ? 'default' : 'outline'}
                aria-pressed={active}
                className={`gap-1.5 rounded-full ${PHONE_TARGET}`}
                onClick={() => setPartyFilter(pill)}
                data-testid={`party-timeline-filter-${pill}`}
              >
                <PartyFilterIcon pill={pill} />
                <span>{partyPillLabel(pill)}</span>
              </Button>
            );
          })}
        </div>
      )}

      {deleteError && <ErrorText>{deleteError}</ErrorText>}

      {partyActivityQuery.isLoading ? (
        <RowsSkeleton rows={2} />
      ) : partyActivityQuery.error ? (
        <LoadError error={partyActivityQuery.error} refetch={partyActivityQuery.refetch} isFetching={partyActivityQuery.isFetching} />
      ) : visiblePartyItems.length === 0 ? (
        <div className="space-y-2">
          <Empty compact title={t('partyEmpty')} />
          {loadMorePartyError && <ErrorText>{loadMorePartyError}</ErrorText>}
          {!props.maxItems && nextPartyCursor !== null && (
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
      ) : (
        <div className="space-y-2" data-testid="party-activity-items">
          {visiblePartyItems.map((item) => (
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
          {showPartyViewAll && props.onViewAll && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={PHONE_TARGET}
              onClick={props.onViewAll}
              data-testid="party-activity-view-all"
            >
              {t('viewAll')}
            </Button>
          )}
          {!props.maxItems && nextPartyCursor !== null && (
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
