// SPDX-License-Identifier: AGPL-3.0-only
// "Bản ghi có sẵn trên nền tảng" on the Meetings tab (meetings integrations C1, #3173): the recordings the member's meeting platforms finished, each with what it offers and what can be done
// with it by its state, and the "Nhập" dialog. Importing is a person's click with one consent tick (the platform showed its own recording notice); Ludy copies only the audio, never deletes the
// platform's copy and transcribes the audio itself. The core works with AI off, and Ludy never joins or records a call. The list is the member's alone (the server's row security).
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  IMPORT_CONSENT_METHODS,
  INVISIBLE_PATTERN,
  MEETING_SUMMARY_TEMPLATES,
  consentMethodAllowed,
  importConsentMethodsFor,
  importConsentNoticeVersionFor,
  meetingPlatformNeedsPick,
  type BuiltInSummaryTemplate,
  type ImportConsentMethod,
  type MeetingConsentPolicy,
  type MeetingLanguage,
  type MeetingPlatformProvider,
  type MeetingPlatformRecordingView,
  type MeetingVisibility,
} from '@ludy/kernel-contract';
import { importNoticeFor, noticeLanguageFor } from '@ludy/meeting-recorder';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, orpc } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { pickDriveFile, type GooglePickerConfig } from '../lib/google-picker.ts';
import {
  RECORDINGS_SEARCH_THRESHOLD,
  RECORDING_BUCKETS,
  canRetry,
  canSubmitImport,
  errorKey,
  filterPlatformRecordings,
  importBlock,
  isTranscriptImport,
  lengthParts,
  matchedSuggestion,
  pairTaken,
  pollMs,
  recordingBucketCounts,
  recordingProviders,
  type RecordingBucket,
  type RecordingBucketFilter,
} from '../lib/meeting-platform.ts';
import { isConsentMethodNotAllowed } from '../lib/meeting-record-workbench.ts';
import { formatBytes } from '../lib/offboarding.ts';
import { toast } from '../lib/toast.ts';
import { PHONE_TARGET } from '../lib/touch-target.ts';
import { useConsentPolicy } from './consent-policy.tsx';
import { meetingsInstalled } from './linked-meetings.tsx';
import { ErrorText, RowsSkeleton } from './ui.tsx';

const IMPORT_TITLE_MAX = 200;
const IMPORT_CONSENT_METHOD_SET: ReadonlySet<string> = new Set(IMPORT_CONSENT_METHODS);
const INVISIBLE_TITLE_RE = new RegExp(`(?:[\\p{Cc}\\p{Cf}\\u2028\\u2029]|${INVISIBLE_PATTERN})+`, 'gu');
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

function isImportConsentMethod(value: unknown): value is ImportConsentMethod {
  return typeof value === 'string' && IMPORT_CONSENT_METHOD_SET.has(value);
}

/** Strips control (\p{Cc}), bidi/format (\p{Cf}), line/paragraph separators, invisible fillers, and lone UTF-16 surrogates, then NFC-normalizes and trims. */
export function sanitizeRecordingTitle(raw: unknown): string {
  if (typeof raw !== 'string' || raw === '') return '';
  let withoutLoneSurrogates = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0) ?? 0;
    if (code >= 0xd800 && code <= 0xdfff) continue;
    withoutLoneSurrogates += ch;
  }
  return withoutLoneSurrogates.replace(INVISIBLE_TITLE_RE, '').normalize('NFC').trim();
}

/** Sanitizes an import title and bounds it to IMPORT_TITLE_MAX UTF-16 code units without splitting surrogate pairs. */
export function sanitizeImportTitle(raw: unknown): string {
  const clean = sanitizeRecordingTitle(raw);
  if (clean.length <= IMPORT_TITLE_MAX) return clean;
  let capped = '';
  for (const cp of clean) {
    if (capped.length + cp.length > IMPORT_TITLE_MAX) break;
    capped += cp;
  }
  return capped.trim();
}

/** Fail-closed runtime check for import consent method: rejects empty values, unrecognized policies, and platform_notice under strict org policy. */
export function resolveImportConsentMethod(policy: unknown, selected: unknown): ImportConsentMethod | null {
  if (policy === 'standard') return 'platform_notice';
  if (policy !== 'strict') return null;
  if (!isImportConsentMethod(selected)) return null;
  if (selected === 'platform_notice') return null;
  return consentMethodAllowed('strict', selected) ? selected : null;
}

/** Safely formats a recording timestamp without throwing RangeError or rendering "Invalid Date". */
export function safeFormatRecordingDateTime(startedAt: unknown, formatDateTimeFn: (value: string) => string): string | null {
  if (typeof startedAt !== 'string') return null;
  const trimmed = startedAt.trim();
  if (trimmed === '') return null;
  const parsed = new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) return null;
  try {
    const formatted = formatDateTimeFn(trimmed);
    if (typeof formatted !== 'string' || formatted.trim() === '' || formatted === 'Invalid Date') {
      return null;
    }
    return formatted;
  } catch {
    return null;
  }
}

/** Safely formats a recording byte size, ignoring negative, NaN, Infinity, or non-numeric payloads. */
export function safeFormatRecordingSize(sizeBytes: unknown, formatNumberFn: (value: number) => string): string | null {
  if (typeof sizeBytes !== 'number' || !Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return null;
  }
  return formatBytes(sizeBytes, formatNumberFn);
}

// The member's recordings, read again every 5 seconds while one is being downloaded, received or sealed and every minute otherwise. react-query does not poll in a hidden tab, so a tab nobody
// looks at asks nothing. The card and the claim of the copied audio share this one query.
export function useMeetingPlatformRecordings(enabled: boolean) {
  return useQuery({ ...orpc.meetingPlatform.recordings.queryOptions(), enabled, refetchInterval: (query) => pollMs(query.state.data) });
}

const refreshRecordings = (qc: QueryClient) =>
  Promise.all([
    qc.invalidateQueries({ queryKey: orpc.meetingPlatform.recordings.key() }),
    qc.invalidateQueries({ queryKey: orpc.meetings.list.key() }),
  ]);

