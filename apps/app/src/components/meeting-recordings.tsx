// SPDX-License-Identifier: AGPL-3.0-only
// "Bản ghi có sẵn trên nền tảng" on the Meetings tab (meetings integrations C1, #3173): the recordings the member's meeting platforms finished, each with what it offers and what can be done
// with it by its state, and the "Nhập" dialog. Importing is a person's click with one consent tick (the platform showed its own recording notice); Ludy copies only the audio, never deletes the
// platform's copy and transcribes the audio itself. The core works with AI off, and Ludy never joins or records a call. The list is the member's alone (the server's row security).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  MEETING_SUMMARY_TEMPLATES,
  importConsentMethodsFor,
  importConsentNoticeVersionFor,
  meetingPlatformNeedsPick,
  type BuiltInSummaryTemplate,
  type ImportConsentMethod,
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
import { errorMessage, orpc, queryClient } from '../lib/api.ts';
import { getConfig } from '../lib/auth.ts';
import { pickDriveFile } from '../lib/google-picker.ts';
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

// The member's recordings, read again every 5 seconds while one is being downloaded, received or sealed and every minute otherwise. react-query does not poll in a hidden tab, so a tab nobody
// looks at asks nothing. The card and the claim of the copied audio share this one query.
export function useMeetingPlatformRecordings(enabled: boolean) {
  return useQuery({ ...orpc.meetingPlatform.recordings.queryOptions(), enabled, refetchInterval: (query) => pollMs(query.state.data) });
}

const refreshRecordings = () => Promise.all([queryClient.invalidateQueries({ queryKey: orpc.meetingPlatform.recordings.key() }), queryClient.invalidateQueries({ queryKey: orpc.meetings.list.key() })]);

