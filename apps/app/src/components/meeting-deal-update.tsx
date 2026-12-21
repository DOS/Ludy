// SPDX-License-Identifier: AGPL-3.0-only
// Update the deal a meeting is linked to (#4766): the recorder of a meeting with published minutes and an open linked deal asks their own Vy for the deal's next step and a short note, reads and
// edits them, and saves. Nothing is written until "Lưu vào cơ hội": the text on screen is what is saved (a task for the next step, with the note as its description; a note alone becomes a task of its own titled with fixed words;
// the contact's timeline gets one line of fixed words, never the note), and the screen says so before the click, with the reminders a save closes (#7186). What the checks dropped of Vy's answer is said too. It works
// with Vy off: the recorder types the same two fields. The day of the next step is only ever one the meeting wrote for an action item, shown, never typed.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { DEAL_UPDATE_NOTE_MAX, DEAL_UPDATE_STEP_MAX, type DealUpdateAnswer, type DealUpdateConfirmed, type DealUpdateStatus } from '@ludy/kernel-contract';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import {
  copyHandoffText,
  formatDealUpdatePlainText,
  getCharLimitStatus,
  type CharLimitStatus,
} from '../lib/meeting-handoffs-workbench.ts';
import { useCopyFeedback } from '../lib/use-copy-feedback.ts';

const STATE = { used: 'state.used', none: 'state.none', off: 'state.off', busy: 'state.busy', budget: 'state.budget', failed: 'state.failed' } as const;
const REASON = { off: 'state.off', forbidden: 'forbidden', paused: 'state.budget', budget: 'state.budget' } as const;

// The status is read fresh each time the card mounts: the minutes key must be the minutes' now.
const FRESH = { staleTime: 0, gcTime: 0, refetchOnMount: 'always', refetchOnWindowFocus: false } as const;

function Label({ htmlFor, children }: { htmlFor: string; children: React.ReactNode }) {
  return (
    <label htmlFor={htmlFor} className="text-xs font-medium text-muted-foreground">
      {children}
    </label>
  );
}

/** What a save will do, said before the click (#7186): the task, where the note goes, and that the "gone quiet" and "past close" reminders of the deal are closed by any save. */
export function SaveWill({ step, note }: { step: boolean; note: boolean }) {
  const t = useTranslations('meetings.dealUpdate');
  if (!step && !note) return null;
  return (
    <p className="text-xs text-muted-foreground" data-testid="deal-update-will">
      {t(step && note ? 'saveWill.both' : step ? 'saveWill.step' : 'saveWill.note')} {t('saveWill.reminders')}
    </p>
  );
}

/** What the checks removed of Vy's answer (the count of parts, 1 or 2), so a person who sees the step but no note knows it was dropped and not forgotten (#7186). A span: it sits inside the state line, the one live region of the card, so it is announced with it. */
export function DroppedHint({ count }: { count: number }) {
  const t = useTranslations('meetings.dealUpdate');
  if (count <= 0) return null;
  return (
    <span data-testid="deal-update-dropped">{t('dropped', { count })}</span>
  );
}

const ISO_DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/u;

interface SavePayload {
  meetingId: string;
  dealId: string;
  minutesKey: string;
  nextStep: { text: string; dueOn: string | null } | null;
  note: string | null;
  orgVisibleAck?: boolean;
  idempotencyKey: string;
}

interface ProposeVars {
  targetMeetingId: string;
  targetDealId: string;
  epoch: number;
}

function parseCalendarDay(dueOn: string): Date | null {
  const match = ISO_DAY_RE.exec(dueOn);
  if (!match) return null;
  const [, yearStr, monthStr, dayStr] = match;
  if (!yearStr || !monthStr || !dayStr) return null;
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  if (!Number.isFinite(date.getTime())) return null;
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date;
}

/** Validates a YYYY-MM-DD calendar date and formats it safely without throwing RangeError. */
export function formatDueDate(dueOn: string, locale: string): string | null {
  const date = parseCalendarDay(dueOn);
  if (date === null) return null;
  try {
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(date);
  } catch {
    return null;
  }
}

