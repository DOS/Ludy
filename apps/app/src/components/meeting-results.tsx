// SPDX-License-Identifier: AGPL-3.0-only
// The summary, the decisions and the action items of a meeting on its page (#2580, M6 part A). The recorder types a summary and items as a draft only they
// see, and one click shares them with the meeting's readers; a reader sees what was shared and makes a team task from an item: they confirm the title, pick the
// date and the seat. Nothing here needs AI; the work Vy does for this screen arrives in a later step and lands in these same drafts.
import { partialMatchKey, useMutation, useQueries, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { DEFAULT_TIME_ZONE, ITEM_TEXT_MAX, ITEM_TITLE_MAX, isSopReviewOverdue, MEETING_SUMMARY_TEMPLATES, SECTION_TEXT_MAX, templateSections, textToSections, vietnamToday, zonedDate, type ActionItemView, type AssigneeAnswer, type MeetingLanguage, type MeetingResults as MeetingResultsData, type MeetingSummaryTemplate, type MeetingVisibility, type MinutesTemplateCopy, type NotebookSummary, type NoteDocKind, type NoteMeetingHandoffActionItemTodo, type NoteSopStatus, type TranscriptRedacted } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { DateInput, hasInvalidDate } from './date-input.tsx';
import { ErrorText } from './ui.tsx';
import { MeetingDealUpdate } from './meeting-deal-update.tsx';
import { MeetingPortalUpdate } from './meeting-portal-update.tsx';
import { MeetingNextMeeting } from './meeting-next.tsx';
import { MeetingFollowup } from './meeting-followup.tsx';
import { MeetingExternalGuestApproval } from './meeting-external-guest-approval.tsx';
import { MeetingFollowupReplies } from './meeting-followup-replies.tsx';
import {
  MeetingMinutesSignHandoff,
  canCreateMeetingMinutesEnvelope,
  type MeetingSignMemberInfo,
} from './meeting-minutes-sign-handoff.tsx';
import { useMinutesEsign } from './minutes-esign.tsx';
import { MeetingDecisionConflict } from './meeting-decision-conflict.tsx';
import { DraftRedactionDialog, RedactionNudge, useRedactCandidatesQuery } from './meeting-redaction.tsx';
import { MeetingZalo, dedupeZaloPartyIds, zaloThreadsOf } from './meeting-zalo.tsx';
import { MeetingPayPromise } from './meeting-pay-promise.tsx';
import { MeetingReminder } from './meeting-reminder.tsx';
import { MeetingChatPost } from './meeting-chat.tsx';
import { MinutesLinkPanel } from './minutes-link.tsx';
import { MeetingHrAttachPanel } from './meeting-hr-attach.tsx';
import { MeetingTranslation } from './meeting-translation.tsx';
import { MeetingCatchUp } from './meeting-catch-up.tsx';
import { MeetingChatRecap } from './meeting-chat-recap.tsx';
import { MeetingNotesMinutes } from './meeting-notes-minutes.tsx';
import { MinutesVersionPublisher, MinutesVersionSwitch } from './meeting-minutes-version.tsx';
import {
  MeetingResultsCopyMinutesButton,
  MeetingResultsTriageBar,
  MeetingResultsTriageEmpty,
} from './meeting-results-triage-bar.tsx';
import { PostMeetingCommandHub } from './meeting-post-hub.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { getConfig } from '../lib/auth.ts';
import { kernelErrorMessage } from '../lib/kernel-errors.ts';
import { dateFieldError } from '../lib/date-input.ts';
import { isImeComposing } from '../lib/ime.ts';
import {
  MEETING_HANDOFF_GROUPS,
  buildPostMeetingHubModel,
  scrollToMeetingHandoffAnchor,
  type MeetingHandoffGroup,
  type PostMeetingHubAnchor,
  type PostMeetingHubInput,
  type PostMeetingQuickShareTab,
} from '../lib/meeting-post-hub.ts';
import {
  buildResultsMinutesPlainText,
  filterActionItems,
  formatActionChecklistPlainText,
  selectCopyableChecklistItems,
  summarizeActionItems,
  type ActionItemTriageBucket,
} from '../lib/meeting-results-workbench.ts';
import { installedModules } from '../lib/org-modules.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { MeetingVoiceCues } from './meeting-voice-cues.tsx';
import { clock } from './meeting-transcript.tsx';
import { TalkTimeLine } from './meeting-talk-time.tsx';
import { MeetingSopVyDialogHost } from './meeting-sop-handoff.tsx';
import { MeetingActionTimebox } from './meeting-action-timebox.tsx';
import { NoteSopBadge } from './notes/note-sop-controls.tsx';
import { notesInstalled } from './notes-panel.tsx';
import { browserTimeZone } from '../lib/my-work.ts';
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { toast } from '../lib/toast.ts';

// Characters nobody sees: format and direction marks, controls, fillers that render blank and lone surrogates. A zero-width joiner in front of an emoji stays, since it joins two into one.
const LINE_BREAKS = /\r\n?|[\u0085\u2028\u2029]/gu;
const INVISIBLE_CHARS = /(?!\u200D)\p{Cf}|\u200D(?!\p{Extended_Pictographic})|(?![\t\n])\p{Cc}|\p{Cs}|[\u034F\u17B4\u17B5\u180B-\u180D\u180F]|[\u115F\u1160\u2800\u3164\uFFA0]/gu;
const VARIATION_SELECTORS = /[\uFE00-\uFE0F]/gu;

/** Typed text as it is sent: no invisible characters, one form per letter (NFC), trimmed; line breaks stay. Text with nothing to see is ''. */
export function cleanTypedText(value: string): string {
  const text = value.replace(LINE_BREAKS, '\n').replace(INVISIBLE_CHARS, '').normalize('NFC').trim();
  return text.replace(VARIATION_SELECTORS, '').trim() === '' ? '' : text;
}

/** `cleanTypedText` for a field of one line. */
export function cleanTypedLine(value: string): string {
  return cleanTypedText(value).replace(/[\t\n]+/gu, ' ');
}

// One request at a time, from the click itself: `isPending` is true only after the next render, so a second click before it would send a second request.
function useRequestLock() {
  const held = useRef(false);
  const take = useCallback((): boolean => {
    if (held.current) return false;
    held.current = true;
    return true;
  }, []);
  const release = useCallback(() => {
    held.current = false;
  }, []);
  return { take, release };
}

// A member as people read them: the name, else the email, else a plain fallback; never an id.
export function memberLabel(members: ReadonlyArray<{ userId: string; displayName: string | null; email: string }>, userId: string, fallback: string): string {
  const wanted = userId.toLowerCase();
  const m = members.find((x) => x.userId.toLowerCase() === wanted);
  return m ? (cleanTypedLine(m.displayName ?? '') || m.email || fallback) : fallback;
}

// Reading the results is a sensitive read that leaves an audit row: no refetch on focus or remount.
const READ_ONCE = { staleTime: 5 * 60_000, refetchOnWindowFocus: false } as const;
const EMPTY_ORG_MEMBERS: ReadonlyArray<{ userId: string; displayName: string | null; email: string }> = [];
const EMPTY_ACTION_ITEMS: readonly ActionItemView[] = [];
// Only the meeting that changed is read again: each of these reads leaves an audit row, so another meeting's cached results stay as they are.
// The promise is the results' own: what waits for it shows the new results, and the redaction scan follows by itself.
const refreshMeeting = (meetingId: string): Promise<void> => {
  const input = { meetingId };
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.redactCandidates.key({ input }) });
  void queryClient.invalidateQueries({ queryKey: orpc.meetings.followup.draft.key({ input }) });
  return queryClient.invalidateQueries({ queryKey: orpc.meetings.results.get.key({ input }) });
};
// Sharing and reviewing reach the chapters too, which are read on their own.
const refreshChapters = (meetingId: string): Promise<void> => queryClient.invalidateQueries({ queryKey: orpc.meetings.results.chaptersGet.key({ input: { meetingId } }) });

// The recorder picks the minutes template of their meeting (A4, #3162): the sections Vy fills and the sections they type under. The five built-in ones, then the templates the org wrote
// (#3578), listed by name. Picking an org template makes the meeting its own copy of it, so a later edit or archive of the template changes nothing here; picking the same one again takes
// its current sections. The meeting's present copy, when it is one, is the selected option under its own name.
const CURRENT_COPY = 'current-copy';
export function TemplatePicker({ meetingId, template, copy }: { meetingId: string; template: MeetingSummaryTemplate; copy: MinutesTemplateCopy | null }) {
  const t = useTranslations('meetings');
  const org = useQuery(orpc.meetings.template.list.queryOptions({ input: {} }));
  const own = (org.data?.templates ?? []).filter((x) => !x.archived);
  const selectId = useId();
  const lock = useRequestLock();
  const pick = useMutation({
    mutationFn: (value: string) =>
      value.startsWith('org:')
        ? orpc.meetings.setTemplate.call({ meetingId, summaryTemplate: 'custom', templateId: value.slice('org:'.length) })
        : orpc.meetings.setTemplate.call({ meetingId, summaryTemplate: value as Exclude<MeetingSummaryTemplate, 'custom'> }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.get.key({ input: { meetingId } }) });
    },
    onSettled: lock.release,
  });
  // Code without a copy treats a custom meeting as the general summary (the contract), so that is what the select shows then.
  const current = template === 'custom' ? (copy ? CURRENT_COPY : 'general') : template;
  return (
    <div className="space-y-1" data-testid="template-picker">
      <label htmlFor={selectId} className="text-xs font-medium text-muted-foreground">
        {t('templates.label')}
      </label>
      {/* The template suggestion hands the focus to this select, by its data attribute. */}
      <NativeSelect
        id={selectId}
        data-minutes-template-select=""
        className="max-md:min-h-11"
        value={current}
        disabled={pick.isPending}
        onChange={(e) => {
          if (e.target.value !== CURRENT_COPY && lock.take()) pick.mutate(e.target.value);
        }}
      >
        {MEETING_SUMMARY_TEMPLATES.map((code) => (
          <NativeSelectOption key={code} value={code}>
            {t(`templates.names.${code}`)}
          </NativeSelectOption>
        ))}
        {template === 'custom' && copy && (
          <NativeSelectOption value={CURRENT_COPY}>{t('templates.customCurrent', { name: copy.name })}</NativeSelectOption>
        )}
        {own.map((x) => (
          <NativeSelectOption key={x.id} value={`org:${x.id}`}>
            {t('templates.customOption', { name: x.name })}
          </NativeSelectOption>
        ))}
      </NativeSelect>
      <p className="text-xs text-muted-foreground">{t('templates.hint')}</p>
      {pick.error && <ErrorText>{errorMessage(pick.error)}</ErrorText>}
    </div>
  );
}

// The heading of a section: an organization's template gives its own (from the meeting's copy, shown as text), a built-in one the app's words.
export function sectionHeadingText(t: (key: never) => string, template: MeetingSummaryTemplate, copy: MinutesTemplateCopy | null, key: string): string {
  return template === 'custom' ? (copy?.sections.find((s) => s.key === key)?.title ?? '') : t(`templates.sections.${template}.${key}` as never);
}
export function useSectionHeading(template: MeetingSummaryTemplate, copy: MinutesTemplateCopy | null) {
  const tm = useTranslations('meetings');
  return (key: string): string => sectionHeadingText(tm as unknown as (key: never) => string, template, copy, key);
}

export function hasSummaryText(result: { summary: string; decisions: readonly string[] } | null): boolean {
  return result !== null && (result.summary.trim() !== '' || result.decisions.some((d) => d.trim() !== ''));
}

function sectionValuesFromSummary(
  defs: ReadonlyArray<{ key: string }>,
  summary: string,
  template: MeetingSummaryTemplate,
  copy: MinutesTemplateCopy | null,
): Record<string, string> {
  const parsed = defs.length === 0 ? null : textToSections(template, summary, copy?.sections ?? null);
  return Object.fromEntries(
    defs.map((d, i) => [d.key, parsed ? (parsed.find((p) => p.key === d.key)?.text ?? '') : i === 0 ? summary : '']),
  );
}

export function isSummaryDraftDirty({
  summary,
  decisions,
  template,
  copy,
  text,
  values,
  lines,
}: {
  summary: string;
  decisions: readonly string[];
  template: MeetingSummaryTemplate;
  copy: MinutesTemplateCopy | null;
  text: string;
  values: Readonly<Record<string, string>>;
  lines: string;
}): boolean {
  const defs = templateSections(template, copy?.sections ?? null);
  const summaryDirty =
    defs.length === 0
      ? text !== summary
      : (() => {
          const savedValues = sectionValuesFromSummary(defs, summary, template, copy);
          return defs.some((d) => (values[d.key] ?? '') !== (savedValues[d.key] ?? ''));
        })();
  return summaryDirty || lines !== decisions.join('\n');
}

