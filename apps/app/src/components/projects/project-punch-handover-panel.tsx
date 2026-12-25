// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 42B Slice 2 (#12776): Project Punch List, Site Photo Verification &
// Client Handover Sign-Off Studio.
// Mounted in the `punch_handover` tab of Project Detail (`apps/app/src/routes/projects.tsx`).
// Features:
// - Summary KPI strip (total, open, open critical warning, ready-for-verify, verified, waived, photos)
// - Reserved Wave 42B Slice 3 `advisorSlot` (`data-testid="punch-handover-advisor-slot"`) with zero auto AI calls
// - Punch List CRUD, multi-faceted filters (status, severity, location, subcontract, assignee, search),
//   role-gated allowed transitions, optimistic concurrency recovery, and verified site photo gallery
//   (multipart upload with 10 MiB / JPEG|PNG|WEBP pre-check, lightbox preview, verified download, delete)
// - Client Handover Acceptance Studio: CRUD, Mark Ready & Human Sign-Off with unchecked-by-default
//   open-critical safety confirmation, optional eSign envelope link, immutable signed banner, void & delete.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PROJECT_HANDOVER_CLIENT_CONTACT_MAX,
  PROJECT_HANDOVER_CLIENT_NAME_MAX,
  PROJECT_HANDOVER_LIST_LIMIT_MAX,
  PROJECT_HANDOVER_NUMBER_MAX,
  PROJECT_HANDOVER_SCOPE_SUMMARY_MAX,
  PROJECT_HANDOVER_SIGNED_BY_MAX,
  PROJECT_HANDOVER_STATUSES_CONTRACT,
  PROJECT_HANDOVER_TITLE_MAX,
  PROJECT_PUNCH_ITEM_CODE_MAX,
  PROJECT_PUNCH_ITEM_DESCRIPTION_MAX,
  PROJECT_PUNCH_ITEM_LIST_LIMIT_MAX,
  PROJECT_PUNCH_ITEM_LOCATION_MAX,
  PROJECT_PUNCH_ITEM_PHOTO_CAPTION_MAX,
  PROJECT_PUNCH_ITEM_PHOTO_KINDS_CONTRACT,
  PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM,
  PROJECT_PUNCH_ITEM_RESOLUTION_NOTE_MAX,
  PROJECT_PUNCH_ITEM_SEVERITIES_CONTRACT,
  PROJECT_PUNCH_ITEM_STATUSES_CONTRACT,
  PROJECT_PUNCH_ITEM_TITLE_MAX,
  vietnamToday,
  type ProjectHandoverListResult,
  type ProjectHandoverMutateResult,
  type ProjectHandoverStatusContract,
  type ProjectHandoverView,
  type ProjectMemberView,
  type ProjectPunchItemDetail,
  type ProjectPunchItemListResult,
  type ProjectPunchItemMutateResult,
  type ProjectPunchItemPhotoItem,
  type ProjectPunchItemPhotoKindContract,
  type ProjectPunchItemSeverityContract,
  type ProjectPunchItemStatusContract,
  type ProjectPunchItemView,
  type ProjectPunchListSummary,
  type ProjectStatus,
  type ProjectSubcontractItem,
  type ProjectTaskCard,
  type SignEnvelopeBySourceItem,
} from '@ludy/kernel-contract';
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
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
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
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { triggerBlobDownload } from '../../lib/attachments.ts';
import {
  PROJECT_HANDOVER_DEFAULT_LIMIT,
  PROJECT_PUNCH_ITEM_DEFAULT_LIMIT,
  PROJECT_PUNCH_ITEM_PHOTO_ACCEPT_ATTR,
  allowedPunchTransitionsForRole,
  canDeleteHandover,
  canDeletePunchItem,
  canDeletePunchPhoto,
  canDowngradeCriticalSeverity,
  canEditHandover,
  canEditPunchItem,
  canManagePunchHandover,
  canMarkHandoverReady,
  canMutatePunchItems,
  canSignHandover,
  canUploadPunchPhoto,
  canVoidHandover,
  countTotalPunchPhotos,
  fetchProjectPunchPhotoBlob,
  filterPunchItemsByLocation,
  handoverStatusBadgeVariant,
  isHandoverNumberExistsError,
  isHandoverSignedImmutable,
  isHandoverSignedImmutableError,
  isHandoverStaleError,
  isInvalidSignEnvelopeError,
  isOpenCriticalHandoverError,
  isPunchItemCodeExistsError,
  isPunchItemLocked,
  isPunchItemLockedError,
  isPunchItemStaleError,
  isPunchPhotoLimitError,
  punchPhotoKindBadgeVariant,
  punchSeverityBadgeVariant,
  punchStatusBadgeVariant,
  requiresOpenCriticalAck,
  uploadProjectPunchPhoto,
  validateProjectPunchPhotoFile,
  type AuthenticatedPunchPhotoApiFetch,
  type ProjectPunchPhotoValidationReason,
} from '../../lib/project-punch-handover.ts';
import { toast } from '../../lib/toast.ts';
import { Empty, ErrorText, ListSkeleton } from '../ui.tsx';

export interface ProjectPunchHandoverAdvisorSlotContext {
  projectId: string;
  selectedPunchItemId: string | null;
  selectedHandoverId: string | null;
  punchSummary: ProjectPunchListSummary | null;
  onReload: () => void;
}

export interface ProjectPunchHandoverPanelProps {
  slug: string;
  projectId: string;
  projectName: string;
  projectStatus: ProjectStatus;
  projectVisibility?: 'private' | 'team' | 'org' | undefined;
  canWrite: boolean;
  canManage: boolean;
  currentUserId?: string | null | undefined;
  tasks?: readonly Pick<ProjectTaskCard, 'id' | 'title' | 'status'>[] | undefined;
  members?: readonly Pick<ProjectMemberView, 'userId' | 'displayName' | 'email' | 'role'>[] | undefined;
  signAppEnabled?: boolean | undefined;
  onOpenTask?: ((taskId: string) => void) | undefined;
  onOpenPortalTab?: (() => void) | undefined;
  advisorSlot?:
    | ReactNode
    | ((ctx: ProjectPunchHandoverAdvisorSlotContext) => ReactNode)
    | undefined;
  /** Deterministic test/SSR overrides. */
  initialPunchListData?: ProjectPunchItemListResult | undefined;
  initialPunchDetailData?: ProjectPunchItemDetail | undefined;
  initialHandoverListData?: ProjectHandoverListResult | undefined;
  initialSubcontracts?: readonly Pick<ProjectSubcontractItem, 'id' | 'code' | 'title'>[] | undefined;
  initialSignEnvelopes?: readonly SignEnvelopeBySourceItem[] | undefined;
  doApiFetch?: AuthenticatedPunchPhotoApiFetch | undefined;
  searchDebounceMs?: number | undefined;
}

const MAX_CONCURRENT_PHOTO_FETCHES = 4;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TERMINAL_BAD_ENVELOPE_STATUSES = new Set(['declined', 'voided', 'expired']);

const PUNCH_STATUS_FILTERS: ReadonlyArray<'all' | ProjectPunchItemStatusContract> = [
  'all',
  ...PROJECT_PUNCH_ITEM_STATUSES_CONTRACT,
];

const PUNCH_SEVERITY_FILTERS: ReadonlyArray<'all' | ProjectPunchItemSeverityContract> = [
  'all',
  ...PROJECT_PUNCH_ITEM_SEVERITIES_CONTRACT,
];

const HANDOVER_STATUS_FILTERS: ReadonlyArray<'all' | ProjectHandoverStatusContract> = [
  'all',
  ...PROJECT_HANDOVER_STATUSES_CONTRACT,
];

const PHOTO_KIND_FILTERS: ReadonlyArray<'all' | ProjectPunchItemPhotoKindContract> = [
  'all',
  ...PROJECT_PUNCH_ITEM_PHOTO_KINDS_CONTRACT,
];

function formatVietnamDay(
  iso: string | null | undefined,
  formatDate: (d: string) => string,
): string {
  if (!iso) return '';
  if (ISO_DATE_RE.test(iso)) return formatDate(iso);
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? '' : formatDate(vietnamToday(parsed));
}

function photoValidationMessage(
  reason: ProjectPunchPhotoValidationReason,
  t: ReturnType<typeof useTranslations<'projects.punchHandover'>>,
): string {
  if (reason === 'empty') return t('errors.photoEmpty');
  if (reason === 'tooLarge') return t('errors.photoTooLarge');
  return t('errors.photoUnsupported');
}

function emptyPunchSummary(projectId: string): ProjectPunchListSummary {
  return {
    projectId,
    total: 0,
    openCount: 0,
    inProgressCount: 0,
    readyForVerifyCount: 0,
    verifiedCount: 0,
    waivedCount: 0,
    openCriticalCount: 0,
    openMajorCount: 0,
    openMinorCount: 0,
    overdueCount: 0,
    readyForHandover: true,
  };
}

// ---------------------------------------------------------------------------
// Create / Edit Punch Item Dialog
// ---------------------------------------------------------------------------

interface PunchItemFormDialogProps {
  mode: 'create' | 'edit';
  projectId: string;
  item: ProjectPunchItemView | null;
  canManageActive: boolean;
  projectStatus: ProjectStatus;
  tasks: readonly Pick<ProjectTaskCard, 'id' | 'title' | 'status'>[];
  members: readonly Pick<ProjectMemberView, 'userId' | 'displayName' | 'email' | 'role'>[];
  subcontracts: readonly Pick<ProjectSubcontractItem, 'id' | 'code' | 'title'>[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (res: ProjectPunchItemMutateResult, isNew: boolean) => void;
  onReloadLatest: () => void;
}

function PunchItemFormDialog({
  mode,
  projectId,
  item,
  canManageActive,
  projectStatus,
  tasks,
  members,
  subcontracts,
  open,
  onOpenChange,
  onSaved,
  onReloadLatest,
}: PunchItemFormDialogProps) {
  const t = useTranslations('projects.punchHandover');
  const tc = useTranslations('common');

  const titleId = useId();
  const codeId = useId();
  const severityId = useId();
  const locationId = useId();
  const dueDateId = useId();
  const assigneeId = useId();
  const subcontractIdField = useId();
  const taskIdField = useId();
  const descriptionId = useId();
  const resolutionNoteId = useId();

  const [title, setTitle] = useState('');
  const [code, setCode] = useState('');
  const [severity, setSeverity] = useState<ProjectPunchItemSeverityContract>('major');
  const [location, setLocation] = useState('');
  const [dueDate, setDueDate] = useState('');
  const [assigneeMemberId, setAssigneeMemberId] = useState('');
  const [subcontractId, setSubcontractId] = useState('');
  const [taskId, setTaskId] = useState('');
  const [description, setDescription] = useState('');
  const [resolutionNote, setResolutionNote] = useState('');
  const [formError, setFormError] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);

  const initKeyRef = useRef<string | null>(null);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState('');
  const [waitingReload, setWaitingReload] = useState(false);
  const [snapshotUpdatedAt, setSnapshotUpdatedAt] = useState('');

  useEffect(() => {
    if (!open) {
      initKeyRef.current = null;
      setWaitingReload(false);
      return;
    }
    const entityKey = `${mode}:${item?.id ?? 'new'}`;
    const currentUpdatedAt = item?.updatedAt ?? '';
    const shouldInit =
      initKeyRef.current !== entityKey ||
      (waitingReload && currentUpdatedAt !== '' && currentUpdatedAt !== snapshotUpdatedAt);
    if (!shouldInit) return;

    if (mode === 'edit' && item && waitingReload && isPunchItemLocked(item)) {
      setWaitingReload(false);
      toast(t('errors.punchLocked'), 'error');
      onOpenChange(false);
      return;
    }

    initKeyRef.current = entityKey;
    setSnapshotUpdatedAt(currentUpdatedAt);
    setExpectedUpdatedAt(currentUpdatedAt);
    setWaitingReload(false);

    if (mode === 'edit' && item) {
      setTitle(item.title);
      setCode(item.code);
      setSeverity(item.severity);
      setLocation(item.location);
      setDueDate(item.dueDate ?? '');
      setAssigneeMemberId(item.assigneeMemberId ?? '');
      setSubcontractId(item.subcontractId ?? '');
      setTaskId(item.taskId ?? '');
      setDescription(item.description);
      setResolutionNote(item.resolutionNote);
    } else {
      setTitle('');
      setCode('');
      setSeverity('major');
      setLocation('');
      setDueDate('');
      setAssigneeMemberId('');
      setSubcontractId('');
      setTaskId('');
      setDescription('');
      setResolutionNote('');
    }
    setFormError(null);
    setStaleConflict(false);
  }, [open, mode, item, waitingReload, snapshotUpdatedAt, onOpenChange, t]);

  const canChangeSeverity =
    mode === 'create' ||
    !item ||
    canDowngradeCriticalSeverity(item, { canManage: canManageActive, projectStatus });