// The body of the import dialog: the title, the language, who reads it, the minutes template, the notice of the active language and the one consent tick the submit waits for.
export function ImportForm({ recording, onDone, onCancel }: { recording: MeetingPlatformRecordingView; onDone: () => void; onCancel: () => void }) {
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
  const [title, setTitle] = useState(recording.title);
  const [language, setLanguage] = useState<MeetingLanguage>('vi');
  const [visibility, setVisibility] = useState<MeetingVisibility>('attendees');
  const [template, setTemplate] = useState<BuiltInSummaryTemplate>('general');
  const [consentMethod, setConsentMethod] = useState<ImportConsentMethod | ''>('');
  const [ticked, setTicked] = useState(false);
  const prevStrictRef = useRef(strict);
  useEffect(() => {
    const enteringStrict = !prevStrictRef.current && strict;
    prevStrictRef.current = strict;
    if (strict && (enteringStrict || consentMethod === 'platform_notice')) {
      setConsentMethod('');
      setTicked(false);
    }
  }, [strict, consentMethod]);
  const effectiveConsentMethod: ImportConsentMethod | '' = strict
    ? (consentMethod === 'platform_notice' ? '' : consentMethod)
    : 'platform_notice';
  const start = useMutation({
    mutationFn: () =>
      orpc.meetings.importStart.call({
        recordingId: recording.id,
        title: title.trim(),
        language,
        visibility,
        summaryTemplate: template,
        consentMethod: effectiveConsentMethod as ImportConsentMethod,
        consentNoticeVersion: importConsentNoticeVersionFor(effectiveConsentMethod as ImportConsentMethod),
        consentConfirmed: true,
      }),
    onSuccess: async () => {
      toast(t('started'), 'success');
      await refreshRecordings();
      onDone();
    },
    onError: (err) => {
      if (isConsentMethodNotAllowed(err)) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.consentPolicy.key() });
      }
    },
  });
  const can = canSubmitImport({ consentMethod: effectiveConsentMethod, consentTicked: strict ? ticked : true, title, policy, pending: start.isPending });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (can) start.mutate();
  };
  // A strict org refuses `platform_notice` (CONSENT_METHOD_NOT_ALLOWED); show the dialog's own strict-policy guidance.
  const refused = isConsentMethodNotAllowed(start.error);
  // The text shown is the one of the chosen method, and its version is what the server records (#5824); before a strict org's member chooses, the written text is shown (the platform's is not accepted there).
  const notice = importNoticeFor(effectiveConsentMethod === '' ? 'in_invite' : effectiveConsentMethod).text[noticeLanguageFor(locale)];
  return (
    <form onSubmit={submit} className="space-y-4" data-testid="meeting-import-form">
      <div className="space-y-1">
        <Label htmlFor="import-title">{t('titleLabel')}</Label>
        <Input id="import-title" className="max-md:min-h-11" value={title} maxLength={200} required onChange={(e) => setTitle(e.target.value)} />
      </div>
      <div className="grid grid-cols-2 gap-4">
        <div className="space-y-1">
          <Label htmlFor="import-lang">{tm('form.language')}</Label>
          <NativeSelect id="import-lang" className="max-md:min-h-11" value={language} onChange={(e) => setLanguage(e.target.value as MeetingLanguage)}>
            <NativeSelectOption value="vi">{tm('form.langVi')}</NativeSelectOption>
            <NativeSelectOption value="en">{tm('form.langEn')}</NativeSelectOption>
          </NativeSelect>
        </div>
        <div className="space-y-1">
          <Label htmlFor="import-vis">{tm('form.visibility')}</Label>
          <NativeSelect id="import-vis" className="max-md:min-h-11" value={visibility} onChange={(e) => setVisibility(e.target.value as MeetingVisibility)}>
            <NativeSelectOption value="attendees">{tm('form.visibilityAttendees')}</NativeSelectOption>
            <NativeSelectOption value="org">{tm('form.visibilityOrg')}</NativeSelectOption>
          </NativeSelect>
        </div>
      </div>
      <div className="space-y-1">
        <Label htmlFor="import-template">{tm('templates.label')}</Label>
        <NativeSelect id="import-template" className="max-md:min-h-11" value={template} onChange={(e) => setTemplate(e.target.value as BuiltInSummaryTemplate)}>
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
            <Label htmlFor="import-consent-method" className="text-xs">
              {tm('form.consentMethod')}
            </Label>
            <NativeSelect
              id="import-consent-method"
              className="w-full max-md:min-h-11"
              value={effectiveConsentMethod}
              onChange={(e) => {
                setConsentMethod(e.target.value as ImportConsentMethod);
                setTicked(false);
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
            <p className="text-xs text-muted-foreground" data-testid="meeting-import-strict">
              {t('strict')}
            </p>
          </div>
          <div className="flex max-md:min-h-11 items-start gap-2 pt-1">
            <Checkbox id="import-consent" checked={ticked} onCheckedChange={(c) => setTicked(Boolean(c))} />
            <Label htmlFor="import-consent" className="cursor-pointer max-md:min-h-11 text-xs font-medium leading-snug text-foreground">
              {t('consentWritten')}
            </Label>
          </div>
        </div>
      )}
      {start.error && <ErrorText>{refused ? t('strict') : errorMessage(start.error)}</ErrorText>}
      <DialogFooter>
        <Button type="button" variant="outline" className="max-md:min-h-11 max-md:min-w-11" disabled={start.isPending} onClick={onCancel}>
          {t('cancel')}
        </Button>
        <Button type="submit" className="max-md:min-h-11 max-md:min-w-11" disabled={!can} loading={start.isPending} data-testid="meeting-import-submit">
          {t('submit')}
        </Button>
      </DialogFooter>
    </form>
  );
}