// The recorder's draft summary and decisions (one decision per line). On a template the summary is typed section by section; the kernel makes the one text from them.
function SummaryEditor({
  meetingId,
  summary,
  decisions,
  template,
  copy,
  basedOn,
  onDirtyChange,
}: {
  meetingId: string;
  summary: string;
  decisions: string[];
  template: MeetingSummaryTemplate;
  copy: MinutesTemplateCopy | null;
  // The `updatedAt` of the draft the form was given, null when there is none (#5926): a draft changed since (a redaction, an erase, a new draft) is refused, DRAFT_STALE.
  basedOn?: string | null | undefined;
  onDirtyChange?: ((dirty: boolean) => void) | undefined;
}) {
  const t = useTranslations('meetings.results');
  const tm = useTranslations('meetings');
  const heading = useSectionHeading(template, copy);
  const defs = templateSections(template, copy?.sections ?? null);
  const parsed = defs.length === 0 ? null : textToSections(template, summary, copy?.sections ?? null);
  // Text that is not in this template's form (typed before the recorder changed the type) goes into the first section, never lost.
  const reflowed = defs.length > 0 && parsed === null && summary.trim() !== '';
  const [text, setText] = useState(summary);
  const [values, setValues] = useState<Record<string, string>>(() => sectionValuesFromSummary(defs, summary, template, copy));
  const [lines, setLines] = useState(decisions.join('\n'));
  const decisionsKey = decisions.join('\n');
  const copyHash = copy?.hash ?? null;
  const prevServerRef = useRef({ summary, decisionsKey, template, copyHash });
  useEffect(() => {
    if (
      prevServerRef.current.summary !== summary ||
      prevServerRef.current.decisionsKey !== decisionsKey ||
      prevServerRef.current.template !== template ||
      prevServerRef.current.copyHash !== copyHash
    ) {
      prevServerRef.current = { summary, decisionsKey, template, copyHash };
      const currentDefs = templateSections(template, copy?.sections ?? null);
      setText(summary);
      setValues(sectionValuesFromSummary(currentDefs, summary, template, copy));
      setLines(decisionsKey);
    }
  }, [summary, decisionsKey, template, copy, copyHash]);
  const sectionIdBase = useId();
  const lock = useRequestLock();
  const cleanSummary = cleanTypedText(text);
  const decisionList = cleanTypedText(lines).split('\n').map(cleanTypedLine).filter(Boolean);
  const sections = defs.map((d) => ({ key: d.key, text: cleanTypedText(values[d.key] ?? '') })).filter((x) => x.text !== '');
  // Text reflowed into the first section can be longer than a section holds, and the recorder splits it before saving. Counted as the contract counts it, on the text that is sent.
  const tooLong = sections.some((s) => s.text.length > SECTION_TEXT_MAX);
  const nothingToSave = defs.length === 0 ? cleanSummary === '' : sections.length === 0 || tooLong;
  const save = useMutation({
    mutationFn: () =>
      orpc.meetings.results.saveSummary.call({
        ...(defs.length === 0 ? { meetingId, summary: cleanSummary, decisions: decisionList } : { meetingId, sections, decisions: decisionList }),
        ...(basedOn === undefined ? {} : { basedOn }),
      }),
    onSuccess: async () => {
      if (defs.length === 0) setText(cleanTypedText);
      else setValues((current) => Object.fromEntries(defs.map((d) => [d.key, cleanTypedText(current[d.key] ?? '')])));
      setLines(decisionList.join('\n'));
      await refreshMeeting(meetingId);
    },
    onSettled: lock.release,
  });
  const dirty = isSummaryDraftDirty({ summary, decisions, template, copy, text, values, lines });
  const unsavedOrPending = dirty || save.isPending;
  useEffect(() => {
    onDirtyChange?.(unsavedOrPending);
  }, [unsavedOrPending, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);
  return (
    <div className="space-y-2">
      {defs.length === 0 ? (
        <Textarea aria-label={t('summary')} value={text} maxLength={8000} rows={5} onChange={(e) => setText(e.target.value)} />
      ) : (
        <div className="space-y-2" data-testid="section-editor">
          {reflowed && <p className="text-xs text-muted-foreground">{tm('templates.reflow')}</p>}
          {tooLong && <ErrorText>{tm('templates.tooLong')}</ErrorText>}
          {defs.map((d) => (
            <div key={d.key} className="space-y-1">
              <label htmlFor={`${sectionIdBase}-section-${d.key}`} className="text-xs font-medium">
                {heading(d.key)}
              </label>
              <Textarea id={`${sectionIdBase}-section-${d.key}`} value={values[d.key] ?? ''} maxLength={SECTION_TEXT_MAX} rows={3} onChange={(e) => setValues((v) => ({ ...v, [d.key]: e.target.value }))} />
            </div>
          ))}
        </div>
      )}
      <Textarea aria-label={t('decisions')} placeholder={t('decisionsHint')} value={lines} rows={3} onChange={(e) => setLines(e.target.value)} />
      {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
      <Button
        size="sm"
        className="max-md:min-h-11"
        loading={save.isPending}
        disabled={nothingToSave}
        onClick={() => {
          if (!nothingToSave && lock.take()) save.mutate();
        }}
        data-testid="save-summary-button"
      >
        {t('saveDraft')}
      </Button>
    </div>
  );
}

export function SummaryText({ summary, decisions, template, copy = null, decisionIdPrefix }: { summary: string; decisions: string[]; template: MeetingSummaryTemplate; copy?: MinutesTemplateCopy | null; decisionIdPrefix?: string | undefined }) {
  const t = useTranslations('meetings.results');
  const heading = useSectionHeading(template, copy);
  // A template's text is shown under its headings; text that is not in the template's form is shown whole.
  const sections = textToSections(template, summary, copy?.sections ?? null)?.filter((s) => s.text !== '') ?? null;
  return (
    <div className="space-y-2 text-sm">
      {sections === null ? (
        <p className="whitespace-pre-wrap">{summary}</p>
      ) : (
        sections.map((s) => (
          <div key={s.key}>
            <p className="text-xs font-medium text-muted-foreground">{heading(s.key)}</p>
            <p className="whitespace-pre-wrap">{s.text}</p>
          </div>
        ))
      )}
      {decisions.length > 0 && (
        <div>
          <p className="text-xs font-medium text-muted-foreground">{t('decisions')}</p>
          <ul className="list-disc space-y-1 pl-5">
            {decisions.map((d, i) => (
              <li key={`${i}-${d}`} {...(decisionIdPrefix ? { id: `${decisionIdPrefix}${i + 1}` } : {})}>{d}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function NewItem({ meetingId, readers }: { meetingId: string; readers: readonly string[] }) {
  const t = useTranslations('meetings.results');
  const org = useQuery(orpc.org.get.queryOptions());
  const members = org.data?.members ?? [];
  const [title, setTitle] = useState('');
  const [who, setWho] = useState('');
  const [whoUserId, setWhoUserId] = useState('');
  const [when, setWhen] = useState('');
  const [whenDate, setWhenDate] = useState('');
  const [dateHalfTyped, setDateHalfTyped] = useState(false);
  const composing = useRef(false);
  const lock = useRequestLock();
  const cleanTitle = cleanTypedLine(title);
  const create = useMutation({
    mutationFn: () =>
      orpc.meetings.actionItems.create.call({ meetingId, title: cleanTitle, who: cleanTypedLine(who), whoUserId: whoUserId || null, when: cleanTypedLine(when), whenDate: whenDate || null, transcriptSeconds: null }),
    onSuccess: () => {
      setTitle('');
      setWho('');
      setWhoUserId('');
      setWhen('');
      setWhenDate('');
      void refreshMeeting(meetingId);
    },
    onSettled: lock.release,
  });
  return (
    <form
      className="space-y-2 rounded-lg border p-3"
      data-testid="new-item-form"
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
      }}
      // The Enter that ends a composition is not a submit; Safari sends it after the composition ended.
      onKeyDown={(e) => {
        if (e.key === 'Enter' && isImeComposing(e)) e.preventDefault();
      }}
      onSubmit={(e) => {
        e.preventDefault();
        if (cleanTitle === '' || composing.current || hasInvalidDate(e.currentTarget)) return;
        if (lock.take()) create.mutate();
      }}
    >
      <Input aria-label={t('itemTitle')} placeholder={t('itemTitle')} value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} />
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label={t('who')} placeholder={t('who')} value={who} maxLength={200} onChange={(e) => setWho(e.target.value)} className="w-40" />
        <NativeSelect aria-label={t('attendee')} className="max-md:min-h-11" value={whoUserId} onChange={(e) => setWhoUserId(e.target.value)}>
          <option value="">{t('noAttendee')}</option>
          {readers.map((r) => (
            <option key={r} value={r}>
              {memberLabel(members, r, t('unknownMember'))}
            </option>
          ))}
        </NativeSelect>
        <Input aria-label={t('when')} placeholder={t('when')} value={when} maxLength={200} onChange={(e) => setWhen(e.target.value)} className="w-40" />
        {/* The field keeps a half-typed date to itself and drops it on leaving, so the button is off while the date is half typed. */}
        <span
          onInput={(e) => {
            if (e.target instanceof HTMLInputElement) setDateHalfTyped(e.target.type === 'text' && dateFieldError(e.target.value, 'day') !== null);
          }}
          onBlur={() => setDateHalfTyped(false)}
        >
          <DateInput aria-label={t('date')} value={whenDate} onChange={setWhenDate} />
        </span>
      </div>
      {create.error && <ErrorText>{errorMessage(create.error)}</ErrorText>}
      <Button size="sm" type="submit" className="max-md:min-h-11" loading={create.isPending} disabled={cleanTitle === '' || dateHalfTyped} data-testid="new-item-submit">
        {t('addItem')}
      </Button>
    </form>
  );
}

// One item: a reader (or the recorder) confirms the title, the date and the seat, then makes the task.
// The click that has the member's own Vy read the said name when code found nobody (#3921, step 2). Absent when AI is off here (no model, the deployment's switch, no right to work with Vy, a pause or a spent
// budget): the plain "pick the seat" flow is the whole feature then, with no button and no message about what is not there. The answer is text on the page; nothing is stored.
function AskVy({ itemId, answer, onAnswer }: { itemId: string; answer: AssigneeAnswer | null; onAnswer: (answer: AssigneeAnswer) => void }) {
  const t = useTranslations('meetings.results');
  const status = useQuery({ ...orpc.meetings.assignee.status.queryOptions({ input: {} }), ...READ_ONCE });
  const lock = useRequestLock();
  const ask = useMutation({ mutationFn: (): Promise<AssigneeAnswer> => orpc.meetings.assignee.suggest.call({ itemId }), onSuccess: onAnswer, onSettled: lock.release });
  if (status.data?.enabled !== true) return null;
  const code = answer?.errorCode ?? null;
  return (
    <div className="flex flex-wrap items-center gap-2" data-testid="assignee-ask">
      {answer?.state !== 'suggested' && (
        <Button
          size="sm"
          variant="ghost"
          className="max-md:min-h-11"
          loading={ask.isPending}
          disabled={ask.isPending}
          onClick={() => {
            if (lock.take()) ask.mutate();
          }}
          data-testid="assignee-ask-button"
        >
          {t('askVy')}
        </Button>
      )}
      <span aria-live="polite" className="text-xs text-muted-foreground">
        {ask.isPending && t('askVyRunning')}
        {answer?.state === 'none' && t('askVyNone')}
        {answer?.state === 'failed' && `${t('askVyFailed')} ${t(`askVyCodes.${code === 'AI_BUDGET_EXHAUSTED' || code === 'AI_STOPPED' || code === 'ASSIGNEE_BUSY' ? code : 'default'}`)}`}
      </span>
      {ask.error && <ErrorText>{errorMessage(ask.error)}</ErrorText>}
    </div>
  );
}

// A personal to-do (and the calendar block that hangs on it) is offered only for work with no team task yet: an accepted item already has one, and a second copy
// of the same work is what the batch path refuses too (#7522, #8859).
export function canOfferPersonalTodo({ notesOn, status, stage, isRecorder, tainted }: { notesOn: boolean; status: ActionItemView['status']; stage: ActionItemView['stage']; isRecorder: boolean; tainted: boolean }): boolean {
  return notesOn && status === 'suggested' && (stage === 'published' || (isRecorder && !tainted));
}

// Inline edit matches `meetings.action_item.edit` + RLS `action_item_update`: non-viewer recorder only, on unaccepted/undismissed draft items.
export function canEditActionItem({
  isRecorder,
  orgRole,
  stage,
  status,
}: {
  isRecorder: boolean;
  orgRole: string | undefined;
  stage: ActionItemView['stage'];
  status: ActionItemView['status'];
}): boolean {
  return isRecorder && Boolean(orgRole && orgRole !== 'viewer') && stage === 'draft' && status === 'suggested';
}

const MEETING_ACCESS_REVOKED_CODES = new Set([
  'NOT_FOUND',
  'MEETING_NOT_FOUND',
  'MODULE_OFF',
  'FORBIDDEN',
  'NOT_A_MEMBER',
  'USER_DISABLED',
  'UNAUTHORIZED',
  'UNAUTHENTICATED',
  'SESSION_REVOKED',
  'SESSION_REVOKED_IN_ORG',
]);

export function isMeetingResultsAccessRevokedError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; status?: unknown; data?: { code?: unknown } | null; message?: unknown };
  const code =
    typeof e.code === 'string' && e.code !== ''
      ? e.code
      : typeof e.data?.code === 'string' && e.data.code !== ''
        ? e.data.code
        : null;
  if (code && MEETING_ACCESS_REVOKED_CODES.has(code)) return true;
  if (e.status === 401 || e.status === 403 || e.status === 404) return true;
  if (error instanceof Error && MEETING_ACCESS_REVOKED_CODES.has(error.message)) return true;
  return false;
}

function suggestionSignature(suggestion: ActionItemView['suggestion']): string {
  if (!suggestion) return '';
  return `${suggestion.userId}|${suggestion.source}|${suggestion.name}|${suggestion.positions.map((p) => p.id).join(',')}`;
}

function positionsSignature(positions: ActionItemView['positions']): string {
  return positions.map((p) => p.id).join(',');
}

export function isActionItemConflictError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { code?: unknown; status?: unknown; data?: { code?: unknown } | null; message?: unknown };
  const code =
    typeof e.code === 'string' && e.code !== ''
      ? e.code
      : typeof e.data?.code === 'string' && e.data.code !== ''
        ? e.data.code
        : null;
  if (
    code === 'DRAFT_STALE' ||
    code === 'CONFLICT' ||
    code === 'STALE' ||
    code === 'STALE_REVISION' ||
    code === 'ACTION_ITEM_ACCEPTED' ||
    code === 'ACTION_ITEM_DISMISSED' ||
    code === 'ACTION_ITEM_NOT_FOUND'
  ) {
    return true;
  }
  if (e.status === 409) return true;
  if (
    error instanceof Error &&
    (error.message === 'DRAFT_STALE' || error.message === 'CONFLICT' || error.message === 'STALE')
  ) {
    return true;
  }
  return false;
}

export interface ActionItemEditBaseline {
  title: string;
  who: string;
  whoUserId: string;
  when: string;
  whenDate: string;
  basedOn: string | undefined;
}

export interface ActionItemEditDraft {
  title: string;
  who: string;
  whoUserId: string;
  when: string;
  whenDate: string;
}

export interface ActionItemEditPayload {
  itemId: string;
  title?: string;
  who?: string;
  whoUserId?: string | null;
  when?: string;
  whenDate?: string | null;
  basedOn?: string;
}

export function buildActionItemEditPayload({
  itemId,
  baseline,
  draft,
}: {
  itemId: string;
  baseline: ActionItemEditBaseline;
  draft: ActionItemEditDraft;
}): ActionItemEditPayload | null {
  const nextTitle = draft.title.trim();
  const nextWho = draft.who.trim();
  const nextWhoUserId = draft.whoUserId || null;
  const baselineWhoUserId = baseline.whoUserId || null;
  const nextWhen = draft.when.trim();
  const nextWhenDate = draft.whenDate || null;
  const baselineWhenDate = baseline.whenDate || null;
  const changed =
    nextTitle !== baseline.title ||
    nextWho !== baseline.who ||
    nextWhoUserId !== baselineWhoUserId ||
    nextWhen !== baseline.when ||
    nextWhenDate !== baselineWhenDate;
  if (!changed) return null;
  return {
    itemId,
    ...(nextTitle !== baseline.title ? { title: nextTitle } : {}),
    ...(nextWho !== baseline.who ? { who: nextWho } : {}),
    ...(nextWhoUserId !== baselineWhoUserId ? { whoUserId: nextWhoUserId } : {}),
    ...(nextWhen !== baseline.when ? { when: nextWhen } : {}),
    ...(nextWhenDate !== baselineWhenDate ? { whenDate: nextWhenDate } : {}),
    ...(baseline.basedOn === undefined ? {} : { basedOn: baseline.basedOn }),
  };
}

export function attendeeOptionIds(
  readers: readonly string[],
  currentUserId: string | null,
  currentWhoUserId: string | null,
): string[] {
  const ids: string[] = [];
  const push = (id: string | null | undefined) => {
    if (id && !ids.includes(id)) ids.push(id);
  };
  push(currentUserId);
  for (const r of readers) push(r);
  push(currentWhoUserId);
  return ids;
}

function ActionItemEditForm({
  editIdBase,
  editErrorId,
  editTitle,
  editWho,
  editWhoUserId,
  editWhen,
  editWhenDate,
  showReload,
  editErrorText,
  hasValidationError,
  isPending,
  isReloading,
  canSubmit,
  attendeeOptions,
  orgMembers,
  titleInputRef,
  onTitleChange,
  onWhoChange,
  onWhoUserIdChange,
  onWhenChange,
  onWhenDateChange,
  onSubmit,
  onCancel,
  onReloadLatest,
}: {
  editIdBase: string;
  editErrorId: string;
  editTitle: string;
  editWho: string;
  editWhoUserId: string;
  editWhen: string;
  editWhenDate: string;
  showReload: boolean;
  editErrorText: string | null;
  hasValidationError: boolean;
  isPending: boolean;
  isReloading: boolean;
  canSubmit: boolean;
  attendeeOptions: readonly string[];
  orgMembers: ReadonlyArray<{ userId: string; displayName: string | null; email: string }>;
  titleInputRef: RefObject<HTMLInputElement | null>;
  onTitleChange: (value: string) => void;
  onWhoChange: (value: string) => void;
  onWhoUserIdChange: (value: string) => void;
  onWhenChange: (value: string) => void;
  onWhenDateChange: (value: string) => void;
  onSubmit: (formEl: HTMLFormElement | null) => void;
  onCancel: () => void;
  onReloadLatest: () => void;
}) {
  const t = useTranslations('meetings.results');
  const formRef = useRef<HTMLFormElement | null>(null);
  const lockedBusy = isPending || isReloading;
  return (
    <form
      ref={formRef}
      className="space-y-2 rounded-lg border border-border bg-muted/20 p-3"
      aria-label={t('editFormLabel')}
      data-testid="action-item-edit-form"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(e.currentTarget);
      }}
      onKeyDown={(e) => {
        if (isImeComposing(e)) return;
        if (e.key === 'Escape' && !lockedBusy) {
          e.preventDefault();
          e.stopPropagation();
          onCancel();
        } else if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229 && (e.target as HTMLElement | null)?.tagName === 'INPUT') {
          e.preventDefault();
          onSubmit(formRef.current);
        }
      }}
    >
      <div className="space-y-1">
        <Label htmlFor={`${editIdBase}-title`}>{t('itemTitle')}</Label>
        <Input
          ref={titleInputRef}
          id={`${editIdBase}-title`}
          value={editTitle}
          maxLength={ITEM_TITLE_MAX}
          disabled={lockedBusy}
          aria-invalid={hasValidationError || undefined}
          {...(editErrorText ? { 'aria-describedby': editErrorId } : {})}
          onChange={(e) => onTitleChange(e.target.value)}
          data-testid="action-item-edit-title"
        />
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <div className="space-y-1">
          <Label htmlFor={`${editIdBase}-who`}>{t('who')}</Label>
          <Input
            id={`${editIdBase}-who`}
            value={editWho}
            maxLength={ITEM_TEXT_MAX}
            disabled={lockedBusy}
            onChange={(e) => onWhoChange(e.target.value)}
            className="w-40"
            data-testid="action-item-edit-who"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${editIdBase}-attendee`}>{t('attendee')}</Label>
          <NativeSelect
            id={`${editIdBase}-attendee`}
            value={editWhoUserId}
            disabled={lockedBusy}
            onChange={(e) => onWhoUserIdChange(e.target.value)}
            data-testid="action-item-edit-attendee"
          >
            <NativeSelectOption value="">{t('noAttendee')}</NativeSelectOption>
            {attendeeOptions.map((r) => (
              <NativeSelectOption key={r} value={r}>
                {memberLabel(orgMembers, r, t('unknownMember'))}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${editIdBase}-when`}>{t('when')}</Label>
          <Input
            id={`${editIdBase}-when`}
            value={editWhen}
            maxLength={ITEM_TEXT_MAX}
            disabled={lockedBusy}
            onChange={(e) => onWhenChange(e.target.value)}
            className="w-40"
            data-testid="action-item-edit-when"
          />
        </div>
        <div className="space-y-1">
          <Label htmlFor={`${editIdBase}-date`}>{t('date')}</Label>
          <DateInput
            id={`${editIdBase}-date`}
            value={editWhenDate}
            disabled={lockedBusy}
            onChange={onWhenDateChange}
            data-testid="action-item-edit-date"
          />
        </div>
      </div>
      {editErrorText && <ErrorText id={editErrorId}>{editErrorText}</ErrorText>}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="submit"
          size="sm"
          loading={isPending}
          disabled={!canSubmit || isReloading}
          className="max-md:min-h-11"
          data-testid="action-item-edit-save"
        >
          {t('editSave')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={lockedBusy}
          onClick={onCancel}
          className="max-md:min-h-11"
          data-testid="action-item-edit-cancel"
        >
          {t('editCancel')}
        </Button>
        {showReload && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            loading={isReloading}
            disabled={lockedBusy}
            onClick={onReloadLatest}
            className="max-md:min-h-11"
            data-testid="action-item-edit-reload"
          >
            {t('editReloadLatest')}
          </Button>
        )}
      </div>
    </form>
  );
}