  const createMutation = useMutation(
    orpc.projects.punchItems.create.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.punchCreated', { code: res.item.code }), 'success');
        onSaved(res, true);
        onOpenChange(false);
      },
      onError: (err) => {
        if (isPunchItemCodeExistsError(err)) {
          setFormError(t('errors.punchCodeExists'));
          return;
        }
        setFormError(errorMessage(err));
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.projects.punchItems.update.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.punchUpdated', { code: res.item.code }), 'success');
        onSaved(res, false);
        onOpenChange(false);
      },
      onError: (err) => {
        if (isPunchItemStaleError(err)) {
          toast(t('errors.punchStale'), 'error');
          setStaleConflict(true);
          setFormError(t('errors.punchStale'));
          return;
        }
        if (isPunchItemLockedError(err)) {
          toast(t('errors.punchLocked'), 'error');
          setStaleConflict(true);
          setFormError(t('errors.punchLocked'));
          return;
        }
        if (isPunchItemCodeExistsError(err)) {
          setFormError(t('errors.punchCodeExists'));
          return;
        }
        setFormError(errorMessage(err));
      },
    }),
  );

  const busy = createMutation.isPending || updateMutation.isPending;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setStaleConflict(false);

    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setFormError(t('errors.punchTitleRequired'));
      return;
    }
    const trimmedDue = dueDate.trim();
    if (trimmedDue && !ISO_DATE_RE.test(trimmedDue)) {
      setFormError(t('errors.invalidDate'));
      return;
    }
    const trimmedCode = code.trim();

    if (mode === 'create') {
      createMutation.mutate({
        projectId,
        ...(trimmedCode ? { code: trimmedCode } : {}),
        title: trimmedTitle,
        description: description.trim(),
        location: location.trim(),
        severity,
        assigneeMemberId: assigneeMemberId || null,
        subcontractId: subcontractId || null,
        taskId: taskId || null,
        dueDate: trimmedDue || null,
        idempotencyKey: crypto.randomUUID(),
      });
    } else if (item) {
      updateMutation.mutate({
        projectId,
        punchItemId: item.id,
        expectedUpdatedAt: expectedUpdatedAt || item.updatedAt,
        ...(trimmedCode ? { code: trimmedCode } : {}),
        title: trimmedTitle,
        description: description.trim(),
        location: location.trim(),
        ...(canChangeSeverity ? { severity } : {}),
        assigneeMemberId: assigneeMemberId || null,
        subcontractId: subcontractId || null,
        taskId: taskId || null,
        dueDate: trimmedDue || null,
        resolutionNote: resolutionNote.trim(),
        idempotencyKey: crypto.randomUUID(),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        data-testid="punch-item-form-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {mode === 'create' ? t('punchForm.createTitle') : t('punchForm.editTitle')}
          </DialogTitle>
          <DialogDescription>
            {mode === 'create' ? t('punchForm.createDescription') : t('punchForm.editDescription')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {staleConflict ? (
            <Alert variant="destructive" data-testid="punch-form-stale-alert">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{formError}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => {
                    setWaitingReload(true);
                    onReloadLatest();
                    setStaleConflict(false);
                    setFormError(null);
                  }}
                  data-testid="punch-form-reload-btn"
                >
                  {t('actions.refreshLatest')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : formError ? (
            <div data-testid="punch-form-error">
              <ErrorText>{formError}</ErrorText>
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor={titleId}>{t('punchForm.titleLabel')}</Label>
              <Input
                id={titleId}
                required
                maxLength={PROJECT_PUNCH_ITEM_TITLE_MAX}
                value={title}
                placeholder={t('punchForm.titlePlaceholder')}
                onChange={(e) => setTitle(e.target.value)}
                className="min-h-11"
                data-testid="punch-form-title"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={codeId}>{t('punchForm.codeLabel')}</Label>
              <Input
                id={codeId}
                maxLength={PROJECT_PUNCH_ITEM_CODE_MAX}
                value={code}
                placeholder={t('punchForm.codePlaceholder')}
                onChange={(e) => setCode(e.target.value)}
                className="min-h-11 font-mono"
                data-testid="punch-form-code"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor={severityId}>{t('punchForm.severityLabel')}</Label>
              <NativeSelect
                id={severityId}
                value={severity}
                disabled={!canChangeSeverity}
                onChange={(e) =>
                  setSeverity(e.target.value as ProjectPunchItemSeverityContract)
                }
                className="w-full [&>select]:min-h-11"
                data-testid="punch-form-severity"
              >
                {PROJECT_PUNCH_ITEM_SEVERITIES_CONTRACT.map((sev) => (
                  <NativeSelectOption key={sev} value={sev}>
                    {t(`severity.${sev}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
              {!canChangeSeverity && (
                <p className="text-xs text-muted-foreground">
                  {t('punchForm.criticalDowngradeHint')}
                </p>
              )}
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={locationId}>{t('punchForm.locationLabel')}</Label>
              <Input
                id={locationId}
                maxLength={PROJECT_PUNCH_ITEM_LOCATION_MAX}
                value={location}
                placeholder={t('punchForm.locationPlaceholder')}
                onChange={(e) => setLocation(e.target.value)}
                className="min-h-11"
                data-testid="punch-form-location"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={dueDateId}>{t('punchForm.dueDateLabel')}</Label>
              <Input
                id={dueDateId}
                type="date"
                value={dueDate}
                onChange={(e) => setDueDate(e.target.value)}
                className="min-h-11"
                data-testid="punch-form-due-date"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor={assigneeId}>{t('punchForm.assigneeLabel')}</Label>
              <NativeSelect
                id={assigneeId}
                value={assigneeMemberId}
                onChange={(e) => setAssigneeMemberId(e.target.value)}
                className="w-full [&>select]:min-h-11"
                data-testid="punch-form-assignee"
              >
                <NativeSelectOption value="">{t('punchForm.noAssignee')}</NativeSelectOption>
                {members.map((m) => (
                  <NativeSelectOption key={m.userId} value={m.userId}>
                    {m.displayName || m.email || m.userId}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={subcontractIdField}>{t('punchForm.subcontractLabel')}</Label>
              <NativeSelect
                id={subcontractIdField}
                value={subcontractId}
                onChange={(e) => setSubcontractId(e.target.value)}
                className="w-full [&>select]:min-h-11"
                data-testid="punch-form-subcontract"
              >
                <NativeSelectOption value="">{t('punchForm.noSubcontract')}</NativeSelectOption>
                {subcontracts.map((sub) => (
                  <NativeSelectOption key={sub.id} value={sub.id}>
                    {`${sub.code} - ${sub.title}`}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={taskIdField}>{t('punchForm.taskLabel')}</Label>
              <NativeSelect
                id={taskIdField}
                value={taskId}
                onChange={(e) => setTaskId(e.target.value)}
                className="w-full [&>select]:min-h-11"
                data-testid="punch-form-task"
              >
                <NativeSelectOption value="">{t('punchForm.noTask')}</NativeSelectOption>
                {tasks.map((task) => (
                  <NativeSelectOption key={task.id} value={task.id}>
                    {task.title}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={descriptionId}>{t('punchForm.descriptionLabel')}</Label>
            <Textarea
              id={descriptionId}
              rows={3}
              maxLength={PROJECT_PUNCH_ITEM_DESCRIPTION_MAX}
              value={description}
              placeholder={t('punchForm.descriptionPlaceholder')}
              onChange={(e) => setDescription(e.target.value)}
              data-testid="punch-form-description"
            />
          </div>

          {mode === 'edit' && (
            <div className="space-y-1.5">
              <Label htmlFor={resolutionNoteId}>{t('punchForm.resolutionNoteLabel')}</Label>
              <Textarea
                id={resolutionNoteId}
                rows={2}
                maxLength={PROJECT_PUNCH_ITEM_RESOLUTION_NOTE_MAX}
                value={resolutionNote}
                placeholder={t('punchForm.resolutionNotePlaceholder')}
                onChange={(e) => setResolutionNote(e.target.value)}
                data-testid="punch-form-resolution-note"
              />
            </div>
          )}

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              disabled={busy}
              data-testid="punch-form-submit"
            >
              {mode === 'create' ? t('actions.createPunchItem') : t('actions.saveChanges')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Transition Punch Item Dialog
// ---------------------------------------------------------------------------

interface PunchTransitionDialogProps {
  projectId: string;
  item: ProjectPunchItemView | null;
  targetStatus: ProjectPunchItemStatusContract | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onTransitioned: (res: ProjectPunchItemMutateResult) => void;
  onReloadLatest: () => void;
}

function PunchTransitionDialog({
  projectId,
  item,
  targetStatus,
  open,
  onOpenChange,
  onTransitioned,
  onReloadLatest,
}: PunchTransitionDialogProps) {
  const t = useTranslations('projects.punchHandover');
  const tc = useTranslations('common');
  const noteId = useId();

  const [resolutionNote, setResolutionNote] = useState('');
  const [errorText, setErrorText] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState('');
  const [waitingReload, setWaitingReload] = useState(false);
  const [snapshotUpdatedAt, setSnapshotUpdatedAt] = useState('');
  const initKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      initKeyRef.current = null;
      setWaitingReload(false);
      return;
    }
    const entityKey = `${item?.id ?? 'none'}:${targetStatus ?? 'none'}`;
    const currentUpdatedAt = item?.updatedAt ?? '';
    const shouldInit =
      initKeyRef.current !== entityKey ||
      (waitingReload && currentUpdatedAt !== '' && currentUpdatedAt !== snapshotUpdatedAt);
    if (!shouldInit) return;

    initKeyRef.current = entityKey;
    setWaitingReload(false);
    setExpectedUpdatedAt(currentUpdatedAt);
    setSnapshotUpdatedAt(currentUpdatedAt);
    setResolutionNote(item?.resolutionNote ?? '');
    setErrorText(null);
    setStaleConflict(false);
  }, [open, item, targetStatus, waitingReload, snapshotUpdatedAt]);

  const mutation = useMutation(
    orpc.projects.punchItems.transition.mutationOptions({
      onSuccess: (res) => {
        toast(
          t('toasts.punchTransitioned', {
            code: res.item.code,
            status: t(`punchStatus.${res.item.status}`),
          }),
          'success',
        );
        onTransitioned(res);
        onOpenChange(false);
      },
      onError: (err) => {
        if (isPunchItemStaleError(err)) {
          setStaleConflict(true);
          setErrorText(t('errors.punchStale'));
          return;
        }
        setErrorText(errorMessage(err));
      },
    }),
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!item || !targetStatus) return;
    setErrorText(null);
    setStaleConflict(false);
    mutation.mutate({
      projectId,
      punchItemId: item.id,
      expectedUpdatedAt: expectedUpdatedAt || item.updatedAt,
      status: targetStatus,
      resolutionNote: resolutionNote.trim(),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="sm:max-w-lg"
        data-testid="punch-transition-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {targetStatus
              ? t('transitionDialog.title', {
                  code: item?.code ?? '',
                  status: t(`punchStatus.${targetStatus}`),
                })
              : t('transitionDialog.fallbackTitle')}
          </DialogTitle>
          <DialogDescription>{t('transitionDialog.description')}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {staleConflict ? (
            <Alert variant="destructive" data-testid="punch-transition-stale-alert">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{errorText}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => {
                    setWaitingReload(true);
                    onReloadLatest();
                    setStaleConflict(false);
                    setErrorText(null);
                  }}
                  data-testid="punch-transition-reload-btn"
                >
                  {t('actions.refreshLatest')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : errorText ? (
            <ErrorText>{errorText}</ErrorText>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor={noteId}>{t('transitionDialog.noteLabel')}</Label>
            <Textarea
              id={noteId}
              rows={3}
              maxLength={PROJECT_PUNCH_ITEM_RESOLUTION_NOTE_MAX}
              value={resolutionNote}
              placeholder={t('transitionDialog.notePlaceholder')}
              onChange={(e) => setResolutionNote(e.target.value)}
              data-testid="punch-transition-note"
            />
          </div>

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={mutation.isPending}
              onClick={() => onOpenChange(false)}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              disabled={mutation.isPending || !item || !targetStatus}
              data-testid="punch-transition-submit"
            >
              {t('actions.confirmTransition')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Create / Edit Handover Dialog
// ---------------------------------------------------------------------------

interface HandoverFormDialogProps {
  mode: 'create' | 'edit';
  projectId: string;
  handover: ProjectHandoverView | null;
  canLinkEsign: boolean;
  esignEnvelopes: readonly SignEnvelopeBySourceItem[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSaved: (res: ProjectHandoverMutateResult, isNew: boolean) => void;
  onReloadLatest: () => void;
}

function HandoverFormDialog({
  mode,
  projectId,
  handover,
  canLinkEsign,
  esignEnvelopes,
  open,
  onOpenChange,
  onSaved,
  onReloadLatest,
}: HandoverFormDialogProps) {
  const t = useTranslations('projects.punchHandover');
  const tc = useTranslations('common');

  const titleId = useId();
  const numberId = useId();
  const dateId = useId();
  const clientNameId = useId();
  const clientContactId = useId();
  const scopeId = useId();
  const signEnvelopeIdField = useId();
  const portalVisibleId = useId();

  const [title, setTitle] = useState('');
  const [handoverNumber, setHandoverNumber] = useState('');
  const [handoverDate, setHandoverDate] = useState(() => vietnamToday(new Date()));
  const [clientName, setClientName] = useState('');
  const [clientContact, setClientContact] = useState('');
  const [scopeSummary, setScopeSummary] = useState('');
  const [signEnvelopeId, setSignEnvelopeId] = useState('');
  const [customEnvelopeMode, setCustomEnvelopeMode] = useState(false);
  const [clearUnavailableEnvelope, setClearUnavailableEnvelope] = useState(false);
  const [portalVisible, setPortalVisible] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState('');
  const [waitingReload, setWaitingReload] = useState(false);
  const [snapshotUpdatedAt, setSnapshotUpdatedAt] = useState('');

  const initKeyRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open) {
      initKeyRef.current = null;
      setWaitingReload(false);
      return;
    }
    const entityKey = `${mode}:${handover?.id ?? 'new'}`;
    const currentUpdatedAt = handover?.updatedAt ?? '';
    const shouldInit =
      initKeyRef.current !== entityKey ||
      (waitingReload && currentUpdatedAt !== '' && currentUpdatedAt !== snapshotUpdatedAt);
    if (!shouldInit) return;

    if (
      mode === 'edit' &&
      handover &&
      waitingReload &&
      (handover.status === 'signed' || handover.status === 'voided')
    ) {
      setWaitingReload(false);
      toast(t('errors.handoverSignedImmutable'), 'error');
      onOpenChange(false);
      return;
    }

    initKeyRef.current = entityKey;
    setWaitingReload(false);
    setExpectedUpdatedAt(currentUpdatedAt);
    setSnapshotUpdatedAt(currentUpdatedAt);
    setCustomEnvelopeMode(false);
    setClearUnavailableEnvelope(false);

    if (mode === 'edit' && handover) {
      setTitle(handover.title);
      setHandoverNumber(handover.handoverNumber);
      setHandoverDate(handover.handoverDate);
      setClientName(handover.clientName);
      setClientContact(handover.clientContact);
      setScopeSummary(handover.scopeSummary);
      setSignEnvelopeId(handover.signEnvelopeId ?? '');
      setPortalVisible(handover.portalVisible);
    } else {
      setTitle('');
      setHandoverNumber('');
      setHandoverDate(vietnamToday(new Date()));
      setClientName('');
      setClientContact('');
      setScopeSummary('');
      setSignEnvelopeId('');
      setPortalVisible(false);
    }
    setFormError(null);
    setStaleConflict(false);
  }, [open, mode, handover, waitingReload, snapshotUpdatedAt, onOpenChange, t]);

  const selectableEnvelopes = useMemo(
    () =>
      esignEnvelopes.filter((env) => !TERMINAL_BAD_ENVELOPE_STATUSES.has(env.status)),
    [esignEnvelopes],
  );

  const missingLinkedEnvelopeOption = useMemo(() => {
    const trimmed = signEnvelopeId.trim();
    if (!trimmed) return null;
    if (selectableEnvelopes.some((env) => env.envelopeId === trimmed)) return null;
    const known = esignEnvelopes.find((env) => env.envelopeId === trimmed);
    return {
      envelopeId: trimmed,
      label: known
        ? t('handoverForm.linkedEnvelopeCurrent', { label: known.title, status: known.status })
        : t('handoverForm.linkedEnvelopeUnavailable', { id: trimmed.slice(0, 8) }),
    };
  }, [signEnvelopeId, selectableEnvelopes, esignEnvelopes, t]);

  const createMutation = useMutation(
    orpc.projects.handovers.create.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.handoverCreated', { number: res.handover.handoverNumber }), 'success');
        onSaved(res, true);
        onOpenChange(false);
      },
      onError: (err) => {
        if (isHandoverNumberExistsError(err)) {
          setFormError(t('errors.handoverNumberExists'));
          return;
        }
        if (isInvalidSignEnvelopeError(err)) {
          setFormError(t('errors.invalidSignEnvelope'));
          return;
        }
        setFormError(errorMessage(err));
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.projects.handovers.update.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.handoverUpdated', { number: res.handover.handoverNumber }), 'success');
        onSaved(res, false);
        onOpenChange(false);
      },
      onError: (err) => {
        if (isHandoverStaleError(err)) {
          setStaleConflict(true);
          setFormError(t('errors.handoverStale'));
          return;
        }
        if (isHandoverSignedImmutableError(err)) {
          setStaleConflict(true);
          setFormError(t('errors.handoverSignedImmutable'));
          return;
        }
        if (isHandoverNumberExistsError(err)) {
          setFormError(t('errors.handoverNumberExists'));
          return;
        }
        if (isInvalidSignEnvelopeError(err)) {
          setFormError(t('errors.invalidSignEnvelope'));
          return;
        }
        setFormError(errorMessage(err));
      },
    }),
  );

  const busy = createMutation.isPending || updateMutation.isPending;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setStaleConflict(false);

    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setFormError(t('errors.handoverTitleRequired'));
      return;
    }
    const trimmedDate = handoverDate.trim();
    if (!ISO_DATE_RE.test(trimmedDate)) {
      setFormError(t('errors.handoverDateRequired'));
      return;
    }

    const trimmedNumber = handoverNumber.trim();
    const resolvedEnvelopeId = canLinkEsign
      ? signEnvelopeId.trim() || null
      : clearUnavailableEnvelope
        ? null
        : undefined;

    if (mode === 'create') {
      createMutation.mutate({
        projectId,
        ...(trimmedNumber ? { handoverNumber: trimmedNumber } : {}),
        title: trimmedTitle,
        handoverDate: trimmedDate,
        scopeSummary: scopeSummary.trim(),
        clientName: clientName.trim(),
        clientContact: clientContact.trim(),
        ...(resolvedEnvelopeId !== undefined ? { signEnvelopeId: resolvedEnvelopeId } : {}),
        portalVisible,
        idempotencyKey: crypto.randomUUID(),
      });
    } else if (handover) {
      updateMutation.mutate({
        projectId,
        handoverId: handover.id,
        expectedUpdatedAt: expectedUpdatedAt || handover.updatedAt,
        ...(trimmedNumber ? { handoverNumber: trimmedNumber } : {}),
        title: trimmedTitle,
        handoverDate: trimmedDate,
        scopeSummary: scopeSummary.trim(),
        clientName: clientName.trim(),
        clientContact: clientContact.trim(),
        ...(resolvedEnvelopeId !== undefined ? { signEnvelopeId: resolvedEnvelopeId } : {}),
        portalVisible,
        idempotencyKey: crypto.randomUUID(),
      });
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-2xl"
        data-testid="handover-form-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {mode === 'create' ? t('handoverForm.createTitle') : t('handoverForm.editTitle')}
          </DialogTitle>
          <DialogDescription>
            {mode === 'create'
              ? t('handoverForm.createDescription')
              : t('handoverForm.editDescription')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {staleConflict ? (
            <Alert variant="destructive" data-testid="handover-form-stale-alert">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{formError}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => {
                    setWaitingReload(true);
                    onReloadLatest();
                    setStaleConflict(false);
                    setFormError(null);
                  }}
                  data-testid="handover-form-reload-btn"
                >
                  {t('actions.refreshLatest')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : formError ? (
            <div data-testid="handover-form-error">
              <ErrorText>{formError}</ErrorText>
            </div>
          ) : null}

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor={titleId}>{t('handoverForm.titleLabel')}</Label>
              <Input
                id={titleId}
                required
                maxLength={PROJECT_HANDOVER_TITLE_MAX}
                value={title}
                placeholder={t('handoverForm.titlePlaceholder')}
                onChange={(e) => setTitle(e.target.value)}
                className="min-h-11"
                data-testid="handover-form-title"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={numberId}>{t('handoverForm.numberLabel')}</Label>
              <Input
                id={numberId}
                maxLength={PROJECT_HANDOVER_NUMBER_MAX}
                value={handoverNumber}
                placeholder={t('handoverForm.numberPlaceholder')}
                onChange={(e) => setHandoverNumber(e.target.value)}
                className="min-h-11 font-mono"
                data-testid="handover-form-number"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor={dateId}>{t('handoverForm.dateLabel')}</Label>
              <Input
                id={dateId}
                type="date"
                required
                value={handoverDate}
                onChange={(e) => setHandoverDate(e.target.value)}
                className="min-h-11"
                data-testid="handover-form-date"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={clientNameId}>{t('handoverForm.clientNameLabel')}</Label>
              <Input
                id={clientNameId}
                maxLength={PROJECT_HANDOVER_CLIENT_NAME_MAX}
                value={clientName}
                placeholder={t('handoverForm.clientNamePlaceholder')}
                onChange={(e) => setClientName(e.target.value)}
                className="min-h-11"
                data-testid="handover-form-client-name"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={clientContactId}>{t('handoverForm.clientContactLabel')}</Label>
              <Input
                id={clientContactId}
                maxLength={PROJECT_HANDOVER_CLIENT_CONTACT_MAX}
                value={clientContact}
                placeholder={t('handoverForm.clientContactPlaceholder')}
                onChange={(e) => setClientContact(e.target.value)}
                className="min-h-11"
                data-testid="handover-form-client-contact"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={scopeId}>{t('handoverForm.scopeSummaryLabel')}</Label>
            <Textarea
              id={scopeId}
              rows={3}
              maxLength={PROJECT_HANDOVER_SCOPE_SUMMARY_MAX}
              value={scopeSummary}
              placeholder={t('handoverForm.scopeSummaryPlaceholder')}
              onChange={(e) => setScopeSummary(e.target.value)}
              data-testid="handover-form-scope"
            />
          </div>

          {canLinkEsign ? (
            <div className="space-y-1.5">
              <Label htmlFor={signEnvelopeIdField}>{t('handoverForm.signEnvelopeLabel')}</Label>
              {!customEnvelopeMode && (selectableEnvelopes.length > 0 || missingLinkedEnvelopeOption) ? (
                <NativeSelect
                  id={signEnvelopeIdField}
                  value={signEnvelopeId}
                  onChange={(e) => {
                    if (e.target.value === '__custom__') {
                      setCustomEnvelopeMode(true);
                      return;
                    }
                    setSignEnvelopeId(e.target.value);
                  }}
                  className="w-full [&>select]:min-h-11"
                  data-testid="handover-form-sign-envelope"
                >
                  <NativeSelectOption value="">
                    {t('handoverForm.noSignEnvelope')}
                  </NativeSelectOption>
                  {missingLinkedEnvelopeOption && (
                    <NativeSelectOption value={missingLinkedEnvelopeOption.envelopeId}>
                      {missingLinkedEnvelopeOption.label}
                    </NativeSelectOption>
                  )}
                  {selectableEnvelopes.map((env) => (
                    <NativeSelectOption key={env.envelopeId} value={env.envelopeId}>
                      {`${env.title} (${env.status})`}
                    </NativeSelectOption>
                  ))}
                  <NativeSelectOption value="__custom__">
                    {t('handoverForm.customSignEnvelopeOption')}
                  </NativeSelectOption>
                </NativeSelect>
              ) : (
                <Input
                  id={signEnvelopeIdField}
                  value={signEnvelopeId}
                  placeholder={t('handoverForm.signEnvelopePlaceholder')}
                  onChange={(e) => setSignEnvelopeId(e.target.value)}
                  className="min-h-11 font-mono"
                  data-testid="handover-form-sign-envelope"
                />
              )}
              <p className="text-xs text-muted-foreground">{t('handoverForm.signEnvelopeHint')}</p>
            </div>
          ) : handover?.signEnvelopeId ? (
            <div
              className="space-y-2 rounded-lg border border-border bg-muted/30 p-3"
              data-testid="handover-form-unavailable-envelope"
            >
              <p className="text-xs text-muted-foreground">
                {clearUnavailableEnvelope
                  ? t('handoverForm.unlinkedPendingHint')
                  : t('handoverForm.unlinkUnavailableNotice', {
                      id: handover.signEnvelopeId.slice(0, 8),
                    })}
              </p>
              {!clearUnavailableEnvelope && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => {
                    setSignEnvelopeId('');
                    setClearUnavailableEnvelope(true);
                  }}
                  data-testid="handover-form-unlink-envelope-btn"
                >
                  {t('handoverForm.unlinkEnvelopeAction')}
                </Button>
              )}
            </div>
          ) : null}

          <div className="flex min-h-11 items-start gap-2.5 rounded-lg border border-border bg-muted/30 p-3">
            <Checkbox
              id={portalVisibleId}
              checked={portalVisible}
              onCheckedChange={(checked) => setPortalVisible(checked === true)}
              data-testid="handover-form-portal-visible"
            />
            <div className="space-y-0.5">
              <Label htmlFor={portalVisibleId} className="cursor-pointer font-medium">
                {t('handoverForm.portalVisibleLabel')}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t('handoverForm.portalVisibleHint')}
              </p>
            </div>
          </div>

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={busy}
              onClick={() => onOpenChange(false)}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              disabled={busy}
              data-testid="handover-form-submit"
            >
              {mode === 'create' ? t('actions.createHandover') : t('actions.saveChanges')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Mark Handover Ready Dialog (with Open-Critical Safety Gate)
// ---------------------------------------------------------------------------

interface HandoverMarkReadyDialogProps {
  projectId: string;
  handover: ProjectHandoverView | null;
  punchSummary: ProjectPunchListSummary;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onUpdated: (res: ProjectHandoverMutateResult) => void;
  onReloadLatest: () => void;
}

function HandoverMarkReadyDialog({
  projectId,
  handover,
  punchSummary,
  open,
  onOpenChange,
  onUpdated,
  onReloadLatest,
}: HandoverMarkReadyDialogProps) {
  const t = useTranslations('projects.punchHandover');
  const tc = useTranslations('common');
  const ackId = useId();
  const portalId = useId();

  const [acknowledgeOpenCritical, setAcknowledgeOpenCritical] = useState(false);
  const [portalVisible, setPortalVisible] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState('');
  const initKeyRef = useRef<string | null>(null);

  const needsAck = requiresOpenCriticalAck(punchSummary);

  useEffect(() => {
    if (!open) {
      initKeyRef.current = null;
      return;
    }
    const entityKey = handover?.id ?? 'none';
    if (initKeyRef.current === entityKey) return;
    initKeyRef.current = entityKey;
    setExpectedUpdatedAt(handover?.updatedAt ?? '');
    setPortalVisible(handover?.portalVisible ?? false);
    setAcknowledgeOpenCritical(false);
    setErrorText(null);
    setStaleConflict(false);
  }, [open, handover]);

  // Always reset open-critical confirmation whenever open critical count changes
  // without clobbering the user's portalVisible choice or error state.
  useEffect(() => {
    if (!open) return;
    setAcknowledgeOpenCritical(false);
  }, [open, punchSummary.openCriticalCount]);

  const mutation = useMutation(
    orpc.projects.handovers.markReady.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.handoverMarkedReady', { number: res.handover.handoverNumber }), 'success');
        onUpdated(res);
        onOpenChange(false);
      },
      onError: (err) => {
        if (isHandoverStaleError(err)) {
          setStaleConflict(true);
          setErrorText(t('errors.handoverStale'));
          return;
        }
        if (isOpenCriticalHandoverError(err)) {
          setErrorText(t('errors.openCriticalAckRequired'));
          onReloadLatest();
          return;
        }
        setErrorText(errorMessage(err));
      },
    }),
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!handover) return;
    setErrorText(null);
    setStaleConflict(false);
    if (needsAck && !acknowledgeOpenCritical) {
      setErrorText(t('errors.openCriticalAckRequired'));
      return;
    }
    mutation.mutate({
      projectId,
      handoverId: handover.id,
      expectedUpdatedAt: expectedUpdatedAt || handover.updatedAt,
      acknowledgeOpenCritical: needsAck ? acknowledgeOpenCritical : false,
      portalVisible,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="sm:max-w-lg"
        data-testid="handover-mark-ready-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('markReadyDialog.title')}</DialogTitle>
          <DialogDescription>
            {t('markReadyDialog.description', {
              number: handover?.handoverNumber ?? '',
              title: handover?.title ?? '',
            })}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {staleConflict ? (
            <Alert variant="destructive">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{errorText}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => {
                    onReloadLatest();
                    onOpenChange(false);
                  }}
                >
                  {t('actions.refreshLatest')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : errorText ? (
            <ErrorText>{errorText}</ErrorText>
          ) : null}

          <div className="rounded-lg border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
            {t('markReadyDialog.punchReadinessSummary', {
              total: String(punchSummary.total),
              verified: String(punchSummary.verifiedCount),
              openCritical: String(punchSummary.openCriticalCount),
            })}
          </div>

          {needsAck && (
            <div
              className="space-y-3 rounded-lg border border-destructive/40 bg-destructive/10 p-3"
              data-testid="handover-mark-ready-critical-warning"
            >
              <div className="flex items-start gap-2">
                <ProjectIcon name="alertTriangle" className="mt-0.5 text-destructive" />
                <p className="text-sm font-medium text-destructive">
                  {t('openCriticalGate.warning', { count: String(punchSummary.openCriticalCount) })}
                </p>
              </div>
              <div className="flex min-h-11 items-start gap-2.5">
                <Checkbox
                  id={ackId}
                  checked={acknowledgeOpenCritical}
                  onCheckedChange={(checked) => setAcknowledgeOpenCritical(checked === true)}
                  data-testid="handover-mark-ready-ack-checkbox"
                />
                <Label htmlFor={ackId} className="cursor-pointer text-xs font-medium text-foreground">
                  {t('openCriticalGate.markReadyCheckbox', {
                    count: String(punchSummary.openCriticalCount),
                  })}
                </Label>
              </div>
            </div>
          )}

          <div className="flex min-h-11 items-start gap-2.5 rounded-lg border border-border bg-muted/30 p-3">
            <Checkbox
              id={portalId}
              checked={portalVisible}
              onCheckedChange={(checked) => setPortalVisible(checked === true)}
              data-testid="handover-mark-ready-portal-visible"
            />
            <div className="space-y-0.5">
              <Label htmlFor={portalId} className="cursor-pointer text-xs font-medium">
                {t('handoverForm.portalVisibleLabel')}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t('handoverForm.portalVisibleHint')}
              </p>
            </div>
          </div>

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={mutation.isPending}
              onClick={() => onOpenChange(false)}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              disabled={mutation.isPending || (needsAck && !acknowledgeOpenCritical)}
              data-testid="handover-mark-ready-submit"
            >
              {t('actions.confirmMarkReady')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Human Client Sign-Off Dialog (with Fresh Open-Critical Safety Gate)
// ---------------------------------------------------------------------------

interface HandoverSignDialogProps {
  projectId: string;
  handover: ProjectHandoverView | null;
  punchSummary: ProjectPunchListSummary;
  canLinkEsign: boolean;
  esignEnvelopes: readonly SignEnvelopeBySourceItem[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSigned: (res: ProjectHandoverMutateResult) => void;
  onReloadLatest: () => void;
}

function HandoverSignDialog({
  projectId,
  handover,
  punchSummary,
  canLinkEsign,
  esignEnvelopes,
  open,
  onOpenChange,
  onSigned,
  onReloadLatest,
}: HandoverSignDialogProps) {
  const t = useTranslations('projects.punchHandover');
  const tc = useTranslations('common');
  const signerId = useId();
  const envelopeIdField = useId();
  const ackId = useId();
  const portalId = useId();

  const [signedByClientName, setSignedByClientName] = useState('');
  const [signEnvelopeId, setSignEnvelopeId] = useState('');
  const [customEnvelopeMode, setCustomEnvelopeMode] = useState(false);
  const [clearUnavailableEnvelope, setClearUnavailableEnvelope] = useState(false);
  const [portalVisible, setPortalVisible] = useState(false);
  const [acknowledgeOpenCritical, setAcknowledgeOpenCritical] = useState(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [staleConflict, setStaleConflict] = useState(false);
  const [expectedUpdatedAt, setExpectedUpdatedAt] = useState('');
  const initKeyRef = useRef<string | null>(null);

  const needsAck = requiresOpenCriticalAck(punchSummary);

  const completedEnvelopes = useMemo(
    () => esignEnvelopes.filter((env) => env.status === 'completed'),
    [esignEnvelopes],
  );

  const missingCompletedEnvelopeOption = useMemo(() => {
    const trimmed = signEnvelopeId.trim();
    if (!trimmed) return null;
    if (completedEnvelopes.some((env) => env.envelopeId === trimmed)) return null;
    const known = esignEnvelopes.find((env) => env.envelopeId === trimmed);
    return {
      envelopeId: trimmed,
      label: known
        ? t('handoverForm.linkedEnvelopeCurrent', { label: known.title, status: known.status })
        : t('handoverForm.linkedEnvelopeUnavailable', { id: trimmed.slice(0, 8) }),
    };
  }, [signEnvelopeId, completedEnvelopes, esignEnvelopes, t]);

  useEffect(() => {
    if (!open) {
      initKeyRef.current = null;
      return;
    }
    const entityKey = handover?.id ?? 'none';
    if (initKeyRef.current === entityKey) return;
    initKeyRef.current = entityKey;
    setExpectedUpdatedAt(handover?.updatedAt ?? '');
    setSignedByClientName(handover?.clientName ?? '');
    setSignEnvelopeId(handover?.signEnvelopeId ?? '');
    setCustomEnvelopeMode(false);
    setClearUnavailableEnvelope(false);
    setPortalVisible(handover?.portalVisible ?? false);
    // Fresh unchecked-by-default human confirmation on every open.
    setAcknowledgeOpenCritical(false);
    setErrorText(null);
    setStaleConflict(false);
  }, [open, handover]);

  // Reset only the critical-defect acknowledgement if openCriticalCount changes
  // while the sign dialog stays open, preserving the typed signer name.
  useEffect(() => {
    if (!open) return;
    setAcknowledgeOpenCritical(false);
  }, [open, punchSummary.openCriticalCount]);

  const mutation = useMutation(
    orpc.projects.handovers.sign.mutationOptions({
      onSuccess: (res) => {
        toast(t('toasts.handoverSigned', { number: res.handover.handoverNumber }), 'success');
        onSigned(res);
        onOpenChange(false);
      },
      onError: (err) => {
        if (isHandoverStaleError(err)) {
          setStaleConflict(true);
          setErrorText(t('errors.handoverStale'));
          return;
        }
        if (isOpenCriticalHandoverError(err)) {
          setErrorText(t('errors.openCriticalAckRequired'));
          onReloadLatest();
          return;
        }
        if (isInvalidSignEnvelopeError(err)) {
          setErrorText(t('errors.invalidCompletedSignEnvelope'));
          return;
        }
        setErrorText(errorMessage(err));
      },
    }),
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!handover) return;
    setErrorText(null);
    setStaleConflict(false);

    const trimmedSigner = signedByClientName.trim();
    if (!trimmedSigner) {
      setErrorText(t('errors.signerNameRequired'));
      return;
    }
    if (needsAck && !acknowledgeOpenCritical) {
      setErrorText(t('errors.openCriticalAckRequired'));
      return;
    }

    const resolvedEnvelope = canLinkEsign
      ? signEnvelopeId.trim() || null
      : clearUnavailableEnvelope
        ? null
        : undefined;

    mutation.mutate({
      projectId,
      handoverId: handover.id,
      expectedUpdatedAt: expectedUpdatedAt || handover.updatedAt,
      signedByClientName: trimmedSigner,
      ...(resolvedEnvelope !== undefined ? { signEnvelopeId: resolvedEnvelope } : {}),
      acknowledgeOpenCritical: needsAck ? acknowledgeOpenCritical : false,
      portalVisible,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90vh] overflow-y-auto sm:max-w-lg"
        data-testid="handover-sign-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('signDialog.title')}</DialogTitle>
          <DialogDescription>
            {t('signDialog.description', {
              number: handover?.handoverNumber ?? '',
              title: handover?.title ?? '',
            })}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4">
          {staleConflict ? (
            <Alert variant="destructive">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{errorText}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => {
                    onReloadLatest();
                    onOpenChange(false);
                  }}
                >
                  {t('actions.refreshLatest')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : errorText ? (
            <div data-testid="handover-sign-error">
              <ErrorText>{errorText}</ErrorText>
            </div>
          ) : null}

          <div className="space-y-1.5">
            <Label htmlFor={signerId}>{t('signDialog.signerNameLabel')}</Label>
            <Input
              id={signerId}
              required
              maxLength={PROJECT_HANDOVER_SIGNED_BY_MAX}
              value={signedByClientName}
              placeholder={t('signDialog.signerNamePlaceholder')}
              onChange={(e) => setSignedByClientName(e.target.value)}
              className="min-h-11"
              data-testid="handover-sign-client-name"
            />
          </div>

          {canLinkEsign ? (
            <div className="space-y-1.5">
              <Label htmlFor={envelopeIdField}>{t('signDialog.signEnvelopeLabel')}</Label>
              {!customEnvelopeMode && (completedEnvelopes.length > 0 || missingCompletedEnvelopeOption) ? (
                <NativeSelect
                  id={envelopeIdField}
                  value={signEnvelopeId}
                  onChange={(e) => {
                    if (e.target.value === '__custom__') {
                      setCustomEnvelopeMode(true);
                      return;
                    }
                    setSignEnvelopeId(e.target.value);
                  }}
                  className="w-full [&>select]:min-h-11"
                  data-testid="handover-sign-envelope-input"
                >
                  <NativeSelectOption value="">
                    {t('handoverForm.noSignEnvelope')}
                  </NativeSelectOption>
                  {missingCompletedEnvelopeOption && (
                    <NativeSelectOption value={missingCompletedEnvelopeOption.envelopeId}>
                      {missingCompletedEnvelopeOption.label}
                    </NativeSelectOption>
                  )}
                  {completedEnvelopes.map((env) => (
                    <NativeSelectOption key={env.envelopeId} value={env.envelopeId}>
                      {env.title}
                    </NativeSelectOption>
                  ))}
                  <NativeSelectOption value="__custom__">
                    {t('handoverForm.customSignEnvelopeOption')}
                  </NativeSelectOption>
                </NativeSelect>
              ) : (
                <Input
                  id={envelopeIdField}
                  value={signEnvelopeId}
                  placeholder={t('signDialog.signEnvelopePlaceholder')}
                  onChange={(e) => setSignEnvelopeId(e.target.value)}
                  className="min-h-11 font-mono"
                  data-testid="handover-sign-envelope-input"
                />
              )}
              <p className="text-xs text-muted-foreground">{t('signDialog.signEnvelopeHint')}</p>
            </div>
          ) : handover?.signEnvelopeId ? (
            <div
              className="space-y-2 rounded-lg border border-border bg-muted/30 p-3"
              data-testid="handover-sign-unavailable-envelope"
            >
              <p className="text-xs text-muted-foreground">
                {clearUnavailableEnvelope
                  ? t('handoverForm.unlinkedPendingHint')
                  : t('handoverForm.unlinkUnavailableNotice', {
                      id: handover.signEnvelopeId.slice(0, 8),
                    })}
              </p>
              {!clearUnavailableEnvelope && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => {
                    setSignEnvelopeId('');
                    setClearUnavailableEnvelope(true);
                  }}
                  data-testid="handover-sign-unlink-envelope-btn"
                >
                  {t('handoverForm.unlinkEnvelopeAction')}
                </Button>
              )}
            </div>
          ) : null}

          {needsAck && (
            <div
              className="space-y-3 rounded-lg border border-destructive/40 bg-destructive/10 p-3"
              data-testid="handover-sign-critical-warning"
            >
              <div className="flex items-start gap-2">
                <ProjectIcon name="alertTriangle" className="mt-0.5 text-destructive" />
                <p className="text-sm font-medium text-destructive">
                  {t('openCriticalGate.warning', { count: String(punchSummary.openCriticalCount) })}
                </p>
              </div>
              <div className="flex min-h-11 items-start gap-2.5">
                <Checkbox
                  id={ackId}
                  checked={acknowledgeOpenCritical}
                  onCheckedChange={(checked) => setAcknowledgeOpenCritical(checked === true)}
                  data-testid="handover-sign-ack-checkbox"
                />
                <Label htmlFor={ackId} className="cursor-pointer text-xs font-medium text-foreground">
                  {t('openCriticalGate.signCheckbox', {
                    count: String(punchSummary.openCriticalCount),
                  })}
                </Label>
              </div>
            </div>
          )}

          <div className="flex min-h-11 items-start gap-2.5 rounded-lg border border-border bg-muted/30 p-3">
            <Checkbox
              id={portalId}
              checked={portalVisible}
              onCheckedChange={(checked) => setPortalVisible(checked === true)}
              data-testid="handover-sign-portal-visible"
            />
            <div className="space-y-0.5">
              <Label htmlFor={portalId} className="cursor-pointer text-xs font-medium">
                {t('handoverForm.portalVisibleLabel')}
              </Label>
              <p className="text-xs text-muted-foreground">
                {t('handoverForm.portalVisibleHint')}
              </p>
            </div>
          </div>

          <Alert>
            <AlertDescription className="text-xs">
              {t('signDialog.immutableNotice')}
            </AlertDescription>
          </Alert>

          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={mutation.isPending}
              onClick={() => onOpenChange(false)}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              disabled={mutation.isPending || (needsAck && !acknowledgeOpenCritical)}
              data-testid="handover-sign-submit"
            >
              {t('actions.confirmSign')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Main Studio Panel
// ---------------------------------------------------------------------------

export function ProjectPunchHandoverPanel({
  slug,
  projectId,
  projectName,
  projectStatus,
  projectVisibility = 'team',
  canWrite,
  canManage,
  currentUserId = null,
  tasks = [],
  members = [],
  signAppEnabled = false,
  onOpenTask,
  onOpenPortalTab,
  advisorSlot,
  initialPunchListData,
  initialPunchDetailData,
  initialHandoverListData,
  initialSubcontracts,
  initialSignEnvelopes,
  doApiFetch,
  searchDebounceMs = 200,
}: ProjectPunchHandoverPanelProps) {
  const t = useTranslations('projects.punchHandover');
  const tc = useTranslations('common');
  const f = useFormat();
  const queryClient = useQueryClient();

  const [activeWorkspace, setActiveWorkspace] = useState<'punch' | 'handovers'>('punch');

  // Punch list filter state
  const [statusFilter, setStatusFilter] = useState<'all' | ProjectPunchItemStatusContract>('all');
  const [severityFilter, setSeverityFilter] = useState<'all' | ProjectPunchItemSeverityContract>('all');
  const [locationFilter, setLocationFilter] = useState('');
  const [subcontractFilter, setSubcontractFilter] = useState('');
  const [assigneeFilter, setAssigneeFilter] = useState('');
  const [searchDraft, setSearchDraft] = useState('');
  const [searchQuery, setSearchQuery] = useState('');

  // Handover filter state
  const [handoverStatusFilter, setHandoverStatusFilter] = useState<
    'all' | ProjectHandoverStatusContract
  >('all');

  // Selection state
  const [selectedPunchId, setSelectedPunchId] = useState<string>(
    () => initialPunchDetailData?.item.id ?? initialPunchListData?.items[0]?.id ?? '',
  );
  const [selectedHandoverId, setSelectedHandoverId] = useState<string>(
    () => initialHandoverListData?.items[0]?.id ?? '',
  );
  const pendingSelectPunchIdRef = useRef<string | null>(null);
  const pendingSelectHandoverIdRef = useRef<string | null>(null);

  // Dialog states (capture target entities by ID on open so background refetches
  // never silently retarget an open dialog to a different punch item or handover)
  const [punchFormOpen, setPunchFormOpen] = useState(false);
  const [punchFormMode, setPunchFormMode] = useState<'create' | 'edit'>('create');
  const [punchFormTarget, setPunchFormTarget] = useState<ProjectPunchItemView | null>(null);
  const [transitionDialog, setTransitionDialog] = useState<{
    item: ProjectPunchItemView;
    targetStatus: ProjectPunchItemStatusContract;
  } | null>(null);
  const [deletePunchTarget, setDeletePunchTarget] = useState<ProjectPunchItemView | null>(null);
  const [deletePunchError, setDeletePunchError] = useState<string | null>(null);

  const [handoverFormOpen, setHandoverFormOpen] = useState(false);
  const [handoverFormMode, setHandoverFormMode] = useState<'create' | 'edit'>('create');
  const [handoverFormTarget, setHandoverFormTarget] = useState<ProjectHandoverView | null>(null);
  const [markReadyTarget, setMarkReadyTarget] = useState<ProjectHandoverView | null>(null);
  const [signTarget, setSignTarget] = useState<ProjectHandoverView | null>(null);
  const [voidTarget, setVoidTarget] = useState<ProjectHandoverView | null>(null);
  const [voidError, setVoidError] = useState<string | null>(null);
  const [voidStaleConflict, setVoidStaleConflict] = useState(false);
  const [deleteHandoverTarget, setDeleteHandoverTarget] = useState<ProjectHandoverView | null>(null);
  const [deleteHandoverError, setDeleteHandoverError] = useState<string | null>(null);

  // Photo gallery & upload state
  const [photoKindFilter, setPhotoKindFilter] = useState<'all' | ProjectPunchItemPhotoKindContract>('all');
  const [uploadFile, setUploadFile] = useState<File | null>(null);
  const [uploadKind, setUploadKind] = useState<ProjectPunchItemPhotoKindContract>('before');
  const [uploadCaption, setUploadCaption] = useState('');
  const [uploadBusy, setUploadBusy] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [confirmDeletePhotoId, setConfirmDeletePhotoId] = useState<string | null>(null);
  const [lightboxPhotoId, setLightboxPhotoId] = useState<string | null>(null);
  const [downloadingPhotoId, setDownloadingPhotoId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [photoBlobMap, setPhotoBlobMap] = useState<
    Record<string, { url: string | null; blob: Blob | null; loading: boolean; error: boolean }>
  >({});
  const [photoRetryNonce, setPhotoRetryNonce] = useState(0);
  const objectUrlMapRef = useRef<Map<string, string>>(new Map());
  const mountedRef = useRef(true);
  const scopeKeyRef = useRef(`${slug}:${projectId}`);

  // Keep latest unfiltered photo count so KPI strip remains meaningful when filters narrow rows.
  const [cachedUnfilteredPhotoCount, setCachedUnfilteredPhotoCount] = useState<number>(() =>
    initialPunchListData ? countTotalPunchPhotos(initialPunchListData.items) : 0,
  );

  // Debounce search query
  useEffect(() => {
    if (searchDebounceMs <= 0) {
      setSearchQuery(searchDraft.trim());
      return;
    }
    const handle = setTimeout(() => {
      setSearchQuery(searchDraft.trim());
    }, searchDebounceMs);
    return () => clearTimeout(handle);
  }, [searchDraft, searchDebounceMs]);

  useEffect(() => {
    mountedRef.current = true;
    const urls = objectUrlMapRef.current;
    return () => {
      mountedRef.current = false;
      for (const url of urls.values()) {
        URL.revokeObjectURL(url);
      }
      urls.clear();
    };
  }, []);

  // Reset scope state when project/org changes
  useEffect(() => {
    const nextScope = `${slug}:${projectId}`;
    if (scopeKeyRef.current === nextScope) return;
    scopeKeyRef.current = nextScope;
    for (const url of objectUrlMapRef.current.values()) {
      URL.revokeObjectURL(url);
    }
    objectUrlMapRef.current.clear();
    setPhotoBlobMap({});
    setSelectedPunchId(initialPunchDetailData?.item.id ?? initialPunchListData?.items[0]?.id ?? '');
    setSelectedHandoverId(initialHandoverListData?.items[0]?.id ?? '');
    setCachedUnfilteredPhotoCount(
      initialPunchListData ? countTotalPunchPhotos(initialPunchListData.items) : 0,
    );
    setPunchFormOpen(false);
    setPunchFormTarget(null);
    setTransitionDialog(null);
    setDeletePunchTarget(null);
    setHandoverFormOpen(false);
    setHandoverFormTarget(null);
    setMarkReadyTarget(null);
    setSignTarget(null);
    setVoidTarget(null);
    setVoidStaleConflict(false);
    setDeleteHandoverTarget(null);
    setLightboxPhotoId(null);
    pendingSelectPunchIdRef.current = null;
    pendingSelectHandoverIdRef.current = null;
    setUploadError(null);
  }, [slug, projectId, initialPunchDetailData, initialPunchListData, initialHandoverListData]);

  const hasActiveServerPunchFilters =
    statusFilter !== 'all' ||
    severityFilter !== 'all' ||
    Boolean(subcontractFilter) ||
    Boolean(assigneeFilter) ||
    Boolean(searchQuery);
  const hasAnyPunchFilters = hasActiveServerPunchFilters || Boolean(locationFilter.trim());

  const punchListInput = useMemo(
    () => ({
      projectId,
      ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
      ...(severityFilter !== 'all' ? { severity: severityFilter } : {}),
      ...(subcontractFilter ? { subcontractId: subcontractFilter } : {}),
      ...(assigneeFilter ? { assigneeMemberId: assigneeFilter } : {}),
      ...(searchQuery ? { search: searchQuery } : {}),
      limit: PROJECT_PUNCH_ITEM_DEFAULT_LIMIT,
    }),
    [projectId, statusFilter, severityFilter, subcontractFilter, assigneeFilter, searchQuery],
  );

  const punchListQuery = useQuery({
    ...orpc.projects.punchItems.list.queryOptions({ input: punchListInput }),
    ...(initialPunchListData && !hasActiveServerPunchFilters
      ? { initialData: initialPunchListData }
      : {}),
    retry: false,
  });

  const handoverListInput = useMemo(
    () => ({
      projectId,
      ...(handoverStatusFilter !== 'all' ? { status: handoverStatusFilter } : {}),
      limit: PROJECT_HANDOVER_DEFAULT_LIMIT,
    }),
    [projectId, handoverStatusFilter],
  );

  const handoverListQuery = useQuery({
    ...orpc.projects.handovers.list.queryOptions({ input: handoverListInput }),
    ...(initialHandoverListData && handoverStatusFilter === 'all'
      ? { initialData: initialHandoverListData }
      : {}),
    retry: false,
  });

  const subcontractsQuery = useQuery({
    ...orpc.projects.subcontracts.list.queryOptions({
      input: { projectId, limit: 50 },
    }),
    enabled: initialSubcontracts === undefined && canManage && Boolean(projectId),
    staleTime: 60_000,
    retry: false,
  });

  const canLinkEsign = signAppEnabled && projectVisibility !== 'private';
  const signEnvelopesQuery = useQuery({
    ...orpc.sign.envelope.by_source.queryOptions({
      input: { sourceKind: 'project_acceptance', sourceIds: [projectId] },
    }),
    enabled: initialSignEnvelopes === undefined && canLinkEsign && canManage && Boolean(projectId),
    staleTime: 30_000,
    retry: false,
  });

  const rawPunchItems = punchListQuery.data?.items ?? [];
  const visiblePunchItems = useMemo(
    () => filterPunchItemsByLocation(rawPunchItems, locationFilter),
    [rawPunchItems, locationFilter],
  );

  useEffect(() => {
    if (!hasActiveServerPunchFilters && punchListQuery.data) {
      setCachedUnfilteredPhotoCount(countTotalPunchPhotos(punchListQuery.data.items));
    }
  }, [hasActiveServerPunchFilters, punchListQuery.data]);

  const punchSummary: ProjectPunchListSummary =
    punchListQuery.data?.summary ??
    handoverListQuery.data?.punchSummary ??
    emptyPunchSummary(projectId);

  const effectiveCanManage =
    canManagePunchHandover(
      punchListQuery.data?.canManage ?? handoverListQuery.data?.canManage ?? canManage,
      projectStatus,
    );
  const effectiveCanMutate = canMutatePunchItems(canWrite, projectStatus);
  const isArchived = projectStatus === 'archived';

  const subcontracts = useMemo<readonly Pick<ProjectSubcontractItem, 'id' | 'code' | 'title'>[]>(
    () => {
      if (initialSubcontracts) return initialSubcontracts;
      if (subcontractsQuery.data?.items) return subcontractsQuery.data.items;
      // Fallback: derive unique subcontracts referenced by punch items for non-managers.
      const seen = new Map<string, { id: string; code: string; title: string }>();
      for (const item of rawPunchItems) {
        if (item.subcontractId && !seen.has(item.subcontractId)) {
          seen.set(item.subcontractId, {
            id: item.subcontractId,
            code: item.subcontractCode ?? item.subcontractId.slice(0, 8),
            title: item.subcontractTitle ?? '',
          });
        }
      }
      return [...seen.values()];
    },
    [initialSubcontracts, subcontractsQuery.data?.items, rawPunchItems],
  );

  const esignEnvelopes = useMemo<readonly SignEnvelopeBySourceItem[]>(
    () => initialSignEnvelopes ?? signEnvelopesQuery.data?.items ?? [],
    [initialSignEnvelopes, signEnvelopesQuery.data?.items],
  );

  // Sync selected punch item with visible list (preserving freshly created IDs while refetching)
  useEffect(() => {
    if (punchListQuery.data === undefined) return;
    const pendingId = pendingSelectPunchIdRef.current;
    if (pendingId) {
      if (visiblePunchItems.some((item) => item.id === pendingId)) {
        pendingSelectPunchIdRef.current = null;
        if (selectedPunchId !== pendingId) setSelectedPunchId(pendingId);
        return;
      }
      if (punchListQuery.isFetching) return;
      pendingSelectPunchIdRef.current = null;
    }
    if (visiblePunchItems.length === 0) {
      if (selectedPunchId !== '') setSelectedPunchId('');
      return;
    }
    if (!visiblePunchItems.some((item) => item.id === selectedPunchId)) {
      setSelectedPunchId(visiblePunchItems[0]!.id);
    }
  }, [visiblePunchItems, selectedPunchId, punchListQuery.data, punchListQuery.isFetching]);

  const handoverItems = handoverListQuery.data?.items ?? [];

  // Sync selected handover with list (preserving freshly created IDs while refetching)
  useEffect(() => {
    if (handoverListQuery.data === undefined) return;
    const pendingId = pendingSelectHandoverIdRef.current;
    if (pendingId) {
      if (handoverItems.some((item) => item.id === pendingId)) {
        pendingSelectHandoverIdRef.current = null;
        if (selectedHandoverId !== pendingId) setSelectedHandoverId(pendingId);
        return;
      }
      if (handoverListQuery.isFetching) return;
      pendingSelectHandoverIdRef.current = null;
    }
    if (handoverItems.length === 0) {
      if (selectedHandoverId !== '') setSelectedHandoverId('');
      return;
    }
    if (!handoverItems.some((item) => item.id === selectedHandoverId)) {
      setSelectedHandoverId(handoverItems[0]!.id);
    }
  }, [handoverItems, selectedHandoverId, handoverListQuery.data, handoverListQuery.isFetching]);

  const punchDetailQuery = useQuery({
    ...orpc.projects.punchItems.get.queryOptions({
      input: { projectId, punchItemId: selectedPunchId },
    }),
    enabled: Boolean(selectedPunchId),
    ...(initialPunchDetailData && initialPunchDetailData.item.id === selectedPunchId
      ? { initialData: initialPunchDetailData }
      : {}),
    retry: false,
  });

  const activePunchItem: ProjectPunchItemView | null = useMemo(() => {
    if (punchDetailQuery.data?.item && punchDetailQuery.data.item.id === selectedPunchId) {
      return punchDetailQuery.data.item;
    }
    return visiblePunchItems.find((item) => item.id === selectedPunchId) ?? null;
  }, [punchDetailQuery.data, visiblePunchItems, selectedPunchId]);

  const activePhotos: readonly ProjectPunchItemPhotoItem[] = useMemo(() => {
    if (punchDetailQuery.data?.item.id === selectedPunchId) {
      return punchDetailQuery.data.photos;
    }
    return [];
  }, [punchDetailQuery.data, selectedPunchId]);

  const activeHandover: ProjectHandoverView | null = useMemo(
    () => handoverItems.find((item) => item.id === selectedHandoverId) ?? null,
    [handoverItems, selectedHandoverId],
  );

  // Resolve fresh snapshots strictly by matching entity ID for open dialogs
  // (so background refetches refresh updatedAt after stale conflicts without ever swapping items).
  const resolvedPunchFormItem = useMemo(() => {
    if (punchFormMode !== 'edit' || !punchFormTarget) return null;
    if (punchDetailQuery.data?.item.id === punchFormTarget.id) {
      return punchDetailQuery.data.item;
    }
    return rawPunchItems.find((item) => item.id === punchFormTarget.id) ?? punchFormTarget;
  }, [punchFormMode, punchFormTarget, punchDetailQuery.data, rawPunchItems]);

  const resolvedTransitionItem = useMemo(() => {
    if (!transitionDialog) return null;
    const targetId = transitionDialog.item.id;
    if (punchDetailQuery.data?.item.id === targetId) {
      return punchDetailQuery.data.item;
    }
    return rawPunchItems.find((item) => item.id === targetId) ?? transitionDialog.item;
  }, [transitionDialog, punchDetailQuery.data, rawPunchItems]);

  const resolvedHandoverFormItem = useMemo(() => {
    if (handoverFormMode !== 'edit' || !handoverFormTarget) return null;
    return handoverItems.find((h) => h.id === handoverFormTarget.id) ?? handoverFormTarget;
  }, [handoverFormMode, handoverFormTarget, handoverItems]);

  const resolvedVoidTarget = useMemo(() => {
    if (!voidTarget) return null;
    return handoverItems.find((h) => h.id === voidTarget.id) ?? voidTarget;
  }, [voidTarget, handoverItems]);

  // If a dialog's target punch item was deleted on the server (unfiltered list settled without it), close cleanly.
  useEffect(() => {
    if (hasActiveServerPunchFilters || punchListQuery.data === undefined || punchListQuery.isFetching) {
      return;
    }
    if (punchSummary.total > rawPunchItems.length) return;
    if (
      punchFormOpen &&
      punchFormMode === 'edit' &&
      punchFormTarget &&
      !rawPunchItems.some((item) => item.id === punchFormTarget.id)
    ) {
      setPunchFormOpen(false);
      setPunchFormTarget(null);
    }
    if (
      transitionDialog &&
      !rawPunchItems.some((item) => item.id === transitionDialog.item.id)
    ) {
      setTransitionDialog(null);
    }
  }, [
    hasActiveServerPunchFilters,
    punchListQuery.data,
    punchListQuery.isFetching,
    punchSummary.total,
    rawPunchItems,
    punchFormOpen,
    punchFormMode,
    punchFormTarget,
    transitionDialog,
  ]);

  // Reset per-item photo transient state when switching selected punch item
  useEffect(() => {
    setPhotoKindFilter('all');
    setUploadFile(null);
    setUploadCaption('');
    setUploadError(null);
    setConfirmDeletePhotoId(null);
    setLightboxPhotoId(null);
    if (fileInputRef.current) fileInputRef.current.value = '';
  }, [selectedPunchId]);

  // Fetch authenticated photo blobs with bounded concurrency + URL cleanup
  const activePhotoIdsKey = activePhotos.map((p) => p.id).join(',');
  useEffect(() => {
    const currentIds = new Set(activePhotos.map((p) => p.id));
    for (const [id, url] of objectUrlMapRef.current.entries()) {
      if (!currentIds.has(id)) {
        URL.revokeObjectURL(url);
        objectUrlMapRef.current.delete(id);
      }
    }

    if (activePhotos.length === 0) {
      setPhotoBlobMap({});
      return;
    }

    const toFetch = activePhotos.filter((p) => !objectUrlMapRef.current.has(p.id));
    setPhotoBlobMap((prev) => {
      const next: typeof prev = {};
      for (const p of activePhotos) {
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
          const blob = await fetchProjectPunchPhotoBlob({
            photoId: photo.id,
            orgSlug: slug,
            signal: controller.signal,
            doApiFetch,
          });
          if (cancelled || !mountedRef.current) return;
          const objectUrl = URL.createObjectURL(blob);
          const prevUrl = objectUrlMapRef.current.get(photo.id);
          if (prevUrl) URL.revokeObjectURL(prevUrl);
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
      { length: Math.min(MAX_CONCURRENT_PHOTO_FETCHES, toFetch.length) },
      () => worker(),
    );
    void Promise.all(workers);

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activePhotoIdsKey, photoRetryNonce, slug, doApiFetch]);

  const reloadAll = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: orpc.projects.punchItems.list.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.projects.punchItems.get.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.projects.punchItems.summary.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.projects.handovers.list.key() });
    void queryClient.invalidateQueries({ queryKey: orpc.projects.handovers.get.key() });
  }, [queryClient]);

  // Synchronously patch active React Query caches with fresh server item/summary snapshots
  // so rapid back-to-back mutations (e.g., open -> in_progress -> ready_for_verify) immediately
  // carry the new updatedAt instead of racing with async invalidation.
  const patchPunchMutationInCache = useCallback(
    (res: ProjectPunchItemMutateResult) => {
      const listOpts = orpc.projects.punchItems.list.queryOptions({ input: punchListInput });
      queryClient.setQueryData<ProjectPunchItemListResult | undefined>(
        listOpts.queryKey,
        (prev) => {
          if (!prev) return prev;
          const exists = prev.items.some((item) => item.id === res.item.id);
          const nextItems = exists
            ? prev.items.map((item) => (item.id === res.item.id ? res.item : item))
            : [res.item, ...prev.items];
          return { ...prev, items: nextItems, summary: res.summary };
        },
      );
      const detailOpts = orpc.projects.punchItems.get.queryOptions({
        input: { projectId, punchItemId: res.item.id },
      });
      queryClient.setQueryData<ProjectPunchItemDetail | undefined>(
        detailOpts.queryKey,
        (prev) => (prev ? { ...prev, item: res.item } : prev),
      );
      const hoListOpts = orpc.projects.handovers.list.queryOptions({ input: handoverListInput });
      queryClient.setQueryData<ProjectHandoverListResult | undefined>(
        hoListOpts.queryKey,
        (prev) => (prev ? { ...prev, punchSummary: res.summary } : prev),
      );
    },
    [queryClient, punchListInput, handoverListInput, projectId],
  );

  const patchHandoverMutationInCache = useCallback(
    (res: ProjectHandoverMutateResult) => {
      const hoListOpts = orpc.projects.handovers.list.queryOptions({ input: handoverListInput });
      queryClient.setQueryData<ProjectHandoverListResult | undefined>(
        hoListOpts.queryKey,
        (prev) => {
          if (!prev) return prev;
          const exists = prev.items.some((h) => h.id === res.handover.id);
          const nextItems = exists
            ? prev.items.map((h) => (h.id === res.handover.id ? res.handover : h))
            : [res.handover, ...prev.items];
          return { ...prev, items: nextItems, punchSummary: res.punchSummary };
        },
      );
    },
    [queryClient, handoverListInput],
  );

  // Delete Punch Item mutation
  const deletePunchMutation = useMutation(
    orpc.projects.punchItems.delete.mutationOptions({
      onSuccess: (res) => {
        setDeletePunchTarget(null);
        setDeletePunchError(null);
        if (selectedPunchId === res.punchItemId) {
          setSelectedPunchId('');
        }
        toast(t('toasts.punchDeleted'), 'success');
        reloadAll();
      },
      onError: (err) => {
        setDeletePunchError(errorMessage(err));
      },
    }),
  );

  // Delete Punch Photo mutation
  const deletePhotoMutation = useMutation(
    orpc.projects.punchItems.deletePhoto.mutationOptions({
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
        if (hasActiveServerPunchFilters) {
          setCachedUnfilteredPhotoCount((prev) => Math.max(0, prev - 1));
        }
        toast(t('toasts.photoDeleted'), 'success');
        reloadAll();
      },
      onError: (err) => {
        setUploadError(errorMessage(err));
      },
    }),
  );

  // Quick toggle portalVisible on draft/ready handover
  const quickPortalToggleMutation = useMutation(
    orpc.projects.handovers.update.mutationOptions({
      onSuccess: (res) => {
        patchHandoverMutationInCache(res);
        toast(
          res.handover.portalVisible
            ? t('toasts.portalShown')
            : t('toasts.portalHidden'),
          'success',
        );
        reloadAll();
      },
      onError: (err) => {
        toast(errorMessage(err), 'error');
        reloadAll();
      },
    }),
  );

  // Void Handover mutation
  const voidHandoverMutation = useMutation(
    orpc.projects.handovers.void.mutationOptions({
      onSuccess: (res) => {
        patchHandoverMutationInCache(res);
        setVoidTarget(null);
        setVoidError(null);
        setVoidStaleConflict(false);
        toast(t('toasts.handoverVoided', { number: res.handover.handoverNumber }), 'success');
        reloadAll();
      },
      onError: (err) => {
        if (isHandoverStaleError(err)) {
          setVoidStaleConflict(true);
          setVoidError(t('errors.handoverStale'));
          return;
        }
        setVoidStaleConflict(false);
        setVoidError(errorMessage(err));
      },
    }),
  );

  // Delete Handover mutation (draft only)
  const deleteHandoverMutation = useMutation(
    orpc.projects.handovers.delete.mutationOptions({
      onSuccess: (res) => {
        setDeleteHandoverTarget(null);
        setDeleteHandoverError(null);
        if (selectedHandoverId === res.handoverId) {
          setSelectedHandoverId('');
        }
        toast(t('toasts.handoverDeleted'), 'success');
        reloadAll();
      },
      onError: (err) => {
        setDeleteHandoverError(errorMessage(err));
      },
    }),
  );

  const handlePhotoFileChange = (e: ChangeEvent<HTMLInputElement>) => {
    setUploadError(null);
    const chosen = e.target.files?.[0] ?? null;
    if (!chosen) {
      setUploadFile(null);
      return;
    }
    const validation = validateProjectPunchPhotoFile(chosen);
    if (!validation.ok) {
      setUploadFile(null);
      setUploadError(photoValidationMessage(validation.reason, t));
      return;
    }
    setUploadFile(chosen);
  };

  const handlePhotoUploadSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!activePunchItem || !uploadFile) {
      setUploadError(t('errors.photoRequired'));
      return;
    }
    const validation = validateProjectPunchPhotoFile(uploadFile);
    if (!validation.ok) {
      setUploadError(photoValidationMessage(validation.reason, t));
      return;
    }
    setUploadBusy(true);
    setUploadError(null);
    try {
      await uploadProjectPunchPhoto({
        projectId,
        punchItemId: activePunchItem.id,
        file: uploadFile,
        kind: uploadKind,
        caption: uploadCaption.trim(),
        orgSlug: slug,
        doApiFetch,
      });
      setUploadFile(null);
      setUploadCaption('');
      if (fileInputRef.current) fileInputRef.current.value = '';
      if (hasActiveServerPunchFilters) {
        setCachedUnfilteredPhotoCount((prev) => prev + 1);
      }
      toast(t('toasts.photoUploaded'), 'success');
      reloadAll();
    } catch (err) {
      if (isPunchPhotoLimitError(err)) {
        setUploadError(
          t('errors.photoLimitReached', { max: String(PROJECT_PUNCH_ITEM_PHOTOS_MAX_PER_ITEM) }),
        );
      } else if (isPunchItemLockedError(err)) {
        setUploadError(t('errors.punchLocked'));
      } else {
        setUploadError(errorMessage(err));
      }
    } finally {
      setUploadBusy(false);
    }
  };

  const handlePhotoDownload = async (photo: ProjectPunchItemPhotoItem) => {
    setDownloadingPhotoId(photo.id);
    try {
      const existing = photoBlobMap[photo.id]?.blob;
      const blob =
        existing ??
        (await fetchProjectPunchPhotoBlob({
          photoId: photo.id,
          orgSlug: slug,
          doApiFetch,
        }));
      if (!existing && mountedRef.current) {
        const objectUrl = URL.createObjectURL(blob);
        const prevUrl = objectUrlMapRef.current.get(photo.id);
        if (prevUrl) URL.revokeObjectURL(prevUrl);
        objectUrlMapRef.current.set(photo.id, objectUrl);
        setPhotoBlobMap((prev) => ({
          ...prev,
          [photo.id]: { url: objectUrl, blob, loading: false, error: false },
        }));
      }
      triggerBlobDownload(blob, photo.filename || `punch-photo-${photo.id}.jpg`);
    } catch (err) {
      toast(errorMessage(err), 'error');
    } finally {
      setDownloadingPhotoId((prev) => (prev === photo.id ? null : prev));
    }
  };

  const advisorContext = useMemo<ProjectPunchHandoverAdvisorSlotContext>(
    () => ({
      projectId,
      selectedPunchItemId: activePunchItem?.id ?? null,
      selectedHandoverId: activeHandover?.id ?? null,
      punchSummary,
      onReload: reloadAll,
    }),
    [projectId, activePunchItem?.id, activeHandover?.id, punchSummary, reloadAll],
  );

  const renderedAdvisorSlot =
    typeof advisorSlot === 'function' ? advisorSlot(advisorContext) : (advisorSlot ?? null);

  const activeCanEditPunch = activePunchItem
    ? canEditPunchItem(activePunchItem, { canWrite, projectStatus }) &&
      (punchDetailQuery.data?.item.id === activePunchItem.id
        ? punchDetailQuery.data.canEdit
        : true)
    : false;
  const activeAllowedTransitions = activePunchItem
    ? allowedPunchTransitionsForRole(activePunchItem.status, {
        canWrite,
        canManage: effectiveCanManage,
        projectStatus,
      })
    : [];
  const activeCanUploadPhotos = activePunchItem
    ? canUploadPunchPhoto(activePunchItem, activePhotos.length, { canWrite, projectStatus }) &&
      activeCanEditPunch
    : false;

  const filteredPhotos = useMemo(() => {
    if (photoKindFilter === 'all') return activePhotos;
    return activePhotos.filter((p) => p.kind === photoKindFilter);
  }, [activePhotos, photoKindFilter]);

  const lightboxPhoto = useMemo(
    () => (lightboxPhotoId ? (activePhotos.find((p) => p.id === lightboxPhotoId) ?? null) : null),
    [lightboxPhotoId, activePhotos],
  );

  const openTotalCount = punchSummary.openCount + punchSummary.inProgressCount;
  const displayPhotoTotal = hasActiveServerPunchFilters
    ? cachedUnfilteredPhotoCount
    : countTotalPunchPhotos(rawPunchItems);
  const isPunchListTruncated = hasActiveServerPunchFilters
    ? rawPunchItems.length >= PROJECT_PUNCH_ITEM_LIST_LIMIT_MAX
    : punchSummary.total > rawPunchItems.length;

  const punchTabId = useId();
  const handoversTabId = useId();
  const punchPanelId = useId();
  const handoversPanelId = useId();
  const punchTabBtnRef = useRef<HTMLButtonElement | null>(null);
  const handoversTabBtnRef = useRef<HTMLButtonElement | null>(null);

  const searchInputId = useId();
  const locationFilterId = useId();
  const statusFilterId = useId();
  const severityFilterId = useId();
  const subcontractFilterId = useId();
  const assigneeFilterId = useId();
  const photoKindInputId = useId();
  const photoCaptionInputId = useId();
  const photoFileInputId = useId();
  const handoverStatusFilterId = useId();

  return (
    <div
      className="mx-auto w-full max-w-6xl space-y-5 py-1"
      data-testid="project-punch-handover-panel"
    >
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <h2 className="text-lg font-semibold tracking-tight text-foreground">
            {t('heading')}
          </h2>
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
              className="min-h-11 gap-1.5"
              onClick={onOpenPortalTab}
              data-testid="punch-handover-open-portal-btn"
            >
              <ProjectIcon name="externalLink" />
              <span>{t('actions.openPortalTab')}</span>
            </Button>
          )}
          {effectiveCanMutate && (
            <Button
              type="button"
              size="sm"
              variant={activeWorkspace === 'punch' ? 'default' : 'outline'}
              className="min-h-11 gap-1.5"
              onClick={() => {
                setActiveWorkspace('punch');
                setPunchFormMode('create');
                setPunchFormTarget(null);
                setPunchFormOpen(true);
              }}
              data-testid="punch-create-btn"
            >
              <ProjectIcon name="plus" />
              <span>{t('actions.newPunchItem')}</span>
            </Button>
          )}
          {effectiveCanManage && (
            <Button
              type="button"
              size="sm"
              variant={activeWorkspace === 'handovers' ? 'default' : 'outline'}
              className="min-h-11 gap-1.5"
              onClick={() => {
                setActiveWorkspace('handovers');
                setHandoverFormMode('create');
                setHandoverFormTarget(null);
                setHandoverFormOpen(true);
              }}
              data-testid="handover-create-btn"
            >
              <ProjectIcon name="file" />
              <span>{t('actions.newHandover')}</span>
            </Button>
          )}
        </div>
      </div>

      {isArchived && (
        <Alert data-testid="punch-handover-archived-banner">
          <AlertDescription>{t('archivedBanner')}</AlertDescription>
        </Alert>
      )}

      {/* Reserved Wave 42B Slice 3 Advisor Slot (empty in S2; zero auto AI calls) */}
      <div data-testid="punch-handover-advisor-slot">{renderedAdvisorSlot}</div>

      {/* KPI Strip */}
      <section
        aria-label={t('kpi.sectionAria')}
        className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6"
        data-testid="punch-handover-kpi-strip"
      >
        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs text-muted-foreground">{t('kpi.total')}</p>
            <p
              className="text-xl font-semibold tabular-nums text-foreground"
              data-testid="punch-kpi-total"
            >
              {punchSummary.total}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs text-muted-foreground">{t('kpi.open')}</p>
            <p
              className="text-xl font-semibold tabular-nums text-foreground"
              data-testid="punch-kpi-open"
            >
              {openTotalCount}
            </p>
            <p className="text-xs text-muted-foreground">
              {t('kpi.openHint', {
                open: String(punchSummary.openCount),
                inProgress: String(punchSummary.inProgressCount),
              })}
            </p>
          </CardContent>
        </Card>

        <Card
          className={
            punchSummary.openCriticalCount > 0 ? 'border-destructive/50 bg-destructive/5' : undefined
          }
        >
          <CardContent className="space-y-1 p-3.5">
            <div className="flex items-center justify-between gap-1">
              <p className="text-xs text-muted-foreground">{t('kpi.openCritical')}</p>
              <Badge
                variant={punchSummary.openCriticalCount > 0 ? 'destructive' : 'success'}
                className="text-xs"
                data-testid="punch-kpi-open-critical-badge"
              >
                {punchSummary.openCriticalCount > 0 ? t('kpi.blockingBadge') : t('kpi.clearBadge')}
              </Badge>
            </div>
            <p
              className={cn(
                'text-xl font-semibold tabular-nums',
                punchSummary.openCriticalCount > 0 ? 'text-destructive' : 'text-foreground',
              )}
              data-testid="punch-kpi-open-critical"
            >
              {punchSummary.openCriticalCount}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs text-muted-foreground">{t('kpi.readyForVerify')}</p>
            <p
              className="text-xl font-semibold tabular-nums text-primary"
              data-testid="punch-kpi-ready-verify"
            >
              {punchSummary.readyForVerifyCount}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs text-muted-foreground">{t('kpi.verifiedWaived')}</p>
            <p
              className="text-xl font-semibold tabular-nums text-success"
              data-testid="punch-kpi-verified"
            >
              {punchSummary.verifiedCount}
            </p>
            <p className="text-xs text-muted-foreground" data-testid="punch-kpi-waived">
              {t('kpi.waivedHint', { count: String(punchSummary.waivedCount) })}
            </p>
          </CardContent>
        </Card>

        <Card>
          <CardContent className="space-y-1 p-3.5">
            <p className="text-xs text-muted-foreground">{t('kpi.photos')}</p>
            <p
              className="text-xl font-semibold tabular-nums text-foreground"
              data-testid="punch-kpi-photos"
            >
              {displayPhotoTotal}
            </p>
            {isPunchListTruncated && (
              <p className="text-xs text-muted-foreground">
                {t('kpi.photosLoadedHint', { count: String(rawPunchItems.length) })}
              </p>
            )}
          </CardContent>
        </Card>
      </section>

      {/* Sub-workspace Switcher */}
      <div
        role="tablist"
        aria-label={t('workspaceTabs.ariaLabel')}
        className="flex flex-wrap items-center gap-2 border-b border-border pb-3"
      >
        <Button
          ref={punchTabBtnRef}
          id={punchTabId}
          type="button"
          role="tab"
          aria-selected={activeWorkspace === 'punch'}
          aria-controls={punchPanelId}
          tabIndex={activeWorkspace === 'punch' ? 0 : -1}
          variant={activeWorkspace === 'punch' ? 'default' : 'outline'}
          size="sm"
          className="min-h-11 gap-2"
          onClick={() => setActiveWorkspace('punch')}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              setActiveWorkspace('handovers');
              handoversTabBtnRef.current?.focus();
            }
          }}
          data-testid="punch-handover-tab-punch"
        >
          <ProjectIcon name="checklist" />
          <span>{t('workspaceTabs.punchList')}</span>
          <Badge variant={activeWorkspace === 'punch' ? 'secondary' : 'outline'} className="tabular-nums">
            {punchSummary.total}
          </Badge>
        </Button>

        <Button
          ref={handoversTabBtnRef}
          id={handoversTabId}
          type="button"
          role="tab"
          aria-selected={activeWorkspace === 'handovers'}
          aria-controls={handoversPanelId}
          tabIndex={activeWorkspace === 'handovers' ? 0 : -1}
          variant={activeWorkspace === 'handovers' ? 'default' : 'outline'}
          size="sm"
          className="min-h-11 gap-2"
          onClick={() => setActiveWorkspace('handovers')}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
              e.preventDefault();
              setActiveWorkspace('punch');
              punchTabBtnRef.current?.focus();
            }
          }}
          data-testid="punch-handover-tab-handovers"
        >
          <ProjectIcon name="file" />
          <span>{t('workspaceTabs.handovers')}</span>
          <Badge
            variant={activeWorkspace === 'handovers' ? 'secondary' : 'outline'}
            className="tabular-nums"
          >
            {handoverItems.length}
          </Badge>
        </Button>
      </div>

      {/* ================================================================= */}
      {/* WORKSPACE 1: PUNCH LIST & SITE PHOTOS                             */}
      {/* ================================================================= */}
      {activeWorkspace === 'punch' && (
        <section
          id={punchPanelId}
          role="tabpanel"
          aria-labelledby={punchTabId}
          className="space-y-4"
          data-testid="punch-workspace-panel"
        >
          {/* Filters */}
          <Card>
            <CardContent className="space-y-3 p-4">
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor={searchInputId} className="text-xs">
                    {t('filters.searchLabel')}
                  </Label>
                  <Input
                    id={searchInputId}
                    value={searchDraft}
                    placeholder={t('filters.searchPlaceholder')}
                    onChange={(e) => setSearchDraft(e.target.value)}
                    className="min-h-11"
                    data-testid="punch-filter-search"
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor={locationFilterId} className="text-xs">
                    {t('filters.locationLabel')}
                  </Label>
                  <Input
                    id={locationFilterId}
                    value={locationFilter}
                    placeholder={t('filters.locationPlaceholder')}
                    onChange={(e) => setLocationFilter(e.target.value)}
                    className="min-h-11"
                    data-testid="punch-filter-location"
                  />
                </div>

                <div className="space-y-1">
                  <Label htmlFor={statusFilterId} className="text-xs">
                    {t('filters.statusLabel')}
                  </Label>
                  <NativeSelect
                    id={statusFilterId}
                    value={statusFilter}
                    onChange={(e) =>
                      setStatusFilter(
                        e.target.value as 'all' | ProjectPunchItemStatusContract,
                      )
                    }
                    className="w-full [&>select]:min-h-11"
                    data-testid="punch-filter-status"
                  >
                    {PUNCH_STATUS_FILTERS.map((s) => (
                      <NativeSelectOption key={s} value={s}>
                        {s === 'all' ? t('filters.allStatuses') : t(`punchStatus.${s}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={severityFilterId} className="text-xs">
                    {t('filters.severityLabel')}
                  </Label>
                  <NativeSelect
                    id={severityFilterId}
                    value={severityFilter}
                    onChange={(e) =>
                      setSeverityFilter(
                        e.target.value as 'all' | ProjectPunchItemSeverityContract,
                      )
                    }
                    className="w-full [&>select]:min-h-11"
                    data-testid="punch-filter-severity"
                  >
                    {PUNCH_SEVERITY_FILTERS.map((sev) => (
                      <NativeSelectOption key={sev} value={sev}>
                        {sev === 'all' ? t('filters.allSeverities') : t(`severity.${sev}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={subcontractFilterId} className="text-xs">
                    {t('filters.subcontractLabel')}
                  </Label>
                  <NativeSelect
                    id={subcontractFilterId}
                    value={subcontractFilter}
                    onChange={(e) => setSubcontractFilter(e.target.value)}
                    className="w-full [&>select]:min-h-11"
                    data-testid="punch-filter-subcontract"
                  >
                    <NativeSelectOption value="">{t('filters.allSubcontracts')}</NativeSelectOption>
                    {subcontracts.map((sub) => (
                      <NativeSelectOption key={sub.id} value={sub.id}>
                        {sub.title ? `${sub.code} - ${sub.title}` : sub.code}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>

                <div className="space-y-1">
                  <Label htmlFor={assigneeFilterId} className="text-xs">
                    {t('filters.assigneeLabel')}
                  </Label>
                  <NativeSelect
                    id={assigneeFilterId}
                    value={assigneeFilter}
                    onChange={(e) => setAssigneeFilter(e.target.value)}
                    className="w-full [&>select]:min-h-11"
                    data-testid="punch-filter-assignee"
                  >
                    <NativeSelectOption value="">{t('filters.allAssignees')}</NativeSelectOption>
                    {members.map((m) => (
                      <NativeSelectOption key={m.userId} value={m.userId}>
                        {m.displayName || m.email || m.userId}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              </div>

              {hasAnyPunchFilters && (
                <div className="flex justify-end">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11"
                    onClick={() => {
                      setStatusFilter('all');
                      setSeverityFilter('all');
                      setLocationFilter('');
                      setSubcontractFilter('');
                      setAssigneeFilter('');
                      setSearchDraft('');
                      setSearchQuery('');
                    }}
                    data-testid="punch-filter-clear-btn"
                  >
                    {t('actions.clearFilters')}
                  </Button>
                </div>
              )}

              {isPunchListTruncated && (
                <Alert data-testid="punch-list-truncated-notice">
                  <AlertDescription className="text-xs">
                    {hasActiveServerPunchFilters
                      ? t('filters.truncatedFilteredNotice', {
                          limit: String(PROJECT_PUNCH_ITEM_LIST_LIMIT_MAX),
                        })
                      : t('filters.truncatedNotice', {
                          loaded: String(rawPunchItems.length),
                          total: String(punchSummary.total),
                          limit: String(PROJECT_PUNCH_ITEM_LIST_LIMIT_MAX),
                        })}
                  </AlertDescription>
                </Alert>
              )}
            </CardContent>
          </Card>

          {punchListQuery.isPending && !punchListQuery.data ? (
            <ListSkeleton rows={4} />
          ) : punchListQuery.isError ? (
            <ErrorText>{errorMessage(punchListQuery.error)}</ErrorText>
          ) : visiblePunchItems.length === 0 ? (
            <Empty
              title={hasAnyPunchFilters ? t('empty.punchFilteredTitle') : t('empty.punchTitle')}
              hint={hasAnyPunchFilters ? t('empty.punchFilteredHint') : t('empty.punchHint')}
            />
          ) : (
            <div className="grid gap-4 lg:grid-cols-12">
              {/* Left: Punch Item List */}
              <div className="space-y-2.5 lg:col-span-5" data-testid="punch-items-list">
                {visiblePunchItems.map((item) => {
                  const selected = item.id === activePunchItem?.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setSelectedPunchId(item.id)}
                      aria-current={selected ? 'true' : undefined}
                      className={cn(
                        'w-full min-h-11 rounded-lg border p-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        selected
                          ? 'border-primary bg-primary/5'
                          : 'border-border bg-card hover:bg-muted/40',
                      )}
                      data-testid={`punch-list-item-${item.id}`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="outline" className="font-mono text-xs">
                            {item.code}
                          </Badge>
                          <Badge variant={punchSeverityBadgeVariant(item.severity)}>
                            {t(`severity.${item.severity}`)}
                          </Badge>
                        </div>
                        <Badge variant={punchStatusBadgeVariant(item.status)}>
                          {t(`punchStatus.${item.status}`)}
                        </Badge>
                      </div>
                      <p className="mt-2 break-words text-sm font-semibold text-foreground">
                        {item.title}
                      </p>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        {item.location && <span>{item.location}</span>}
                        {item.dueDate && (
                          <span className="tabular-nums">
                            {t('detail.dueShort', { date: formatVietnamDay(item.dueDate, f.date) })}
                          </span>
                        )}
                        <span className="tabular-nums">
                          {t('detail.photoCountShort', { count: String(item.photoCount) })}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Right: Punch Item Detail & Site Photo Verification Gallery */}
              <div className="lg:col-span-7" data-testid="punch-item-detail">
                {activePunchItem ? (
                  <Card>
                    <CardContent className="space-y-5 p-4 sm:p-5">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant="outline" className="font-mono text-xs">
                              {activePunchItem.code}
                            </Badge>
                            <Badge
                              variant={punchSeverityBadgeVariant(activePunchItem.severity)}
                              data-testid="punch-detail-severity"
                            >
                              {t(`severity.${activePunchItem.severity}`)}
                            </Badge>
                            <Badge
                              variant={punchStatusBadgeVariant(activePunchItem.status)}
                              data-testid="punch-detail-status"
                            >
                              {t(`punchStatus.${activePunchItem.status}`)}
                            </Badge>
                          </div>
                          <h3
                            className="break-words text-base font-semibold text-foreground"
                            data-testid="punch-detail-title"
                          >
                            {activePunchItem.title}
                          </h3>
                        </div>

                        <div className="flex flex-wrap items-center gap-2">
                          {activeCanEditPunch && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11 gap-1.5"
                              onClick={() => {
                                setPunchFormMode('edit');
                                setPunchFormTarget(activePunchItem);
                                setPunchFormOpen(true);
                              }}
                              data-testid="punch-edit-btn"
                            >
                              <ProjectIcon name="edit" />
                              <span>{t('actions.edit')}</span>
                            </Button>
                          )}
                          {canDeletePunchItem(activePunchItem, {
                            canManage: effectiveCanManage,
                            projectStatus,
                          }) && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11 gap-1.5 text-destructive hover:text-destructive"
                              onClick={() => {
                                setDeletePunchError(null);
                                setDeletePunchTarget(activePunchItem);
                              }}
                              data-testid="punch-delete-btn"
                            >
                              <ProjectIcon name="trash" />
                              <span>{t('actions.delete')}</span>
                            </Button>
                          )}
                        </div>
                      </div>

                      {isPunchItemLocked(activePunchItem) && (
                        <Alert data-testid="punch-detail-locked-banner">
                          <AlertDescription className="text-xs">
                            {t('detail.lockedNotice')}
                          </AlertDescription>
                        </Alert>
                      )}

                      {/* Status Transition Controls */}
                      <div className="space-y-2 rounded-lg border border-border bg-muted/30 p-3">
                        <p className="text-xs font-medium text-foreground">
                          {t('detail.transitionsHeading')}
                        </p>
                        {activeAllowedTransitions.length > 0 ? (
                          <div
                            className="flex flex-wrap items-center gap-2"
                            data-testid="punch-item-transitions"
                          >
                            {activeAllowedTransitions.map((nextStatus) => (
                              <Button
                                key={nextStatus}
                                type="button"
                                size="sm"
                                variant={
                                  nextStatus === 'verified'
                                    ? 'default'
                                    : nextStatus === 'waived'
                                      ? 'secondary'
                                      : 'outline'
                                }
                                className="min-h-11"
                                onClick={() =>
                                  setTransitionDialog({
                                    item: activePunchItem,
                                    targetStatus: nextStatus,
                                  })
                                }
                                data-testid={`punch-transition-btn-${nextStatus}`}
                              >
                                {t(`transitionLabels.${nextStatus}`)}
                              </Button>
                            ))}
                          </div>
                        ) : (
                          <p className="text-xs text-muted-foreground" data-testid="punch-no-transitions-hint">
                            {!effectiveCanMutate
                              ? t('detail.readOnlyRoleHint')
                              : t('detail.managerOnlyTransitionHint')}
                          </p>
                        )}
                        {effectiveCanMutate && !effectiveCanManage && (
                          <p className="text-xs text-muted-foreground">
                            {t('detail.managerVerifyHint')}
                          </p>
                        )}
                      </div>

                      {/* Metadata */}
                      <dl className="grid gap-3 text-sm sm:grid-cols-2">
                        <div>
                          <dt className="text-xs text-muted-foreground">{t('detail.location')}</dt>
                          <dd className="font-medium text-foreground">
                            {activePunchItem.location || t('detail.notSet')}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">{t('detail.dueDate')}</dt>
                          <dd className="font-medium tabular-nums text-foreground">
                            {activePunchItem.dueDate
                              ? formatVietnamDay(activePunchItem.dueDate, f.date)
                              : t('detail.notSet')}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">{t('detail.assignee')}</dt>
                          <dd className="font-medium text-foreground">
                            {activePunchItem.assigneeMemberName || t('detail.notSet')}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">{t('detail.subcontract')}</dt>
                          <dd className="font-medium text-foreground">
                            {activePunchItem.subcontractCode
                              ? `${activePunchItem.subcontractCode}${activePunchItem.subcontractTitle ? ` - ${activePunchItem.subcontractTitle}` : ''}`
                              : t('detail.notSet')}
                          </dd>
                        </div>
                        {activePunchItem.taskId && (
                          <div className="sm:col-span-2">
                            <dt className="text-xs text-muted-foreground">{t('detail.linkedTask')}</dt>
                            <dd className="mt-0.5">
                              {onOpenTask ? (
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  className="min-h-11 gap-1.5"
                                  onClick={() => onOpenTask(activePunchItem.taskId!)}
                                >
                                  <ProjectIcon name="link" />
                                  <span>{t('actions.openLinkedTask')}</span>
                                </Button>
                              ) : (
                                <span className="font-mono text-xs text-foreground">
                                  {activePunchItem.taskId}
                                </span>
                              )}
                            </dd>
                          </div>
                        )}
                      </dl>

                      {activePunchItem.description && (
                        <div className="space-y-1">
                          <h4 className="text-xs font-semibold text-muted-foreground">
                            {t('detail.description')}
                          </h4>
                          <p className="whitespace-pre-line break-words text-sm text-foreground">
                            {activePunchItem.description}
                          </p>
                        </div>
                      )}

                      {activePunchItem.resolutionNote && (
                        <div className="space-y-1 rounded-lg border border-border bg-muted/30 p-3">
                          <h4 className="text-xs font-semibold text-muted-foreground">
                            {t('detail.resolutionNote')}
                          </h4>
                          <p className="whitespace-pre-line break-words text-sm text-foreground">
                            {activePunchItem.resolutionNote}
                          </p>
                        </div>
                      )}

                      {activePunchItem.verifiedAt && (
                        <p className="text-xs text-muted-foreground">
                          {t('detail.verifiedByMeta', {
                            name: activePunchItem.verifiedByName || t('detail.unknownUser'),
                            date: formatVietnamDay(activePunchItem.verifiedAt, f.date),
                          })}
                        </p>
                      )}

                      {/* Site Photo Evidence Gallery */}
                      <div
                        className="space-y-3 border-t border-border pt-4"
                        data-testid="punch-item-photos-section"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h4 className="text-sm font-semibold text-foreground">
                            {t('photos.heading', { count: String(activePhotos.length) })}
                          </h4>
                          <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label={t('photos.filterAria')}>
                            {PHOTO_KIND_FILTERS.map((kind) => (
                              <Button
                                key={kind}
                                type="button"
                                size="sm"
                                variant={photoKindFilter === kind ? 'default' : 'outline'}
                                className="min-h-11"
                                aria-pressed={photoKindFilter === kind}
                                onClick={() => setPhotoKindFilter(kind)}
                                data-testid={`punch-photo-filter-${kind}`}
                              >
                                {kind === 'all' ? t('photos.filterAll') : t(`photoKind.${kind}`)}
                              </Button>
                            ))}
                          </div>
                        </div>

                        {uploadError && (
                          <div data-testid="punch-photo-upload-error">
                            <ErrorText>{uploadError}</ErrorText>
                          </div>
                        )}

                        {activeCanUploadPhotos && (
                          <form
                            onSubmit={(e) => void handlePhotoUploadSubmit(e)}
                            className="space-y-3 rounded-lg border border-border bg-muted/30 p-3"
                            data-testid="punch-photo-upload-form"
                          >
                            <div className="grid gap-3 sm:grid-cols-3">
                              <div className="space-y-1">
                                <Label htmlFor={photoFileInputId} className="text-xs">
                                  {t('photos.fileLabel')}
                                </Label>
                                <Input
                                  ref={fileInputRef}
                                  id={photoFileInputId}
                                  type="file"
                                  accept={PROJECT_PUNCH_ITEM_PHOTO_ACCEPT_ATTR}
                                  onChange={handlePhotoFileChange}
                                  className="min-h-11"
                                  data-testid="punch-photo-file-input"
                                />
                              </div>

                              <div className="space-y-1">
                                <Label htmlFor={photoKindInputId} className="text-xs">
                                  {t('photos.kindLabel')}
                                </Label>
                                <NativeSelect
                                  id={photoKindInputId}
                                  value={uploadKind}
                                  onChange={(e) =>
                                    setUploadKind(
                                      e.target.value as ProjectPunchItemPhotoKindContract,
                                    )
                                  }
                                  className="w-full [&>select]:min-h-11"
                                  data-testid="punch-photo-kind-select"
                                >
                                  {PROJECT_PUNCH_ITEM_PHOTO_KINDS_CONTRACT.map((kind) => (
                                    <NativeSelectOption key={kind} value={kind}>
                                      {t(`photoKind.${kind}`)}
                                    </NativeSelectOption>
                                  ))}
                                </NativeSelect>
                              </div>

                              <div className="space-y-1">
                                <Label htmlFor={photoCaptionInputId} className="text-xs">
                                  {t('photos.captionLabel')}
                                </Label>
                                <Input
                                  id={photoCaptionInputId}
                                  maxLength={PROJECT_PUNCH_ITEM_PHOTO_CAPTION_MAX}
                                  value={uploadCaption}
                                  placeholder={t('photos.captionPlaceholder')}
                                  onChange={(e) => setUploadCaption(e.target.value)}
                                  className="min-h-11"
                                  data-testid="punch-photo-caption-input"
                                />
                              </div>
                            </div>

                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <p className="text-xs text-muted-foreground">
                                {t('photos.fileRequirementsHint')}
                              </p>
                              <Button
                                type="submit"
                                size="sm"
                                className="min-h-11 gap-1.5"
                                disabled={uploadBusy || !uploadFile}
                                data-testid="punch-photo-upload-btn"
                              >
                                <ProjectIcon name="upload" />
                                <span>
                                  {uploadBusy ? t('photos.uploading') : t('actions.uploadPhoto')}
                                </span>
                              </Button>
                            </div>
                          </form>
                        )}

                        {filteredPhotos.length === 0 ? (
                          <p
                            className="text-xs text-muted-foreground"
                            data-testid="punch-photos-empty"
                          >
                            {t('photos.empty')}
                          </p>
                        ) : (
                          <div
                            className="grid gap-3 sm:grid-cols-2"
                            data-testid="punch-photos-grid"
                          >
                            {filteredPhotos.map((photo) => {
                              const blobEntry = photoBlobMap[photo.id];
                              const canDeleteThisPhoto = canDeletePunchPhoto(activePunchItem, photo, {
                                canWrite,
                                canManage: effectiveCanManage,
                                currentUserId,
                                projectStatus,
                              });
                              return (
                                <div
                                  key={photo.id}
                                  className="space-y-2 rounded-lg border border-border bg-card p-3"
                                  data-testid={`punch-photo-card-${photo.id}`}
                                >
                                  <button
                                    type="button"
                                    onClick={() => {
                                      if (blobEntry?.error) {
                                        setPhotoRetryNonce((n) => n + 1);
                                        return;
                                      }
                                      setLightboxPhotoId(photo.id);
                                    }}
                                    className="block w-full overflow-hidden rounded-md border border-border bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                    aria-label={t('photos.previewAria', {
                                      filename: photo.filename || photo.kind,
                                    })}
                                    data-testid={`punch-photo-preview-btn-${photo.id}`}
                                  >
                                    {blobEntry?.url ? (
                                      <img
                                        src={blobEntry.url}
                                        alt={photo.caption || photo.filename}
                                        className="h-36 w-full object-cover"
                                      />
                                    ) : (
                                      <div className="flex h-36 flex-col items-center justify-center gap-1 px-2 text-center text-xs text-muted-foreground">
                                        <span>
                                          {blobEntry?.error
                                            ? t('photos.previewFailed')
                                            : t('photos.loadingPreview')}
                                        </span>
                                        {blobEntry?.error && (
                                          <span className="font-medium text-primary underline">
                                            {t('photos.retryPreview')}
                                          </span>
                                        )}
                                      </div>
                                    )}
                                  </button>

                                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                                    <Badge variant={punchPhotoKindBadgeVariant(photo.kind)}>
                                      {t(`photoKind.${photo.kind}`)}
                                    </Badge>
                                    {photo.sizeBytes !== null && (
                                      <span className="text-xs tabular-nums text-muted-foreground">
                                        {f.fileSize(photo.sizeBytes)}
                                      </span>
                                    )}
                                  </div>

                                  {photo.caption && (
                                    <p className="break-words text-xs text-foreground">
                                      {photo.caption}
                                    </p>
                                  )}

                                  <div className="flex flex-wrap items-center justify-between gap-1.5">
                                    <Button
                                      type="button"
                                      variant="outline"
                                      size="sm"
                                      className="min-h-11 gap-1.5"
                                      disabled={downloadingPhotoId === photo.id}
                                      onClick={() => void handlePhotoDownload(photo)}
                                      data-testid={`punch-photo-download-btn-${photo.id}`}
                                    >
                                      <ProjectIcon name="download" />
                                      <span>{t('actions.downloadPhoto')}</span>
                                    </Button>

                                    {canDeleteThisPhoto &&
                                      (confirmDeletePhotoId === photo.id ? (
                                        <div className="flex items-center gap-1.5">
                                          <Button
                                            type="button"
                                            size="sm"
                                            variant="destructive"
                                            className="min-h-11"
                                            disabled={deletePhotoMutation.isPending}
                                            onClick={() =>
                                              deletePhotoMutation.mutate({
                                                projectId,
                                                punchItemId: activePunchItem.id,
                                                photoId: photo.id,
                                                idempotencyKey: crypto.randomUUID(),
                                              })
                                            }
                                            data-testid={`punch-photo-delete-confirm-${photo.id}`}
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
                                        </div>
                                      ) : (
                                        <Button
                                          type="button"
                                          variant="outline"
                                          size="sm"
                                          className="min-h-11 min-w-11 text-destructive hover:text-destructive"
                                          onClick={() => setConfirmDeletePhotoId(photo.id)}
                                          data-testid={`punch-photo-delete-btn-${photo.id}`}
                                        >
                                          <ProjectIcon name="trash" />
                                          <span className="sr-only">{t('actions.deletePhoto')}</span>
                                        </Button>
                                      ))}
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </CardContent>
                  </Card>
                ) : null}
              </div>
            </div>
          )}
        </section>
      )}

      {/* ================================================================= */}
      {/* WORKSPACE 2: CLIENT HANDOVER ACCEPTANCE STUDIO                    */}
      {/* ================================================================= */}
      {activeWorkspace === 'handovers' && (
        <section
          id={handoversPanelId}
          role="tabpanel"
          aria-labelledby={handoversTabId}
          className="space-y-4"
          data-testid="handovers-workspace-panel"
        >
          {!effectiveCanManage && !isArchived && (
            <Alert data-testid="handovers-manager-only-notice">
              <AlertDescription className="text-xs">
                {t('handover.managerOnlyNotice')}
              </AlertDescription>
            </Alert>
          )}

          <div className="flex flex-wrap items-end justify-between gap-3">
            <div className="w-full max-w-xs space-y-1">
              <Label htmlFor={handoverStatusFilterId} className="text-xs">
                {t('filters.handoverStatusLabel')}
              </Label>
              <NativeSelect
                id={handoverStatusFilterId}
                value={handoverStatusFilter}
                onChange={(e) =>
                  setHandoverStatusFilter(
                    e.target.value as 'all' | ProjectHandoverStatusContract,
                  )
                }
                className="w-full [&>select]:min-h-11"
                data-testid="handover-filter-status"
              >
                {HANDOVER_STATUS_FILTERS.map((s) => (
                  <NativeSelectOption key={s} value={s}>
                    {s === 'all' ? t('filters.allStatuses') : t(`handoverStatus.${s}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          {handoverItems.length >= PROJECT_HANDOVER_LIST_LIMIT_MAX && (
            <Alert data-testid="handovers-list-truncated-notice">
              <AlertDescription className="text-xs">
                {t('filters.handoversTruncatedNotice', {
                  limit: String(PROJECT_HANDOVER_LIST_LIMIT_MAX),
                })}
              </AlertDescription>
            </Alert>
          )}

          {handoverListQuery.isPending && !handoverListQuery.data ? (
            <ListSkeleton rows={3} />
          ) : handoverListQuery.isError ? (
            <ErrorText>{errorMessage(handoverListQuery.error)}</ErrorText>
          ) : handoverItems.length === 0 ? (
            <Empty title={t('empty.handoverTitle')} hint={t('empty.handoverHint')} />
          ) : (
            <div className="grid gap-4 lg:grid-cols-12">
              {/* Left: Handovers list */}
              <div className="space-y-2.5 lg:col-span-5" data-testid="handovers-list">
                {handoverItems.map((ho) => {
                  const selected = ho.id === activeHandover?.id;
                  return (
                    <button
                      key={ho.id}
                      type="button"
                      onClick={() => setSelectedHandoverId(ho.id)}
                      aria-current={selected ? 'true' : undefined}
                      className={cn(
                        'w-full min-h-11 rounded-lg border p-3.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                        selected
                          ? 'border-primary bg-primary/5'
                          : 'border-border bg-card hover:bg-muted/40',
                      )}
                      data-testid={`handover-list-item-${ho.id}`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <Badge variant="outline" className="font-mono text-xs">
                          {ho.handoverNumber}
                        </Badge>
                        <div className="flex flex-wrap items-center gap-1.5">
                          {ho.portalVisible && (
                            <Badge variant="secondary" className="text-xs">
                              {t('handover.portalVisibleBadge')}
                            </Badge>
                          )}
                          <Badge variant={handoverStatusBadgeVariant(ho.status)}>
                            {t(`handoverStatus.${ho.status}`)}
                          </Badge>
                        </div>
                      </div>
                      <p className="mt-2 break-words text-sm font-semibold text-foreground">
                        {ho.title}
                      </p>
                      <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                        <span className="tabular-nums">
                          {formatVietnamDay(ho.handoverDate, f.date)}
                        </span>
                        {ho.clientName && <span>{ho.clientName}</span>}
                      </div>
                    </button>
                  );
                })}
              </div>

              {/* Right: Handover Detail */}
              <div className="lg:col-span-7" data-testid="handover-detail">
                {activeHandover ? (
                  <Card>
                    <CardContent className="space-y-5 p-4 sm:p-5">
                      <div className="flex flex-wrap items-start justify-between gap-3">
                        <div className="min-w-0 flex-1 space-y-1.5">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge variant="outline" className="font-mono text-xs">
                              {activeHandover.handoverNumber}
                            </Badge>
                            <Badge
                              variant={handoverStatusBadgeVariant(activeHandover.status)}
                              data-testid="handover-detail-status"
                            >
                              {t(`handoverStatus.${activeHandover.status}`)}
                            </Badge>
                            <Badge
                              variant={activeHandover.portalVisible ? 'success' : 'outline'}
                              data-testid="handover-detail-portal-badge"
                            >
                              {activeHandover.portalVisible
                                ? t('handover.portalVisibleBadge')
                                : t('handover.portalHiddenBadge')}
                            </Badge>
                          </div>
                          <h3
                            className="break-words text-base font-semibold text-foreground"
                            data-testid="handover-detail-title"
                          >
                            {activeHandover.title}
                          </h3>
                        </div>
                      </div>

                      {isHandoverSignedImmutable(activeHandover) && (
                        <div
                          className="space-y-1 rounded-lg border border-success/40 bg-success/10 p-3.5"
                          data-testid="handover-signed-immutable-banner"
                        >
                          <div className="flex items-center gap-2 text-sm font-semibold text-success">
                            <ProjectIcon name="check" />
                            <span>{t('handover.signedImmutableHeading')}</span>
                          </div>
                          <p className="text-xs text-foreground">
                            {t('handover.signedByMeta', {
                              signer: activeHandover.signedByClientName || activeHandover.clientName || t('detail.unknownUser'),
                              date: formatVietnamDay(activeHandover.signedAt, f.date),
                            })}
                          </p>
                          <p className="text-xs text-muted-foreground">
                            {t('handover.signedImmutableHint')}
                          </p>
                        </div>
                      )}

                      {activeHandover.openCriticalAcknowledged && (
                        <Alert data-testid="handover-open-critical-ack-badge">
                          <AlertDescription className="text-xs">
                            {t('handover.openCriticalAcknowledgedNotice')}
                          </AlertDescription>
                        </Alert>
                      )}

                      {/* Manager Action Bar */}
                      {effectiveCanManage &&
                        (activeHandover.status === 'draft' ||
                          activeHandover.status === 'ready') && (
                        <div
                          className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/30 p-3"
                          data-testid="handover-action-bar"
                        >
                          {canMarkHandoverReady(activeHandover, effectiveCanManage) && (
                            <Button
                              type="button"
                              size="sm"
                              className="min-h-11 gap-1.5"
                              onClick={() => setMarkReadyTarget(activeHandover)}
                              data-testid="handover-mark-ready-btn"
                            >
                              <ProjectIcon name="check" />
                              <span>{t('actions.markReady')}</span>
                            </Button>
                          )}

                          {canSignHandover(activeHandover, effectiveCanManage) && (
                            <Button
                              type="button"
                              size="sm"
                              className="min-h-11 gap-1.5"
                              onClick={() => setSignTarget(activeHandover)}
                              data-testid="handover-sign-btn"
                            >
                              <ProjectIcon name="check" />
                              <span>{t('actions.recordSignOff')}</span>
                            </Button>
                          )}

                          {canEditHandover(activeHandover, effectiveCanManage) && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11 gap-1.5"
                              onClick={() => {
                                setHandoverFormMode('edit');
                                setHandoverFormTarget(activeHandover);
                                setHandoverFormOpen(true);
                              }}
                              data-testid="handover-edit-btn"
                            >
                              <ProjectIcon name="edit" />
                              <span>{t('actions.edit')}</span>
                            </Button>
                          )}

                          {canEditHandover(activeHandover, effectiveCanManage) && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11"
                              disabled={quickPortalToggleMutation.isPending}
                              onClick={() =>
                                quickPortalToggleMutation.mutate({
                                  projectId,
                                  handoverId: activeHandover.id,
                                  expectedUpdatedAt: activeHandover.updatedAt,
                                  portalVisible: !activeHandover.portalVisible,
                                  idempotencyKey: crypto.randomUUID(),
                                })
                              }
                              data-testid="handover-toggle-portal-btn"
                            >
                              {activeHandover.portalVisible
                                ? t('actions.hideFromPortal')
                                : t('actions.showOnPortal')}
                            </Button>
                          )}

                          {canVoidHandover(activeHandover, effectiveCanManage) && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11 text-destructive hover:text-destructive"
                              onClick={() => {
                                setVoidError(null);
                                setVoidStaleConflict(false);
                                setVoidTarget(activeHandover);
                              }}
                              data-testid="handover-void-btn"
                            >
                              {t('actions.voidHandover')}
                            </Button>
                          )}

                          {canDeleteHandover(activeHandover, effectiveCanManage) && (
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="min-h-11 gap-1.5 text-destructive hover:text-destructive"
                              onClick={() => {
                                setDeleteHandoverError(null);
                                setDeleteHandoverTarget(activeHandover);
                              }}
                              data-testid="handover-delete-btn"
                            >
                              <ProjectIcon name="trash" />
                              <span>{t('actions.delete')}</span>
                            </Button>
                          )}
                        </div>
                      )}

                      <dl className="grid gap-3 text-sm sm:grid-cols-2">
                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('handover.handoverDate')}
                          </dt>
                          <dd className="font-medium tabular-nums text-foreground">
                            {formatVietnamDay(activeHandover.handoverDate, f.date)}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('handover.clientName')}
                          </dt>
                          <dd className="font-medium text-foreground">
                            {activeHandover.clientName || t('detail.notSet')}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('handover.clientContact')}
                          </dt>
                          <dd className="font-medium text-foreground">
                            {activeHandover.clientContact || t('detail.notSet')}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">
                            {t('handover.signEnvelopeRef')}
                          </dt>
                          <dd className="font-mono text-xs text-foreground">
                            {activeHandover.signEnvelopeId || t('detail.notSet')}
                          </dd>
                        </div>
                      </dl>

                      {activeHandover.scopeSummary && (
                        <div className="space-y-1">
                          <h4 className="text-xs font-semibold text-muted-foreground">
                            {t('handover.scopeSummary')}
                          </h4>
                          <p className="whitespace-pre-line break-words text-sm text-foreground">
                            {activeHandover.scopeSummary}
                          </p>
                        </div>
                      )}
                    </CardContent>
                  </Card>
                ) : null}
              </div>
            </div>
          )}
        </section>
      )}

      {/* ================================================================= */}
      {/* DIALOGS                                                           */}
      {/* ================================================================= */}

      <PunchItemFormDialog
        mode={punchFormMode}
        projectId={projectId}
        item={resolvedPunchFormItem}
        canManageActive={effectiveCanManage}
        projectStatus={projectStatus}
        tasks={tasks}
        members={members}
        subcontracts={subcontracts}
        open={punchFormOpen}
        onOpenChange={(nextOpen) => {
          setPunchFormOpen(nextOpen);
          if (!nextOpen) setPunchFormTarget(null);
        }}
        onSaved={(res, isNew) => {
          if (isNew) pendingSelectPunchIdRef.current = res.item.id;
          patchPunchMutationInCache(res);
          setSelectedPunchId(res.item.id);
          reloadAll();
        }}
        onReloadLatest={reloadAll}
      />

      <PunchTransitionDialog
        projectId={projectId}
        item={resolvedTransitionItem}
        targetStatus={transitionDialog?.targetStatus ?? null}
        open={transitionDialog !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setTransitionDialog(null);
        }}
        onTransitioned={(res) => {
          patchPunchMutationInCache(res);
          setSelectedPunchId(res.item.id);
          reloadAll();
        }}
        onReloadLatest={reloadAll}
      />

      {/* Delete Punch Item Dialog */}
      <Dialog
        open={deletePunchTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setDeletePunchTarget(null);
            setDeletePunchError(null);
          }
        }}
      >
        <DialogContent
          closeLabel={tc('close')}
          className="sm:max-w-md"
          data-testid="punch-delete-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {t('deletePunchDialog.title', { code: deletePunchTarget?.code ?? '' })}
            </DialogTitle>
            <DialogDescription>
              {t('deletePunchDialog.description', { title: deletePunchTarget?.title ?? '' })}
            </DialogDescription>
          </DialogHeader>
          {deletePunchError && <ErrorText>{deletePunchError}</ErrorText>}
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={deletePunchMutation.isPending}
              onClick={() => setDeletePunchTarget(null)}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              disabled={deletePunchMutation.isPending || !deletePunchTarget}
              onClick={() => {
                if (!deletePunchTarget) return;
                deletePunchMutation.mutate({
                  projectId,
                  punchItemId: deletePunchTarget.id,
                  idempotencyKey: crypto.randomUUID(),
                });
              }}
              data-testid="punch-delete-confirm-btn"
            >
              {t('actions.confirmDelete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Photo Lightbox Dialog */}
      <Dialog
        open={lightboxPhoto !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setLightboxPhotoId(null);
        }}
      >
        <DialogContent
          closeLabel={tc('close')}
          className="max-h-[90vh] overflow-y-auto sm:max-w-3xl"
          data-testid="punch-photo-lightbox"
        >
          {lightboxPhoto && (
            <>
              <DialogHeader>
                <DialogTitle className="flex flex-wrap items-center gap-2">
                  <Badge variant={punchPhotoKindBadgeVariant(lightboxPhoto.kind)}>
                    {t(`photoKind.${lightboxPhoto.kind}`)}
                  </Badge>
                  <span className="break-words">{lightboxPhoto.filename}</span>
                </DialogTitle>
                <DialogDescription>
                  {lightboxPhoto.caption || t('photos.noCaption')}
                </DialogDescription>
              </DialogHeader>
              <div className="overflow-hidden rounded-lg border border-border bg-muted/30">
                {photoBlobMap[lightboxPhoto.id]?.url ? (
                  <img
                    src={photoBlobMap[lightboxPhoto.id]!.url!}
                    alt={lightboxPhoto.caption || lightboxPhoto.filename}
                    className="max-h-[65vh] w-full object-contain"
                  />
                ) : (
                  <div className="flex h-64 items-center justify-center text-sm text-muted-foreground">
                    {t('photos.loadingPreview')}
                  </div>
                )}
              </div>
              <DialogFooter className="gap-2">
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11 gap-1.5"
                  onClick={() => void handlePhotoDownload(lightboxPhoto)}
                >
                  <ProjectIcon name="download" />
                  <span>{t('actions.downloadPhoto')}</span>
                </Button>
                <Button
                  type="button"
                  className="min-h-11"
                  onClick={() => setLightboxPhotoId(null)}
                >
                  {tc('close')}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>

      <HandoverFormDialog
        mode={handoverFormMode}
        projectId={projectId}
        handover={resolvedHandoverFormItem}
        canLinkEsign={canLinkEsign}
        esignEnvelopes={esignEnvelopes}
        open={handoverFormOpen}
        onOpenChange={(nextOpen) => {
          setHandoverFormOpen(nextOpen);
          if (!nextOpen) setHandoverFormTarget(null);
        }}
        onSaved={(res, isNew) => {
          if (isNew) pendingSelectHandoverIdRef.current = res.handover.id;
          patchHandoverMutationInCache(res);
          setSelectedHandoverId(res.handover.id);
          reloadAll();
        }}
        onReloadLatest={reloadAll}
      />

      <HandoverMarkReadyDialog
        projectId={projectId}
        handover={markReadyTarget}
        punchSummary={punchSummary}
        open={markReadyTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setMarkReadyTarget(null);
        }}
        onUpdated={(res) => {
          patchHandoverMutationInCache(res);
          setSelectedHandoverId(res.handover.id);
          reloadAll();
        }}
        onReloadLatest={reloadAll}
      />

      <HandoverSignDialog
        projectId={projectId}
        handover={signTarget}
        punchSummary={punchSummary}
        canLinkEsign={canLinkEsign}
        esignEnvelopes={esignEnvelopes}
        open={signTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setSignTarget(null);
        }}
        onSigned={(res) => {
          patchHandoverMutationInCache(res);
          setSelectedHandoverId(res.handover.id);
          reloadAll();
        }}
        onReloadLatest={reloadAll}
      />

      {/* Void Handover Dialog */}
      <Dialog
        open={resolvedVoidTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setVoidTarget(null);
            setVoidError(null);
            setVoidStaleConflict(false);
          }
        }}
      >
        <DialogContent
          closeLabel={tc('close')}
          className="sm:max-w-md"
          data-testid="handover-void-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {t('voidHandoverDialog.title', { number: resolvedVoidTarget?.handoverNumber ?? '' })}
            </DialogTitle>
            <DialogDescription>
              {t('voidHandoverDialog.description', { title: resolvedVoidTarget?.title ?? '' })}
            </DialogDescription>
          </DialogHeader>
          {voidStaleConflict ? (
            <Alert variant="destructive" data-testid="handover-void-stale-alert">
              <AlertDescription className="flex flex-wrap items-center justify-between gap-2">
                <span>{voidError}</span>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => {
                    reloadAll();
                    setVoidStaleConflict(false);
                    setVoidError(null);
                  }}
                  data-testid="handover-void-reload-btn"
                >
                  {t('actions.refreshLatest')}
                </Button>
              </AlertDescription>
            </Alert>
          ) : voidError ? (
            <ErrorText>{voidError}</ErrorText>
          ) : null}
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={voidHandoverMutation.isPending}
              onClick={() => {
                setVoidTarget(null);
                setVoidError(null);
                setVoidStaleConflict(false);
              }}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              disabled={voidHandoverMutation.isPending || !resolvedVoidTarget}
              onClick={() => {
                if (!resolvedVoidTarget) return;
                voidHandoverMutation.mutate({
                  projectId,
                  handoverId: resolvedVoidTarget.id,
                  expectedUpdatedAt: resolvedVoidTarget.updatedAt,
                  idempotencyKey: crypto.randomUUID(),
                });
              }}
              data-testid="handover-void-confirm-btn"
            >
              {t('actions.confirmVoid')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete Draft Handover Dialog */}
      <Dialog
        open={deleteHandoverTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) {
            setDeleteHandoverTarget(null);
            setDeleteHandoverError(null);
          }
        }}
      >
        <DialogContent
          closeLabel={tc('close')}
          className="sm:max-w-md"
          data-testid="handover-delete-dialog"
        >
          <DialogHeader>
            <DialogTitle>
              {t('deleteHandoverDialog.title', {
                number: deleteHandoverTarget?.handoverNumber ?? '',
              })}
            </DialogTitle>
            <DialogDescription>
              {t('deleteHandoverDialog.description', {
                title: deleteHandoverTarget?.title ?? '',
              })}
            </DialogDescription>
          </DialogHeader>
          {deleteHandoverError && <ErrorText>{deleteHandoverError}</ErrorText>}
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={deleteHandoverMutation.isPending}
              onClick={() => setDeleteHandoverTarget(null)}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              disabled={deleteHandoverMutation.isPending || !deleteHandoverTarget}
              onClick={() => {
                if (!deleteHandoverTarget) return;
                deleteHandoverMutation.mutate({
                  projectId,
                  handoverId: deleteHandoverTarget.id,
                  idempotencyKey: crypto.randomUUID(),
                });
              }}
              data-testid="handover-delete-confirm-btn"
            >
              {t('actions.confirmDelete')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
