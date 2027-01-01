// SPDX-License-Identifier: AGPL-3.0-only
// HR Stage 9D (S9-4, #6012) UI components:
// - ReturningApplicantBadge: deterministic badge when active non-erased matches exist in the same legal entity
// - ReturningApplicantHistoryPanel: lists prior non-erased applications + scorecard summaries (erased records ignored)
// - InterviewBookingLinksPanel: lets HR select 3-5 available slots, mint a 1-time expiring link (/-/interview#<token>),
//   copy it once, view active/booked/cancelled/expired links, and cancel active links.
import {
  HR_INTERVIEW_BOOKING_MAX_SLOTS,
  HR_INTERVIEW_BOOKING_MIN_SLOTS,
  type HrCandidateView,
  type HrInterviewerOption,
  type HrInterviewSlot,
} from '@ludy/kernel-contract';
import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { Alert } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { NativeShareButton } from './native-share-button.tsx';
import { ErrorText } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getCurrentOrg } from '../lib/http-fetch.ts';
import { toast } from '../lib/toast.ts';

const refreshHr = () => queryClient.invalidateQueries({ queryKey: orpc.hr.key() });

export function ReturningApplicantBadge({ count }: { count?: number | undefined }) {
  const t = useTranslations('hrRecruiting.stage9d');
  if (!count || count <= 0) return null;
  return (
    <Badge variant="secondary" className="ml-2" data-testid="hr-returning-applicant-badge">
      {t('returningBadge', { count: String(count) })}
    </Badge>
  );
}