function Item({
  meetingId,
  item,
  isRecorder,
  orgRole,
  readers = [],
  currentUserId = null,
  orgMembers = [],
  redactedEpoch = 0,
  notesOn = false,
  slug,
  savedTodo = null,
  onJump,
  onEditingStateChange,
}: {
  meetingId: string;
  item: ActionItemView;
  isRecorder: boolean;
  orgRole?: string | undefined;
  readers?: readonly string[];
  currentUserId?: string | null;
  orgMembers?: ReadonlyArray<{ userId: string; displayName: string | null; email: string }>;
  redactedEpoch?: number;
  notesOn?: boolean;
  slug?: string | undefined;
  savedTodo?: NoteMeetingHandoffActionItemTodo | null;
  onJump?: ((second: number) => void) | undefined;
  onEditingStateChange?: ((itemId: string, active: boolean) => void) | undefined;
}) {
  const t = useTranslations('meetings.results');
  const chart = useQuery(orpc.chart.get.queryOptions());
  // Who the item points at: the attendee it names, else the person the said name probably means (a suggestion only, found by code).
  // Vy's answer to a click (step 2) stands in for it when code found nobody; it is only text on the page, never stored.
  const [vy, setVy] = useState<AssigneeAnswer | null>(null);
  const [localSavedTodo, setLocalSavedTodo] = useState<NoteMeetingHandoffActionItemTodo | null>(null);
  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState(item.title);
  const [editWho, setEditWho] = useState(item.who);
  const [editWhoUserId, setEditWhoUserId] = useState(item.whoUserId ?? '');
  const [editWhen, setEditWhen] = useState(item.when);
  const [editWhenDate, setEditWhenDate] = useState(item.whenDate ?? '');
  const [editBaseline, setEditBaseline] = useState<ActionItemEditBaseline>(() => ({
    title: item.title,
    who: item.who,
    whoUserId: item.whoUserId ?? '',
    when: item.when,
    whenDate: item.whenDate ?? '',
    basedOn: item.updatedAt,
  }));
  const [editConflict, setEditConflict] = useState(false);
  const [editValidationError, setEditValidationError] = useState<string | null>(null);
  const [reloadingEdit, setReloadingEdit] = useState(false);
  const itemRowRef = useRef<HTMLLIElement | null>(null);
  const editTriggerRef = useRef<HTMLButtonElement | null>(null);
  const editTitleInputRef = useRef<HTMLInputElement | null>(null);
  const hadEditOpenRef = useRef(false);
  const wasEditPendingRef = useRef(false);
  const editInFlightRef = useRef(false);
  const editIdBase = useId();
  const editErrorId = `${editIdBase}-error`;
  const lastEpochRef = useRef(redactedEpoch);
  useEffect(() => {
    if (redactedEpoch !== lastEpochRef.current) {
      lastEpochRef.current = redactedEpoch;
      setVy(null);
      setLocalSavedTodo(null);
      hadEditOpenRef.current = false;
      setEditing(false);
      setEditConflict(false);
      setEditValidationError(null);
    }
  }, [redactedEpoch]);
  useEffect(() => {
    if (editing) {
      hadEditOpenRef.current = true;
      editTitleInputRef.current?.focus();
    } else if (hadEditOpenRef.current) {
      hadEditOpenRef.current = false;
      if (editTriggerRef.current) editTriggerRef.current.focus();
      else itemRowRef.current?.focus();
    }
  }, [editing]);
  const suggested = item.whoUserId === null ? (item.suggestion ?? (vy?.suggestion ? { ...vy.suggestion, source: 'vy' as const } : null)) : null;
  const offered = suggested ? suggested.positions : item.positions;
  // Their own seats first, then the others (a person may give the work to any seat).
  const own = new Set(offered.map((p) => p.id));
  const seats = (chart.data?.positions ?? []).filter((p) => p.status !== 'archived').sort((a, b) => Number(own.has(b.id)) - Number(own.has(a.id)));
  const [title, setTitle] = useState(item.title);
  const [due, setDue] = useState(item.whenDate ?? '');
  // The seat is preselected only when that person holds exactly one; otherwise a person picks it (the code never picks).
  const [seat, setSeat] = useState(offered.length === 1 ? (offered[0] as { id: string }).id : '');
  const prevServerRef = useRef({
    id: item.id,
    title: item.title,
    whenDate: item.whenDate,
    who: item.who,
    whoUserId: item.whoUserId,
    suggestionKey: suggestionSignature(item.suggestion),
    positionsKey: positionsSignature(item.positions),
  });
  useEffect(() => {
    const prev = prevServerRef.current;
    const nextSuggestionKey = suggestionSignature(item.suggestion);
    const nextPositionsKey = positionsSignature(item.positions);
    const idChanged = prev.id !== item.id;
    const titleChanged = idChanged || prev.title !== item.title;
    const dueChanged = idChanged || prev.whenDate !== item.whenDate;
    const whoChanged =
      idChanged ||
      prev.who !== item.who ||
      prev.whoUserId !== item.whoUserId ||
      prev.suggestionKey !== nextSuggestionKey ||
      prev.positionsKey !== nextPositionsKey;
    if (titleChanged || dueChanged || whoChanged) {
      prevServerRef.current = {
        id: item.id,
        title: item.title,
        whenDate: item.whenDate,
        who: item.who,
        whoUserId: item.whoUserId,
        suggestionKey: nextSuggestionKey,
        positionsKey: nextPositionsKey,
      };
      if (titleChanged) setTitle(item.title);
      if (dueChanged) setDue(item.whenDate ?? '');
      if (whoChanged) {
        if (idChanged || prev.who !== item.who || prev.whoUserId !== item.whoUserId || prev.suggestionKey !== nextSuggestionKey) {
          setVy(null);
        }
        const nextSuggested = item.whoUserId === null ? item.suggestion : null;
        const nextOffered = nextSuggested ? nextSuggested.positions : item.positions;
        setSeat(nextOffered.length === 1 ? (nextOffered[0] as { id: string }).id : '');
      }
      if (idChanged) {
        setLocalSavedTodo(null);
        hadEditOpenRef.current = false;
        setEditing(false);
        setEditConflict(false);
        setEditValidationError(null);
      }
    }
  }, [item.id, item.title, item.whenDate, item.who, item.whoUserId, item.positions, item.suggestion]);
  const resultsGetKey = orpc.meetings.results.get.queryOptions({ input: { meetingId } }).queryKey;
  const editMutation = useMutation({
    mutationFn: (payload: ActionItemEditPayload) => orpc.meetings.actionItems.edit.call(payload),
    onSettled: () => {
      editInFlightRef.current = false;
    },
    onSuccess: (_res, payload) => {
      setEditConflict(false);
      setEditValidationError(null);
      setEditing(false);
      if (payload.who !== undefined || payload.whoUserId !== undefined) {
        setVy(null);
        setSeat('');
      }
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.get.key({ input: { meetingId } }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.redactCandidates.key({ input: { meetingId } }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.actionItems.openList.key() });
      if (payload.title !== undefined) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.translation.get.key({ input: { meetingId } }) });
      }
      toast(t('editSaved'), 'success');
    },
    onError: (err) => {
      if (isActionItemConflictError(err)) {
        setEditConflict(true);
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.get.key({ input: { meetingId } }) });
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.actionItems.openList.key() });
      } else if (isMeetingResultsAccessRevokedError(err)) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.get.key({ input: { meetingId } }) });
      }
    },
  });
  const isInlineEditActive = editing || editMutation.isPending || reloadingEdit;
  useEffect(() => {
    onEditingStateChange?.(item.id, isInlineEditActive);
  }, [item.id, isInlineEditActive, onEditingStateChange]);
  useEffect(() => () => onEditingStateChange?.(item.id, false), [item.id, onEditingStateChange]);
  useEffect(() => {
    if (editMutation.isPending) {
      wasEditPendingRef.current = true;
    } else if (wasEditPendingRef.current) {
      wasEditPendingRef.current = false;
      if (editMutation.error && editing) {
        editTitleInputRef.current?.focus();
      }
    }
  }, [editMutation.isPending, editMutation.error, editing]);
  const accept = useMutation({
    mutationFn: () =>
      orpc.meetings.actionItems.accept.call({ itemId: item.id, confirmed: true, title: title.trim(), due: due || null, positionId: seat, ...(item.updatedAt === undefined ? {} : { basedOn: item.updatedAt }) }),
    onSuccess: () => void refreshMeeting(meetingId),
  });
  const saveTodo = useMutation({
    mutationFn: () =>
      orpc.notes.todos.fromMeetingActionItem.call({
        meetingId,
        itemIds: [item.id],
        timeZone: browserTimeZone(),
      }),
    onSuccess: (res) => {
      const first = res.todos[0];
      if (first) {
        setLocalSavedTodo({
          actionItemId: item.id,
          todoId: first.todoId,
          revision: first.revision,
          status: 'open',
          dueOn: item.whenDate ?? null,
          dueTime: null,
          durationMinutes: null,
          calendarEventId: null,
        });
      }
      void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.notes.meetingHandoffState.key({ input: { meetingId } }) });
    },
  });
  const remove = useMutation({ mutationFn: () => orpc.meetings.actionItems.delete.call({ itemId: item.id }), onSuccess: () => void refreshMeeting(meetingId) });
  const editable = canEditActionItem({ isRecorder, orgRole, stage: item.stage, status: item.status });
  const openEdit = () => {
    setEditTitle(item.title);
    setEditWho(item.who);
    setEditWhoUserId(item.whoUserId ?? '');
    setEditWhen(item.when);
    setEditWhenDate(item.whenDate ?? '');
    setEditBaseline({
      title: item.title,
      who: item.who,
      whoUserId: item.whoUserId ?? '',
      when: item.when,
      whenDate: item.whenDate ?? '',
      basedOn: item.updatedAt,
    });
    setEditConflict(false);
    setEditValidationError(null);
    editMutation.reset();
    setEditing(true);
  };
  const cancelEdit = () => {
    if (editMutation.isPending || reloadingEdit) return;
    setEditConflict(false);
    setEditValidationError(null);
    editMutation.reset();
    setEditing(false);
  };
  const reloadLatest = async () => {
    if (editMutation.isPending || reloadingEdit) return;
    const qs = queryClient.getQueryState(resultsGetKey);
    let latestItem: ActionItemView | undefined = item;
    if (!qs || qs.isInvalidated || qs.status === 'error') {
      setReloadingEdit(true);
      try {
        await queryClient.refetchQueries({ queryKey: resultsGetKey });
        const afterState = queryClient.getQueryState(resultsGetKey);
        if (afterState?.status === 'error') {
          return;
        }
        const fresh = queryClient.getQueryData<MeetingResultsData>(resultsGetKey);
        latestItem = fresh?.items.find((entry) => entry.id === item.id);
      } finally {
        setReloadingEdit(false);
      }
    } else {
      const fresh = queryClient.getQueryData<MeetingResultsData>(resultsGetKey);
      latestItem = fresh?.items.find((entry) => entry.id === item.id) ?? item;
    }
    if (
      !latestItem ||
      !canEditActionItem({
        isRecorder,
        orgRole,
        stage: latestItem.stage,
        status: latestItem.status,
      })
    ) {
      setEditConflict(false);
      setEditValidationError(null);
      editMutation.reset();
      setEditing(false);
      return;
    }
    setEditTitle(latestItem.title);
    setEditWho(latestItem.who);
    setEditWhoUserId(latestItem.whoUserId ?? '');
    setEditWhen(latestItem.when);
    setEditWhenDate(latestItem.whenDate ?? '');
    setEditBaseline({
      title: latestItem.title,
      who: latestItem.who,
      whoUserId: latestItem.whoUserId ?? '',
      when: latestItem.when,
      whenDate: latestItem.whenDate ?? '',
      basedOn: latestItem.updatedAt,
    });
    setEditConflict(false);
    setEditValidationError(null);
    editMutation.reset();
    editTitleInputRef.current?.focus();
  };
  const submitEdit = (formEl?: HTMLFormElement | null) => {
    if (editMutation.isPending || editInFlightRef.current || reloadingEdit || !editable) return;
    if (formEl && hasInvalidDate(formEl)) {
      formEl.reportValidity();
      const invalidField = formEl.querySelector('input[aria-invalid="true"]');
      if (invalidField instanceof HTMLElement) invalidField.focus();
      return;
    }
    const trimmed = editTitle.trim();
    if (trimmed === '') {
      setEditValidationError(t('editTitleEmpty'));
      editTitleInputRef.current?.focus();
      return;
    }
    if (trimmed.length > ITEM_TITLE_MAX) {
      setEditValidationError(t('editTitleTooLong', { max: String(ITEM_TITLE_MAX) }));
      editTitleInputRef.current?.focus();
      return;
    }
    const payload = buildActionItemEditPayload({
      itemId: item.id,
      baseline: editBaseline,
      draft: {
        title: editTitle,
        who: editWho,
        whoUserId: editWhoUserId,
        when: editWhen,
        whenDate: editWhenDate,
      },
    });
    if (!payload) {
      if (!editConflict) {
        setEditValidationError(null);
        editMutation.reset();
        setEditing(false);
      }
      return;
    }
    setEditValidationError(null);
    editInFlightRef.current = true;
    editMutation.mutate(payload);
  };
  const open = item.status === 'suggested';
  const attendeeOptions = attendeeOptionIds(readers, isRecorder ? currentUserId : null, item.whoUserId);
  const editAttendeeOptions =
    editing && editBaseline.whoUserId && !attendeeOptions.includes(editBaseline.whoUserId)
      ? [...attendeeOptions, editBaseline.whoUserId]
      : attendeeOptions;
  const editLockedOut = !editable;
  const editErrorText =
    editValidationError ??
    (editLockedOut
      ? t('editLocked')
      : editConflict
        ? t('editConflict')
        : editMutation.error
          ? errorMessage(editMutation.error)
          : null);
  const canSavePersonalTodo = canOfferPersonalTodo({ notesOn, status: item.status, stage: item.stage, isRecorder, tainted: item.tainted });
  const effectiveTodo =
    savedTodo !== null && (localSavedTodo === null || (savedTodo.revision ?? 0) >= (localSavedTodo.revision ?? 0))
      ? savedTodo
      : localSavedTodo;
  const effectiveTodoId = effectiveTodo?.todoId ?? null;
  const timeboxControl = canSavePersonalTodo ? (
    <MeetingActionTimebox
      meetingId={meetingId}
      actionItemId={item.id}
      preferredDueOn={due || item.whenDate || null}
      savedTodo={effectiveTodo}
      slug={slug}
      redactedEpoch={redactedEpoch}
      onTodoUpdated={setLocalSavedTodo}
    />
  ) : null;
  // An item that already became a team task keeps only the badge of a to-do saved before it was accepted (#8859).
  const savedTodoBadgeOnly = notesOn && !canSavePersonalTodo && item.status === 'accepted' && effectiveTodoId !== null;
  const personalTodoControl = savedTodoBadgeOnly ? (
    <span className="inline-flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="saved-as-personal-todo">
      <Badge variant="secondary">{t('savedAsPersonalTodo')}</Badge>
    </span>
  ) : canSavePersonalTodo ? (
    effectiveTodoId !== null ? (
      <span className="inline-flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="saved-as-personal-todo">
        <Badge variant="secondary">{t('savedAsPersonalTodo')}</Badge>
        {slug ? (
          <Link to="/$slug/my-work" params={{ slug }} className={`text-link underline ${PHONE_TARGET}`}>
            {t('openMyWork')}
          </Link>
        ) : null}
        {timeboxControl}
      </span>
    ) : (
      <span className="inline-flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          loading={saveTodo.isPending}
          onClick={() => saveTodo.mutate()}
          data-testid="save-as-personal-todo"
        >
          {t('saveAsPersonalTodo')}
        </Button>
        {timeboxControl}
      </span>
    )
  ) : null;
  return (
    <li
      ref={itemRowRef}
      tabIndex={-1}
      {...(item.stage === 'published' ? { id: `meeting-action-${item.id}` } : {})}
      className="space-y-2 py-3 text-sm outline-none"
      data-testid="action-item"
    >
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {item.transcriptSeconds != null &&
          (onJump ? (
            <button
              type="button"
              className="inline-flex items-center rounded px-1 font-mono text-link underline-offset-2 hover:underline focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none max-md:min-h-11"
              aria-label={t('jumpToTranscript', { time: clock(item.transcriptSeconds) })}
              onClick={() => onJump(item.transcriptSeconds as number)}
              data-testid="action-item-timestamp-jump"
            >
              {clock(item.transcriptSeconds)}
            </button>
          ) : (
            <span className="font-mono">{clock(item.transcriptSeconds)}</span>
          ))}
        {item.who && <span>{item.who}</span>}
        {item.when && <span>{item.when}</span>}
        {item.flags.includes('contact_in_title') && <Badge variant="outline">{t('flagContact')}</Badge>}
        {item.flags.includes('asked_aloud') && <Badge variant="outline">{t('flagAskedAloud')}</Badge>}
        {item.tainted && <Badge variant="outline">{t('fromVy')}</Badge>}
        {item.status === 'accepted' && <Badge>{t('accepted')}</Badge>}
        {item.status === 'dismissed' && <Badge variant="secondary">{t('dismissed')}</Badge>}
        {item.stage === 'draft' && <Badge variant="secondary">{t('draft')}</Badge>}
      </div>
      {editing ? (
        <ActionItemEditForm
          editIdBase={editIdBase}
          editErrorId={editErrorId}
          editTitle={editTitle}
          editWho={editWho}
          editWhoUserId={editWhoUserId}
          editWhen={editWhen}
          editWhenDate={editWhenDate}
          showReload={editConflict && editable}
          editErrorText={editErrorText}
          hasValidationError={Boolean(editValidationError)}
          isPending={editMutation.isPending}
          isReloading={reloadingEdit}
          canSubmit={!editMutation.isPending && !reloadingEdit && editable && editTitle.trim() !== '' && editTitle.trim().length <= ITEM_TITLE_MAX}
          attendeeOptions={editAttendeeOptions}
          orgMembers={orgMembers}
          titleInputRef={editTitleInputRef}
          onTitleChange={(value) => {
            setEditTitle(value);
            if (editValidationError) setEditValidationError(null);
            if (!editConflict && editMutation.error) editMutation.reset();
          }}
          onWhoChange={(value) => {
            setEditWho(value);
            if (!editConflict && editMutation.error) editMutation.reset();
          }}
          onWhoUserIdChange={(value) => {
            setEditWhoUserId(value);
            if (!editConflict && editMutation.error) editMutation.reset();
          }}
          onWhenChange={(value) => {
            setEditWhen(value);
            if (!editConflict && editMutation.error) editMutation.reset();
          }}
          onWhenDateChange={(value) => {
            setEditWhenDate(value);
            if (!editConflict && editMutation.error) editMutation.reset();
          }}
          onSubmit={submitEdit}
          onCancel={cancelEdit}
          onReloadLatest={reloadLatest}
        />
      ) : open ? (
        <div className="space-y-2">
          <Input aria-label={t('taskTitle')} value={title} maxLength={300} onChange={(e) => setTitle(e.target.value)} />
          <div className="flex flex-wrap items-center gap-2">
            <NativeSelect aria-label={t('seat')} value={seat} onChange={(e) => setSeat(e.target.value)}>
              <option value="">{t('pickSeat')}</option>
              {seats.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title}
                </option>
              ))}
            </NativeSelect>
            <DateInput aria-label={t('due')} value={due} onChange={setDue} />
            <Button size="sm" loading={accept.isPending} disabled={title.trim() === '' || seat === ''} onClick={() => accept.mutate()}>
              {t('makeTask')}
            </Button>
            {editable && (
              <Button
                ref={editTriggerRef}
                type="button"
                size="sm"
                variant="outline"
                aria-expanded={false}
                aria-label={t('editItemAria', { title: item.title })}
                onClick={openEdit}
                className="max-md:min-h-11"
                data-testid="action-item-edit-button"
              >
                {t('edit')}
              </Button>
            )}
            {personalTodoControl}
            {isRecorder && item.stage === 'draft' && (
              <Button size="sm" variant="ghost" loading={remove.isPending} onClick={() => remove.mutate()}>
                {t('delete')}
              </Button>
            )}
          </div>
          {suggested && (
            <p className="text-xs text-muted-foreground" data-testid="assignee-suggestion">
              <Badge variant="outline">{t('suggestedBadge')}</Badge> {t(suggested.source === 'vy' ? 'suggestedVy' : suggested.source === 'attendee' ? 'suggestedAttendee' : 'suggestedMember', { name: suggested.name })} {t(offered.length === 0 ? 'suggestedNoSeat' : offered.length === 1 ? 'suggestedOneSeat' : 'suggestedSeveralSeats')}
            </p>
          )}
          {item.whoUserId === null && item.suggestion === null && item.who.trim() !== '' && (
            <AskVy
              itemId={item.id}
              answer={vy}
              onAnswer={(answer) => {
                setVy(answer);
                // Preselected only when the person holds exactly one seat, and never over a seat a person already picked.
                const held = answer.suggestion?.positions ?? [];
                if (held.length === 1 && seat === '') setSeat((held[0] as { id: string }).id);
              }}
            />
          )}
          {!suggested && item.positions.length > 1 && <p className="text-xs text-muted-foreground">{t('severalSeats')}</p>}
          {(accept.error || remove.error || saveTodo.error) && <ErrorText>{errorMessage(accept.error ?? remove.error ?? saveTodo.error)}</ErrorText>}
        </div>
      ) : (
        <div className="space-y-2">
          <p>{item.title}</p>
          {personalTodoControl}
          {saveTodo.error && <ErrorText>{errorMessage(saveTodo.error)}</ErrorText>}
        </div>
      )}
    </li>
  );
}