/** Extracts direct `error.code` and nested oRPC `error.data.code` strings without throwing. */
export function extractErrorCodes(error: unknown): readonly string[] {
  if (!error || typeof error !== 'object') return [];
  const out: string[] = [];
  const data = (error as { data?: unknown }).data;
  if (data && typeof data === 'object') {
    const nested = (data as { code?: unknown }).code;
    if (typeof nested === 'string' && nested.trim() !== '') out.push(nested.trim());
  }
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === 'string' && direct.trim() !== '' && !out.includes(direct.trim())) out.push(direct.trim());
  return out;
}

function charCounterClass(limit: CharLimitStatus): string {
  if (limit.atLimit) return 'text-xs font-medium text-destructive tabular-nums';
  if (limit.nearLimit) return 'text-xs font-medium text-warning tabular-nums';
  return 'text-xs text-muted-foreground tabular-nums';
}

export function MeetingDealUpdate({ meetingId }: { meetingId: string }) {
  const status = useQuery({ ...orpc.meetings.dealUpdate.status.queryOptions({ input: { meetingId } }), ...FRESH });
  if (!status.data || !status.data.available || !status.data.deal || status.data.minutesKey === null) return null;
  return (
    <DealUpdateCard
      key={`${meetingId}:${status.data.deal.id}`}
      meetingId={meetingId}
      status={status.data}
      onStale={() => void status.refetch()}
    />
  );
}