function ImportDialog({ recording, onClose }: { recording: MeetingPlatformRecordingView | null; onClose: () => void }) {
  const t = useTranslations('meetings.platform.dialog');
  return (
    <Dialog open={recording !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{recording && isTranscriptImport(recording) ? t('descTranscript') : t('desc')}</DialogDescription>
        </DialogHeader>
        {recording && <ImportForm key={recording.id} recording={recording} onDone={onClose} onCancel={onClose} />}
      </DialogContent>
    </Dialog>
  );
}

function offers(row: MeetingPlatformRecordingView, words: { audio: string; video: string; transcript: string; nothing: string }): string {
  const items = [row.hasAudio && words.audio, row.hasVideo && words.video, row.hasTranscript && words.transcript].filter((x): x is string => typeof x === 'string');
  return items.length > 0 ? items.join(', ') : words.nothing;
}

function RecordingRow({ row, slug, canImport, taken, onImport }: { row: MeetingPlatformRecordingView; slug: string; canImport: boolean; taken: boolean; onImport: (row: MeetingPlatformRecordingView) => void }) {
  const t = useTranslations('meetings.platform.recordings');
  const tp = useTranslations('meetings.platform');
  const f = useFormat();
  // A failed try may have left an empty meeting in the member's list: it is removed after the dismissal, by the same rule as a retry (own, never edited, holding nothing). The clean-up is best effort,
  // so a failure of it never undoes the dismissal; the meeting list is read again either way.
  const dismiss = useMutation({
    mutationFn: async () => {
      const done = await orpc.meetingPlatform.dismiss.call({ recordingId: row.id });
      // Only a failed try can have made a meeting: dismissing a plain suggestion has nothing to clean.
      if (row.status === 'failed') await orpc.meetings.importDiscardEmpty.call({ recordingId: row.id }).catch(() => undefined);
      return done;
    },
    onSuccess: () => refreshRecordings(),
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
  const [pickNote, setPickNote] = useState<'cancelled' | 'denied' | 'failed' | null>(null);
  const pick = useMutation({
    mutationFn: async () => {
      const result = await pickDriveFile(picker as NonNullable<typeof picker>);
      if (result.status === 'picked') await orpc.meetingPlatform.pick.call({ recordingId: row.id, fileId: result.fileId });
      return result;
    },
    onSuccess: (result) => {
      setPickNote(result.status === 'picked' ? null : result.status);
      if (result.status === 'picked') {
        refocus.current = true;
        refreshRecordings();
      }
    },
  });
  const pickButton = (label: string) => (
    <Button type="button" size="sm" variant="outline" className="max-md:min-h-11 max-md:min-w-11" loading={pick.isPending} aria-label={t('pickOf', { title })} data-testid="meeting-recording-pick" onClick={() => pick.mutate()}>
      {label}
    </Button>
  );
  const title = row.title === '' ? t('untitled') : row.title;
  // A meeting can be offered twice (its video and its transcript, which import differently): the buttons' names say which row they are, so a screen reader does not hear two identical ones.
  const labelTitle = isTranscriptImport(row) ? `${title} (${t('offerTranscript')})` : title;
  const matched = matchedSuggestion(row);
  const block = importBlock(row);
  const length = row.lengthSeconds === null ? null : lengthParts(row.lengthSeconds);
  const lengthText = length === null ? null : length.hours > 0 ? t('lengthHours', length) : length.minutes > 0 ? t('lengthMinutes', { minutes: length.minutes }) : t('lengthShort');
  const quiet = (label: string, of: string) => (
    <Button type="button" size="sm" variant="ghost" className="max-md:min-h-11 max-md:min-w-11" disabled={dismiss.isPending} aria-label={of} onClick={() => dismiss.mutate()}>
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
          <p className="text-xs text-muted-foreground">
            {[f.dateTime(row.startedAt), lengthText, row.sizeBytes === null ? null : formatBytes(row.sizeBytes, f.number)].filter((x) => x !== null).join(' · ')}
          </p>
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
                  <Button type="button" size="sm" className="max-md:min-h-11 max-md:min-w-11" aria-label={t('importOf', { title: labelTitle })} data-testid="meeting-recording-import" onClick={() => onImport(row)}>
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
            <Link to="/$slug/meetings/$id" params={{ slug, id: row.meetingId }} className={`text-xs font-medium underline ${PHONE_TARGET}`} data-testid="meeting-recording-open">
              {t('imported')}
            </Link>
          )}
          {row.status === 'failed' && (
            <>
              {row.errorCode === 'connection_expired' && (
                <Link to="/$slug/settings/security" params={{ slug }} hash="meeting-platforms" className={`text-xs font-medium underline ${PHONE_TARGET}`}>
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
                <Button type="button" size="sm" variant="outline" className="max-md:min-h-11 max-md:min-w-11" aria-label={t('importOf', { title: labelTitle })} data-testid="meeting-recording-retry" onClick={() => onImport(row)}>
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
        <p className="text-xs text-destructive" data-testid="meeting-recording-error">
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
      {pick.error && <ErrorText>{errorMessage(pick.error)}</ErrorText>}
      {dismiss.error && <ErrorText>{errorMessage(dismiss.error)}</ErrorText>}
    </li>
  );
}

function focusLater(...ids: string[]): void {
  requestAnimationFrame(() => {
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
  const t = useTranslations('meetings.platform.recordings');
  const tp = useTranslations('meetings.platform');
  const on = meetingsInstalled();
  const recordings = useMeetingPlatformRecordings(on);
  const connections = useQuery({ ...orpc.meetingPlatform.connections.queryOptions(), enabled: on });
  // A member demoted to viewer after connecting still sees their own list (the server lets a viewer read and dismiss), but the import itself is a meeting the viewer may not create: no "Nhập" until the role is known to allow it.
  const org = useQuery({ ...orpc.org.get.queryOptions(), enabled: on });
  const canImport = org.data !== undefined && org.data.role !== 'viewer';
  const [target, setTarget] = useState<MeetingPlatformRecordingView | null>(null);
  const [bucketFilter, setBucketFilter] = useState<RecordingBucketFilter>('all');
  const [providerFilter, setProviderFilter] = useState<MeetingPlatformProvider | 'all'>('all');
  const [query, setQuery] = useState('');
  const manualRefresh = useMutation({
    mutationFn: () => orpc.meetingPlatform.refresh.call({}),
    onSuccess: async () => {
      toast(t('refreshed'), 'success');
      await refreshRecordings();
    },
  });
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
    focusLater('meeting-recordings-search', 'meeting-recordings-filter-all');
  };
  return (
    <section className="space-y-2" aria-labelledby="meeting-recordings-title" data-testid="meeting-recordings">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="meeting-recordings-title" className="text-sm font-semibold">
          {t('title')}
        </h2>
        {hasActiveConnection && canImport && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="max-md:min-h-11 max-md:min-w-11"
            loading={manualRefresh.isPending}
            disabled={manualRefresh.isPending}
            data-testid="meeting-recordings-refresh"
            onClick={() => manualRefresh.mutate()}
          >
            {t('refresh')}
          </Button>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t('hint')}</p>
      {manualRefresh.error && <ErrorText>{errorMessage(manualRefresh.error)}</ErrorText>}
      {recordings.isPending && !recordings.error && (
        <div data-testid="meeting-recordings-loading" aria-label={t('loading')}>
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
              id="meeting-recordings-filter-all"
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
                  <label htmlFor="meeting-recordings-search" className="sr-only">
                    {t('searchLabel')}
                  </label>
                  <Input
                    id="meeting-recordings-search"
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
                        focusLater('meeting-recordings-search', 'meeting-recordings-filter-all');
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
                <RecordingRow key={row.id} row={row} slug={slug} canImport={canImport} taken={pairTaken(rows, row)} onImport={setTarget} />
              ))}
            </ul>
          )}
        </div>
      )}
      <ImportDialog recording={target} onClose={() => setTarget(null)} />
    </section>
  );
}