// A fixed code the kernel sent, in words; null for a code this screen does not know.
export function codeText(t: ReturnType<typeof useTranslations>, code: unknown): string | null {
  switch (code) {
    case 'AI_BUDGET_EXHAUSTED':
    case 'AI_STOPPED':
    case 'SUMMARY_TIMEOUT':
    case 'SUMMARY_FAILED':
    case 'SUMMARY_UNPARSABLE':
    case 'SUMMARY_EMPTY':
    case 'SUMMARY_TOO_LONG':
    case 'SUMMARY_NO_TRANSCRIPT':
    case 'NOTES_TOO_LONG':
      return t(`vy.codes.${code}`);
    default:
      return null;
  }
}

// Which attendee a speaker may be (#3502), as the recorder's Vy suggested it in a finished summary run: one line per suggestion with the moment it rests on and a click of the recorder's own
// that gives the draft lines of that speaker the attendee's name. Nothing is renamed without the click; with no suggestion the block is not drawn.
export function SpeakerSuggestions({ meetingId, runId }: { meetingId: string; runId: string }) {
  const t = useTranslations('meetings.results');
  const list = useQuery({ ...orpc.meetings.results.speakerSuggestions.queryOptions({ input: { meetingId, runId } }), ...READ_ONCE });
  const name = useMutation({
    mutationFn: (s: { label: string; name: string }) => orpc.meetings.results.nameSpeaker.call({ meetingId, label: s.label, name: s.name }),
    onSuccess: () => {
      void list.refetch();
      // Narrow to transcript.get: redactCandidates is a sensitive audit-logged scan and refetches when the redaction dialog opens (#7525).
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.get.key({ input: { meetingId } }) });
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.speakingStyle.get.key({ input: { meetingId } }) });
    },
  });
  const suggestions = list.data?.suggestions ?? [];
  if (suggestions.length === 0 && !name.isSuccess) return null;
  return (
    <div className="space-y-2" data-testid="speaker-suggestions">
      <p className="text-sm font-medium">{t('vy.speakers.title')}</p>
      <p className="text-xs text-muted-foreground">{t('vy.speakers.hint')}</p>
      <ul className="space-y-1">
        {suggestions.map((s) => (
          <li key={s.label} className="flex flex-wrap items-center gap-2 text-sm">
            <span>{t('vy.speakers.line', { label: s.label, name: s.name, time: clock(s.seconds) })}</span>
            <Button size="sm" variant="outline" loading={name.isPending && name.variables?.label === s.label} onClick={() => name.mutate({ label: s.label, name: s.name })}>
              {t('vy.speakers.apply')}
            </Button>
          </li>
        ))}
      </ul>
      <p role="status" className="empty:mb-0">{name.isSuccess ? t('vy.speakers.done', { name: name.data.name, count: String(name.data.lines) }) : null}</p>
      {name.error && <ErrorText>{errorMessage(name.error)}</ErrorText>}
    </div>
  );
}

// The recorder's own Vy summarizing this meeting: ask, wait for the one answer, then copy it into the draft with a click of their own. Shown to the recorder only, and
// only when this system lets Vy summarize (the status says so); nothing is shared from here.
const AUTO_TRANSCRIBE_POLL_MS = 120_000;
const POST_TRANSCRIPT_SUMMARY_POLL_MS = 60_000;

function VySummary({ meetingId, hasModelDraft }: { meetingId: string; hasModelDraft: boolean }) {
  const t = useTranslations('meetings.results');
  const autoTranscriptPollUntil = useRef<number>(Date.now() + AUTO_TRANSCRIBE_POLL_MS);
  const postTranscriptPollUntil = useRef<number>(Date.now() + POST_TRANSCRIPT_SUMMARY_POLL_MS);
  useEffect(() => {
    autoTranscriptPollUntil.current = Date.now() + AUTO_TRANSCRIBE_POLL_MS;
    postTranscriptPollUntil.current = Date.now() + POST_TRANSCRIPT_SUMMARY_POLL_MS;
  }, [meetingId]);
  const transcriptStatus = useQuery({
    ...orpc.meetings.transcript.status.queryOptions({ input: { meetingId } }),
    refetchInterval: (q) => {
      const data = q.state.data;
      if (data?.state === 'running') return 5000;
      if (data?.enabled && data.state === 'none' && !hasModelDraft && Date.now() < autoTranscriptPollUntil.current) return 5000;
      return false;
    },
  });
  const transcriptRunning = transcriptStatus.data?.state === 'running';
  const prevTranscriptState = useRef(transcriptStatus.data?.state);
  useEffect(() => {
    const prev = prevTranscriptState.current;
    const next = transcriptStatus.data?.state;
    prevTranscriptState.current = next;
    if (prev === 'running' && next === 'ready') {
      // Worker chains meetings.summary right after closing meetings.transcribe; poll boundedly up to 60s to pick it up.
      postTranscriptPollUntil.current = Date.now() + POST_TRANSCRIPT_SUMMARY_POLL_MS;
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.summaryStatus.key({ input: { meetingId } }) });
    } else if (prev === 'running' && next !== 'running') {
      postTranscriptPollUntil.current = 0;
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.summaryStatus.key({ input: { meetingId } }) });
    }
  }, [meetingId, transcriptStatus.data?.state]);
  const status = useQuery({
    ...orpc.meetings.results.summaryStatus.queryOptions({ input: { meetingId } }),
    refetchInterval: (q) => {
      const state = q.state.data?.state;
      if (state === 'running') return 3000;
      if (state === 'none' && (transcriptRunning || Date.now() < postTranscriptPollUntil.current)) return 3000;
      return false;
    },
  });
  // The run whose speaker suggestions are shown: kept after the copy below resets the answer, so the recorder can still accept a name once the draft is theirs.
  const [suggestRun, setSuggestRun] = useState<string | null>(null);
  const lock = useRequestLock();
  const ask = useMutation({
    mutationFn: () => {
      setSuggestRun(null);
      // The copy of the earlier run is over: the suggestions of this run show only after its own copy (#5922).
      copy.reset();
      return orpc.meetings.results.summarize.call({ meetingId });
    },
    onSuccess: (r) => {
      setSuggestRun(r.state === 'ready' ? r.runId : null);
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.summaryStatus.key({ input: { meetingId } }) });
    },
    onSettled: lock.release,
  });
  const copy = useMutation({
    mutationFn: (runId: string) => orpc.meetings.results.copySummary.call({ meetingId, runId }),
    onSuccess: (_res, runId) => {
      setSuggestRun(runId);
      ask.reset();
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.summaryStatus.key({ input: { meetingId } }) });
      void refreshMeeting(meetingId);
    },
  });
  if (!status.data?.enabled) return null;
  const statusAnswer =
    status.data.state === 'ready' && status.data.runId
      ? { meetingId, runId: status.data.runId, state: 'ready' as const, errorCode: null }
      : status.data.state === 'failed' && status.data.runId
        ? { meetingId, runId: status.data.runId, state: 'failed' as const, errorCode: status.data.errorCode ?? null }
        : undefined;
  const isRunning = ask.isPending || status.data.state === 'running';
  const answer = ask.data ?? (isRunning ? undefined : statusAnswer);
  const alreadyCopied = copy.isSuccess || (ask.data === undefined && status.data.copied === true);
  const refusal = ask.error ?? copy.error;
  return (
    <div className="space-y-2 rounded-lg border p-3" data-testid="vy-summary">
      <p className="text-sm font-medium">{t('vy.title')}</p>
      <p className="text-xs text-muted-foreground">{t('vy.desc')}</p>
      {/* One live region that is always in the page, so the changes are announced (a region added together with its text often is not): the run's progress, the draft that is ready, the copy that was made. */}
      <div role="status" aria-live="polite" className="space-y-2 empty:mb-0" data-testid="vy-live">
        {isRunning && <p>{t('vy.running')}</p>}
        {answer?.state === 'ready' && !alreadyCopied && <p data-testid="vy-ready">{t('vy.ready')}</p>}
        {copy.isSuccess && <p>{t('vy.copied')}</p>}
      </div>
      {/* Only once the summary is copied: a name accepted before it changes the speaker labels the run was made from, and the copy of a run whose text changed is refused (#5922). */}
      {suggestRun !== null && copy.isSuccess && <SpeakerSuggestions meetingId={meetingId} runId={suggestRun} />}
      {answer?.state === 'ready' && !alreadyCopied && (
        <div className="space-y-2">
          {hasModelDraft && <p className="text-xs text-muted-foreground">{t('vy.copyReplaces')}</p>}
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" loading={copy.isPending} onClick={() => copy.mutate(answer.runId)}>
              {t('vy.copy')}
            </Button>
            <Button size="sm" variant="outline" loading={ask.isPending} onClick={() => { if (lock.take()) ask.mutate(); }} data-testid="vy-summary-ask">
              {t('vy.restart')}
            </Button>
          </div>
        </div>
      )}
      {answer?.state === 'failed' && <ErrorText>{`${t('vy.failed')} ${codeText(t, answer.errorCode) ?? t('vy.codes.default')}`}</ErrorText>}
      {refusal && <ErrorText>{errorMessage(refusal)}</ErrorText>}
      {!isRunning && (answer?.state !== 'ready' || alreadyCopied) && (
        <Button size="sm" variant={answer ? 'outline' : 'default'} loading={ask.isPending} onClick={() => { if (lock.take()) ask.mutate(); }} data-testid="vy-summary-ask">
          {answer ? t('vy.restart') : t('vy.start')}
        </Button>
      )}
    </div>
  );
}

function hasNotesModule(): boolean {
  try {
    return notesInstalled();
  } catch {
    return false;
  }
}

export function filterNotebooksForMeetingVisibility(
  notebooks: readonly NotebookSummary[],
  visibility: MeetingVisibility | undefined,
): NotebookSummary[] {
  if (visibility === 'org') {
    return notebooks.filter((nb) => nb.visibility === 'org');
  }
  return notebooks.filter((nb) => nb.visibility === 'org' || nb.mine);
}

export interface SummaryNoteSnapshot {
  noteId: string | null;
  revision: number | null;
  docKind: NoteDocKind | null;
  sopStatus: NoteSopStatus | null;
  reviewDueOn: string | null;
}

/** Reconciles optimistic local save/SOP state with fresher server handoffQuery props so refetched revisions/status win. */
export function resolveSummaryNoteSnapshot(
  server: SummaryNoteSnapshot,
  optimistic: SummaryNoteSnapshot | null,
): SummaryNoteSnapshot {
  if (optimistic === null || optimistic.noteId === null) {
    return server;
  }
  const serverIsNewerOrSame =
    server.noteId !== null &&
    server.revision !== null &&
    (server.noteId !== optimistic.noteId ||
      optimistic.revision === null ||
      server.revision >= optimistic.revision);
  if (serverIsNewerOrSame) {
    return server;
  }
  return {
    noteId: optimistic.noteId,
    revision: optimistic.revision ?? server.revision,
    docKind: optimistic.docKind ?? server.docKind,
    sopStatus: optimistic.sopStatus ?? server.sopStatus,
    reviewDueOn: optimistic.reviewDueOn ?? server.reviewDueOn,
  };
}

export function SaveSummaryAsNote({
  meetingId,
  visibility,
  slug,
  unsavedDraft = false,
  initialSavedNoteId = null,
  initialSavedNoteRevision = null,
  initialSavedNoteDocKind = null,
  initialSavedNoteSopStatus = null,
  initialSavedNoteReviewDueOn = null,
  eligibleItemIds = [],
  savedTodoCount = 0,
  notebooks = [],
  selectedNotebookId,
  onSelectNotebookId,
}: {
  meetingId: string;
  visibility: MeetingVisibility | undefined;
  slug: string | undefined;
  unsavedDraft?: boolean | undefined;
  initialSavedNoteId?: string | null | undefined;
  initialSavedNoteRevision?: number | null | undefined;
  initialSavedNoteDocKind?: NoteDocKind | null | undefined;
  initialSavedNoteSopStatus?: NoteSopStatus | null | undefined;
  initialSavedNoteReviewDueOn?: string | null | undefined;
  eligibleItemIds?: readonly string[] | undefined;
  savedTodoCount?: number | undefined;
  notebooks?: readonly NotebookSummary[] | undefined;
  selectedNotebookId?: string | undefined;
  onSelectNotebookId?: ((notebookId: string) => void) | undefined;
}) {
  const t = useTranslations('meetings.results');
  const hintId = useId();
  const notebookSelectId = useId();
  const [optimisticNote, setOptimisticNote] = useState<SummaryNoteSnapshot | null>(null);
  const [sopVyOpen, setSopVyOpen] = useState(false);
  const [savedTodosBatch, setSavedTodosBatch] = useState(false);
  const [localNotebookId, setLocalNotebookId] = useState('');
  const activeNotebookId = selectedNotebookId ?? localNotebookId;
  const setActiveNotebookId = onSelectNotebookId ?? setLocalNotebookId;
  const selectableNotebooks = filterNotebooksForMeetingVisibility(notebooks, visibility);
  const effectiveNotebookId = selectableNotebooks.some((nb) => nb.id === activeNotebookId) ? activeNotebookId : '';

  const serverSnapshot: SummaryNoteSnapshot = {
    noteId: initialSavedNoteId ?? null,
    revision: initialSavedNoteRevision ?? null,
    docKind: initialSavedNoteDocKind ?? null,
    sopStatus: initialSavedNoteSopStatus ?? null,
    reviewDueOn: initialSavedNoteReviewDueOn ?? null,
  };
  const resolvedNote = resolveSummaryNoteSnapshot(serverSnapshot, optimisticNote);
  const effectiveSavedNoteId = resolvedNote.noteId;
  const effectiveSavedNoteRevision = resolvedNote.revision;
  const effectiveSavedNoteDocKind = resolvedNote.docKind;
  const effectiveSavedNoteSopStatus = resolvedNote.sopStatus;
  const effectiveSavedNoteReviewDueOn = resolvedNote.reviewDueOn;
  const isSop = effectiveSavedNoteDocKind === 'sop';

  const save = useMutation({
    mutationFn: () =>
      orpc.notes.fromMeetingSummary.call({
        meetingId,
        includeHeldAt: true,
        ...(effectiveNotebookId ? { notebookId: effectiveNotebookId } : {}),
      }),
    onSuccess: (done) => {
      setOptimisticNote((prev) => ({
        noteId: done.noteId,
        revision: done.revision,
        docKind: prev?.noteId === done.noteId ? prev.docKind : (serverSnapshot.noteId === done.noteId ? serverSnapshot.docKind : 'note'),
        sopStatus: prev?.noteId === done.noteId ? prev.sopStatus : (serverSnapshot.noteId === done.noteId ? serverSnapshot.sopStatus : null),
        reviewDueOn: prev?.noteId === done.noteId ? prev.reviewDueOn : (serverSnapshot.noteId === done.noteId ? serverSnapshot.reviewDueOn : null),
      }));
      void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
    },
  });
  const saveAsSop = useMutation({
    mutationFn: () =>
      orpc.notes.fromMeetingSummary.call({
        meetingId,
        includeHeldAt: true,
        asSop: true,
        ...(effectiveNotebookId ? { notebookId: effectiveNotebookId } : {}),
      }),
    onSuccess: (done) => {
      setOptimisticNote((prev) => ({
        noteId: done.noteId,
        revision: done.revision,
        docKind: 'sop',
        sopStatus:
          (prev?.noteId === done.noteId ? prev.sopStatus : null) ??
          (serverSnapshot.noteId === done.noteId ? serverSnapshot.sopStatus : null) ??
          'draft',
        reviewDueOn:
          (prev?.noteId === done.noteId ? prev.reviewDueOn : null) ??
          (serverSnapshot.noteId === done.noteId ? serverSnapshot.reviewDueOn : null),
      }));
      void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
      toast(t('savedAsSopToast'));
      if (slug) {
        setSopVyOpen(true);
      }
    },
  });
  const saveAll = useMutation({
    mutationFn: async () => {
      const note = await orpc.notes.fromMeetingSummary.call({
        meetingId,
        includeHeldAt: true,
        ...(effectiveNotebookId ? { notebookId: effectiveNotebookId } : {}),
      });
      if (eligibleItemIds.length > 0) {
        await orpc.notes.todos.fromMeetingActionItem.call({
          meetingId,
          itemIds: [...eligibleItemIds],
          timeZone: browserTimeZone(),
        });
      }
      return note;
    },
    onSuccess: (done) => {
      setOptimisticNote((prev) => ({
        noteId: done.noteId,
        revision: done.revision,
        docKind: prev?.noteId === done.noteId ? prev.docKind : (serverSnapshot.noteId === done.noteId ? serverSnapshot.docKind : 'note'),
        sopStatus: prev?.noteId === done.noteId ? prev.sopStatus : (serverSnapshot.noteId === done.noteId ? serverSnapshot.sopStatus : null),
        reviewDueOn: prev?.noteId === done.noteId ? prev.reviewDueOn : (serverSnapshot.noteId === done.noteId ? serverSnapshot.reviewDueOn : null),
      }));
      setSavedTodosBatch(true);
      void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
    },
  });
  const refreshNote = useMutation({
    mutationFn: () => {
      if (!effectiveSavedNoteId) {
        return Promise.reject(new Error('Missing saved note id'));
      }
      return orpc.notes.refreshFromMeetingSummary.call({ noteId: effectiveSavedNoteId });
    },
    onSuccess: (done) => {
      setOptimisticNote((prev) => ({
        noteId: done.noteId,
        revision: done.revision,
        docKind: prev?.noteId === done.noteId ? prev.docKind : serverSnapshot.docKind,
        sopStatus: prev?.noteId === done.noteId ? prev.sopStatus : serverSnapshot.sopStatus,
        reviewDueOn: prev?.noteId === done.noteId ? prev.reviewDueOn : serverSnapshot.reviewDueOn,
      }));
      void queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
      toast(t('refreshedSummaryNoteToast'));
    },
  });
  const todayIso = isSop ? zonedDate(DEFAULT_TIME_ZONE, Date.now()) : '';
  const disabled = save.isPending || saveAsSop.isPending || saveAll.isPending || refreshNote.isPending || unsavedDraft;
  const hasSavedTodos = savedTodosBatch || savedTodoCount > 0;
  // The server decides: the note is shared with the org only when the meeting is open to the org, and is the author's private note otherwise (#6108). The label says which.
  const shared = visibility === 'org';
  return (
    <div className="space-y-2 border-t pt-3" data-testid="save-summary-as-note-box">
      {selectableNotebooks.length > 0 && effectiveSavedNoteId === null && (
        <div className="flex flex-wrap items-center gap-2">
          <label htmlFor={notebookSelectId} className="text-xs text-muted-foreground">
            {t('saveAsNoteNotebookLabel')}
          </label>
          <NativeSelect
            id={notebookSelectId}
            value={effectiveNotebookId}
            disabled={disabled}
            aria-label={t('saveAsNoteNotebookLabel')}
            onChange={(e) => setActiveNotebookId(e.target.value)}
            className="max-w-xs text-xs max-md:min-h-11"
            data-testid="save-summary-notebook-select"
          >
            <NativeSelectOption value="">{t('saveAsNoteNoNotebook')}</NativeSelectOption>
            {selectableNotebooks.map((nb) => (
              <NativeSelectOption key={nb.id} value={nb.id}>
                {nb.stackName ? `${nb.stackName} / ${nb.name}` : nb.name}
              </NativeSelectOption>
            ))}
          </NativeSelect>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          loading={save.isPending}
          disabled={disabled}
          {...(unsavedDraft ? { 'aria-describedby': hintId } : {})}
          onClick={() => save.mutate()}
          className="max-md:min-h-11"
          data-testid="save-summary-as-note"
        >
          {t(shared ? 'saveAsNote' : 'saveAsPrivateNote')}
        </Button>
        {!isSop ? (
          <Button
            type="button"
            size="sm"
            variant="outline"
            loading={saveAsSop.isPending}
            disabled={disabled}
            {...(unsavedDraft ? { 'aria-describedby': hintId } : {})}
            onClick={() => saveAsSop.mutate()}
            className="max-md:min-h-11"
            data-testid="save-summary-as-sop"
          >
            <ProjectIcon name="sparkles" className="size-3.5" />
            <span>{t('saveAsSop')}</span>
          </Button>
        ) : (
          effectiveSavedNoteId !== null &&
          slug && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled || effectiveSavedNoteRevision === null}
              {...(unsavedDraft ? { 'aria-describedby': hintId } : {})}
              onClick={() => setSopVyOpen(true)}
              className="max-md:min-h-11"
              data-testid="standardize-summary-sop-vy"
            >
              <ProjectIcon name="sparkles" className="size-3.5" />
              <span>{t('standardizeSopWithVy')}</span>
            </Button>
          )
        )}
        {effectiveSavedNoteId !== null && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            loading={refreshNote.isPending}
            disabled={disabled}
            {...(unsavedDraft ? { 'aria-describedby': hintId } : {})}
            onClick={() => refreshNote.mutate()}
            className="max-md:min-h-11"
            data-testid="refresh-summary-note-btn"
          >
            {t('refreshSummaryNote')}
          </Button>
        )}
        {eligibleItemIds.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            loading={saveAll.isPending}
            disabled={disabled}
            {...(unsavedDraft ? { 'aria-describedby': hintId } : {})}
            onClick={() => saveAll.mutate()}
            className="max-md:min-h-11"
            data-testid="save-summary-and-todos"
          >
            {t('saveNoteAndTodos')}
          </Button>
        )}
      </div>
      <div id={hintId} role="status" aria-live="polite" className="empty:mb-0" data-testid={unsavedDraft ? 'save-summary-unsaved-warning' : undefined}>
        {unsavedDraft ? <p className="text-xs text-warning">{t('saveAsNoteUnsavedDraft')}</p> : null}
      </div>
      {(save.error || saveAsSop.error || saveAll.error || refreshNote.error) && (
        <ErrorText>{errorMessage(save.error ?? saveAsSop.error ?? saveAll.error ?? refreshNote.error)}</ErrorText>
      )}
      {effectiveSavedNoteId !== null && (
        <div role="status" className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground" data-testid="saved-summary-note">
          {isSop && (
            <NoteSopBadge
              note={{
                docKind: 'sop',
                sopStatus: effectiveSavedNoteSopStatus,
                reviewOverdue: isSopReviewOverdue('sop', effectiveSavedNoteSopStatus, effectiveSavedNoteReviewDueOn, todayIso),
              }}
            />
          )}
          <span>{t(isSop ? (shared ? 'savedAsSopOrg' : 'savedAsSopPrivate') : shared ? 'savedAsNote' : 'savedAsPrivateNote')}</span>
          {slug ? (
            <Link to="/$slug/notes" params={{ slug }} search={{ note: effectiveSavedNoteId }} className={`text-link underline ${PHONE_TARGET}`}>
              {t('openSavedNote')}
            </Link>
          ) : null}
          {hasSavedTodos && slug ? (
            <Link to="/$slug/my-work" params={{ slug }} className={`text-link underline ${PHONE_TARGET}`} data-testid="saved-summary-my-work-link">
              {t('openMyWork')}
            </Link>
          ) : null}
        </div>
      )}
      <MeetingSopVyDialogHost
        slug={slug}
        noteId={effectiveSavedNoteId}
        noteRevision={effectiveSavedNoteRevision}
        open={sopVyOpen}
        onOpenChange={setSopVyOpen}
        currentSopStatus={effectiveSavedNoteSopStatus}
        currentReviewDueOn={effectiveSavedNoteReviewDueOn}
        successToast={t('standardizedSopToast')}
        onSuccess={(next) => {
          if (effectiveSavedNoteId) {
            setOptimisticNote({
              noteId: effectiveSavedNoteId,
              revision: next.revision,
              docKind: 'sop',
              sopStatus: next.sopStatus,
              reviewDueOn: next.reviewDueOn,
            });
          }
        }}
      />
    </div>
  );
}

