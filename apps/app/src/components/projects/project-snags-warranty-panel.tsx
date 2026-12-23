// SPDX-License-Identifier: AGPL-3.0-only
// Wave 37C Slice 2 (#11968): Pre-Handover Snag/Punch List & Post-Handover Warranty Management Panel.
// Mounted in the `snags_warranty` tab of Project Detail.
// Enforces manager-only gates on verified/wont_fix transitions, critical snag edits/deletes,
// work-order dispatch, warranty CRUD, retention holdback visibility & Finance release proposals,
// org-switch cache fencing, decimal-string money formatting via useFormat().money(), and Slice 3 advisorSlot.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import {
  PROJECT_SNAG_COVERAGE_VERDICTS,
  PROJECT_SNAG_DESCRIPTION_MAX,
  PROJECT_SNAG_LOCATION_MAX,
  PROJECT_SNAG_ORIGINS,
  PROJECT_SNAG_RESOLUTION_NOTE_MAX,
  PROJECT_SNAG_SEVERITIES,
  PROJECT_SNAG_STATUSES,
  PROJECT_SNAG_TITLE_MAX,
  PROJECT_WARRANTY_CURRENCIES,
  PROJECT_WARRANTY_MAINTENANCE_CADENCES,
  PROJECT_WARRANTY_NOTE_MAX,
  PROJECT_WARRANTY_SCOPE_MD_MAX,
  PROJECT_WARRANTY_SLA_RESOLUTION_HOURS_MAX,
  PROJECT_WARRANTY_SLA_RESOLUTION_HOURS_MIN,
  PROJECT_WARRANTY_SLA_RESPONSE_HOURS_DEFAULT,
  PROJECT_WARRANTY_SLA_RESPONSE_HOURS_MAX,
  PROJECT_WARRANTY_SLA_RESPONSE_HOURS_MIN,
  PROJECT_WARRANTY_STATUSES,
  PROJECT_WARRANTY_TITLE_MAX,
  vietnamToday,
  zFxRateDecimal,
  zPositiveMoneyDecimal,
  zRetentionMoneyNonNeg,
  type ProjectMemberView,
  type ProjectPortalLinkItem,
  type ProjectSnagCoverageVerdict,
  type ProjectSnagItem,
  type ProjectSnagListResult,
  type ProjectSnagOrigin,
  type ProjectSnagSeverity,
  type ProjectSnagStatus,
  type ProjectStatus,
  type ProjectTaskCard,
  type ProjectWarrantyCurrency,
  type ProjectWarrantyItem,
  type ProjectWarrantyListResult,
  type ProjectWarrantyMaintenanceCadence,
  type ProjectWarrantyStatus,
  type ProjectWarrantySummaryResult,
} from '@ludy/kernel-contract';
import { money } from '@ludy/l10n-vn';
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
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
import type { Locale } from '../../i18n/locale.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc } from '../../lib/api.ts';
import { createOrgScopedKeepPreviousData, getCacheEpoch } from '../../lib/cache-epoch.ts';
import { formatFileSize } from '../../lib/format.ts';
import { readLiveOrgSlug } from '../../lib/notes-cache-guard.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import {
  canDeleteSnagItem,
  canTransitionSnagStatus,
  deriveWarrantyDisplayState,
  retentionStatusBadgeVariant,
  snagCoverageBadgeVariant,
  snagSeverityBadgeVariant,
  snagStatusBadgeVariant,
  warrantyStateBadgeVariant,
} from '../../lib/project-snags-warranty.ts';
import { toast } from '../../lib/toast.ts';
import { ConfirmDialog } from '../confirm-dialog.tsx';
import { SafeRoadmapMarkdown } from '../roadmap-markdown.tsx';
import { Empty, ErrorText, ListSkeleton } from '../ui.tsx';
import { ProjectWarrantyQrStickerDialog } from './project-warranty-qr-sticker-dialog.tsx';
import { ProjectWarrantyVyCard } from './project-warranty-vy-card.tsx';

const ZERO = money('0');
const VAT_RATES = ['KCT', '0%', '5%', '8%', '10%'] as const;
type WorkOrderVatRate = (typeof VAT_RATES)[number];
type WorkOrderVendorKind = 'person' | 'company';
type RetentionMarkTarget = 'held' | 'released' | 'forfeited';

interface SnagsWarrantyMutationContext {
  originOrg: string | null;
  originProjectId: string;
  originEpoch: number;
}

export interface ProjectSnagsWarrantyPanelProps {
  slug: string;
  projectId: string;
  projectName: string;
  projectStatus: ProjectStatus;
  projectCurrency?: ProjectWarrantyCurrency | undefined;
  canWrite: boolean;
  canManage: boolean;
  currentUserId?: string | null | undefined;
  tasks?: readonly Pick<ProjectTaskCard, 'id' | 'title'>[] | undefined;
  members?: readonly Pick<ProjectMemberView, 'userId' | 'displayName' | 'email'>[] | undefined;
  onOpenTask?: ((taskId: string) => void) | undefined;
  onOpenPortalTab?: (() => void) | undefined;
  /** Optional extension slot for Wave 37C Slice 3 (ProjectWarrantyVyCard). */
  advisorSlot?: ReactNode | undefined;
  selectedSnagId?: string | null | undefined;
  onSelectSnag?: ((snagId: string | null) => void) | undefined;
  onSnagUpdated?: (() => void) | undefined;
  onWarrantyUpdated?: (() => void) | undefined;
  /** Deterministic test/SSR overrides. */
  initialSnagsData?: ProjectSnagListResult | undefined;
  initialWarrantiesData?: ProjectWarrantyListResult | undefined;
  initialSummaryData?: ProjectWarrantySummaryResult | undefined;
  initialPortalLinks?: readonly ProjectPortalLinkItem[] | undefined;
  initialWorkOrderStatusById?: Readonly<Record<string, string>> | undefined;
}

const SNAGS_PAGE_LIMIT = 100;

function addMonthsToIsoDate(isoDate: string, months: number): string {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!parts) return isoDate;
  const year = Number(parts[1]);
  const month = Number(parts[2]) - 1;
  const day = Number(parts[3]);
  const dt = new Date(Date.UTC(year, month + months, day));
  const y = String(dt.getUTCFullYear()).padStart(4, '0');
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function parsePositiveIntOrNull(raw: string): number | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// ---------------------------------------------------------------------------
// Lazy-mounted Snag Create / Edit Dialog
// ---------------------------------------------------------------------------

