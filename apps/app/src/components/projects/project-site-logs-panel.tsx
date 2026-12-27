// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 39B Slice 2 (#12337): Internal Daily Site Log Studio.
// Mounted in the `site_logs` tab of Project Detail (`apps/app/src/routes/projects.tsx`).
// Supports daily log CRUD, weather/crew/summary/workCompleted, internal-only blockers & safetyNotes,
// optimistic-concurrency publish/unpublish with expectedUpdatedAt, before/after/progress/issue photo
// manager (<= 10 MiB PNG/JPEG/WebP, max 20/log), Before vs. After side-by-side compare, lightbox
// with clean URL.revokeObjectURL lifecycle, and advisorSlot for Wave 39B Slice 3.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
} from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  PROJECT_SITE_LOG_BLOCKERS_MAX,
  PROJECT_SITE_LOG_CREW_COUNT_MAX,
  PROJECT_SITE_LOG_LIST_LIMIT_MAX,
  PROJECT_SITE_LOG_PHOTO_CAPTION_MAX,
  PROJECT_SITE_LOG_PHOTO_KINDS,
  PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG,
  PROJECT_SITE_LOG_SAFETY_NOTES_MAX,
  PROJECT_SITE_LOG_SUMMARY_MAX,
  PROJECT_SITE_LOG_TITLE_MAX,
  PROJECT_SITE_LOG_WEATHERS,
  PROJECT_SITE_LOG_WORK_COMPLETED_MAX,
  vietnamToday,
  type ProjectSiteLogDetail,
  type ProjectSiteLogItem,
  type ProjectSiteLogListResult,
  type ProjectSiteLogPhotoItem,
  type ProjectSiteLogPhotoKind,
  type ProjectSiteLogStatus,
  type ProjectSiteLogSummary,
  type ProjectSiteLogWeather,
  type ProjectStatus,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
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
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Switch } from '@ludy/ui/components/switch';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import type { Locale } from '../../i18n/locale.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { triggerBlobDownload } from '../../lib/attachments.ts';
import { formatFileSize } from '../../lib/format.ts';
import {
  PROJECT_SITE_LOG_PHOTO_ACCEPT_ATTR,
  fetchProjectSiteLogPhotoBlob,
  siteLogPhotoKindBadgeVariant,
  siteLogStatusBadgeVariant,
  siteLogWeatherBadgeVariant,
  uploadProjectSiteLogPhoto,
  validateProjectSiteLogPhotoFile,
  type AuthenticatedSiteLogApiFetch,
  type ProjectSiteLogPhotoValidationReason,
} from '../../lib/project-site-logs.ts';
import { toast } from '../../lib/toast.ts';
import { Empty, ErrorText, ListSkeleton } from '../ui.tsx';

export interface ProjectSiteLogsAdvisorContext {
  projectId: string;
  selectedLog: ProjectSiteLogDetail | null;
  summary: ProjectSiteLogSummary | null;
  onReload: () => void;
}

export interface ProjectSiteLogsPanelProps {
  slug: string;
  projectId: string;
  projectName: string;
  projectStatus: ProjectStatus;
  canWrite: boolean;
  canManage: boolean;
  currentUserId?: string | null | undefined;
  onOpenPortalTab?: (() => void) | undefined;
  advisorSlot?: ReactNode | ((ctx: ProjectSiteLogsAdvisorContext) => ReactNode) | undefined;
  initialListData?: ProjectSiteLogListResult | undefined;
  initialDetailData?: ProjectSiteLogDetail | undefined;
  doApiFetch?: AuthenticatedSiteLogApiFetch | undefined;
}

const STATUS_FILTERS: ReadonlyArray<'all' | ProjectSiteLogStatus> = ['all', 'draft', 'published'];
const VISIBILITY_FILTERS = ['all', 'portal_visible', 'internal_only'] as const;
type VisibilityFilter = (typeof VISIBILITY_FILTERS)[number];
const PHOTO_KIND_FILTERS: ReadonlyArray<'all' | ProjectSiteLogPhotoKind> = [
  'all',
  'before',
  'after',
  'progress',
  'issue',
];
const MAX_CONCURRENT_INTERNAL_PHOTO_FETCHES = 4;

function formatVietnamDay(iso: string | null | undefined, formatDate: (d: string) => string): string {
  if (!iso) return '';
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? '' : formatDate(vietnamToday(parsed));
}

function extractErrorCode(err: unknown): string | null {
  if (!err || typeof err !== 'object') return null;
  const e = err as { code?: unknown; status?: unknown; data?: { code?: unknown } };
  if (typeof e.data?.code === 'string' && e.data.code) return e.data.code;
  if (typeof e.code === 'string' && e.code) return e.code;
  return null;
}

function isConflictError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = extractErrorCode(err);
  if (code === 'CONFLICT') return true;
  const e = err as { status?: unknown; data?: { status?: unknown } };
  return e.status === 409 || e.data?.status === 409;
}

function photoValidationMessage(
  reason: ProjectSiteLogPhotoValidationReason,
  t: ReturnType<typeof useTranslations<'projects.siteLogs'>>,
): string {
  if (reason === 'empty') return t('errors.photoEmpty');
  if (reason === 'tooLarge') return t('errors.photoTooLarge');
  return t('errors.photoUnsupported');
}

// ---------------------------------------------------------------------------
// Create / Edit Site Log Dialog
// ---------------------------------------------------------------------------

interface SiteLogFormDialogProps {
  mode: 'create' | 'edit';
  siteLog: ProjectSiteLogItem | null;
  projectId: string;
  canManage: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (log: ProjectSiteLogItem, isNew: boolean) => void;
}