export interface MeetingRedactionControl {
  queryEnabled: boolean;
  onOpen: () => void;
  lastRedacted: TranscriptRedacted | null;
  showDone: boolean;
  doneRef: RefObject<HTMLDivElement | null>;
  redactedEpoch: number;
}

export interface MeetingResultsJumpRequest {
  meetingId: string;
  anchorId: PostMeetingHubAnchor;
  token: number;
}

function safeInstalledModules(): readonly string[] {
  try {
    return installedModules();
  } catch {
    return [];
  }
}

function safeGetAiEnabled(): boolean {
  try {
    return Boolean((getConfig() as { aiEnabled?: unknown } | undefined)?.aiEnabled);
  } catch {
    return false;
  }
}

export interface UsePostMeetingHubDataOptions {
  meetingId: string;
  title?: string | undefined;
  visibility?: MeetingVisibility | undefined;
  results: MeetingResultsData | undefined;
  currentUserId: string | null;
  orgRole: string | undefined;
  notesOn: boolean;
  minutesEsignOn: boolean;
  hasSignInfo: boolean;
  canEditEsign?: boolean | undefined;
  savedSummaryNoteId: string | null;
  actionItemTodos: readonly NoteMeetingHandoffActionItemTodo[] | undefined;
}

export interface PostMeetingHubDataResult {
  input: PostMeetingHubInput;
  unsavedEligibleTodoItems: readonly ActionItemView[];
  hasPayPromiseCard: boolean;
  hasSignModule: boolean;
  hasEsignCard: boolean;
  hasHrCard: boolean;
}

interface PostHubCompletedFlags {
  dealUpdated: boolean;
  portalUpdated: boolean;
  followupSent: boolean;
  payPromisePausedUntil: string | null;
  chatPreviewHasChannels: boolean;
  chatSent: boolean;
}

const EMPTY_POST_HUB_COMPLETED: PostHubCompletedFlags = {
  dealUpdated: false,
  portalUpdated: false,
  followupSent: false,
  payPromisePausedUntil: null,
  chatPreviewHasChannels: false,
  chatSent: false,
};

const ESIGN_NON_SENT_STATUSES = new Set<string>(['draft', 'voided', 'expired', 'declined']);

function postHubCompletedKey(meetingId: string) {
  return ['meetings', 'postHub', 'completed', meetingId] as const;
}

const POST_HUB_ZALO_HANDLED_KEY = 'meetings.postHub.zaloHandled' as const;

export function markPostHubZaloHandled(meetingId: string): void {
  queryClient.setQueryData([POST_HUB_ZALO_HANDLED_KEY, meetingId], true);
}

export function isZaloActionTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  let cur = target as { getAttribute?: (name: string) => string | null; parentNode?: unknown } | null;
  while (cur) {
    const tid = cur.getAttribute?.('data-testid');
    if (tid === 'meeting-zalo-open' || tid === 'meeting-zalo-copy') return true;
    cur = (cur.parentNode as typeof cur) ?? null;
  }
  return false;
}

// Builds the unified Post-Meeting Command Center input strictly from already-loaded results,
// passive cache observers (zero duplicate/sensitive network fetches), and shared MutationCache
// completion tracking so inline and header hubs stay in sync across tabs.
export function usePostMeetingHubData({
  meetingId,
  title = '',
  visibility,
  results,
  currentUserId,
  orgRole,
  notesOn,
  minutesEsignOn,
  hasSignInfo,
  canEditEsign,
  savedSummaryNoteId,
  actionItemTodos,
}: UsePostMeetingHubDataOptions): PostMeetingHubDataResult {
  const isRecorder = results?.isRecorder ?? false;
  const published = results?.published ?? null;
  const draft = results?.draft ?? null;
  const items = results?.items ?? EMPTY_ACTION_ITEMS;
  const hasPublishedResult = published !== null;
  const hasPublishedAny = hasPublishedResult || items.some((i) => i.stage === 'published');
  const hasPublishedSummary = hasSummaryText(published);

  const summaryStatusQuery = useQuery({
    ...orpc.meetings.results.summaryStatus.queryOptions({ input: { meetingId } }),
    enabled: false,
  });
  const aiAvailability = useAiAvailability('meetings', { enabled: false });
  const dealStatusQuery = useQuery({
    ...orpc.meetings.dealUpdate.status.queryOptions({ input: { meetingId } }),
    enabled: false,
  });
  const portalSourceQuery = useQuery({
    ...orpc.meetings.portalUpdate.source.queryOptions({ input: { meetingId } }),
    enabled: false,
  });
  const nextStatusQuery = useQuery({
    ...orpc.meetings.next.status.queryOptions({ input: { meetingId } }),
    enabled: false,
  });
  const payPromiseQuery = useQuery({
    ...orpc.meetings.payPromise.check.queryOptions({ input: { meetingId } }),
    enabled: false,
  });
  const payPromiseStatusQuery = useQuery({
    ...orpc.meetings.payPromise.status.queryOptions({ input: { meetingId } }),
    enabled: false,
  });
  const chatChannelsQuery = useQuery({
    ...orpc.meetings.chat.channels.queryOptions({ input: {} }),
    enabled: false,
  });
  const zaloHandledQuery = useQuery<boolean>({
    queryKey: [POST_HUB_ZALO_HANDLED_KEY, meetingId],
    queryFn: () => false,
    enabled: false,
    gcTime: Infinity,
    staleTime: Infinity,
  });
  // Persist per-meeting sticky completion & chat-preview flags in queryClient cache so state stays
  // synchronized across inline/header hubs, tab switches, MutationCache GC, and chat.preview gcTime: 0.
  const completedKey = useMemo(() => postHubCompletedKey(meetingId), [meetingId]);
  const completedQuery = useQuery<PostHubCompletedFlags>({
    queryKey: completedKey,
    queryFn: () => EMPTY_POST_HUB_COMPLETED,
    enabled: false,
    gcTime: Infinity,
    staleTime: Infinity,
  });
  const completedMutations = completedQuery.data ?? EMPTY_POST_HUB_COMPLETED;

  // Read chat.preview and chat.status strictly through QueryCache notifications using real
  // @orpc/tanstack-query partial keys (never mounting a useQuery observer on sensitive chat.preview,
  // so no phantom audit rows are written on page load and ChatBody's gcTime: 0 fresh-preview
  // behavior stays intact).
  useEffect(() => {
    if (!isRecorder || !hasPublishedAny || typeof queryClient.getQueryCache !== 'function') return;
    const cache = queryClient.getQueryCache();
    const statusKey = orpc.meetings.chat.status.key({ input: { meetingId } });
    const previewKey = orpc.meetings.chat.preview.key({ input: { meetingId } });
    const scanChatCache = () => {
      let hasPreviewChannels = false;
      let hasSent = false;
      for (const entry of cache.findAll({ queryKey: previewKey })) {
        const channels = (entry.state.data as { channels?: ReadonlyArray<{ last?: unknown }> } | undefined)?.channels;
        if (Array.isArray(channels) && channels.length > 0) {
          hasPreviewChannels = true;
          if (channels.some((ch) => ch.last === 'sent')) hasSent = true;
        }
      }
      for (const entry of cache.findAll({ queryKey: statusKey })) {
        const status = (entry.state.data as { state?: unknown } | undefined)?.state;
        if (status === 'sent') hasSent = true;
      }
      if (hasPreviewChannels || hasSent) {
        queryClient.setQueryData<PostHubCompletedFlags>(completedKey, (prev) => {
          const base = prev ?? EMPTY_POST_HUB_COMPLETED;
          const next: PostHubCompletedFlags = {
            ...base,
            chatPreviewHasChannels: base.chatPreviewHasChannels || hasPreviewChannels,
            chatSent: base.chatSent || hasSent,
          };
          if (
            prev !== undefined &&
            next.chatPreviewHasChannels === base.chatPreviewHasChannels &&
            next.chatSent === base.chatSent
          ) {
            return prev;
          }
          return next;
        });
      }
    };
    scanChatCache();
    return cache.subscribe((event) => {
      if (event.type !== 'updated') return;
      const qk = event.query.queryKey;
      if (partialMatchKey(qk, statusKey) || partialMatchKey(qk, previewKey)) {
        scanChatCache();
      }
    });
  }, [isRecorder, hasPublishedAny, meetingId, completedKey]);

  // Track in-session completion of Tier 2 handoff mutations (deal confirm, portal draft save,
  // follow-up email send, payment reminder pause) via TanStack Query's shared MutationCache.
  const payPromisePartyIdsKey = (payPromiseQuery.data?.parties ?? []).map((party) => party.partyId).join(',');
  useEffect(() => {
    if (typeof queryClient.getMutationCache !== 'function') return;
    const mutationCache = queryClient.getMutationCache();
    const payPromisePartyIds = new Set(payPromisePartyIdsKey ? payPromisePartyIdsKey.split(',') : []);
    let invalidatedFollowupReplies = false;
    const scanMutations = () => {
      let dealUpdated = false;
      let portalUpdated = false;
      let followupSent = false;
      let payPromisePausedUntil: string | null = null;
      for (const mutation of mutationCache.getAll()) {
        if (mutation.state.status !== 'success') continue;
        const vars = mutation.state.variables as Record<string, unknown> | undefined;
        const data = mutation.state.data as Record<string, unknown> | undefined;
        const context = mutation.state.context as Record<string, unknown> | undefined;
        if (!vars || typeof vars !== 'object') continue;
        if (
          vars.meetingId === meetingId &&
          typeof vars.dealId === 'string' &&
          typeof vars.minutesKey === 'string' &&
          typeof data?.taskId === 'string'
        ) {
          dealUpdated = true;
        }
        if (
          vars.sourceMeetingId === meetingId &&
          typeof vars.portalLinkId === 'string' &&
          typeof vars.projectId === 'string'
        ) {
          portalUpdated = true;
        }
        if (
          vars.meetingId === meetingId &&
          typeof data?.queued === 'number' &&
          data.queued > 0
        ) {
          followupSent = true;
        }
        if (
          typeof vars.partyId === 'string' &&
          vars.keepLongerPausedUntil === true &&
          typeof vars.pausedUntil === 'string' &&
          vars.pausedUntil.trim() !== '' &&
          (typeof context?.targetMeetingId === 'string'
            ? context.targetMeetingId === meetingId
            : payPromisePartyIds.has(vars.partyId))
        ) {
          const effectiveUntil =
            typeof data?.pausedUntil === 'string' && data.pausedUntil > vars.pausedUntil
              ? data.pausedUntil
              : vars.pausedUntil;
          if (payPromisePausedUntil === null || effectiveUntil > payPromisePausedUntil) {
            payPromisePausedUntil = effectiveUntil;
          }
        }
      }
      if (followupSent && !invalidatedFollowupReplies) {
        invalidatedFollowupReplies = true;
        void queryClient.invalidateQueries({
          queryKey: orpc.meetings.followup.replies.key({ input: { meetingId } }),
        });
      }
      if (dealUpdated || portalUpdated || followupSent || payPromisePausedUntil !== null) {
        queryClient.setQueryData<PostHubCompletedFlags>(completedKey, (prev) => {
          const base = prev ?? EMPTY_POST_HUB_COMPLETED;
          const nextPausedUntil =
            payPromisePausedUntil !== null &&
            (base.payPromisePausedUntil === null || payPromisePausedUntil > base.payPromisePausedUntil)
              ? payPromisePausedUntil
              : base.payPromisePausedUntil;
          const next: PostHubCompletedFlags = {
            ...base,
            dealUpdated: base.dealUpdated || dealUpdated,
            portalUpdated: base.portalUpdated || portalUpdated,
            followupSent: base.followupSent || followupSent,
            payPromisePausedUntil: nextPausedUntil,
          };
          if (
            prev !== undefined &&
            next.dealUpdated === base.dealUpdated &&
            next.portalUpdated === base.portalUpdated &&
            next.followupSent === base.followupSent &&
            next.payPromisePausedUntil === base.payPromisePausedUntil
          ) {
            return prev;
          }
          return next;
        });
      }
    };
    scanMutations();
    return mutationCache.subscribe((event) => {
      if (event.type === 'updated' && event.mutation.state.status === 'success') {
        scanMutations();
      }
    });
  }, [meetingId, completedKey, payPromisePartyIdsKey]);
  const followupRepliesQuery = useQuery({
    ...orpc.meetings.followup.replies.queryOptions({ input: { meetingId } }),
    enabled: false,
  });
  const meetingLinksQuery = useQuery({
    ...orpc.meetings.links.list.queryOptions({ input: { meetingId } }),
    enabled: false,
  });
  const minutesLinkQuery = useQuery({
    ...orpc.meetings.minutesLink.list.queryOptions({ input: { meetingId } }),
    enabled: false,
  });
  const hrLinksQuery = useQuery({
    ...orpc.meetings.minutesHr.list.queryOptions({ input: { meetingId } }),
    enabled: false,
  });
  const orgAppsQuery = useQuery({
    ...orpc.org.apps.queryOptions(),
    enabled: false,
  });

  const modules = safeInstalledModules();
  const hasSignModule = modules.includes('sign');
  const orgSignAppEntry = orgAppsQuery.data?.apps.find((app) => app.id === 'sign');
  const signAppAvailableForOrg =
    hasSignModule && (orgSignAppEntry === undefined || orgSignAppEntry.effective === true);
  const canObserveSignEnvelope = Boolean(
    hasSignInfo && minutesEsignOn && hasPublishedAny && signAppAvailableForOrg,
  );
  const signEnvelopeQuery = useQuery<{
    items: ReadonlyArray<{ sourceId: string; status: string; stale?: boolean }>;
  }>({
    queryKey: canObserveSignEnvelope
      ? orpc.sign.envelope.by_source.queryOptions({
          input: { sourceKind: 'meeting_minutes', sourceIds: [meetingId] },
        }).queryKey
      : (['meetings', 'postHub', 'signEnvelopeDisabled', meetingId] as const),
    queryFn: async () => ({ items: [] }),
    enabled: false,
  });

  const unread =
    Boolean(draft?.tainted) ||
    items.some((i) => i.stage === 'draft' && i.tainted) ||
    (results?.transcriptUnread ?? 0) > 0;

  const savedTodoIds = useMemo(
    () => new Set((actionItemTodos ?? []).map((entry) => entry.actionItemId.toLowerCase())),
    [actionItemTodos],
  );

  const unsavedEligibleTodoItems = useMemo(
    () =>
      items.filter(
        (item) =>
          item.status === 'suggested' &&
          (item.stage === 'published' || (isRecorder && !item.tainted)) &&
          (item.whoUserId === null || (currentUserId !== null && item.whoUserId === currentUserId)) &&
          !savedTodoIds.has(item.id.toLowerCase()),
      ),
    [items, isRecorder, currentUserId, savedTodoIds],
  );

  const cleanActionCount = items.filter((i) => i.clean).length;
  const openActionCount = items.filter((i) => i.status === 'suggested').length;
  const cleanPersonalTodoOverlapCount = isRecorder
    ? unsavedEligibleTodoItems.filter((item) => item.clean).length
    : 0;

  const aiEnabled =
    summaryStatusQuery.data !== undefined
      ? Boolean(summaryStatusQuery.data.enabled)
      : aiAvailability.status !== 'unknown'
        ? aiAvailability.status === 'ready'
        : safeGetAiEnabled();

  const dealData = dealStatusQuery.data;
  const hasDealLink = Boolean(dealData?.deal);
  const dealUpdateAvailable = Boolean(dealData?.available && dealData.deal && dealData.minutesKey !== null);

  const portalData = portalSourceQuery.data;
  const hasProjectPortal = Boolean(
    portalData?.hasPublishedMinutes && portalData.projects.some((p) => p.links.length > 0),
  );
  const portalDraftAvailable = Boolean(hasProjectPortal && portalData?.defaultDraft);

  const nextData = nextStatusQuery.data;
  const nextOptions = [...(nextData?.candidates ?? []), ...(nextData?.suggestions ?? [])];
  const hasNextMeeting = nextOptions.length > 0;
  const nextMeetingScheduled = nextOptions.some((option) => option.added);

  const payPromiseData = payPromiseQuery.data;
  const payPromiseParties = payPromiseData?.parties ?? [];
  const payPromiseProposal = payPromiseData?.proposal ?? null;
  // PayPromiseCard pauses one chosen overdue party at a time, so either a recorded pause mutation
  // for this meeting or any overdue party already paused through promisedOn marks the handoff done.
  const payPromiseHandled = Boolean(
    payPromiseProposal !== null &&
      payPromiseParties.length > 0 &&
      ((completedMutations.payPromisePausedUntil !== null &&
        completedMutations.payPromisePausedUntil >= payPromiseProposal.promisedOn) ||
        payPromiseParties.some(
          (party) => party.pausedUntil !== null && party.pausedUntil >= payPromiseProposal.promisedOn,
        )),
  );
  const hasPayPromise = Boolean(
    payPromiseParties.length > 0 && payPromiseProposal !== null && !payPromiseHandled,
  );
  const hasPayPromiseCard = Boolean(
    payPromiseParties.length > 0 &&
      (payPromiseProposal !== null || payPromiseStatusQuery.data?.enabled === true),
  );

  const canEmailFollowup =
    isRecorder &&
    (hasPublishedAny || (!unread && (draft !== null || items.some((i) => i.stage === 'draft'))));
  const followupSent =
    completedMutations.followupSent ||
    Boolean(followupRepliesQuery.data && followupRepliesQuery.data.recipients.length > 0);

  const hasZaloModules = modules.includes('crm') && modules.includes('social');
  const zaloPartyIds = useMemo(
    () =>
      isRecorder && hasPublishedAny && title.trim() !== '' && hasZaloModules
        ? dedupeZaloPartyIds(meetingLinksQuery.data)
        : [],
    [isRecorder, hasPublishedAny, title, hasZaloModules, meetingLinksQuery.data],
  );
  const zaloConversationQueries = useQueries({
    queries: zaloPartyIds.map((partyId) => ({
      ...orpc.crm.contacts.conversations.queryOptions({ input: { partyId } }),
      enabled: false,
    })),
  });
  const zaloThreads = zaloThreadsOf(zaloConversationQueries.map((q) => q.data));
  const zaloSent = zaloHandledQuery.data === true;
  const canZaloSend = Boolean(
    isRecorder &&
      hasPublishedAny &&
      title.trim() !== '' &&
      hasZaloModules &&
      zaloThreads.length > 0,
  );

  const chatPosted = completedMutations.chatSent;
  const hasChatWebhook = Boolean(
    isRecorder &&
      hasPublishedAny &&
      ((chatChannelsQuery.data?.channels.length ?? 0) > 0 || completedMutations.chatPreviewHasChannels),
  );

  const minutesLinkData = minutesLinkQuery.data;
  const minutesLinkEnabled = Boolean(minutesLinkData?.enabled);
  const minutesLinkCount = (minutesLinkData?.items ?? []).filter((item) => item.state === 'live').length;

  const latestEsignEnvelope =
    signEnvelopeQuery.data?.items.find((item) => item.sourceId === meetingId) ?? null;
  const esignSent = Boolean(
    latestEsignEnvelope &&
      latestEsignEnvelope.stale !== true &&
      !ESIGN_NON_SENT_STATUSES.has(latestEsignEnvelope.status),
  );
  const effectiveCanEditEsign = canEditEsign ?? canCreateMeetingMinutesEnvelope(orgRole, isRecorder);
  const minutesEsignEnabled = Boolean(
    hasSignInfo &&
      minutesEsignOn &&
      hasPublishedAny &&
      signAppAvailableForOrg &&
      (effectiveCanEditEsign || esignSent),
  );
  const hasEsignCard = Boolean(
    hasSignInfo &&
      minutesEsignOn &&
      hasPublishedAny &&
      signAppAvailableForOrg &&
      (effectiveCanEditEsign || latestEsignEnvelope !== null),
  );

  const isManager = orgRole === 'owner' || orgRole === 'admin';
  const hrInstalled = modules.includes('hr');
  const hrData = hrLinksQuery.data;
  const hrAttachEnabled = Boolean(
    isRecorder &&
      isManager &&
      hasPublishedResult &&
      visibility === 'attendees' &&
      hrInstalled &&
      hrData?.enabled &&
      hrData.legalSignOffReady,
  );
  const hrAttached = Boolean((hrData?.items.length ?? 0) > 0);
  const hasHrCard = Boolean(
    hrData &&
      ((isRecorder || isManager) &&
        (hrAttached || (isRecorder && isManager && hasPublishedResult && hrInstalled))),
  );

  const eligiblePersonalTodoCount = unsavedEligibleTodoItems.length;
  const totalActionCount = items.length;
  const input = useMemo<PostMeetingHubInput>(
    () => ({
      isRecorder,
      isPublished: hasPublishedAny,
      hasPublishedResult,
      hasPublishedSummary,
      aiEnabled,
      cleanActionCount,
      openActionCount,
      totalActionCount,
      hasNotesModule: notesOn,
      savedSummaryNoteId,
      eligiblePersonalTodoCount,
      cleanPersonalTodoOverlapCount,
      hasDealLink,
      dealUpdateAvailable,
      dealUpdated: completedMutations.dealUpdated,
      hasProjectPortal,
      portalDraftAvailable,
      portalUpdated: completedMutations.portalUpdated,
      hasNextMeeting,
      nextMeetingScheduled,
      hasPayPromise,
      payPromiseHandled,
      hasChatWebhook,
      chatPosted,
      canEmailFollowup,
      followupSent,
      canZaloSend,
      zaloSent,
      minutesLinkEnabled,
      minutesLinkCount,
      minutesEsignEnabled,
      esignSent,
      hrAttachEnabled,
      hrAttached,
    }),
    [
      isRecorder,
      hasPublishedAny,
      hasPublishedResult,
      hasPublishedSummary,
      aiEnabled,
      cleanActionCount,
      openActionCount,
      totalActionCount,
      notesOn,
      savedSummaryNoteId,
      eligiblePersonalTodoCount,
      cleanPersonalTodoOverlapCount,
      hasDealLink,
      dealUpdateAvailable,
      completedMutations.dealUpdated,
      hasProjectPortal,
      portalDraftAvailable,
      completedMutations.portalUpdated,
      hasNextMeeting,
      nextMeetingScheduled,
      hasPayPromise,
      payPromiseHandled,
      hasChatWebhook,
      chatPosted,
      canEmailFollowup,
      followupSent,
      canZaloSend,
      zaloSent,
      minutesLinkEnabled,
      minutesLinkCount,
      minutesEsignEnabled,
      esignSent,
      hrAttachEnabled,
      hrAttached,
    ],
  );

  return { input, unsavedEligibleTodoItems, hasPayPromiseCard, hasSignModule, hasEsignCard, hasHrCard };
}

