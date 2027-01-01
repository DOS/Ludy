// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useRouter } from '@tanstack/react-router';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  MEETING_AUDIO_RETENTION_CHOICES,
  MEETING_TEXT_RETENTION_CHOICES,
  MEETING_VIDEO_RETENTION_CHOICES,
  getSampleMeetingData,
  type LiveConsentMethod,
  type MeetingLanguage,
  type MeetingListItem,
  type MeetingSettings,
  type MeetingVisibility,
} from '@ludy/kernel-contract';
import { RECORDING_NOTICE } from '@ludy/meeting-recorder';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { FilterBar } from '@ludy/ui/components/filter-bar';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Menu, MenuChevron, MenuContent, MenuItem, MenuTrigger } from '@ludy/ui/components/menu';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@ludy/ui/components/popover';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { TableCell, TableRow } from '@ludy/ui/components/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { FormPanel } from '../components/form-panel.tsx';
import { DataTable, Empty, ErrorText, ListSkeleton, LoadError, PageHeader } from '../components/ui.tsx';
import { MeetingDecisions } from '../components/meeting-decisions.tsx';
import { EMPTY_OPEN_ACTIONS_FILTERS, MeetingOpenActions, openActionsInput } from '../components/meeting-open-actions.tsx';
import { MeetingSearch } from '../components/meeting-search.tsx';
import { MeetingAsk } from '../components/meeting-ask.tsx';
import { MeetingCustomerVoice } from '../components/meeting-customer-voice.tsx';
import { MeetingDigest } from '../components/meeting-digest.tsx';
import { MeetingLoad } from '../components/meeting-load.tsx';
import { TrackersWeek } from '../components/meeting-trackers.tsx';
import { TodayAgenda, UpcomingAgenda } from '../components/meeting-agenda.tsx';
import { SummaryMailSetting } from '../components/summary-mail-setting.tsx';
import { ImportAutoClaim } from '../components/meeting-import-claim.tsx';
import {
  MeetingContextPickers,
  meetingContextPayload,
  useMeetingContextData,
  type MeetingContextValue,
} from '../components/meeting-context-pickers.tsx';
import { meetingsInstalled } from '../components/linked-meetings.tsx';
import { PlatformRecordings } from '../components/meeting-recordings.tsx';
import { ConsentPolicyCard, useConsentPolicy } from '../components/consent-policy.tsx';
import { GlossaryCard } from '../components/glossary-card.tsx';
import { MinutesEsignCard } from '../components/minutes-esign.tsx';
import { MinutesLinkSwitchCard } from '../components/minutes-link.tsx';
import { MinutesTemplatesCard } from '../components/minutes-templates.tsx';
import { HrMinutesAttachSwitchCard } from '../components/hr-minutes-attach-switch.tsx';
import { MeetingHookCard } from '../components/meeting-hook.tsx';
import { MinutesChannelsCard } from '../components/meeting-chat.tsx';
import { MeetingsHubQuickActionsBar, type HubDialogMode } from '../components/meetings-hub-actions.tsx';
import { MeetingsNextBanner } from '../components/meetings-next-banner.tsx';
import { MeetingCompilationExportDialog, type MeetingCompilationScope } from '../components/meeting-compilation-export-dialog.tsx';
import { MeetingsFilterGroupPopover } from '../components/meetings-filter-group-popover.tsx';
import { DesktopNotetakerBar } from '../components/desktop-notetaker-controls.tsx';
import { MeetingMediaDropzone } from '../components/meeting-media-dropzone.tsx';
import { RecordingNotice } from '../components/recording-notice.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { errorMessage, extractMeetingTranscriptDocx, orpc, queryClient, uploadMeetingMedia } from '../lib/api.ts';
import { isMediaAlreadyRecorded, isMeetingUploadAborted, type MeetingMediaValidationError, type MeetingUploadProgress } from '../lib/meeting-upload.ts';
import {
  applySavedViewFilters,
  buildFilteredReelSelection,
  buildMeetingHubViewsStorageKey,
  computeSmartChipCounts,
  deleteMeetingHubSavedView,
  filterMeetingsBySmartChip,
  getMeetingHubViewsCopy,
  groupMeetingsForHub,
  readMeetingHubSavedViews,
  saveMeetingHubView,
  snapshotMeetingFilterForSavedView,
  subscribeMeetingHubViewsSignOut,
  type DeleteMeetingHubViewResult,
  type FilteredReelSelection,
  type MeetingHubGroupBy,
  type MeetingHubSavedView,
  type MeetingSmartChip,
  type SaveMeetingHubViewResult,
} from '../lib/meeting-hub-views.ts';
import { COMPILATION_EXPORT_COPY } from '../lib/meeting-compilation-export.ts';
import { formatQuickMeetingTitle, QUICK_TITLE_MAX_CHARS, resolveQuickTitleLocale } from '../lib/meeting-quick-title.ts';
import { getMeetingReelCopy } from '../lib/meeting-reel.ts';
import { getTeamInsightsCopy } from '../lib/meeting-team-insights.ts';
import { isConsentMethodNotAllowed } from '../lib/meeting-record-workbench.ts';
import {
  checkDocxTranscriptSize,
  needsServerTranscriptExtract,
  parseExtractedTranscriptText,
  readTranscriptFile,
  titleFromFileName,
  transcriptExtractProblemOf,
  unsupportedDocumentProblem,
  type PickedTranscriptFile,
  type TranscriptFileProblem,
} from '../lib/transcript-file.ts';
import {
  EMPTY_MEETING_FILTER,
  clearOrgScopedMeetingFilters,
  countActiveMeetingFilters,
  entityChoicesOf,
  filterAndSortMeetings,
  formatMeetingDuration,
  hasActiveMeetingFilter,
  isMeetingsTab,
  labelChoicesOf,
  labelsByMeetingOf,
  parseMeetingsFilterUrl,
  parseMeetingsTab,
  sliceMeetingRowBadges,
  syncMeetingsFilterUrl,
  syncMeetingsTabUrl,
  type MeetingListFilter,
  type MeetingSort,
  type MeetingsTab,
} from '../lib/meetings-list.ts';
import '../styles/meetings-ux.css';
import { getCacheEpoch } from '../lib/cache-epoch.ts';
import { isImeComposing } from '../lib/ime.ts';
import { vietnamDayForMs } from '../lib/meeting-prep-copy.ts';
import {
  createHoverPrefetchScheduler,
  defaultMeetingGetInput,
  normalizeMeetingId,
  prefetchMeeting,
  scheduleIdleMeetingWarm,
  selectIdleWarmMeetingIds,
  type HoverPrefetchScheduler,
} from '../lib/meetings-prefetch.ts';
import { captureCurrentOrg } from '../lib/project-optimistic.ts';
import { isSaveDataEnabled } from '../lib/route-prefetch.ts';
import { toast } from '../lib/toast.ts';
import { useDocumentVisible } from '../lib/use-document-visible.ts';
import { startSafeViewTransition } from '../lib/view-transition.ts';

const STATUS_VARIANTS: Record<string, 'success' | 'secondary' | 'outline' | 'destructive'> = {
  ready: 'success',
  completed: 'success',
  processing: 'secondary',
  error: 'destructive',
};

const EDITABLE_SHORTCUT_GUARD_SELECTOR =
  'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], [role="searchbox"], [role="spinbutton"]';
const OVERLAY_SHORTCUT_GUARD_SELECTOR =
  'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="popover-content"], [data-slot="sheet-content"], [data-slot="dropdown-menu-content"], [data-slot="select-content"]';

function isHiddenOrClosedOverlay(node: Element): boolean {
  return (
    node.hasAttribute('hidden') ||
    node.getAttribute('aria-hidden') === 'true' ||
    node.getAttribute('data-state') === 'closed' ||
    node.hasAttribute('data-closed') ||
    node.closest('[hidden], [inert]') !== null
  );
}

function hasVisibleOpenOverlay(): boolean {
  if (typeof document === 'undefined') return false;
  const root = typeof document.querySelectorAll === 'function' ? document : document.body;
  if (!root || typeof root.querySelectorAll !== 'function') return false;
  for (const node of root.querySelectorAll(OVERLAY_SHORTCUT_GUARD_SELECTOR)) {
    if (!isHiddenOrClosedOverlay(node)) return true;
  }
  return false;
}

function isEditableOrInOverlay(el: Element | null): boolean {
  if (!el) return false;
  if ('isContentEditable' in el && (el as HTMLElement).isContentEditable === true) return true;
  return el.closest(`${EDITABLE_SHORTCUT_GUARD_SELECTOR}, ${OVERLAY_SHORTCUT_GUARD_SELECTOR}`) !== null;
}

type UtilityTool = 'digest' | 'customerVoice' | 'ask' | 'search' | 'load' | 'trackers';

/** Resolves an optional initial utility tool deep-link (`?tool=digest` or `?tool=ask`) on arrival. */
export function parseMeetingsTool(search: string | null | undefined): UtilityTool | null {
  if (!search) return null;
  try {
    const tool = new URLSearchParams(search).get('tool');
    return tool === 'digest' || tool === 'ask' ? tool : null;
  } catch {
    return null;
  }
}

function clearAskToolUrl(): void {
  if (typeof window === 'undefined' || !window.location || typeof window.history?.replaceState !== 'function') return;
  try {
    const params = new URLSearchParams(window.location.search ?? '');
    if (params.get('tool') !== 'ask') return;
    params.delete('tool');
    const query = params.toString();
    const next = `${window.location.pathname}${query ? `?${query}` : ''}${window.location.hash ?? ''}`;
    window.history.replaceState(window.history.state ?? null, '', next);
  } catch {
    // Ignore history API restrictions in sandboxed environments.
  }
}

/** Updates overflow-aware start/end edge fade attributes on the horizontal Meetings tablist. */
export function updateTabListFade(list: HTMLElement | null): void {
  if (!list) return;
  const maxScroll = Math.max(0, list.scrollWidth - list.clientWidth);
  let fadeStart = false;
  let fadeEnd = false;
  if (maxScroll > 1) {
    const computed = typeof getComputedStyle === 'function' ? getComputedStyle(list) : null;
    const isRtl = computed?.direction === 'rtl';
    const offset = isRtl ? Math.max(0, -list.scrollLeft) : Math.max(0, list.scrollLeft);
    fadeStart = offset > 1;
    fadeEnd = maxScroll - offset > 1;
  }
  const startVal = fadeStart ? 'true' : 'false';
  const endVal = fadeEnd ? 'true' : 'false';
  if (list.getAttribute('data-fade-start') !== startVal) list.setAttribute('data-fade-start', startVal);
  if (list.getAttribute('data-fade-end') !== endVal) list.setAttribute('data-fade-end', endVal);
}