function DealUpdateCard({ meetingId, status, onStale }: { meetingId: string; status: DealUpdateStatus; onStale: () => void }) {
  const t = useTranslations('meetings.dealUpdate');
  const locale = useLocale();
  const deal = status.deal as NonNullable<DealUpdateStatus['deal']>;
  const idBase = useId();
  const stepId = `${idBase}-step`;
  const stepCountId = `${idBase}-step-count`;
  const noteId = `${idBase}-note`;
  const noteCountId = `${idBase}-note-count`;
  const whyId = `${idBase}-why`;

  const [step, setStep] = useState('');
  const [note, setNote] = useState('');
  const [dueOn, setDueOn] = useState<string | null>(null);
  // The action item the day comes from: the card shows it beside the day, so the recorder sees which job the date belongs to (#7185).
  const [dueItem, setDueItem] = useState<string | null>(null);
  // The minutes the text on screen answers: the card's own (as the status reads them now) until Vy proposes, then the proposal's.
  const [proposalKey, setProposalKey] = useState<string | null>(null);
  const minutesKey = proposalKey ?? (status.minutesKey as string);
  const [fromVy, setFromVy] = useState(false);
  const [reviewed, setReviewed] = useState(false);
  // A meeting for its attendees only: the saved task and its description are read by every member, so the recorder says so first (the server refuses a save without it, #6109).
  const [audienceOk, setAudienceOk] = useState(false);
  const [state, setState] = useState<DealUpdateAnswer['ai'] | null>(null);
  const [aiErrorCode, setAiErrorCode] = useState<string | null>(null);
  const [droppedCount, setDroppedCount] = useState(0);
  const [proposeError, setProposeError] = useState<Error | null>(null);
  const [done, setDone] = useState<DealUpdateConfirmed | null>(null);
  // One key per version of the form: a double click or a retry of the same save is the same request, and any edit is a new one.
  const key = useRef<string>(crypto.randomUUID());
  const meetingIdRef = useRef(meetingId);
  const dealIdRef = useRef(deal.id);
  const mountedRef = useRef(true);
  const proposeEpochRef = useRef(0);
  const proposeLockRef = useRef(false);
  const saveLockRef = useRef(false);

  useEffect(() => {
    meetingIdRef.current = meetingId;
    dealIdRef.current = deal.id;
  }, [meetingId, deal.id]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      proposeEpochRef.current += 1;
      proposeLockRef.current = false;
      saveLockRef.current = false;
    };
  }, []);

  const copy = useCopyFeedback(copyHandoffText);

  const save = useMutation({
    mutationFn: (payload: SavePayload) => orpc.meetings.dealUpdate.confirm.call(payload),
    onError: (error: Error, payload: SavePayload) => {
      if (!mountedRef.current || payload.meetingId !== meetingIdRef.current || payload.dealId !== dealIdRef.current) return;
      const codes = extractErrorCodes(error);
      // The audience changed since the card read it: read the status again so the tick box shows (#6109).
      if (codes.includes('DEAL_UPDATE_AUDIENCE_UNCONFIRMED')) onStale();
      // The minutes or linked deal changed since the text on screen was made: drop the proposal key, rotate idempotencyKey, and reload status.
      if (codes.includes('STALE_DEAL_UPDATE')) {
        setProposalKey(null);
        setFromVy(false);
        setReviewed(false);
        setDueOn(null);
        setDueItem(null);
        setState(null);
        setAiErrorCode(null);
        setDroppedCount(0);
        key.current = crypto.randomUUID();
        onStale();
      }
    },
    onSuccess: (result: DealUpdateConfirmed, payload: SavePayload) => {
      if (!mountedRef.current || payload.meetingId !== meetingIdRef.current || payload.dealId !== dealIdRef.current) return;
      setDone(result);
      setStep('');
      setNote('');
      setDueOn(null);
      setDueItem(null);
      setFromVy(false);
      setReviewed(false);
      setAudienceOk(false);
      setProposalKey(null);
      setState(null);
      setAiErrorCode(null);
      setDroppedCount(0);
      setProposeError(null);
      key.current = crypto.randomUUID();
    },
    onSettled: () => {
      saveLockRef.current = false;
    },
  });

  const propose = useMutation({
    mutationFn: ({ targetMeetingId }: ProposeVars) => orpc.meetings.dealUpdate.propose.call({ meetingId: targetMeetingId }),
    onError: (error: Error, vars: ProposeVars) => {
      if (
        !mountedRef.current ||
        vars.targetMeetingId !== meetingIdRef.current ||
        vars.targetDealId !== dealIdRef.current ||
        vars.epoch !== proposeEpochRef.current
      ) {
        return;
      }
      setProposeError(error);
    },
    onSuccess: (answer: DealUpdateAnswer, vars: ProposeVars) => {
      if (
        !mountedRef.current ||
        vars.targetMeetingId !== meetingIdRef.current ||
        vars.targetDealId !== dealIdRef.current ||
        vars.epoch !== proposeEpochRef.current
      ) {
        return;
      }
      if (answer.dealId !== null && answer.dealId !== dealIdRef.current) {
        onStale();
        return;
      }
      setProposeError(null);
      setState(answer.ai);
      setAiErrorCode(answer.errorCode);
      setDroppedCount(answer.dropped);
      if (answer.ai !== 'used' || answer.minutesKey === null) return;
      setStep(answer.nextStep?.text ?? '');
      setDueOn(answer.nextStep?.dueOn ?? null);
      setDueItem(answer.nextStep?.dueItemTitle ?? null);
      setNote(answer.note ?? '');
      setProposalKey(answer.minutesKey);
      setFromVy(true);
      setReviewed(false);
      key.current = crypto.randomUUID();
      setDone(null);
      if (!saveLockRef.current && !save.isPending) save.reset();
    },
    onSettled: () => {
      proposeLockRef.current = false;
    },
  });

  const touch = () => {
    proposeEpochRef.current += 1;
    key.current = crypto.randomUUID();
    setDone(null);
    setProposeError(null);
    if (!proposeLockRef.current && !propose.isPending) propose.reset();
    if (!saveLockRef.current && !save.isPending) save.reset();
  };

  const clearDraft = () => {
    if (saveLockRef.current || save.isPending) return;
    proposeEpochRef.current += 1;
    setStep('');
    setNote('');
    setDueOn(null);
    setDueItem(null);
    setProposalKey(null);
    setFromVy(false);
    setReviewed(false);
    setAudienceOk(false);
    setState(null);
    setAiErrorCode(null);
    setDroppedCount(0);
    setProposeError(null);
    setDone(null);
    if (!proposeLockRef.current && !propose.isPending) propose.reset();
    save.reset();
    key.current = crypto.randomUUID();
  };

  const validDueOn = dueOn !== null && parseCalendarDay(dueOn) !== null ? dueOn : null;
  const formattedDueDate = dueOn !== null ? formatDueDate(dueOn, locale) : null;

  const copyUpdate = () => {
    const plainText = formatDealUpdatePlainText({
      dealTitle: deal.title,
      dealStage: deal.stage,
      step,
      dueOn: validDueOn,
      dueItem,
      note,
      labels: {
        heading: t('title'),
        deal: t('copyDeal'),
        step: t('step'),
        due: t('copyDue'),
        note: t('note'),
      },
    });
    copy.run(plainText);
  };

  const empty = step.trim() === '' && note.trim() === '';
  const hasDraft = step !== '' || note !== '' || fromVy;
  const needAudience = !status.orgVisible && !audienceOk;
  const blocked = empty || (fromVy && !reviewed) || needAudience;
  const reasonKey = status.reason === null ? null : (REASON as Record<string, string>)[status.reason];
  const stepLimit = getCharLimitStatus(step, DEAL_UPDATE_STEP_MAX);
  const noteLimit = getCharLimitStatus(note, DEAL_UPDATE_NOTE_MAX);

  const handleAsk = () => {
    if (proposeLockRef.current || saveLockRef.current || propose.isPending || save.isPending) return;
    proposeLockRef.current = true;
    proposeEpochRef.current += 1;
    const epoch = proposeEpochRef.current;
    setDone(null);
    setState(null);
    setAiErrorCode(null);
    setDroppedCount(0);
    setProposeError(null);
    save.reset();
    propose.mutate({ targetMeetingId: meetingId, targetDealId: deal.id, epoch });
  };

  const handleSave = () => {
    if (saveLockRef.current || proposeLockRef.current || save.isPending || propose.isPending || blocked) return;
    saveLockRef.current = true;
    proposeEpochRef.current += 1;
    setDone(null);
    setProposeError(null);
    if (!proposeLockRef.current && !propose.isPending) propose.reset();
    const trimmedStep = step.trim();
    const trimmedNote = note.trim();
    const payload: SavePayload = {
      meetingId,
      dealId: deal.id,
      minutesKey,
      nextStep: trimmedStep === '' ? null : { text: trimmedStep, dueOn: validDueOn },
      note: trimmedNote === '' ? null : trimmedNote,
      ...(status.orgVisible ? {} : { orgVisibleAck: audienceOk }),
      idempotencyKey: key.current,
    };
    save.mutate(payload);
  };

  return (
    <section className="space-y-3 rounded-lg border p-3" data-testid="meeting-deal-update" aria-label={t('title')}>
      <div className="space-y-1">
        <h3 className="text-sm font-semibold">{t('title')}</h3>
        <p className="text-xs text-muted-foreground">{t('desc', { deal: deal.title, stage: deal.stage })}</p>
      </div>
      {status.enabled ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="max-md:min-h-11"
          loading={propose.isPending}
          disabled={save.isPending || propose.isPending}
          onClick={handleAsk}
          data-testid="deal-update-ask"
        >
          {propose.isPending ? t('asking') : t('ask')}
        </Button>
      ) : (
        reasonKey && (
          <p className="text-xs text-muted-foreground" data-testid="deal-update-reason">
            {t(reasonKey as 'forbidden')}
          </p>
        )
      )}
      <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="deal-update-state">
        {state === null ? '' : aiErrorCode === 'DEAL_UPDATE_TOO_LONG' ? t('tooLong') : t(STATE[state])}
        {state !== null && done === null && aiErrorCode !== 'DEAL_UPDATE_TOO_LONG' && <> <DroppedHint count={droppedCount} /></>}
        {done !== null
          ? [t('saved'), t('taskSaved'), done.noteSaved ? t('noteSaved') : null, done.remindersClosed > 0 ? t('remindersClosed') : null].filter(Boolean).join(' ')
          : ''}
      </p>
      {proposeError && <ErrorText>{errorMessage(proposeError)}</ErrorText>}
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={stepId}>{t('step')}</Label>
          <span id={stepCountId} className={charCounterClass(stepLimit)} data-testid="deal-update-step-count">
            {t('charCount', { used: String(stepLimit.used), max: String(stepLimit.max) })}
          </span>
        </div>
        <Input
          id={stepId}
          className="max-md:min-h-11"
          value={step}
          maxLength={DEAL_UPDATE_STEP_MAX}
          placeholder={t('stepHint')}
          disabled={save.isPending}
          aria-describedby={stepCountId}
          data-testid="deal-update-step"
          onChange={(e) => {
            if (saveLockRef.current || save.isPending) return;
            setStep(e.target.value);
            // The day belongs to the action item Vy pointed at: a rewritten step no longer has it.
            setDueOn(null);
            setDueItem(null);
            touch();
          }}
        />
        {formattedDueDate !== null && step.trim() !== '' && (
          <p className="text-xs text-muted-foreground" data-testid="deal-update-due">
            {dueItem === null
              ? t('due', { date: formattedDueDate })
              : t('dueFrom', { date: formattedDueDate, item: dueItem })}
          </p>
        )}
      </div>
      <div className="space-y-1">
        <div className="flex items-center justify-between gap-2">
          <Label htmlFor={noteId}>{t('note')}</Label>
          <span id={noteCountId} className={charCounterClass(noteLimit)} data-testid="deal-update-note-count">
            {t('charCount', { used: String(noteLimit.used), max: String(noteLimit.max) })}
          </span>
        </div>
        <Textarea
          id={noteId}
          rows={3}
          value={note}
          maxLength={DEAL_UPDATE_NOTE_MAX}
          placeholder={t('noteHint')}
          disabled={save.isPending}
          aria-describedby={noteCountId}
          data-testid="deal-update-note"
          onChange={(e) => {
            if (saveLockRef.current || save.isPending) return;
            setNote(e.target.value);
            touch();
          }}
        />
      </div>
      {fromVy && (
        <label className="flex cursor-pointer items-center gap-2 text-xs max-md:min-h-11" data-testid="deal-update-read">
          <Checkbox
            checked={reviewed}
            disabled={save.isPending}
            onCheckedChange={(on) => {
              if (saveLockRef.current || save.isPending) return;
              setReviewed(on === true);
              touch();
            }}
          />
          <span>{t('read')}</span>
        </label>
      )}
      {!status.orgVisible && (
        <label className="flex cursor-pointer items-center gap-2 text-xs max-md:min-h-11" data-testid="deal-update-audience">
          <Checkbox
            checked={audienceOk}
            disabled={save.isPending}
            onCheckedChange={(on) => {
              if (saveLockRef.current || save.isPending) return;
              setAudienceOk(on === true);
              touch();
            }}
          />
          <span>{t('audience')}</span>
        </label>
      )}
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      <SaveWill step={step.trim() !== ''} note={note.trim() !== ''} />
      {blocked && (
        <p id={whyId} className="text-xs text-muted-foreground" data-testid="deal-update-why">
          {empty ? t('needText') : fromVy && !reviewed ? t('needRead') : t('needAudience')}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          className="max-md:min-h-11"
          loading={save.isPending}
          disabled={blocked || propose.isPending || save.isPending}
          aria-describedby={blocked ? whyId : undefined}
          onClick={handleSave}
          data-testid="deal-update-save"
        >
          {t('save')}
        </Button>
        <Button type="button" size="sm" variant="outline" className="max-md:min-h-11" disabled={empty} onClick={copyUpdate} data-testid="deal-update-copy">
          {t('copy')}
        </Button>
        {hasDraft && (
          <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11" disabled={save.isPending} onClick={clearDraft} data-testid="deal-update-clear">
            {t('clearDraft')}
          </Button>
        )}
      </div>
      <p role="status" aria-live="polite" className="text-xs text-muted-foreground empty:hidden" data-testid="deal-update-copy-status">
        {copy.state === 'copied' ? t('copied') : copy.state === 'failed' ? t('copyFailed') : ''}
      </p>
    </section>
  );
}