export interface UsePostMeetingHubBatchCallbacksOptions {
  meetingId: string;
  notesOn: boolean;
  notebookId?: string | undefined;
  unsavedEligibleTodoItems: readonly ActionItemView[];
  hasActiveItemEdit?: boolean | undefined;
  hasUnsavedDraftForNote?: boolean | undefined;
  editGuardMessage?: string | undefined;
  unsavedDraftMessage?: string | undefined;
}

export function usePostMeetingHubBatchCallbacks({
  meetingId,
  notesOn,
  notebookId,
  unsavedEligibleTodoItems,
  hasActiveItemEdit = false,
  hasUnsavedDraftForNote = false,
  editGuardMessage,
  unsavedDraftMessage,
}: UsePostMeetingHubBatchCallbacksOptions) {
  const handleAcceptCleanTasks = useCallback(async () => {
    if (hasActiveItemEdit) {
      throw new Error(editGuardMessage ?? 'Finish editing action items first');
    }
    await orpc.meetings.actionItems.acceptClean.call({ meetingId, confirmed: true });
    await refreshMeeting(meetingId);
  }, [meetingId, hasActiveItemEdit, editGuardMessage]);

  const handleSaveMinutesNote = useCallback(async () => {
    if (!notesOn) return;
    if (hasUnsavedDraftForNote) {
      throw new Error(unsavedDraftMessage ?? 'Save your draft before creating a note');
    }
    await orpc.notes.fromMeetingSummary.call({
      meetingId,
      includeHeldAt: true,
      ...(notebookId ? { notebookId } : {}),
    });
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: orpc.notes.key() }),
      queryClient.invalidateQueries({ queryKey: orpc.notes.meetingHandoffState.key({ input: { meetingId } }) }),
    ]);
  }, [meetingId, notesOn, notebookId, hasUnsavedDraftForNote, unsavedDraftMessage]);

  const handleSavePersonalTodos = useCallback(
    async (options: { excludeCleanAccepted: boolean }) => {
      if (!notesOn) return;
      const itemIds = unsavedEligibleTodoItems
        .filter((item) => (options.excludeCleanAccepted ? !item.clean : true))
        .map((item) => item.id);
      if (itemIds.length === 0) return;
      await orpc.notes.todos.fromMeetingActionItem.call({
        meetingId,
        itemIds,
        timeZone: browserTimeZone(),
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.notes.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.notes.meetingHandoffState.key({ input: { meetingId } }) }),
      ]);
    },
    [meetingId, notesOn, unsavedEligibleTodoItems],
  );

  return {
    handleAcceptCleanTasks,
    handleSaveMinutesNote,
    handleSavePersonalTodos,
  };
}

const ACTION_ITEMS_HIGHLIGHT_MS = 1800;
const actionItemsHighlightTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();

function scrollToActionItemsAnchor(): boolean {
  if (typeof document === 'undefined' || typeof document.getElementById !== 'function') {
    return false;
  }
  const target = document.getElementById('handoff-actions');
  if (!target) return false;
  const prefersReducedMotion =
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  target.scrollIntoView?.({
    behavior: prefersReducedMotion ? 'auto' : 'smooth',
    block: 'center',
  });
  const existing = actionItemsHighlightTimers.get(target);
  if (existing !== undefined) clearTimeout(existing);
  target.setAttribute?.('data-hub-highlight', 'true');
  const timer = setTimeout(() => {
    target.removeAttribute?.('data-hub-highlight');
    actionItemsHighlightTimers.delete(target);
  }, ACTION_ITEMS_HIGHLIGHT_MS);
  actionItemsHighlightTimers.set(target, timer);
  const candidates = target.querySelectorAll?.<HTMLElement>(
    'button, a[href], input, select, textarea, [tabindex]',
  );
  const focusable = candidates
    ? Array.from(candidates).find((el) => {
        if ((el as HTMLButtonElement).disabled === true || el.hidden === true) return false;
        if ((el as HTMLInputElement).type === 'hidden' || el.getAttribute?.('type') === 'hidden') return false;
        if (el.getAttribute?.('disabled') !== null) return false;
        if (el.getAttribute?.('hidden') !== null) return false;
        if (el.getAttribute?.('aria-disabled') === 'true') return false;
        if (el.getAttribute?.('aria-hidden') === 'true') return false;
        const rawTabIndex = el.getAttribute?.('tabindex');
        if (rawTabIndex !== null && Number(rawTabIndex) < 0) return false;
        return true;
      })
    : undefined;
  if (focusable) {
    focusable.focus?.({ preventScroll: true });
    return true;
  }
  const heading = target.querySelector?.<HTMLElement>('h2, h3, h4, [role="heading"]') ?? target;
  if (heading.getAttribute?.('tabindex') === null) {
    heading.tabIndex = -1;
    heading.setAttribute?.('tabindex', '-1');
  }
  heading.focus?.({ preventScroll: true });
  return true;
}

// `template` is the meeting's minutes template (A4, #3162); `minutesLink` is the "Xem biên bản" link the page puts beside the title (it knows the route; this panel does not); `title` is
// the meeting's title, for the heading of the text "Gửi qua Zalo" prepares (B5, #3169).
interface MeetingResultsProps {
  meetingId: string;
  readers: readonly string[];
  template?: MeetingSummaryTemplate;
  // The meeting's own copy of an organization's template (#3578): the headings of a custom meeting are read from it.
  minutesTemplate?: MinutesTemplateCopy | null;
  title?: string;
  visibility?: MeetingVisibility;
  language?: MeetingLanguage;
  slug?: string;
  minutesLink?: ReactNode;
  signInfo?: {
    startedAt: string | null;
    createdAt: string;
    endedAt: string | null;
    recorderUserId: string;
    companyName: string;
    orgMembers: readonly MeetingSignMemberInfo[];
    canEdit?: boolean;
  };
  redaction?: MeetingRedactionControl;
  onJump?: ((second: number) => void) | undefined;
  onOpenQuickShare?: ((tab: PostMeetingQuickShareTab) => void) | undefined;
  jumpRequest?: MeetingResultsJumpRequest | undefined;
  isSummaryTabActive?: boolean | undefined;
  onActiveItemEditChange?: ((active: boolean) => void) | undefined;
  onUnsavedDraftForNoteChange?: ((unsaved: boolean) => void) | undefined;
  onSelectedNotebookChange?: ((notebookId: string) => void) | undefined;
}

// Everything typed, opened or in flight belongs to one meeting of one org. Another meeting or org is a new panel, so nothing of the old one shows there and a late answer finds no state to write to.
export function MeetingResults(props: MeetingResultsProps) {
  const org = useQuery(orpc.org.get.queryOptions());
  const orgId = org.data?.orgId ?? null;
  // An org that is still loading is not a switch: what was typed meanwhile stays.
  const [scope, setScope] = useState({ orgId, epoch: 0 });
  if (orgId !== null && orgId !== scope.orgId) {
    setScope({ orgId, epoch: scope.orgId === null ? scope.epoch : scope.epoch + 1 });
  }
  return <MeetingResultsPanel key={`${props.meetingId}:${scope.epoch}`} {...props} />;
}