// The org's three retention periods (ADR-0047 point 7, plan section 9). Everyone who reads meetings sees them; an owner or admin changes them. A change
// applies to meetings recorded afterwards. The AI coworker has no part here: the periods are the org's own, and the core works with AI off.
export function RetentionSettingsCard() {
  const t = useTranslations('meetings.settings');
  const settingsQuery = useQuery(orpc.meetings.settings.get.queryOptions({ input: {} }));
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const canEdit = orgQuery.data?.role === 'owner' || orgQuery.data?.role === 'admin';
  const [draft, setDraft] = useState<MeetingSettings | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // A synchronous lock: two clicks in the same frame both see `saving === false`, so the state alone would send the write twice.
  const savingRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const current = draft ?? settingsQuery.data ?? null;

  const change = (patch: Partial<MeetingSettings>) => {
    if (!current) return;
    const next = { ...current, ...patch };
    // A kept video is never longer than the audio (a choice of "right after the transcript" counts as 7 days).
    if (next.videoRetentionDays > Math.max(next.audioRetentionDays, 7)) next.videoRetentionDays = 7;
    setDraft(next);
  };

  const save = async () => {
    if (!draft || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      await orpc.meetings.settings.set.call(draft);
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.settings.key() });
      if (!mountedRef.current) return;
      setDraft(null);
      toast(t('saved'), 'success');
    } catch (err) {
      if (mountedRef.current) setError(errorMessage(err));
    } finally {
      savingRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  if (settingsQuery.isPending || !current) return null;
  const audioLabel = (n: number) => (n === 0 ? t('audioChoice.0') : n === 7 ? t('audioChoice.7') : n === 30 ? t('audioChoice.30') : t('audioChoice.90'));
  const videoLabel = (n: number) => (n === 7 ? t('videoChoice.7') : t('videoChoice.30'));
  const textLabel = (n: number) => (n === 0 ? t('textChoice.0') : n === 90 ? t('textChoice.90') : n === 365 ? t('textChoice.365') : t('textChoice.730'));
  return (
    <Card>
      <CardHeader>
        <CardTitle role="heading" aria-level={2}>{t('title')}</CardTitle>
        <CardDescription>{t('hint')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-3">
          <div className="flex min-w-0 flex-col justify-between gap-1.5">
            <Label htmlFor="retention-audio">{t('audio')}</Label>
            <NativeSelect id="retention-audio" className="w-full" disabled={!canEdit} value={String(current.audioRetentionDays)} onChange={(e) => change({ audioRetentionDays: Number(e.target.value) as MeetingSettings['audioRetentionDays'] })}>
              {MEETING_AUDIO_RETENTION_CHOICES.map((n) => (
                <NativeSelectOption key={n} value={String(n)}>
                  {audioLabel(n)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="flex min-w-0 flex-col justify-between gap-1.5">
            <Label htmlFor="retention-video">{t('video')}</Label>
            <NativeSelect id="retention-video" className="w-full" disabled={!canEdit} value={String(current.videoRetentionDays)} onChange={(e) => change({ videoRetentionDays: Number(e.target.value) as MeetingSettings['videoRetentionDays'] })}>
              {MEETING_VIDEO_RETENTION_CHOICES.filter((n) => n <= Math.max(current.audioRetentionDays, 7)).map((n) => (
                <NativeSelectOption key={n} value={String(n)}>
                  {videoLabel(n)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
          <div className="flex min-w-0 flex-col justify-between gap-1.5">
            <Label htmlFor="retention-text">{t('text')}</Label>
            <NativeSelect id="retention-text" className="w-full" disabled={!canEdit} value={String(current.textRetentionDays)} onChange={(e) => change({ textRetentionDays: Number(e.target.value) as MeetingSettings['textRetentionDays'] })}>
              {MEETING_TEXT_RETENTION_CHOICES.map((n) => (
                <NativeSelectOption key={n} value={String(n)}>
                  {textLabel(n)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>
        {error ? <ErrorText>{error}</ErrorText> : null}
        {canEdit ? (
          <Button onClick={() => void save()} loading={saving} disabled={!draft || saving}>
            {t('save')}
          </Button>
        ) : (
          <p className="text-xs text-muted-foreground">{t('adminOnly')}</p>
        )}
      </CardContent>
    </Card>
  );
}

export function NewMeetingFormPanel({
  onClose,
  onCreated,
  orgSlug,
}: {
  onClose: () => void;
  onCreated: (meetingId: string) => void;
  orgSlug?: string | null | undefined;
}) {
  const t = useTranslations('meetings');
  const locale = resolveQuickTitleLocale(useLocale());
  const [title, setTitle] = useState('');
  const [language, setLanguage] = useState<MeetingLanguage>('vi');
  const [visibility, setVisibility] = useState<MeetingVisibility>('attendees');
  const [context, setContext] = useState<MeetingContextValue>({ projectId: '', partyId: '', dealId: '' });
  const [keepVideo, setKeepVideo] = useState(false);
  const [consentMethod, setConsentMethod] = useState<LiveConsentMethod | ''>('');
  const [consentAgreed, setConsentAgreed] = useState(false);
  // Default standard orgs submit in 1 click without a consent box (#9908); strict orgs require an explicit written method and confirmation (#3160).
  const consentPolicy = useConsentPolicy();
  const strictConsent = consentPolicy === 'strict';
  const prevStrictRef = useRef(strictConsent);
  useEffect(() => {
    const enteringStrict = !prevStrictRef.current && strictConsent;
    prevStrictRef.current = strictConsent;
    if (strictConsent && (enteringStrict || consentMethod === 'told_at_start')) {
      setConsentMethod('');
      if (enteringStrict) setConsentAgreed(false);
    }
  }, [strictConsent, consentMethod]);
  const effectiveConsentMethod: LiveConsentMethod | '' = strictConsent
    ? (consentMethod === 'told_at_start' ? '' : consentMethod)
    : 'told_at_start';
  const [audioFile, setAudioFile] = useState<File | null>(null);
  const [videoFile, setVideoFile] = useState<File | null>(null);
  // A transcript file the recorder already has (#6177): read and checked here with the contract's parser; the server parses the same text again. It replaces the recording: choosing one turns the media inputs off.
  const [transcriptFile, setTranscriptFile] = useState<PickedTranscriptFile | null>(null);
  const contextData = useMeetingContextData(context, transcriptFile === null);
  const [transcriptProblem, setTranscriptProblem] = useState<TranscriptFileProblem | null>(null);
  const [transcriptReading, setTranscriptReading] = useState(false);
  const [transcriptExtracting, setTranscriptExtracting] = useState(false);
  const transcriptPick = useRef(0);
  const transcriptAbort = useRef<AbortController | null>(null);
  const transcriptInputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const abortedFilesByKindRef = useRef<{ audio: Set<File>; video: Set<File> }>({ audio: new Set(), video: new Set() });
  const uploadProgressRef = useRef<{ kind: 'audio' | 'video'; progress: MeetingUploadProgress } | null>(null);
  const uploadSeqRef = useRef(0);
  const orgSlugRef = useRef(orgSlug);
  orgSlugRef.current = orgSlug;
  const [uploadProgress, setUploadProgress] = useState<{ kind: 'audio' | 'video'; progress: MeetingUploadProgress } | null>(null);
  const [uploadCancelledKind, setUploadCancelledKind] = useState<'audio' | 'video' | null>(null);
  const [uploadFailedKind, setUploadFailedKind] = useState<'audio' | 'video' | null>(null);
  const [audioValidationError, setAudioValidationError] = useState<MeetingMediaValidationError | null>(null);
  const [videoValidationError, setVideoValidationError] = useState<MeetingMediaValidationError | null>(null);
  const [mediaResetCount, setMediaResetCount] = useState(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      transcriptAbort.current?.abort();
    };
  }, []);
  const prevOrgSlugRef = useRef(orgSlug);
  useEffect(() => {
    if (prevOrgSlugRef.current === orgSlug) return;
    prevOrgSlugRef.current = orgSlug;
    uploadSeqRef.current += 1;
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    abortedFilesByKindRef.current = { audio: new Set(), video: new Set() };
    uploadProgressRef.current = null;
    submittingRef.current = false;
    createdIdRef.current = null;
    uploadedRef.current = new Set();
    transcriptAbort.current?.abort();
    transcriptAbort.current = null;
    setSubmitting(false);
    setUploadProgress(null);
    setUploadCancelledKind(null);
    setUploadFailedKind(null);
    setAudioValidationError(null);
    setVideoValidationError(null);
    setMeetingCreated(false);
    setUploadedKinds([]);
    setAudioFile(null);
    setVideoFile(null);
    setFormError(null);
    setContext({ projectId: '', partyId: '', dealId: '' });
  }, [orgSlug]);
  // One key per distinct transcript file picked in this open form: a double click, or a retry after a lost answer (even if re-picked), is the same request and makes one meeting.
  const transcriptKey = useRef(crypto.randomUUID());
  const transcriptKeysByContent = useRef(new Map<string, ReturnType<typeof crypto.randomUUID>>());
  const [submitting, setSubmitting] = useState(false);
  // A synchronous lock next to the state: a double click or Enter in the same frame sees the old `submitting` and would make two meetings.
  const submittingRef = useRef(false);
  const [formError, setFormError] = useState<string | null>(null);

  // A failed upload leaves the meeting created: a retry keeps it and sends only the media that has not gone yet.
  const createdIdRef = useRef<string | null>(null);
  const uploadedRef = useRef<Set<'audio' | 'video'>>(new Set());
  // The same facts as state, so the form can lock the meeting-level fields and the media already sent.
  const [meetingCreated, setMeetingCreated] = useState(false);
  const [uploadedKinds, setUploadedKinds] = useState<ReadonlyArray<'audio' | 'video'>>([]);

  const dirty =
    title.trim() !== '' ||
    language !== 'vi' ||
    visibility !== 'attendees' ||
    context.projectId !== '' ||
    context.partyId !== '' ||
    context.dealId !== '' ||
    keepVideo ||
    (strictConsent && (consentMethod !== '' || consentAgreed)) ||
    audioFile !== null ||
    videoFile !== null ||
    transcriptFile !== null;

  // Picking a recording replaces the transcript file: a refused or half-read transcript must not keep blocking the form once audio or video is chosen.
  const dropTranscriptForMedia = () => {
    transcriptPick.current += 1;
    transcriptAbort.current?.abort();
    transcriptAbort.current = null;
    setTranscriptFile(null);
    setTranscriptProblem(null);
    setTranscriptReading(false);
    setTranscriptExtracting(false);
    if (transcriptInputRef.current) transcriptInputRef.current.value = '';
  };

  const pickMedia = (kind: 'audio' | 'video', file: File | null) => {
    if (file !== null) dropTranscriptForMedia();
    setUploadCancelledKind((cur) => (cur === kind ? null : cur));
    setUploadFailedKind((cur) => (cur === kind ? null : cur));
    if (kind === 'audio') setAudioFile(file);
    else setVideoFile(file);
  };

  const toggleKeepVideo = (checked: boolean) => {
    setKeepVideo(checked);
    // A video chosen and then not kept would still turn the transcript input off and keep the form dirty.
    if (!checked && !uploadedRef.current.has('video')) {
      setVideoFile(null);
      setVideoValidationError(null);
      setUploadCancelledKind((cur) => (cur === 'video' ? null : cur));
      setUploadFailedKind((cur) => (cur === 'video' ? null : cur));
    }
  };

  const cancelMediaUpload = () => {
    const active = uploadProgressRef.current;
    if (active !== null && active.progress.percent >= 100 && !active.progress.retrying) return;
    uploadAbortRef.current?.abort();
  };

  const pickTranscript = async (file: File | null): Promise<void> => {
    const pick = (transcriptPick.current += 1);
    transcriptAbort.current?.abort();
    transcriptAbort.current = null;
    setTranscriptFile(null);
    setTranscriptProblem(null);
    setTranscriptExtracting(false);
    if (file === null) {
      setTranscriptReading(false);
      return;
    }
    const unsupported = unsupportedDocumentProblem(file.name);
    if (unsupported !== null) {
      setTranscriptReading(false);
      setTranscriptProblem(unsupported);
      return;
    }
    const defaultSpeaker = language === 'en' ? 'Speaker' : 'Người nói';
    let read: Awaited<ReturnType<typeof readTranscriptFile>>;
    if (needsServerTranscriptExtract(file.name)) {
      const sizeProblem = checkDocxTranscriptSize(file);
      if (sizeProblem !== null) {
        setTranscriptReading(false);
        setTranscriptProblem(sizeProblem);
        return;
      }
      const controller = new AbortController();
      transcriptAbort.current = controller;
      setTranscriptReading(true);
      setTranscriptExtracting(true);
      try {
        const extracted = await extractMeetingTranscriptDocx(file, { signal: controller.signal });
        if (pick !== transcriptPick.current) return;
        read = parseExtractedTranscriptText(file.name, extracted.text, defaultSpeaker);
      } catch (error) {
        if (pick !== transcriptPick.current || controller.signal.aborted) return;
        read = { ok: false, problem: transcriptExtractProblemOf(error) };
      }
    } else {
      // While the file is read the form cannot be sent: it would make an empty meeting.
      setTranscriptReading(true);
      try {
        read = await readTranscriptFile(file, defaultSpeaker);
      } catch {
        // A file removed or unreadable while it was being read.
        read = { ok: false, problem: 'read' };
      }
    }
    // A later choice wins: an answer for an earlier file is dropped.
    if (pick !== transcriptPick.current) return;
    setTranscriptReading(false);
    setTranscriptExtracting(false);
    if (!read.ok) {
      setTranscriptProblem(read.problem);
      return;
    }
    const contentKey = `${read.file.format}\0${read.file.text}`;
    let key = transcriptKeysByContent.current.get(contentKey);
    if (key === undefined) {
      key = crypto.randomUUID();
      transcriptKeysByContent.current.set(contentKey, key);
    }
    transcriptKey.current = key;
    setTranscriptFile(read.file);
    setTitle((current) => (current.trim() === '' ? titleFromFileName(read.file.name) : current));
    setAudioValidationError(null);
    setVideoValidationError(null);
    setMediaResetCount((n) => n + 1);
  };

  const submitMeeting = async () => {
    if (submitting || submittingRef.current) return;
    setFormError(null);
    setUploadCancelledKind(null);
    setUploadFailedKind(null);

    if (!title.trim()) {
      setFormError(t('form.titleRequired'));
      return;
    }
    if (strictConsent && !effectiveConsentMethod) {
      setFormError(t('form.consentMethodRequired'));
      return;
    }
    if (strictConsent && !consentAgreed) {
      setFormError(t('form.consentRequired'));
      return;
    }
    // A transcript file that is still being read, or was refused, is not a meeting without one: nothing is made until the person fixes or removes it.
    if (transcriptReading) {
      setFormError(t('form.transcriptFileReading'));
      return;
    }
    if (transcriptProblem !== null) {
      setFormError(t(`form.transcriptProblem.${transcriptProblem}`));
      return;
    }
    const blockingMediaError = audioValidationError ?? (keepVideo ? videoValidationError : null);
    if (blockingMediaError !== null) {
      const errorKind = audioValidationError !== null ? 'audio' : 'video';
      setFormError(
        blockingMediaError === 'empty'
          ? t('record.mediaUpload.errors.empty')
          : blockingMediaError === 'type'
            ? t(errorKind === 'audio' ? 'record.mediaUpload.errors.typeAudio' : 'record.mediaUpload.errors.typeVideo')
            : t(errorKind === 'audio' ? 'record.mediaUpload.errors.tooLargeAudio' : 'record.mediaUpload.errors.tooLargeVideo'),
      );
      return;
    }

    const seq = ++uploadSeqRef.current;
    const startOrgSlug = orgSlug;
    // Same org and still the latest upload: may advance the upload sequence. Mounted too: may update UI or navigate.
    const current = () => uploadSeqRef.current === seq && orgSlugRef.current === startOrgSlug;
    const live = () => mountedRef.current && current();
    let activeKind: 'audio' | 'video' | null = null;
    submittingRef.current = true;
    try {
      setSubmitting(true);
      if (transcriptFile !== null) {
        // One command makes the meeting with its consent record and stores the lines; nothing is left half made when it is refused.
        const imported = await orpc.meetings.importTranscriptFile.call({
          title: title.trim(),
          language,
          visibility,
          consentMethod: effectiveConsentMethod as LiveConsentMethod,
          consentNoticeVersion: RECORDING_NOTICE.version,
          consentConfirmed: true,
          format: transcriptFile.format,
          text: transcriptFile.text,
          idempotencyKey: transcriptKey.current,
        });
        await queryClient.invalidateQueries({ queryKey: orpc.meetings.key() });
        if (!live()) return;
        toast(t('created'), 'success');
        onCreated(imported.meetingId);
        return;
      }
      if (!createdIdRef.current) {
        const selectedContext = meetingContextPayload(context, contextData);
        const made = await orpc.meetings.create.call({
          title: title.trim(),
          language,
          visibility,
          keepVideo,
          consentMethod: effectiveConsentMethod as LiveConsentMethod,
          consentNoticeVersion: RECORDING_NOTICE.version,
          ...selectedContext,
        });
        if (!current()) return;
        createdIdRef.current = made.meetingId;
        if (live()) setMeetingCreated(true);
      }
      const created = { meetingId: createdIdRef.current };

      if (audioFile && !uploadedRef.current.has('audio')) {
        activeKind = 'audio';
        const controller = new AbortController();
        uploadAbortRef.current = controller;
        const initialProgress = { loaded: 0, total: audioFile.size, percent: 0 };
        uploadProgressRef.current = { kind: 'audio', progress: initialProgress };
        if (live()) setUploadProgress({ kind: 'audio', progress: initialProgress });
        try {
          await uploadMeetingMedia(created.meetingId, 'audio', audioFile, undefined, undefined, {
            ...(startOrgSlug !== undefined ? { orgSlug: startOrgSlug } : {}),
            signal: controller.signal,
            onProgress: (progress) => {
              if (!current()) return;
              uploadProgressRef.current = { kind: 'audio', progress };
              if (live()) setUploadProgress({ kind: 'audio', progress });
            },
          });
        } catch (err) {
          if (isMediaAlreadyRecorded(err)) {
            const seen = abortedFilesByKindRef.current.audio;
            if (Array.from(seen).some((prev) => prev !== audioFile) && live()) {
              toast(t('record.mediaUpload.keptPrevious'), 'success');
            }
          } else {
            throw err;
          }
        }
        if (!current()) return;
        abortedFilesByKindRef.current.audio.clear();
        uploadedRef.current.add('audio');
        if (live()) setUploadedKinds([...uploadedRef.current]);
      }

      if (keepVideo && videoFile && !uploadedRef.current.has('video')) {
        activeKind = 'video';
        const controller = new AbortController();
        uploadAbortRef.current = controller;
        const initialProgress = { loaded: 0, total: videoFile.size, percent: 0 };
        uploadProgressRef.current = { kind: 'video', progress: initialProgress };
        if (live()) setUploadProgress({ kind: 'video', progress: initialProgress });
        try {
          await uploadMeetingMedia(created.meetingId, 'video', videoFile, undefined, undefined, {
            ...(startOrgSlug !== undefined ? { orgSlug: startOrgSlug } : {}),
            signal: controller.signal,
            onProgress: (progress) => {
              if (!current()) return;
              uploadProgressRef.current = { kind: 'video', progress };
              if (live()) setUploadProgress({ kind: 'video', progress });
            },
          });
        } catch (err) {
          if (isMediaAlreadyRecorded(err)) {
            const seen = abortedFilesByKindRef.current.video;
            if (Array.from(seen).some((prev) => prev !== videoFile) && live()) {
              toast(t('record.mediaUpload.keptPrevious'), 'success');
            }
          } else {
            throw err;
          }
        }
        if (!current()) return;
        abortedFilesByKindRef.current.video.clear();
        uploadedRef.current.add('video');
        if (live()) setUploadedKinds([...uploadedRef.current]);
      }

      uploadAbortRef.current = null;
      uploadProgressRef.current = null;
      if (live()) setUploadProgress(null);
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.key() });
      if (!live()) return;
      toast(t('created'), 'success');
      onCreated(created.meetingId);
    } catch (err) {
      if (!live()) return;
      if (isMeetingUploadAborted(err)) {
        if (activeKind !== null) {
          const activeFile = activeKind === 'audio' ? audioFile : videoFile;
          if (activeFile) abortedFilesByKindRef.current[activeKind].add(activeFile);
          setUploadCancelledKind(activeKind);
        }
        return;
      }
      if (isConsentMethodNotAllowed(err)) {
        void queryClient.invalidateQueries({ queryKey: orpc.meetings.consentPolicy.key() });
      }
      if (activeKind !== null) {
        const activeFile = activeKind === 'audio' ? audioFile : videoFile;
        if (activeFile) abortedFilesByKindRef.current[activeKind].add(activeFile);
        setUploadFailedKind(activeKind);
      }
      setFormError(errorMessage(err));
    } finally {
      if (uploadSeqRef.current === seq) {
        uploadAbortRef.current = null;
        uploadProgressRef.current = null;
        submittingRef.current = false;
      }
      if (live()) {
        setUploadProgress(null);
        setSubmitting(false);
      }
    }
  };

  const handleCreate = (e: FormEvent) => {
    e.preventDefault();
    void submitMeeting();
  };

  return (
    <FormPanel
      testId="new-meeting-panel"
      title={t('newModalTitle')}
      description={t('newModalDesc')}
      wide
      noValidate
      busy={submitting}
      dirty={dirty}
      onClose={onClose}
      onSubmit={(e) => void handleCreate(e)}
      footer={(requestClose) => (
        <>
          {uploadProgress !== null && (uploadProgress.progress.percent < 100 || uploadProgress.progress.retrying === true) ? (
            <Button type="button" variant="outline" onClick={cancelMediaUpload} data-testid="new-meeting-cancel-upload">
              {t('record.mediaUpload.cancel')}
            </Button>
          ) : (
            <Button type="button" variant="outline" disabled={submitting} onClick={requestClose}>
              {t('form.cancel')}
            </Button>
          )}
          <Button
            type="submit"
            disabled={
              (strictConsent && (!consentAgreed || !effectiveConsentMethod)) ||
              transcriptReading ||
              transcriptProblem !== null ||
              audioValidationError !== null ||
              (keepVideo && videoValidationError !== null) ||
              submitting
            }
            loading={submitting}
          >
            {t('form.submit')}
          </Button>
        </>
      )}
    >
      {formError && <ErrorText>{formError}</ErrorText>}
      {meetingCreated && <p className="text-xs text-muted-foreground">{t('form.lockedHint')}</p>}

      <div className="space-y-1">
        <Label htmlFor="meeting-title">{t('form.title')}</Label>
        <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">
          <Input
            id="meeting-title"
            autoFocus
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder={t('form.titlePlaceholder')}
            required
            disabled={meetingCreated || submitting}
            maxLength={QUICK_TITLE_MAX_CHARS}
            className="min-w-0 flex-1"
          />
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0 max-md:min-h-11 pointer-coarse:min-h-11"
            disabled={meetingCreated || submitting}
            aria-label={t('form.quickTitleAria')}
            onClick={() => {
              if (meetingCreated || submitting) return;
              setFormError(null);
              setTitle(formatQuickMeetingTitle(locale));
            }}
            data-testid="new-meeting-quick-title"
          >
            {t('form.quickTitle')}
          </Button>
        </div>
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <div className="space-y-1">
          <Label htmlFor="meeting-lang">{t('form.language')}</Label>
          <NativeSelect
            id="meeting-lang"
            className="w-full"
            value={language}
            onChange={(e) => setLanguage(e.target.value as MeetingLanguage)}
            disabled={meetingCreated || submitting}
          >
            <NativeSelectOption value="vi">{t('form.langVi')}</NativeSelectOption>
            <NativeSelectOption value="en">{t('form.langEn')}</NativeSelectOption>
          </NativeSelect>
        </div>

        <div className="space-y-1">
          <Label htmlFor="meeting-vis">{t('form.visibility')}</Label>
          <NativeSelect
            id="meeting-vis"
            className="w-full"
            value={visibility}
            onChange={(e) => setVisibility(e.target.value as MeetingVisibility)}
            disabled={meetingCreated || submitting}
          >
            <NativeSelectOption value="attendees">{t('form.visibilityAttendees')}</NativeSelectOption>
            <NativeSelectOption value="org">{t('form.visibilityOrg')}</NativeSelectOption>
          </NativeSelect>
        </div>
      </div>

      {transcriptFile === null && (
        <MeetingContextPickers
          idPrefix="new-meeting-context"
          value={context}
          onChange={setContext}
          data={contextData}
          disabled={meetingCreated || submitting}
          columns={2}
        />
      )}

      <div className="space-y-2">
        <Label htmlFor="meeting-audio">{t('form.audioFile')}</Label>
        <MeetingMediaDropzone
          id="meeting-audio"
          kind="audio"
          file={audioFile}
          onFileChange={(file) => pickMedia('audio', file)}
          onValidationErrorChange={setAudioValidationError}
          disabled={uploadedKinds.includes('audio') || transcriptFile !== null || transcriptReading || submitting}
          uploaded={uploadedKinds.includes('audio')}
          progress={uploadProgress?.kind === 'audio' ? uploadProgress.progress : null}
          cancelled={uploadCancelledKind === 'audio'}
          retryable={uploadFailedKind === 'audio'}
          onRetry={() => void submitMeeting()}
          describedBy="meeting-audio-hint"
          resetKey={`${orgSlug ?? ''}:${mediaResetCount}`}
        />
        <p id="meeting-audio-hint" className="text-xs text-muted-foreground">
          {t('form.audioFileVideoHint')}
        </p>
      </div>

      <div className="space-y-2">
        <Label htmlFor="meeting-transcript-file">{t('form.transcriptFile')}</Label>
        <Input
          id="meeting-transcript-file"
          ref={transcriptInputRef}
          type="file"
          accept=".vtt,.srt,.txt,.docx,.pdf,text/vtt,text/plain,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/pdf"
          aria-describedby={`meeting-transcript-file-hint${transcriptProblem !== null ? ' meeting-transcript-file-error' : ''}${audioFile !== null || videoFile !== null ? ' meeting-transcript-file-off' : ''}`}
          aria-invalid={transcriptProblem !== null}
          onChange={(e) => void pickTranscript(e.target.files?.[0] ?? null)}
          disabled={meetingCreated || audioFile !== null || videoFile !== null || submitting}
        />
        <p id="meeting-transcript-file-hint" className="text-xs text-muted-foreground">
          {t('form.transcriptFileHint')}
        </p>
        {(audioFile !== null || videoFile !== null) && (
          <p id="meeting-transcript-file-off" className="text-xs text-muted-foreground">
            {t('form.transcriptFileOff')}
          </p>
        )}
        {transcriptProblem !== null && <ErrorText id="meeting-transcript-file-error">{t(`form.transcriptProblem.${transcriptProblem}`)}</ErrorText>}
        {/* The live region is always on the page and filled afterwards, so a screen reader announces progress and count. */}
        <div role="status" aria-live="polite">
          {transcriptReading && (
            <p className="text-xs text-muted-foreground" data-testid="transcript-file-reading">
              {transcriptExtracting ? t('form.transcriptFileExtracting') : t('form.transcriptFileReading')}
            </p>
          )}
          {transcriptFile !== null && (
            <p className="text-xs text-foreground" data-testid="transcript-file-ready">
              {t('form.transcriptFileReady', { count: transcriptFile.count })}
              {transcriptFile.estimated ? ` ${t('form.transcriptFileEstimated')}` : ''}
            </p>
          )}
        </div>
      </div>

      <div className="space-y-2">
        <div className="flex max-md:min-h-11 items-center gap-2">
          <Checkbox
            id="keep-video"
            checked={keepVideo}
            onCheckedChange={(checked) => toggleKeepVideo(Boolean(checked))}
            disabled={meetingCreated || transcriptFile !== null || transcriptReading || submitting}
          />
          <Label htmlFor="keep-video" className="cursor-pointer max-md:min-h-11">
            {t('form.keepVideo')}
          </Label>
        </div>

        {keepVideo && (
          <div className="mt-2 space-y-2 pl-6">
            <Label htmlFor="meeting-video">{t('form.videoFile')}</Label>
            <MeetingMediaDropzone
              id="meeting-video"
              kind="video"
              file={videoFile}
              onFileChange={(file) => pickMedia('video', file)}
              onValidationErrorChange={setVideoValidationError}
              disabled={uploadedKinds.includes('video') || transcriptFile !== null || transcriptReading || submitting}
              uploaded={uploadedKinds.includes('video')}
              progress={uploadProgress?.kind === 'video' ? uploadProgress.progress : null}
              cancelled={uploadCancelledKind === 'video'}
              retryable={uploadFailedKind === 'video'}
              onRetry={() => void submitMeeting()}
              resetKey={`${orgSlug ?? ''}:${mediaResetCount}`}
            />
          </div>
        )}
      </div>

      {/* Mandatory Consent Gate Box (shown only for strict orgs, #9908) */}
      {strictConsent && (
        <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-4">
          <div className="text-sm font-semibold text-foreground">
            {t('form.consentSectionTitle')}
          </div>
          <p className="text-xs text-muted-foreground">
            {t('form.consentNotice')}
          </p>
          <RecordingNotice meetingLanguage={language} />

          <div className="space-y-1">
            <Label htmlFor="consent-method" className="text-xs">
              {t('form.consentMethod')}
            </Label>
            <NativeSelect
              id="consent-method"
              className="w-full"
              value={effectiveConsentMethod}
              onChange={(e) => setConsentMethod(e.target.value as LiveConsentMethod)}
              required
              disabled={meetingCreated || submitting}
            >
              <NativeSelectOption value="" disabled>{t('form.selectConsentMethod')}</NativeSelectOption>
              <NativeSelectOption value="in_invite">{t('form.inInvite')}</NativeSelectOption>
              <NativeSelectOption value="in_writing">{t('form.inWriting')}</NativeSelectOption>
              <NativeSelectOption value="in_call_chat">{t('form.inCallChat')}</NativeSelectOption>
            </NativeSelect>
            <p className="text-xs text-muted-foreground" data-testid="consent-strict-note">{t('consentPolicy.strictNote')}</p>
          </div>

          <div className="flex max-md:min-h-11 items-start gap-2 pt-1">
            <Checkbox
              id="consent-agreed"
              checked={consentAgreed}
              onCheckedChange={(c) => setConsentAgreed(Boolean(c))}
              disabled={meetingCreated || submitting}
            />
            <Label htmlFor="consent-agreed" className="cursor-pointer text-xs leading-snug font-medium text-foreground max-md:min-h-11">
              {t('form.consentConfirmCheckbox')}
            </Label>
          </div>
        </div>
      )}
    </FormPanel>
  );
}

export function MeetingsPage() {
  const t = useTranslations('meetings');
  const tLabels = useTranslations('meetings.labels');
  const f = useFormat();
  const navigate = useNavigate();
  const router = useRouter({ warn: false }) as ReturnType<typeof useRouter> | undefined;
  const { slug } = useParams({ strict: false }) as { slug: string };
  const meetingsOn = meetingsInstalled();

  const readInitialLocation = () => {
    const routerLoc = router?.state.location;
    if (routerLoc && typeof routerLoc.searchStr === 'string') {
      return { search: routerLoc.searchStr, href: routerLoc.href };
    }
    try {
      const search = window.location.search ?? '';
      return { search, href: `${window.location.pathname ?? ''}${search}${window.location.hash ?? ''}` };
    } catch {
      return { search: '', href: '' };
    }
  };
  const [initialLocation] = useState(readInitialLocation);
  const [initialUrlState] = useState(() => parseMeetingsFilterUrl(initialLocation.search));

  // The weekly notice's mail and push open the page with ?tool=digest (#4967), and Vy deep-links open ?tool=ask. Any other value, or none, opens nothing.
  const [startTool] = useState<UtilityTool | null>(() => parseMeetingsTool(initialLocation.search));
  const [activeTab, setActiveTab] = useState<MeetingsTab>(() => {
    if (startTool === 'ask') return 'recorded';
    return parseMeetingsTab(initialLocation.search);
  });
  const [activeTool, setActiveTool] = useState<UtilityTool | null>(startTool);
  const [openedTools, setOpenedTools] = useState<ReadonlySet<UtilityTool>>(() => new Set(startTool ? [startTool] : []));
  const [askDeepLinkActive, setAskDeepLinkActive] = useState<boolean>(() => startTool === 'ask');
  const [askDeepLinkSeq, setAskDeepLinkSeq] = useState(0);
  const askDeepLinkActiveRef = useRef(askDeepLinkActive);
  askDeepLinkActiveRef.current = askDeepLinkActive;
  const lastResolvedHrefRef = useRef(initialLocation.href);
  const scrolledAskRef = useRef(false);
  const revealedAskRef = useRef(false);
  const askPanelRef = useRef<HTMLDivElement | null>(null);
  const tabsListRef = useRef<HTMLDivElement | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(() => {
    try {
      return new URLSearchParams(initialLocation.search).get('settings') === '1';
    } catch {
      return false;
    }
  });
  const handleSettingsOpenChange = (nextOpen: boolean) => {
    setSettingsOpen(nextOpen);
    if (!nextOpen && typeof window !== 'undefined') {
      try {
        const params = new URLSearchParams(window.location.search);
        if (params.get('settings') === '1') {
          params.delete('settings');
          const nextSearch = params.toString();
          const nextUrl = `${window.location.pathname}${nextSearch ? `?${nextSearch}` : ''}${window.location.hash}`;
          window.history.replaceState(window.history.state, '', nextUrl);
        }
      } catch {
        // Ignore history errors in isolated environments.
      }
    }
  };
  const [hubDialogMode, setHubDialogMode] = useState<HubDialogMode>(null);
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false);
  const [filter, setFilter] = useState<MeetingListFilter>(() => initialUrlState.filter);
  const [sort, setSort] = useState<MeetingSort>(() => initialUrlState.sort);
  const [activeChip, setActiveChip] = useState<MeetingSmartChip>('all');
  const [groupBy, setGroupBy] = useState<MeetingHubGroupBy>('none');
  const [activeSavedViewId, setActiveSavedViewId] = useState<string | null>(null);
  const [trackedSlug, setTrackedSlug] = useState(slug);
  if (trackedSlug !== slug) {
    setTrackedSlug(slug);
    setFilter((cur) => clearOrgScopedMeetingFilters(cur));
    setActiveChip('all');
    setGroupBy('none');
    setActiveSavedViewId(null);
    setHubDialogMode(null);
    setExportDialogOpen(false);
    setToolsMenuOpen(false);
  }
  const nonSearchSyncKey = (f: MeetingListFilter, s: MeetingSort): string =>
    JSON.stringify([
      f.status,
      f.visibility,
      f.media,
      f.platform,
      f.label,
      f.partyId,
      f.dealId,
      f.projectId,
      f.mineOnly,
      f.hasOpenActions,
      f.dateRange,
      s,
    ]);
  const lastSyncedUrlRef = useRef<{ search: string; rest: string }>({
    search: initialUrlState.filter.search.trim(),
    rest: nonSearchSyncKey(initialUrlState.filter, initialUrlState.sort),
  });
  useEffect(() => {
    const nextSearch = filter.search.trim();
    const nextRest = nonSearchSyncKey(filter, sort);
    const prev = lastSyncedUrlRef.current;
    if (nextSearch === prev.search && nextRest === prev.rest) return;
    const searchOnlyChange = nextRest === prev.rest && nextSearch !== '';
    if (searchOnlyChange) {
      let cancelled = false;
      const timer = setTimeout(() => {
        if (cancelled) return;
        syncMeetingsFilterUrl({ filter, sort });
        lastSyncedUrlRef.current = { search: nextSearch, rest: nextRest };
      }, 150);
      return () => {
        cancelled = true;
        clearTimeout(timer);
      };
    }
    syncMeetingsFilterUrl({ filter, sort });
    lastSyncedUrlRef.current = { search: nextSearch, rest: nextRest };
    return undefined;
  }, [filter, sort]);
  const flushSearchUrlSync = () => {
    const nextSearch = filter.search.trim();
    const nextRest = nonSearchSyncKey(filter, sort);
    if (nextSearch !== lastSyncedUrlRef.current.search || nextRest !== lastSyncedUrlRef.current.rest) {
      syncMeetingsFilterUrl({ filter, sort });
      lastSyncedUrlRef.current = { search: nextSearch, rest: nextRest };
    }
  };
  useEffect(() => {
    const activateAskDeepLink = () => {
      setActiveTab('recorded');
      setActiveTool('ask');
      setOpenedTools((prev) => (prev.has('ask') ? prev : new Set([...prev, 'ask'])));
      scrolledAskRef.current = false;
      revealedAskRef.current = false;
      askDeepLinkActiveRef.current = true;
      setAskDeepLinkActive(true);
      setAskDeepLinkSeq((n) => n + 1);
    };

    const unsubRouter =
      typeof router?.subscribe === 'function'
        ? router.subscribe('onResolved', ({ toLocation }) => {
            const hrefChanged = toLocation.href !== lastResolvedHrefRef.current;
            lastResolvedHrefRef.current = toLocation.href;
            if (hrefChanged && /^\/[^/]+\/meetings\/?$/u.test(toLocation.pathname)) {
              const nextUrlState = parseMeetingsFilterUrl(toLocation.searchStr);
              lastSyncedUrlRef.current = {
                search: nextUrlState.filter.search.trim(),
                rest: nonSearchSyncKey(nextUrlState.filter, nextUrlState.sort),
              };
              setFilter(nextUrlState.filter);
              setSort(nextUrlState.sort);
              try {
                if (new URLSearchParams(toLocation.searchStr).get('settings') === '1') {
                  setSettingsOpen(true);
                }
              } catch {
                // Ignore malformed search strings.
              }
            }
            if (parseMeetingsTool(toLocation.searchStr) === 'ask' && (hrefChanged || !askDeepLinkActiveRef.current)) {
              activateAskDeepLink();
            }
          })
        : undefined;

    const hasWindowPop = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    const onPopState = () => {
      const nextSearch = window.location.search ?? '';
      lastResolvedHrefRef.current = `${window.location.pathname ?? ''}${nextSearch}${window.location.hash ?? ''}`;
      const nextTool = parseMeetingsTool(nextSearch);
      setActiveTab(nextTool === 'ask' ? 'recorded' : parseMeetingsTab(nextSearch));
      setActiveTool(nextTool);
      if (nextTool !== null) {
        setOpenedTools((prev) => (prev.has(nextTool) ? prev : new Set([...prev, nextTool])));
      }
      const nextUrlState = parseMeetingsFilterUrl(nextSearch);
      lastSyncedUrlRef.current = {
        search: nextUrlState.filter.search.trim(),
        rest: nonSearchSyncKey(nextUrlState.filter, nextUrlState.sort),
      };
      setFilter(nextUrlState.filter);
      setSort(nextUrlState.sort);
      scrolledAskRef.current = false;
      revealedAskRef.current = false;
      const isAsk = nextTool === 'ask';
      askDeepLinkActiveRef.current = isAsk;
      setAskDeepLinkActive(isAsk);
      if (isAsk) setAskDeepLinkSeq((n) => n + 1);
      try {
        setSettingsOpen(new URLSearchParams(nextSearch).get('settings') === '1');
      } catch {
        // Ignore malformed search strings.
      }
    };
    if (hasWindowPop) window.addEventListener('popstate', onPopState);
    return () => {
      unsubRouter?.();
      if (hasWindowPop) window.removeEventListener('popstate', onPopState);
    };
  }, [router]);
  useEffect(() => {
    const list = tabsListRef.current;
    if (!list) return;
    const onUpdate = () => updateTabListFade(list);
    onUpdate();
    list.addEventListener?.('scroll', onUpdate, { passive: true });
    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver === 'function') {
      resizeObserver = new ResizeObserver(onUpdate);
      resizeObserver.observe(list);
      for (const tab of list.querySelectorAll?.('[role="tab"]') ?? []) {
        resizeObserver.observe(tab);
      }
    }
    const hasWindowResize = typeof window !== 'undefined' && typeof window.addEventListener === 'function';
    if (hasWindowResize) window.addEventListener('resize', onUpdate);
    return () => {
      list.removeEventListener?.('scroll', onUpdate);
      resizeObserver?.disconnect();
      if (hasWindowResize) window.removeEventListener('resize', onUpdate);
    };
  }, []);
  useEffect(() => {
    const list = tabsListRef.current;
    if (!list || typeof list.querySelector !== 'function') return;
    const scrollSelected = () => {
      const selected = list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], [data-active]');
      selected?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
      updateTabListFade(list);
    };
    if (typeof requestAnimationFrame === 'function') {
      const rafId = requestAnimationFrame(scrollSelected);
      return () => {
        if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId);
      };
    }
    scrollSelected();
    return undefined;
  }, [activeTab]);
  const handleTabChange = (value: string) => {
    if (!isMeetingsTab(value)) return;
    askDeepLinkActiveRef.current = false;
    if (value !== 'recorded') clearAskToolUrl();
    syncMeetingsTabUrl(value);
    if (value === activeTab) {
      setAskDeepLinkActive(false);
      return;
    }
    startSafeViewTransition(() => {
      setAskDeepLinkActive(false);
      setActiveTab(value);
    });
  };
  const [modalOpen, setModalOpen] = useState(false);
  const tableContainerRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const toolsTriggerRef = useRef<HTMLButtonElement | null>(null);

  // Deduplicated with MeetingAsk's own query so ?tool=ask focus waits until the ask textarea mounts.
  const askStatusResolved =
    useQuery({
      ...orpc.meetings.ask.status.queryOptions({ input: {} }),
      enabled: meetingsOn && askDeepLinkActive,
      staleTime: 60_000,
      refetchOnWindowFocus: false,
    }).data !== undefined;

  useEffect(() => {
    if (!askDeepLinkActive || revealedAskRef.current || activeTab !== 'recorded' || activeTool !== 'ask' || modalOpen || settingsOpen) {
      return;
    }
    const panel = askPanelRef.current;
    if (!panel) return;
    if (!scrolledAskRef.current) {
      scrolledAskRef.current = true;
      panel.scrollIntoView?.({ block: 'nearest' });
    }
    const input =
      typeof panel.querySelector === 'function'
        ? panel.querySelector<HTMLElement>('[data-testid="meeting-ask-input"], #meeting-ask-input')
        : null;
    if (!input) return;
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    const body = typeof document !== 'undefined' ? document.body : null;
    // Allow moving focus from neutral initial targets (body, route-focus h1/main, Vy drawer link, or Vy Sheet opener button),
    // while never stealing focus if the user already moved into another page control or dialog.
    const focusNeutral =
      active === null ||
      active === body ||
      (active instanceof HTMLElement &&
        (panel.contains(active) ||
          active.tagName === 'H1' ||
          active.tagName === 'MAIN' ||
          (active.tagName === 'A' && active.closest('[data-testid="vy-drawer"]') !== null) ||
          active.getAttribute('data-testid') === 'topbar-vy-btn' ||
          active.getAttribute('data-testid') === 'phone-vy-btn'));
    if (focusNeutral && typeof input.focus === 'function') {
      input.focus({ preventScroll: true });
    }
    revealedAskRef.current = true;
  }, [askDeepLinkActive, askDeepLinkSeq, activeTab, activeTool, modalOpen, settingsOpen, askStatusResolved]);

  // The week's meeting load (#4770) is for an owner or an admin: no button, no panel and no read for anyone else.
  const orgQuery = useQuery(orpc.org.get.queryOptions());
  const orgRole = orgQuery.data?.role;
  const currentUserId = useQuery(orpc.me.get.queryOptions()).data?.userId ?? null;
  const canSeeLoad = orgRole === 'owner' || orgRole === 'admin';
  const canCreate = orgRole === 'owner' || orgRole === 'admin' || orgRole === 'member';
  const canCompileReel = canCreate;
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const hubViewsCopy = getMeetingHubViewsCopy(locale);
  const savedViewsStorageKey = useMemo(
    () => buildMeetingHubViewsStorageKey(slug, currentUserId),
    [slug, currentUserId],
  );
  const [trackedViewsKey, setTrackedViewsKey] = useState<string | null>(savedViewsStorageKey);
  const [savedViews, setSavedViews] = useState<readonly MeetingHubSavedView[]>(() =>
    savedViewsStorageKey !== null ? readMeetingHubSavedViews(slug, currentUserId) : [],
  );
  if (trackedViewsKey !== savedViewsStorageKey) {
    setTrackedViewsKey(savedViewsStorageKey);
    setSavedViews(savedViewsStorageKey !== null ? readMeetingHubSavedViews(slug, currentUserId) : []);
    setActiveSavedViewId(null);
  }
  useEffect(
    () =>
      subscribeMeetingHubViewsSignOut(
        () => {
          setSavedViews([]);
          setActiveSavedViewId(null);
        },
        {
          loadSubscriber: () =>
            import('../lib/ceremony-boot.ts').then((mod) => mod.subscribeCeremonySignedOut),
        },
      ),
    [],
  );
  const meetingsQuery = useQuery(orpc.meetings.list.queryOptions({ input: { limit: 200 } }));
  // The entity filter (customer, deal, project) is answered by the server from the stored links, not from the at most ten display links of a row (#8815): while a filter is chosen, the same list is asked with it.
  const entityFilterOn = filter.partyId !== '' || filter.dealId !== '' || filter.projectId !== '';
  const entityMeetingsQuery = useQuery({
    ...orpc.meetings.list.queryOptions({
      input: {
        limit: 200,
        ...(filter.partyId !== '' ? { partyId: filter.partyId } : {}),
        ...(filter.dealId !== '' ? { dealId: filter.dealId } : {}),
        ...(filter.projectId !== '' ? { projectId: filter.projectId } : {}),
      },
    }),
    enabled: meetingsOn && entityFilterOn,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  // The Actions tab badge is the server-wide total of the unfiltered first page of the tab (the same read, so the tab opens on cached data), not a sum over the at most 200 meetings of the list (#8815); no badge until it is read.
  const openActionsTotalQuery = useQuery({
    ...orpc.meetings.actionItems.openList.queryOptions({ input: openActionsInput(EMPTY_OPEN_ACTIONS_FILTERS, 0) }),
    enabled: meetingsOn,
    staleTime: 30_000,
    refetchOnWindowFocus: false,
  });
  const sampleStatusQuery = useQuery({
    ...orpc.meetings.sample.status.queryOptions({ input: {} }),
    enabled: meetingsQuery.data !== undefined && meetingsQuery.data.length === 0,
  });
  const dismissSampleMutation = useMutation({
    mutationFn: () => orpc.meetings.sample.dismiss.call({}),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: orpc.meetings.sample.status.key() });
      toast(t('sample.removedToast'), 'success');
    },
    onError: (err) => {
      toast(errorMessage(err), 'error');
    },
  });
  const sampleMeeting = useMemo(() => getSampleMeetingData(locale), [locale]);
  const upcomingAgendaQuery = useQuery({
    ...orpc.meetings.agenda.list.queryOptions({ input: { range: 'upcoming' } }),
    enabled: meetingsOn,
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });
  // Keep #6546 lazy gate when calendar read is off, while preloading today.facts for the Today badge once calendar read is enabled.
  const todayAgendaQuery = useQuery({
    ...orpc.meetings.today.facts.queryOptions({ input: {} }),
    enabled: meetingsOn && (activeTab === 'today' || upcomingAgendaQuery.data?.enabled === true),
    staleTime: 60_000,
    refetchOnWindowFocus: false,
  });

  // Refetch Today and Upcoming badge counts if the page stays open across midnight Vietnam time.
  const lastVnDayRef = useRef<string>(vietnamDayForMs(Date.now()));
  const todayEnabled = todayAgendaQuery.isEnabled;
  const refetchUpcoming = upcomingAgendaQuery.refetch;
  const refetchToday = todayAgendaQuery.refetch;
  useEffect(() => {
    if (!meetingsOn) return;
    const id = setInterval(() => {
      const nextDay = vietnamDayForMs(Date.now());
      if (nextDay !== lastVnDayRef.current) {
        lastVnDayRef.current = nextDay;
        void refetchUpcoming();
        if (todayEnabled) void refetchToday();
      }
    }, 60_000);
    return () => clearInterval(id);
  }, [meetingsOn, todayEnabled, refetchUpcoming, refetchToday]);

  // The labels the recorders put on the meetings the person reads (#4955): each row of the list carries them (#4966), so the list shows them, filters by them, offers the choices of the meetings it holds, and
  // the search asks the server for the lines of the labelled meetings (#4965).
  const allMeetings = meetingsQuery.data ?? [];
  const labelChoices = useMemo(() => labelChoicesOf(allMeetings), [allMeetings]);
  const entityChoices = useMemo(() => entityChoicesOf(allMeetings), [allMeetings]);
  const totalOpenActions = openActionsTotalQuery.data?.totalOpen ?? 0;
  // With an entity filter chosen and the server's answer here, the rows are the server's (it saw every stored link, and is not limited to the 200 of the unfiltered list); the other filters apply on top.
  const entityMatches = entityFilterOn ? entityMeetingsQuery.data : undefined;
  const entityMatchIds = useMemo(() => (entityMatches === undefined ? undefined : new Set(entityMatches.map((m) => m.id))), [entityMatches]);
  const listedMeetings = entityMatches ?? allMeetings;
  // The labels of the rows listed (each row carries its own): the entity filter's rows may not all be among the unfiltered list's.
  const labelsByMeeting = useMemo(() => labelsByMeetingOf(listedMeetings), [listedMeetings]);
  const baseFilteredMeetings = useMemo(
    () => filterAndSortMeetings(listedMeetings, filter, sort, labelsByMeeting, entityMatchIds, { currentUserId }),
    [listedMeetings, filter, sort, labelsByMeeting, entityMatchIds, currentUserId],
  );
  const smartChipCounts = useMemo(
    () => computeSmartChipCounts(baseFilteredMeetings, { currentUserId }),
    [baseFilteredMeetings, currentUserId],
  );
  const filteredMeetings = useMemo(
    () => filterMeetingsBySmartChip(baseFilteredMeetings, activeChip, { currentUserId }),
    [baseFilteredMeetings, activeChip, currentUserId],
  );
  const activeQueryClient = useQueryClient();
  const pageVisible = useDocumentVisible();
  const cacheEpoch = getCacheEpoch(activeQueryClient);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const orgMatchesSlug = Boolean(slug && orgQuery.data?.slug === slug);
  const orgMatchesSlugRef = useRef(orgMatchesSlug);
  orgMatchesSlugRef.current = orgMatchesSlug;
  const activeTabRef = useRef(activeTab);
  activeTabRef.current = activeTab;
  const visibleMeetingIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of filteredMeetings) {
      const normalized = normalizeMeetingId(item.id);
      if (normalized) ids.add(normalized);
    }
    return ids;
  }, [filteredMeetings]);
  const visibleMeetingIdsRef = useRef<ReadonlySet<string>>(visibleMeetingIds);
  visibleMeetingIdsRef.current = visibleMeetingIds;
  const pendingPrefetchRef = useRef<{ id: string; org: string; epoch: number } | null>(null);
  const prefetchSchedulerRef = useRef<HoverPrefetchScheduler | null>(null);

  const triggerMeetingPrefetch = useCallback(
    (
      meetingId: string,
      expectedOrg: string,
      expectedEpoch: number,
      opts?: { ignoreInvalidatedWithinStaleTime?: boolean | undefined },
    ) => {
      const normalizedId = normalizeMeetingId(meetingId);
      if (!normalizedId) return Promise.resolve();
      if (!expectedOrg || activeSlugRef.current !== expectedOrg) return Promise.resolve();
      if (!orgMatchesSlugRef.current) return Promise.resolve();
      if (getCacheEpoch(activeQueryClient) !== expectedEpoch) return Promise.resolve();
      return prefetchMeeting(
        {
          queryClient: activeQueryClient,
          orgSlug: expectedOrg,
          getCurrentOrg: () => {
            if (getCacheEpoch(activeQueryClient) !== expectedEpoch) return null;
            return captureCurrentOrg();
          },
          getQueryOptions: (id) =>
            orpc.meetings.get.queryOptions({ input: defaultMeetingGetInput(id) }),
          getEpoch: () => getCacheEpoch(activeQueryClient),
          ignoreInvalidatedWithinStaleTime: opts?.ignoreInvalidatedWithinStaleTime,
        },
        normalizedId,
      );
    },
    [activeQueryClient],
  );

  useEffect(() => {
    const scheduler = createHoverPrefetchScheduler((meetingId) => {
      const pending = pendingPrefetchRef.current;
      pendingPrefetchRef.current = null;
      if (activeTabRef.current !== 'recorded') return;
      if (!pending || pending.id !== meetingId) return;
      void triggerMeetingPrefetch(meetingId, pending.org, pending.epoch);
    });
    prefetchSchedulerRef.current = scheduler;
    return () => {
      pendingPrefetchRef.current = null;
      scheduler.dispose();
      if (prefetchSchedulerRef.current === scheduler) {
        prefetchSchedulerRef.current = null;
      }
    };
  }, [triggerMeetingPrefetch]);

  useEffect(() => {
    if (activeTab !== 'recorded') {
      pendingPrefetchRef.current = null;
      prefetchSchedulerRef.current?.cancel();
    }
    return () => {
      pendingPrefetchRef.current = null;
      prefetchSchedulerRef.current?.cancel();
    };
  }, [activeTab, slug, cacheEpoch]);

  const scheduleMeetingPrefetch = useCallback(
    (meetingId: string) => {
      if (activeTabRef.current !== 'recorded' || !orgMatchesSlugRef.current) return;
      const normalizedId = normalizeMeetingId(meetingId);
      if (!normalizedId || !visibleMeetingIdsRef.current.has(normalizedId)) return;
      const originOrg = activeSlugRef.current;
      if (!originOrg || captureCurrentOrg() !== originOrg) return;
      pendingPrefetchRef.current = {
        id: normalizedId,
        org: originOrg,
        epoch: getCacheEpoch(activeQueryClient),
      };
      prefetchSchedulerRef.current?.schedule(normalizedId);
    },
    [activeQueryClient],
  );

  const cancelMeetingPrefetch = useCallback((meetingId?: string) => {
    const normalizedId = meetingId !== undefined ? normalizeMeetingId(meetingId) : undefined;
    if (meetingId !== undefined && !normalizedId) return;
    if (normalizedId === undefined || pendingPrefetchRef.current?.id === normalizedId) {
      pendingPrefetchRef.current = null;
    }
    prefetchSchedulerRef.current?.cancel(normalizedId ?? undefined);
  }, []);

  const activeListQueryReady = entityFilterOn
    ? !entityMeetingsQuery.isPending &&
      !entityMeetingsQuery.isFetching &&
      !entityMeetingsQuery.isPlaceholderData &&
      !entityMeetingsQuery.error &&
      Array.isArray(entityMeetingsQuery.data)
    : !meetingsQuery.isPending &&
      !meetingsQuery.isFetching &&
      !meetingsQuery.isPlaceholderData &&
      !meetingsQuery.error &&
      Array.isArray(meetingsQuery.data);
  const listReadyForWarm =
    meetingsOn &&
    activeTab === 'recorded' &&
    orgMatchesSlug &&
    activeListQueryReady;
  const groupedMeetings = useMemo(
    () => groupMeetingsForHub(filteredMeetings, groupBy),
    [filteredMeetings, groupBy],
  );
  const visibleOrderedMeetings = useMemo(
    () =>
      groupBy === 'none'
        ? filteredMeetings
        : groupedMeetings.flatMap((group) => (group.key === 'all' ? [] : group.items)),
    [groupBy, filteredMeetings, groupedMeetings],
  );
  const idleWarmIds = useMemo(
    () => (meetingsOn && activeTab === 'recorded' ? selectIdleWarmMeetingIds(visibleOrderedMeetings) : []),
    [meetingsOn, activeTab, visibleOrderedMeetings],
  );
  const idleWarmKey = idleWarmIds.join(',');
  const idleWarmIdsRef = useRef(idleWarmIds);
  idleWarmIdsRef.current = idleWarmIds;
  const warmFilterKey = JSON.stringify({
    slug,
    sort,
    activeChip,
    groupBy,
    filter,
  });

  // Idle-warm `meetings.get` for up to 2 visible meetings using the exact query options
  // read by `meeting-detail.tsx`, skipping hidden tabs, Save-Data, and empty lists.
  useEffect(() => {
    if (!listReadyForWarm || !pageVisible) return;
    if (typeof window === 'undefined' || typeof document === 'undefined') return;
    const targets = idleWarmIdsRef.current;
    if (targets.length === 0) return;
    if (document.visibilityState !== 'visible' || isSaveDataEnabled()) return;
    const originSlug = slug;
    const originEpoch = getCacheEpoch(activeQueryClient);
    if (!originSlug || captureCurrentOrg() !== originSlug) return;

    const handle = scheduleIdleMeetingWarm({
      ids: targets,
      isCancelled: () => {
        if (activeTabRef.current !== 'recorded') return true;
        if (activeSlugRef.current !== originSlug) return true;
        if (!orgMatchesSlugRef.current) return true;
        if (getCacheEpoch(activeQueryClient) !== originEpoch) return true;
        return captureCurrentOrg() !== originSlug;
      },
      onWarm: (targetId) =>
        triggerMeetingPrefetch(targetId, originSlug, originEpoch, {
          ignoreInvalidatedWithinStaleTime: true,
        }),
    });
    return () => handle.cancel();
  }, [
    activeQueryClient,
    listReadyForWarm,
    pageVisible,
    slug,
    cacheEpoch,
    warmFilterKey,
    idleWarmKey,
    triggerMeetingPrefetch,
  ]);
  const filteredReelSelection = useMemo(
    () => buildFilteredReelSelection(filteredMeetings),
    [filteredMeetings],
  );
  const currentFilterSnapshotJson = useMemo(
    () => JSON.stringify(snapshotMeetingFilterForSavedView(filter, sort)),
    [filter, sort],
  );
  const effectiveActiveSavedViewId = useMemo(() => {
    if (activeSavedViewId === null) return null;
    const match = savedViews.find((v) => v.id === activeSavedViewId);
    if (!match) return null;
    if (match.chip !== activeChip || match.groupBy !== groupBy) return null;
    if (JSON.stringify(match.filters) !== currentFilterSnapshotJson) return null;
    return match.id;
  }, [activeSavedViewId, savedViews, activeChip, groupBy, currentFilterSnapshotJson]);
  const activeFilterCount = countActiveMeetingFilters(filter);
  const filterGroupBadgeCount =
    activeFilterCount +
    (filter.mineOnly ? 1 : 0) +
    (filter.hasOpenActions ? 1 : 0) +
    (filter.dateRange !== 'all' ? 1 : 0) +
    (activeChip !== 'all' ? 1 : 0) +
    (groupBy !== 'none' ? 1 : 0);
  const filterOrSearchActive = hasActiveMeetingFilter(filter) || activeChip !== 'all';
  const hasAnyFilterOrGroup = filterOrSearchActive || groupBy !== 'none';

  const resetAllFiltersAndGrouping = () => {
    setFilter(EMPTY_MEETING_FILTER);
    setActiveChip('all');
    setGroupBy('none');
    setActiveSavedViewId(null);
  };

  const handleSelectChip = (chip: MeetingSmartChip) => {
    setActiveChip(chip);
    setActiveSavedViewId(null);
  };

  const handleGroupByChange = (nextGroupBy: MeetingHubGroupBy) => {
    setGroupBy(nextGroupBy);
    setActiveSavedViewId(null);
  };

  const handleSaveCurrentView = (name: string): SaveMeetingHubViewResult => {
    const result = saveMeetingHubView({
      orgSlug: slug,
      userId: currentUserId,
      name,
      chip: activeChip,
      groupBy,
      filter,
      sort,
    });
    if (result.ok) {
      setSavedViews(result.views);
      setActiveSavedViewId(result.view.id);
    } else if (result.reason !== 'missing_scope') {
      setSavedViews(result.views);
    }
    return result;
  };

  const handleApplySavedView = (view: MeetingHubSavedView) => {
    setActiveChip(view.chip);
    setGroupBy(view.groupBy);
    setFilter(applySavedViewFilters(view.filters));
    setSort(view.filters.sort ?? 'started_desc');
    setActiveSavedViewId(view.id);
  };

  const handleDeleteSavedView = (viewId: string): DeleteMeetingHubViewResult => {
    const result = deleteMeetingHubSavedView(slug, currentUserId, viewId);
    if (result.ok) {
      setSavedViews(result.views);
      if (activeSavedViewId === viewId) {
        setActiveSavedViewId(null);
      }
    } else if (result.reason !== 'missing_scope') {
      setSavedViews(result.views);
    }
    return result;
  };

  const handleCompileFilteredReel = (selection: FilteredReelSelection) => {
    if (!canCompileReel || selection.meetingIds.length === 0) return;
    void navigate({
      to: '/$slug/meetings/reel',
      params: { slug },
      search: { meetingIds: selection.meetingIdsParam },
    });
  };

  // Scoped Recorded-tab keyboard ergonomics: `/` focuses and selects #meeting-search, while `j`/`k` steps rows inside the DataTable without hijacking editable or overlay keys (WCAG 2.1.4).
  useEffect(() => {
    if (activeTab !== 'recorded' || modalOpen || settingsOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat || e.defaultPrevented || isImeComposing(e) || e.metaKey || e.ctrlKey || e.altKey) return;
      const active = document.activeElement instanceof Element ? document.activeElement : null;
      const targetEl = e.target instanceof Element ? e.target : null;

      if (e.key === '/') {
        if (isEditableOrInOverlay(active) || isEditableOrInOverlay(targetEl)) return;
        if (hasVisibleOpenOverlay()) return;
        const input = searchInputRef.current;
        if (!input || input.disabled || input.hasAttribute('hidden') || input.closest('[hidden], [inert]') !== null) return;
        if ('isConnected' in input && !input.isConnected) return;
        e.preventDefault();
        input.focus();
        input.select?.();
        return;
      }

      if (e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key !== 'j' && key !== 'k') return;
      const container = tableContainerRef.current;
      if (!container || !container.contains(active)) return;
      if (isEditableOrInOverlay(active) || isEditableOrInOverlay(targetEl)) return;
      if (hasVisibleOpenOverlay()) return;
      const links = Array.from(container.querySelectorAll<HTMLElement>('[data-meeting-row-link]'));
      if (links.length === 0) return;
      const idx = active instanceof HTMLElement ? links.indexOf(active) : -1;
      const nextIdx =
        key === 'j'
          ? idx === -1
            ? 0
            : Math.min(links.length - 1, idx + 1)
          : idx === -1
            ? links.length - 1
            : Math.max(0, idx - 1);
      e.preventDefault();
      links[nextIdx]?.focus();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [activeTab, modalOpen, settingsOpen]);

  const durationLabels = {
    hours: (hours: number) => t('duration.hours', { hours: String(hours) }),
    hoursMinutes: (hours: number, minutes: number) => t('duration.hoursMinutes', { hours: String(hours), minutes: String(minutes) }),
    minutes: (minutes: number) => t('duration.minutes', { minutes: String(minutes) }),
    seconds: (seconds: number) => t('duration.seconds', { seconds: String(seconds) }),
    empty: t('duration.empty'),
  };

  const activeChips: Array<{ key: string; label: string; clear: () => void }> = [];
  if (filter.search.trim() !== '') {
    activeChips.push({
      key: 'search',
      label: t('filters.searchChip', { value: filter.search.trim() }),
      clear: () => setFilter((cur) => ({ ...cur, search: '' })),
    });
  }
  if (filter.status !== 'all') {
    activeChips.push({
      key: 'status',
      label: `${t('filters.status')}: ${t(`status.${filter.status}`)}`,
      clear: () => setFilter((cur) => ({ ...cur, status: 'all' })),
    });
  }
  if (filter.visibility !== 'all') {
    activeChips.push({
      key: 'visibility',
      label: `${t('filters.visibility')}: ${filter.visibility === 'org' ? t('badgeOrg') : t('badgeAttendees')}`,
      clear: () => setFilter((cur) => ({ ...cur, visibility: 'all' })),
    });
  }
  if (filter.media !== 'all') {
    const mediaLabel =
      filter.media === 'audio'
        ? t('badgeAudio')
        : filter.media === 'video'
          ? t('badgeVideo')
          : t('badgeTranscript');
    activeChips.push({
      key: 'media',
      label: `${t('filters.media')}: ${mediaLabel}`,
      clear: () => setFilter((cur) => ({ ...cur, media: 'all' })),
    });
  }
  if (filter.label !== '') {
    activeChips.push({
      key: 'label',
      label: tLabels('filterChip', { value: filter.label }),
      clear: () => setFilter((cur) => ({ ...cur, label: '' })),
    });
  }
  if (filter.platform !== 'all') {
    activeChips.push({
      key: 'platform',
      label: `${t('filters.platform')}: ${t(`agenda.service.${filter.platform}`)}`,
      clear: () => setFilter((cur) => ({ ...cur, platform: 'all' })),
    });
  }
  if (filter.partyId !== '') {
    const partyName = entityChoices.parties.find((c) => c.id === filter.partyId)?.name ?? filter.partyId;
    activeChips.push({
      key: 'party',
      label: `${t('filters.party')}: ${partyName}`,
      clear: () => setFilter((cur) => ({ ...cur, partyId: '' })),
    });
  }
  if (filter.dealId !== '') {
    const dealName = entityChoices.deals.find((c) => c.id === filter.dealId)?.name ?? filter.dealId;
    activeChips.push({
      key: 'deal',
      label: `${t('filters.deal')}: ${dealName}`,
      clear: () => setFilter((cur) => ({ ...cur, dealId: '' })),
    });
  }
  if (filter.projectId !== '') {
    const projectName = entityChoices.projects.find((c) => c.id === filter.projectId)?.name ?? filter.projectId;
    activeChips.push({
      key: 'project',
      label: `${t('filters.project')}: ${projectName}`,
      clear: () => setFilter((cur) => ({ ...cur, projectId: '' })),
    });
  }
  if (filter.mineOnly) {
    activeChips.push({
      key: 'mine',
      label: t('filters.mineChip'),
      clear: () => setFilter((cur) => ({ ...cur, mineOnly: false })),
    });
  }
  if (filter.hasOpenActions) {
    activeChips.push({
      key: 'open-actions',
      label: t('filters.openActionsChip'),
      clear: () => setFilter((cur) => ({ ...cur, hasOpenActions: false })),
    });
  }
  if (filter.dateRange !== 'all') {
    const rangeLabel =
      filter.dateRange === '7d'
        ? t('filters.rangeChip7d')
        : filter.dateRange === '30d'
          ? t('filters.rangeChip30d')
          : t('filters.rangeChipThisMonth');
    activeChips.push({
      key: 'range',
      label: rangeLabel,
      clear: () => setFilter((cur) => ({ ...cur, dateRange: 'all' })),
    });
  }
  if (activeChip !== 'all') {
    activeChips.push({
      key: 'smart-chip',
      label: t('filters.smartChipLabel', { label: hubViewsCopy.chips[activeChip] }),
      clear: () => handleSelectChip('all'),
    });
  }
  if (groupBy !== 'none') {
    activeChips.push({
      key: 'group-by',
      label: t('filters.groupByChip', { label: hubViewsCopy.groupModes[groupBy] }),
      clear: () => handleGroupByChange('none'),
    });
  }

  const toggleTool = (tool: UtilityTool) => {
    askDeepLinkActiveRef.current = false;
    setAskDeepLinkActive(false);
    const next = activeTool === tool ? null : tool;
    if (next !== 'ask') clearAskToolUrl();
    setActiveTool(next);
    if (next !== null) {
      setOpenedTools((prev) => (prev.has(next) ? prev : new Set([...prev, next])));
    }
  };

  const compilationScope = useMemo<MeetingCompilationScope>(() => {
    if (filter.partyId !== '') {
      return {
        kind: 'party',
        targetId: filter.partyId,
        targetName: entityChoices?.parties?.find((c) => c.id === filter.partyId)?.name,
      };
    }
    if (filter.dealId !== '') {
      return {
        kind: 'deal',
        targetId: filter.dealId,
        targetName: entityChoices?.deals?.find((c) => c.id === filter.dealId)?.name,
      };
    }
    if (filter.projectId !== '') {
      return {
        kind: 'project',
        targetId: filter.projectId,
        targetName: entityChoices?.projects?.find((c) => c.id === filter.projectId)?.name,
      };
    }
    return {
      kind: 'hub',
      targetName: filter.label !== '' ? filter.label : filter.search.trim() !== '' ? filter.search.trim() : undefined,
    };
  }, [filter.partyId, filter.dealId, filter.projectId, filter.label, filter.search, entityChoices]);

  const compilationSourceReady = entityFilterOn
    ? entityMeetingsQuery.data !== undefined
    : meetingsQuery.data !== undefined;

  const compilationCandidateMeetings = useMemo(() => {
    if (!compilationSourceReady) return undefined;
    if (filter.dateRange === 'all') return filteredMeetings;
    const undated = filterAndSortMeetings(
      listedMeetings,
      { ...filter, dateRange: 'all' },
      sort,
      labelsByMeeting,
      entityMatchIds,
      { currentUserId },
    );
    return filterMeetingsBySmartChip(undated, activeChip, { currentUserId });
  }, [
    compilationSourceReady,
    filter,
    filteredMeetings,
    listedMeetings,
    sort,
    labelsByMeeting,
    entityMatchIds,
    currentUserId,
    activeChip,
  ]);

  return (
    <div className="meetings-page-root space-y-3 px-4 pt-3 pb-6 md:px-6 md:pt-4 md:pb-24" data-testid="meetings-workspace">
      <div className="meetings-page-header">
        <PageHeader
          title={t('title')}
          subtitle={t('subtitle')}
          actions={
            <div className="flex flex-wrap items-center gap-2 lg:shrink-0 lg:flex-nowrap">
              <Menu>
                <MenuTrigger
                  data-testid="meetings-more-trigger"
                  aria-label={t('moreActionsAria')}
                  render={<Button type="button" variant="outline" className="max-md:min-h-11" />}
                >
                  {t('moreActions')}
                  <MenuChevron />
                </MenuTrigger>
                <MenuContent align="end" data-testid="meetings-more-menu">
                  {canCreate && (
                    <>
                      <MenuItem
                        data-testid="meetings-hub-start-instant"
                        onClick={() => setHubDialogMode('instant')}
                      >
                        {t('hub.startInstant')}
                      </MenuItem>
                      <MenuItem
                        data-testid="meetings-hub-join-by-link"
                        onClick={() => setHubDialogMode('join')}
                      >
                        {t('hub.joinByLink')}
                      </MenuItem>
                      <MenuItem
                        data-testid="meetings-hub-schedule"
                        onClick={() => setHubDialogMode('schedule')}
                      >
                        {t('hub.scheduleMeeting')}
                      </MenuItem>
                    </>
                  )}
                  <MenuItem
                    data-testid="meetings-hub-ai-minutes"
                    render={<Link to="/$slug/meetings/record" params={{ slug }} />}
                  >
                    {t('record.open')}
                  </MenuItem>
                  <MenuItem
                    data-testid="meetings-open-reel"
                    render={<Link to="/$slug/meetings/reel" params={{ slug }} />}
                  >
                    {getMeetingReelCopy(locale).entryButton}
                  </MenuItem>
                  {canCompileReel && (
                    <MenuItem
                      data-testid="meetings-open-insights"
                      render={<Link to="/$slug/meetings/insights" params={{ slug }} />}
                    >
                      {getTeamInsightsCopy(locale).entryButton}
                    </MenuItem>
                  )}
                  {canCompileReel && (
                    <MenuItem
                      data-testid="meetings-open-compilation-export"
                      disabled={!compilationSourceReady}
                      onClick={() => setExportDialogOpen(true)}
                    >
                      {COMPILATION_EXPORT_COPY[locale].triggerLabel}
                    </MenuItem>
                  )}
                </MenuContent>
              </Menu>
              <Button
                type="button"
                variant="outline"
                onClick={() => setSettingsOpen(true)}
                data-testid="meetings-settings-trigger"
                className="max-md:min-h-11"
              >
                {t('settingsTrigger')}
              </Button>
              <Button type="button" onClick={() => setModalOpen(true)} className="max-md:min-h-11">
                {t('new')}
              </Button>
            </div>
          }
        />
      </div>

      {/* Desktop Notetaker status & 1-click controls (visible only inside Ludy Desktop, #13825). */}
      <DesktopNotetakerBar />

      {/* Recordings a meeting platform finished (C1, #3173): the member's own, imported with a click; the copied audio is claimed on the next visit to any Meetings page. */}
      <ImportAutoClaim />

      {/* Hidden quick-action dialogs opened from the header "More" menu (#14037). */}
      <MeetingsHubQuickActionsBar
        slug={slug}
        orgRole={orgRole}
        currentUserId={currentUserId}
        members={orgQuery.data?.members}
        hideGrid
        dialogMode={hubDialogMode}
        onDialogModeChange={setHubDialogMode}
      />

      {canCompileReel && (
        <MeetingCompilationExportDialog
          slug={slug}
          orgId={orgQuery.data?.orgId}
          orgName={orgQuery.data?.name}
          orgRole={orgRole}
          orgMembers={orgQuery.data?.members}
          scope={compilationScope}
          initialDateRange={filter.dateRange}
          meetings={compilationCandidateMeetings}
          disabled={!compilationSourceReady}
          open={exportDialogOpen}
          onOpenChange={setExportDialogOpen}
          hideTrigger
          testId="meetings-open-compilation-export-dialog-trigger"
        />
      )}

      {/* Slim 1-line next-meeting banner shown ONLY on Recorded tab when a meeting is running now or upcoming today (#14037). */}
      {activeTab === 'recorded' && <MeetingsNextBanner slug={slug} />}

      <Tabs value={activeTab} onValueChange={handleTabChange} data-testid="meetings-tabs" className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TabsList ref={tabsListRef} className="meetings-tablist-scroll min-w-0 flex-1 justify-start sm:flex-initial">
            <TabsTrigger value="recorded" className="flex-none shrink-0" data-testid="meetings-tab-recorded">
              <span>{t('tabs.recorded')}</span>
              {meetingsQuery.data !== undefined && (
                <Badge variant="secondary" className="tabular-nums">
                  {f.number(allMeetings.length)}
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger value="today" className="flex-none shrink-0" data-testid="meetings-tab-today">
              <span>{t('tabs.today')}</span>
              {todayAgendaQuery.data?.enabled && todayAgendaQuery.data.items.length > 0 && (
                <Badge variant="secondary" className="tabular-nums">
                  {f.number(todayAgendaQuery.data.items.length)}
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger value="upcoming" className="flex-none shrink-0" data-testid="meetings-tab-upcoming">
              <span>{t('tabs.upcoming')}</span>
              {upcomingAgendaQuery.data?.enabled && upcomingAgendaQuery.data.events.length > 0 && (
                <Badge variant="secondary" className="tabular-nums">
                  {f.number(upcomingAgendaQuery.data.events.length)}
                </Badge>
              )}
            </TabsTrigger>
            <TabsTrigger value="decisions" className="flex-none shrink-0" data-testid="meetings-tab-decisions">
              <span>{t('tabs.decisions')}</span>
            </TabsTrigger>
            <TabsTrigger value="actions" className="flex-none shrink-0" data-testid="meetings-tab-actions">
              <span>{t('tabs.actions')}</span>
              {totalOpenActions > 0 && (
                <Badge variant="secondary" className="tabular-nums">
                  {f.number(totalOpenActions)}
                </Badge>
              )}
            </TabsTrigger>
          </TabsList>

          {activeTab === 'recorded' && (
            <Popover open={toolsMenuOpen} onOpenChange={setToolsMenuOpen}>
              <PopoverTrigger
                data-testid="meetings-tools-trigger"
                aria-label={t('toolsMenuAria')}
                aria-expanded={toolsMenuOpen}
                render={
                  <Button
                    ref={toolsTriggerRef}
                    type="button"
                    variant={activeTool !== null && activeTool !== 'ask' ? 'secondary' : 'outline'}
                    size="sm"
                    className="meetings-tool-trigger shrink-0 max-md:min-h-11"
                  />
                }
              >
                {t('toolsMenu')}
              </PopoverTrigger>
              <PopoverContent align="end" data-testid="meetings-tools-popover" className="w-56 space-y-1 p-2">
                <PopoverTitle className="px-2 py-1 text-xs font-medium text-muted-foreground">
                  {t('toolsMenuAria')}
                </PopoverTitle>
                <div className="flex flex-col gap-1">
                  <Button
                    type="button"
                    variant={activeTool === 'digest' ? 'secondary' : 'ghost'}
                    size="sm"
                    className="meetings-tool-trigger w-full justify-start max-md:min-h-11"
                    aria-expanded={activeTool === 'digest'}
                    aria-controls="meetings-tool-panel-digest"
                    data-testid="meetings-tool-digest"
                    onClick={() => {
                      toggleTool('digest');
                      setToolsMenuOpen(false);
                    }}
                  >
                    {t('tools.digest')}
                  </Button>
                  <Button
                    type="button"
                    variant={activeTool === 'customerVoice' ? 'secondary' : 'ghost'}
                    size="sm"
                    className="meetings-tool-trigger w-full justify-start max-md:min-h-11"
                    aria-expanded={activeTool === 'customerVoice'}
                    aria-controls="meetings-tool-panel-customer-voice"
                    data-testid="meetings-tool-customer-voice"
                    onClick={() => {
                      toggleTool('customerVoice');
                      setToolsMenuOpen(false);
                    }}
                  >
                    {t('tools.customerVoice')}
                  </Button>
                  <Button
                    type="button"
                    variant={activeTool === 'search' ? 'secondary' : 'ghost'}
                    size="sm"
                    className="meetings-tool-trigger w-full justify-start max-md:min-h-11"
                    aria-expanded={activeTool === 'search'}
                    aria-controls="meetings-tool-panel-search"
                    data-testid="meetings-tool-search"
                    onClick={() => {
                      toggleTool('search');
                      setToolsMenuOpen(false);
                    }}
                  >
                    {t('tools.search')}
                  </Button>
                  <Button
                    type="button"
                    variant={activeTool === 'trackers' ? 'secondary' : 'ghost'}
                    size="sm"
                    className="meetings-tool-trigger w-full justify-start max-md:min-h-11"
                    aria-expanded={activeTool === 'trackers'}
                    aria-controls="meetings-tool-panel-trackers"
                    data-testid="meetings-tool-trackers"
                    onClick={() => {
                      toggleTool('trackers');
                      setToolsMenuOpen(false);
                    }}
                  >
                    {t('tools.trackers')}
                  </Button>
                  {canSeeLoad && (
                    <Button
                      type="button"
                      variant={activeTool === 'load' ? 'secondary' : 'ghost'}
                      size="sm"
                      className="meetings-tool-trigger w-full justify-start max-md:min-h-11"
                      aria-expanded={activeTool === 'load'}
                      aria-controls="meetings-tool-panel-load"
                      data-testid="meetings-tool-load"
                      onClick={() => {
                        toggleTool('load');
                        setToolsMenuOpen(false);
                      }}
                    >
                      {t('tools.load')}
                    </Button>
                  )}
                </div>
              </PopoverContent>
            </Popover>
          )}
        </div>

        <TabsContent value="recorded" className="space-y-3 pt-1">
          <PlatformRecordings slug={slug} />

          {/* Expanded tool panel (0px height when closed; supports ?tool=ask deep-link without a standalone toolbar button). */}
          <div className={activeTool === null ? 'hidden' : 'space-y-2'} data-testid="meetings-tool-panels">
            {activeTool !== null && (
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid="meetings-tool-close"
                  className="text-muted-foreground hover:text-foreground max-md:min-h-11"
                  onClick={() => {
                    askDeepLinkActiveRef.current = false;
                    setAskDeepLinkActive(false);
                    clearAskToolUrl();
                    setActiveTool(null);
                    toolsTriggerRef.current?.focus?.({ preventScroll: true });
                  }}
                >
                  {t('closeTool')}
                </Button>
              </div>
            )}
            <div id="meetings-tool-panel-digest" hidden={activeTool !== 'digest'}>
              {openedTools.has('digest') && <MeetingDigest slug={slug} />}
            </div>
            <div id="meetings-tool-panel-customer-voice" hidden={activeTool !== 'customerVoice'}>
              {openedTools.has('customerVoice') && <MeetingCustomerVoice slug={slug} />}
            </div>
            <div id="meetings-tool-panel-ask" ref={askPanelRef} hidden={activeTool !== 'ask'} className="rounded-lg border border-border bg-card p-4">
              {openedTools.has('ask') && <MeetingAsk slug={slug} />}
            </div>
            <div id="meetings-tool-panel-search" hidden={activeTool !== 'search'} className="rounded-lg border border-border bg-card p-4">
              {openedTools.has('search') && <MeetingSearch slug={slug} label={filter.label} />}
            </div>
            <div id="meetings-tool-panel-trackers" hidden={activeTool !== 'trackers'}>
              {openedTools.has('trackers') && <TrackersWeek slug={slug} />}
            </div>
            {canSeeLoad && (
              <div id="meetings-tool-panel-load" hidden={activeTool !== 'load'}>
                {openedTools.has('load') && <MeetingLoad slug={slug} />}
              </div>
            )}
          </div>

          <div className="space-y-1.5">
            <FilterBar
              variant="embedded"
              data-testid="meetings-toolbar"
              className="meetings-filter-bar rounded-lg border border-border"
              search={
                <div className="min-w-0 w-full basis-full sm:w-auto sm:flex-1 sm:basis-40 sm:max-w-sm">
                  <Label htmlFor="meeting-search" className="sr-only">
                    {t('searchLabel')}
                  </Label>
                  <Input
                    ref={searchInputRef}
                    id="meeting-search"
                    type="search"
                    placeholder={t('searchPlaceholder')}
                    value={filter.search}
                    onChange={(e) => setFilter((cur) => ({ ...cur, search: e.target.value }))}
                    onKeyDown={(e) => {
                      if (e.key !== 'Escape' || e.defaultPrevented || isImeComposing(e) || e.metaKey || e.ctrlKey || e.altKey) {
                        return;
                      }
                      e.preventDefault();
                      if (filter.search !== '') {
                        setFilter((cur) => (cur.search === '' ? cur : { ...cur, search: '' }));
                      } else {
                        e.currentTarget.blur();
                      }
                    }}
                    onBlur={flushSearchUrlSync}
                    className="max-md:min-h-11"
                  />
                </div>
              }
              filters={
                <MeetingsFilterGroupPopover
                  filter={filter}
                  setFilter={setFilter}
                  badgeCount={filterGroupBadgeCount}
                  labelChoices={labelChoices}
                  entityChoices={entityChoices}
                  activeChip={activeChip}
                  smartChipCounts={smartChipCounts}
                  onSelectChip={handleSelectChip}
                  groupBy={groupBy}
                  onGroupByChange={handleGroupByChange}
                  savedViews={savedViews}
                  activeSavedViewId={effectiveActiveSavedViewId}
                  canSaveViews={savedViewsStorageKey !== null}
                  onSaveView={handleSaveCurrentView}
                  onApplySavedView={handleApplySavedView}
                  onDeleteSavedView={handleDeleteSavedView}
                  canCompileReel={canCompileReel}
                  reelSelection={filteredReelSelection}
                  onCompileFilteredReel={handleCompileFilteredReel}
                  onResetAll={resetAllFiltersAndGrouping}
                  hasAnyActive={hasAnyFilterOrGroup}
                />
              }
              actions={
                <NativeSelect
                  id="meeting-sort"
                  aria-label={t('sort.label')}
                  className="[&_select]:max-md:min-h-11"
                  value={sort}
                  onChange={(e) => setSort(e.target.value as MeetingSort)}
                >
                  <NativeSelectOption value="started_desc">{t('sort.startedDesc')}</NativeSelectOption>
                  <NativeSelectOption value="started_asc">{t('sort.startedAsc')}</NativeSelectOption>
                  <NativeSelectOption value="title_asc">{t('sort.titleAsc')}</NativeSelectOption>
                  <NativeSelectOption value="duration_desc">{t('sort.durationDesc')}</NativeSelectOption>
                </NativeSelect>
              }
              activeChips={
                activeChips.length > 0 && meetingsQuery.data !== undefined ? (
                  <div className="flex flex-wrap items-center gap-2">
                    {activeChips.map((chip) => (
                      <button
                        key={chip.key}
                        type="button"
                        onClick={chip.clear}
                        aria-label={t('filters.removeChip', { label: chip.label })}
                        className="meetings-filter-chip inline-flex min-h-6 max-md:min-h-11 items-center gap-1.5 rounded-full border border-border bg-muted/50 px-2.5 py-0.5 text-xs text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                        data-testid={`meetings-chip-${chip.key}`}
                      >
                        <span>{chip.label}</span>
                        <span aria-hidden="true">×</span>
                      </button>
                    ))}
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="max-md:min-h-11 text-muted-foreground hover:text-foreground"
                      data-testid="meetings-quick-triage-reset"
                      onClick={resetAllFiltersAndGrouping}
                    >
                      {t('filters.reset')}
                    </Button>
                  </div>
                ) : undefined
              }
            />
            <p
              role="status"
              className={filterOrSearchActive && meetingsQuery.data !== undefined ? 'text-xs text-muted-foreground' : 'sr-only'}
              data-testid="meetings-filtered-count"
            >
              {filterOrSearchActive && meetingsQuery.data !== undefined
                ? t('filters.showingCount', { shown: f.number(filteredMeetings.length), total: f.number(allMeetings.length) })
                : ''}
            </p>
          </div>

          {meetingsQuery.isPending && !meetingsQuery.error ? (
            <div className="meetings-shimmer" data-testid="meetings-list-skeleton">
              <ListSkeleton />
            </div>
          ) : meetingsQuery.error ? (
            <LoadError error={meetingsQuery.error} refetch={meetingsQuery.refetch} isFetching={meetingsQuery.isFetching} />
          ) : allMeetings.length === 0 ? (
            <div className="space-y-4">
              {sampleStatusQuery.data && !sampleStatusQuery.data.dismissed && (
                <Card data-testid="sample-meeting-card">
                  <CardHeader>
                    <div className="flex flex-wrap items-center gap-2">
                      <Badge variant="secondary" data-testid="sample-meeting-badge">
                        {t('sample.badge')}
                      </Badge>
                      <CardTitle role="heading" aria-level={2}>
                        <Link
                          to="/$slug/meetings/sample"
                          params={{ slug }}
                          className="inline-flex items-center rounded-sm underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 max-md:min-h-11"
                        >
                          {sampleMeeting.title}
                        </Link>
                      </CardTitle>
                    </div>
                    <CardDescription>{t('sample.cardHint')}</CardDescription>
                  </CardHeader>
                  <CardContent className="space-y-3">
                    <p className="text-sm text-foreground">{sampleMeeting.summary}</p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Link
                        to="/$slug/meetings/sample"
                        params={{ slug }}
                        className={buttonVariants({ variant: 'outline', className: 'max-md:min-h-11' })}
                        data-testid="sample-meeting-open"
                      >
                        {t('sample.open')}
                      </Link>
                      <Button
                        type="button"
                        variant="outline"
                        onClick={() => dismissSampleMutation.mutate()}
                        disabled={dismissSampleMutation.isPending}
                        className="max-md:min-h-11"
                        data-testid="sample-meeting-dismiss"
                      >
                        {dismissSampleMutation.isPending ? t('sample.removing') : t('sample.remove')}
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              )}
              <Empty
                title={t('empty')}
                hint={t('emptyHint')}
                action={
                  <Button type="button" variant="outline" onClick={() => setModalOpen(true)} className="max-md:min-h-11">
                    {t('new')}
                  </Button>
                }
              />
            </div>
          ) : filteredMeetings.length === 0 ? (
            <Empty
              title={t('filters.emptyTitle')}
              hint={t('filters.emptyHint')}
              action={
                <Button
                  type="button"
                  variant="outline"
                  onClick={resetAllFiltersAndGrouping}
                  className="max-md:min-h-11"
                  data-testid="meetings-clear-filters"
                >
                  {t('filters.reset')}
                </Button>
              }
            />
          ) : (
            <div ref={tableContainerRef}>
              {(() => {
                const tableHead = [t('table.colMeeting'), t('table.colWhen'), t('table.colSummary'), t('table.colRetention')];
                const renderMeetingRow = (m: MeetingListItem, index: number) => {
                  const duration = m.lengthSeconds === null ? null : formatMeetingDuration(m.lengthSeconds, durationLabels);
                  const rowLabels = sliceMeetingRowBadges(labelsByMeeting.get(m.id) ?? []);
                  const rowLinks = sliceMeetingRowBadges(m.links ?? []);
                  const totalOverflow = rowLabels.overflowCount + rowLinks.overflowCount;
                  const mediaLabels = [
                    m.hasAudio ? t('badgeAudio') : null,
                    m.hasVideo ? t('badgeVideo') : null,
                    m.hasTranscript ? t('badgeTranscript') : null,
                  ].filter((item): item is string => item !== null);
                  return (
                    <TableRow
                      key={m.id}
                      data-testid="meeting-row"
                      className={index >= 8 ? 'meetings-list-row' : undefined}
                      onPointerEnter={(e) => {
                        if (e.pointerType === 'touch') return;
                        scheduleMeetingPrefetch(m.id);
                      }}
                      onPointerLeave={() => cancelMeetingPrefetch(m.id)}
                      onFocus={(e) => {
                        if (
                          typeof Node !== 'undefined' &&
                          e.relatedTarget instanceof Node &&
                          typeof e.currentTarget.contains === 'function' &&
                          e.currentTarget.contains(e.relatedTarget)
                        ) {
                          return;
                        }
                        const targetEl =
                          typeof Element !== 'undefined' && e.target instanceof Element ? e.target : null;
                        if (targetEl?.closest?.('[data-slot="popover-content"]')) return;
                        scheduleMeetingPrefetch(m.id);
                      }}
                      onBlur={(e) => {
                        if (
                          typeof Node !== 'undefined' &&
                          e.relatedTarget instanceof Node &&
                          typeof e.currentTarget.contains === 'function' &&
                          e.currentTarget.contains(e.relatedTarget)
                        ) {
                          return;
                        }
                        cancelMeetingPrefetch(m.id);
                      }}
                    >
                      <TableCell data-label={t('table.colMeeting')}>
                        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
                          <Link
                            data-meeting-row-link
                            to="/$slug/meetings/$id"
                            params={{ slug, id: m.id }}
                            onClickCapture={() => cancelMeetingPrefetch(m.id)}
                            className="inline-flex min-w-0 max-w-full max-md:min-h-11 items-center rounded-sm font-semibold text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                          >
                            <span className="min-w-0 break-words">{m.title}</span>
                          </Link>
                          <Badge variant={STATUS_VARIANTS[m.status] ?? 'outline'}>{t(`status.${m.status}`)}</Badge>
                          {m.platform && <Badge variant="outline">{t(`agenda.service.${m.platform}`)}</Badge>}
                          {rowLabels.visible.map((label) => (
                            <Badge key={label} variant="secondary" className="h-auto max-w-full whitespace-normal break-words py-0.5" data-testid="meeting-row-label">
                              {label}
                            </Badge>
                          ))}
                          {rowLinks.visible.map((link) => (
                            <Badge
                              key={`${link.kind}:${link.id}`}
                              variant="outline"
                              className="h-auto max-w-full whitespace-normal break-words py-0.5"
                              data-testid="meeting-row-entity-badge"
                              data-link-kind={link.kind}
                            >
                              <span className="sr-only">{t(`filters.kind.${link.kind}`)}: </span>
                              {link.name}
                            </Badge>
                          ))}
                          {totalOverflow > 0 && (
                            <Popover>
                              <PopoverTrigger
                                data-testid="meeting-row-more-badges"
                                aria-label={t('table.moreBadgesAria', { count: String(totalOverflow), title: m.title })}
                                render={<Button type="button" variant="outline" size="xs" className="max-md:min-h-11 max-md:min-w-11 tabular-nums" />}
                              >
                                {`+${totalOverflow}`}
                              </PopoverTrigger>
                              <PopoverContent data-testid="meeting-row-more-popover" align="start" className="w-72 space-y-3">
                                <PopoverTitle>{t('table.moreBadgesTitle')}</PopoverTitle>
                                {rowLabels.overflow.length > 0 && (
                                  <div className="space-y-1.5">
                                    <p className="text-xs font-medium text-subtle-foreground">{t('table.moreLabelsHeading')}</p>
                                    <div className="flex flex-wrap gap-1.5">
                                      {rowLabels.overflow.map((label) => (
                                        <Badge key={label} variant="secondary" className="h-auto max-w-full whitespace-normal break-words py-0.5">
                                          {label}
                                        </Badge>
                                      ))}
                                    </div>
                                  </div>
                                )}
                                {rowLinks.overflow.length > 0 && (
                                  <div className="space-y-1.5">
                                    <p className="text-xs font-medium text-subtle-foreground">{t('table.moreLinksHeading')}</p>
                                    <div className="flex flex-wrap gap-1.5">
                                      {rowLinks.overflow.map((link) => (
                                        <Badge
                                          key={`${link.kind}:${link.id}`}
                                          variant="outline"
                                          className="h-auto max-w-full whitespace-normal break-words py-0.5"
                                          data-link-kind={link.kind}
                                        >
                                          <span className="sr-only">{t(`filters.kind.${link.kind}`)}: </span>
                                          {link.name}
                                        </Badge>
                                      ))}
                                    </div>
                                  </div>
                                )}
                              </PopoverContent>
                            </Popover>
                          )}
                        </div>
                      </TableCell>
                      <TableCell data-label={t('table.colWhen')} className="text-xs text-muted-foreground tabular-nums">
                        <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
                          <span className="text-foreground">{f.dateTime(m.startedAt ?? m.createdAt)}</span>
                          {duration && <span className="font-mono tabular-nums">{duration}</span>}
                        </span>
                      </TableCell>
                      <TableCell data-label={t('table.colSummary')}>
                        <div className="min-w-0 max-w-full space-y-1">
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                            <span className="text-xs text-muted-foreground tabular-nums">
                              {`${m.visibility === 'org' ? t('badgeOrg') : t('badgeAttendees')} · ${t('table.readersCount', { count: m.readersCount })}`}
                            </span>
                            {(m.openActionCount ?? 0) > 0 && (
                              <Badge variant="warning" className="tabular-nums" data-testid="meeting-row-open-actions">
                                {t('table.openActionsCount', { count: m.openActionCount ?? 0 })}
                              </Badge>
                            )}
                          </div>
                          {mediaLabels.length > 0 && (
                            <p className="text-xs text-subtle-foreground">{mediaLabels.join(' · ')}</p>
                          )}
                        </div>
                      </TableCell>
                      <TableCell data-label={t('table.colRetention')} className="text-xs text-muted-foreground tabular-nums">
                        {f.date(m.audioRetentionDate)}
                      </TableCell>
                    </TableRow>
                  );
                };

                if (groupBy === 'none') {
                  return (
                    <DataTable stacked head={tableHead}>
                      {filteredMeetings.map((m: MeetingListItem, index: number) => renderMeetingRow(m, index))}
                    </DataTable>
                  );
                }

                let rowOffset = 0;
                return (
                  <div className="space-y-4" data-testid="meetings-grouped-list">
                    {groupedMeetings.map((group) => {
                      if (group.key === 'all') return null;
                      const heading = hubViewsCopy.groupHeadings[group.key];
                      const startOffset = rowOffset;
                      rowOffset += group.items.length;
                      return (
                        <section
                          key={group.key}
                          aria-label={heading}
                          data-testid={`meetings-group-${group.key}`}
                          className="space-y-2"
                        >
                          <div className="flex items-center gap-2">
                            <h2 className="text-sm font-semibold text-foreground">{heading}</h2>
                            <Badge variant="secondary" className="tabular-nums" data-testid={`meetings-group-count-${group.key}`}>
                              {f.number(group.items.length)}
                            </Badge>
                          </div>
                          <DataTable stacked head={tableHead}>
                            {group.items.map((m, idx) => renderMeetingRow(m, startOffset + idx))}
                          </DataTable>
                        </section>
                      );
                    })}
                  </div>
                );
              })()}
            </div>
          )}
        </TabsContent>

        <TabsContent value="today" className="pt-2">
          <TodayAgenda slug={slug} showUnconfiguredHint />
        </TabsContent>

        <TabsContent value="upcoming" className="pt-2">
          <UpcomingAgenda slug={slug} showUnconfiguredHint />
        </TabsContent>

        <TabsContent value="decisions" className="pt-2">
          <MeetingDecisions slug={slug} />
        </TabsContent>

        <TabsContent value="actions" className="pt-2">
          <MeetingOpenActions slug={slug} />
        </TabsContent>
      </Tabs>

      {/* Settings Drawer */}
      <Sheet open={settingsOpen} onOpenChange={handleSettingsOpenChange}>
        <SheetContent closeLabel={t('settingsDrawer.close')} data-testid="meetings-settings-sheet" className="sm:max-w-lg">
          <SheetHeader>
            <SheetTitle>{t('settingsDrawer.title')}</SheetTitle>
            <SheetDescription>{t('settingsDrawer.description')}</SheetDescription>
          </SheetHeader>
          <SheetBody className="space-y-4">
            {settingsOpen && (
              <>
                <SummaryMailSetting />
                <RetentionSettingsCard />
                <ConsentPolicyCard />
                {orgQuery.data?.slug === slug && (orgQuery.data.role === 'owner' || orgQuery.data.role === 'admin') && (
                  <>
                    <MinutesTemplatesCard key={`minutes-templates:${slug}`} />
                    <GlossaryCard key={`glossary:${slug}`} />
                  </>
                )}
                <MinutesEsignCard />
                <MinutesLinkSwitchCard slug={slug} />
                <HrMinutesAttachSwitchCard />
                <MeetingHookCard />
                <MinutesChannelsCard />
              </>
            )}
          </SheetBody>
        </SheetContent>
      </Sheet>

      {/* New Meeting FormPanel with Mandatory Consent Gate */}
      {modalOpen && (
        <NewMeetingFormPanel
          key={slug}
          orgSlug={slug}
          onClose={() => setModalOpen(false)}
          onCreated={(meetingId) => {
            setModalOpen(false);
            void navigate({ to: '/$slug/meetings/$id', params: { slug, id: meetingId } });
          }}
        />
      )}
    </div>
  );
}