function SiteLogFormDialog({
  mode,
  siteLog,
  projectId,
  canManage,
  open,
  onOpenChange,
  onSaved,
}: SiteLogFormDialogProps) {
  const t = useTranslations('projects.siteLogs');
  const tc = useTranslations('common');

  const logDateId = useId();
  const titleId = useId();
  const weatherId = useId();
  const crewCountId = useId();
  const summaryId = useId();
  const workCompletedId = useId();
  const blockersId = useId();
  const safetyNotesId = useId();
  const portalVisibleId = useId();

  const [logDate, setLogDate] = useState(() => siteLog?.logDate ?? vietnamToday(new Date()));
  const [title, setTitle] = useState(() => siteLog?.title ?? '');
  const [weather, setWeather] = useState<ProjectSiteLogWeather>(() => siteLog?.weather ?? 'sunny');
  const [crewCountRaw, setCrewCountRaw] = useState(() => String(siteLog?.crewCount ?? 0));
  const [summary, setSummary] = useState(() => siteLog?.summary ?? '');
  const [workCompleted, setWorkCompleted] = useState(() => siteLog?.workCompleted ?? '');
  const [blockers, setBlockers] = useState(() => siteLog?.blockers ?? '');
  const [safetyNotes, setSafetyNotes] = useState(() => siteLog?.safetyNotes ?? '');
  const [portalVisible, setPortalVisible] = useState<boolean>(() => siteLog?.portalVisible ?? false);
  const [formError, setFormError] = useState<string | null>(null);
  const [dateExistsError, setDateExistsError] = useState(false);

  const initializedKeyRef = useRef<string | null>(null);
  const initialLogSnapshotRef = useRef<ProjectSiteLogItem | null>(null);

  useEffect(() => {
    if (!open) {
      initializedKeyRef.current = null;
      initialLogSnapshotRef.current = null;
      return;
    }
    const initKey = `${mode}:${siteLog?.id ?? 'new'}`;
    if (initializedKeyRef.current === initKey) return;
    initializedKeyRef.current = initKey;
    initialLogSnapshotRef.current = mode === 'edit' && siteLog ? { ...siteLog } : null;
    setLogDate(siteLog?.logDate ?? vietnamToday(new Date()));
    setTitle(siteLog?.title ?? '');
    setWeather(siteLog?.weather ?? 'sunny');
    setCrewCountRaw(String(siteLog?.crewCount ?? 0));
    setSummary(siteLog?.summary ?? '');
    setWorkCompleted(siteLog?.workCompleted ?? '');
    setBlockers(siteLog?.blockers ?? '');
    setSafetyNotes(siteLog?.safetyNotes ?? '');
    setPortalVisible(siteLog?.status === 'published' ? Boolean(siteLog.portalVisible) : false);
    setFormError(null);
    setDateExistsError(false);
  }, [open, siteLog, mode]);

  const createMutation = useMutation(
    orpc.projects.siteLogs.create.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.created'), 'success');
        onSaved(res.siteLog, true);
        onOpenChange(false);
      },
      onError: (err) => {
        if (extractErrorCode(err) === 'PROJECT_SITE_LOG_DATE_EXISTS') {
          setDateExistsError(true);
          setFormError(t('errors.dateExists'));
          return;
        }
        setDateExistsError(false);
        setFormError(errorMessage(err));
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.projects.siteLogs.update.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.updated'), 'success');
        onSaved(res.siteLog, false);
        onOpenChange(false);
      },
      onError: (err) => {
        if (extractErrorCode(err) === 'PROJECT_SITE_LOG_DATE_EXISTS') {
          setDateExistsError(true);
          setFormError(t('errors.dateExists'));
          return;
        }
        setDateExistsError(false);
        setFormError(errorMessage(err));
      },
    }),
  );

  const busy = createMutation.isPending || updateMutation.isPending;
  // Backend invariant: only published logs may have portalVisible=true.
  const canTogglePortalInDialog =
    canManage && mode === 'edit' && siteLog !== null && siteLog.status === 'published';

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmedDate = logDate.trim();
    const trimmedTitle = title.trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmedDate)) {
      setDateExistsError(false);
      setFormError(t('errors.dateRequired'));
      return;
    }
    if (!trimmedTitle) {
      setDateExistsError(false);
      setFormError(t('errors.titleRequired'));
      return;
    }
    const parsedCrew = crewCountRaw.trim() === '' ? 0 : Number(crewCountRaw);
    if (!Number.isInteger(parsedCrew) || parsedCrew < 0 || parsedCrew > PROJECT_SITE_LOG_CREW_COUNT_MAX) {
      setDateExistsError(false);
      setFormError(t('errors.crewCountInvalid'));
      return;
    }
    setFormError(null);
    setDateExistsError(false);

    if (mode === 'create') {
      createMutation.mutate({
        projectId,
        logDate: trimmedDate,
        title: trimmedTitle,
        weather,
        crewCount: parsedCrew,
        summary: summary.trim(),
        workCompleted: workCompleted.trim(),
        blockers: blockers.trim(),
        safetyNotes: safetyNotes.trim(),
        status: 'draft',
        portalVisible: false,
        idempotencyKey: crypto.randomUUID(),
      });
    } else if (siteLog) {
      const baseline = initialLogSnapshotRef.current ?? siteLog;
      const trimmedSummary = summary.trim();
      const trimmedWork = workCompleted.trim();
      const trimmedBlockers = blockers.trim();
      const trimmedSafety = safetyNotes.trim();
      const patch = {
        ...(trimmedDate !== baseline.logDate ? { logDate: trimmedDate } : {}),
        ...(trimmedTitle !== baseline.title ? { title: trimmedTitle } : {}),
        ...(weather !== baseline.weather ? { weather } : {}),
        ...(parsedCrew !== baseline.crewCount ? { crewCount: parsedCrew } : {}),
        ...(trimmedSummary !== baseline.summary ? { summary: trimmedSummary } : {}),
        ...(trimmedWork !== baseline.workCompleted ? { workCompleted: trimmedWork } : {}),
        ...(trimmedBlockers !== baseline.blockers ? { blockers: trimmedBlockers } : {}),
        ...(trimmedSafety !== baseline.safetyNotes ? { safetyNotes: trimmedSafety } : {}),
        ...(canTogglePortalInDialog && portalVisible !== baseline.portalVisible
          ? { portalVisible }
          : {}),
      };
      if (Object.keys(patch).length === 0) {
        onOpenChange(false);
        return;
      }
      updateMutation.mutate({
        projectId,
        siteLogId: siteLog.id,
        ...patch,
        idempotencyKey: crypto.randomUUID(),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        data-testid="site-log-form-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {mode === 'create' ? t('dialogs.createTitle') : t('dialogs.editTitle')}
          </DialogTitle>
          <DialogDescription>
            {mode === 'create' ? t('dialogs.createDescription') : t('dialogs.editDescription')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {formError && (
            <div data-testid={dateExistsError ? 'site-log-date-exists-error' : 'site-log-form-error'}>
              <ErrorText>{formError}</ErrorText>
            </div>
          )}

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor={logDateId}>{t('form.logDateLabel')}</Label>
              <Input
                id={logDateId}
                type="date"
                required
                value={logDate}
                onChange={(e) => {
                  setLogDate(e.target.value);
                  setDateExistsError(false);
                }}
                className="min-h-11"
                data-testid="site-log-form-date"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={weatherId}>{t('form.weatherLabel')}</Label>
              <NativeSelect
                id={weatherId}
                value={weather}
                onChange={(e) => setWeather(e.target.value as ProjectSiteLogWeather)}
                className="w-full [&>select]:min-h-11"
                data-testid="site-log-form-weather"
              >
                {PROJECT_SITE_LOG_WEATHERS.map((w) => (
                  <NativeSelectOption key={w} value={w}>
                    {t(`weather.${w}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={crewCountId}>{t('form.crewCountLabel')}</Label>
              <Input
                id={crewCountId}
                type="number"
                min={0}
                max={PROJECT_SITE_LOG_CREW_COUNT_MAX}
                value={crewCountRaw}
                onChange={(e) => setCrewCountRaw(e.target.value)}
                className="min-h-11 tabular-nums"
                data-testid="site-log-form-crew"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={titleId}>{t('form.titleLabel')}</Label>
            <Input
              id={titleId}
              required
              maxLength={PROJECT_SITE_LOG_TITLE_MAX}
              value={title}
              placeholder={t('form.titlePlaceholder')}
              onChange={(e) => setTitle(e.target.value)}
              className="min-h-11"
              data-testid="site-log-form-title"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={summaryId}>{t('form.summaryLabel')}</Label>
            <Textarea
              id={summaryId}
              rows={2}
              maxLength={PROJECT_SITE_LOG_SUMMARY_MAX}
              value={summary}
              placeholder={t('form.summaryPlaceholder')}
              onChange={(e) => setSummary(e.target.value)}
              data-testid="site-log-form-summary"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={workCompletedId}>{t('form.workCompletedLabel')}</Label>
            <Textarea
              id={workCompletedId}
              rows={3}
              maxLength={PROJECT_SITE_LOG_WORK_COMPLETED_MAX}
              value={workCompleted}
              placeholder={t('form.workCompletedPlaceholder')}
              onChange={(e) => setWorkCompleted(e.target.value)}
              data-testid="site-log-form-work-completed"
            />
          </div>

          <div className="space-y-3 rounded-lg border border-warning/40 bg-warning/5 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-medium text-foreground">{t('form.internalSectionTitle')}</p>
              <Badge variant="warning" data-testid="site-log-form-internal-badge">
                {t('badges.internalOnlyNeverShared')}
              </Badge>
            </div>

            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <Label htmlFor={blockersId}>{t('form.blockersLabel')}</Label>
                <Badge variant="outline">{t('badges.internalShort')}</Badge>
              </div>
              <Textarea
                id={blockersId}
                rows={2}
                maxLength={PROJECT_SITE_LOG_BLOCKERS_MAX}
                value={blockers}
                placeholder={t('form.blockersPlaceholder')}
                onChange={(e) => setBlockers(e.target.value)}
                data-testid="site-log-form-blockers"
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                <Label htmlFor={safetyNotesId}>{t('form.safetyNotesLabel')}</Label>
                <Badge variant="outline">{t('badges.internalShort')}</Badge>
              </div>
              <Textarea
                id={safetyNotesId}
                rows={2}
                maxLength={PROJECT_SITE_LOG_SAFETY_NOTES_MAX}
                value={safetyNotes}
                placeholder={t('form.safetyNotesPlaceholder')}
                onChange={(e) => setSafetyNotes(e.target.value)}
                data-testid="site-log-form-safety-notes"
              />
            </div>
          </div>

          <div className="flex items-start justify-between gap-3 rounded-lg border border-border bg-muted/20 p-3">
            <div className="space-y-0.5">
              <Label htmlFor={portalVisibleId}>{t('form.portalVisibleLabel')}</Label>
              <p className="text-xs text-muted-foreground">
                {!canManage
                  ? t('form.portalVisibleManagerOnly')
                  : canTogglePortalInDialog
                    ? t('form.portalVisibleHint')
                    : t('detail.portalShareDraftHint')}
              </p>
            </div>
            <Switch
              id={portalVisibleId}
              checked={canTogglePortalInDialog ? portalVisible : false}
              disabled={!canTogglePortalInDialog || busy}
              onCheckedChange={setPortalVisible}
              data-testid="site-log-form-portal-visible"
            />
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => onOpenChange(false)}
              disabled={busy}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              loading={busy}
              disabled={busy}
              data-testid="site-log-form-submit"
            >
              {mode === 'create' ? t('actions.create') : t('actions.saveChanges')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Edit Photo Dialog
// ---------------------------------------------------------------------------

interface SiteLogPhotoEditDialogProps {
  projectId: string;
  siteLogId: string;
  photo: ProjectSiteLogPhotoItem | null;
  canManage: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (photo: ProjectSiteLogPhotoItem) => void;
}

function SiteLogPhotoEditDialog({
  projectId,
  siteLogId,
  photo,
  canManage,
  open,
  onOpenChange,
  onSaved,
}: SiteLogPhotoEditDialogProps) {
  const t = useTranslations('projects.siteLogs');
  const tc = useTranslations('common');
  const kindId = useId();
  const captionId = useId();
  const visibleId = useId();

  const [photoKind, setPhotoKind] = useState<ProjectSiteLogPhotoKind>(() => photo?.photoKind ?? 'progress');
  const [caption, setCaption] = useState(() => photo?.caption ?? '');
  const [portalVisible, setPortalVisible] = useState<boolean>(() => photo?.portalVisible ?? false);
  const [formError, setFormError] = useState<string | null>(null);

  const initializedPhotoIdRef = useRef<string | null>(null);
  const initialPhotoSnapshotRef = useRef<ProjectSiteLogPhotoItem | null>(null);

  useEffect(() => {
    if (!open || !photo) {
      initializedPhotoIdRef.current = null;
      initialPhotoSnapshotRef.current = null;
      return;
    }
    if (initializedPhotoIdRef.current === photo.id) return;
    initializedPhotoIdRef.current = photo.id;
    initialPhotoSnapshotRef.current = { ...photo };
    setPhotoKind(photo.photoKind);
    setCaption(photo.caption);
    setPortalVisible(photo.portalVisible);
    setFormError(null);
  }, [open, photo]);

  const updatePhotoMutation = useMutation(
    orpc.projects.siteLogs.photoUpdate.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.photoUpdated'), 'success');
        onSaved(res.photo);
        onOpenChange(false);
      },
      onError: (err) => {
        setFormError(errorMessage(err));
      },
    }),
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!photo) return;
    setFormError(null);
    const baseline = initialPhotoSnapshotRef.current ?? photo;
    const trimmedCaption = caption.trim();
    const patch = {
      ...(photoKind !== baseline.photoKind ? { photoKind } : {}),
      ...(trimmedCaption !== baseline.caption ? { caption: trimmedCaption } : {}),
      ...(canManage && portalVisible !== baseline.portalVisible ? { portalVisible } : {}),
    };
    if (Object.keys(patch).length === 0) {
      onOpenChange(false);
      return;
    }
    updatePhotoMutation.mutate({
      projectId,
      siteLogId,
      photoId: photo.id,
      ...patch,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent closeLabel={tc('close')} className="sm:max-w-md" data-testid="site-log-photo-edit-dialog">
        <DialogHeader>
          <DialogTitle>{t('dialogs.editPhotoTitle')}</DialogTitle>
          <DialogDescription>{photo?.filename ?? ''}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {formError && <ErrorText>{formError}</ErrorText>}

          <div className="space-y-1.5">
            <Label htmlFor={kindId}>{t('photos.kindLabel')}</Label>
            <NativeSelect
              id={kindId}
              value={photoKind}
              onChange={(e) => setPhotoKind(e.target.value as ProjectSiteLogPhotoKind)}
              className="w-full [&>select]:min-h-11"
              data-testid="site-log-photo-edit-kind"
            >
              {PROJECT_SITE_LOG_PHOTO_KINDS.map((k) => (
                <NativeSelectOption key={k} value={k}>
                  {t(`photoKind.${k}`)}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={captionId}>{t('photos.captionLabel')}</Label>
            <Textarea
              id={captionId}
              rows={2}
              maxLength={PROJECT_SITE_LOG_PHOTO_CAPTION_MAX}
              value={caption}
              placeholder={t('photos.captionPlaceholder')}
              onChange={(e) => setCaption(e.target.value)}
              data-testid="site-log-photo-edit-caption"
            />
          </div>

          <div className="flex items-start justify-between gap-3 rounded-lg border border-border bg-muted/20 p-3">
            <div className="space-y-0.5">
              <Label htmlFor={visibleId}>{t('photos.portalVisibleLabel')}</Label>
              <p className="text-xs text-muted-foreground">
                {canManage ? t('photos.portalVisibleHint') : t('photos.portalVisibleManagerOnly')}
              </p>
            </div>
            <Switch
              id={visibleId}
              checked={portalVisible}
              disabled={!canManage || updatePhotoMutation.isPending}
              onCheckedChange={setPortalVisible}
              data-testid="site-log-photo-edit-portal-visible"
            />
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => onOpenChange(false)}
              disabled={updatePhotoMutation.isPending}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              loading={updatePhotoMutation.isPending}
              disabled={updatePhotoMutation.isPending}
              data-testid="site-log-photo-edit-submit"
            >
              {t('actions.saveChanges')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Main Panel: ProjectSiteLogsPanel
// ---------------------------------------------------------------------------

export function ProjectSiteLogsPanel({
  slug,
  projectId,
  projectName,
  projectStatus,
  canWrite,
  canManage,
  currentUserId,
  onOpenPortalTab,
  advisorSlot,
  initialListData,
  initialDetailData,
  doApiFetch,
}: ProjectSiteLogsPanelProps) {
  const t = useTranslations('projects.siteLogs');
  const tc = useTranslations('common');
  const locale = useLocale() as Locale;
  const f = useFormat();
  const queryClient = useQueryClient();

  const statusFilterId = useId();
  const visibilityFilterId = useId();
  const fromDateId = useId();
  const toDateId = useId();
  const uploadFileId = useId();
  const uploadKindId = useId();
  const uploadCaptionId = useId();
  const uploadPortalVisibleId = useId();

  const [statusFilter, setStatusFilter] = useState<'all' | ProjectSiteLogStatus>('all');
  const [visibilityFilter, setVisibilityFilter] = useState<VisibilityFilter>('all');
  const [fromDate, setFromDate] = useState('');
  const [toDate, setToDate] = useState('');
  const [selectedLogId, setSelectedLogId] = useState<string>(
    () => initialDetailData?.siteLog.id ?? initialListData?.items[0]?.id ?? '',
  );
  const [recentSavedLog, setRecentSavedLog] = useState<ProjectSiteLogItem | null>(null);
  const pendingSelectedIdRef = useRef<string | null>(null);
  const pendingListUpdatedAtRef = useRef<number | null>(null);

  const [formDialogOpen, setFormDialogOpen] = useState(false);
  const [formDialogMode, setFormDialogMode] = useState<'create' | 'edit'>('create');
  const [deleteTargetLog, setDeleteTargetLog] = useState<{
    id: string;
    title: string;
    logDate: string;
  } | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [conflictError, setConflictError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const selectedLogIdRef = useRef(selectedLogId);
  selectedLogIdRef.current = selectedLogId;
  const scopeKeyRef = useRef(`${slug}:${projectId}`);
  const filterKeyRef = useRef(`${statusFilter}|${visibilityFilter}|${fromDate}|${toDate}`);

  // Photo upload & manager state
  const [photoKindFilter, setPhotoKindFilter] = useState<'all' | ProjectSiteLogPhotoKind>('all');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadPhotoKind, setUploadPhotoKind] = useState<ProjectSiteLogPhotoKind>('progress');
  const [uploadCaption, setUploadCaption] = useState('');
  const [uploadPortalVisible, setUploadPortalVisible] = useState(false);
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [editingPhoto, setEditingPhoto] = useState<ProjectSiteLogPhotoItem | null>(null);
  const [confirmDeletePhotoId, setConfirmDeletePhotoId] = useState<string | null>(null);
  const [lightboxPhotoId, setLightboxPhotoId] = useState<string | null>(null);
  const [compareBeforeIdx, setCompareBeforeIdx] = useState(0);
  const [compareAfterIdx, setCompareAfterIdx] = useState(0);

  // Managed authenticated photo object URLs with guaranteed revocation on change/unmount
  const [photoBlobMap, setPhotoBlobMap] = useState<
    Record<string, { url: string | null; blob: Blob | null; loading: boolean; error: boolean }>
  >({});
  const [photoRetryTickById, setPhotoRetryTickById] = useState<Record<string, number>>({});
  const objectUrlMapRef = useRef<Map<string, string>>(new Map());
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    const urlMap = objectUrlMapRef.current;
    return () => {
      mountedRef.current = false;
      for (const url of urlMap.values()) {
        URL.revokeObjectURL(url);
      }
      urlMap.clear();
    };
  }, []);

  const dateRangeInvalid = Boolean(fromDate && toDate && fromDate > toDate);
  const hasActiveFilters =
    statusFilter !== 'all' || visibilityFilter !== 'all' || Boolean(fromDate) || Boolean(toDate);

  const listInput = useMemo(
    () => ({
      projectId,
      ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
      ...(visibilityFilter === 'portal_visible'
        ? { portalVisible: true }
        : visibilityFilter === 'internal_only'
          ? { portalVisible: false }
          : {}),
      ...(!dateRangeInvalid && fromDate ? { fromDate } : {}),
      ...(!dateRangeInvalid && toDate ? { toDate } : {}),
      limit: PROJECT_SITE_LOG_LIST_LIMIT_MAX,
    }),
    [projectId, statusFilter, visibilityFilter, fromDate, toDate, dateRangeInvalid],
  );

  const listQuery = useQuery({
    ...orpc.projects.siteLogs.list.queryOptions({ input: listInput }),
    ...(initialListData && !hasActiveFilters ? { initialData: initialListData } : {}),
    retry: false,
  });

  const listItems = listQuery.data?.items ?? [];
  const summary: ProjectSiteLogSummary = listQuery.data?.summary ?? {
    totalLogs: 0,
    publishedCount: 0,
    portalVisibleCount: 0,
    photoCount: 0,
    beforeCount: 0,
    afterCount: 0,
  };
  const effectiveCanManage = listQuery.data?.canManage ?? canManage;

  // Clear pinned saved-log selection when user explicitly changes filters
  useEffect(() => {
    const nextFilterKey = `${statusFilter}|${visibilityFilter}|${fromDate}|${toDate}`;
    if (filterKeyRef.current === nextFilterKey) return;
    filterKeyRef.current = nextFilterKey;
    pendingSelectedIdRef.current = null;
    pendingListUpdatedAtRef.current = null;
    setRecentSavedLog(null);
  }, [statusFilter, visibilityFilter, fromDate, toDate]);

  useEffect(() => {
    const pendingId = pendingSelectedIdRef.current;
    if (pendingId) {
      if (listItems.some((item) => item.id === pendingId)) {
        pendingSelectedIdRef.current = null;
        pendingListUpdatedAtRef.current = null;
        setRecentSavedLog(null);
        if (selectedLogId !== pendingId) setSelectedLogId(pendingId);
        return;
      }
      const refetchSettled =
        pendingListUpdatedAtRef.current !== null &&
        listQuery.dataUpdatedAt > pendingListUpdatedAtRef.current &&
        !listQuery.isFetching;
      if (!refetchSettled && (listQuery.isFetching || recentSavedLog?.id === pendingId)) {
        return;
      }
      pendingSelectedIdRef.current = null;
      pendingListUpdatedAtRef.current = null;
      setRecentSavedLog(null);
    }
    if (listQuery.data === undefined) {
      return;
    }
    if (listItems.length === 0) {
      if (selectedLogId !== '') setSelectedLogId('');
      return;
    }
    if (!listItems.some((item) => item.id === selectedLogId)) {
      setSelectedLogId(listItems[0]!.id);
    }
  }, [listItems, selectedLogId, listQuery.isFetching, listQuery.dataUpdatedAt, listQuery.data, recentSavedLog]);

  const detailQuery = useQuery({
    ...orpc.projects.siteLogs.get.queryOptions({
      input: { projectId, siteLogId: selectedLogId },
    }),
    enabled: Boolean(selectedLogId),
    ...(initialDetailData && initialDetailData.siteLog.id === selectedLogId
      ? { initialData: initialDetailData }
      : {}),
    retry: false,
  });

  const activeLog: ProjectSiteLogItem | null = useMemo(() => {
    if (detailQuery.data?.siteLog && detailQuery.data.siteLog.id === selectedLogId) {
      return detailQuery.data.siteLog;
    }
    const fromList = listItems.find((item) => item.id === selectedLogId);
    if (fromList) return fromList;
    if (recentSavedLog && recentSavedLog.id === selectedLogId) {
      return recentSavedLog;
    }
    return null;
  }, [detailQuery.data, listItems, selectedLogId, recentSavedLog]);

  const activeDetail: ProjectSiteLogDetail | null = useMemo(() => {
    if (detailQuery.data?.siteLog && detailQuery.data.siteLog.id === selectedLogId) {
      return detailQuery.data;
    }
    if (!activeLog) return null;
    return {
      siteLog: activeLog,
      canEdit: activeLog.status === 'published' ? effectiveCanManage : canWrite,
      canManage: effectiveCanManage,
    };
  }, [detailQuery.data, selectedLogId, activeLog, effectiveCanManage, canWrite]);

  const isArchived = projectStatus === 'archived';
  const canCreateLog = canWrite && !isArchived;
  const canEditActiveLog = Boolean(activeDetail?.canEdit) && !isArchived;
  const canManageActiveLog = Boolean(activeDetail?.canManage ?? effectiveCanManage) && !isArchived;

  // Reset per-log transient UI state when switching selected log
  useEffect(() => {
    setConflictError(null);
    setActionError(null);
    setUploadError(null);
    setUploadFile(null);
    setUploadCaption('');
    setUploadPortalVisible(false);
    setPhotoKindFilter('all');
    setConfirmDeletePhotoId(null);
    setLightboxPhotoId(null);
    setCompareBeforeIdx(0);
    setCompareAfterIdx(0);
    setPhotoRetryTickById({});
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [selectedLogId]);

  const reloadAll = useCallback(() => {
    setConflictError(null);
    setActionError(null);
    void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.list.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.get.key() });
  }, [queryClient]);

  // Reset selection, dialogs, and revoke cached object URLs whenever org slug or projectId changes
  useEffect(() => {
    const nextScopeKey = `${slug}:${projectId}`;
    if (scopeKeyRef.current === nextScopeKey) return;
    scopeKeyRef.current = nextScopeKey;
    for (const url of objectUrlMapRef.current.values()) {
      URL.revokeObjectURL(url);
    }
    objectUrlMapRef.current.clear();
    setPhotoBlobMap({});
    setPhotoRetryTickById({});
    pendingSelectedIdRef.current = null;
    pendingListUpdatedAtRef.current = null;
    setRecentSavedLog(null);
    setSelectedLogId(initialDetailData?.siteLog.id ?? initialListData?.items[0]?.id ?? '');
    setFormDialogOpen(false);
    setDeleteTargetLog(null);
    setDeleteError(null);
    setEditingPhoto(null);
    setConfirmDeletePhotoId(null);
    setLightboxPhotoId(null);
    setConflictError(null);
    setActionError(null);
    setUploadError(null);
  }, [slug, projectId, initialDetailData, initialListData]);

  // Fetch authenticated photo blobs for the active log with bounded concurrency + full URL revocation
  const activePhotoIdsKey = (activeLog?.photos ?? []).map((p) => p.id).join(',');
  const photoRetryKey = Object.entries(photoRetryTickById)
    .map(([k, v]) => `${k}:${v}`)
    .sort()
    .join(',');

  const retryPhotoPreview = useCallback((photoId: string) => {
    setPhotoRetryTickById((prev) => ({
      ...prev,
      [photoId]: (prev[photoId] ?? 0) + 1,
    }));
  }, []);

  useEffect(() => {
    const photos = activeLog?.photos ?? [];
    const currentIds = new Set(photos.map((p) => p.id));

    // Revoke any URLs that no longer belong to the active log
    for (const [id, url] of objectUrlMapRef.current.entries()) {
      if (!currentIds.has(id)) {
        URL.revokeObjectURL(url);
        objectUrlMapRef.current.delete(id);
      }
    }

    if (photos.length === 0) {
      setPhotoBlobMap({});
      return;
    }

    // Compute fetch list synchronously BEFORE setState so React 19 deferred/batched updaters never skip fetches
    const toFetch = photos.filter((p) => !objectUrlMapRef.current.has(p.id));
    setPhotoBlobMap((prev) => {
      const next: typeof prev = {};
      for (const p of photos) {
        const existingUrl = objectUrlMapRef.current.get(p.id);
        if (existingUrl && prev[p.id]?.url === existingUrl) {
          next[p.id] = prev[p.id]!;
        } else {
          next[p.id] = { url: null, blob: null, loading: true, error: false };
        }
      }
      return next;
    });

    if (toFetch.length === 0) return;

    const controller = new AbortController();
    let cancelled = false;

    let cursor = 0;
    const worker = async () => {
      while (!cancelled && cursor < toFetch.length) {
        const idx = cursor;
        cursor += 1;
        const photo = toFetch[idx];
        if (!photo) return;
        try {
          const blob = await fetchProjectSiteLogPhotoBlob({
            photoId: photo.id,
            orgSlug: slug,
            signal: controller.signal,
            doApiFetch,
          });
          if (cancelled || !mountedRef.current) return;
          const objectUrl = URL.createObjectURL(blob);
          const previousUrl = objectUrlMapRef.current.get(photo.id);
          if (previousUrl) URL.revokeObjectURL(previousUrl);
          objectUrlMapRef.current.set(photo.id, objectUrl);
          setPhotoBlobMap((prev) => ({
            ...prev,
            [photo.id]: { url: objectUrl, blob, loading: false, error: false },
          }));
        } catch {
          if (cancelled || !mountedRef.current) return;
          setPhotoBlobMap((prev) => ({
            ...prev,
            [photo.id]: { url: null, blob: null, loading: false, error: true },
          }));
        }
      }
    };

    const workers = Array.from(
      { length: Math.min(MAX_CONCURRENT_INTERNAL_PHOTO_FETCHES, toFetch.length) },
      () => worker(),
    );
    void Promise.all(workers);

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activePhotoIdsKey, photoRetryKey, slug, doApiFetch]);

  // Mutations
  const publishMutation = useMutation(
    orpc.projects.siteLogs.publish.mutationOptions({
      onSuccess: (res) => {
        setConflictError(null);
        setActionError(null);
        toast(
          res.siteLog.status === 'published' ? t('toasts.published') : t('toasts.unpublished'),
          'success',
        );
        void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.list.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.get.key() });
      },
      onError: (err, variables) => {
        if (variables.siteLogId !== selectedLogIdRef.current) {
          toast(isConflictError(err) ? t('errors.publishConflict') : errorMessage(err), 'error');
          return;
        }
        if (isConflictError(err)) {
          setConflictError(t('errors.publishConflict'));
          return;
        }
        setActionError(errorMessage(err));
      },
    }),
  );

  const deleteLogMutation = useMutation(
    orpc.projects.siteLogs.delete.mutationOptions({
      onSuccess: (res) => {
        setDeleteTargetLog(null);
        setDeleteError(null);
        setActionError(null);
        if (pendingSelectedIdRef.current === res.siteLogId) {
          pendingSelectedIdRef.current = null;
          pendingListUpdatedAtRef.current = null;
        }
        setRecentSavedLog((prev) => (prev?.id === res.siteLogId ? null : prev));
        if (selectedLogIdRef.current === res.siteLogId) {
          setSelectedLogId('');
        }
        toast(t('toasts.deleted'), 'success');
        queryClient.removeQueries({
          queryKey: orpc.projects.siteLogs.get.queryOptions({
            input: { projectId, siteLogId: res.siteLogId },
          }).queryKey,
        });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.list.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.get.key() });
      },
      onError: (err) => {
        setDeleteError(errorMessage(err));
      },
    }),
  );

  const deletePhotoMutation = useMutation(
    orpc.projects.siteLogs.photoDelete.mutationOptions({
      onSuccess: (res) => {
        setConfirmDeletePhotoId(null);
        if (lightboxPhotoId === res.photoId) setLightboxPhotoId(null);
        const existingUrl = objectUrlMapRef.current.get(res.photoId);
        if (existingUrl) {
          URL.revokeObjectURL(existingUrl);
          objectUrlMapRef.current.delete(res.photoId);
        }
        setPhotoBlobMap((prev) => {
          if (!(res.photoId in prev)) return prev;
          const next = { ...prev };
          delete next[res.photoId];
          return next;
        });
        toast(t('toasts.photoDeleted'), 'success');
        void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.list.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.get.key() });
      },
      onError: (err, variables) => {
        if (variables.siteLogId === selectedLogIdRef.current) {
          setUploadError(errorMessage(err));
        } else {
          toast(errorMessage(err), 'error');
        }
      },
    }),
  );

  const quickTogglePhotoPortalMutation = useMutation(
    orpc.projects.siteLogs.photoUpdate.mutationOptions({
      onSuccess: () => {
        toast(t('toasts.photoUpdated'), 'success');
        void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.list.key() });
        void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.get.key() });
      },
      onError: (err, variables) => {
        if (variables.siteLogId === selectedLogIdRef.current) {
          setUploadError(errorMessage(err));
        } else {
          toast(errorMessage(err), 'error');
        }
      },
    }),
  );

  const handlePublishToggle = () => {
    if (!activeLog || !canManageActiveLog) return;
    setConflictError(null);
    setActionError(null);
    const nextStatus: ProjectSiteLogStatus = activeLog.status === 'published' ? 'draft' : 'published';
    // Backend invariant: unpublishing to draft must clear portalVisible to false.
    const nextPortalVisible = nextStatus === 'draft' ? false : activeLog.portalVisible;
    publishMutation.mutate({
      projectId,
      siteLogId: activeLog.id,
      status: nextStatus,
      portalVisible: nextPortalVisible,
      expectedUpdatedAt: activeLog.updatedAt,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleLogPortalVisibleChange = (nextVisible: boolean) => {
    if (!activeLog || !canManageActiveLog || activeLog.status !== 'published') return;
    setConflictError(null);
    setActionError(null);
    publishMutation.mutate({
      projectId,
      siteLogId: activeLog.id,
      status: 'published',
      portalVisible: nextVisible,
      expectedUpdatedAt: activeLog.updatedAt,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  const handleFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    setUploadError(null);
    if (!file) {
      setUploadFile(null);
      return;
    }
    const checked = validateProjectSiteLogPhotoFile(file);
    if (!checked.ok) {
      setUploadFile(null);
      setUploadError(photoValidationMessage(checked.reason, t));
      return;
    }
    setUploadFile(file);
  };

  const handleUploadPhoto = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeLog || !canEditActiveLog) return;
    if (activeLog.photos.length >= PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG) {
      setUploadError(t('errors.photoLimitReached'));
      return;
    }
    if (!uploadFile) {
      setUploadError(t('errors.photoRequired'));
      return;
    }
    const checked = validateProjectSiteLogPhotoFile(uploadFile);
    if (!checked.ok) {
      setUploadError(photoValidationMessage(checked.reason, t));
      return;
    }

    const targetLogId = activeLog.id;
    const targetLogTitle = activeLog.title;
    setUploadBusy(true);
    setUploadError(null);
    try {
      await uploadProjectSiteLogPhoto({
        projectId,
        siteLogId: targetLogId,
        file: uploadFile,
        photoKind: uploadPhotoKind,
        caption: uploadCaption.trim(),
        sortOrder: activeLog.photos.length,
        portalVisible: canManageActiveLog ? uploadPortalVisible : false,
        orgSlug: slug,
        doApiFetch,
      });
      if (!mountedRef.current) return;
      if (selectedLogIdRef.current === targetLogId) {
        setUploadFile(null);
        setUploadCaption('');
        setUploadPortalVisible(false);
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
      toast(t('toasts.photoUploaded'), 'success');
      void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.list.key() });
      void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.get.key() });
    } catch (err) {
      if (!mountedRef.current) return;
      const reason =
        extractErrorCode(err) === 'PROJECT_SITE_LOG_PHOTO_LIMIT'
          ? t('errors.photoLimitReached')
          : errorMessage(err);
      if (selectedLogIdRef.current === targetLogId) {
        setUploadError(reason);
      } else {
        toast(
          t('errors.uploadFailedOtherLog', {
            title: targetLogTitle,
            reason,
          }),
          'error',
        );
      }
    } finally {
      if (mountedRef.current) setUploadBusy(false);
    }
  };

  const photos = activeLog?.photos ?? [];
  const photoCapReached = photos.length >= PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG;
  const beforePhotos = useMemo(() => photos.filter((p) => p.photoKind === 'before'), [photos]);
  const afterPhotos = useMemo(() => photos.filter((p) => p.photoKind === 'after'), [photos]);
  const filteredPhotos = useMemo(
    () => (photoKindFilter === 'all' ? photos : photos.filter((p) => p.photoKind === photoKindFilter)),
    [photos, photoKindFilter],
  );

  const activeBeforePhoto = beforePhotos[Math.min(compareBeforeIdx, Math.max(0, beforePhotos.length - 1))] ?? null;
  const activeAfterPhoto = afterPhotos[Math.min(compareAfterIdx, Math.max(0, afterPhotos.length - 1))] ?? null;

  const lightboxIndex = useMemo(
    () => (lightboxPhotoId ? photos.findIndex((p) => p.id === lightboxPhotoId) : -1),
    [photos, lightboxPhotoId],
  );
  const lightboxPhoto = lightboxIndex >= 0 ? photos[lightboxIndex] ?? null : null;

  const renderedAdvisorSlot = useMemo(() => {
    if (!advisorSlot) return null;
    if (typeof advisorSlot === 'function') {
      return advisorSlot({
        projectId,
        selectedLog: activeDetail,
        summary,
        onReload: reloadAll,
      });
    }
    return advisorSlot;
  }, [advisorSlot, projectId, activeDetail, summary, reloadAll]);

  return (
    <div className="space-y-5" data-testid="project-site-logs-panel">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold text-foreground">{t('heading')}</h2>
          <p className="text-sm text-muted-foreground">
            {t('subtitle', { project: projectName })}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {onOpenPortalTab && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11"
              onClick={onOpenPortalTab}
              data-testid="site-logs-open-portal-btn"
            >
              <ProjectIcon name="link" />
              <span>{t('actions.openPortal')}</span>
            </Button>
          )}
          {canCreateLog && (
            <Button
              type="button"
              size="sm"
              className="min-h-11"
              onClick={() => {
                setFormDialogMode('create');
                setFormDialogOpen(true);
              }}
              data-testid="site-logs-create-btn"
            >
              <ProjectIcon name="plus" />
              <span>{t('actions.newLog')}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Summary KPI Strip */}
      <section
        aria-label={t('kpi.sectionAria')}
        className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5"
        data-testid="site-logs-kpi-strip"
      >
        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs font-medium text-muted-foreground">{t('kpi.totalLogs')}</p>
            <p className="text-xl font-semibold tabular-nums text-foreground" data-testid="site-logs-kpi-total">
              {summary.totalLogs}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs font-medium text-muted-foreground">{t('kpi.published')}</p>
            <p className="text-xl font-semibold tabular-nums text-foreground" data-testid="site-logs-kpi-published">
              {summary.publishedCount}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs font-medium text-muted-foreground">{t('kpi.portalVisible')}</p>
            <p className="text-xl font-semibold tabular-nums text-foreground" data-testid="site-logs-kpi-portal">
              {summary.portalVisibleCount}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs font-medium text-muted-foreground">{t('kpi.totalPhotos')}</p>
            <p className="text-xl font-semibold tabular-nums text-foreground" data-testid="site-logs-kpi-photos">
              {summary.photoCount}
            </p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs font-medium text-muted-foreground">{t('kpi.beforeAfter')}</p>
            <p
              className="text-sm font-semibold tabular-nums text-foreground"
              data-testid="site-logs-kpi-before-after"
            >
              {t('kpi.beforeAfterValue', {
                before: String(summary.beforeCount),
                after: String(summary.afterCount),
              })}
            </p>
          </CardContent>
        </Card>
      </section>

      {/* Optional Wave 39B Slice 3 @Vy Advisor Slot */}
      {renderedAdvisorSlot && (
        <div data-testid="site-logs-advisor-slot">{renderedAdvisorSlot}</div>
      )}

      {/* Filters */}
      <Card>
        <CardContent className="space-y-3 p-3.5">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <div className="space-y-1">
              <Label htmlFor={statusFilterId}>{t('filters.statusLabel')}</Label>
              <NativeSelect
                id={statusFilterId}
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as 'all' | ProjectSiteLogStatus)}
                className="w-full [&>select]:min-h-11"
                data-testid="site-logs-filter-status"
              >
                {STATUS_FILTERS.map((s) => (
                  <NativeSelectOption key={s} value={s}>
                    {s === 'all' ? t('filters.allStatuses') : t(`status.${s}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor={visibilityFilterId}>{t('filters.visibilityLabel')}</Label>
              <NativeSelect
                id={visibilityFilterId}
                value={visibilityFilter}
                onChange={(e) => setVisibilityFilter(e.target.value as VisibilityFilter)}
                className="w-full [&>select]:min-h-11"
                data-testid="site-logs-filter-visibility"
              >
                <NativeSelectOption value="all">{t('filters.allVisibility')}</NativeSelectOption>
                <NativeSelectOption value="portal_visible">{t('filters.portalVisibleOnly')}</NativeSelectOption>
                <NativeSelectOption value="internal_only">{t('filters.internalOnly')}</NativeSelectOption>
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor={fromDateId}>{t('filters.fromDateLabel')}</Label>
              <Input
                id={fromDateId}
                type="date"
                value={fromDate}
                onChange={(e) => setFromDate(e.target.value)}
                className="min-h-11"
                data-testid="site-logs-filter-from-date"
              />
            </div>

            <div className="space-y-1">
              <Label htmlFor={toDateId}>{t('filters.toDateLabel')}</Label>
              <Input
                id={toDateId}
                type="date"
                value={toDate}
                onChange={(e) => setToDate(e.target.value)}
                className="min-h-11"
                data-testid="site-logs-filter-to-date"
              />
            </div>
          </div>

          {(dateRangeInvalid ||
            hasActiveFilters ||
            listItems.length >= PROJECT_SITE_LOG_LIST_LIMIT_MAX) && (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="space-y-0.5">
                {dateRangeInvalid ? (
                  <ErrorText>{t('errors.dateRangeInvalid')}</ErrorText>
                ) : hasActiveFilters ? (
                  <span className="text-xs text-muted-foreground">
                    {t('filters.showingCount', { count: String(listItems.length) })}
                  </span>
                ) : null}
                {listItems.length >= PROJECT_SITE_LOG_LIST_LIMIT_MAX && (
                  <p
                    className="text-xs text-muted-foreground"
                    data-testid="site-logs-limit-notice"
                  >
                    {t('list.limitNotice', { limit: String(PROJECT_SITE_LOG_LIST_LIMIT_MAX) })}
                  </p>
                )}
              </div>
              {hasActiveFilters && (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="min-h-11"
                  onClick={() => {
                    setStatusFilter('all');
                    setVisibilityFilter('all');
                    setFromDate('');
                    setToDate('');
                  }}
                  data-testid="site-logs-filter-reset"
                >
                  {t('filters.resetBtn')}
                </Button>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Main Content: Loading / Error / Empty / Master-Detail */}
      {listQuery.isLoading ? (
        <ListSkeleton rows={4} />
      ) : listQuery.isError ? (
        <ErrorText>{errorMessage(listQuery.error)}</ErrorText>
      ) : listItems.length === 0 ? (
        <Empty
          title={hasActiveFilters ? t('empty.filteredTitle') : t('empty.title')}
          hint={hasActiveFilters ? t('empty.filteredHint') : t('empty.hint')}
          action={
            canCreateLog && !hasActiveFilters ? (
              <Button
                type="button"
                className="min-h-11"
                onClick={() => {
                  setFormDialogMode('create');
                  setFormDialogOpen(true);
                }}
              >
                <ProjectIcon name="plus" />
                <span>{t('actions.newLog')}</span>
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="grid gap-4 lg:grid-cols-[minmax(280px,360px)_1fr]">
          {/* Chronological Site Log List */}
          <ul
            className="space-y-2.5"
            aria-label={t('list.aria')}
            data-testid="site-logs-list"
          >
            {listItems.map((item) => {
              const selected = item.id === activeLog?.id;
              const hasInternalNotes =
                item.blockers.trim().length > 0 || item.safetyNotes.trim().length > 0;
              return (
                <li key={item.id}>
                  <button
                    type="button"
                    onClick={() => {
                      pendingSelectedIdRef.current = null;
                      setSelectedLogId(item.id);
                    }}
                    aria-current={selected ? 'true' : undefined}
                    data-testid={`site-log-card-${item.id}`}
                    className={cn(
                      'w-full rounded-lg border p-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      selected
                        ? 'border-primary bg-primary/5'
                        : 'border-border bg-card hover:bg-muted/40',
                    )}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <span className="text-xs font-semibold tabular-nums text-muted-foreground">
                        {f.date(item.logDate)}
                      </span>
                      <div className="flex flex-wrap items-center gap-1">
                        <Badge variant={siteLogStatusBadgeVariant(item.status)}>
                          {t(`status.${item.status}`)}
                        </Badge>
                        <Badge variant={item.portalVisible ? 'brand' : 'secondary'}>
                          {item.portalVisible ? t('badges.portalVisible') : t('badges.internalShort')}
                        </Badge>
                      </div>
                    </div>

                    <p className="mt-1.5 line-clamp-2 break-words text-sm font-semibold text-foreground">
                      {item.title}
                    </p>

                    <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <Badge variant={siteLogWeatherBadgeVariant(item.weather)}>
                        {t(`weather.${item.weather}`)}
                      </Badge>
                      <span className="tabular-nums">
                        {t('list.crewCount', { count: String(item.crewCount) })}
                      </span>
                      <span className="tabular-nums">
                        {t('list.photoCount', { count: String(item.photos.length) })}
                      </span>
                      {hasInternalNotes && (
                        <Badge
                          variant="warning"
                          data-testid={`site-log-card-internal-indicator-${item.id}`}
                        >
                          {t('badges.hasInternalNotes')}
                        </Badge>
                      )}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>

          {/* Selected Site Log Detail + Photo Manager */}
          {activeLog && (
            <div className="min-w-0 space-y-4" data-testid="site-log-detail">
              <Card>
                <CardContent className="space-y-4 p-4 sm:p-5">
                  {conflictError && (
                    <Alert variant="destructive" data-testid="site-log-conflict-alert">
                      <AlertDescription className="flex flex-wrap items-center justify-between gap-3">
                        <span>{conflictError}</span>
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11"
                          onClick={reloadAll}
                          data-testid="site-log-conflict-refresh-btn"
                        >
                          {t('actions.refreshLatest')}
                        </Button>
                      </AlertDescription>
                    </Alert>
                  )}

                  {actionError && <ErrorText>{actionError}</ErrorText>}

                  {/* Detail Header */}
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-xs font-semibold tabular-nums text-muted-foreground">
                          {f.date(activeLog.logDate)}
                        </span>
                        <Badge
                          variant={siteLogStatusBadgeVariant(activeLog.status)}
                          data-testid="site-log-detail-status"
                        >
                          {t(`status.${activeLog.status}`)}
                        </Badge>
                        <Badge
                          variant={activeLog.portalVisible ? 'brand' : 'secondary'}
                          data-testid="site-log-detail-visibility"
                        >
                          {activeLog.portalVisible ? t('badges.portalVisible') : t('badges.internalShort')}
                        </Badge>
                        <Badge variant={siteLogWeatherBadgeVariant(activeLog.weather)}>
                          {t(`weather.${activeLog.weather}`)}
                        </Badge>
                      </div>
                      <h3 className="break-words text-lg font-semibold text-foreground">
                        {activeLog.title}
                      </h3>
                      <p className="text-xs text-muted-foreground tabular-nums">
                        {t('detail.metaLine', {
                          crew: String(activeLog.crewCount),
                          author: activeLog.createdByName ?? t('detail.unknownAuthor'),
                        })}
                        {activeLog.publishedAt
                          ? ` · ${t('detail.publishedOn', { date: formatVietnamDay(activeLog.publishedAt, f.date) })}`
                          : ''}
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {canEditActiveLog && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11"
                          onClick={() => {
                            setFormDialogMode('edit');
                            setFormDialogOpen(true);
                          }}
                          data-testid="site-log-edit-btn"
                        >
                          <ProjectIcon name="edit" />
                          <span>{t('actions.edit')}</span>
                        </Button>
                      )}
                      {canManageActiveLog && (
                        <Button
                          type="button"
                          size="sm"
                          variant={activeLog.status === 'published' ? 'outline' : 'default'}
                          className="min-h-11"
                          loading={publishMutation.isPending}
                          disabled={publishMutation.isPending}
                          onClick={handlePublishToggle}
                          data-testid="site-log-publish-btn"
                        >
                          <ProjectIcon name="check" />
                          <span>
                            {activeLog.status === 'published'
                              ? t('actions.unpublish')
                              : t('actions.publish')}
                          </span>
                        </Button>
                      )}
                      {canManageActiveLog && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11 text-destructive hover:text-destructive"
                          onClick={() => {
                            setDeleteError(null);
                            setDeleteTargetLog({
                              id: activeLog.id,
                              title: activeLog.title,
                              logDate: activeLog.logDate,
                            });
                          }}
                          data-testid="site-log-delete-btn"
                        >
                          <ProjectIcon name="trash" />
                          <span>{t('actions.delete')}</span>
                        </Button>
                      )}
                    </div>
                  </div>

                  {/* Quick Portal Visibility Control for Managers */}
                  {canManageActiveLog && (
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 px-3.5 py-2.5">
                      <div className="min-w-0 space-y-0.5">
                        <p className="text-xs font-medium text-foreground">
                          {t('detail.portalShareToggleLabel')}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          {activeLog.status === 'published' && activeLog.portalVisible
                            ? t('detail.portalShareLiveHint')
                            : t('detail.portalShareDraftHint')}
                        </p>
                      </div>
                      <Switch
                        checked={activeLog.status === 'published' && activeLog.portalVisible}
                        disabled={activeLog.status !== 'published' || publishMutation.isPending}
                        onCheckedChange={handleLogPortalVisibleChange}
                        aria-label={t('detail.portalShareToggleLabel')}
                        data-testid="site-log-detail-portal-switch"
                      />
                    </div>
                  )}

                  {/* Client-shareable field content */}
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-1">
                      <h4 className="text-xs font-semibold text-muted-foreground">
                        {t('detail.summaryHeading')}
                      </h4>
                      <p className="break-words whitespace-pre-line text-sm text-foreground">
                        {activeLog.summary.trim() || t('detail.noContent')}
                      </p>
                    </div>
                    <div className="space-y-1">
                      <h4 className="text-xs font-semibold text-muted-foreground">
                        {t('detail.workCompletedHeading')}
                      </h4>
                      <p className="break-words whitespace-pre-line text-sm text-foreground">
                        {activeLog.workCompleted.trim() || t('detail.noContent')}
                      </p>
                    </div>
                  </div>

                  {/* Internal-only Blockers & Safety Notes */}
                  <div
                    className="space-y-3 rounded-lg border border-warning/40 bg-warning/5 p-3.5"
                    data-testid="site-log-internal-notes-box"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h4 className="text-xs font-semibold text-foreground">
                        {t('detail.internalNotesHeading')}
                      </h4>
                      <Badge variant="warning">{t('badges.internalOnlyNeverShared')}</Badge>
                    </div>
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <p className="text-xs font-medium text-muted-foreground">
                          {t('detail.blockersHeading')}
                        </p>
                        <p className="break-words whitespace-pre-line text-sm text-foreground">
                          {activeLog.blockers.trim() || t('detail.noBlockers')}
                        </p>
                      </div>
                      <div className="space-y-1">
                        <p className="text-xs font-medium text-muted-foreground">
                          {t('detail.safetyNotesHeading')}
                        </p>
                        <p className="break-words whitespace-pre-line text-sm text-foreground">
                          {activeLog.safetyNotes.trim() || t('detail.noSafetyNotes')}
                        </p>
                      </div>
                    </div>
                  </div>
                </CardContent>
              </Card>

              {/* Before vs. After Comparison Card */}
              {activeBeforePhoto && activeAfterPhoto && (
                <Card data-testid="site-log-before-after-compare">
                  <CardContent className="space-y-3 p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="space-y-0.5">
                        <h4 className="text-sm font-semibold text-foreground">
                          {t('photos.compareHeading')}
                        </h4>
                        <p className="text-xs text-muted-foreground">{t('photos.compareHint')}</p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {beforePhotos.length > 1 && (
                          <NativeSelect
                            aria-label={t('photos.selectBeforeAria')}
                            value={String(Math.min(compareBeforeIdx, Math.max(0, beforePhotos.length - 1)))}
                            onChange={(e) => setCompareBeforeIdx(Number(e.target.value))}
                            className="[&>select]:min-h-11"
                          >
                            {beforePhotos.map((p, idx) => (
                              <NativeSelectOption key={p.id} value={String(idx)}>
                                {t('photos.beforeOption', { index: String(idx + 1) })}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        )}
                        {afterPhotos.length > 1 && (
                          <NativeSelect
                            aria-label={t('photos.selectAfterAria')}
                            value={String(Math.min(compareAfterIdx, Math.max(0, afterPhotos.length - 1)))}
                            onChange={(e) => setCompareAfterIdx(Number(e.target.value))}
                            className="[&>select]:min-h-11"
                          >
                            {afterPhotos.map((p, idx) => (
                              <NativeSelectOption key={p.id} value={String(idx)}>
                                {t('photos.afterOption', { index: String(idx + 1) })}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        )}
                      </div>
                    </div>

                    <div className="grid gap-3 sm:grid-cols-2">
                      {[
                        { label: t('photoKind.before'), photo: activeBeforePhoto, side: 'before' },
                        { label: t('photoKind.after'), photo: activeAfterPhoto, side: 'after' },
                      ].map(({ label, photo, side }) => {
                        const blobEntry = photoBlobMap[photo.id];
                        return (
                          <div
                            key={photo.id}
                            className="overflow-hidden rounded-lg border border-border bg-muted/20"
                            data-testid={`site-log-compare-${side}`}
                          >
                            <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
                              <Badge variant={siteLogPhotoKindBadgeVariant(photo.photoKind)}>
                                {label}
                              </Badge>
                              <Badge variant={photo.portalVisible ? 'brand' : 'secondary'}>
                                {photo.portalVisible ? t('badges.portalVisible') : t('badges.internalShort')}
                              </Badge>
                            </div>
                            <button
                              type="button"
                              onClick={() => setLightboxPhotoId(photo.id)}
                              className="block w-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              aria-label={t('photos.openLightboxAria', {
                                name: photo.caption || photo.filename,
                              })}
                            >
                              {blobEntry?.url ? (
                                <img
                                  src={blobEntry.url}
                                  alt={photo.caption || photo.filename}
                                  className="h-52 w-full object-cover"
                                />
                              ) : (
                                <div className="flex h-52 items-center justify-center text-xs text-muted-foreground">
                                  {blobEntry?.error
                                    ? t('photos.previewFailed')
                                    : t('photos.loadingPreview')}
                                </div>
                              )}
                            </button>
                            {photo.caption && (
                              <p className="border-t border-border px-3 py-2 text-xs text-muted-foreground">
                                {photo.caption}
                              </p>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </CardContent>
                </Card>
              )}

              {/* Site Photos Manager */}
              <Card data-testid="site-log-photos-section">
                <CardContent className="space-y-4 p-4 sm:p-5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="space-y-0.5">
                      <h4 className="text-sm font-semibold text-foreground">
                        {t('photos.heading')}
                      </h4>
                      <p className="text-xs text-muted-foreground tabular-nums">
                        {t('photos.countQuota', {
                          count: String(photos.length),
                          max: String(PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG),
                        })}
                      </p>
                    </div>
                    <div
                      className="flex flex-wrap items-center gap-1.5"
                      role="group"
                      aria-label={t('photos.filterAria')}
                    >
                      {PHOTO_KIND_FILTERS.map((kind) => {
                        const kindCount =
                          kind === 'all'
                            ? photos.length
                            : photos.filter((p) => p.photoKind === kind).length;
                        const active = photoKindFilter === kind;
                        return (
                          <Button
                            key={kind}
                            type="button"
                            size="sm"
                            variant={active ? 'default' : 'outline'}
                            aria-pressed={active}
                            className="min-h-11"
                            onClick={() => setPhotoKindFilter(kind)}
                            data-testid={`site-log-photo-filter-${kind}`}
                          >
                            {kind === 'all'
                              ? t('photos.filterAll', { count: String(kindCount) })
                              : t('photos.filterKindCount', {
                                  kind: t(`photoKind.${kind}`),
                                  count: String(kindCount),
                                })}
                          </Button>
                        );
                      })}
                    </div>
                  </div>

                  {uploadError && <ErrorText>{uploadError}</ErrorText>}

                  {/* Photo Upload Form */}
                  {canEditActiveLog && (
                    photoCapReached ? (
                      <Alert data-testid="site-log-photo-cap-banner">
                        <AlertDescription>
                          {t('photos.capReachedBanner', {
                            max: String(PROJECT_SITE_LOG_PHOTOS_MAX_PER_LOG),
                          })}
                        </AlertDescription>
                      </Alert>
                    ) : (
                      <form
                        onSubmit={(e) => void handleUploadPhoto(e)}
                        className="space-y-3 rounded-lg border border-dashed border-border bg-muted/20 p-3.5"
                        data-testid="site-log-photo-upload-form"
                      >
                        <div className="grid gap-3 sm:grid-cols-2">
                          <div className="space-y-1.5">
                            <Label htmlFor={uploadFileId}>{t('photos.fileLabel')}</Label>
                            <Input
                              ref={fileInputRef}
                              id={uploadFileId}
                              type="file"
                              accept={PROJECT_SITE_LOG_PHOTO_ACCEPT_ATTR}
                              onChange={handleFileChange}
                              className="min-h-11"
                              data-testid="site-log-photo-file-input"
                            />
                            <p className="text-xs text-muted-foreground">{t('photos.fileHint')}</p>
                          </div>

                          <div className="space-y-1.5">
                            <Label htmlFor={uploadKindId}>{t('photos.kindLabel')}</Label>
                            <NativeSelect
                              id={uploadKindId}
                              value={uploadPhotoKind}
                              onChange={(e) =>
                                setUploadPhotoKind(e.target.value as ProjectSiteLogPhotoKind)
                              }
                              className="w-full [&>select]:min-h-11"
                              data-testid="site-log-photo-kind-select"
                            >
                              {PROJECT_SITE_LOG_PHOTO_KINDS.map((k) => (
                                <NativeSelectOption key={k} value={k}>
                                  {t(`photoKind.${k}`)}
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          </div>
                        </div>

                        <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
                          <div className="space-y-1.5">
                            <Label htmlFor={uploadCaptionId}>{t('photos.captionLabel')}</Label>
                            <Input
                              id={uploadCaptionId}
                              maxLength={PROJECT_SITE_LOG_PHOTO_CAPTION_MAX}
                              value={uploadCaption}
                              placeholder={t('photos.captionPlaceholder')}
                              onChange={(e) => setUploadCaption(e.target.value)}
                              className="min-h-11"
                              data-testid="site-log-photo-caption-input"
                            />
                          </div>

                          <Button
                            type="submit"
                            className="min-h-11"
                            loading={uploadBusy}
                            disabled={uploadBusy || !uploadFile}
                            data-testid="site-log-photo-upload-btn"
                          >
                            <ProjectIcon name="upload" />
                            <span>{t('photos.uploadBtn')}</span>
                          </Button>
                        </div>

                        <div className="flex items-center justify-between gap-3 pt-1">
                          <Label htmlFor={uploadPortalVisibleId} className="text-xs font-normal text-muted-foreground">
                            {canManageActiveLog
                              ? t('photos.portalVisibleLabel')
                              : t('photos.portalVisibleManagerOnly')}
                          </Label>
                          <Switch
                            id={uploadPortalVisibleId}
                            checked={uploadPortalVisible}
                            disabled={!canManageActiveLog || uploadBusy}
                            onCheckedChange={setUploadPortalVisible}
                            data-testid="site-log-photo-upload-portal-visible"
                          />
                        </div>
                      </form>
                    )
                  )}

                  {/* Photo Grid */}
                  {filteredPhotos.length === 0 ? (
                    <p className="py-4 text-center text-xs text-muted-foreground">
                      {photos.length === 0 ? t('photos.empty') : t('photos.emptyFiltered')}
                    </p>
                  ) : (
                    <div
                      className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3"
                      data-testid="site-log-photo-grid"
                    >
                      {filteredPhotos.map((photo) => {
                        const blobEntry = photoBlobMap[photo.id];
                        const confirmingDelete = confirmDeletePhotoId === photo.id;
                        return (
                          <div
                            key={photo.id}
                            className="flex flex-col overflow-hidden rounded-lg border border-border bg-card"
                            data-testid={`site-log-photo-card-${photo.id}`}
                          >
                            <button
                              type="button"
                              onClick={() => setLightboxPhotoId(photo.id)}
                              className="relative block aspect-video w-full bg-muted/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                              aria-label={t('photos.openLightboxAria', {
                                name: photo.caption || photo.filename,
                              })}
                              data-testid={`site-log-photo-preview-btn-${photo.id}`}
                            >
                              {blobEntry?.url ? (
                                <img
                                  src={blobEntry.url}
                                  alt={photo.caption || photo.filename}
                                  className="h-full w-full object-cover"
                                />
                              ) : (
                                <span className="flex h-full w-full items-center justify-center px-2 text-xs text-muted-foreground">
                                  {blobEntry?.error
                                    ? t('photos.previewFailed')
                                    : t('photos.loadingPreview')}
                                </span>
                              )}
                            </button>

                            {blobEntry?.error && (
                              <div className="border-t border-border bg-muted/20 px-3 py-1.5">
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="ghost"
                                  className="min-h-11 w-full text-xs"
                                  onClick={() => retryPhotoPreview(photo.id)}
                                  data-testid={`site-log-photo-retry-btn-${photo.id}`}
                                >
                                  {t('photos.retryBtn')}
                                </Button>
                              </div>
                            )}

                            <div className="flex flex-1 flex-col gap-2 p-3">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant={siteLogPhotoKindBadgeVariant(photo.photoKind)}>
                                  {t(`photoKind.${photo.photoKind}`)}
                                </Badge>
                                <Badge
                                  variant={photo.portalVisible ? 'brand' : 'secondary'}
                                  data-testid={`site-log-photo-visibility-${photo.id}`}
                                >
                                  {photo.portalVisible
                                    ? t('badges.portalVisible')
                                    : t('badges.internalShort')}
                                </Badge>
                              </div>

                              <p className="line-clamp-2 break-words text-xs text-foreground">
                                {photo.caption || photo.filename}
                              </p>

                              <p className="truncate text-xs text-muted-foreground tabular-nums">
                                {photo.filename} · {formatFileSize(photo.sizeBytes, locale)}
                              </p>

                              {canEditActiveLog && (canManageActiveLog || !photo.portalVisible) && (() => {
                                const canDeletePhoto =
                                  canManageActiveLog ||
                                  (!photo.portalVisible &&
                                    Boolean(currentUserId) &&
                                    photo.uploadedBy === currentUserId);
                                return (
                                <div className="mt-auto flex flex-wrap items-center gap-1.5 pt-1">
                                  {confirmingDelete && canDeletePhoto ? (
                                    <>
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="destructive"
                                        className="min-h-11"
                                        loading={deletePhotoMutation.isPending}
                                        disabled={deletePhotoMutation.isPending}
                                        onClick={() =>
                                          deletePhotoMutation.mutate({
                                            projectId,
                                            siteLogId: activeLog.id,
                                            photoId: photo.id,
                                            idempotencyKey: crypto.randomUUID(),
                                          })
                                        }
                                        data-testid={`site-log-photo-delete-confirm-${photo.id}`}
                                      >
                                        {t('actions.confirmDelete')}
                                      </Button>
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        className="min-h-11"
                                        onClick={() => setConfirmDeletePhotoId(null)}
                                      >
                                        {tc('cancel')}
                                      </Button>
                                    </>
                                  ) : (
                                    <>
                                      <Button
                                        type="button"
                                        size="sm"
                                        variant="outline"
                                        className="min-h-11"
                                        onClick={() => setEditingPhoto(photo)}
                                        data-testid={`site-log-photo-edit-btn-${photo.id}`}
                                      >
                                        <ProjectIcon name="edit" />
                                        <span>{t('actions.edit')}</span>
                                      </Button>
                                      {canManageActiveLog && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="outline"
                                          className="min-h-11"
                                          disabled={quickTogglePhotoPortalMutation.isPending}
                                          onClick={() =>
                                            quickTogglePhotoPortalMutation.mutate({
                                              projectId,
                                              siteLogId: activeLog.id,
                                              photoId: photo.id,
                                              portalVisible: !photo.portalVisible,
                                              idempotencyKey: crypto.randomUUID(),
                                            })
                                          }
                                          data-testid={`site-log-photo-portal-toggle-${photo.id}`}
                                        >
                                          {photo.portalVisible
                                            ? t('photos.hideFromPortalBtn')
                                            : t('photos.showOnPortalBtn')}
                                        </Button>
                                      )}
                                      {canDeletePhoto && (
                                        <Button
                                          type="button"
                                          size="sm"
                                          variant="ghost"
                                          className="min-h-11 min-w-11 text-destructive hover:text-destructive"
                                          aria-label={t('photos.deletePhotoAria', {
                                            name: photo.filename,
                                          })}
                                          onClick={() => setConfirmDeletePhotoId(photo.id)}
                                          data-testid={`site-log-photo-delete-btn-${photo.id}`}
                                        >
                                          <ProjectIcon name="trash" />
                                        </Button>
                                      )}
                                    </>
                                  )}
                                </div>
                                );
                              })()}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </CardContent>
              </Card>
            </div>
          )}
        </div>
      )}

      {/* Create / Edit Site Log Dialog */}
      <SiteLogFormDialog
        mode={formDialogMode}
        siteLog={formDialogMode === 'edit' ? activeLog : null}
        projectId={projectId}
        canManage={effectiveCanManage}
        open={formDialogOpen}
        onOpenChange={setFormDialogOpen}
        onSaved={(saved, isNew) => {
          setRecentSavedLog(saved);
          pendingSelectedIdRef.current = saved.id;
          pendingListUpdatedAtRef.current = listQuery.dataUpdatedAt;
          if (isNew) {
            filterKeyRef.current = 'all|all||';
            setStatusFilter('all');
            setVisibilityFilter('all');
            setFromDate('');
            setToDate('');
          }
          setSelectedLogId(saved.id);
          void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.list.key() });
          void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.get.key() });
        }}
      />

      {/* Delete Site Log Confirmation Dialog (pinned to target opened by user) */}
      <Dialog
        open={deleteTargetLog !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTargetLog(null);
            setDeleteError(null);
          }
        }}
      >
        <DialogContent closeLabel={tc('close')} className="sm:max-w-md" data-testid="site-log-delete-dialog">
          <DialogHeader>
            <DialogTitle>{t('dialogs.deleteTitle')}</DialogTitle>
            <DialogDescription>
              {t('dialogs.deleteDescription', {
                title: deleteTargetLog?.title ?? '',
                date: deleteTargetLog ? f.date(deleteTargetLog.logDate) : '',
              })}
            </DialogDescription>
          </DialogHeader>
          {deleteError && (
            <div data-testid="site-log-delete-error">
              <ErrorText>{deleteError}</ErrorText>
            </div>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => {
                setDeleteTargetLog(null);
                setDeleteError(null);
              }}
              disabled={deleteLogMutation.isPending}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              loading={deleteLogMutation.isPending}
              disabled={deleteLogMutation.isPending || !deleteTargetLog}
              onClick={() => {
                if (!deleteTargetLog) return;
                deleteLogMutation.mutate({
                  projectId,
                  siteLogId: deleteTargetLog.id,
                  idempotencyKey: crypto.randomUUID(),
                });
              }}
              data-testid="site-log-delete-confirm-btn"
            >
              {t('actions.confirmDelete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Edit Photo Dialog */}
      {activeLog && (
        <SiteLogPhotoEditDialog
          projectId={projectId}
          siteLogId={activeLog.id}
          photo={editingPhoto}
          canManage={canManageActiveLog}
          open={editingPhoto !== null}
          onOpenChange={(open) => {
            if (!open) setEditingPhoto(null);
          }}
          onSaved={() => {
            void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.list.key() });
            void queryClient.invalidateQueries({ queryKey: orpc.projects.siteLogs.get.key() });
          }}
        />
      )}

      {/* Lightbox Preview Dialog */}
      <Dialog
        open={lightboxPhoto !== null}
        onOpenChange={(open) => {
          if (!open) setLightboxPhotoId(null);
        }}
      >
        <DialogContent
          closeLabel={tc('close')}
          className="sm:max-w-3xl"
          data-testid="site-log-photo-lightbox"
        >
          {lightboxPhoto && (
            <>
              <DialogHeader>
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant={siteLogPhotoKindBadgeVariant(lightboxPhoto.photoKind)}>
                    {t(`photoKind.${lightboxPhoto.photoKind}`)}
                  </Badge>
                  <Badge variant={lightboxPhoto.portalVisible ? 'brand' : 'secondary'}>
                    {lightboxPhoto.portalVisible
                      ? t('badges.portalVisible')
                      : t('badges.internalShort')}
                  </Badge>
                </div>
                <DialogTitle className="break-words">
                  {lightboxPhoto.caption || lightboxPhoto.filename}
                </DialogTitle>
                <DialogDescription className="tabular-nums">
                  {lightboxPhoto.filename} · {formatFileSize(lightboxPhoto.sizeBytes, locale)}
                </DialogDescription>
              </DialogHeader>

              <div className="flex max-h-[65vh] items-center justify-center overflow-hidden rounded-lg border border-border bg-muted/20">
                {photoBlobMap[lightboxPhoto.id]?.url ? (
                  <img
                    src={photoBlobMap[lightboxPhoto.id]!.url!}
                    alt={lightboxPhoto.caption || lightboxPhoto.filename}
                    className="max-h-[65vh] w-auto max-w-full object-contain"
                  />
                ) : (
                  <p className="py-12 text-xs text-muted-foreground">
                    {photoBlobMap[lightboxPhoto.id]?.error
                      ? t('photos.previewFailed')
                      : t('photos.loadingPreview')}
                  </p>
                )}
              </div>

              <DialogFooter className="flex-wrap justify-between gap-2 sm:justify-between">
                <div className="flex items-center gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    disabled={lightboxIndex <= 0}
                    onClick={() => {
                      const prev = photos[lightboxIndex - 1];
                      if (prev) setLightboxPhotoId(prev.id);
                    }}
                    data-testid="site-log-lightbox-prev"
                  >
                    {t('photos.prevBtn')}
                  </Button>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {t('photos.positionLabel', {
                      current: String(lightboxIndex + 1),
                      total: String(photos.length),
                    })}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    disabled={lightboxIndex < 0 || lightboxIndex >= photos.length - 1}
                    onClick={() => {
                      const next = photos[lightboxIndex + 1];
                      if (next) setLightboxPhotoId(next.id);
                    }}
                    data-testid="site-log-lightbox-next"
                  >
                    {t('photos.nextBtn')}
                  </Button>
                </div>

                {photoBlobMap[lightboxPhoto.id]?.blob && (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => {
                      const blob = photoBlobMap[lightboxPhoto.id]?.blob;
                      if (blob) triggerBlobDownload(blob, lightboxPhoto.filename);
                    }}
                  >
                    <ProjectIcon name="download" />
                    <span>{t('photos.downloadBtn')}</span>
                  </Button>
                )}
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