function MeetingResultsPanel({
  meetingId,
  readers,
  template = 'general',
  minutesTemplate = null,
  title = '',
  visibility,
  language,
  slug,
  minutesLink,
  signInfo,
  redaction,
  onJump,
  onOpenQuickShare,
  jumpRequest,
  isSummaryTabActive = true,
  onActiveItemEditChange,
  onUnsavedDraftForNoteChange,
  onSelectedNotebookChange,
}: MeetingResultsProps) {
  const t = useTranslations('meetings.results');
  const rootT = useTranslations();
  const locale = useLocale();
  const copyLanguage: MeetingLanguage = language ?? (locale === 'en' ? 'en' : 'vi');
  const minutesEsignOn = useMinutesEsign();
  const notesOn = hasNotesModule();
  const me = useQuery(orpc.me.get.queryOptions());
  const currentUserId = me.data?.userId ?? null;
  const org = useQuery(orpc.org.get.queryOptions());
  const orgRole = org.data?.role;
  const orgMembers = org.data?.members ?? signInfo?.orgMembers ?? EMPTY_ORG_MEMBERS;
  const query = useQuery({ ...orpc.meetings.results.get.queryOptions({ input: { meetingId } }), ...READ_ONCE });
  const handoffQuery = useQuery({
    ...orpc.notes.meetingHandoffState.queryOptions({ input: { meetingId } }),
    enabled: notesOn,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const notebooksQuery = useQuery({
    ...orpc.notes.notebooks.list.queryOptions({ input: {} }),
    enabled: notesOn,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  const [localRedactOpen, setLocalRedactOpen] = useState(false);
  const [localLastRedacted, setLocalLastRedacted] = useState<TranscriptRedacted | null>(null);
  const [localRedactedEpoch, setLocalRedactedEpoch] = useState(0);
  const localDoneRef = useRef<HTMLDivElement | null>(null);
  const [hasUnsavedDraft, setHasUnsavedDraft] = useState(false);
  const [editingItemIds, setEditingItemIds] = useState<ReadonlySet<string>>(() => new Set());
  const [actionFilter, setActionFilter] = useState<ActionItemTriageBucket>('all');
  const [handoffGroup, setHandoffGroup] = useState<MeetingHandoffGroup>('all');
  const [pendingScrollAnchor, setPendingScrollAnchor] = useState<{
    anchorId: PostMeetingHubAnchor;
    token: number;
  } | null>(null);
  const lastExternalJumpTokenRef = useRef(0);
  const [handoffOnPublish, setHandoffOnPublish] = useState(true);
  const [handoffNotebookId, setHandoffNotebookId] = useState('');
  const publishHandoffHintId = useId();
  const publishNotebookSelectId = useId();
  const itemEditGuardId = useId();
  const publishEditGuardId = useId();
  const notesGroupHeadingId = useId();
  const crmGroupHeadingId = useId();
  const deliveryGroupHeadingId = useId();
  const governanceGroupHeadingId = useId();
  const publishLock = useRequestLock();
  const reviewLock = useRequestLock();
  const acceptCleanLock = useRequestLock();
  const handleItemEditingChange = useCallback((itemId: string, active: boolean) => {
    setEditingItemIds((prev) => {
      const has = prev.has(itemId);
      if (active === has) return prev;
      const next = new Set(prev);
      if (active) next.add(itemId);
      else next.delete(itemId);
      return next;
    });
  }, []);
  const today = vietnamToday();
  const loadedItems = query.data?.items ?? EMPTY_ACTION_ITEMS;
  const loadedIsRecorder = query.data?.isRecorder ?? false;
  const loadedPublished = query.data?.published ?? null;
  const loadedDraft = query.data?.draft ?? null;
  const resolveMember = useCallback(
    (userId: string, fallback: string) => memberLabel(orgMembers, userId, fallback),
    [orgMembers],
  );
  const triageCounts = useMemo(
    () => summarizeActionItems(loadedItems, currentUserId, today),
    [loadedItems, currentUserId, today],
  );
  const visibleItems = useMemo(
    () =>
      filterActionItems(loadedItems, {
        bucket: actionFilter,
        currentUserId,
        editingItemIds,
        today,
      }),
    [loadedItems, actionFilter, currentUserId, editingItemIds, today],
  );
  const copyableChecklistItems = useMemo(
    () => selectCopyableChecklistItems(visibleItems, { isRecorder: loadedIsRecorder }),
    [visibleItems, loadedIsRecorder],
  );
  const checklistPlainText = useMemo(
    () =>
      formatActionChecklistPlainText(copyableChecklistItems, {
        language: copyLanguage,
        isRecorder: loadedIsRecorder,
        members: orgMembers,
        resolveMemberLabel: resolveMember,
      }),
    [copyableChecklistItems, copyLanguage, loadedIsRecorder, orgMembers, resolveMember],
  );
  const checklistItemCount = copyableChecklistItems.length;
  const minutesPlainText = useMemo(
    () =>
      buildResultsMinutesPlainText({
        title,
        language: copyLanguage,
        isRecorder: loadedIsRecorder,
        published: loadedPublished,
        draft: loadedDraft,
        items: loadedItems,
        members: orgMembers,
        resolveMemberLabel: resolveMember,
      }),
    [title, copyLanguage, loadedIsRecorder, loadedPublished, loadedDraft, loadedItems, orgMembers, resolveMember],
  );
  const accessRevoked = query.error ? isMeetingResultsAccessRevokedError(query.error) : false;
  const redactEnabled =
    !accessRevoked &&
    (redaction
      ? redaction.queryEnabled
      : Boolean(query.data?.isRecorder && (query.data.draft !== null || query.data.items.some((i) => i.stage === 'draft'))));
  const redactCandidatesQuery = useRedactCandidatesQuery(meetingId, redactEnabled);
  // Publishing removes the button that held the focus (the draft is gone): the focus goes to the heading of what was shared, which a screen reader reads out as the result (WCAG 2.4.3, 4.1.3).
  const [focusPublished, setFocusPublished] = useState(false);
  const publishedHeading = useRef<HTMLHeadingElement | null>(null);
  const hasPublished = query.data?.published != null;
  useEffect(() => {
    if (focusPublished && hasPublished && publishedHeading.current) {
      // Only when the focus was lost with the button: a person who has moved on to another field keeps it.
      if (document.activeElement === null || document.activeElement === document.body) publishedHeading.current.focus();
      setFocusPublished(false);
    }
  }, [focusPublished, hasPublished]);
  const selectableNotebooks = filterNotebooksForMeetingVisibility(notebooksQuery.data?.notebooks ?? [], visibility);
  const effectiveHandoffNotebookId = selectableNotebooks.some((nb) => nb.id === handoffNotebookId) ? handoffNotebookId : '';
  const loadedSavedSummaryNoteId = handoffQuery.data?.summaryNoteId ?? null;
  const loadedHasActiveItemEdit = loadedItems.some((entry) => editingItemIds.has(entry.id));
  const loadedUnsavedDraftForNote = !hasSummaryText(loadedPublished) && hasUnsavedDraft;
  useEffect(() => {
    onActiveItemEditChange?.(loadedHasActiveItemEdit);
  }, [loadedHasActiveItemEdit, onActiveItemEditChange]);
  useEffect(() => () => onActiveItemEditChange?.(false), [onActiveItemEditChange]);
  useEffect(() => {
    onUnsavedDraftForNoteChange?.(loadedUnsavedDraftForNote);
  }, [loadedUnsavedDraftForNote, onUnsavedDraftForNoteChange]);
  useEffect(() => () => onUnsavedDraftForNoteChange?.(false), [onUnsavedDraftForNoteChange]);
  useEffect(() => {
    onSelectedNotebookChange?.(effectiveHandoffNotebookId);
  }, [effectiveHandoffNotebookId, onSelectedNotebookChange]);
  useEffect(() => () => onSelectedNotebookChange?.(''), [onSelectedNotebookChange]);
  const {
    input: postHubInput,
    unsavedEligibleTodoItems,
    hasPayPromiseCard,
    hasEsignCard,
    hasHrCard,
  } = usePostMeetingHubData({
    meetingId,
    title,
    visibility,
    results: query.data,
    currentUserId,
    orgRole,
    notesOn,
    minutesEsignOn,
    hasSignInfo: Boolean(signInfo),
    canEditEsign: signInfo?.canEdit ?? canCreateMeetingMinutesEnvelope(orgRole, loadedIsRecorder),
    savedSummaryNoteId: loadedSavedSummaryNoteId,
    actionItemTodos: handoffQuery.data?.actionItemTodos,
  });
  const postHubModel = useMemo(() => buildPostMeetingHubModel(postHubInput), [postHubInput]);
  const {
    handleAcceptCleanTasks: handleHubAcceptCleanTasks,
    handleSaveMinutesNote: handleHubSaveMinutesNote,
    handleSavePersonalTodos: handleHubSavePersonalTodos,
  } = usePostMeetingHubBatchCallbacks({
    meetingId,
    notesOn,
    notebookId: effectiveHandoffNotebookId,
    unsavedEligibleTodoItems,
    hasActiveItemEdit: loadedHasActiveItemEdit,
    hasUnsavedDraftForNote: loadedUnsavedDraftForNote,
    editGuardMessage: t('editPendingBulkGuard'),
    unsavedDraftMessage: t('saveAsNoteUnsavedDraft'),
  });
  const hasActionItems = loadedItems.length > 0;
  const scrollToHubAnchor = useCallback(
    (anchorId: PostMeetingHubAnchor) => {
      // `open_actions` is the only Tier 2 review item carrying anchorId='handoff-note'; route it
      // to Zone 1's action items section (`#handoff-actions`) rather than the Zone 3 note card.
      if (anchorId === 'handoff-note' && hasActionItems && scrollToActionItemsAnchor()) {
        return;
      }
      scrollToMeetingHandoffAnchor(anchorId);
    },
    [hasActionItems],
  );
  const handleJumpToAnchor = useCallback(
    (anchorId: PostMeetingHubAnchor) => {
      if (anchorId === 'handoff-note' && hasActionItems && scrollToActionItemsAnchor()) {
        return;
      }
      if (handoffGroup !== 'all') {
        setHandoffGroup('all');
        setPendingScrollAnchor((prev) => ({ anchorId, token: (prev?.token ?? 0) + 1 }));
        return;
      }
      scrollToHubAnchor(anchorId);
    },
    [handoffGroup, hasActionItems, scrollToHubAnchor],
  );
  useEffect(() => {
    if (!isSummaryTabActive || !pendingScrollAnchor || handoffGroup !== 'all') return;
    scrollToHubAnchor(pendingScrollAnchor.anchorId);
    setPendingScrollAnchor(null);
  }, [isSummaryTabActive, pendingScrollAnchor, handoffGroup, scrollToHubAnchor]);
  useEffect(() => {
    if (
      !isSummaryTabActive ||
      !jumpRequest ||
      jumpRequest.meetingId !== meetingId ||
      jumpRequest.token === lastExternalJumpTokenRef.current
    ) {
      return;
    }
    lastExternalJumpTokenRef.current = jumpRequest.token;
    if (jumpRequest.anchorId === 'handoff-note' && hasActionItems && scrollToActionItemsAnchor()) {
      return;
    }
    if (handoffGroup !== 'all') {
      setHandoffGroup('all');
      setPendingScrollAnchor({ anchorId: jumpRequest.anchorId, token: jumpRequest.token });
      return;
    }
    scrollToHubAnchor(jumpRequest.anchorId);
  }, [isSummaryTabActive, jumpRequest, meetingId, handoffGroup, hasActionItems, scrollToHubAnchor]);
  const publish = useMutation({
    mutationFn: () =>
      orpc.meetings.results.publish.call(
        notesOn && handoffOnPublish
          ? {
              meetingId,
              confirmed: true,
              createNote: true,
              ...(effectiveHandoffNotebookId ? { notebookId: effectiveHandoffNotebookId } : {}),
              createPersonalTodos: true,
              timeZone: browserTimeZone(),
            }
          : { meetingId, confirmed: true },
      ),
    // Waits for the results to be read again, so the heading is the one of the result that was just shared.
    onSuccess: async () => {
      void refreshChapters(meetingId);
      // No draft line is left to name once it is shared, so Vy's name suggestions are read again.
      void queryClient.invalidateQueries({ queryKey: orpc.meetings.results.speakerSuggestions.key({ input: { meetingId } }) });
      await refreshMeeting(meetingId);
      // The transcript lines are shared with the summary (#4899): invalidate transcript.get only so redactCandidates is not invalidated twice (#7525).
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.transcript.get.key({ input: { meetingId } }) });
      if (notesOn) {
        await queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
      }
      setFocusPublished(true);
    },
    onSettled: publishLock.release,
  });
  const review = useMutation({
    mutationFn: (read: { ids: string[]; transcript: string | undefined }) => orpc.meetings.results.review.call({ meetingId, confirmed: true, ids: read.ids, transcript: read.transcript }),
    onSettled: () => {
      reviewLock.release();
      void refreshMeeting(meetingId);
      void refreshChapters(meetingId);
    },
  });
  const acceptClean = useMutation({ mutationFn: () => orpc.meetings.actionItems.acceptClean.call({ meetingId, confirmed: true }), onSuccess: () => void refreshMeeting(meetingId), onSettled: acceptCleanLock.release });
  const effectiveRedactedEpoch = redaction ? redaction.redactedEpoch : localRedactedEpoch;
  useEffect(() => {
    if (notesOn && effectiveRedactedEpoch > 0) {
      void queryClient.invalidateQueries({ queryKey: orpc.notes.meetingHandoffState.key({ input: { meetingId } }) });
    }
  }, [notesOn, effectiveRedactedEpoch, meetingId]);
  useEffect(() => {
    if (!accessRevoked) return;
    queryClient.removeQueries({ queryKey: orpc.meetings.transcript.redactCandidates.key({ input: { meetingId } }) });
    queryClient.removeQueries({ queryKey: orpc.meetings.translation.get.key({ input: { meetingId } }) });
  }, [accessRevoked, meetingId]);
  if (query.isPending) return null;
  if (query.error && (!query.data || accessRevoked)) {
    return <ErrorText>{errorMessage(query.error)}</ErrorText>;
  }
  const data = query.data;
  if (!data) return null;
  const { isRecorder, draft, published, items } = data;
  const hasActiveItemEdit = items.some((entry) => editingItemIds.has(entry.id));
  // A reader with nothing shared sees no panel at all.
  if (!isRecorder && !published && items.length === 0) return null;
  const hasDraft = draft !== null || items.some((i) => i.stage === 'draft');
  // A meeting whose draft is only transcript lines (a transcription, or a new one after the minutes were shared) still has something to share (#4899).
  const canPublish = hasDraft || data.transcriptDraft > 0;
  const hasPublishedSummary = hasSummaryText(published);
  const hasDraftSummary = isRecorder && !hasPublishedSummary && draft !== null && !draft.tainted && hasSummaryText(draft);
  const canSaveAsNote = notesOn && (hasPublishedSummary || hasDraftSummary);
  const unsavedDraftForNote = !hasPublishedSummary && hasUnsavedDraft;
  const savedSummaryNoteId = handoffQuery.data?.summaryNoteId ?? null;
  const savedTodoByActionItem = new Map(
    (handoffQuery.data?.actionItemTodos ?? []).map((entry) => [entry.actionItemId.toLowerCase(), entry]),
  );
  const eligibleTodoItemIds = items
    .filter(
      (item) =>
        item.status === 'suggested' &&
        (item.stage === 'published' || (isRecorder && !item.tainted)) &&
        (item.whoUserId === null || (currentUserId !== null && item.whoUserId === currentUserId)),
    )
    .map((item) => item.id);
  // What Vy wrote and the recorder has not read: the draft is not shared until they confirm it (or rewrite it).
  // The rows on the screen that Vy wrote: the review names exactly these, so a row copied in another tab after this one loaded keeps its mark.
  const unreadIds = [...(draft?.tainted ? [draft.id] : []), ...items.filter((i) => i.stage === 'draft' && i.tainted).map((i) => i.id)];
  // The transcript lines a machine wrote and the recorder has not read (#4899): too many to name, so the review names the transcript itself, and the server finds the lines in this recorder's own meeting.
  const unreadLines = data.transcriptUnread;
  const unread = unreadIds.length > 0 || unreadLines > 0;
  const cleanCount = items.filter((i) => i.clean).length;
  // The shared text as the translation reads it (the summary, the decisions and the titles of the shared items).
  const publishedOriginal = { summary: published?.summary ?? '', decisions: published?.decisions ?? [], items: items.filter((i) => i.stage === 'published') };
  const hasPublishedAny = published !== null || items.some((i) => i.stage === 'published');
  const canShowFollowup =
    isRecorder &&
    (hasPublishedAny || (!unread && (draft !== null || items.some((i) => i.stage === 'draft'))));
  const canShowZalo = isRecorder && title !== '' && hasPublishedAny;
  const canShowEsign = Boolean(signInfo && minutesEsignOn && hasPublishedAny);

  // Determine which contextual handoff groups have mounted cards vs visible content so we never show orphan headings.
  const hasNotesTasksGroup = canSaveAsNote;
  const hasCrmProjectsCards = hasPublishedAny;
  const hasVisibleCrmProjects =
    hasCrmProjectsCards &&
    (postHubInput.dealUpdateAvailable ||
      postHubInput.portalDraftAvailable ||
      postHubInput.hasNextMeeting);
  const hasDeliveryCards = canShowFollowup || isRecorder || hasPublishedAny;
  const hasRecapContent = Boolean(
    published !== null && (published.decisions.length > 0 || items.some((i) => i.stage === 'published')),
  );
  const hasVisibleDelivery =
    canShowFollowup ||
    postHubInput.followupSent ||
    postHubInput.canZaloSend ||
    postHubInput.hasChatWebhook ||
    postHubInput.minutesLinkEnabled ||
    (published !== null && (isRecorder || hasRecapContent));
  const hasVisibleGovernance =
    postHubInput.minutesEsignEnabled ||
    hasEsignCard ||
    postHubInput.hrAttachEnabled ||
    postHubInput.hrAttached ||
    hasHrCard ||
    (isRecorder && hasPublishedAny && (postHubInput.hasPayPromise || hasPayPromiseCard));

  const visibleHandoffGroups = MEETING_HANDOFF_GROUPS.filter((group) => {
    if (group === 'all') return false;
    if (group === 'notes_tasks') return hasNotesTasksGroup;
    if (group === 'crm_projects') return hasVisibleCrmProjects;
    if (group === 'delivery') return hasVisibleDelivery;
    if (group === 'governance') return hasVisibleGovernance;
    return false;
  });
  const availableHandoffFilters: readonly MeetingHandoffGroup[] =
    visibleHandoffGroups.length > 1 ? ['all', ...visibleHandoffGroups] : [];
  const effectiveHandoffGroup: MeetingHandoffGroup =
    handoffGroup !== 'all' && !availableHandoffFilters.includes(handoffGroup) ? 'all' : handoffGroup;

  const draftAuthoringTools = isRecorder ? (
    <>
      <TemplatePicker meetingId={meetingId} template={template} copy={minutesTemplate} />
      {/* Cues spoken to Vy in the meeting (#4807): the recorder's click drafts a marked item for each, found by code */}
      <MeetingVoiceCues key={`cues-${meetingId}`} meetingId={meetingId} />
      <VySummary key={`vy-${effectiveRedactedEpoch}`} meetingId={meetingId} hasModelDraft={(draft?.tainted ?? false) || items.some((i) => i.stage === 'draft' && i.tainted)} />
      <MeetingNotesMinutes
        key={`notes-minutes-${meetingId}-${effectiveRedactedEpoch}`}
        meetingId={meetingId}
      />
      <section className="space-y-2">
        <h3 className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
          {t('draftTitle')}
          {draft?.tainted && <Badge variant="outline">{t('fromVy')}</Badge>}
        </h3>
        {hasDraft && <p className="text-xs text-muted-foreground">{t('draftExpiry')}</p>}
        <SummaryEditor
          key={`${template}-${minutesTemplate?.hash ?? ''}-${draft?.id ?? 'new'}`}
          meetingId={meetingId}
          summary={draft?.summary ?? ''}
          decisions={draft?.decisions ?? []}
          template={template}
          copy={minutesTemplate}
          basedOn={draft === null ? null : draft.updatedAt}
          onDirtyChange={setHasUnsavedDraft}
        />
        {hasDraft && <MeetingTranslation meetingId={meetingId} stage="draft" original={{ summary: draft?.summary ?? '', decisions: draft?.decisions ?? [], items: items.filter((i) => i.stage === 'draft') }} />}
      </section>
    </>
  ) : null;

  return (
    <Card data-testid="meeting-results">
      <CardHeader>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle role="heading" aria-level={2} className="text-base font-medium">{t('title')}</CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            <MeetingResultsCopyMinutesButton meetingId={meetingId} minutesPlainText={minutesPlainText} />
            {minutesLink}
          </div>
        </div>
        <CardDescription className="text-xs text-muted-foreground">{isRecorder ? t('recorderNote') : t('readerNote')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        {query.error && (
          <div data-testid="meeting-results-refetch-error">
            <ErrorText>{errorMessage(query.error)}</ErrorText>
          </div>
        )}

        {/* Zone 1: Core Canvas (above the fold) - Published Summary (or Draft authoring when unpublished), Action Items, and Publish Footer */}
        <div className="meetings-results-zone meetings-results-zone-core space-y-4" data-testid="meeting-results-zone-core">
          {published && (
            <section className="space-y-1">
              {isRecorder && (
                <h3 ref={publishedHeading} tabIndex={-1} className="text-xs font-medium text-muted-foreground">
                  {t('publishedTitle')}
                </h3>
              )}
              {/* The second-language version the recorder published (#4777): readers switch between the original and it; the original shows first. */}
              <MinutesVersionSwitch meetingId={meetingId} original={publishedOriginal}>
                <SummaryText summary={published.summary} decisions={published.decisions} template={template} copy={minutesTemplate} decisionIdPrefix="meeting-decision-" />
              </MinutesVersionSwitch>
              {/* Who did the talking (#4765): one line worked out in code from the transcript the reader may read, no AI */}
              <TalkTimeLine meetingId={meetingId} />
              <MeetingTranslation meetingId={meetingId} stage="published" original={publishedOriginal} />
              {isRecorder && <MinutesVersionPublisher meetingId={meetingId} original={publishedOriginal} />}
            </section>
          )}

          {!published && draftAuthoringTools}

          {items.length > 0 && (
            <section
              id="handoff-actions"
              className="meetings-handoff-anchor"
              data-testid="meeting-results-action-items"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-xs font-medium text-muted-foreground">{t('items')}</h3>
                {cleanCount > 0 && (
                  <Button
                    size="sm"
                    variant="outline"
                    loading={acceptClean.isPending}
                    disabled={acceptClean.isPending || hasActiveItemEdit}
                    {...(hasActiveItemEdit ? { 'aria-describedby': itemEditGuardId } : {})}
                    onClick={() => {
                      if (!hasActiveItemEdit && !acceptClean.isPending && acceptCleanLock.take()) acceptClean.mutate();
                    }}
                    data-testid="accept-clean-button"
                  >
                    {t('acceptClean', { count: String(cleanCount) })}
                  </Button>
                )}
              </div>
              <MeetingResultsTriageBar
                meetingId={meetingId}
                counts={triageCounts}
                activeBucket={actionFilter}
                onSelectBucket={setActionFilter}
                checklistPlainText={checklistPlainText}
                checklistItemCount={checklistItemCount}
              />
              {hasActiveItemEdit && (
                <p id={itemEditGuardId} role="status" className="mt-1 text-xs text-warning" data-testid="action-item-edit-bulk-guard">
                  {t('editPendingBulkGuard')}
                </p>
              )}
              {acceptClean.error && <ErrorText>{errorMessage(acceptClean.error)}</ErrorText>}
              {visibleItems.length === 0 ? (
                <MeetingResultsTriageEmpty onReset={() => setActionFilter('all')} />
              ) : (
                <ul className="divide-y">
                  {visibleItems.map((item) => (
                    <Item
                      key={item.id}
                      meetingId={meetingId}
                      item={item}
                      isRecorder={isRecorder}
                      orgRole={orgRole}
                      readers={readers}
                      currentUserId={currentUserId}
                      orgMembers={orgMembers}
                      redactedEpoch={effectiveRedactedEpoch}
                      notesOn={notesOn}
                      slug={slug}
                      savedTodo={savedTodoByActionItem.get(item.id.toLowerCase()) ?? null}
                      onJump={onJump}
                      onEditingStateChange={handleItemEditingChange}
                    />
                  ))}
                </ul>
              )}
            </section>
          )}
          {isRecorder && orgRole !== 'viewer' && <NewItem meetingId={meetingId} readers={readers} />}

          {isRecorder && canPublish && (
            <div className="space-y-2 border-t pt-3">
              <RedactionNudge
                count={redactCandidatesQuery.data?.candidates.length ?? 0}
                truncated={redactCandidatesQuery.data?.truncated ?? false}
                candidates={redactCandidatesQuery.data?.candidates}
                onOpen={() => {
                  if (redaction) redaction.onOpen();
                  else setLocalRedactOpen(true);
                }}
                testId="redaction-prepublish-nudge"
                lastRedacted={redaction ? redaction.lastRedacted : localLastRedacted}
                showDone={redaction ? redaction.showDone : localLastRedacted !== null}
                doneRef={redaction ? redaction.doneRef : localDoneRef}
                {...(slug ? { slug } : {})}
              />
              {!redaction && (
                <DraftRedactionDialog
                  meetingId={meetingId}
                  open={localRedactOpen}
                  onOpenChange={setLocalRedactOpen}
                  enabled={redactEnabled}
                  sources={{ meetingTitle: title, draftResult: draft, items }}
                  onRedacted={(result) => {
                    setLocalLastRedacted(result);
                    setLocalRedactedEpoch((n) => n + 1);
                  }}
                  doneRef={localDoneRef}
                />
              )}
              {/* Before the click that publishes: the recorder's own Vy may point at a decision that contradicts an earlier one of the series. A card beside the button, never in its way (#6097). */}
              <MeetingDecisionConflict meetingId={meetingId} isRecorder={isRecorder} slug={slug} />
              <p className="text-xs text-muted-foreground">{t('publishNote')}</p>
              {unread && (
                <div className="space-y-2" data-testid="vy-review">
                  {unreadIds.length > 0 && <p className="text-sm">{t('reviewNote')}</p>}
                  {unreadLines > 0 && <p className="text-sm">{t('reviewNoteTranscript', { count: String(unreadLines) })}</p>}
                  {review.error && <ErrorText>{errorMessage(review.error)}</ErrorText>}
                  <Button
                    size="sm"
                    variant="outline"
                    className="max-md:min-h-11"
                    loading={review.isPending}
                    onClick={() => {
                      if (reviewLock.take()) review.mutate({ ids: unreadIds, transcript: unreadLines > 0 ? data.transcriptUnreadKey : undefined });
                    }}
                    data-testid="review-draft-button"
                  >
                    {t('reviewed')}
                  </Button>
                </div>
              )}
              {publish.error && (
                <ErrorText>
                  {(publish.error as { code?: unknown } | null)?.code === 'DRAFT_NOT_REVIEWED'
                    ? (kernelErrorMessage('DRAFT_NOT_REVIEWED', null, rootT, { server: null }) ?? errorMessage(publish.error))
                    : errorMessage(publish.error)}
                </ErrorText>
              )}
              {notesOn && (
                <div className="space-y-1 rounded-md border bg-muted/30 px-3 py-2" data-testid="publish-handoff-option">
                  <label className="flex min-h-11 cursor-pointer items-center gap-2.5 text-sm font-medium">
                    <input
                      type="checkbox"
                      className="size-4 shrink-0 accent-primary"
                      checked={handoffOnPublish}
                      disabled={publish.isPending}
                      aria-describedby={publishHandoffHintId}
                      onChange={(e) => setHandoffOnPublish(e.target.checked)}
                      data-testid="publish-handoff-checkbox"
                    />
                    <span>{t('publishHandoffLabel')}</span>
                  </label>
                  <p id={publishHandoffHintId} className="pl-6.5 text-xs text-muted-foreground">
                    {t(visibility === 'org' ? 'publishHandoffHintOrg' : 'publishHandoffHintPrivate')}
                  </p>
                  {handoffOnPublish && selectableNotebooks.length > 0 && savedSummaryNoteId === null && (
                    <div className="flex flex-wrap items-center gap-2 pl-6.5 pt-1">
                      <label htmlFor={publishNotebookSelectId} className="text-xs text-muted-foreground">
                        {t('saveAsNoteNotebookLabel')}
                      </label>
                      <NativeSelect
                        id={publishNotebookSelectId}
                        value={effectiveHandoffNotebookId}
                        disabled={publish.isPending}
                        aria-label={t('saveAsNoteNotebookLabel')}
                        onChange={(e) => setHandoffNotebookId(e.target.value)}
                        className="max-w-xs text-xs max-md:min-h-11"
                        data-testid="publish-handoff-notebook-select"
                      >
                        <NativeSelectOption value="">{t('saveAsNoteNoNotebook')}</NativeSelectOption>
                        {selectableNotebooks.map((nb) => (
                          <NativeSelectOption key={nb.id} value={nb.id}>
                            {nb.stackName ? `${nb.stackName} / ${nb.name}` : nb.name}
                          </NativeSelectOption>
                        ))}
                      </NativeSelect>
                    </div>
                  )}
                </div>
              )}
              {hasActiveItemEdit && (
                <p id={publishEditGuardId} role="status" className="text-xs text-warning" data-testid="publish-item-edit-guard">
                  {t('editPendingBulkGuard')}
                </p>
              )}
              <Button
                size="sm"
                className="max-md:min-h-11"
                loading={publish.isPending}
                disabled={unread || publish.isPending || hasActiveItemEdit}
                {...(hasActiveItemEdit ? { 'aria-describedby': publishEditGuardId } : {})}
                onClick={() => {
                  if (!unread && !publish.isPending && !hasActiveItemEdit && publishLock.take()) publish.mutate();
                }}
                data-testid="publish-results-button"
              >
                {t('publish')}
              </Button>
            </div>
          )}
        </div>

        {/* Zone 2: Unified Post-Meeting Cross-App Command Center */}
        {!postHubModel.isEmpty && (
          <div className="meetings-results-zone meetings-results-zone-hub" data-testid="meeting-results-zone-hub">
            <PostMeetingCommandHub
              input={postHubInput}
              model={postHubModel}
              onAcceptCleanTasks={handleHubAcceptCleanTasks}
              onSaveMinutesNote={notesOn ? handleHubSaveMinutesNote : undefined}
              onSavePersonalTodos={notesOn ? handleHubSavePersonalTodos : undefined}
              onJumpToAnchor={handleJumpToAnchor}
              {...(onOpenQuickShare ? { onOpenQuickShare } : {})}
            />
          </div>
        )}

        {/* Zone 3: Grouped Contextual Handoffs (default 'all' keeps every applicable card mounted and visible) */}
        <div
          className={
            visibleHandoffGroups.length > 0
              ? 'meetings-results-zone meetings-results-zone-handoffs space-y-4'
              : 'meetings-results-zone-handoffs'
          }
          data-testid="meeting-results-zone-handoffs"
        >
          {availableHandoffFilters.length > 0 && (
            <div
              role="group"
              aria-label={t('groups.label')}
              className="meetings-handoff-filter-strip flex flex-wrap items-center gap-1.5"
              data-testid="meeting-handoff-group-filters"
            >
              {availableHandoffFilters.map((group) => (
                <Button
                  key={group}
                  type="button"
                  size="sm"
                  variant={effectiveHandoffGroup === group ? 'default' : 'outline'}
                  aria-pressed={effectiveHandoffGroup === group}
                  className="max-md:min-h-11"
                  onClick={() => setHandoffGroup(group)}
                  data-testid={`meeting-handoff-filter-${group}`}
                >
                  {t(`groups.${group}`)}
                </Button>
              ))}
            </div>
          )}

          {hasNotesTasksGroup && (
            <section
              aria-labelledby={notesGroupHeadingId}
              hidden={effectiveHandoffGroup !== 'all' && effectiveHandoffGroup !== 'notes_tasks'}
              data-has-visible="true"
              className="meetings-handoff-group space-y-3"
              data-testid="meeting-handoff-group-notes_tasks"
            >
              <h3 id={notesGroupHeadingId} className="text-xs font-medium text-muted-foreground">
                {t('groups.notes_tasks')}
              </h3>
              <div id="handoff-note" className="meetings-handoff-anchor">
                <SaveSummaryAsNote
                  key={`${meetingId}-${effectiveRedactedEpoch}`}
                  meetingId={meetingId}
                  visibility={visibility}
                  slug={slug}
                  unsavedDraft={unsavedDraftForNote}
                  initialSavedNoteId={savedSummaryNoteId}
                  initialSavedNoteRevision={handoffQuery.data?.summaryNoteRevision ?? null}
                  initialSavedNoteDocKind={handoffQuery.data?.summaryNoteDocKind ?? null}
                  initialSavedNoteSopStatus={handoffQuery.data?.summaryNoteSopStatus ?? null}
                  initialSavedNoteReviewDueOn={handoffQuery.data?.summaryNoteReviewDueOn ?? null}
                  eligibleItemIds={eligibleTodoItemIds}
                  savedTodoCount={savedTodoByActionItem.size}
                  notebooks={notebooksQuery.data?.notebooks ?? []}
                  selectedNotebookId={effectiveHandoffNotebookId}
                  onSelectNotebookId={setHandoffNotebookId}
                />
              </div>
            </section>
          )}

          {hasCrmProjectsCards && (
            <section
              {...(hasVisibleCrmProjects ? { 'aria-labelledby': crmGroupHeadingId } : {})}
              hidden={effectiveHandoffGroup !== 'all' && effectiveHandoffGroup !== 'crm_projects'}
              data-has-visible={hasVisibleCrmProjects ? 'true' : 'false'}
              className={
                hasVisibleCrmProjects
                  ? 'meetings-handoff-group space-y-3 empty:hidden'
                  : 'meetings-handoff-group empty:hidden'
              }
              data-testid="meeting-handoff-group-crm_projects"
            >
              {hasVisibleCrmProjects && (
                <h3 id={crmGroupHeadingId} className="text-xs font-medium text-muted-foreground">
                  {t('groups.crm_projects')}
                </h3>
              )}
              {/* #4766: with a linked open deal and published minutes, the recorder updates the deal (next step and a note), by hand or from Vy's proposal; nothing is written before Save. */}
              {isRecorder && (
                <div id="handoff-deal" className="meetings-handoff-anchor empty:hidden">
                  <MeetingDealUpdate meetingId={meetingId} />
                </div>
              )}
              {/* #6674: client portal status update draft from linked published project meetings; always saves status='draft' after explicit human review. */}
              <div id="handoff-portal" className="meetings-handoff-anchor empty:hidden">
                <MeetingPortalUpdate meetingId={meetingId} slug={slug} />
              </div>
              {/* #6186: a day a published item gave for a meeting becomes one block on the recorder's own calendar on their click; the card is absent when no item gives one. */}
              {isRecorder && (
                <div id="handoff-next" className="meetings-handoff-anchor empty:hidden">
                  <MeetingNextMeeting meetingId={meetingId} />
                </div>
              )}
            </section>
          )}

          {hasDeliveryCards && (
            <section
              {...(hasVisibleDelivery ? { 'aria-labelledby': deliveryGroupHeadingId } : {})}
              hidden={effectiveHandoffGroup !== 'all' && effectiveHandoffGroup !== 'delivery'}
              data-has-visible={hasVisibleDelivery ? 'true' : 'false'}
              className={
                hasVisibleDelivery
                  ? 'meetings-handoff-group space-y-3 empty:hidden'
                  : 'meetings-handoff-group empty:hidden'
              }
              data-testid="meeting-handoff-group-delivery"
            >
              {hasVisibleDelivery && (
                <h3 id={deliveryGroupHeadingId} className="text-xs font-medium text-muted-foreground">
                  {t('groups.delivery')}
                </h3>
              )}
              {(canShowFollowup || isRecorder) && (
                <div id="handoff-followup" className="meetings-handoff-anchor space-y-3 empty:hidden">
                  {canShowFollowup && <MeetingExternalGuestApproval meetingId={meetingId} />}
                  {canShowFollowup && <MeetingFollowup meetingId={meetingId} />}
                  {/* #6102: which recipients of the follow-up answered it (verified, exact address); the recorder only, and only once a follow-up mail has gone out. */}
                  {isRecorder && <MeetingFollowupReplies meetingId={meetingId} />}
                </div>
              )}
              {/* B5 (#3169): only a published result can be offered to a customer, and only the lines the recorder ticks; the draft is never read here. */}
              {canShowZalo && (
                <div
                  id="handoff-zalo"
                  className="meetings-handoff-anchor empty:hidden"
                  onClick={(e) => {
                    if (isZaloActionTarget(e.target)) markPostHubZaloHandled(meetingId);
                  }}
                >
                  <MeetingZalo meetingId={meetingId} title={title} summary={published?.summary ?? null} decisions={published?.decisions ?? []} items={items.filter((i) => i.stage === 'published')} />
                </div>
              )}
              {/* "Soạn nhắc việc" (#6055): the overdue open published items, for everyone who reads them; the read answers the readers of the meeting and the panel shows only when a customer thread can be answered. */}
              {hasPublishedAny && <MeetingReminder meetingId={meetingId} />}
              {/* "Tóm tắt cho nhóm chat" (#8896): the recap of the published decisions and items to copy, for every reader of the minutes (the recorder too); the card hides itself when there is nothing to recap. */}
              {published !== null && <MeetingChatRecap key={`chat-recap-${meetingId}-${effectiveRedactedEpoch}`} meetingId={meetingId} />}
              {isRecorder && hasPublishedAny && (
                <div id="handoff-chat" className="meetings-handoff-anchor empty:hidden">
                  <MeetingChatPost meetingId={meetingId} />
                </div>
              )}
              {/* "Chia sẻ biên bản" (#4822): a read-only link to the published minutes for people outside the org, only for the recorder and only when minutes (meeting_result) are published (published action items alone cannot be shared; server requires stage='published' on meeting_result). */}
              {isRecorder && published !== null && (
                <div id="handoff-link" className="meetings-handoff-anchor empty:hidden">
                  <MinutesLinkPanel key={`link-${meetingId}`} meetingId={meetingId} slug={slug} />
                </div>
              )}
              {/* #4947: an owner or admin who is not the recorder sees the links of this meeting and can end one (the recorder may be away); no create button, and nothing is drawn for them when there is no link. */}
              {!isRecorder && published !== null && (
                <div id="handoff-link" className="meetings-handoff-anchor empty:hidden">
                  <MinutesLinkPanel key={`link-manage-${meetingId}`} meetingId={meetingId} slug={slug} manager />
                </div>
              )}
              {!isRecorder && published !== null && <MeetingCatchUp key={`catch-up-${meetingId}-${effectiveRedactedEpoch}`} meetingId={meetingId} />}
            </section>
          )}

          <section
            {...(hasVisibleGovernance ? { 'aria-labelledby': governanceGroupHeadingId } : {})}
            hidden={effectiveHandoffGroup !== 'all' && effectiveHandoffGroup !== 'governance'}
            data-has-visible={hasVisibleGovernance ? 'true' : 'false'}
            className={
              hasVisibleGovernance
                ? 'meetings-handoff-group space-y-3 empty:hidden'
                : 'meetings-handoff-group empty:hidden'
            }
            data-testid="meeting-handoff-group-governance"
          >
            {hasVisibleGovernance && (
              <h3 id={governanceGroupHeadingId} className="text-xs font-medium text-muted-foreground">
                {t('groups.governance')}
              </h3>
            )}
            {/* #6098 step 1: promise-to-pay pause proposal from published minutes, recorder only, explicit click. */}
            {isRecorder && hasPublishedAny && (
              <div id="handoff-pay-promise" className="meetings-handoff-anchor empty:hidden">
                <MeetingPayPromise meetingId={meetingId} />
              </div>
            )}
            {/* Ký biên bản họp (#4703): the handoff shows only while the org setting is on; the server refuses a new minutes envelope while it is off. */}
            {canShowEsign && signInfo && (
              <div id="handoff-esign" className="meetings-handoff-anchor empty:hidden">
                <MeetingMinutesSignHandoff
                  source={{
                    meeting: {
                      id: meetingId,
                      title,
                      startedAt: signInfo.startedAt,
                      createdAt: signInfo.createdAt,
                      endedAt: signInfo.endedAt,
                      recorderUserId: signInfo.recorderUserId,
                      readers,
                      summaryTemplate: template,
                      minutesTemplate,
                      isRecorder,
                    },
                    results: data,
                    companyName: signInfo.companyName,
                    orgMembers: signInfo.orgMembers,
                  }}
                  {...(signInfo.canEdit !== undefined ? { canEdit: signInfo.canEdit } : {})}
                />
              </div>
            )}
            <div id="handoff-hr" className="meetings-handoff-anchor empty:hidden">
              <MeetingHrAttachPanel
                key={`hr-attach-${meetingId}`}
                meetingId={meetingId}
                isRecorder={isRecorder}
                hasPublished={published !== null}
                {...(visibility !== undefined ? { visibility } : {})}
                {...(language !== undefined ? { language } : {})}
              />
            </div>
          </section>
        </div>

        {/* When already published, keep Draft/Template/VySummary authoring tools cleanly tucked below grouped handoffs */}
        {published && draftAuthoringTools && (
          <div className="meetings-results-zone meetings-results-zone-authoring space-y-4" data-testid="meeting-results-authoring-tools">
            {draftAuthoringTools}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