function SnagFormDialog({
  projectId,
  mode,
  initialSnag,
  warranties,
  members,
  canManage,
  onClose,
  onSuccess,
}: {
  projectId: string;
  mode: 'create' | 'edit';
  initialSnag: ProjectSnagItem | null;
  warranties: readonly ProjectWarrantyItem[];
  members: readonly Pick<ProjectMemberView, 'userId' | 'displayName' | 'email'>[];
  canManage: boolean;
  onClose: () => void;
  onSuccess: (snag: ProjectSnagItem) => void;
}) {
  const t = useTranslations('projects.snagsWarranty');
  const tc = useTranslations('common');
  const qc = useQueryClient();
  const idPrefix = useId();

  const [title, setTitle] = useState(initialSnag?.title ?? '');
  const [severity, setSeverity] = useState<ProjectSnagSeverity>(initialSnag?.severity ?? 'major');
  const [location, setLocation] = useState(initialSnag?.location ?? '');
  const [description, setDescription] = useState(initialSnag?.description ?? '');
  const [warrantyId, setWarrantyId] = useState(initialSnag?.warrantyId ?? '');
  const [coverageVerdict, setCoverageVerdict] = useState<ProjectSnagCoverageVerdict>(
    initialSnag?.coverageVerdict ?? 'unassessed',
  );
  const [assigneeUserId, setAssigneeUserId] = useState(initialSnag?.assigneeUserId ?? '');
  const [dueOn, setDueOn] = useState(initialSnag?.dueOn ?? '');
  const [resolutionNote, setResolutionNote] = useState(initialSnag?.resolutionNote ?? '');

  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  const isSameGuard = (ctx: SnagsWarrantyMutationContext | undefined) =>
    Boolean(
      ctx &&
        isSameOrgContext(ctx.originOrg) &&
        ctx.originProjectId === projectIdRef.current &&
        ctx.originEpoch === getCacheEpoch(qc),
    );

  const createMutation = useMutation(
    orpc.projects.snags.create.mutationOptions({
      onMutate: (): SnagsWarrantyMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: (res, _vars, ctx) => {
        if (!isSameGuard(ctx)) return;
        toast(t('snags.createdToast', { code: res.snag.code }), 'success');
        onSuccess(res.snag);
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.projects.snags.update.mutationOptions({
      onMutate: (): SnagsWarrantyMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: (res, _vars, ctx) => {
        if (!isSameGuard(ctx)) return;
        toast(t('snags.updatedToast', { code: res.snag.code }), 'success');
        onSuccess(res.snag);
      },
    }),
  );

  const isPending = createMutation.isPending || updateMutation.isPending;
  const mutationError = createMutation.error ?? updateMutation.error;

  const severityLockedForNonManager =
    mode === 'edit' && !canManage && initialSnag?.severity === 'critical';
  const warrantyLockedForNonManager =
    mode === 'edit' &&
    !canManage &&
    (initialSnag?.warrantyId !== null || initialSnag?.origin === 'portal_defect');
  const selectableWarranties = useMemo(
    () =>
      warranties.filter(
        (w) => w.status !== 'voided' || (mode === 'edit' && initialSnag?.warrantyId === w.id),
      ),
    [warranties, mode, initialSnag?.warrantyId],
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmedTitle = title.trim();
    if (!trimmedTitle || isPending) return;

    if (mode === 'create') {
      createMutation.mutate({
        projectId,
        title: trimmedTitle,
        severity,
        location: location.trim() ? location.trim() : null,
        description: description.trim() ? description.trim() : null,
        warrantyId: warrantyId || null,
        coverageVerdict,
        assigneeUserId: assigneeUserId || null,
        dueOn: dueOn.trim() ? dueOn.trim() : null,
        idempotencyKey: crypto.randomUUID(),
      });
      return;
    }

    if (!initialSnag) return;
    const initialWarrantyId = initialSnag.warrantyId ?? '';
    const warrantyChanged = warrantyId !== initialWarrantyId;
    updateMutation.mutate({
      projectId,
      snagId: initialSnag.id,
      title: trimmedTitle,
      ...(!severityLockedForNonManager ? { severity } : {}),
      location: location.trim() ? location.trim() : null,
      description: description.trim() ? description.trim() : null,
      ...(!warrantyLockedForNonManager && warrantyChanged ? { warrantyId: warrantyId || null } : {}),
      coverageVerdict,
      assigneeUserId: assigneeUserId || null,
      dueOn: dueOn.trim() ? dueOn.trim() : null,
      resolutionNote: resolutionNote.trim() ? resolutionNote.trim() : null,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open={true} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90dvh] sm:max-w-lg overflow-y-auto"
        data-testid="snag-form-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {mode === 'create' ? t('snags.createDialogTitle') : t('snags.editDialogTitle')}
          </DialogTitle>
          <DialogDescription>
            {mode === 'create' ? t('snags.createDialogDesc') : t('snags.editDialogDesc')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-3" data-testid="snag-form">
          {Boolean(mutationError) && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-title`}>{t('snags.form.titleLabel')}</Label>
            <Input
              id={`${idPrefix}-title`}
              data-testid="snag-form-title"
              required
              maxLength={PROJECT_SNAG_TITLE_MAX}
              disabled={isPending}
              value={title}
              placeholder={t('snags.form.titlePlaceholder')}
              onChange={(e) => setTitle(e.target.value)}
              className="min-h-11"
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-severity`}>{t('snags.form.severityLabel')}</Label>
              <NativeSelect
                id={`${idPrefix}-severity`}
                data-testid="snag-form-severity"
                value={severity}
                disabled={isPending || severityLockedForNonManager}
                onChange={(e) => setSeverity(e.target.value as ProjectSnagSeverity)}
                className="w-full [&>select]:min-h-11"
              >
                {PROJECT_SNAG_SEVERITIES.map((sev) => (
                  <NativeSelectOption
                    key={sev}
                    value={sev}
                    disabled={mode === 'edit' && !canManage && sev === 'critical'}
                  >
                    {t(`snags.severity.${sev}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-location`}>{t('snags.form.locationLabel')}</Label>
              <Input
                id={`${idPrefix}-location`}
                data-testid="snag-form-location"
                maxLength={PROJECT_SNAG_LOCATION_MAX}
                disabled={isPending}
                value={location}
                placeholder={t('snags.form.locationPlaceholder')}
                onChange={(e) => setLocation(e.target.value)}
                className="min-h-11"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-warranty`}>{t('snags.form.warrantyLabel')}</Label>
              <NativeSelect
                id={`${idPrefix}-warranty`}
                data-testid="snag-form-warranty"
                value={warrantyId}
                disabled={isPending || warrantyLockedForNonManager}
                onChange={(e) => setWarrantyId(e.target.value)}
                className="w-full [&>select]:min-h-11"
              >
                <NativeSelectOption value="">{t('snags.form.warrantyNoneOption')}</NativeSelectOption>
                {selectableWarranties.map((w) => (
                  <NativeSelectOption key={w.id} value={w.id}>
                    {w.code} - {w.title}
                    {w.status === 'voided' ? ` (${t('warranty.displayStatus.voided')})` : ''}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-coverage`}>{t('snags.form.coverageLabel')}</Label>
              <NativeSelect
                id={`${idPrefix}-coverage`}
                data-testid="snag-form-coverage"
                value={coverageVerdict}
                disabled={isPending}
                onChange={(e) => setCoverageVerdict(e.target.value as ProjectSnagCoverageVerdict)}
                className="w-full [&>select]:min-h-11"
              >
                {PROJECT_SNAG_COVERAGE_VERDICTS.map((verdict) => (
                  <NativeSelectOption key={verdict} value={verdict}>
                    {t(`snags.coverage.${verdict}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-assignee`}>{t('snags.form.assigneeLabel')}</Label>
              <NativeSelect
                id={`${idPrefix}-assignee`}
                data-testid="snag-form-assignee"
                value={assigneeUserId}
                disabled={isPending}
                onChange={(e) => setAssigneeUserId(e.target.value)}
                className="w-full [&>select]:min-h-11"
              >
                <NativeSelectOption value="">{t('snags.form.assigneeNoneOption')}</NativeSelectOption>
                {members.map((member) => (
                  <NativeSelectOption key={member.userId} value={member.userId}>
                    {member.displayName?.trim() || member.email?.trim() || member.userId}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-due`}>{t('snags.form.dueOnLabel')}</Label>
              <Input
                id={`${idPrefix}-due`}
                data-testid="snag-form-due"
                type="date"
                disabled={isPending}
                value={dueOn}
                onChange={(e) => setDueOn(e.target.value)}
                className="min-h-11"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-desc`}>{t('snags.form.descriptionLabel')}</Label>
            <Textarea
              id={`${idPrefix}-desc`}
              data-testid="snag-form-description"
              rows={3}
              maxLength={PROJECT_SNAG_DESCRIPTION_MAX}
              disabled={isPending}
              value={description}
              placeholder={t('snags.form.descriptionPlaceholder')}
              onChange={(e) => setDescription(e.target.value)}
            />
          </div>

          {mode === 'edit' && (
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-resolution`}>{t('snags.form.resolutionNoteLabel')}</Label>
              <Textarea
                id={`${idPrefix}-resolution`}
                data-testid="snag-form-resolution-note"
                rows={2}
                maxLength={PROJECT_SNAG_RESOLUTION_NOTE_MAX}
                disabled={isPending}
                value={resolutionNote}
                placeholder={t('snags.form.resolutionNotePlaceholder')}
                onChange={(e) => setResolutionNote(e.target.value)}
              />
            </div>
          )}

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={isPending}
              onClick={onClose}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              loading={isPending}
              disabled={isPending || !title.trim()}
              data-testid="snag-form-submit-btn"
            >
              {mode === 'create' ? t('snags.form.createBtn') : t('snags.form.saveBtn')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Lazy-mounted Snag Dispatch Subcontractor Work Order Dialog (Manager-only)
// ---------------------------------------------------------------------------

function SnagDispatchWorkOrderDialog({
  projectId,
  projectCurrency,
  snag,
  initialVendorName = '',
  onClose,
  onSuccess,
}: {
  projectId: string;
  projectCurrency: ProjectWarrantyCurrency;
  snag: ProjectSnagItem;
  initialVendorName?: string | undefined;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const t = useTranslations('projects.snagsWarranty');
  const tc = useTranslations('common');
  const qc = useQueryClient();
  const idPrefix = useId();

  const [vendorName, setVendorName] = useState(initialVendorName);
  const [vendorKind, setVendorKind] = useState<WorkOrderVendorKind>('person');
  const [vendorContact, setVendorContact] = useState('');
  const [agreedAmount, setAgreedAmount] = useState('');
  const [vatRate, setVatRate] = useState<WorkOrderVatRate>('KCT');
  const [dueOn, setDueOn] = useState(snag.dueOn ?? '');
  const [scopeMd, setScopeMd] = useState(() =>
    [
      snag.location ? t('snags.locationMeta', { location: snag.location }) : null,
      snag.description?.trim() ? snag.description.trim() : null,
    ]
      .filter(Boolean)
      .join('\n\n'),
  );
  const [validationError, setValidationError] = useState<string | null>(null);

  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  const dispatchMutation = useMutation(
    orpc.projects.snags.dispatchWorkOrder.mutationOptions({
      onMutate: (): SnagsWarrantyMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: (_res, _vars, ctx) => {
        if (
          !ctx ||
          !isSameOrgContext(ctx.originOrg) ||
          ctx.originProjectId !== projectIdRef.current ||
          ctx.originEpoch !== getCacheEpoch(qc)
        ) {
          return;
        }
        toast(t('snags.dispatchSuccessToast', { code: snag.code }), 'success');
        onSuccess();
      },
    }),
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (dispatchMutation.isPending) return;
    const trimmedVendor = vendorName.trim();
    if (!trimmedVendor) {
      setValidationError(t('snags.dispatchErrors.vendorRequired'));
      return;
    }
    const parsedAmount = zPositiveMoneyDecimal.safeParse(agreedAmount.trim());
    if (!parsedAmount.success) {
      setValidationError(t('snags.dispatchErrors.invalidAmount'));
      return;
    }
    setValidationError(null);
    dispatchMutation.mutate({
      projectId,
      snagId: snag.id,
      vendorName: trimmedVendor,
      vendorKind,
      vendorContact: vendorContact.trim() ? vendorContact.trim() : null,
      agreedAmount: parsedAmount.data,
      currency: projectCurrency,
      vatRate,
      dueOn: dueOn.trim() ? dueOn.trim() : null,
      scopeMd: scopeMd.trim() ? scopeMd.trim() : null,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open={true} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90dvh] sm:max-w-lg overflow-y-auto"
        data-testid="snag-dispatch-wo-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('snags.dispatchDialogTitle', { code: snag.code })}</DialogTitle>
          <DialogDescription>{t('snags.dispatchDialogDesc')}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-3" data-testid="snag-dispatch-wo-form">
          {validationError && <ErrorText>{validationError}</ErrorText>}
          {Boolean(dispatchMutation.error) && (
            <ErrorText>{errorMessage(dispatchMutation.error)}</ErrorText>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-vendor`}>{t('snags.dispatchForm.vendorNameLabel')}</Label>
              <Input
                id={`${idPrefix}-vendor`}
                data-testid="snag-wo-vendor-name"
                required
                maxLength={120}
                disabled={dispatchMutation.isPending}
                value={vendorName}
                placeholder={t('snags.dispatchForm.vendorNamePlaceholder')}
                onChange={(e) => setVendorName(e.target.value)}
                className="min-h-11"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-kind`}>{t('snags.dispatchForm.vendorKindLabel')}</Label>
              <NativeSelect
                id={`${idPrefix}-kind`}
                data-testid="snag-wo-vendor-kind"
                value={vendorKind}
                disabled={dispatchMutation.isPending}
                onChange={(e) => setVendorKind(e.target.value as WorkOrderVendorKind)}
                className="w-full [&>select]:min-h-11"
              >
                <NativeSelectOption value="person">{t('snags.dispatchForm.kindPerson')}</NativeSelectOption>
                <NativeSelectOption value="company">{t('snags.dispatchForm.kindCompany')}</NativeSelectOption>
              </NativeSelect>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-amount`}>
                {t('snags.dispatchForm.agreedAmountLabel', { currency: projectCurrency })}
              </Label>
              <Input
                id={`${idPrefix}-amount`}
                data-testid="snag-wo-agreed-amount"
                required
                inputMode="decimal"
                disabled={dispatchMutation.isPending}
                value={agreedAmount}
                placeholder="1500000"
                onChange={(e) => setAgreedAmount(e.target.value)}
                className="min-h-11 font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-vat`}>{t('snags.dispatchForm.vatRateLabel')}</Label>
              <NativeSelect
                id={`${idPrefix}-vat`}
                data-testid="snag-wo-vat-rate"
                value={vatRate}
                disabled={dispatchMutation.isPending}
                onChange={(e) => setVatRate(e.target.value as WorkOrderVatRate)}
                className="w-full [&>select]:min-h-11"
              >
                {VAT_RATES.map((rate) => (
                  <NativeSelectOption key={rate} value={rate}>
                    {rate}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-contact`}>{t('snags.dispatchForm.contactLabel')}</Label>
              <Input
                id={`${idPrefix}-contact`}
                data-testid="snag-wo-vendor-contact"
                maxLength={200}
                disabled={dispatchMutation.isPending}
                value={vendorContact}
                placeholder={t('snags.dispatchForm.contactPlaceholder')}
                onChange={(e) => setVendorContact(e.target.value)}
                className="min-h-11"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-due`}>{t('snags.dispatchForm.dueOnLabel')}</Label>
              <Input
                id={`${idPrefix}-due`}
                data-testid="snag-wo-due-on"
                type="date"
                disabled={dispatchMutation.isPending}
                value={dueOn}
                onChange={(e) => setDueOn(e.target.value)}
                className="min-h-11"
              />
            </div>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-scope`}>{t('snags.dispatchForm.scopeLabel')}</Label>
            <Textarea
              id={`${idPrefix}-scope`}
              data-testid="snag-wo-scope"
              rows={3}
              maxLength={8000}
              disabled={dispatchMutation.isPending}
              value={scopeMd}
              onChange={(e) => setScopeMd(e.target.value)}
            />
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={dispatchMutation.isPending}
              onClick={onClose}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              loading={dispatchMutation.isPending}
              disabled={dispatchMutation.isPending || !vendorName.trim() || !agreedAmount.trim()}
              data-testid="snag-wo-submit-btn"
            >
              {t('snags.dispatchForm.submitBtn')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Lazy-mounted Snag Link Existing Task Dialog
// ---------------------------------------------------------------------------

function SnagLinkExistingTaskDialog({
  projectId,
  snag,
  tasks,
  onClose,
  onSuccess,
}: {
  projectId: string;
  snag: ProjectSnagItem;
  tasks: readonly Pick<ProjectTaskCard, 'id' | 'title'>[];
  onClose: () => void;
  onSuccess: () => void;
}) {
  const t = useTranslations('projects.snagsWarranty');
  const tc = useTranslations('common');
  const qc = useQueryClient();
  const selectId = useId();
  const [selectedTaskId, setSelectedTaskId] = useState(tasks[0]?.id ?? '');

  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  const linkMutation = useMutation(
    orpc.projects.snags.linkTask.mutationOptions({
      onMutate: (): SnagsWarrantyMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: (res, _vars, ctx) => {
        if (
          !ctx ||
          !isSameOrgContext(ctx.originOrg) ||
          ctx.originProjectId !== projectIdRef.current ||
          ctx.originEpoch !== getCacheEpoch(qc)
        ) {
          return;
        }
        toast(
          res.createdTask
            ? t('snags.taskCreatedToast', { code: snag.code })
            : t('snags.taskLinkedToast', { code: snag.code }),
          'success',
        );
        onSuccess();
      },
    }),
  );

  return (
    <Dialog open={true} onOpenChange={(open) => !open && onClose()}>
      <DialogContent closeLabel={tc('close')} className="sm:max-w-md" data-testid="snag-link-task-dialog">
        <DialogHeader>
          <DialogTitle>{t('snags.linkTaskDialogTitle', { code: snag.code })}</DialogTitle>
          <DialogDescription>{t('snags.linkTaskDialogDesc')}</DialogDescription>
        </DialogHeader>
        <div className="space-y-3">
          {Boolean(linkMutation.error) && <ErrorText>{errorMessage(linkMutation.error)}</ErrorText>}
          <div className="space-y-1.5">
            <Label htmlFor={selectId}>{t('snags.linkTaskSelectLabel')}</Label>
            <NativeSelect
              id={selectId}
              data-testid="snag-link-task-select"
              value={selectedTaskId}
              disabled={linkMutation.isPending}
              onChange={(e) => setSelectedTaskId(e.target.value)}
              className="w-full [&>select]:min-h-11"
            >
              {tasks.map((task) => (
                <NativeSelectOption key={task.id} value={task.id}>
                  {task.title}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            disabled={linkMutation.isPending}
            onClick={onClose}
          >
            {tc('cancel')}
          </Button>
          <Button
            type="button"
            className="min-h-11"
            loading={linkMutation.isPending}
            disabled={linkMutation.isPending || !selectedTaskId}
            data-testid="snag-link-task-confirm-btn"
            onClick={() => {
              if (!selectedTaskId) return;
              linkMutation.mutate({
                projectId,
                snagId: snag.id,
                taskId: selectedTaskId,
                idempotencyKey: crypto.randomUUID(),
              });
            }}
          >
            {t('snags.linkTaskConfirmBtn')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Lazy-mounted Warranty Create / Edit Dialog (Manager-only)
// ---------------------------------------------------------------------------

function WarrantyFormDialog({
  projectId,
  projectCurrency,
  mode,
  initialWarranty,
  onClose,
  onSuccess,
}: {
  projectId: string;
  projectCurrency: ProjectWarrantyCurrency;
  mode: 'create' | 'edit';
  initialWarranty: ProjectWarrantyItem | null;
  onClose: () => void;
  onSuccess: (warranty: ProjectWarrantyItem) => void;
}) {
  const t = useTranslations('projects.snagsWarranty');
  const tc = useTranslations('common');
  const qc = useQueryClient();
  const idPrefix = useId();
  const today = vietnamToday();

  const [title, setTitle] = useState(initialWarranty?.title ?? '');
  const [warrantyStartOn, setWarrantyStartOn] = useState(initialWarranty?.warrantyStartOn ?? today);
  const [warrantyEndOn, setWarrantyEndOn] = useState(
    initialWarranty?.warrantyEndOn ?? addMonthsToIsoDate(today, 12),
  );
  const [slaResponseHours, setSlaResponseHours] = useState(
    String(initialWarranty?.slaResponseHours ?? PROJECT_WARRANTY_SLA_RESPONSE_HOURS_DEFAULT),
  );
  const [slaResolutionHours, setSlaResolutionHours] = useState(
    initialWarranty?.slaResolutionHours !== null && initialWarranty?.slaResolutionHours !== undefined
      ? String(initialWarranty.slaResolutionHours)
      : '',
  );
  const [scopeMd, setScopeMd] = useState(initialWarranty?.scopeMd ?? '');
  const [maintenanceCadence, setMaintenanceCadence] = useState<ProjectWarrantyMaintenanceCadence>(
    initialWarranty?.maintenanceCadence ?? 'none',
  );
  const [maintenanceNextDueOn, setMaintenanceNextDueOn] = useState(
    initialWarranty?.maintenanceNextDueOn ?? '',
  );
  const [retentionAmount, setRetentionAmount] = useState(initialWarranty?.retentionAmount ?? '0');
  const [retentionCurrency, setRetentionCurrency] = useState<ProjectWarrantyCurrency>(
    initialWarranty?.retentionCurrency ?? projectCurrency,
  );
  const [retentionReleaseDueOn, setRetentionReleaseDueOn] = useState(
    initialWarranty?.retentionReleaseDueOn ?? '',
  );
  const [status, setStatus] = useState<ProjectWarrantyStatus>(initialWarranty?.status ?? 'active');
  const [note, setNote] = useState(initialWarranty?.note ?? '');
  const [validationError, setValidationError] = useState<string | null>(null);

  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  const isSameGuard = (ctx: SnagsWarrantyMutationContext | undefined) =>
    Boolean(
      ctx &&
        isSameOrgContext(ctx.originOrg) &&
        ctx.originProjectId === projectIdRef.current &&
        ctx.originEpoch === getCacheEpoch(qc),
    );

  const createMutation = useMutation(
    orpc.projects.warranties.create.mutationOptions({
      onMutate: (): SnagsWarrantyMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: (res, _vars, ctx) => {
        if (!isSameGuard(ctx)) return;
        toast(t('warranty.createdToast', { code: res.warranty.code }), 'success');
        onSuccess(res.warranty);
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.projects.warranties.update.mutationOptions({
      onMutate: (): SnagsWarrantyMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: (res, _vars, ctx) => {
        if (!isSameGuard(ctx)) return;
        toast(t('warranty.updatedToast', { code: res.warranty.code }), 'success');
        onSuccess(res.warranty);
      },
    }),
  );

  const isPending = createMutation.isPending || updateMutation.isPending;
  const mutationError = createMutation.error ?? updateMutation.error;
  const retentionLocked =
    mode === 'edit' &&
    (initialWarranty?.retentionStatus === 'release_proposed' ||
      initialWarranty?.retentionStatus === 'released' ||
      initialWarranty?.retentionStatus === 'forfeited');

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (isPending) return;
    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setValidationError(t('warranty.formErrors.titleRequired'));
      return;
    }
    if (!warrantyStartOn || !warrantyEndOn || warrantyEndOn < warrantyStartOn) {
      setValidationError(t('warranty.formErrors.invalidDates'));
      return;
    }
    const parsedResponse = parsePositiveIntOrNull(slaResponseHours);
    if (
      parsedResponse === null ||
      parsedResponse < PROJECT_WARRANTY_SLA_RESPONSE_HOURS_MIN ||
      parsedResponse > PROJECT_WARRANTY_SLA_RESPONSE_HOURS_MAX
    ) {
      setValidationError(t('warranty.formErrors.invalidSlaResponse'));
      return;
    }
    const parsedResolution = slaResolutionHours.trim()
      ? parsePositiveIntOrNull(slaResolutionHours)
      : null;
    if (
      slaResolutionHours.trim() &&
      (parsedResolution === null ||
        parsedResolution < PROJECT_WARRANTY_SLA_RESOLUTION_HOURS_MIN ||
        parsedResolution > PROJECT_WARRANTY_SLA_RESOLUTION_HOURS_MAX)
    ) {
      setValidationError(t('warranty.formErrors.invalidSlaResolution'));
      return;
    }
    const normalizedRetention = retentionAmount.trim() || '0';
    if (!retentionLocked) {
      const parsedRetention = zRetentionMoneyNonNeg.safeParse(normalizedRetention);
      if (!parsedRetention.success) {
        setValidationError(t('warranty.formErrors.invalidRetention'));
        return;
      }
    }
    setValidationError(null);

    const trimmedMaintenanceNextDueOn = maintenanceNextDueOn.trim();
    if (mode === 'create') {
      createMutation.mutate({
        projectId,
        title: trimmedTitle,
        scopeMd: scopeMd.trim() ? scopeMd.trim() : null,
        warrantyStartOn,
        warrantyEndOn,
        slaResponseHours: parsedResponse,
        slaResolutionHours: parsedResolution,
        retentionAmount: normalizedRetention,
        retentionCurrency,
        retentionReleaseDueOn: retentionReleaseDueOn.trim() ? retentionReleaseDueOn.trim() : null,
        maintenanceCadence,
        ...(maintenanceCadence === 'none'
          ? { maintenanceNextDueOn: null }
          : trimmedMaintenanceNextDueOn
            ? { maintenanceNextDueOn: trimmedMaintenanceNextDueOn }
            : {}),
        note: note.trim() ? note.trim() : null,
        idempotencyKey: crypto.randomUUID(),
      });
      return;
    }

    if (!initialWarranty) return;
    const omitMaintenanceDueForDefault =
      maintenanceCadence !== 'none' &&
      initialWarranty.maintenanceCadence === 'none' &&
      !trimmedMaintenanceNextDueOn;
    updateMutation.mutate({
      projectId,
      warrantyId: initialWarranty.id,
      title: trimmedTitle,
      scopeMd: scopeMd.trim() ? scopeMd.trim() : null,
      warrantyStartOn,
      warrantyEndOn,
      slaResponseHours: parsedResponse,
      slaResolutionHours: parsedResolution,
      ...(!retentionLocked
        ? {
            retentionAmount: normalizedRetention,
            retentionCurrency,
            retentionReleaseDueOn: retentionReleaseDueOn.trim()
              ? retentionReleaseDueOn.trim()
              : null,
          }
        : {}),
      maintenanceCadence,
      ...(maintenanceCadence === 'none'
        ? { maintenanceNextDueOn: null }
        : omitMaintenanceDueForDefault
          ? {}
          : { maintenanceNextDueOn: trimmedMaintenanceNextDueOn || null }),
      status,
      note: note.trim() ? note.trim() : null,
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open={true} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        closeLabel={tc('close')}
        className="max-h-[90dvh] sm:max-w-xl overflow-y-auto"
        data-testid="warranty-form-dialog"
      >
        <DialogHeader>
          <DialogTitle>
            {mode === 'create' ? t('warranty.createDialogTitle') : t('warranty.editDialogTitle')}
          </DialogTitle>
          <DialogDescription>
            {mode === 'create' ? t('warranty.createDialogDesc') : t('warranty.editDialogDesc')}
          </DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-3" data-testid="warranty-form">
          {validationError && <ErrorText>{validationError}</ErrorText>}
          {Boolean(mutationError) && <ErrorText>{errorMessage(mutationError)}</ErrorText>}

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-title`}>{t('warranty.form.titleLabel')}</Label>
            <Input
              id={`${idPrefix}-title`}
              data-testid="warranty-form-title"
              required
              maxLength={PROJECT_WARRANTY_TITLE_MAX}
              disabled={isPending}
              value={title}
              placeholder={t('warranty.form.titlePlaceholder')}
              onChange={(e) => setTitle(e.target.value)}
              className="min-h-11"
            />
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-start`}>{t('warranty.form.startOnLabel')}</Label>
              <Input
                id={`${idPrefix}-start`}
                data-testid="warranty-form-start"
                type="date"
                required
                disabled={isPending}
                value={warrantyStartOn}
                onChange={(e) => setWarrantyStartOn(e.target.value)}
                className="min-h-11"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-end`}>{t('warranty.form.endOnLabel')}</Label>
              <Input
                id={`${idPrefix}-end`}
                data-testid="warranty-form-end"
                type="date"
                required
                disabled={isPending}
                value={warrantyEndOn}
                onChange={(e) => setWarrantyEndOn(e.target.value)}
                className="min-h-11"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-sla-resp`}>{t('warranty.form.slaResponseLabel')}</Label>
              <Input
                id={`${idPrefix}-sla-resp`}
                data-testid="warranty-form-sla-response"
                type="number"
                min={PROJECT_WARRANTY_SLA_RESPONSE_HOURS_MIN}
                max={PROJECT_WARRANTY_SLA_RESPONSE_HOURS_MAX}
                required
                disabled={isPending}
                value={slaResponseHours}
                onChange={(e) => setSlaResponseHours(e.target.value)}
                className="min-h-11"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-sla-res`}>{t('warranty.form.slaResolutionLabel')}</Label>
              <Input
                id={`${idPrefix}-sla-res`}
                data-testid="warranty-form-sla-resolution"
                type="number"
                min={PROJECT_WARRANTY_SLA_RESOLUTION_HOURS_MIN}
                max={PROJECT_WARRANTY_SLA_RESOLUTION_HOURS_MAX}
                disabled={isPending}
                value={slaResolutionHours}
                placeholder={t('warranty.form.slaResolutionPlaceholder')}
                onChange={(e) => setSlaResolutionHours(e.target.value)}
                className="min-h-11"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-ret-amount`}>{t('warranty.form.retentionAmountLabel')}</Label>
              <Input
                id={`${idPrefix}-ret-amount`}
                data-testid="warranty-form-retention-amount"
                inputMode="decimal"
                disabled={isPending || retentionLocked}
                value={retentionAmount}
                placeholder="0"
                onChange={(e) => setRetentionAmount(e.target.value)}
                className="min-h-11 font-mono"
              />
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-ret-currency`}>{t('warranty.form.retentionCurrencyLabel')}</Label>
              <NativeSelect
                id={`${idPrefix}-ret-currency`}
                data-testid="warranty-form-retention-currency"
                value={retentionCurrency}
                disabled={isPending || retentionLocked}
                onChange={(e) => setRetentionCurrency(e.target.value as ProjectWarrantyCurrency)}
                className="w-full [&>select]:min-h-11"
              >
                {PROJECT_WARRANTY_CURRENCIES.map((cur) => (
                  <NativeSelectOption key={cur} value={cur}>
                    {cur}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-ret-due`}>{t('warranty.form.retentionDueLabel')}</Label>
              <Input
                id={`${idPrefix}-ret-due`}
                data-testid="warranty-form-retention-due"
                type="date"
                disabled={isPending || retentionLocked}
                value={retentionReleaseDueOn}
                onChange={(e) => setRetentionReleaseDueOn(e.target.value)}
                className="min-h-11"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-cadence`}>{t('warranty.form.cadenceLabel')}</Label>
              <NativeSelect
                id={`${idPrefix}-cadence`}
                data-testid="warranty-form-cadence"
                value={maintenanceCadence}
                disabled={isPending}
                onChange={(e) => {
                  const next = e.target.value as ProjectWarrantyMaintenanceCadence;
                  setMaintenanceCadence(next);
                  if (next === 'none') {
                    setMaintenanceNextDueOn('');
                  }
                }}
                className="w-full [&>select]:min-h-11"
              >
                {PROJECT_WARRANTY_MAINTENANCE_CADENCES.map((cadence) => (
                  <NativeSelectOption key={cadence} value={cadence}>
                    {t(`warranty.cadence.${cadence}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-maint-due`}>{t('warranty.form.maintenanceNextDueLabel')}</Label>
              <Input
                id={`${idPrefix}-maint-due`}
                data-testid="warranty-form-maintenance-due"
                type="date"
                disabled={isPending || maintenanceCadence === 'none'}
                value={maintenanceNextDueOn}
                onChange={(e) => setMaintenanceNextDueOn(e.target.value)}
                className="min-h-11"
              />
            </div>
          </div>

          {mode === 'edit' && (
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-status`}>{t('warranty.form.statusLabel')}</Label>
              <NativeSelect
                id={`${idPrefix}-status`}
                data-testid="warranty-form-status"
                value={status}
                disabled={isPending}
                onChange={(e) => setStatus(e.target.value as ProjectWarrantyStatus)}
                className="w-full [&>select]:min-h-11"
              >
                {PROJECT_WARRANTY_STATUSES.map((st) => (
                  <NativeSelectOption key={st} value={st}>
                    {t(`warranty.displayStatus.${st}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-scope`}>{t('warranty.form.scopeLabel')}</Label>
            <Textarea
              id={`${idPrefix}-scope`}
              data-testid="warranty-form-scope"
              rows={3}
              maxLength={PROJECT_WARRANTY_SCOPE_MD_MAX}
              disabled={isPending}
              value={scopeMd}
              placeholder={t('warranty.form.scopePlaceholder')}
              onChange={(e) => setScopeMd(e.target.value)}
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-note`}>{t('warranty.form.noteLabel')}</Label>
            <Textarea
              id={`${idPrefix}-note`}
              data-testid="warranty-form-note"
              rows={2}
              maxLength={PROJECT_WARRANTY_NOTE_MAX}
              disabled={isPending}
              value={note}
              placeholder={t('warranty.form.notePlaceholder')}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={isPending}
              onClick={onClose}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              loading={isPending}
              disabled={isPending || !title.trim()}
              data-testid="warranty-form-submit-btn"
            >
              {mode === 'create' ? t('warranty.form.createBtn') : t('warranty.form.saveBtn')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Lazy-mounted Retention Release Proposal Dialog (Manager-only)
// ---------------------------------------------------------------------------

function RetentionReleaseDialog({
  projectId,
  warranty,
  onClose,
  onSuccess,
}: {
  projectId: string;
  warranty: ProjectWarrantyItem;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const t = useTranslations('projects.snagsWarranty');
  const tc = useTranslations('common');
  const f = useFormat();
  const qc = useQueryClient();
  const idPrefix = useId();

  const currency = warranty.retentionCurrency ?? 'VND';
  const requiresFxRate = currency !== 'VND';
  const [exchangeRate, setExchangeRate] = useState('');
  const [voucherDate, setVoucherDate] = useState(vietnamToday());
  const [description, setDescription] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);

  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  const releaseMutation = useMutation(
    orpc.projects.warranties.requestRetentionRelease.mutationOptions({
      onMutate: (): SnagsWarrantyMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: (_res, _vars, ctx) => {
        if (
          !ctx ||
          !isSameOrgContext(ctx.originOrg) ||
          ctx.originProjectId !== projectIdRef.current ||
          ctx.originEpoch !== getCacheEpoch(qc)
        ) {
          return;
        }
        toast(t('warranty.retentionReleaseSuccessToast', { code: warranty.code }), 'success');
        onSuccess();
      },
    }),
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (releaseMutation.isPending) return;
    let validRate: string | undefined;
    if (requiresFxRate) {
      const parsed = zFxRateDecimal.safeParse(exchangeRate.trim());
      if (!parsed.success) {
        setValidationError(t('warranty.retentionErrors.invalidFxRate'));
        return;
      }
      validRate = parsed.data;
    }
    setValidationError(null);
    releaseMutation.mutate({
      projectId,
      warrantyId: warranty.id,
      ...(validRate ? { exchangeRate: validRate } : {}),
      ...(voucherDate.trim() ? { voucherDate: voucherDate.trim() } : {}),
      ...(description.trim() ? { description: description.trim() } : {}),
      idempotencyKey: crypto.randomUUID(),
    });
  };

  return (
    <Dialog open={true} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        closeLabel={tc('close')}
        className="sm:max-w-md"
        data-testid="warranty-retention-release-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('warranty.retentionReleaseTitle', { code: warranty.code })}</DialogTitle>
          <DialogDescription>{t('warranty.retentionReleaseDesc')}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-3" data-testid="warranty-retention-release-form">
          {validationError && <ErrorText>{validationError}</ErrorText>}
          {Boolean(releaseMutation.error) && (
            <ErrorText>{errorMessage(releaseMutation.error)}</ErrorText>
          )}

          <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs">
            <span className="text-muted-foreground">{t('warranty.retentionAmountInline')}: </span>
            <span className="font-semibold text-foreground tabular-nums">
              {warranty.retentionAmount
                ? f.money(warranty.retentionAmount, currency)
                : '-'}
            </span>
          </div>

          {requiresFxRate && (
            <div className="space-y-1.5">
              <Label htmlFor={`${idPrefix}-fx`}>
                {t('warranty.retentionFxRateLabel', { currency })}
              </Label>
              <Input
                id={`${idPrefix}-fx`}
                data-testid="warranty-retention-fx-rate-input"
                required
                inputMode="decimal"
                disabled={releaseMutation.isPending}
                value={exchangeRate}
                placeholder="25500"
                onChange={(e) => setExchangeRate(e.target.value)}
                className="min-h-11 font-mono"
              />
              <p className="text-xs text-muted-foreground">{t('warranty.retentionFxRateHint')}</p>
            </div>
          )}

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-date`}>{t('warranty.retentionVoucherDateLabel')}</Label>
            <Input
              id={`${idPrefix}-date`}
              data-testid="warranty-retention-voucher-date"
              type="date"
              disabled={releaseMutation.isPending}
              value={voucherDate}
              onChange={(e) => setVoucherDate(e.target.value)}
              className="min-h-11"
            />
          </div>

          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-desc`}>{t('warranty.retentionDescriptionLabel')}</Label>
            <Input
              id={`${idPrefix}-desc`}
              data-testid="warranty-retention-description"
              maxLength={300}
              disabled={releaseMutation.isPending}
              value={description}
              placeholder={t('warranty.retentionDescriptionPlaceholder', { code: warranty.code })}
              onChange={(e) => setDescription(e.target.value)}
              className="min-h-11"
            />
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={releaseMutation.isPending}
              onClick={onClose}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              loading={releaseMutation.isPending}
              disabled={releaseMutation.isPending || (requiresFxRate && !exchangeRate.trim())}
              data-testid="warranty-retention-release-submit-btn"
            >
              {t('warranty.retentionReleaseSubmitBtn')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Lazy-mounted Mark Retention Status Dialog (Manager-only)
// ---------------------------------------------------------------------------

function MarkRetentionStatusDialog({
  projectId,
  warranty,
  onClose,
  onSuccess,
}: {
  projectId: string;
  warranty: ProjectWarrantyItem;
  onClose: () => void;
  onSuccess: () => void;
}) {
  const t = useTranslations('projects.snagsWarranty');
  const tc = useTranslations('common');
  const qc = useQueryClient();
  const idPrefix = useId();

  const [targetStatus, setTargetStatus] = useState<RetentionMarkTarget>(
    warranty.retentionStatus === 'released' || warranty.retentionStatus === 'release_proposed'
      ? 'held'
      : warranty.retentionStatus === 'forfeited'
        ? 'forfeited'
        : 'released',
  );
  const [note, setNote] = useState(warranty.note ?? '');

  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;

  const markMutation = useMutation(
    orpc.projects.warranties.markRetentionStatus.mutationOptions({
      onMutate: (): SnagsWarrantyMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: (_res, _vars, ctx) => {
        if (
          !ctx ||
          !isSameOrgContext(ctx.originOrg) ||
          ctx.originProjectId !== projectIdRef.current ||
          ctx.originEpoch !== getCacheEpoch(qc)
        ) {
          return;
        }
        toast(t('warranty.retentionStatusUpdatedToast', { code: warranty.code }), 'success');
        onSuccess();
      },
    }),
  );

  return (
    <Dialog open={true} onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        closeLabel={tc('close')}
        className="sm:max-w-md"
        data-testid="warranty-mark-retention-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('warranty.markRetentionTitle', { code: warranty.code })}</DialogTitle>
          <DialogDescription>{t('warranty.markRetentionDesc')}</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (markMutation.isPending) return;
            markMutation.mutate({
              projectId,
              warrantyId: warranty.id,
              retentionStatus: targetStatus,
              note: note.trim() ? note.trim() : null,
              idempotencyKey: crypto.randomUUID(),
            });
          }}
          className="space-y-3"
        >
          {Boolean(markMutation.error) && <ErrorText>{errorMessage(markMutation.error)}</ErrorText>}
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-status`}>{t('warranty.markRetentionStatusLabel')}</Label>
            <NativeSelect
              id={`${idPrefix}-status`}
              data-testid="warranty-mark-retention-select"
              value={targetStatus}
              disabled={markMutation.isPending}
              onChange={(e) => setTargetStatus(e.target.value as RetentionMarkTarget)}
              className="w-full [&>select]:min-h-11"
            >
              <NativeSelectOption value="held">{t('warranty.retentionStatus.held')}</NativeSelectOption>
              <NativeSelectOption value="released">{t('warranty.retentionStatus.released')}</NativeSelectOption>
              <NativeSelectOption value="forfeited">{t('warranty.retentionStatus.forfeited')}</NativeSelectOption>
            </NativeSelect>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor={`${idPrefix}-note`}>{t('warranty.form.noteLabel')}</Label>
            <Textarea
              id={`${idPrefix}-note`}
              data-testid="warranty-mark-retention-note"
              rows={2}
              maxLength={PROJECT_WARRANTY_NOTE_MAX}
              disabled={markMutation.isPending}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              disabled={markMutation.isPending}
              onClick={onClose}
            >
              {tc('cancel')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              loading={markMutation.isPending}
              disabled={markMutation.isPending}
              data-testid="warranty-mark-retention-submit-btn"
            >
              {t('warranty.markRetentionSubmitBtn')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Main Panel
// ---------------------------------------------------------------------------

export function ProjectSnagsWarrantyPanel({
  slug,
  projectId,
  projectName,
  projectStatus,
  projectCurrency = 'VND',
  canWrite,
  canManage,
  currentUserId,
  tasks = [],
  members = [],
  onOpenTask,
  onOpenPortalTab,
  advisorSlot,
  selectedSnagId,
  onSelectSnag,
  onSnagUpdated,
  onWarrantyUpdated,
  initialSnagsData,
  initialWarrantiesData,
  initialSummaryData,
  initialPortalLinks,
  initialWorkOrderStatusById,
}: ProjectSnagsWarrantyPanelProps) {
  const t = useTranslations('projects.snagsWarranty');
  const locale = useLocale() as Locale;
  const f = useFormat();
  const qc = useQueryClient();

  const [statusFilter, setStatusFilter] = useState<'all' | ProjectSnagStatus>('all');
  const [severityFilter, setSeverityFilter] = useState<'all' | ProjectSnagSeverity>('all');
  const [originFilter, setOriginFilter] = useState<'all' | ProjectSnagOrigin>('all');

  const [snagDialog, setSnagDialog] = useState<
    { mode: 'create'; snag: null } | { mode: 'edit'; snag: ProjectSnagItem } | null
  >(null);
  const [deleteSnagTarget, setDeleteSnagTarget] = useState<ProjectSnagItem | null>(null);
  const [linkTaskTarget, setLinkTaskTarget] = useState<ProjectSnagItem | null>(null);
  const [dispatchWoTarget, setDispatchWoTarget] = useState<{
    snag: ProjectSnagItem;
    initialVendorName?: string;
  } | null>(null);
  const [internalSelectedSnagId, setInternalSelectedSnagId] = useState<string | null>(null);
  const [selectedSnagSnapshot, setSelectedSnagSnapshot] = useState<ProjectSnagItem | null>(null);

  const [warrantyDialog, setWarrantyDialog] = useState<
    { mode: 'create'; warranty: null } | { mode: 'edit'; warranty: ProjectWarrantyItem } | null
  >(null);
  const [deleteWarrantyTarget, setDeleteWarrantyTarget] = useState<ProjectWarrantyItem | null>(null);
  const [retentionReleaseTarget, setRetentionReleaseTarget] = useState<ProjectWarrantyItem | null>(null);
  const [markRetentionTarget, setMarkRetentionTarget] = useState<ProjectWarrantyItem | null>(null);
  const [qrStickerWarranty, setQrStickerWarranty] = useState<ProjectWarrantyItem | null>(null);
  const [transitioningSnagId, setTransitioningSnagId] = useState<string | null>(null);
  const [linkingSnagId, setLinkingSnagId] = useState<string | null>(null);
  const [spawningWarrantyId, setSpawningWarrantyId] = useState<string | null>(null);
  const [extraSnags, setExtraSnags] = useState<ProjectSnagItem[]>([]);
  const [loadingMoreSnags, setLoadingMoreSnags] = useState(false);
  const [loadMoreSnagsError, setLoadMoreSnagsError] = useState<unknown>(null);

  const projectIdRef = useRef(projectId);
  projectIdRef.current = projectId;
  const mountedRef = useRef(true);
  const paginationEpochRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const resetSnagPagination = () => {
    paginationEpochRef.current += 1;
    setExtraSnags([]);
    setLoadingMoreSnags(false);
    setLoadMoreSnagsError(null);
  };

  useEffect(() => {
    paginationEpochRef.current += 1;
    setStatusFilter('all');
    setSeverityFilter('all');
    setOriginFilter('all');
    setExtraSnags([]);
    setLoadingMoreSnags(false);
    setLoadMoreSnagsError(null);
    setSnagDialog(null);
    setDeleteSnagTarget(null);
    setLinkTaskTarget(null);
    setDispatchWoTarget(null);
    setInternalSelectedSnagId(null);
    setSelectedSnagSnapshot(null);
    setWarrantyDialog(null);
    setDeleteWarrantyTarget(null);
    setRetentionReleaseTarget(null);
    setMarkRetentionTarget(null);
    setQrStickerWarranty(null);
  }, [slug, projectId]);

  const keepPrev = useMemo(() => createOrgScopedKeepPreviousData(qc, slug, readLiveOrgSlug), [qc, slug]);

  const snagsQueryInput = useMemo(
    () => ({
      projectId,
      ...(statusFilter !== 'all' ? { status: statusFilter } : {}),
      ...(severityFilter !== 'all' ? { severity: severityFilter } : {}),
      ...(originFilter !== 'all' ? { origin: originFilter } : {}),
      limit: SNAGS_PAGE_LIMIT,
      offset: 0,
    }),
    [projectId, statusFilter, severityFilter, originFilter],
  );

  const snagsQuery = useQuery({
    ...orpc.projects.snags.list.queryOptions({ input: snagsQueryInput }),
    enabled: initialSnagsData === undefined,
    placeholderData: keepPrev,
  });

  const warrantiesQuery = useQuery({
    ...orpc.projects.warranties.list.queryOptions({
      input: { projectId, includeVoided: true },
    }),
    enabled: initialWarrantiesData === undefined,
    placeholderData: keepPrev,
  });

  const summaryQuery = useQuery({
    ...orpc.projects.warranties.summary.queryOptions({ input: { projectId } }),
    enabled: initialSummaryData === undefined,
    placeholderData: keepPrev,
  });

  const portalLinksQuery = useQuery({
    ...orpc.projects.portal.linkList.queryOptions({ input: { projectId } }),
    enabled: initialPortalLinks === undefined && qrStickerWarranty !== null,
    placeholderData: keepPrev,
  });

  const isArchived = projectStatus === 'archived';
  const snagsData = initialSnagsData ?? snagsQuery.data;
  const warrantiesData = initialWarrantiesData ?? warrantiesQuery.data;
  const summaryData = initialSummaryData ?? summaryQuery.data;
  const portalLinks = initialPortalLinks ?? portalLinksQuery.data?.links ?? [];

  const effectiveCanWrite = canWrite && !isArchived;
  const effectiveCanManage = (warrantiesData?.canManage ?? canManage) && !isArchived;

  const allSnags = useMemo(() => {
    const firstPage = snagsData?.items ?? [];
    if (extraSnags.length === 0) return firstPage;
    const seen = new Set(firstPage.map((item) => item.id));
    return [...firstPage, ...extraSnags.filter((item) => !seen.has(item.id))];
  }, [snagsData?.items, extraSnags]);

  const totalSnags = snagsData?.total ?? allSnags.length;
  const hasMoreSnags = allSnags.length < totalSnags;

  // Apply client-side filtering as well when initialSnagsData is injected in tests.
  const visibleSnags = useMemo(() => {
    if (initialSnagsData === undefined) return allSnags;
    return allSnags.filter((item) => {
      if (statusFilter !== 'all' && item.status !== statusFilter) return false;
      if (severityFilter !== 'all' && item.severity !== severityFilter) return false;
      if (originFilter !== 'all' && item.origin !== originFilter) return false;
      return true;
    });
  }, [allSnags, initialSnagsData, statusFilter, severityFilter, originFilter]);

  const hasAnyLinkedWorkOrder = useMemo(
    () => visibleSnags.some((item) => item.linkedWorkOrderId !== null),
    [visibleSnags],
  );

  const cancelledWorkOrdersQuery = useQuery({
    queryKey: [...orpc.projects.workOrders.key(), 'cancelled-ids', projectId],
    queryFn: async ({ signal }) => {
      const pageSize = 100;
      const maxScanned = 5000;
      const collected: Array<{ id: string; status: string }> = [];
      let offset = 0;
      while (offset < maxScanned && !signal.aborted) {
        const page = await qc.fetchQuery({
          ...orpc.projects.workOrders.list.queryOptions({
            input: { projectId, status: 'cancelled', limit: pageSize, offset },
          }),
          staleTime: 0,
        });
        for (const item of page.items) {
          collected.push({ id: item.id, status: item.status });
        }
        if (page.items.length < pageSize || offset + page.items.length >= page.total) {
          break;
        }
        offset += page.items.length;
      }
      return { items: collected };
    },
    enabled:
      initialWorkOrderStatusById === undefined &&
      effectiveCanManage &&
      hasAnyLinkedWorkOrder,
    staleTime: 60_000,
    retry: false,
    placeholderData: keepPrev,
  });

  const cancelledWorkOrderIds = useMemo(() => {
    const set = new Set<string>();
    if (initialWorkOrderStatusById !== undefined) {
      for (const [id, status] of Object.entries(initialWorkOrderStatusById)) {
        if (status === 'cancelled') set.add(id);
      }
      return set;
    }
    for (const item of cancelledWorkOrdersQuery.data?.items ?? []) {
      if (item.status === 'cancelled') set.add(item.id);
    }
    return set;
  }, [initialWorkOrderStatusById, cancelledWorkOrdersQuery.data?.items]);

  const handleLoadMoreSnags = async () => {
    if (loadingMoreSnags || !hasMoreSnags) return;
    const epoch = paginationEpochRef.current;
    const originOrg = captureCurrentOrg();
    const originProjectId = projectIdRef.current;
    const originCacheEpoch = getCacheEpoch(qc);
    setLoadingMoreSnags(true);
    setLoadMoreSnagsError(null);
    try {
      const nextPage = await qc.fetchQuery(
        orpc.projects.snags.list.queryOptions({
          input: {
            ...snagsQueryInput,
            offset: allSnags.length,
          },
        }),
      );
      if (
        !mountedRef.current ||
        paginationEpochRef.current !== epoch ||
        !isSameOrgContext(originOrg) ||
        originProjectId !== projectIdRef.current ||
        originCacheEpoch !== getCacheEpoch(qc)
      ) {
        return;
      }
      setExtraSnags((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        return [...prev, ...nextPage.items.filter((item) => !seen.has(item.id))];
      });
    } catch (err) {
      if (mountedRef.current && paginationEpochRef.current === epoch) {
        setLoadMoreSnagsError(err);
      }
    } finally {
      if (mountedRef.current && paginationEpochRef.current === epoch) {
        setLoadingMoreSnags(false);
      }
    }
  };

  const snagSummary = snagsData?.summary ?? {
    total: 0,
    open: 0,
    inProgress: 0,
    fixed: 0,
    verified: 0,
    wontFix: 0,
    openCritical: 0,
    portalDefectCount: 0,
    slaBreachedCount: 0,
  };
  const warranties = warrantiesData?.items ?? [];
  const warrantyTitleById = useMemo(
    () => new Map<string, string>(warranties.map((w) => [w.id, `${w.code} - ${w.title}`])),
    [warranties],
  );
  const memberDisplayNames = useMemo(() => {
    const map: Record<string, string> = {};
    for (const member of members) {
      const label = member.displayName?.trim() || member.email?.trim();
      if (label) map[member.userId] = label;
    }
    return map;
  }, [members]);

  const effectiveSelectedSnagId =
    selectedSnagId !== undefined ? selectedSnagId : internalSelectedSnagId;
  const activeAdvisorSnag = useMemo(() => {
    if (effectiveSelectedSnagId) {
      const live =
        allSnags.find((item) => item.id === effectiveSelectedSnagId) ??
        visibleSnags.find((item) => item.id === effectiveSelectedSnagId);
      if (live) return live;
      if (selectedSnagSnapshot?.id === effectiveSelectedSnagId) return selectedSnagSnapshot;
    }
    return visibleSnags[0] ?? null;
  }, [effectiveSelectedSnagId, allSnags, visibleSnags, selectedSnagSnapshot]);
  const activeAdvisorSnagWorkOrderBlocked = Boolean(
    activeAdvisorSnag?.linkedWorkOrderId &&
      !cancelledWorkOrderIds.has(activeAdvisorSnag.linkedWorkOrderId),
  );
  const canSelectSnag = Boolean(onSelectSnag) || (advisorSlot === undefined && effectiveCanManage);
  const handleSelectSnag = (snag: ProjectSnagItem) => {
    if (selectedSnagId === undefined) {
      setInternalSelectedSnagId(snag.id);
      setSelectedSnagSnapshot(snag);
    }
    onSelectSnag?.(snag.id);
  };

  const isSameGuard = (ctx: SnagsWarrantyMutationContext | undefined) =>
    Boolean(
      ctx &&
        isSameOrgContext(ctx.originOrg) &&
        ctx.originProjectId === projectIdRef.current &&
        ctx.originEpoch === getCacheEpoch(qc),
    );

  const invalidateSnags = () => {
    resetSnagPagination();
    void qc.invalidateQueries({ queryKey: orpc.projects.snags.key() });
    void qc.invalidateQueries({ queryKey: orpc.projects.warranties.key() });
    void qc.invalidateQueries({ queryKey: orpc.projects.handoverPack.key() });
    onSnagUpdated?.();
  };

  const invalidateWarranties = () => {
    resetSnagPagination();
    void qc.invalidateQueries({ queryKey: orpc.projects.snags.key() });
    void qc.invalidateQueries({ queryKey: orpc.projects.warranties.key() });
    void qc.invalidateQueries({ queryKey: orpc.projects.handoverPack.key() });
    onWarrantyUpdated?.();
  };

  const transitionSnagMutation = useMutation(
    orpc.projects.snags.transition.mutationOptions({
      onMutate: (vars): SnagsWarrantyMutationContext => {
        setTransitioningSnagId(vars.snagId);
        return {
          originOrg: captureCurrentOrg(),
          originProjectId: projectIdRef.current,
          originEpoch: getCacheEpoch(qc),
        };
      },
      onSuccess: (res, _vars, ctx) => {
        if (!isSameGuard(ctx)) return;
        invalidateSnags();
        toast(
          t('snags.transitionedToast', {
            code: res.snag.code,
            status: t(`snags.status.${res.snag.status}`),
          }),
          'success',
        );
      },
      onSettled: () => {
        setTransitioningSnagId(null);
      },
    }),
  );

  const quickLinkTaskMutation = useMutation(
    orpc.projects.snags.linkTask.mutationOptions({
      onMutate: (vars): SnagsWarrantyMutationContext => {
        setLinkingSnagId(vars.snagId);
        return {
          originOrg: captureCurrentOrg(),
          originProjectId: projectIdRef.current,
          originEpoch: getCacheEpoch(qc),
        };
      },
      onSuccess: (res, _vars, ctx) => {
        if (!isSameGuard(ctx)) return;
        invalidateSnags();
        void qc.invalidateQueries({ queryKey: orpc.projects.board.key() });
        toast(
          res.createdTask
            ? t('snags.taskCreatedToast', { code: res.snag.code })
            : t('snags.taskLinkedToast', { code: res.snag.code }),
          'success',
        );
      },
      onSettled: () => {
        setLinkingSnagId(null);
      },
    }),
  );

  const deleteSnagMutation = useMutation(
    orpc.projects.snags.delete.mutationOptions({
      onMutate: (): SnagsWarrantyMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: (_res, vars, ctx) => {
        if (!isSameGuard(ctx)) return;
        setDeleteSnagTarget(null);
        setInternalSelectedSnagId((prev) => (prev === vars.snagId ? null : prev));
        setSelectedSnagSnapshot((prev) => (prev?.id === vars.snagId ? null : prev));
        invalidateSnags();
        toast(t('snags.deletedToast'), 'success');
      },
    }),
  );

  const deleteWarrantyMutation = useMutation(
    orpc.projects.warranties.delete.mutationOptions({
      onMutate: (): SnagsWarrantyMutationContext => ({
        originOrg: captureCurrentOrg(),
        originProjectId: projectIdRef.current,
        originEpoch: getCacheEpoch(qc),
      }),
      onSuccess: (_res, _vars, ctx) => {
        if (!isSameGuard(ctx)) return;
        setDeleteWarrantyTarget(null);
        invalidateWarranties();
        toast(t('warranty.deletedToast'), 'success');
      },
    }),
  );

  const spawnMaintenanceMutation = useMutation(
    orpc.projects.warranties.spawnMaintenanceTask.mutationOptions({
      onMutate: (vars): SnagsWarrantyMutationContext => {
        setSpawningWarrantyId(vars.warrantyId);
        return {
          originOrg: captureCurrentOrg(),
          originProjectId: projectIdRef.current,
          originEpoch: getCacheEpoch(qc),
        };
      },
      onSuccess: (res, _vars, ctx) => {
        if (!isSameGuard(ctx)) return;
        invalidateWarranties();
        void qc.invalidateQueries({ queryKey: orpc.projects.board.key() });
        toast(
          res.nextMaintenanceDueOn
            ? t('warranty.maintenanceSpawnedNextToast', {
                code: res.warranty.code,
                date: f.date(res.nextMaintenanceDueOn),
              })
            : t('warranty.maintenanceSpawnedToast', { code: res.warranty.code }),
          'success',
        );
      },
      onSettled: () => {
        setSpawningWarrantyId(null);
      },
    }),
  );

  const panelError =
    snagsQuery.error ??
    loadMoreSnagsError ??
    warrantiesQuery.error ??
    summaryQuery.error ??
    transitionSnagMutation.error ??
    quickLinkTaskMutation.error ??
    deleteSnagMutation.error ??
    deleteWarrantyMutation.error ??
    spawnMaintenanceMutation.error;

  const openSnagCount = snagSummary.open + snagSummary.inProgress;

  return (
    <div className="space-y-5" data-testid="project-snags-warranty-panel">
      {/* KPI Summary Strip */}
      <section
        aria-label={t('kpi.sectionAria')}
        className="grid grid-cols-2 gap-3 lg:grid-cols-4"
        data-testid="snags-warranty-kpi-strip"
      >
        <Card data-testid="snag-kpi-open">
          <CardContent className="space-y-1 p-4">
            <p className="text-xs text-muted-foreground">{t('kpi.openSnagsLabel')}</p>
            <p className="text-2xl font-bold text-foreground tabular-nums">{openSnagCount}</p>
            {snagSummary.slaBreachedCount > 0 && (
              <Badge variant="destructive" className="tabular-nums">
                {t('kpi.slaBreachedBadge', { count: String(snagSummary.slaBreachedCount) })}
              </Badge>
            )}
          </CardContent>
        </Card>

        <Card
          className={cn(snagSummary.openCritical > 0 && 'border-destructive/50')}
          data-testid="snag-kpi-critical"
        >
          <CardContent className="space-y-1 p-4">
            <p className="text-xs text-muted-foreground">{t('kpi.openCriticalLabel')}</p>
            <p
              className={cn(
                'text-2xl font-bold tabular-nums',
                snagSummary.openCritical > 0 ? 'text-destructive' : 'text-foreground',
              )}
            >
              {snagSummary.openCritical}
            </p>
            <p className="text-xs text-muted-foreground">{t('kpi.openCriticalHint')}</p>
          </CardContent>
        </Card>

        <Card data-testid="snag-kpi-portal-defects">
          <CardContent className="space-y-1 p-4">
            <p className="text-xs text-muted-foreground">{t('kpi.portalDefectsLabel')}</p>
            <p className="text-2xl font-bold text-foreground tabular-nums">
              {snagSummary.portalDefectCount}
            </p>
            <p className="text-xs text-muted-foreground">{t('kpi.portalDefectsHint')}</p>
          </CardContent>
        </Card>

        <Card data-testid="snag-kpi-verified">
          <CardContent className="space-y-1 p-4">
            <p className="text-xs text-muted-foreground">{t('kpi.verifiedLabel')}</p>
            <p className="text-2xl font-bold text-foreground tabular-nums">
              {snagSummary.verified}
            </p>
            <p className="text-xs text-muted-foreground tabular-nums">
              {t('kpi.verifiedOutOf', { total: String(snagSummary.total) })}
            </p>
          </CardContent>
        </Card>
      </section>

      {/* Wave 37C Slice 3 Advisor Slot: caller override or default manager-only click-only ProjectWarrantyVyCard */}
      {(advisorSlot !== undefined
        ? advisorSlot
        : effectiveCanManage && activeAdvisorSnag !== null) && (
        <div data-testid="snags-warranty-advisor-slot">
          {advisorSlot !== undefined ? (
            advisorSlot
          ) : activeAdvisorSnag !== null ? (
            <ProjectWarrantyVyCard
              projectId={projectId}
              snagId={activeAdvisorSnag.id}
              snagCode={activeAdvisorSnag.code}
              snagTitle={activeAdvisorSnag.title}
              canManage={effectiveCanManage}
              memberDisplayNames={memberDisplayNames}
              workOrderDispatchBlocked={activeAdvisorSnagWorkOrderBlocked}
              onPrefillWorkOrder={({ snagId: targetSnagId, recommendation }) => {
                const target =
                  allSnags.find((item) => item.id === targetSnagId) ??
                  (selectedSnagSnapshot?.id === targetSnagId ? selectedSnagSnapshot : null);
                if (
                  !target ||
                  (target.linkedWorkOrderId &&
                    !cancelledWorkOrderIds.has(target.linkedWorkOrderId))
                ) {
                  return;
                }
                setDispatchWoTarget({
                  snag: target,
                  initialVendorName: recommendation.vendorName ?? '',
                });
              }}
              onApplied={() => {
                invalidateSnags();
                void qc.invalidateQueries({ queryKey: orpc.projects.changeOrders.key() });
              }}
            />
          ) : null}
        </div>
      )}

      {Boolean(panelError) && <ErrorText>{errorMessage(panelError)}</ErrorText>}

      {/* Section 1: Pre-Handover Snag / Punch List */}
      <Card data-testid="project-snags-section">
        <CardHeader className="space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <CardTitle className="text-base">{t('snags.sectionTitle')}</CardTitle>
              <CardDescription className="text-xs">{t('snags.sectionDesc')}</CardDescription>
            </div>
            {effectiveCanWrite && (
              <Button
                type="button"
                className="min-h-11"
                data-testid="snag-create-btn"
                onClick={() => setSnagDialog({ mode: 'create', snag: null })}
              >
                <ProjectIcon name="plus" className="mr-1.5 size-4" />
                {t('snags.createBtn')}
              </Button>
            )}
          </div>

          {/* Filters */}
          <div className="grid gap-2.5 sm:grid-cols-3" data-testid="snag-filters-bar">
            <div className="space-y-1">
              <Label htmlFor="snag-filter-status" className="text-xs">
                {t('snags.filters.statusLabel')}
              </Label>
              <NativeSelect
                id="snag-filter-status"
                data-testid="snag-filter-status"
                value={statusFilter}
                onChange={(e) => {
                  resetSnagPagination();
                  setStatusFilter(e.target.value as 'all' | ProjectSnagStatus);
                }}
                className="w-full [&>select]:min-h-11"
              >
                <NativeSelectOption value="all">{t('snags.filters.allStatuses')}</NativeSelectOption>
                {PROJECT_SNAG_STATUSES.map((st) => (
                  <NativeSelectOption key={st} value={st}>
                    {t(`snags.status.${st}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor="snag-filter-severity" className="text-xs">
                {t('snags.filters.severityLabel')}
              </Label>
              <NativeSelect
                id="snag-filter-severity"
                data-testid="snag-filter-severity"
                value={severityFilter}
                onChange={(e) => {
                  resetSnagPagination();
                  setSeverityFilter(e.target.value as 'all' | ProjectSnagSeverity);
                }}
                className="w-full [&>select]:min-h-11"
              >
                <NativeSelectOption value="all">{t('snags.filters.allSeverities')}</NativeSelectOption>
                {PROJECT_SNAG_SEVERITIES.map((sev) => (
                  <NativeSelectOption key={sev} value={sev}>
                    {t(`snags.severity.${sev}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="space-y-1">
              <Label htmlFor="snag-filter-origin" className="text-xs">
                {t('snags.filters.originLabel')}
              </Label>
              <NativeSelect
                id="snag-filter-origin"
                data-testid="snag-filter-origin"
                value={originFilter}
                onChange={(e) => {
                  resetSnagPagination();
                  setOriginFilter(e.target.value as 'all' | ProjectSnagOrigin);
                }}
                className="w-full [&>select]:min-h-11"
              >
                <NativeSelectOption value="all">{t('snags.filters.allOrigins')}</NativeSelectOption>
                {PROJECT_SNAG_ORIGINS.map((orig) => (
                  <NativeSelectOption key={orig} value={orig}>
                    {t(`snags.origin.${orig}`)}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>
        </CardHeader>

        <CardContent className="space-y-3">
          {initialSnagsData === undefined && snagsQuery.isPending ? (
            <ListSkeleton rows={3} />
          ) : visibleSnags.length === 0 ? (
            <Empty title={t('snags.emptyTitle')} hint={t('snags.emptyHint')} />
          ) : (
            <div className="space-y-3" data-testid="snag-list">
              {visibleSnags.map((snag) => {
                const isSelected =
                  effectiveSelectedSnagId !== null
                    ? effectiveSelectedSnagId === snag.id
                    : advisorSlot === undefined &&
                      effectiveCanManage &&
                      activeAdvisorSnag?.id === snag.id;
                const warrantyLabel = snag.warrantyId ? warrantyTitleById.get(snag.warrantyId) : null;
                const canDelete = canDeleteSnagItem(
                  snag,
                  effectiveCanWrite,
                  effectiveCanManage,
                  currentUserId,
                );
                const isTransitioning = transitioningSnagId === snag.id;
                const isLinking = linkingSnagId === snag.id;
                return (
                  <article
                    key={snag.id}
                    data-testid={`snag-row-${snag.id}`}
                    tabIndex={canSelectSnag ? 0 : undefined}
                    className={cn(
                      'space-y-2.5 rounded-lg border p-3.5 transition-colors',
                      isSelected ? 'border-primary bg-accent/30' : 'border-border bg-card',
                      canSelectSnag && 'focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring',
                    )}
                    onClick={
                      canSelectSnag
                        ? (e) => {
                            const target = e.target as {
                              closest?: (selector: string) => unknown;
                            } | null;
                            if (
                              target?.closest?.('button,a,input,select,textarea,[role="button"]')
                            ) {
                              return;
                            }
                            handleSelectSnag(snag);
                          }
                        : undefined
                    }
                    onKeyDown={(e) => {
                      if (!canSelectSnag || e.target !== e.currentTarget) return;
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        handleSelectSnag(snag);
                      }
                    }}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="outline" className="font-mono text-xs">
                            {snag.code}
                          </Badge>
                          <h3 className="break-words text-sm font-semibold text-foreground">
                            {snag.title}
                          </h3>
                          <Badge variant={snagSeverityBadgeVariant(snag.severity)}>
                            {t(`snags.severity.${snag.severity}`)}
                          </Badge>
                          <Badge variant={snagStatusBadgeVariant(snag.status)}>
                            {t(`snags.status.${snag.status}`)}
                          </Badge>
                          {snag.origin === 'portal_defect' && (
                            <Badge variant="warning" data-testid={`snag-portal-badge-${snag.id}`}>
                              {t('snags.origin.portal_defect')}
                            </Badge>
                          )}
                          {snag.slaBreached && (
                            <Badge variant="destructive" data-testid={`snag-sla-breach-${snag.id}`}>
                              {t('snags.slaBreachedBadge')}
                            </Badge>
                          )}
                          {snag.coverageVerdict !== 'unassessed' && (
                            <Badge variant={snagCoverageBadgeVariant(snag.coverageVerdict)}>
                              {t(`snags.coverage.${snag.coverageVerdict}`)}
                            </Badge>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                          {snag.location && <span>{t('snags.locationMeta', { location: snag.location })}</span>}
                          {warrantyLabel && <span>{warrantyLabel}</span>}
                          {snag.assigneeName && (
                            <span>{t('snags.assigneeMeta', { name: snag.assigneeName })}</span>
                          )}
                          {snag.dueOn && (
                            <span className="tabular-nums">
                              {t('snags.dueMeta', { date: f.date(snag.dueOn) })}
                            </span>
                          )}
                          {snag.reporterName && (
                            <span>{t('snags.reporterMeta', { name: snag.reporterName })}</span>
                          )}
                        </div>
                      </div>

                      {effectiveCanWrite && (
                        <div className="flex shrink-0 items-center gap-2">
                          <Label htmlFor={`snag-status-select-${snag.id}`} className="sr-only">
                            {t('snags.statusSelectAria', { code: snag.code })}
                          </Label>
                          <NativeSelect
                            id={`snag-status-select-${snag.id}`}
                            data-testid={`snag-status-select-${snag.id}`}
                            aria-label={t('snags.statusSelectAria', { code: snag.code })}
                            value={snag.status}
                            disabled={isTransitioning}
                            onClick={(e) => e.stopPropagation()}
                            onChange={(e) => {
                              const nextStatus = e.target.value as ProjectSnagStatus;
                              if (
                                nextStatus === snag.status ||
                                !canTransitionSnagStatus(nextStatus, effectiveCanManage)
                              ) {
                                return;
                              }
                              transitionSnagMutation.mutate({
                                projectId,
                                snagId: snag.id,
                                status: nextStatus,
                                idempotencyKey: crypto.randomUUID(),
                              });
                            }}
                            className="w-40 [&>select]:min-h-11"
                          >
                            {PROJECT_SNAG_STATUSES.map((st) => {
                              const allowed = canTransitionSnagStatus(st, effectiveCanManage);
                              return (
                                <NativeSelectOption
                                  key={st}
                                  value={st}
                                  disabled={!allowed && st !== snag.status}
                                >
                                  {t(`snags.status.${st}`)}
                                  {!allowed ? ` (${t('snags.managerOnlyShort')})` : ''}
                                </NativeSelectOption>
                              );
                            })}
                          </NativeSelect>
                        </div>
                      )}
                    </div>

                    {snag.description && (
                      <p className="break-words whitespace-pre-line text-sm text-foreground">
                        {snag.description}
                      </p>
                    )}

                    {/* Photo metadata indicators */}
                    {(snag.hasPhoto || snag.hasResolvedPhoto) && (
                      <div className="flex flex-wrap items-center gap-2 text-xs">
                        {snag.hasPhoto && (
                          <span
                            className="inline-flex items-center gap-1.5 rounded-md border border-border bg-muted/30 px-2.5 py-1 text-foreground"
                            data-testid={`snag-before-photo-badge-${snag.id}`}
                          >
                            <ProjectIcon name="paperclip" className="size-3.5 text-muted-foreground" />
                            <span>
                              {t('snags.beforePhotoLabel')}: {snag.photoFilename ?? t('snags.photoAttachedFallback')}
                              {snag.photoSizeBytes
                                ? ` (${formatFileSize(snag.photoSizeBytes, locale)})`
                                : ''}
                            </span>
                          </span>
                        )}
                        {snag.hasResolvedPhoto && (
                          <span
                            className="inline-flex items-center gap-1.5 rounded-md border border-success/40 bg-success/10 px-2.5 py-1 text-foreground"
                            data-testid={`snag-after-photo-badge-${snag.id}`}
                          >
                            <ProjectIcon name="check" className="size-3.5 text-success" />
                            <span>{t('snags.afterPhotoLabel')}</span>
                          </span>
                        )}
                      </div>
                    )}

                    {snag.resolutionNote && (
                      <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs">
                        <span className="font-medium text-muted-foreground">
                          {t('snags.resolutionNoteInline')}:{' '}
                        </span>
                        <span className="text-foreground">{snag.resolutionNote}</span>
                      </div>
                    )}

                    {/* Action Row */}
                    <div
                      className="flex flex-wrap items-center gap-2 pt-1"
                      onClick={(e) => e.stopPropagation()}
                    >
                      {snag.linkedTaskId ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11"
                          data-testid={`snag-open-task-btn-${snag.id}`}
                          onClick={() => onOpenTask?.(snag.linkedTaskId!)}
                        >
                          <ProjectIcon name="link" className="mr-1.5 size-4" />
                          {t('snags.openLinkedTaskBtn')}
                        </Button>
                      ) : effectiveCanWrite ? (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11"
                            loading={isLinking}
                            disabled={isLinking}
                            data-testid={`snag-create-task-btn-${snag.id}`}
                            onClick={() => {
                              quickLinkTaskMutation.mutate({
                                projectId,
                                snagId: snag.id,
                                idempotencyKey: crypto.randomUUID(),
                              });
                            }}
                          >
                            <ProjectIcon name="plus" className="mr-1.5 size-4" />
                            {t('snags.createTaskBtn')}
                          </Button>
                          {tasks.length > 0 && (
                            <Button
                              type="button"
                              size="sm"
                              variant="ghost"
                              className="min-h-11"
                              data-testid={`snag-link-existing-task-btn-${snag.id}`}
                              onClick={() => setLinkTaskTarget(snag)}
                            >
                              <ProjectIcon name="link" className="mr-1.5 size-4" />
                              {t('snags.linkExistingTaskBtn')}
                            </Button>
                          )}
                        </>
                      ) : null}

                      {snag.linkedWorkOrderId && !cancelledWorkOrderIds.has(snag.linkedWorkOrderId) ? (
                        <Badge
                          variant="secondary"
                          className="min-h-8 px-2.5 text-xs"
                          data-testid={`snag-wo-linked-badge-${snag.id}`}
                        >
                          <ProjectIcon name="wrench" className="mr-1.5 size-3.5" />
                          {t('snags.workOrderLinkedBadge')}
                        </Badge>
                      ) : (
                        <>
                          {snag.linkedWorkOrderId && cancelledWorkOrderIds.has(snag.linkedWorkOrderId) && (
                            <Badge
                              variant="outline"
                              className="min-h-8 px-2.5 text-xs"
                              data-testid={`snag-wo-cancelled-badge-${snag.id}`}
                            >
                              {t('snags.workOrderCancelledBadge')}
                            </Badge>
                          )}
                          {effectiveCanManage && (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-11"
                              data-testid={`snag-dispatch-wo-btn-${snag.id}`}
                              onClick={() => setDispatchWoTarget({ snag })}
                            >
                              <ProjectIcon name="wrench" className="mr-1.5 size-4" />
                              {snag.linkedWorkOrderId
                                ? t('snags.redispatchWorkOrderBtn')
                                : t('snags.dispatchWorkOrderBtn')}
                            </Button>
                          )}
                        </>
                      )}

                      {effectiveCanWrite && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="min-h-11"
                          data-testid={`snag-edit-btn-${snag.id}`}
                          onClick={() => setSnagDialog({ mode: 'edit', snag })}
                        >
                          <ProjectIcon name="edit" className="mr-1.5 size-4" />
                          {t('snags.editBtn')}
                        </Button>
                      )}

                      {canDelete && (
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          className="min-h-11 text-destructive hover:text-destructive"
                          data-testid={`snag-delete-btn-${snag.id}`}
                          onClick={() => setDeleteSnagTarget(snag)}
                        >
                          <ProjectIcon name="trash" className="mr-1.5 size-4" />
                          {t('snags.deleteBtn')}
                        </Button>
                      )}
                    </div>
                  </article>
                );
              })}

              {hasMoreSnags && (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2"
                  data-testid="snags-pagination-bar"
                >
                  <p className="text-xs text-muted-foreground tabular-nums">
                    {t('snags.showingCount', { shown: String(allSnags.length), total: String(totalSnags) })}
                  </p>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    loading={loadingMoreSnags}
                    disabled={loadingMoreSnags}
                    data-testid="snags-load-more-btn"
                    onClick={() => void handleLoadMoreSnags()}
                  >
                    {loadingMoreSnags ? t('snags.loadingMoreBtn') : t('snags.loadMoreBtn')}
                  </Button>
                </div>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* Section 2: Warranty Certificates, Retention Holdback & Periodic Maintenance */}
      <Card data-testid="project-warranties-section">
        <CardHeader className="space-y-2">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="space-y-1">
              <CardTitle className="text-base">{t('warranty.sectionTitle')}</CardTitle>
              <CardDescription className="text-xs">{t('warranty.sectionDesc')}</CardDescription>
            </div>
            {effectiveCanManage && (
              <Button
                type="button"
                className="min-h-11"
                data-testid="warranty-create-btn"
                onClick={() => setWarrantyDialog({ mode: 'create', warranty: null })}
              >
                <ProjectIcon name="plus" className="mr-1.5 size-4" />
                {t('warranty.createBtn')}
              </Button>
            )}
          </div>

          {/* Manager-only retention summary banner */}
          {effectiveCanManage &&
            summaryData &&
            summaryData.retentionHeldByCurrency &&
            Object.keys(summaryData.retentionHeldByCurrency).length > 0 && (
              <div
                className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2 text-xs"
                data-testid="warranty-retention-summary-strip"
              >
                <span className="font-medium text-foreground">{t('warranty.retentionHeldSummaryLabel')}:</span>
                {Object.entries(summaryData.retentionHeldByCurrency).map(([currency, amount]) => (
                  <Badge key={currency} variant="warning" className="tabular-nums">
                    {f.money(amount, currency)}
                  </Badge>
                ))}
                {summaryData.nextRetentionDueOn && (
                  <span className="text-muted-foreground tabular-nums">
                    · {t('warranty.nextRetentionDueMeta', { date: f.date(summaryData.nextRetentionDueOn) })}
                  </span>
                )}
              </div>
            )}
        </CardHeader>

        <CardContent className="space-y-3">
          {initialWarrantiesData === undefined && warrantiesQuery.isPending ? (
            <ListSkeleton rows={2} />
          ) : warranties.length === 0 ? (
            <Empty
              title={t('warranty.emptyTitle')}
              hint={effectiveCanManage ? t('warranty.emptyHintManager') : t('warranty.emptyHintViewer')}
            />
          ) : (
            <div className="space-y-3" data-testid="warranty-list">
              {warranties.map((warranty) => {
                const { state: displayState, daysRemaining } = deriveWarrantyDisplayState(warranty);
                const retentionCurrency = warranty.retentionCurrency ?? 'VND';
                const hasRetentionAmount =
                  effectiveCanManage &&
                  warranty.retentionAmount !== null &&
                  money(warranty.retentionAmount).greaterThan(ZERO);
                const canProposeRetentionRelease =
                  hasRetentionAmount &&
                  warranty.status !== 'voided' &&
                  warranty.retentionStatus === 'held';
                const isSpawning = spawningWarrantyId === warranty.id;

                return (
                  <article
                    key={warranty.id}
                    data-testid={`warranty-card-${warranty.id}`}
                    className="space-y-3 rounded-lg border border-border bg-card p-4"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 flex-1 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge variant="outline" className="font-mono text-xs">
                            {warranty.code}
                          </Badge>
                          <h3 className="break-words text-sm font-semibold text-foreground">
                            {warranty.title}
                          </h3>
                          <Badge
                            variant={warrantyStateBadgeVariant(displayState)}
                            data-testid={`warranty-status-badge-${warranty.id}`}
                          >
                            {t(`warranty.displayStatus.${displayState}`)}
                          </Badge>
                          {warranty.openSnagCount > 0 && (
                            <Badge variant="warning" className="tabular-nums">
                              {t('warranty.openSnagsBadge', { count: String(warranty.openSnagCount) })}
                            </Badge>
                          )}
                        </div>

                        <p className="text-xs text-muted-foreground tabular-nums">
                          {f.date(warranty.warrantyStartOn)} - {f.date(warranty.warrantyEndOn)}
                          {daysRemaining !== null &&
                          (displayState === 'active' || displayState === 'expiring_soon')
                            ? ` · ${t('warranty.daysRemaining', { days: String(daysRemaining) })}`
                            : daysRemaining !== null && displayState === 'expired'
                              ? ` · ${t('warranty.daysExpired', { days: String(Math.abs(daysRemaining)) })}`
                              : ''}
                        </p>

                        <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                          <span className="tabular-nums">
                            {t('warranty.slaResponseShort', { hours: String(warranty.slaResponseHours) })}
                          </span>
                          {warranty.slaResolutionHours !== null && (
                            <span className="tabular-nums">
                              · {t('warranty.slaResolutionShort', { hours: String(warranty.slaResolutionHours) })}
                            </span>
                          )}
                          {warranty.maintenanceCadence !== 'none' && (
                            <span>
                              · {t(`warranty.cadence.${warranty.maintenanceCadence}`)}
                              {warranty.maintenanceNextDueOn
                                ? ` (${t('warranty.maintenanceNextDueMeta', {
                                    date: f.date(warranty.maintenanceNextDueOn),
                                  })})`
                                : ''}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11"
                          data-testid={`warranty-qr-btn-${warranty.id}`}
                          onClick={() => setQrStickerWarranty(warranty)}
                        >
                          <ProjectIcon name="file" className="mr-1.5 size-4" />
                          {t('warranty.printQrBtn')}
                        </Button>
                        {effectiveCanManage &&
                          warranty.status !== 'voided' &&
                          warranty.status !== 'closed' && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11"
                            loading={isSpawning}
                            disabled={isSpawning}
                            data-testid={`warranty-spawn-maintenance-btn-${warranty.id}`}
                            onClick={() => {
                              spawnMaintenanceMutation.mutate({
                                projectId,
                                warrantyId: warranty.id,
                                runPlaybook: true,
                                idempotencyKey: crypto.randomUUID(),
                              });
                            }}
                          >
                            <ProjectIcon name="repeat" className="mr-1.5 size-4" />
                            {t('warranty.spawnMaintenanceBtn')}
                          </Button>
                        )}
                        {effectiveCanManage && warranty.status !== 'voided' && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="min-h-11"
                            data-testid={`warranty-edit-btn-${warranty.id}`}
                            onClick={() => setWarrantyDialog({ mode: 'edit', warranty })}
                          >
                            <ProjectIcon name="edit" className="mr-1.5 size-4" />
                            {t('warranty.editBtn')}
                          </Button>
                        )}
                        {effectiveCanManage && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="min-h-11 text-destructive hover:text-destructive"
                            data-testid={`warranty-delete-btn-${warranty.id}`}
                            onClick={() => setDeleteWarrantyTarget(warranty)}
                          >
                            <ProjectIcon name="trash" className="mr-1.5 size-4" />
                            {t('warranty.deleteBtn')}
                          </Button>
                        )}
                      </div>
                    </div>

                    {warranty.scopeMd && (
                      <div className="rounded-md border border-border/70 bg-muted/20 p-3 text-sm">
                        <SafeRoadmapMarkdown markdown={warranty.scopeMd} />
                      </div>
                    )}

                    {/* Manager-only Retention Holdback box */}
                    {effectiveCanManage && warranty.retentionAmount !== null && (
                      <div
                        className="space-y-2.5 rounded-lg border border-border bg-muted/25 p-3"
                        data-testid={`warranty-retention-box-${warranty.id}`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2 text-xs">
                            <span className="font-semibold text-foreground">
                              {t('warranty.retentionSectionLabel')}:
                            </span>
                            <span
                              className="font-mono text-sm font-bold text-foreground tabular-nums"
                              data-testid={`warranty-retention-amount-${warranty.id}`}
                            >
                              {f.money(warranty.retentionAmount, retentionCurrency)}
                            </span>
                            {warranty.retentionStatus && (
                              <Badge
                                variant={retentionStatusBadgeVariant(warranty.retentionStatus)}
                                data-testid={`warranty-retention-status-${warranty.id}`}
                              >
                                {t(`warranty.retentionStatus.${warranty.retentionStatus}`)}
                              </Badge>
                            )}
                            {warranty.retentionReleaseDueOn && (
                              <span className="text-muted-foreground tabular-nums">
                                · {t('warranty.retentionDueInline', { date: f.date(warranty.retentionReleaseDueOn) })}
                              </span>
                            )}
                          </div>

                          <div className="flex flex-wrap items-center gap-2">
                            {canProposeRetentionRelease && (
                              <Button
                                type="button"
                                size="sm"
                                className="min-h-11"
                                data-testid={`warranty-request-release-btn-${warranty.id}`}
                                onClick={() => setRetentionReleaseTarget(warranty)}
                              >
                                <ProjectIcon name="check" className="mr-1.5 size-4" />
                                {t('warranty.requestRetentionReleaseBtn')}
                              </Button>
                            )}
                            {warranty.retentionFinanceProposalId && slug && (
                              <Link
                                to="/$slug/inbox/$id"
                                params={{ slug, id: warranty.retentionFinanceProposalId }}
                                className={buttonVariants({
                                  size: 'sm',
                                  variant: 'outline',
                                  className: 'min-h-11',
                                })}
                                data-testid={`warranty-open-approval-link-${warranty.id}`}
                              >
                                {t('warranty.openApprovalQueueLink')}
                              </Link>
                            )}
                            {hasRetentionAmount &&
                              warranty.status !== 'voided' &&
                              warranty.retentionStatus !== 'forfeited' && (
                              <Button
                                type="button"
                                size="sm"
                                variant="outline"
                                className="min-h-11"
                                data-testid={`warranty-mark-retention-btn-${warranty.id}`}
                                onClick={() => setMarkRetentionTarget(warranty)}
                              >
                                {t('warranty.markRetentionBtn')}
                              </Button>
                            )}
                          </div>
                        </div>

                        {warranty.note && (
                          <p className="text-xs text-muted-foreground">
                            {t('warranty.internalNoteInline')}: {warranty.note}
                          </p>
                        )}
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}

          {!effectiveCanManage && !isArchived && (
            <Alert data-testid="warranty-manager-gate-notice">
              <AlertDescription className="text-xs">{t('warranty.managerOnlyNotice')}</AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>

      {/* Lazy-mounted dialogs */}
      {snagDialog !== null && (
        <SnagFormDialog
          projectId={projectId}
          mode={snagDialog.mode}
          initialSnag={snagDialog.snag}
          warranties={warranties}
          members={members}
          canManage={effectiveCanManage}
          onClose={() => setSnagDialog(null)}
          onSuccess={() => {
            setSnagDialog(null);
            invalidateSnags();
          }}
        />
      )}

      {linkTaskTarget !== null && (
        <SnagLinkExistingTaskDialog
          projectId={projectId}
          snag={linkTaskTarget}
          tasks={tasks}
          onClose={() => setLinkTaskTarget(null)}
          onSuccess={() => {
            setLinkTaskTarget(null);
            invalidateSnags();
            void qc.invalidateQueries({ queryKey: orpc.projects.board.key() });
          }}
        />
      )}

      {dispatchWoTarget !== null && (
        <SnagDispatchWorkOrderDialog
          key={`${dispatchWoTarget.snag.id}:${dispatchWoTarget.initialVendorName ?? ''}`}
          projectId={projectId}
          projectCurrency={projectCurrency}
          snag={dispatchWoTarget.snag}
          initialVendorName={dispatchWoTarget.initialVendorName}
          onClose={() => setDispatchWoTarget(null)}
          onSuccess={() => {
            setDispatchWoTarget(null);
            invalidateSnags();
            void qc.invalidateQueries({ queryKey: orpc.projects.workOrders.key() });
          }}
        />
      )}

      {deleteSnagTarget !== null && (
        <ConfirmDialog
          open={true}
          onOpenChange={(open) => !open && setDeleteSnagTarget(null)}
          title={t('snags.deleteConfirmTitle', { code: deleteSnagTarget.code })}
          description={t('snags.deleteConfirmBody', { title: deleteSnagTarget.title })}
          confirm={t('snags.deleteBtn')}
          destructive
          onConfirm={() => {
            deleteSnagMutation.mutate({
              projectId,
              snagId: deleteSnagTarget.id,
              idempotencyKey: crypto.randomUUID(),
            });
          }}
        />
      )}

      {warrantyDialog !== null && (
        <WarrantyFormDialog
          projectId={projectId}
          projectCurrency={projectCurrency}
          mode={warrantyDialog.mode}
          initialWarranty={warrantyDialog.warranty}
          onClose={() => setWarrantyDialog(null)}
          onSuccess={() => {
            setWarrantyDialog(null);
            invalidateWarranties();
          }}
        />
      )}

      {deleteWarrantyTarget !== null && (
        <ConfirmDialog
          open={true}
          onOpenChange={(open) => !open && setDeleteWarrantyTarget(null)}
          title={t('warranty.deleteConfirmTitle', { code: deleteWarrantyTarget.code })}
          description={t('warranty.deleteConfirmBody', { title: deleteWarrantyTarget.title })}
          confirm={t('warranty.deleteBtn')}
          destructive
          onConfirm={() => {
            deleteWarrantyMutation.mutate({
              projectId,
              warrantyId: deleteWarrantyTarget.id,
              idempotencyKey: crypto.randomUUID(),
            });
          }}
        />
      )}

      {retentionReleaseTarget !== null && (
        <RetentionReleaseDialog
          projectId={projectId}
          warranty={retentionReleaseTarget}
          onClose={() => setRetentionReleaseTarget(null)}
          onSuccess={() => {
            setRetentionReleaseTarget(null);
            invalidateWarranties();
          }}
        />
      )}

      {markRetentionTarget !== null && (
        <MarkRetentionStatusDialog
          projectId={projectId}
          warranty={markRetentionTarget}
          onClose={() => setMarkRetentionTarget(null)}
          onSuccess={() => {
            setMarkRetentionTarget(null);
            invalidateWarranties();
          }}
        />
      )}

      {qrStickerWarranty !== null && (
        <ProjectWarrantyQrStickerDialog
          open={true}
          onOpenChange={(open) => !open && setQrStickerWarranty(null)}
          projectName={projectName}
          warranty={qrStickerWarranty}
          portalLinks={portalLinks}
          portalLinksLoading={initialPortalLinks === undefined && portalLinksQuery.isPending}
          portalLinksError={initialPortalLinks === undefined && Boolean(portalLinksQuery.error)}
          onOpenPortalTab={onOpenPortalTab}
        />
      )}
    </div>
  );
}