export function ReturningApplicantHistoryPanel({ candidate }: { candidate: HrCandidateView }) {
  const t = useTranslations('hrRecruiting.stage9d');
  const tRecruit = useTranslations('hrRecruiting');
  const tCommon = useTranslations('common');
  const f = useFormat();

  const historyQuery = useQuery({
    ...orpc.hr.recruiting.candidates.returningHistory.queryOptions({
      input: { candidateId: candidate.id },
    }),
    enabled: candidate.erasedAt === null && (candidate.returningCount ?? 0) > 0,
  });

  if (candidate.erasedAt !== null || (candidate.returningCount ?? 0) === 0) {
    return null;
  }

  const items = historyQuery.data?.previousApplications ?? [];

  return (
    <section
      className="mt-4 space-y-2 rounded-md bg-muted/30 p-3 text-xs"
      data-testid="hr-returning-history-panel"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-foreground">{t('returningHistoryTitle')}</h3>
          <p className="text-xs text-muted-foreground">{t('returningHistorySubtitle')}</p>
        </div>
        <Badge variant="secondary">{t('returningBadge', { count: String(candidate.returningCount ?? 0) })}</Badge>
      </div>

      {historyQuery.isPending ? (
        <div
          className="space-y-2 rounded-md bg-background/60 p-2.5"
          aria-busy="true"
          data-testid="hr-returning-history-skeleton"
        >
          <span className="sr-only">{tCommon('loading')}</span>
          <div className="flex items-center justify-between gap-2">
            <Skeleton className="h-4 w-36" />
            <Skeleton className="h-5 w-20 rounded-full" />
          </div>
          <Skeleton className="h-3.5 w-52 max-w-full" />
        </div>
      ) : historyQuery.error ? (
        <ErrorText>{errorMessage(historyQuery.error)}</ErrorText>
      ) : items.length > 0 ? (
        <ul className="divide-y divide-border rounded-md bg-background/60">
          {items.map((item) => (
            <li
              key={item.candidateId}
              className="p-2.5"
              data-testid="hr-returning-history-item"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-medium text-foreground">
                  {item.openingTitle ?? tRecruit('fields.noOpening')}
                </span>
                <div className="flex flex-wrap gap-1">
                  <Badge variant="outline">{tRecruit(`stages.${item.stage}`)}</Badge>
                  <Badge variant="secondary">{t(`matchedBy.${item.matchedBy}`)}</Badge>
                </div>
              </div>
              <p className="mt-1 text-muted-foreground">
                {t('appliedAtLabel', { at: f.date(item.appliedAt) })}
                {item.yearsExperience !== null
                  ? ` | ${t('yearsLabel', { count: String(item.yearsExperience) })}`
                  : ''}
                {item.scorecardCount > 0
                  ? ` | ${t('scorecardSummaryLabel', {
                      count: String(item.scorecardCount),
                      avg: item.averageScore === null ? '-' : f.decimal(item.averageScore, 2),
                    })}`
                  : ''}
              </p>
              {item.matchedSkills.length > 0 && (
                <p className="mt-1 text-muted-foreground">
                  {t('skillsLabel', { skills: item.matchedSkills.join(', ') })}
                </p>
              )}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}

export function InterviewBookingLinksPanel({
  candidate,
  interviewers,
  onCreatedPath,
}: {
  candidate: HrCandidateView;
  interviewers: readonly HrInterviewerOption[];
  onCreatedPath?: (path: string) => void;
}) {
  const t = useTranslations('hrRecruiting.stage9d.bookingLink');
  const tRecruit = useTranslations('hrRecruiting');
  const tCommon = useTranslations('common');
  const f = useFormat();

  const [open, setOpen] = useState(false);
  const [interviewerUserId, setInterviewerUserId] = useState(
    candidate.interviewerUserId ?? interviewers[0]?.userId ?? '',
  );
  const [durationMinutes, setDurationMinutes] = useState(45);
  const [selectedSlots, setSelectedSlots] = useState<HrInterviewSlot[]>([]);
  const [createdPath, setCreatedPath] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);

  const canManage =
    candidate.erasedAt === null && candidate.stage !== 'hired' && candidate.stage !== 'rejected';

  const linksQuery = useQuery({
    ...orpc.hr.recruiting.interviewBookings.list.queryOptions({
      input: { candidateId: candidate.id },
    }),
    enabled: candidate.erasedAt === null,
  });

  const activeInterviewer = interviewerUserId || candidate.interviewerUserId || interviewers[0]?.userId || '';
  const slotsQuery = useQuery({
    ...orpc.hr.recruiting.interviewSlots.queryOptions({
      input: {
        ...(activeInterviewer ? { interviewerUserId: activeInterviewer } : {}),
        durationMinutes,
        maxSlots: 8,
        ...(candidate.interviewEventId && activeInterviewer === candidate.interviewerUserId
          ? { exceptEventId: candidate.interviewEventId }
          : {}),
      },
    }),
    enabled: open && canManage,
  });

  const createLink = useMutation({
    mutationFn: () =>
      client.hr.recruiting.interviewBookings.create({
        candidateId: candidate.id,
        ...(activeInterviewer ? { interviewerUserId: activeInterviewer } : {}),
        slots: selectedSlots,
        ...(slotsQuery.data?.timeZone ? { timeZone: slotsQuery.data.timeZone } : {}),
      }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (res, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      setCreatedPath(res.path);
      onCreatedPath?.(res.path);
      setCopied(false);
      setSelectedSlots([]);
      toast(tRecruit('toast.bookingLinkCreated'), 'success');
      await refreshHr();
    },
    onError: (err, _vars, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tRecruit('toast.actionFailed', { message: errorMessage(err) }), 'error');
    },
  });

  const cancelLink = useMutation({
    mutationFn: (linkId: string) =>
      client.hr.recruiting.interviewBookings.cancel({ candidateId: candidate.id, linkId }),
    onMutate: () => ({ startedOrg: getCurrentOrg() }),
    onSuccess: async (_res, _linkId, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tRecruit('toast.bookingLinkCancelled'), 'success');
      await refreshHr();
    },
    onError: async (err, _linkId, context) => {
      if (context && context.startedOrg !== getCurrentOrg()) return;
      toast(tRecruit('toast.actionFailed', { message: errorMessage(err) }), 'error');
      await refreshHr();
    },
  });

  if (candidate.erasedAt !== null) return null;

  const availableSlots = slotsQuery.data?.slots ?? [];
  const slotKey = (s: HrInterviewSlot) => `${s.startIso}:${s.endIso}`;
  const isSlotSelected = (s: HrInterviewSlot) => selectedSlots.some((x) => slotKey(x) === slotKey(s));

  const toggleSlot = (s: HrInterviewSlot) => {
    setSelectedSlots((cur) => {
      if (cur.some((x) => slotKey(x) === slotKey(s))) {
        return cur.filter((x) => slotKey(x) !== slotKey(s));
      }
      if (cur.length >= HR_INTERVIEW_BOOKING_MAX_SLOTS) return cur;
      return [...cur, s];
    });
  };

  const fullCreatedUrl =
    createdPath && typeof window !== 'undefined' && window.location?.origin
      ? `${window.location.origin}${createdPath}`
      : createdPath;

  const copyUrl = async () => {
    if (!fullCreatedUrl) return;
    if (typeof navigator === 'undefined' || !navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') {
      setCopied(false);
      setCopyFailed(true);
      return;
    }
    try {
      await navigator.clipboard.writeText(fullCreatedUrl);
      setCopyFailed(false);
      setCopied(true);
      toast(t('copied'), 'success');
      window.setTimeout(() => setCopied(false), 2_000);
    } catch {
      setCopied(false);
      setCopyFailed(true);
    }
  };

  const links = linksQuery.data ?? [];
  const selectionValid =
    selectedSlots.length >= HR_INTERVIEW_BOOKING_MIN_SLOTS &&
    selectedSlots.length <= HR_INTERVIEW_BOOKING_MAX_SLOTS;

  return (
    <section className="mt-4 border-t border-border pt-4" data-testid="hr-interview-booking-links-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-medium text-foreground">{t('title')}</h3>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>
        {canManage && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            data-testid="hr-interview-booking-toggle"
          >
            {open ? t('closeForm') : t('openForm')}
          </Button>
        )}
      </div>

      {fullCreatedUrl && (
        <Alert className="mt-3 flex flex-wrap items-center justify-between gap-2" data-testid="hr-interview-booking-created">
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-xs font-medium text-foreground">{t('createdOneTimeNotice')}</p>
            <input
              type="text"
              readOnly
              value={fullCreatedUrl}
              aria-label={t('createdOneTimeNotice')}
              onFocus={(e) => e.currentTarget.select()}
              className="w-full rounded border border-border bg-background px-2 py-1 font-mono text-xs text-muted-foreground"
            />
            {copyFailed && <p className="text-xs text-muted-foreground">{t('copyManualHint')}</p>}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              onClick={() => void copyUrl()}
              data-testid="hr-interview-booking-copy"
            >
              {copied ? t('copied') : t('copy')}
            </Button>
            <NativeShareButton
              url={fullCreatedUrl}
              title={t('shareTitle')}
              label={t('share')}
              ariaLabel={t('shareAria')}
              sharedToast={t('shared')}
              copiedToast={t('copied')}
              failedToast={t('shareFailed')}
              testId="hr-interview-booking-share"
              size="sm"
              createStaleCheck={() => {
                const startedOrg = getCurrentOrg();
                return () => getCurrentOrg() !== startedOrg;
              }}
            />
          </div>
        </Alert>
      )}

      {open && canManage && (
        <div className="mt-3 space-y-3 rounded-md bg-muted/30 p-3">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`ibl-interviewer-${candidate.id}`}>{t('interviewerLabel')}</Label>
              <NativeSelect
                id={`ibl-interviewer-${candidate.id}`}
                value={activeInterviewer}
                onChange={(e) => {
                  setInterviewerUserId(e.target.value);
                  setSelectedSlots([]);
                }}
              >
                {interviewers.map((m) => (
                  <NativeSelectOption key={m.userId} value={m.userId}>
                    {m.displayName}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
            <div className="space-y-1">
              <Label htmlFor={`ibl-duration-${candidate.id}`}>{t('durationLabel')}</Label>
              <NativeSelect
                id={`ibl-duration-${candidate.id}`}
                value={String(durationMinutes)}
                onChange={(e) => {
                  setDurationMinutes(Number(e.target.value));
                  setSelectedSlots([]);
                }}
              >
                <NativeSelectOption value="30">30</NativeSelectOption>
                <NativeSelectOption value="45">45</NativeSelectOption>
                <NativeSelectOption value="60">60</NativeSelectOption>
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-medium text-foreground">
                {t('pickSlotsPrompt', {
                  count: String(selectedSlots.length),
                  min: String(HR_INTERVIEW_BOOKING_MIN_SLOTS),
                  max: String(HR_INTERVIEW_BOOKING_MAX_SLOTS),
                })}
              </p>
              {availableSlots.length >= HR_INTERVIEW_BOOKING_MIN_SLOTS && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="min-h-11"
                  onClick={() => setSelectedSlots(availableSlots.slice(0, HR_INTERVIEW_BOOKING_MIN_SLOTS))}
                >
                  {t('pickFirstThree')}
                </Button>
              )}
            </div>
            {slotsQuery.error && <ErrorText>{errorMessage(slotsQuery.error)}</ErrorText>}
            {slotsQuery.isPending ? (
              <div
                className="grid gap-2 sm:grid-cols-2"
                aria-busy="true"
                data-testid="hr-interview-booking-slots-skeleton"
              >
                <span className="sr-only">{tCommon('loading')}</span>
                {Array.from({ length: 4 }, (_, idx) => (
                  <Skeleton key={idx} className="h-11 w-full rounded-md" />
                ))}
              </div>
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {availableSlots.map((slot) => {
                  const checked = isSlotSelected(slot);
                  return (
                    <button
                      key={slotKey(slot)}
                      type="button"
                      aria-pressed={checked}
                      onClick={() => toggleSlot(slot)}
                      className={`min-h-11 rounded-md border px-3 py-2 text-left text-xs transition-colors ${
                        checked
                          ? 'border-primary bg-muted/40 font-medium text-foreground'
                          : 'border-border bg-card text-foreground hover:bg-muted/30'
                      }`}
                    >
                      <span className="tabular-nums">
                        {f.dateTime(slot.startIso)} - {f.dateTime(slot.endIso)}
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {createLink.error && <ErrorText>{errorMessage(createLink.error)}</ErrorText>}
          <Button
            type="button"
            size="sm"
            className="min-h-11"
            disabled={!selectionValid || createLink.isPending}
            loading={createLink.isPending}
            onClick={() => createLink.mutate()}
            data-testid="hr-interview-booking-create"
          >
            {t('createButton')}
          </Button>
        </div>
      )}

      {linksQuery.error && <ErrorText>{errorMessage(linksQuery.error)}</ErrorText>}
      {cancelLink.error && <ErrorText>{errorMessage(cancelLink.error)}</ErrorText>}
      {links.length > 0 && (
        <ul className="mt-3 divide-y divide-border rounded-md bg-muted/30 text-xs">
          {links.map((item) => (
            <li
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-2 p-2.5"
              data-testid="hr-interview-booking-item"
            >
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={item.status === 'active' ? 'secondary' : 'outline'}>
                    {t(`statuses.${item.status}`)}
                  </Badge>
                  <span className="text-muted-foreground">
                    {t('expiresAtLabel', { at: f.dateTime(item.expiresAt) })}
                  </span>
                </div>
                {item.chosenStartsAt && (
                  <p className="mt-1 font-medium text-foreground tabular-nums">
                    {t('chosenSlotLabel', { at: f.dateTime(item.chosenStartsAt) })}
                  </p>
                )}
              </div>
              {item.status === 'active' && canManage && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="min-h-11"
                  loading={cancelLink.isPending && cancelLink.variables === item.id}
                  disabled={cancelLink.isPending}
                  onClick={() => cancelLink.mutate(item.id)}
                  data-testid="hr-interview-booking-cancel"
                >
                  {t('cancelButton')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