interface ImportStartVars {
  recordingId: string;
  title: string;
  language: MeetingLanguage;
  visibility: MeetingVisibility;
  summaryTemplate: BuiltInSummaryTemplate;
  consentMethod: ImportConsentMethod;
  policy: MeetingConsentPolicy;
  reqEpoch: number;
}

export interface ImportFormProps {
  recording: MeetingPlatformRecordingView;
  onDone: () => void;
  onCancel: () => void;
  orgEpochRef?: RefObject<number>;
  mountedRef?: RefObject<boolean>;
  inFlightRef?: RefObject<boolean>;
  onPendingChange?: (pending: boolean) => void;
}

// The body of the import dialog: the title, the language, who reads it, the minutes template, the notice of the active language and the one consent tick the submit waits for.
export function ImportForm({ recording, onDone, onCancel, orgEpochRef, mountedRef, inFlightRef, onPendingChange }: ImportFormProps) {
  const qc = useQueryClient();
  const baseId = useId();
  const titleId = `${baseId}-import-title`;
  const titleErrorId = `${baseId}-import-title-error`;
  const langId = `${baseId}-import-lang`;
  const visId = `${baseId}-import-vis`;
  const templateId = `${baseId}-import-template`;
  const consentMethodId = `${baseId}-import-consent-method`;
  const strictHintId = `${baseId}-import-strict`;
  const consentId = `${baseId}-import-consent`;
  const formErrorId = `${baseId}-import-error`;

  const t = useTranslations('meetings.platform.dialog');
  const tm = useTranslations('meetings');
  const tp = useTranslations('meetings.platform');
  const locale = useLocale();
  // A recording with only the platform's own transcript (C2, #3174): its lines are copied, no audio, and it says whose transcription it is.
  const transcriptOnly = isTranscriptImport(recording);
  const platform = tp(`provider.${recording.provider}`);
  const policy = useConsentPolicy();
  const strict = policy === 'strict';
  const methods = importConsentMethodsFor(policy);
  const [title, setTitle] = useState(() => sanitizeImportTitle(recording.title));
  const [language, setLanguage] = useState<MeetingLanguage>('vi');
  const [visibility, setVisibility] = useState<MeetingVisibility>('attendees');
  const [template, setTemplate] = useState<BuiltInSummaryTemplate>('general');
  const [consentMethod, setConsentMethod] = useState<ImportConsentMethod | ''>('');
  const [ticked, setTicked] = useState(false);

  const fallbackEpochRef = useRef(0);
  const fallbackMountedRef = useRef(true);
  const fallbackInFlightRef = useRef(false);
  const formMountedRef = useRef(true);
  const activeEpochRef = orgEpochRef ?? fallbackEpochRef;
  const activeParentMountedRef = mountedRef ?? fallbackMountedRef;
  const submitLockRef = inFlightRef ?? fallbackInFlightRef;
  const onPendingChangeRef = useRef(onPendingChange);
  useIsomorphicLayoutEffect(() => {
    onPendingChangeRef.current = onPendingChange;
  }, [onPendingChange]);

  useIsomorphicLayoutEffect(() => {
    formMountedRef.current = true;
    return () => {
      formMountedRef.current = false;
      submitLockRef.current = false;
      onPendingChangeRef.current?.(false);
    };
  }, [submitLockRef]);

  const prevStrictRef = useRef(strict);
  useEffect(() => {
    const enteringStrict = !prevStrictRef.current && strict;
    prevStrictRef.current = strict;
    if (strict && (enteringStrict || consentMethod === 'platform_notice')) {
      setConsentMethod('');
      setTicked(false);
    }
  }, [strict, consentMethod]);

  const normalizedTitle = sanitizeImportTitle(title);
  const resolvedConsentMethod = resolveImportConsentMethod(policy, consentMethod);
  const isFormLive = (reqEpoch: number) =>
    formMountedRef.current && activeParentMountedRef.current && activeEpochRef.current === reqEpoch;

  const start = useMutation({
    mutationFn: async (vars: ImportStartVars) => {
      const cleanTitle = sanitizeImportTitle(vars.title);
      const validatedMethod = resolveImportConsentMethod(vars.policy, vars.consentMethod);
      if (cleanTitle === '' || validatedMethod === null) {
        throw new Error('Invalid import parameters');
      }
      return orpc.meetings.importStart.call({
        recordingId: vars.recordingId,
        title: cleanTitle,
        language: vars.language,
        visibility: vars.visibility,
        summaryTemplate: vars.summaryTemplate,
        consentMethod: validatedMethod,
        consentNoticeVersion: importConsentNoticeVersionFor(validatedMethod),
        consentConfirmed: true,
      });
    },
    onSuccess: async (_data, { reqEpoch }) => {
      if (!isFormLive(reqEpoch)) return;
      toast(t('started'), 'success');
      try {
        await refreshRecordings(qc);
      } catch {
        // Best-effort cache invalidation after import starts.
      }
      if (!isFormLive(reqEpoch)) return;
      submitLockRef.current = false;
      onPendingChangeRef.current?.(false);
      onDone();
    },
    onError: (err, { reqEpoch }) => {
      if (!isFormLive(reqEpoch)) return;
      if (isConsentMethodNotAllowed(err)) {
        void qc.invalidateQueries({ queryKey: orpc.meetings.consentPolicy.key() });
      }
    },
    onSettled: (_data, _err, { reqEpoch }) => {
      if (activeEpochRef.current === reqEpoch) {
        submitLockRef.current = false;
        if (formMountedRef.current && activeParentMountedRef.current) {
          onPendingChangeRef.current?.(false);
        }
      }
    },
  });

  const can =
    !start.isPending &&
    resolvedConsentMethod !== null &&
    canSubmitImport({
      consentMethod: resolvedConsentMethod,
      consentTicked: strict ? ticked : true,
      title: normalizedTitle,
      policy,
      pending: start.isPending,
    });

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (submitLockRef.current || start.isPending) return;
    const cleanTitle = sanitizeImportTitle(title);
    const validatedMethod = resolveImportConsentMethod(policy, consentMethod);
    if (cleanTitle === '' || validatedMethod === null) return;
    if (
      !canSubmitImport({
        consentMethod: validatedMethod,
        consentTicked: strict ? ticked : true,
        title: cleanTitle,
        policy,
        pending: false,
      })
    ) {
      return;
    }
    const reqEpoch = activeEpochRef.current;
    submitLockRef.current = true;
    onPendingChangeRef.current?.(true);
    try {
      start.mutate({
        recordingId: recording.id,
        title: cleanTitle,
        language,
        visibility,
        summaryTemplate: template,
        consentMethod: validatedMethod,
        policy,
        reqEpoch,
      });
    } catch {
      if (activeEpochRef.current === reqEpoch) {
        submitLockRef.current = false;
        onPendingChangeRef.current?.(false);
      }
    }
  };

  // A strict org refuses `platform_notice` (CONSENT_METHOD_NOT_ALLOWED); show the dialog's own strict-policy guidance.
  const refused = isConsentMethodNotAllowed(start.error);
  const titleInvalid = normalizedTitle === '';
  const consentMethodInvalid = strict && resolvedConsentMethod === null;
  const titleDescribedBy = [titleInvalid ? titleErrorId : null, start.error ? formErrorId : null].filter(Boolean).join(' ') || undefined;
  const consentMethodDescribedBy = [strictHintId, start.error && refused ? formErrorId : null].filter(Boolean).join(' ');
  // The text shown is the one of the chosen method, and its version is what the server records (#5824); before a strict org's member chooses, the written text is shown (the platform's is not accepted there).
  const notice = importNoticeFor(resolvedConsentMethod ?? 'in_invite').text[noticeLanguageFor(locale)];
  return (
    <form onSubmit={submit} className="space-y-4" data-testid="meeting-import-form">
      <div className="space-y-1">
        <Label htmlFor={titleId}>{t('titleLabel')}</Label>
        <Input
          id={titleId}
          className="max-md:min-h-11"
          value={title}
          maxLength={IMPORT_TITLE_MAX}
          required
          aria-invalid={titleInvalid || undefined}
          aria-describedby={titleDescribedBy}
          data-testid="meeting-import-title"
          onChange={(e) => setTitle(e.target.value)}
        />
        {titleInvalid && (
          <p id={titleErrorId} role="alert" className="text-xs text-destructive" data-testid="meeting-import-title-error">
            {tm('record.readiness.title')}
          </p>
        )}
      </div>
      <div className="grid grid-cols-2 gap-4">
        <div className="space-y-1">
          <Label htmlFor={langId}>{tm('form.language')}</Label>
          <NativeSelect id={langId} className="max-md:min-h-11" value={language} onChange={(e) => setLanguage(e.target.value as MeetingLanguage)}>
            <NativeSelectOption value="vi">{tm('form.langVi')}</NativeSelectOption>
            <NativeSelectOption value="en">{tm('form.langEn')}</NativeSelectOption>
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor={visId}>{tm('form.visibility')}</Label>
          <NativeSelect id={visId} className="max-md:min-h-11" value={visibility} onChange={(e) => setVisibility(e.target.value as MeetingVisibility)}>
            <NativeSelectOption value="attendees">{tm('form.visibilityAttendees')}</NativeSelectOption>
            <NativeSelectOption value="org">{tm('form.visibilityOrg')}</NativeSelectOption>
          </NativeSelect>
        </div>
      </div>
      <div className="space-y-1">
        <Label htmlFor={templateId}>{tm('templates.label')}</Label>
        <NativeSelect id={templateId} className="max-md:min-h-11" value={template} onChange={(e) => setTemplate(e.target.value as BuiltInSummaryTemplate)}>
          {MEETING_SUMMARY_TEMPLATES.map((code) => (
            <NativeSelectOption key={code} value={code}>
              {tm(`templates.names.${code}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground" data-testid="meeting-import-terms">
        <li>{transcriptOnly ? t('copyTranscript', { platform }) : t(recording.provider === 'microsoft_teams' ? 'teamsVideo' : 'copyAudio')}</li>
        <li>{t('keepOriginal')}</li>
        <li>{t('noParticipants')}</li>
        <li>{transcriptOnly ? t('platformTranscript', { platform }) : t('ownTranscript')}</li>
        {recording.provider === 'microsoft_teams' && !transcriptOnly && <li data-testid="meeting-import-cost">{t('teamsCost')}</li>}
      </ul>
      {strict && (
        <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-4">
          <div className="text-xs font-medium text-foreground">{t('noticeHeading')}</div>
          <p lang={noticeLanguageFor(locale)} className="rounded bg-muted/60 p-2 text-xs italic text-foreground" data-testid="meeting-import-notice">
            {notice}
          </p>
          <p className="text-xs text-muted-foreground">{t('noticeDraft')}</p>
          <div className="space-y-1">
            <Label htmlFor={consentMethodId} className="text-xs">
              {tm('form.consentMethod')}
            </Label>
            <NativeSelect
              id={consentMethodId}
              className="w-full max-md:min-h-11"
              value={resolvedConsentMethod ?? ''}
              aria-invalid={consentMethodInvalid || refused ? true : undefined}
              aria-describedby={consentMethodDescribedBy}
              data-testid="meeting-import-consent-method"
              onChange={(e) => {
                setConsentMethod(resolveImportConsentMethod(policy, e.target.value) ?? '');
                setTicked(false);
                if (start.error) start.reset();
              }}
              required
            >
              <NativeSelectOption value="" disabled>
                {tm('form.selectConsentMethod')}
              </NativeSelectOption>
              {methods.map((method) => (
                <NativeSelectOption key={method} value={method}>
                  {method === 'in_invite' ? tm('form.inInvite') : tm('form.inWriting')}
                </NativeSelectOption>
              ))}
            </NativeSelect>
            <p id={strictHintId} className="text-xs text-muted-foreground" data-testid="meeting-import-strict">
              {t('strict')}
            </p>
          </div>
          <div className="flex max-md:min-h-11 items-start gap-2 pt-1">
            <Checkbox id={consentId} data-testid="meeting-import-consent" checked={ticked} onCheckedChange={(c) => setTicked(Boolean(c))} />
            <Label htmlFor={consentId} className="cursor-pointer max-md:min-h-11 text-xs font-medium leading-snug text-foreground">
              {t('consentWritten')}
            </Label>
          </div>
        </div>
      )}
      {start.error && <ErrorText id={formErrorId}>{refused ? t('strict') : errorMessage(start.error)}</ErrorText>}
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          className="max-md:min-h-11 max-md:min-w-11"
          disabled={start.isPending}
          data-testid="meeting-import-cancel"
          onClick={() => {
            if (!submitLockRef.current && !start.isPending) onCancel();
          }}
        >
          {t('cancel')}
        </Button>
        <Button type="submit" className="max-md:min-h-11 max-md:min-w-11" disabled={!can} loading={start.isPending} data-testid="meeting-import-submit">
          {t('submit')}
        </Button>
      </DialogFooter>
    </form>
  );
}

function ImportDialog({
  slug,
  recording,
  pending,
  inFlightRef,
  orgEpochRef,
  mountedRef,
  onPendingChange,
  onClose,
}: {
  slug: string;
  recording: MeetingPlatformRecordingView | null;
  pending: boolean;
  inFlightRef: RefObject<boolean>;
  orgEpochRef: RefObject<number>;
  mountedRef: RefObject<boolean>;
  onPendingChange: (pending: boolean) => void;
  onClose: () => void;
}) {
  const t = useTranslations('meetings.platform.dialog');
  const requestClose = () => {
    if (pending || inFlightRef.current) return;
    onClose();
  };
  return (
    <Dialog
      open={recording !== null}
      disablePointerDismissal={pending}
      onOpenChange={(open, details) => {
        if (!open) {
          if (pending || inFlightRef.current) {
            details.cancel();
            return;
          }
          onClose();
        }
      }}
    >
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{recording && isTranscriptImport(recording) ? t('descTranscript') : t('desc')}</DialogDescription>
        </DialogHeader>
        {recording && (
          <ImportForm
            key={`${slug}:${recording.id}`}
            recording={recording}
            orgEpochRef={orgEpochRef}
            mountedRef={mountedRef}
            inFlightRef={inFlightRef}
            onPendingChange={onPendingChange}
            onDone={onClose}
            onCancel={requestClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}

function offers(row: MeetingPlatformRecordingView, words: { audio: string; video: string; transcript: string; nothing: string }): string {
  const items = [row.hasAudio && words.audio, row.hasVideo && words.video, row.hasTranscript && words.transcript].filter((x): x is string => typeof x === 'string');
  return items.length > 0 ? items.join(', ') : words.nothing;
}

function RecordingRow({
  row,
  slug,
  canImport,
  taken,
  orgEpochRef,
  mountedRef,
  onImport,
}: {
  row: MeetingPlatformRecordingView;
  slug: string;
  canImport: boolean;
  taken: boolean;
  orgEpochRef: RefObject<number>;
  mountedRef: RefObject<boolean>;
  onImport: (row: MeetingPlatformRecordingView) => void;
}) {
  const qc = useQueryClient();
  const t = useTranslations('meetings.platform.recordings');
  const tp = useTranslations('meetings.platform');
  const f = useFormat();

  const rowMountedRef = useRef(true);
  const rowActionLockRef = useRef<'dismiss' | 'pick' | null>(null);
  const [rowBusy, setRowBusy] = useState<'dismiss' | 'pick' | null>(null);
  const [dismissError, setDismissError] = useState<unknown>(null);
  const [pickError, setPickError] = useState<unknown>(null);
  const [pickNote, setPickNote] = useState<'cancelled' | 'denied' | 'failed' | null>(null);

  useIsomorphicLayoutEffect(() => {
    rowMountedRef.current = true;
    return () => {
      rowMountedRef.current = false;
      rowActionLockRef.current = null;
    };
  }, []);

  const isOrgLive = (reqEpoch: number) => mountedRef.current && orgEpochRef.current === reqEpoch;
  const isRowLive = (reqEpoch: number) => rowMountedRef.current && isOrgLive(reqEpoch);

  // A failed try may have left an empty meeting in the member's list: it is removed after the dismissal, by the same rule as a retry (own, never edited, holding nothing). The clean-up is best effort,
  // so a failure of it never undoes the dismissal; the meeting list is read again either way.
  const dismiss = useMutation({
    mutationFn: async ({ reqEpoch, recordingId, wasFailed }: { reqEpoch: number; recordingId: string; wasFailed: boolean }) => {
      const done = await orpc.meetingPlatform.dismiss.call({ recordingId });
      if (!isOrgLive(reqEpoch)) return { done, stale: true as const };
      // Only a failed try can have made a meeting: dismissing a plain suggestion has nothing to clean.
      if (wasFailed) {
        await orpc.meetings.importDiscardEmpty.call({ recordingId }).catch(() => undefined);
      }
      return { done, stale: !isOrgLive(reqEpoch) };
    },
    onSuccess: ({ stale }, { reqEpoch }) => {
      if (stale || !isOrgLive(reqEpoch)) return;
      if (isRowLive(reqEpoch)) setDismissError(null);
      void refreshRecordings(qc);
    },
    onError: (err, { reqEpoch }) => {
      if (!isRowLive(reqEpoch)) return;
      setDismissError(err);
    },
    onSettled: (_data, _err, { reqEpoch }) => {
      if (isRowLive(reqEpoch)) {
        if (rowActionLockRef.current === 'dismiss') rowActionLockRef.current = null;
        setRowBusy((cur) => (cur === 'dismiss' ? null : cur));
      }
    },
  });

  // Google Meet's Picker route (#3174): a recording that is a video file in the organizer's Drive is picked in Google Picker first, and only its file id goes to the API (the token Google gives the browser for the
  // pick never does, apps/app/src/lib/google-picker.ts). Shown only where the deployment set the Picker's keys.
  const picker = getConfig().googlePicker ?? null;
  const needsPick = picker !== null && meetingPlatformNeedsPick(row.provider, row);
  // The Pick button gives way to Import once the row says it was picked: focus follows to Import, so a keyboard user does not land on the page's start.
  const rowRef = useRef<HTMLLIElement>(null);
  const refocus = useRef(false);
  useEffect(() => {
    if (!refocus.current || !row.picked) return;
    refocus.current = false;
    rowRef.current?.querySelector<HTMLElement>('[data-testid="meeting-recording-import"]')?.focus();
  }, [row.picked]);

  const pick = useMutation({
    mutationFn: async ({ reqEpoch, recordingId, pickerConfig }: { reqEpoch: number; recordingId: string; pickerConfig: GooglePickerConfig }) => {
      const result = await pickDriveFile(pickerConfig);
      if (!isOrgLive(reqEpoch)) {
        return { result, stale: true as const };
      }
      if (result.status === 'picked') {
        await orpc.meetingPlatform.pick.call({ recordingId, fileId: result.fileId });
        if (!isOrgLive(reqEpoch)) {
          return { result, stale: true as const };
        }
      }
      return { result, stale: false as const };
    },
    onSuccess: ({ result, stale }, { reqEpoch }) => {
      if (stale || !isOrgLive(reqEpoch)) return;
      if (isRowLive(reqEpoch)) {
        setPickError(null);
        setPickNote(result.status === 'picked' ? null : result.status);
        if (result.status === 'picked') refocus.current = true;
      }
      if (result.status === 'picked') {
        void refreshRecordings(qc);
      }
    },
    onError: (err, { reqEpoch }) => {
      if (!isRowLive(reqEpoch)) return;
      setPickError(err);
    },
    onSettled: (_data, _err, { reqEpoch }) => {
      if (isRowLive(reqEpoch)) {
        if (rowActionLockRef.current === 'pick') rowActionLockRef.current = null;
        setRowBusy((cur) => (cur === 'pick' ? null : cur));
      }
    },
  });

  const handleDismiss = () => {
    if (rowActionLockRef.current !== null || dismiss.isPending || pick.isPending) return;
    const reqEpoch = orgEpochRef.current;
    rowActionLockRef.current = 'dismiss';
    setRowBusy('dismiss');
    setDismissError(null);
    try {
      dismiss.mutate({ reqEpoch, recordingId: row.id, wasFailed: row.status === 'failed' });
    } catch (err) {
      if (isRowLive(reqEpoch)) {
        rowActionLockRef.current = null;
        setRowBusy(null);
        setDismissError(err);
      }
    }
  };

  const handlePick = () => {
    if (picker === null) return;
    if (rowActionLockRef.current !== null || pick.isPending || dismiss.isPending) return;
    const reqEpoch = orgEpochRef.current;
    const pickerConfig = picker;
    rowActionLockRef.current = 'pick';
    setRowBusy('pick');
    setPickError(null);
    setPickNote(null);
    try {
      pick.mutate({ reqEpoch, recordingId: row.id, pickerConfig });
    } catch (err) {
      if (isRowLive(reqEpoch)) {
        rowActionLockRef.current = null;
        setRowBusy(null);
        setPickError(err);
      }
    }
  };

  const handleImportClick = () => {
    if (rowActionLockRef.current !== null || dismiss.isPending || pick.isPending) return;
    onImport(row);
  };

  const cleanTitle = sanitizeRecordingTitle(row.title);
  const title = cleanTitle === '' ? t('untitled') : cleanTitle;
  // A meeting can be offered twice (its video and its transcript, which import differently): the buttons' names say which row they are, so a screen reader does not hear two identical ones.
  const labelTitle = isTranscriptImport(row) ? `${title} (${t('offerTranscript')})` : title;
  const pickButton = (label: string) => (
    <Button
      type="button"
      size="sm"
      variant="outline"
      className="max-md:min-h-11 max-md:min-w-11"
      loading={rowBusy === 'pick'}
      disabled={rowBusy !== null}
      aria-label={t('pickOf', { title: labelTitle })}
      data-testid="meeting-recording-pick"
      onClick={handlePick}
    >
      {label}
    </Button>
  );
  const matched = matchedSuggestion(row);
  const block = importBlock(row);
  const length =
    typeof row.lengthSeconds === 'number' && Number.isFinite(row.lengthSeconds) && row.lengthSeconds >= 0
      ? lengthParts(row.lengthSeconds)
      : null;
  const lengthText = length === null ? null : length.hours > 0 ? t('lengthHours', length) : length.minutes > 0 ? t('lengthMinutes', { minutes: length.minutes }) : t('lengthShort');
  const dateText = safeFormatRecordingDateTime(row.startedAt, f.dateTime);
  const sizeText = safeFormatRecordingSize(row.sizeBytes, f.number);
  const metaParts = [dateText, lengthText, sizeText].filter((x): x is string => x !== null);
  const quiet = (label: string, of: string) => (
    <Button
      type="button"
      size="sm"
      variant="ghost"
      className="max-md:min-h-11 max-md:min-w-11"
      disabled={rowBusy !== null}
      aria-label={of}
      data-testid="meeting-recording-dismiss"
      onClick={handleDismiss}
    >
      {label}
    </Button>
  );
  return (
    <li ref={rowRef} className="space-y-2 p-3 text-sm" data-testid="meeting-recording" data-status={row.status}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="min-w-0 break-words font-medium text-foreground">{title}</span>
            <Badge variant="outline">{tp(`provider.${row.provider}`)}</Badge>
          </div>
          {metaParts.length > 0 && <p className="text-xs text-muted-foreground">{metaParts.join(' · ')}</p>}
          {!row.hasAudio && row.hasVideo && row.videoImportMaxBytes !== null && (
            <p className="text-xs text-subtle-foreground" data-testid="meeting-recording-video-note">
              {t('videoKeepsAudio')}
            </p>
          )}
          {isTranscriptImport(row) && (
            <p className="text-xs text-subtle-foreground" data-testid="meeting-recording-transcript-note">
              {t('transcriptKeepsText', { platform: tp(`provider.${row.provider}`) })}
            </p>
          )}
          <p className="text-xs text-subtle-foreground">{t('offers', { items: offers(row, { audio: t('offerAudio'), video: t('offerVideo'), transcript: t('offerTranscript'), nothing: t('offerNothing') }) })}</p>
          {matched && (
            <p className="text-xs font-medium text-foreground" data-testid="meeting-recording-matched">
              {t('alreadyRecorded')}
            </p>
          )}
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {row.status === 'suggested' && matched !== null && (
            <>
              <Link
                to="/$slug/meetings/$id"
                params={{ slug, id: matched.meetingId }}
                aria-label={t('openMatchedOf', { title: labelTitle })}
                className="inline-flex min-h-11 min-w-11 items-center rounded px-2 text-xs font-medium text-link underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 md:min-h-6 md:min-w-0 md:px-0"
                data-testid="meeting-recording-matched-link"
              >
                {t('openMatched')}
              </Link>
              {quiet(t('dismiss'), t('dismissOf', { title: labelTitle }))}
            </>
          )}
          {row.status === 'suggested' && matched === null && block === null && (
            <>
              {taken ? (
                <span className="text-xs text-muted-foreground" role="status" data-testid="meeting-recording-pair-taken">
                  {t('pairTaken')}
                </span>
              ) : canImport && needsPick && !row.picked ? (
                pickButton(t('pick'))
              ) : canImport ? (
                <>
                  {needsPick && pickButton(t('pickAgain'))}
                  <Button
                    type="button"
                    size="sm"
                    className="max-md:min-h-11 max-md:min-w-11"
                    disabled={rowBusy !== null}
                    aria-label={t('importOf', { title: labelTitle })}
                    data-testid="meeting-recording-import"
                    onClick={handleImportClick}
                  >
                    {t('import')}
                  </Button>
                </>
              ) : (
                <span className="text-xs text-muted-foreground" data-testid="meeting-recording-viewer">
                  {t('viewerOnly')}
                </span>
              )}
              {quiet(t('dismiss'), t('dismissOf', { title: labelTitle }))}
            </>
          )}
          {row.status === 'suggested' && matched === null && block !== null && (
            <>
              <span className="text-xs text-muted-foreground" data-testid="meeting-recording-blocked">
                {block === 'video_only' ? t('videoOnly') : block === 'transcript_only' ? t('transcriptOnly') : block === 'too_long' ? t('tooLong') : t('tooLarge')}
              </span>
              {quiet(t('dismiss'), t('dismissOf', { title: labelTitle }))}
            </>
          )}
          {row.status === 'importing' && (
            <span className="text-xs text-muted-foreground" role="status">
              {t('importing')}
            </span>
          )}
          {(row.status === 'staged' || row.status === 'claimed') && (
            <span className="text-xs text-muted-foreground" role="status">
              {t('processing')}
            </span>
          )}
          {row.status === 'imported' && row.meetingId && (
            <Link
              to="/$slug/meetings/$id"
              params={{ slug, id: row.meetingId }}
              aria-label={`${t('imported')} (${labelTitle})`}
              className={`rounded text-xs font-medium underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 max-md:min-w-11 ${PHONE_TARGET}`}
              data-testid="meeting-recording-open"
            >
              {t('imported')}
            </Link>
          )}
          {row.status === 'failed' && (
            <>
              {row.errorCode === 'connection_expired' && (
                <Link
                  to="/$slug/settings/security"
                  params={{ slug }}
                  hash="meeting-platforms"
                  aria-label={`${tp('settings.title')} (${labelTitle})`}
                  className={`rounded text-xs font-medium underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 max-md:min-w-11 ${PHONE_TARGET}`}
                  data-testid="meeting-recording-reconnect"
                >
                  {tp('settings.title')}
                </Link>
              )}
              {taken && (
                <span className="text-xs text-muted-foreground" role="status" data-testid="meeting-recording-pair-taken">
                  {t('pairTaken')}
                </span>
              )}
              {canImport && needsPick && (row.errorCode === 'pick_missing' || row.errorCode === 'pick_mismatch') && pickButton(t('pickAgain'))}
              {canImport && !taken && canRetry(row) && !(needsPick && (row.errorCode === 'pick_missing' || row.errorCode === 'pick_mismatch')) && (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="max-md:min-h-11 max-md:min-w-11"
                  disabled={rowBusy !== null}
                  aria-label={t('importOf', { title: labelTitle })}
                  data-testid="meeting-recording-retry"
                  onClick={handleImportClick}
                >
                  {t('retry')}
                </Button>
              )}
              {quiet(t('dismiss'), t('dismissOf', { title: labelTitle }))}
            </>
          )}
        </div>
      </div>
      {row.status === 'importing' && <p className="text-xs text-muted-foreground">{t('importingHint')}</p>}
      {row.status === 'staged' && <p className="text-xs text-muted-foreground">{t('stagedHint')}</p>}
      {row.status === 'failed' && (
        <p role="alert" className="text-xs text-destructive" data-testid="meeting-recording-error">
          {t('failed', { reason: tp(`errors.${errorKey(row.errorCode)}`) })}
        </p>
      )}
      {needsPick && row.status === 'suggested' && (
        <p className="text-xs text-subtle-foreground" role="status" aria-live="polite" data-testid="meeting-recording-pick-note">
          {row.picked ? t('pickedNote') : t('pickNote')}
        </p>
      )}
      {/* Always mounted, so a screen reader announces what fills it (a cancelled, refused or failed pick). The note above is mounted too and changes to "file chosen". */}
      <p className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="meeting-recording-pick-state">
        {pickNote !== null ? t(pickNote === 'cancelled' ? 'pickCancelled' : pickNote === 'failed' ? 'pickFailed' : 'pickDenied') : ''}
      </p>
      {pickError !== null && <ErrorText>{errorMessage(pickError)}</ErrorText>}
      {dismissError !== null && <ErrorText>{errorMessage(dismissError)}</ErrorText>}
    </li>
  );
}

function scheduleFocus(
  rafRef: RefObject<number | null>,
  mountedRef: RefObject<boolean>,
  orgEpochRef: RefObject<number>,
  ...ids: string[]
): void {
  if (typeof requestAnimationFrame !== 'function') return;
  if (rafRef.current !== null && typeof cancelAnimationFrame === 'function') {
    cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
  }
  const reqEpoch = orgEpochRef.current;
  rafRef.current = requestAnimationFrame(() => {
    rafRef.current = null;
    if (!mountedRef.current || orgEpochRef.current !== reqEpoch) return;
    if (typeof document === 'undefined') return;
    for (const id of ids) {
      const el = document.getElementById(id);
      if (el) {
        el.focus();
        return;
      }
    }
  });
}

function bucketChipLabel(t: ReturnType<typeof useTranslations<'meetings.platform.recordings'>>, bucket: RecordingBucket, count: number): string {
  const args = { count: String(count) };
  if (bucket === 'ready') return t('bucketReady', args);
  if (bucket === 'in_progress') return t('bucketInProgress', args);
  if (bucket === 'imported') return t('bucketImported', args);
  if (bucket === 'failed') return t('bucketFailed', args);
  return t('bucketBlocked', args);
}

export function PlatformRecordings({ slug }: { slug: string }) {
  const qc = useQueryClient();
  const baseId = useId();
  const titleId = `${baseId}-title`;
  const filterAllId = `${baseId}-filter-all`;
  const searchId = `${baseId}-search`;

  const t = useTranslations('meetings.platform.recordings');
  const tp = useTranslations('meetings.platform');
  const on = meetingsInstalled();
  const recordings = useMeetingPlatformRecordings(on);
  const connections = useQuery({ ...orpc.meetingPlatform.connections.queryOptions(), enabled: on });
  // A member demoted to viewer after connecting still sees their own list (the server lets a viewer read and dismiss), but the import itself is a meeting the viewer may not create: no "Nhập" until the role is known to allow it.
  const org = useQuery({ ...orpc.org.get.queryOptions(), enabled: on });
  const canImport = org.data !== undefined && org.data.role !== 'viewer';

  const [prevSlug, setPrevSlug] = useState(slug);
  const [target, setTarget] = useState<MeetingPlatformRecordingView | null>(null);
  const [importPending, setImportPending] = useState(false);
  const [bucketFilter, setBucketFilter] = useState<RecordingBucketFilter>('all');
  const [providerFilter, setProviderFilter] = useState<MeetingPlatformProvider | 'all'>('all');
  const [query, setQuery] = useState('');
  const [manualRefreshState, setManualRefreshState] = useState<{ epoch: number; pending: boolean; error: unknown }>({
    epoch: 0,
    pending: false,
    error: null,
  });

  const mountedRef = useRef(true);
  const orgEpochRef = useRef(0);
  const activeSlugRef = useRef(slug);
  const manualRefreshLockRef = useRef(false);
  const importInFlightRef = useRef(false);
  const pendingFocusRafRef = useRef<number | null>(null);

  const cancelPendingFocus = useCallback(() => {
    if (pendingFocusRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingFocusRafRef.current);
    }
    pendingFocusRafRef.current = null;
  }, []);

  const isEpochLive = (reqEpoch: number) => mountedRef.current && orgEpochRef.current === reqEpoch;

  const manualRefresh = useMutation({
    mutationFn: (_vars: { reqEpoch: number }) => orpc.meetingPlatform.refresh.call({}),
    onSuccess: async (_data, { reqEpoch }) => {
      if (!isEpochLive(reqEpoch)) return;
      toast(t('refreshed'), 'success');
      try {
        await refreshRecordings(qc);
      } catch {
        // Best-effort cache invalidation after manual refresh.
      }
    },
    onError: (err, { reqEpoch }) => {
      if (!isEpochLive(reqEpoch)) return;
      setManualRefreshState({ epoch: reqEpoch, pending: false, error: err });
    },
    onSettled: (_data, _err, { reqEpoch }) => {
      if (orgEpochRef.current === reqEpoch) {
        manualRefreshLockRef.current = false;
        if (mountedRef.current) {
          setManualRefreshState((prev) => (prev.epoch === reqEpoch ? { ...prev, pending: false } : prev));
        }
      }
    },
  });
  const { reset: resetManualRefresh } = manualRefresh;

  // Immediately clear org-scoped modal, filter, query, and refresh state on slug switch so no frame leaks across orgs.
  if (slug !== prevSlug) {
    setPrevSlug(slug);
    setTarget(null);
    setImportPending(false);
    setBucketFilter('all');
    setProviderFilter('all');
    setQuery('');
    setManualRefreshState({ epoch: -1, pending: false, error: null });
  }

  useIsomorphicLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      orgEpochRef.current += 1;
      manualRefreshLockRef.current = false;
      importInFlightRef.current = false;
      cancelPendingFocus();
    };
  }, [cancelPendingFocus]);

  useIsomorphicLayoutEffect(() => {
    if (activeSlugRef.current === slug) return;
    activeSlugRef.current = slug;
    orgEpochRef.current += 1;
    manualRefreshLockRef.current = false;
    importInFlightRef.current = false;
    cancelPendingFocus();
  }, [slug, cancelPendingFocus]);

  const lastResetSlugRef = useRef(slug);
  useEffect(() => {
    if (lastResetSlugRef.current === slug) return;
    lastResetSlugRef.current = slug;
    resetManualRefresh();
  }, [slug, resetManualRefresh]);

  if (!on) return null;
  const rows = recordings.data ?? [];
  const connectionList = Array.isArray(connections.data) ? connections.data : [];
  const hasConnection = connectionList.length > 0;
  const hasActiveConnection = connectionList.some((c) => c.status === 'active');
  // Nothing connected and nothing listed: the card stays out of the way.
  if (!hasConnection && rows.length === 0 && !recordings.error) return null;
  const counts = recordingBucketCounts(rows);
  const providers = recordingProviders(rows);
  const shownProviders: MeetingPlatformProvider[] =
    providerFilter !== 'all' && !providers.includes(providerFilter) ? [...providers, providerFilter] : providers;
  const showProviders = shownProviders.length >= 2 || providerFilter !== 'all';
  const hasQuery = query.trim() !== '';
  const showSearch = rows.length >= RECORDINGS_SEARCH_THRESHOLD || hasQuery;
  const filteredRows = filterPlatformRecordings(rows, { bucket: bucketFilter, provider: providerFilter, query });
  const resetFilters = () => {
    setBucketFilter('all');
    setProviderFilter('all');
    setQuery('');
    scheduleFocus(pendingFocusRafRef, mountedRef, orgEpochRef, searchId, filterAllId);
  };
  const handleManualRefresh = () => {
    if (manualRefreshLockRef.current || manualRefreshState.pending) return;
    const reqEpoch = orgEpochRef.current;
    manualRefreshLockRef.current = true;
    setManualRefreshState({ epoch: reqEpoch, pending: true, error: null });
    try {
      manualRefresh.mutate({ reqEpoch });
    } catch (err) {
      if (orgEpochRef.current === reqEpoch) {
        manualRefreshLockRef.current = false;
        if (mountedRef.current) {
          setManualRefreshState({ epoch: reqEpoch, pending: false, error: err });
        }
      }
    }
  };
  const manualRefreshPending = manualRefreshState.pending;
  const manualRefreshError = manualRefreshState.error;
  return (
    <section className="space-y-2" aria-labelledby={titleId} data-testid="meeting-recordings">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id={titleId} className="text-sm font-semibold">
          {t('title')}
        </h2>
        {hasActiveConnection && canImport && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11 max-md:min-w-11"
            loading={manualRefreshPending}
            disabled={manualRefreshPending}
            data-testid="meeting-recordings-refresh"
            onClick={handleManualRefresh}
          >
            {t('refresh')}
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t('hint')}</p>
      {manualRefreshError !== null && <ErrorText>{errorMessage(manualRefreshError)}</ErrorText>}
      {recordings.isPending && !recordings.error && (
        <div role="status" aria-busy="true" data-testid="meeting-recordings-loading" aria-label={t('loading')}>
          <RowsSkeleton rows={2} />
        </div>
      )}
      {recordings.error && <ErrorText>{errorMessage(recordings.error)}</ErrorText>}
      {recordings.data && rows.length === 0 && (
        <p className="text-sm text-muted-foreground" data-testid="meeting-recordings-empty">
          {t('none')}
        </p>
      )}
      {rows.length > 0 && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('filterStatusLabel')} data-testid="meeting-recordings-filters">
            <Button
              id={filterAllId}
              type="button"
              size="sm"
              variant={bucketFilter === 'all' ? 'secondary' : 'outline'}
              aria-pressed={bucketFilter === 'all'}
              className="max-md:min-h-11 max-md:min-w-11"
              data-testid="meeting-recordings-filter-all"
              onClick={() => setBucketFilter('all')}
            >
              {t('filterAll', { count: String(rows.length) })}
            </Button>
            {RECORDING_BUCKETS.filter((bucket) => counts[bucket] > 0 || bucketFilter === bucket).map((bucket) => (
              <Button
                key={bucket}
                type="button"
                size="sm"
                variant={bucketFilter === bucket ? 'secondary' : 'outline'}
                aria-pressed={bucketFilter === bucket}
                className="max-md:min-h-11 max-md:min-w-11"
                data-testid={`meeting-recordings-filter-${bucket}`}
                onClick={() => setBucketFilter(bucket)}
              >
                {bucketChipLabel(t, bucket, counts[bucket])}
              </Button>
            ))}
          </div>
          {(showProviders || showSearch) && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              {showProviders && (
                <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('filterProviderLabel')} data-testid="meeting-recordings-provider-filters">
                  <Button
                    type="button"
                    size="sm"
                    variant={providerFilter === 'all' ? 'secondary' : 'outline'}
                    aria-pressed={providerFilter === 'all'}
                    className="max-md:min-h-11 max-md:min-w-11"
                    data-testid="meeting-recordings-provider-all"
                    onClick={() => setProviderFilter('all')}
                  >
                    {t('filterAllProviders')}
                  </Button>
                  {shownProviders.map((provider) => (
                    <Button
                      key={provider}
                      type="button"
                      size="sm"
                      variant={providerFilter === provider ? 'secondary' : 'outline'}
                      aria-pressed={providerFilter === provider}
                      className="max-md:min-h-11 max-md:min-w-11"
                      data-testid={`meeting-recordings-provider-${provider}`}
                      onClick={() => setProviderFilter(provider)}
                    >
                      {tp(`provider.${provider}`)}
                    </Button>
                  ))}
                </div>
              )}
              {showSearch && (
                <div className="flex flex-wrap items-center gap-2">
                  <label htmlFor={searchId} className="sr-only">
                    {t('searchLabel')}
                  </label>
                  <Input
                    id={searchId}
                    type="search"
                    className="w-56 max-w-full max-md:min-h-11"
                    placeholder={t('searchPlaceholder')}
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    data-testid="meeting-recordings-search"
                  />
                  {hasQuery && (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="max-md:min-h-11 max-md:min-w-11"
                      data-testid="meeting-recordings-search-clear"
                      onClick={() => {
                        setQuery('');
                        scheduleFocus(pendingFocusRafRef, mountedRef, orgEpochRef, searchId, filterAllId);
                      }}
                    >
                      {t('clearSearch')}
                    </Button>
                  )}
                </div>
              )}
            </div>
          )}
          {filteredRows.length === 0 ? (
            <div
              className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card p-3 text-xs text-muted-foreground"
              data-testid="meeting-recordings-filter-empty"
            >
              <span>{t('filterEmpty')}</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11 max-md:min-w-11"
                data-testid="meeting-recordings-filter-reset"
                onClick={resetFilters}
              >
                {t('filterReset')}
              </Button>
            </div>
          ) : (
            <ul className="divide-y rounded-lg border border-border bg-card">
              {filteredRows.map((row) => (
                <RecordingRow
                  key={`${slug}:${row.id}`}
                  row={row}
                  slug={slug}
                  canImport={canImport}
                  taken={pairTaken(rows, row)}
                  orgEpochRef={orgEpochRef}
                  mountedRef={mountedRef}
                  onImport={(nextRow) => {
                    if (!importInFlightRef.current) setTarget(nextRow);
                  }}
                />
              ))}
            </ul>
          )}
        </div>
      )}
      <ImportDialog
        slug={slug}
        recording={target}
        pending={importPending}
        inFlightRef={importInFlightRef}
        orgEpochRef={orgEpochRef}
        mountedRef={mountedRef}
        onPendingChange={setImportPending}
        onClose={() => {
          setTarget(null);
          setImportPending(false);
        }}
      />
    </section>
  );
}
