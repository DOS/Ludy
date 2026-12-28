// SPDX-License-Identifier: AGPL-3.0-only
// Reusable eSign templates screen (/$slug/sign/templates): upload PDF templates,
// configure Signer/Approver/CC roles and normalized fields, manage direct signing links,
// and instantiate envelopes in one click (#3526).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { cn } from '@ludy/ui/lib/utils';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Tabs, TabsList, TabsTrigger } from '@ludy/ui/components/tabs';
import { Textarea } from '@ludy/ui/components/textarea';
import { ConfirmDialog } from '../components/confirm-dialog.tsx';
import { AiActionButton } from '../components/ai-action-button.tsx';
import { CURRENCY_MINOR_UNITS, type SignDirectIntakeField } from '@ludy/kernel-contract';
import { DirectIntakeEditor } from '../components/sign/direct-intake-editor.tsx';
import { ClauseLibraryPanel } from '../components/sign/clause-library-panel.tsx';
import { SignTemplateTidyPanel } from '../components/sign/sign-template-tidy-panel.tsx';
import { signTemplateChangeQueryKeys } from '../lib/sign-template-tidy.ts';
import { ContractDrafterDialog } from '../components/sign/contract-drafter-dialog.tsx';
import {
  SignQuoteTableEditor,
  createEmptyQuoteRow,
  hasQuoteTableMergeVariables,
} from '../components/sign/sign-quote-table-editor.tsx';
import { SignBundleStarterGallery } from '../components/sign/sign-bundle-starter-gallery.tsx';
import { SignExternalCatalogImportDialog } from '../components/sign/sign-external-catalog-import-dialog.tsx';
import { SignStarterGallery } from '../components/sign/sign-starter-gallery.tsx';
import { SignStarterTemplatesDialog } from '../components/sign/sign-starter-templates-dialog.tsx';
import {
  DocxConversionNotice,
  DocxWarningsAlert,
  inspectSelectedSignUploadFile,
  type DocxConversionStatus,
} from '../components/sign/docx-conversion-notice.tsx';
import { FieldOptionsAndAttachmentEditor } from '../components/sign/field-options-editor.tsx';
import { FieldValidationEditor } from '../components/sign/field-validation-editor.tsx';
import { FieldLogicEditor } from '../components/sign/field-logic-editor.tsx';
import { FieldOverlayLayer, PricingTableConfigEditor } from '../components/sign/field-placer.tsx';
import { SignTemplateStudioAdapter } from '../components/sign/sign-template-studio-adapter.tsx';
import type {
  SignFieldCondition,
  SignFieldFormula,
  SignIntakeCheckResult,
  SignPricingTableConfig,
  SignQuoteTableRowInput,
  SignTemplateSuggestedField,
} from '@ludy/kernel-contract';
import { PdfCanvasViewer } from '../components/sign/pdf-canvas-viewer.tsx';
import { GoogleDriveImportButton } from '../components/sign/google-drive-import-button.tsx';
import { SignPacketTabs } from '../components/sign/sign-packet-tabs.tsx';
import { SignStandeeKitDialog } from '../components/sign/sign-standee-kit-dialog.tsx';
import { QrStandeePosterModal } from '../components/sign/qr-standee-poster-modal.tsx';
import {
  DuplicateTemplateDialog,
  type DuplicateTemplateSourceInfo,
} from '../components/sign/duplicate-template-dialog.tsx';
import { TemplateQuickPreviewModal } from '../components/sign/template-quick-preview-modal.tsx';
import { SignSignerDryRunDialog } from '../components/sign/sign-signer-dry-run-dialog.tsx';
import { nextFiltersAfterTemplateDuplicate } from '../lib/sign-duplicate-template.ts';
import { SignFieldResponsesDrawer } from '../components/sign/sign-field-responses-drawer.tsx';
import type {
  DryRunDocumentInput,
  DryRunFieldInput,
  DryRunRoleInput,
} from '../lib/sign-signer-dry-run.ts';
import { SignTemplatePacketManager } from '../components/sign/sign-template-packet-manager.tsx';
import { SignRecentTemplatesStrip } from '../components/sign/sign-recent-templates-strip.tsx';
import { SignTemplateFilterBar } from '../components/sign/sign-template-filter-bar.tsx';
import { TemplateLibraryInsightsStrip } from '../components/sign/template-library-insights-strip.tsx';
import {
  SignTemplateHealthBadge,
  SignTemplateHealthCallout,
  SignTemplateHealthEmptyState,
  SignTemplateNeedsReviewFilterChip,
} from '../components/sign/SignTemplateHealthBadge.tsx';
import { SenderSharedSummaryEditor } from '../components/sign/shared-summary-card.tsx';
import { SignTemplateVariablePreviewCard } from '../components/sign/SignTemplateVariablePreviewCard.tsx';
import { TemplateApproversCard } from '../components/sign/template-approvers-card.tsx';
import { Empty, ErrorText, ListSkeleton, PageCanvas, PageHeader } from '../components/ui.tsx';
import { errorMessage, getCurrentOrg, orpc, queryClient } from '../lib/api.ts';
import {
  SIGN_UPLOAD_ACCEPT,
  convertSignDocx,
  downloadSignPdfBytes,
  isSignDocxFile,
  signApi,
  uploadSignPdf,
  useSetTemplateApproversMutation,
  type SignApprovalMode,
  type SignDocxConvertCompletedResult,
  type SignDriveImportCompletedResult,
  type SignDocxToPdfWarning,
  type SignProposedField,
  type SignSharedSummary,
  type SignSignerRecord,
  type SignStarterTemplateKind,
  type SignTemplateDetail,
  type SignTemplateDocumentSummary,
  type SignTemplateFieldRecord,
  type SignTemplateRoleRecord,
  type SignTemplateStatus,
  type SignTemplateSummary,
} from '../lib/sign-api.ts';
import {
  SIGN_DELIVERY_MODES,
  SIGN_FIELD_TYPES,
  SIGN_ROUTING_MODES,
  SIGN_SIGNER_ROLES,
  autoFieldKeyFromLabel,
  clampFieldBox,
  createDefaultPricingTableConfig,
  isChoiceFieldType,
  isPricingTableFieldType,
  normalizeChoiceOptions,
  nudgeFieldBox,
  planDetectedTagsForTemplateRoles,
  planInitialAllPrecedingPages,
  planInitialsForAllSigners,
  SIGN_ATTACHMENT_CHECKLIST_PACKS,
  planAttachmentChecklistPack,
  type SignAttachmentChecklistPackKey,
  resizeFieldBox,
  signerChipStyle,
  type DraftFieldPlacement,
  type InitialAllPosition,
  type InitialPageScope,
  type NormalizedBox,
  type SignDeliveryMode,
  type SignFieldType,
  type SignRoutingMode,
  type SignSignerRole,
} from '../lib/sign-fields.ts';
import {
  canRedoFieldHistory,
  canUndoFieldHistory,
  commitDraggedFieldHistory,
  createFieldHistory,
  cloneFieldPlacement,
  hasStudioQueryParam,
  pushFieldHistory,
  redoFieldHistory,
  undoFieldHistory,
  type FieldHistoryState,
} from '../lib/sign-prepare-studio.ts';
import {
  buildTemplateFieldDraft,
  buildTemplateFieldsFromVySuggestions,
  canOpenTemplateStudio,
  clearTemplateDocInitials,
} from '../lib/sign-template-studio.ts';
import { buildDirectSigningUrl, buildPublicHubUrl, buildSigningUrl, copyTextToClipboard } from '../lib/sign-hash.ts';
import { evaluateBulkTemplateEligibility } from '../lib/sign-bulk-csv.ts';
import { shouldDropDeepLinkedTemplate, signTemplatesSearchAfterDrop } from '../lib/sign-templates-search.ts';
import {
  computeTemplateFilterCounts,
  filterAndSortTemplates,
  selectRecentTemplates,
  suggestTemplateQuickMatch,
  type TemplateQuickFilter,
  type TemplateSortMode,
} from '../lib/sign-template-filter.ts';
import {
  evaluateTemplateHealth,
  filterTemplatesNeedingReview,
  shouldPollTemplateList,
  summarizeLibraryHealth,
} from '../features/sign/template-health.ts';
import {
  analyzeTemplateLibraryInsights,
  filterTemplatesByInsight,
  type TemplateInsightsFilter,
} from '../features/sign/template-library-insights.ts';
import { toast } from '../lib/toast.ts';

type TemplateFilterTab = 'all' | 'active' | 'draft' | 'archived';

const TEMPLATE_BADGE_VARIANT = {
  draft: 'secondary',
  active: 'success',
  archived: 'outline',
} as const;

interface EditableTemplateRole {
  localId: string;
  id?: string;
  roleKey: string;
  signerRole: SignSignerRole;
  roleLabel: string;
  routingOrder: number;
  deliveryMode: SignDeliveryMode;
  requireEmailOtp: boolean;
  fixedUserId?: string | null | undefined;
}

interface RecipientDraft {
  name: string;
  email: string;
  phone: string;
  deliveryMode: SignDeliveryMode;
}

function toEditableRoles(roles: readonly SignTemplateRoleRecord[]): EditableTemplateRole[] {
  return roles.map((r) => ({
    localId: r.id,
    id: r.id,
    roleKey: r.roleKey,
    signerRole: r.signerRole,
    roleLabel: r.roleLabel,
    routingOrder: r.routingOrder,
    deliveryMode: r.deliveryMode,
    requireEmailOtp: r.requireEmailOtp,
    fixedUserId: r.fixedUserId ?? null,
  }));
}

function toDraftFields(fields: readonly SignTemplateFieldRecord[]): DraftFieldPlacement[] {
  return fields.map((f) => ({
    localId: f.id,
    docIndex: f.docIndex ?? 1,
    signerId: f.templateRoleId,
    fieldType: f.fieldType,
    pageNumber: f.pageNumber,
    xNorm: f.xNorm,
    yNorm: f.yNorm,
    wNorm: f.wNorm,
    hNorm: f.hNorm,
    label: f.label,
    required: f.required,
    proposedByAi: false,
    fontSizePt: f.fontSizePt,
    options: Array.isArray(f.options) ? [...f.options] : (f.options ?? null),
    fieldKey: f.fieldKey ?? null,
    condition: f.condition ?? null,
    formula: f.formula ?? null,
    validation: f.validation ?? null,
  }));
}

function toTemplateFieldsSetPayload(fields: readonly DraftFieldPlacement[]) {
  return fields.map((f) => ({
    templateRoleId: f.signerId,
    docIndex: f.docIndex ?? 1,
    fieldType: f.fieldType,
    pageNumber: f.pageNumber,
    xNorm: f.xNorm,
    yNorm: f.yNorm,
    wNorm: f.wNorm,
    hNorm: f.hNorm,
    label: f.label,
    required: f.required,
    fontSizePt: f.fontSizePt ?? null,
    options: isChoiceFieldType(f.fieldType)
      ? normalizeChoiceOptions(Array.isArray(f.options) ? f.options : null)
      : isPricingTableFieldType(f.fieldType)
        ? f.options && !Array.isArray(f.options)
          ? f.options
          : createDefaultPricingTableConfig()
        : null,
    fieldKey: f.fieldKey?.trim() ? f.fieldKey.trim() : null,
    condition: f.condition ?? null,
    formula: f.fieldType === 'formula' ? (f.formula ?? { expression: '0', decimals: 0, currency: 'VND' }) : null,
    validation: f.fieldType === 'text' ? (f.validation ?? null) : null,
  }));
}

function toOverlaySigners(roles: readonly SignTemplateRoleRecord[]): SignSignerRecord[] {
  return roles.map((r) => ({
    id: r.id,
    roleKey: r.roleKey,
    routingOrder: r.routingOrder,
    signerRole: r.signerRole,
    roleLabel: r.roleLabel,
    name: r.roleLabel,
    email: null,
    phone: null,
    deliveryMode: r.deliveryMode,
    requireEmailOtp: r.requireEmailOtp,
    status: 'waiting',
    tokenLastRemindedAt: null,
    viewedAt: null,
    signedAt: null,
    declinedAt: null,
    declineReason: null,
    otpVerifiedAt: null,
    signatureKind: null,
    consentAcceptedAt: null,
    createdAt: '',
    updatedAt: '',
  }));
}

function nextRoleKey(existing: readonly EditableTemplateRole[]): string {
  const used = new Set(existing.map((r) => r.roleKey));
  for (let i = 1; i <= 100; i += 1) {
    const candidate = `r${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `r${Date.now()}`;
}

export function canAutoSendTemplate(detail: SignTemplateDetail): boolean {
  const { template, documents, roles, fields, approvers } = detail;
  if ((approvers?.length ?? 0) > 0) return false;
  if ((template.mergeVariables?.length ?? 0) > 0) return false;
  if (template.inspectStatus !== 'passed' || template.pageCount === null) return false;
  if (documents && documents.some((d) => d.inspectStatus !== 'passed' || d.pageCount === null)) {
    return false;
  }
  const nonCc = roles.filter((r) => r.signerRole !== 'cc');
  if (nonCc.length === 0) return false;
  if (
    fields.some(
      (f) =>
        isChoiceFieldType(f.fieldType) &&
        normalizeChoiceOptions(Array.isArray(f.options) ? f.options : null).length === 0,
    )
  ) {
    return false;
  }
  const sigRoles = new Set(
    fields.filter((f) => f.fieldType === 'signature' || f.fieldType === 'stamp').map((f) => f.templateRoleId),
  );
  return nonCc.every((r) => r.signerRole !== 'signer' || sigRoles.has(r.id));
}

/** Returns the detail polling interval (ms) while the template or any child bundle document is still inspecting. */
export function shouldPollTemplateDetail(data: SignTemplateDetail | null | undefined): 2000 | false {
  if (!data) return false;
  if (data.template.inspectStatus === 'pending') return 2000;
  if (data.documents?.some((d) => d.inspectStatus === 'pending')) return 2000;
  return false;
}

export function nextFiltersAfterTemplateCreate(currentTab: TemplateFilterTab): {
  tab: TemplateFilterTab;
  searchQuery: string;
} {
  return {
    tab: currentTab !== 'all' && currentTab !== 'draft' ? 'all' : currentTab,
    searchQuery: '',
  };
}

export function shouldApplySavedDraftRevision(params: {
  loadedTemplateId: string | null;
  savedTemplateId: string;
  currentRevision: number;
  submittedRevision: number;
}): boolean {
  return (
    params.loadedTemplateId === params.savedTemplateId &&
    params.currentRevision === params.submittedRevision
  );
}

export function createTemplateDraftRevisionTracker() {
  const rolesRevByTemplate = new Map<string, number>();
  const fieldsRevByTemplate = new Map<string, number>();
  let loaded: {
    id: string;
    version: number;
    syncedRolesRev: number;
    syncedFieldsRev: number;
  } | null = null;

  const rolesRev = (templateId: string) => rolesRevByTemplate.get(templateId) ?? 0;
  const fieldsRev = (templateId: string) => fieldsRevByTemplate.get(templateId) ?? 0;

  return {
    getLoadedTemplateId: () => loaded?.id ?? null,
    getRolesRevision: rolesRev,
    getFieldsRevision: fieldsRev,
    clearLoaded() {
      loaded = null;
    },
    onDetailEffect(templateId: string, version: number): {
      kind: 'none' | 'switched' | 'refreshed';
      syncRoles: boolean;
      syncFields: boolean;
    } {
      if (!loaded || loaded.id !== templateId) {
        const rRev = rolesRev(templateId);
        const fRev = fieldsRev(templateId);
        loaded = {
          id: templateId,
          version,
          syncedRolesRev: rRev,
          syncedFieldsRev: fRev,
        };
        return { kind: 'switched', syncRoles: true, syncFields: true };
      }
      if (loaded.version !== version) {
        const rRev = rolesRev(templateId);
        const fRev = fieldsRev(templateId);
        const syncRoles = rRev === loaded.syncedRolesRev;
        const syncFields = fRev === loaded.syncedFieldsRev;
        loaded = {
          id: templateId,
          version,
          syncedRolesRev: syncRoles ? rRev : loaded.syncedRolesRev,
          syncedFieldsRev: syncFields ? fRev : loaded.syncedFieldsRev,
        };
        return { kind: 'refreshed', syncRoles, syncFields };
      }
      return { kind: 'none', syncRoles: false, syncFields: false };
    },
    markRolesEdited(templateId?: string | null): number {
      const id = templateId ?? loaded?.id ?? null;
      if (!id) return 0;
      const next = rolesRev(id) + 1;
      rolesRevByTemplate.set(id, next);
      return next;
    },
    markFieldsEdited(templateId?: string | null): number {
      const id = templateId ?? loaded?.id ?? null;
      if (!id) return 0;
      const next = fieldsRev(id) + 1;
      fieldsRevByTemplate.set(id, next);
      return next;
    },
    hasDirtyRoles(templateId: string): boolean {
      return loaded?.id === templateId && rolesRev(templateId) !== loaded.syncedRolesRev;
    },
    hasDirtyFields(templateId: string): boolean {
      return loaded?.id === templateId && fieldsRev(templateId) !== loaded.syncedFieldsRev;
    },
    markFieldsSavedClean(savedTemplateId: string, submittedRevision: number): void {
      if (loaded?.id === savedTemplateId && fieldsRev(savedTemplateId) === submittedRevision) {
        loaded.syncedFieldsRev = submittedRevision;
      }
    },
    acceptSavedRoles(savedTemplateId: string, submittedRevision: number, savedVersion?: number): boolean {
      const cur = rolesRev(savedTemplateId);
      const ok = shouldApplySavedDraftRevision({
        loadedTemplateId: loaded?.id ?? null,
        savedTemplateId,
        currentRevision: cur,
        submittedRevision,
      });
      if (ok && loaded) {
        loaded.syncedRolesRev = cur;
        if (savedVersion !== undefined) {
          loaded.version = savedVersion;
        }
      }
      return ok;
    },
    acceptSavedFields(savedTemplateId: string, submittedRevision: number, savedVersion?: number): boolean {
      const cur = fieldsRev(savedTemplateId);
      const ok = shouldApplySavedDraftRevision({
        loadedTemplateId: loaded?.id ?? null,
        savedTemplateId,
        currentRevision: cur,
        submittedRevision,
      });
      if (ok && loaded) {
        loaded.syncedFieldsRev = cur;
        if (savedVersion !== undefined) {
          loaded.version = savedVersion;
        }
      }
      return ok;
    },
  };
}

export async function completeTemplateInstantiate(deps: {
  res: { envelopeId: string; links: Array<{ signerId: string; token: string }> };
  capturedSlug: string | undefined;
  isMounted?: () => boolean;
  getActiveOrg?: () => string | null | undefined;
  getCurrentSlug: () => string | undefined;
  invalidateEnvelopes: () => Promise<unknown>;
  getEnvelope: (envelopeId: string) => Promise<{
    signers: Array<{ id: string; name: string; roleLabel: string | null }>;
  } | null>;
  onCompletedLinks: (completed: {
    envelopeId: string;
    links: Array<{ signerId: string; token: string; signerName: string | null; roleLabel: string | null }>;
  }) => void;
  onCloseDialog: () => void;
  navigateToEnvelope: (slug: string, envelopeId: string) => Promise<unknown>;
}): Promise<'stale' | 'links' | 'navigated' | 'closed'> {
  const isSameContext = () => {
    if (deps.isMounted && !deps.isMounted()) return false;
    if ((deps.getCurrentSlug() ?? '') !== (deps.capturedSlug ?? '')) return false;
    const liveOrg = deps.getActiveOrg ? deps.getActiveOrg() : undefined;
    if (liveOrg !== null && liveOrg !== undefined && deps.capturedSlug && liveOrg !== deps.capturedSlug) {
      return false;
    }
    return true;
  };
  if (!isSameContext()) return 'stale';
  await deps.invalidateEnvelopes();
  if (!isSameContext()) return 'stale';
  if (deps.res.links.length > 0) {
    const envDetail = await deps.getEnvelope(deps.res.envelopeId).catch(() => null);
    if (!isSameContext()) return 'stale';
    const signersById = new Map((envDetail?.signers ?? []).map((s) => [s.id, s]));
    deps.onCompletedLinks({
      envelopeId: deps.res.envelopeId,
      links: deps.res.links.map((item) => {
        const signer = signersById.get(item.signerId);
        return {
          signerId: item.signerId,
          token: item.token,
          signerName: signer?.name ?? null,
          roleLabel: signer?.roleLabel ?? null,
        };
      }),
    });
    return 'links';
  }
  deps.onCloseDialog();
  if (deps.capturedSlug && isSameContext()) {
    await deps.navigateToEnvelope(deps.capturedSlug, deps.res.envelopeId);
    return 'navigated';
  }
  return 'closed';
}

export function TemplateRolesCard({
  roles,
  editable,
  saving,
  members,
  currentUserId,
  onApplyTwoWayPreset,
  onChangeRoles,
  onSaveRoles,
}: {
  roles: readonly EditableTemplateRole[];
  editable: boolean;
  saving: boolean;
  members?: ReadonlyArray<{ userId: string; displayName: string | null; email: string; role: string }>;
  currentUserId?: string | null;
  onApplyTwoWayPreset?: (() => void) | undefined;
  onChangeRoles: (next: EditableTemplateRole[]) => void;
  onSaveRoles: () => void;
}) {
  const t = useTranslations('sign.templates');
  const tSign = useTranslations('sign');
  const controlsDisabled = !editable || saving;
  const assignableMembers = useMemo(
    () => (members ?? []).filter((m) => m.role === 'owner' || m.role === 'admin' || m.role === 'member'),
    [members],
  );

  const updateRole = (idx: number, patch: Partial<EditableTemplateRole>) => {
    if (controlsDisabled) return;
    onChangeRoles(
      roles.map((r, i) => {
        if (i !== idx) return r;
        const next = { ...r, ...patch };
        if (next.signerRole === 'cc') {
          next.requireEmailOtp = false;
          next.fixedUserId = null;
        }
        return next;
      }),
    );
  };

  const addRole = () => {
    if (controlsDisabled) return;
    const roleKey = nextRoleKey(roles);
    onChangeRoles([
      ...roles,
      {
        localId: `new-${crypto.randomUUID()}`,
        roleKey,
        signerRole: 'signer',
        roleLabel: `${t('roleTypeSigner')} ${roles.length + 1}`,
        routingOrder: roles.length + 1,
        deliveryMode: 'link',
        requireEmailOtp: false,
        fixedUserId: null,
      },
    ]);
  };

  return (
    <Card>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-3">
        <CardTitle className="text-base">{t('rolesSectionTitle', { count: String(roles.length) })}</CardTitle>
        {editable ? (
          <div className="flex flex-wrap gap-2">
            {currentUserId && onApplyTwoWayPreset ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving}
                onClick={onApplyTwoWayPreset}
                data-testid="sign-tpl-two-way-preset-btn"
              >
                {t('twoWayPresetButton')}
              </Button>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving}
              onClick={addRole}
              data-testid="sign-tpl-add-role-btn"
            >
              {t('addRoleButton')}
            </Button>
            <Button
              type="button"
              size="sm"
              loading={saving}
              onClick={onSaveRoles}
              data-testid="sign-tpl-save-roles-btn"
            >
              {t('saveRolesButton')}
            </Button>
          </div>
        ) : null}
      </CardHeader>
      <CardContent className="space-y-3">
        {roles.map((role, idx) => {
          const style = signerChipStyle(idx);
          const keyId = `sign-tpl-role-key-${idx}`;
          const labelId = `sign-tpl-role-label-${idx}`;
          const typeId = `sign-tpl-role-type-${idx}`;
          const orderId = `sign-tpl-role-order-${idx}`;
          const deliveryId = `sign-tpl-role-delivery-${idx}`;
          const otpId = `sign-tpl-role-otp-${idx}`;
          return (
            <div key={role.localId} className="space-y-2 rounded-md border border-border bg-card p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className={`inline-block size-2.5 rounded-full ${style.dot}`} aria-hidden="true" />
                  <Badge variant="secondary">{tSign(`signer.roles.${role.signerRole}`)}</Badge>
                </div>
                {editable ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={saving}
                    onClick={() => onChangeRoles(roles.filter((_, i) => i !== idx))}
                    aria-label={`${t('removeRoleButton')} ${role.roleLabel || role.roleKey}`}
                  >
                    {t('removeRoleButton')}
                  </Button>
                ) : null}
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-4">
                <div className="space-y-1">
                  <Label htmlFor={keyId}>{t('roleKeyLabel')}</Label>
                  <Input
                    id={keyId}
                    value={role.roleKey}
                    disabled={controlsDisabled}
                    onChange={(e) => updateRole(idx, { roleKey: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, '') })}
                  />
                </div>
                <div className="space-y-1 sm:col-span-1 lg:col-span-2">
                  <Label htmlFor={labelId}>{t('roleLabelInput')}</Label>
                  <Input
                    id={labelId}
                    value={role.roleLabel}
                    disabled={controlsDisabled}
                    onChange={(e) => updateRole(idx, { roleLabel: e.target.value })}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={orderId}>{t('routingOrderLabel')}</Label>
                  <Input
                    id={orderId}
                    type="number"
                    min={1}
                    max={100}
                    disabled={controlsDisabled}
                    value={role.routingOrder}
                    onChange={(e) => updateRole(idx, { routingOrder: Math.max(1, Math.min(100, Number(e.target.value) || 1)) })}
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <div className="space-y-1">
                  <Label htmlFor={typeId}>{t('roleTypeLabel')}</Label>
                  <NativeSelect
                    id={typeId}
                    disabled={controlsDisabled}
                    value={role.signerRole}
                    onChange={(e) => updateRole(idx, { signerRole: e.target.value as SignSignerRole })}
                  >
                    {SIGN_SIGNER_ROLES.map((sr) => (
                      <NativeSelectOption key={sr} value={sr}>
                        {sr === 'signer' ? t('roleTypeSigner') : sr === 'approver' ? t('roleTypeApprover') : t('roleTypeCc')}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor={deliveryId}>{t('recipientDeliveryLabel', { role: role.roleLabel || role.roleKey })}</Label>
                  <NativeSelect
                    id={deliveryId}
                    disabled={controlsDisabled}
                    value={role.deliveryMode}
                    onChange={(e) => updateRole(idx, { deliveryMode: e.target.value as SignDeliveryMode })}
                  >
                    {SIGN_DELIVERY_MODES.map((dm) => (
                      <NativeSelectOption key={dm} value={dm}>
                        {dm === 'link' ? t('deliveryLink') : t('deliveryEmail')}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              </div>

              {role.signerRole !== 'cc' ? (
                <div className="space-y-1">
                  <Label htmlFor={`sign-tpl-role-fixed-user-${idx}`}>{t('roleAssigneeLabel')}</Label>
                  <NativeSelect
                    id={`sign-tpl-role-fixed-user-${idx}`}
                    disabled={controlsDisabled}
                    value={role.fixedUserId ?? ''}
                    onChange={(e) => updateRole(idx, { fixedUserId: e.target.value || null })}
                    data-testid={`sign-tpl-role-fixed-user-${idx}`}
                  >
                    <NativeSelectOption value="">{t('roleAssigneeExternal')}</NativeSelectOption>
                    {assignableMembers.map((m) => (
                      <NativeSelectOption key={m.userId} value={m.userId}>
                        {m.displayName ? `${m.displayName} (${m.email})` : m.email}
                      </NativeSelectOption>
                    ))}
                    {role.fixedUserId && !assignableMembers.some((m) => m.userId === role.fixedUserId) ? (
                      <NativeSelectOption value={role.fixedUserId}>{role.fixedUserId}</NativeSelectOption>
                    ) : null}
                  </NativeSelect>
                </div>
              ) : null}

              <div className="flex items-center gap-2 pt-1">
                <Checkbox
                  id={otpId}
                  disabled={controlsDisabled || role.signerRole === 'cc'}
                  checked={role.signerRole === 'cc' ? false : role.requireEmailOtp}
                  onCheckedChange={(checked) => updateRole(idx, { requireEmailOtp: checked === true })}
                />
                <Label htmlFor={otpId}>{t('requireOtpLabel')}</Label>
              </div>
            </div>
          );
        })}
      </CardContent>
    </Card>
  );
}

export function hasDirectLinkEligibleRoles(
  roles: ReadonlyArray<{ signerRole: SignSignerRole; routingOrder: number; fixedUserId?: string | null | undefined }>,
  routingMode: SignRoutingMode,
): boolean {
  const nonCc = roles.filter((r) => r.signerRole !== 'cc');
  const fixed = nonCc.filter((r) => Boolean(r.fixedUserId));
  const unfixed = nonCc.filter((r) => !r.fixedUserId);
  if (nonCc.length === 1 && fixed.length === 0) return true;
  if (
    nonCc.length === 2 &&
    unfixed.length === 1 &&
    fixed.length === 1 &&
    routingMode === 'sequential' &&
    unfixed[0]!.routingOrder < fixed[0]!.routingOrder
  ) {
    return true;
  }
  return false;
}

export function isDirectLinkEligible(detail: SignTemplateDetail): {
  eligible: boolean;
  reason: 'has_approvers' | 'multi_doc' | 'merge_vars_no_docx' | 'role_shape' | 'ok';
  nonCcCount: number;
} {
  const nonCcCount = detail.roles.filter((r) => r.signerRole !== 'cc').length;
  if ((detail.approvers?.length ?? 0) > 0) {
    return { eligible: false, reason: 'has_approvers', nonCcCount };
  }
  const isMultiDoc = (detail.documents?.length ?? 1) > 1;
  const hasMergeVars = (detail.template.mergeVariables?.length ?? 0) > 0;
  const hasSourceDocx = Boolean(detail.template.sourceDocxFileId || detail.documents?.[0]?.sourceDocxFileId);
  if (isMultiDoc) return { eligible: false, reason: 'multi_doc', nonCcCount };
  if (hasMergeVars && !hasSourceDocx) return { eligible: false, reason: 'merge_vars_no_docx', nonCcCount };
  const rolesOk = hasDirectLinkEligibleRoles(detail.roles, detail.template.routingMode);
  const eligible =
    detail.template.status === 'active' &&
    detail.template.inspectStatus === 'passed' &&
    rolesOk;
  return { eligible, reason: eligible ? 'ok' : 'role_shape', nonCcCount };
}

export function DirectLinkCard({
  detail,
  freshDirectUrl,
  orgSlug,
  orgName,
  accentColor,
  pending,
  rotating,
  onToggleEnabled,
  onToggleOtp,
  onTogglePublicHub,
  onSaveIntakeSchema,
  onRotate,
  onCopyUrl,
  onRunIntakeCheck,
  intakeResult,
  intakePending,
  intakeError,
}: {
  detail: SignTemplateDetail;
  freshDirectUrl: string | null;
  orgSlug?: string | undefined;
  orgName?: string | null | undefined;
  accentColor?: string | null | undefined;
  pending: boolean;
  rotating?: boolean;
  onToggleEnabled: (enabled: boolean) => void;
  onToggleOtp: (otp: boolean) => void;
  onTogglePublicHub?: ((listedOnPublicHub: boolean) => void) | undefined;
  onSaveIntakeSchema?: ((intakeSchema: SignDirectIntakeField[] | null) => void) | undefined;
  onRotate: () => void;
  onCopyUrl: (url: string) => void;
  onRunIntakeCheck?: (() => void) | undefined;
  intakeResult?: SignIntakeCheckResult | null | undefined;
  intakePending?: boolean | undefined;
  intakeError?: string | null | undefined;
}) {
  const t = useTranslations('sign.templates');
  const tStandee = useTranslations('sign.standeeKit');
  const tStandeePoster = useTranslations('sign.standeePoster');
  const [standeeOpen, setStandeeOpen] = useState(false);
  const [posterOpen, setPosterOpen] = useState(false);
  const posterTriggerRef = useRef<HTMLButtonElement | null>(null);
  const eligibility = isDirectLinkEligible(detail);
  const { eligible, reason, nonCcCount } = eligibility;
  const enabled = Boolean(detail.directLink?.enabled);
  const requireEmailOtp = Boolean(detail.directLink?.requireEmailOtp);
  const listedOnPublicHub = Boolean(detail.directLink?.listedOnPublicHub);
  const publicHubUrl = orgSlug ? buildPublicHubUrl(orgSlug) : null;
  const activePublicHubUrl = listedOnPublicHub && publicHubUrl ? publicHubUrl : null;
  const canOpenStandeeKit = Boolean(enabled && (activePublicHubUrl || freshDirectUrl));
  const isRotating = rotating ?? pending;

  useEffect(() => {
    if (!canOpenStandeeKit) {
      setStandeeOpen(false);
      setPosterOpen(false);
    }
  }, [canOpenStandeeKit, detail.template.id]);

  return (
    <Card data-testid="sign-tpl-direct-link-card">
      <CardHeader className="pb-2">
        <CardTitle className="text-base">{t('directLinkTitle')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        {!eligible ? (
          <p className="text-xs text-muted-foreground">
            {reason === 'has_approvers'
              ? t('directLinkApproversBlockedHint')
              : reason === 'multi_doc'
                ? t('directLinkMultiDocBlockedHint')
                : reason === 'merge_vars_no_docx'
                  ? t('directLinkMergeVarsBlockedHint')
                  : t('directLinkRuleHint', { count: String(nonCcCount) })}
          </p>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <Checkbox
                  id="sign-tpl-direct-enabled"
                  checked={enabled}
                  disabled={pending}
                  onCheckedChange={(checked) => onToggleEnabled(checked === true)}
                />
                <Label htmlFor="sign-tpl-direct-enabled">{t('directLinkEnabledLabel')}</Label>
              </div>

              {enabled ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  loading={isRotating}
                  disabled={pending}
                  onClick={onRotate}
                  data-testid="sign-tpl-direct-rotate-btn"
                >
                  {t('directLinkRotateButton')}
                </Button>
              ) : null}
            </div>

            {enabled ? (
              <div className="space-y-2 rounded-md border border-border bg-muted/40 p-3">
                <div className="flex items-center gap-2">
                  <Checkbox
                    id="sign-tpl-direct-otp"
                    checked={requireEmailOtp}
                    disabled={pending}
                    onCheckedChange={(checked) => onToggleOtp(checked === true)}
                  />
                  <Label htmlFor="sign-tpl-direct-otp">{t('directLinkOtpLabel')}</Label>
                </div>

                {onTogglePublicHub ? (
                  <div className="flex items-center gap-2">
                    <Checkbox
                      id="sign-tpl-direct-public-hub"
                      checked={listedOnPublicHub}
                      disabled={pending}
                      onCheckedChange={(checked) => onTogglePublicHub(checked === true)}
                      data-testid="sign-tpl-direct-public-hub-checkbox"
                    />
                    <Label htmlFor="sign-tpl-direct-public-hub">{t('directLinkPublicHubLabel')}</Label>
                  </div>
                ) : null}

                {listedOnPublicHub && publicHubUrl ? (
                  <div data-testid="sign-tpl-public-hub-url-box">
                    <CopyField
                      value={publicHubUrl}
                      label={t('publicHubUrlLabel')}
                      copyLabel={t('copyButton')}
                      onCopied={() => onCopyUrl(publicHubUrl)}
                    />
                  </div>
                ) : null}

                {freshDirectUrl ? (
                  <div data-testid="sign-tpl-direct-url-box">
                    <CopyField
                      value={freshDirectUrl}
                      label={t('directLinkUrlLabel')}
                      copyLabel={t('copyButton')}
                      onCopied={() => onCopyUrl(freshDirectUrl)}
                    />
                  </div>
                ) : (
                  <p className="text-xs text-muted-foreground">{t('directLinkActiveNoSecret')}</p>
                )}

                {canOpenStandeeKit ? (
                  <div className="flex flex-wrap gap-2 pt-1">
                    <Button
                      ref={posterTriggerRef}
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 sm:min-h-9"
                      onClick={() => setPosterOpen(true)}
                      data-testid="sign-open-qr-standee-poster-btn"
                    >
                      {tStandeePoster('openButton')}
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="max-md:min-h-11"
                      onClick={() => setStandeeOpen(true)}
                      data-testid="sign-open-standee-kit-btn"
                    >
                      {tStandee('openButton')}
                    </Button>
                  </div>
                ) : null}

                {onSaveIntakeSchema ? (
                  <DirectIntakeEditor
                    initialSchema={detail.directLink?.intakeSchema ?? null}
                    pending={pending}
                    onSave={onSaveIntakeSchema}
                  />
                ) : null}
              </div>
            ) : null}

            {standeeOpen && canOpenStandeeKit ? (
              <SignStandeeKitDialog
                key={detail.template.id}
                open={standeeOpen}
                onOpenChange={setStandeeOpen}
                templateTitle={detail.template.title}
                orgName={orgName}
                accentColor={accentColor}
                publicHubUrl={activePublicHubUrl}
                freshDirectUrl={freshDirectUrl}
              />
            ) : null}

            {posterOpen && canOpenStandeeKit ? (
              <QrStandeePosterModal
                key={`poster-${detail.template.id}`}
                open={posterOpen}
                onOpenChange={setPosterOpen}
                documentTitle={detail.template.title}
                companyName={orgName}
                accentColor={accentColor}
                publicHubUrl={activePublicHubUrl}
                directUrl={freshDirectUrl}
                triggerRef={posterTriggerRef}
              />
            ) : null}

            {onRunIntakeCheck ? (
              <div className="space-y-2.5 border-t border-border pt-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <p className="text-xs font-medium text-foreground">{t('intakeCheckTitle')}</p>
                    <p className="text-xs text-muted-foreground">{t('intakeCheckHint')}</p>
                  </div>
                  <AiActionButton
                    aiModule="sign"
                    type="button"
                    variant="outline"
                    size="sm"
                    className="min-h-11 sm:min-h-9"
                    loading={Boolean(intakePending)}
                    onClick={onRunIntakeCheck}
                    data-testid="sign-tpl-intake-check-btn"
                  >
                    {t('intakeCheckButton')}
                  </AiActionButton>
                </div>
                {intakeError ? <ErrorText>{intakeError}</ErrorText> : null}
                {intakeResult ? (
                  <div
                    className="space-y-2 rounded-md border border-border bg-muted/30 p-3 text-xs"
                    data-testid="sign-tpl-intake-check-result"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="font-medium text-foreground">{intakeResult.summary}</p>
                      {intakeResult.proposedByAi ? (
                        <Badge variant="secondary">{t('intakeCheckAiBadge')}</Badge>
                      ) : (
                        <Badge variant="outline">{t('intakeCheckDeterministicBadge')}</Badge>
                      )}
                    </div>
                    {intakeResult.findings.length > 0 ? (
                      <ul className="space-y-1.5">
                        {intakeResult.findings.map((finding, idx) => (
                          <li
                            key={`${finding.code}-${finding.fieldKey ?? idx}`}
                            className="rounded border border-border/70 bg-card px-2.5 py-2"
                          >
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Badge
                                variant={
                                  finding.severity === 'critical'
                                    ? 'destructive'
                                    : finding.severity === 'warn'
                                      ? 'warning'
                                      : 'outline'
                                }
                              >
                                {finding.severity === 'critical'
                                  ? t('intakeSeverityCritical')
                                  : finding.severity === 'warn'
                                    ? t('intakeSeverityWarn')
                                    : t('intakeSeverityInfo')}
                              </Badge>
                              <span className="font-medium text-foreground">{finding.title}</span>
                            </div>
                            <p className="mt-1 text-muted-foreground">{finding.detail}</p>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </div>
                ) : null}
              </div>
            ) : null}
          </>
        )}
      </CardContent>
    </Card>
  );
}

export function CreateTemplateForm({
  title,
  description,
  routingMode,
  subject,
  message,
  file,
  error,
  pending,
  inspecting,
  docxStatus,
  docxResult,
  driveImported,
  onChangeTitle,
  onChangeDescription,
  onChangeRoutingMode,
  onChangeSubject,
  onChangeMessage,
  onChangeFile,
  onDriveImported,
  onDriveImportError,
  onSubmit,
}: {
  title: string;
  description: string;
  routingMode: SignRoutingMode;
  subject: string;
  message: string;
  file: File | null;
  error: string | null;
  pending: boolean;
  inspecting?: boolean | undefined;
  docxStatus?: DocxConversionStatus | undefined;
  docxResult?: SignDocxConvertCompletedResult | null | undefined;
  driveImported?: SignDriveImportCompletedResult | null | undefined;
  onChangeTitle: (value: string) => void;
  onChangeDescription: (value: string) => void;
  onChangeRoutingMode: (value: SignRoutingMode) => void;
  onChangeSubject: (value: string) => void;
  onChangeMessage: (value: string) => void;
  onChangeFile: (file: File | null) => void;
  onDriveImported?: ((result: SignDriveImportCompletedResult) => void) | undefined;
  onDriveImportError?: ((message: string) => void) | undefined;
  onSubmit: (e: FormEvent) => void;
}) {
  const t = useTranslations('sign.templates');
  const tSign = useTranslations('sign');

  return (
    <form onSubmit={onSubmit} className="space-y-3">
      <div className="space-y-1">
        <Label htmlFor="sign-tpl-create-title">{t('titleLabel')}</Label>
        <Input
          id="sign-tpl-create-title"
          required
          placeholder={t('titlePlaceholder')}
          value={title}
          onChange={(e) => onChangeTitle(e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="sign-tpl-create-desc">{t('descriptionLabel')}</Label>
        <Input
          id="sign-tpl-create-desc"
          placeholder={t('descriptionPlaceholder')}
          value={description}
          onChange={(e) => onChangeDescription(e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="sign-tpl-create-routing">{t('routingModeLabel')}</Label>
        <NativeSelect
          id="sign-tpl-create-routing"
          value={routingMode}
          onChange={(e) => onChangeRoutingMode(e.target.value as SignRoutingMode)}
        >
          {SIGN_ROUTING_MODES.map((m) => (
            <NativeSelectOption key={m} value={m}>
              {m === 'parallel' ? t('routingParallel') : t('routingSequential')}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>
      <div className="space-y-1">
        <Label htmlFor="sign-tpl-create-subject">{t('subjectLabel')}</Label>
        <Input
          id="sign-tpl-create-subject"
          value={subject}
          onChange={(e) => onChangeSubject(e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="sign-tpl-create-message">{t('messageLabel')}</Label>
        <Textarea
          id="sign-tpl-create-message"
          rows={2}
          value={message}
          onChange={(e) => onChangeMessage(e.target.value)}
        />
      </div>
      <div className="space-y-1">
        <Label htmlFor="sign-tpl-create-file">{t('pdfFileLabel')}</Label>
        <div className="flex flex-wrap items-center gap-2">
          <input
            id="sign-tpl-create-file"
            type="file"
            accept={SIGN_UPLOAD_ACCEPT}
            required={!driveImported}
            className="block min-h-11 min-w-0 flex-1 text-sm text-muted-foreground file:mr-3 file:min-h-9 file:rounded-md file:border file:border-border file:bg-card file:px-3 file:py-1.5 file:text-xs file:font-medium file:text-foreground"
            onChange={(e) => onChangeFile(e.target.files?.[0] ?? null)}
          />
          {onDriveImported && onDriveImportError ? (
            <GoogleDriveImportButton
              disabled={pending}
              onImported={onDriveImported}
              onError={onDriveImportError}
              testId="sign-template-google-drive-import-btn"
            />
          ) : null}
        </div>
        {file ? <p className="text-xs text-muted-foreground">{t('selectedFile', { name: file.name })}</p> : null}
        {!file && driveImported ? (
          <p className="text-xs text-muted-foreground" data-testid="sign-tpl-drive-file-name">
            {t('selectedFile', { name: driveImported.filename })} ({tSign('driveImportReadySummary', { pages: String(driveImported.pageCount) })})
          </p>
        ) : null}
        <DocxConversionNotice status={docxStatus ?? 'idle'} result={docxResult ?? null} />
      </div>
      {error ? <ErrorText>{error}</ErrorText> : null}
      <DialogFooter>
        <Button
          type="submit"
          loading={pending}
          disabled={!title.trim() || (!file && !driveImported) || Boolean(inspecting) || docxStatus === 'converting' || docxStatus === 'error'}
          data-testid="sign-tpl-create-submit-btn"
        >
          {t('submitCreate')}
        </Button>
      </DialogFooter>
    </form>
  );
}

const EMPTY_MERGE_VARIABLES: readonly string[] = [];
const EMPTY_TEMPLATE_DOCUMENTS: readonly SignTemplateDocumentSummary[] = [];
const EMPTY_MERGE_VALUES: Readonly<Record<string, string>> = {};
const EMPTY_CRM_CONTACTS: readonly { id: string; name: string; kind: string; taxCode: string | null }[] = [];
const EMPTY_CRM_QUOTES: readonly { id: string; number: string | null; partyName: string; total: string; currency?: string | undefined }[] = [];
const EMPTY_CRM_SALES_ORDERS: readonly { id: string; number: string; buyerName: string; total: string; currency?: string | undefined }[] = [];
const EMPTY_QUOTE_ITEMS: readonly SignQuoteTableRowInput[] = [];
const EMPTY_TEMPLATE_MEMBERS: readonly { userId: string; displayName: string | null; email: string; role: string }[] = [];
const NOOP_VAR_CHANGE = (_varKey: string, _value: string) => {};
const NOOP_QUOTE_ITEMS_CHANGE = (_next: SignQuoteTableRowInput[]) => {};
const NOOP_STR_CHANGE = (_value: string) => {};
const NOOP_VOID = () => {};
export function normalizeSignQuoteCurrency(currency: string | null | undefined, fallback = 'VND'): string {
  const trimmed = currency?.trim().toUpperCase();
  return trimmed && Object.prototype.hasOwnProperty.call(CURRENCY_MINOR_UNITS, trimmed) ? trimmed : fallback;
}

export function resolvePrefillQuoteCurrency(input: {
  prefillCurrency?: string | null | undefined;
  selectedSalesOrderCurrency?: string | null | undefined;
  selectedQuoteCurrency?: string | null | undefined;
  currentCurrency?: string | null | undefined;
}): string {
  if (input.prefillCurrency) {
    return normalizeSignQuoteCurrency(input.prefillCurrency);
  }
  if (input.selectedSalesOrderCurrency) {
    return normalizeSignQuoteCurrency(input.selectedSalesOrderCurrency);
  }
  if (input.selectedQuoteCurrency) {
    return normalizeSignQuoteCurrency(input.selectedQuoteCurrency);
  }
  return normalizeSignQuoteCurrency(input.currentCurrency);
}

export function applyPrefillQuoteTableResult(input: {
  currentItems: readonly SignQuoteTableRowInput[];
  currentCurrency: string;
  nextItems?: readonly SignQuoteTableRowInput[] | undefined;
  prefillCurrency?: string | null | undefined;
  selectedSalesOrderCurrency?: string | null | undefined;
  selectedQuoteCurrency?: string | null | undefined;
}): { items: SignQuoteTableRowInput[]; currency: string } {
  // Always update quote rows and quote currency atomically as one unit so existing rows are never
  // relabelled into a different currency without replacing their line prices.
  if (!input.nextItems || input.nextItems.length === 0) {
    return {
      items: [...input.currentItems],
      currency: normalizeSignQuoteCurrency(input.currentCurrency),
    };
  }
  return {
    items: [...input.nextItems],
    currency: resolvePrefillQuoteCurrency({
      prefillCurrency: input.prefillCurrency,
      selectedSalesOrderCurrency: input.selectedSalesOrderCurrency,
      selectedQuoteCurrency: input.selectedQuoteCurrency,
      currentCurrency: input.currentCurrency,
    }),
  };
}

export function InstantiateTemplateForm({
  roles,
  members = EMPTY_TEMPLATE_MEMBERS,
  documents = EMPTY_TEMPLATE_DOCUMENTS,
  title,
  recipients,
  mergeVariables = EMPTY_MERGE_VARIABLES,
  mergeValues = EMPTY_MERGE_VALUES,
  isStarterReflow = false,
  starterValues = EMPTY_MERGE_VALUES,
  quoteItems = EMPTY_QUOTE_ITEMS,
  quoteCurrency = 'VND',
  crmEnabled = false,
  crmContacts = EMPTY_CRM_CONTACTS,
  crmQuotes = EMPTY_CRM_QUOTES,
  crmSalesOrders = EMPTY_CRM_SALES_ORDERS,
  selectedContactId = '',
  selectedQuoteId = '',
  selectedSalesOrderId = '',
  prefillNotes = '',
  prefillAiSuggested = false,
  prefillSummary = null,
  prefillWarning = null,
  prefillPending = false,
  autoSend,
  autoSendAllowed,
  hasDefaultApprovers = false,
  error,
  pending,
  onChangeTitle,
  onChangeRecipient,
  onChangeMergeValue = NOOP_VAR_CHANGE,
  onChangeStarterValue = NOOP_VAR_CHANGE,
  onChangeQuoteItems = NOOP_QUOTE_ITEMS_CHANGE,
  onChangeSelectedContactId = NOOP_STR_CHANGE,
  onChangeSelectedQuoteId = NOOP_STR_CHANGE,
  onChangeSelectedSalesOrderId = NOOP_STR_CHANGE,
  onChangePrefillNotes = NOOP_STR_CHANGE,
  onRunPrefill = NOOP_VOID,
  onRunVyPrefill,
  onChangeAutoSend,
  onSubmit,
}: {
  roles: readonly SignTemplateRoleRecord[];
  members?: ReadonlyArray<{ userId: string; displayName: string | null; email: string; role: string }>;
  documents?: readonly SignTemplateDocumentSummary[];
  title: string;
  recipients: Readonly<Record<string, RecipientDraft>>;
  mergeVariables?: readonly string[];
  mergeValues?: Readonly<Record<string, string>>;
  isStarterReflow?: boolean;
  starterValues?: Readonly<Record<string, string>>;
  quoteItems?: readonly SignQuoteTableRowInput[] | undefined;
  quoteCurrency?: string | undefined;
  crmEnabled?: boolean;
  crmContacts?: readonly { id: string; name: string; kind: string; taxCode: string | null }[];
  crmQuotes?: readonly { id: string; number: string | null; partyName: string; total: string; currency?: string | undefined }[] | undefined;
  crmSalesOrders?: readonly { id: string; number: string; buyerName: string; total: string; currency?: string | undefined }[];
  selectedContactId?: string;
  selectedQuoteId?: string | undefined;
  selectedSalesOrderId?: string;
  prefillNotes?: string;
  prefillAiSuggested?: boolean;
  prefillSummary?: string | null;
  prefillWarning?: string | null;
  prefillPending?: boolean;
  autoSend: boolean;
  autoSendAllowed: boolean;
  hasDefaultApprovers?: boolean;
  error: string | null;
  pending: boolean;
  onChangeTitle: (value: string) => void;
  onChangeRecipient: (roleKey: string, next: RecipientDraft) => void;
  onChangeMergeValue?: (varKey: string, value: string) => void;
  onChangeStarterValue?: (varKey: string, value: string) => void;
  onChangeQuoteItems?: ((next: SignQuoteTableRowInput[]) => void) | undefined;
  onChangeSelectedContactId?: (contactId: string) => void;
  onChangeSelectedQuoteId?: ((quoteId: string) => void) | undefined;
  onChangeSelectedSalesOrderId?: (orderId: string) => void;
  onChangePrefillNotes?: (value: string) => void;
  onRunPrefill?: () => void;
  onRunVyPrefill?: (() => void) | undefined;
  onChangeAutoSend: (value: boolean) => void;
  onSubmit: (e: FormEvent) => void;
}) {
  const t = useTranslations('sign.templates');
  const tSign = useTranslations('sign');
  const hasMergeVars = mergeVariables.length > 0;
  const hasQuoteTable = hasQuoteTableMergeVariables(mergeVariables);
  const scalarMergeVariables = useMemo(
    () => (hasQuoteTable ? mergeVariables.filter((v) => !v.startsWith('items.')) : mergeVariables),
    [hasQuoteTable, mergeVariables],
  );
  const totalPages = documents.reduce((sum, d) => sum + (d.pageCount ?? 0), 0);
  const hasAnyPrefillSource = Boolean(
    selectedContactId || selectedQuoteId || selectedSalesOrderId || prefillNotes.trim(),
  );

  return (
    <form onSubmit={onSubmit} className="space-y-3">
      {documents.length > 1 ? (
        <div
          className="space-y-1 rounded-md border border-border bg-muted/20 p-2.5 text-xs"
          data-testid="sign-tpl-inst-bundle-summary"
        >
          <p className="font-medium text-foreground">
            {t('bundleSummary', { docs: String(documents.length), pages: String(totalPages) })}
          </p>
          <ul className="space-y-0.5 text-muted-foreground">
            {documents.map((doc) => (
              <li key={doc.id ?? doc.docIndex} className="truncate">
                {tSign('packet.docTabLabel', { index: String(doc.docIndex), title: doc.title })}
                {doc.pageCount !== null ? ` (${tSign('packet.pagesCount', { count: String(doc.pageCount) })})` : ''}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className="space-y-1">
        <Label htmlFor="sign-tpl-inst-title">{t('envelopeTitleLabel')}</Label>
        <Input
          id="sign-tpl-inst-title"
          required
          value={title}
          onChange={(e) => onChangeTitle(e.target.value)}
        />
      </div>

      {isStarterReflow ? (
        <div
          className="space-y-2.5 rounded-md border border-border bg-muted/20 p-3"
          data-testid="sign-tpl-inst-starter-reflow-section"
        >
          <div>
            <p className="text-sm font-medium text-foreground">{t('starterReflowFieldsTitle')}</p>
            <p className="text-xs text-muted-foreground">{t('starterReflowHint')}</p>
          </div>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="sign-tpl-inst-starter-tax">{t('starterPartyBTaxCodeLabel')}</Label>
              <Input
                id="sign-tpl-inst-starter-tax"
                className="max-md:min-h-11"
                value={starterValues.party_b_tax_code ?? ''}
                onChange={(e) => onChangeStarterValue('party_b_tax_code', e.target.value)}
                maxLength={32}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="sign-tpl-inst-starter-value">{t('starterContractValueLabel')}</Label>
              <Input
                id="sign-tpl-inst-starter-value"
                className="max-md:min-h-11"
                value={starterValues.contract_value ?? ''}
                onChange={(e) => onChangeStarterValue('contract_value', e.target.value)}
                maxLength={30}
              />
            </div>
          </div>
          <div className="space-y-1">
            <Label htmlFor="sign-tpl-inst-starter-address">{t('starterPartyBAddressLabel')}</Label>
            <Input
              id="sign-tpl-inst-starter-address"
              className="max-md:min-h-11"
              value={starterValues.party_b_address ?? ''}
              onChange={(e) => onChangeStarterValue('party_b_address', e.target.value)}
              maxLength={500}
            />
          </div>
          <div className="space-y-1">
            <Label htmlFor="sign-tpl-inst-starter-scope">{t('starterScopeSummaryLabel')}</Label>
            <Textarea
              id="sign-tpl-inst-starter-scope"
              rows={2}
              value={starterValues.scope_summary ?? ''}
              onChange={(e) => onChangeStarterValue('scope_summary', e.target.value)}
              maxLength={500}
            />
          </div>
        </div>
      ) : null}

      {hasMergeVars ? (
        <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3" data-testid="sign-tpl-inst-merge-section">
          <div className="space-y-2 rounded-md border border-border bg-card p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-medium text-foreground">{t('crmPickerTitle')}</p>
              {prefillAiSuggested ? (
                <Badge variant="outline" data-testid="sign-tpl-prefill-ai-badge">
                  {t('prefillAiBadge')}
                </Badge>
              ) : null}
            </div>
            {crmEnabled ? (
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <div className="space-y-1">
                  <Label htmlFor="sign-tpl-crm-contact">{t('crmContactLabel')}</Label>
                  <NativeSelect
                    id="sign-tpl-crm-contact"
                    className="min-h-11"
                    disabled={prefillPending}
                    value={selectedContactId}
                    onChange={(e) => onChangeSelectedContactId(e.target.value)}
                    data-testid="sign-tpl-crm-contact-select"
                  >
                    <NativeSelectOption value="">{t('crmContactNone')}</NativeSelectOption>
                    {crmContacts.map((c) => (
                      <NativeSelectOption key={c.id} value={c.id}>
                        {c.name}
                        {c.taxCode ? ` (${c.taxCode})` : ''}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="sign-tpl-crm-quote">{t('crmQuoteLabel')}</Label>
                  <NativeSelect
                    id="sign-tpl-crm-quote"
                    className="min-h-11"
                    disabled={prefillPending}
                    value={selectedQuoteId}
                    onChange={(e) => onChangeSelectedQuoteId(e.target.value)}
                    data-testid="sign-tpl-crm-quote-select"
                  >
                    <NativeSelectOption value="">{t('crmQuoteNone')}</NativeSelectOption>
                    {crmQuotes.map((q) => (
                      <NativeSelectOption key={q.id} value={q.id}>
                        {(q.number ?? q.id.slice(0, 8))} - {q.partyName} ({q.total}{q.currency ? ` ${q.currency}` : ''})
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="sign-tpl-crm-order">{t('crmSalesOrderLabel')}</Label>
                  <NativeSelect
                    id="sign-tpl-crm-order"
                    className="min-h-11"
                    disabled={prefillPending}
                    value={selectedSalesOrderId}
                    onChange={(e) => onChangeSelectedSalesOrderId(e.target.value)}
                    data-testid="sign-tpl-crm-order-select"
                  >
                    <NativeSelectOption value="">{t('crmSalesOrderNone')}</NativeSelectOption>
                    {crmSalesOrders.map((o) => (
                      <NativeSelectOption key={o.id} value={o.id}>
                        {o.number} - {o.buyerName} ({o.total}{o.currency ? ` ${o.currency}` : ''})
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              </div>
            ) : null}
            <div className="space-y-1">
              <Label htmlFor="sign-tpl-prefill-notes">{t('prefillNotesLabel')}</Label>
              <Textarea
                id="sign-tpl-prefill-notes"
                rows={2}
                maxLength={2000}
                placeholder={t('prefillNotesPlaceholder')}
                value={prefillNotes}
                onChange={(e) => onChangePrefillNotes(e.target.value)}
              />
            </div>
            <div className="flex flex-wrap items-center justify-end gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                loading={prefillPending}
                disabled={prefillPending || !hasAnyPrefillSource}
                onClick={onRunPrefill}
                data-testid="sign-tpl-prefill-btn"
              >
                {t('prefillButton')}
              </Button>
              <AiActionButton
                aiModule="sign"
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                loading={prefillPending}
                disabled={prefillPending || !hasAnyPrefillSource}
                onClick={onRunVyPrefill ?? onRunPrefill}
                data-testid="template-quote-vy-prefill-btn"
              >
                {t('prefillVyButton')}
              </AiActionButton>
            </div>
            {prefillSummary ? <p className="text-xs text-muted-foreground">{prefillSummary}</p> : null}
            {prefillWarning ? <p className="text-xs text-warning">{prefillWarning}</p> : null}
          </div>

          {hasQuoteTable ? (
            <SignQuoteTableEditor
              rows={quoteItems}
              currency={normalizeSignQuoteCurrency(quoteCurrency)}
              disabled={pending}
              aiSuggested={prefillAiSuggested}
              onChangeRows={onChangeQuoteItems}
            />
          ) : null}

          {scalarMergeVariables.length > 0 ? (
            <div className="space-y-2">
              <div>
                <p className="text-sm font-medium text-foreground">
                  {t('mergeValuesSectionTitle', { count: String(scalarMergeVariables.length) })}
                </p>
                <p className="text-xs text-muted-foreground">{t('mergeValuesSectionHint')}</p>
              </div>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                {scalarMergeVariables.map((varKey) => {
                  const inputId = `sign-tpl-merge-var-${varKey}`;
                  return (
                    <div key={varKey} className="space-y-1">
                      <Label htmlFor={inputId}>
                        {t('mergeVarValueLabel', { name: `{{${varKey}}}` })}
                      </Label>
                      <Input
                        id={inputId}
                        maxLength={500}
                        className="min-h-11"
                        value={mergeValues[varKey] ?? ''}
                        onChange={(e) => onChangeMergeValue(varKey, e.target.value)}
                        data-testid={`sign-tpl-merge-var-input-${varKey}`}
                      />
                    </div>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}

      {roles.map((role) => {
        if (role.signerRole !== 'cc' && role.fixedUserId) {
          const matchedMember = members.find((m) => m.userId === role.fixedUserId);
          const memberText = matchedMember
            ? matchedMember.displayName
              ? `${matchedMember.displayName} (${matchedMember.email})`
              : matchedMember.email
            : role.fixedUserId;
          return (
            <div
              key={role.id}
              className="space-y-1.5 rounded-md border border-border bg-muted/20 p-3"
              data-testid={`sign-tpl-inst-fixed-role-${role.roleKey}`}
            >
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium text-foreground">{role.roleLabel}</span>
                <Badge variant="outline">{role.roleKey}</Badge>
                <Badge variant="secondary">{tSign(`signer.roles.${role.signerRole}`)}</Badge>
              </div>
              <p className="text-xs text-muted-foreground">
                {t('fixedRecipientReadonlyHint', { member: memberText })}
              </p>
            </div>
          );
        }
        const draft = recipients[role.roleKey] ?? {
          name: '',
          email: '',
          phone: '',
          deliveryMode: role.deliveryMode,
        };
        const needEmail = draft.deliveryMode === 'email' || role.requireEmailOtp;
        const nameId = `sign-tpl-inst-name-${role.roleKey}`;
        const emailId = `sign-tpl-inst-email-${role.roleKey}`;
        const phoneId = `sign-tpl-inst-phone-${role.roleKey}`;
        const delivId = `sign-tpl-inst-delivery-${role.roleKey}`;
        return (
          <div key={role.id} className="space-y-2 rounded-md border border-border p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-medium text-foreground">{role.roleLabel}</span>
              <Badge variant="outline">{role.roleKey}</Badge>
              <Badge variant="secondary">{tSign(`signer.roles.${role.signerRole}`)}</Badge>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={nameId}>{t('recipientNameLabel', { role: role.roleLabel })}</Label>
                <Input
                  id={nameId}
                  required={role.signerRole !== 'cc'}
                  value={draft.name}
                  onChange={(e) => onChangeRecipient(role.roleKey, { ...draft, name: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={emailId}>{t('recipientEmailLabel', { role: role.roleLabel })}</Label>
                <Input
                  id={emailId}
                  type="email"
                  required={(role.signerRole !== 'cc' || Boolean(draft.name.trim())) && needEmail}
                  value={draft.email}
                  onChange={(e) => onChangeRecipient(role.roleKey, { ...draft, email: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={phoneId}>{t('recipientPhoneLabel', { role: role.roleLabel })}</Label>
                <Input
                  id={phoneId}
                  value={draft.phone}
                  onChange={(e) => onChangeRecipient(role.roleKey, { ...draft, phone: e.target.value })}
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor={delivId}>{t('recipientDeliveryLabel', { role: role.roleLabel })}</Label>
                <NativeSelect
                  id={delivId}
                  value={draft.deliveryMode}
                  onChange={(e) =>
                    onChangeRecipient(role.roleKey, {
                      ...draft,
                      deliveryMode: e.target.value as SignDeliveryMode,
                    })
                  }
                >
                  {SIGN_DELIVERY_MODES.map((dm) => (
                    <NativeSelectOption key={dm} value={dm}>
                      {dm === 'link' ? t('deliveryLink') : t('deliveryEmail')}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
            </div>
          </div>
        );
      })}

      <div className="space-y-1 rounded-md border border-border bg-muted/30 p-3">
        <div className="flex items-center gap-2">
          <Checkbox
            id="sign-tpl-inst-autosend"
            disabled={!autoSendAllowed}
            checked={autoSend && autoSendAllowed}
            onCheckedChange={(checked) => onChangeAutoSend(checked === true)}
          />
          <Label htmlFor="sign-tpl-inst-autosend">{t('autoSendLabel')}</Label>
        </div>
        {!autoSendAllowed ? (
          <p className="text-xs text-muted-foreground" data-testid="sign-tpl-inst-autosend-blocked-hint">
            {hasDefaultApprovers
              ? t('approversAutoSendBlockedHint')
              : hasMergeVars
                ? t('mergeAutoSendBlockedHint')
                : t('autoSendBlockedHint')}
          </p>
        ) : null}
      </div>

      {error ? <p className="text-sm text-destructive">{error}</p> : null}

      <DialogFooter>
        <Button type="submit" loading={pending} data-testid="sign-tpl-inst-submit-btn">
          {t('submitInstantiate')}
        </Button>
      </DialogFooter>
    </form>
  );
}

export function SignTemplatesPage() {
  const t = useTranslations('sign.templates');
  const tSign = useTranslations('sign');
  const tTplStudio = useTranslations('sign.templateStudio');
  const common = useTranslations('common');
  const locale = useLocale();
  const navigate = useNavigate();
  const { slug } = useParams({ strict: false }) as { slug?: string };
  // `?template=<uuid>` (validated by parseSignTemplatesSearch) opens that template, for example a just-saved one.
  // `?studio=1` opens the full-screen 3-pane Template Prepare Studio for writers.
  const search = useSearch({ strict: false }) as { template?: string; studio?: '1' };
  const deepLinkTemplateId = search.template ?? null;
  const appliedDeepLinkRef = useRef<string | null>(null);

  const [tab, setTab] = useState<TemplateFilterTab>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [quickFilter, setQuickFilter] = useState<TemplateQuickFilter>('all');
  const [needsReviewOnly, setNeedsReviewOnly] = useState(false);
  const [insightsFilter, setInsightsFilter] = useState<TemplateInsightsFilter>('all');
  const [healthNowMs, setHealthNowMs] = useState<number | null>(null);
  const [pendingStudioTemplateId, setPendingStudioTemplateId] = useState<string | null>(null);
  const [sortMode, setSortMode] = useState<TemplateSortMode>('newest');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const draftTrackerRef = useRef<ReturnType<typeof createTemplateDraftRevisionTracker> | null>(null);
  if (!draftTrackerRef.current) {
    draftTrackerRef.current = createTemplateDraftRevisionTracker();
  }
  const draftTracker = draftTrackerRef.current;
  const pendingCreatedIdRef = useRef<string | null>(null);
  const mountedRef = useRef(true);
  const activeSlugRef = useRef(slug);
  activeSlugRef.current = slug;
  const prevSlugForResetRef = useRef(slug);
  const detailRetryBtnRef = useRef<HTMLButtonElement | null>(null);
  const pendingDetailRetryFocusRef = useRef(false);

  // Create template dialog state
  const [createOpen, setCreateOpen] = useState(false);
  const [drafterOpen, setDrafterOpen] = useState(false);
  const [smeLibraryOpen, setSmeLibraryOpen] = useState(false);
  const [drafterInitialKind, setDrafterInitialKind] = useState<SignStarterTemplateKind | undefined>(undefined);
  const [createTitle, setCreateTitle] = useState('');
  const [createDesc, setCreateDesc] = useState('');
  const [createRouting, setCreateRouting] = useState<SignRoutingMode>('parallel');
  const [createSubject, setCreateSubject] = useState('');
  const [createMessage, setCreateMessage] = useState('');
  const [createFile, setCreateFile] = useState<File | null>(null);
  const [createInspecting, setCreateInspecting] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [createDocxStatus, setCreateDocxStatus] = useState<DocxConversionStatus>('idle');
  const [createDocxResult, setCreateDocxResult] = useState<SignDocxConvertCompletedResult | null>(null);
  const [createDriveImported, setCreateDriveImported] = useState<SignDriveImportCompletedResult | null>(null);
  const [createdDocxNotice, setCreatedDocxNotice] = useState<{
    templateId: string;
    warnings: readonly SignDocxToPdfWarning[];
  } | null>(null);
  const createPickTokenRef = useRef(0);

  // Selected template editable state
  const [metaTitle, setMetaTitle] = useState('');
  const [metaDesc, setMetaDesc] = useState('');
  const [metaRouting, setMetaRouting] = useState<SignRoutingMode>('parallel');
  const [metaSubject, setMetaSubject] = useState('');
  const [metaMessage, setMetaMessage] = useState('');
  const [rolesDraft, setRolesDraft] = useState<EditableTemplateRole[]>([]);
  const [fieldHistory, setFieldHistory] = useState<FieldHistoryState>(() => createFieldHistory([]));
  const fieldsDraft = fieldHistory.present;
  const canUndoFields = canUndoFieldHistory(fieldHistory);
  const canRedoFields = canRedoFieldHistory(fieldHistory);
  const [initialAllPosition, setInitialAllPosition] = useState<InitialAllPosition>('bottom-right');
  const [initialAllScope, setInitialAllScope] = useState<InitialPageScope>('preceding');
  const [snappingEnabled, setSnappingEnabled] = useState(true);
  const [studioOpen, setStudioOpen] = useState(false);
  const studioTriggerRef = useRef<HTMLButtonElement | null>(null);
  const openStudioBtnRef = useRef<HTMLButtonElement | null>(null);
  const needsReviewChipRef = useRef<HTMLButtonElement | null>(null);
  const autoOpenedStudioForRef = useRef<string | null>(null);
  const [selectedFieldId, setSelectedFieldId] = useState<string | null>(null);
  const [activeDocIndex, setActiveDocIndex] = useState(1);
  const [activeRoleId, setActiveRoleId] = useState<string>('');
  const [pageNumber, setPageNumber] = useState(1);
  const [scale, setScale] = useState(1);
  const [detectedPages, setDetectedPages] = useState<number | null>(null);
  const [freshDirectUrl, setFreshDirectUrl] = useState<string | null>(null);
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [dryRunOpen, setDryRunOpen] = useState(false);
  const dryRunTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [duplicateTarget, setDuplicateTarget] = useState<DuplicateTemplateSourceInfo | null>(null);
  const duplicateTriggerRef = useRef<HTMLElement | null>(null);
  const [quickPreviewTarget, setQuickPreviewTarget] = useState<SignTemplateSummary | null>(null);
  const quickPreviewTriggerRef = useRef<HTMLElement | null>(null);
  const [pendingInstantiateTemplateId, setPendingInstantiateTemplateId] = useState<string | null>(null);
  const [fieldResponsesOpen, setFieldResponsesOpen] = useState(false);
  const fieldResponsesTriggerRef = useRef<HTMLButtonElement | null>(null);

  // Instantiate dialog state
  const instSessionRef = useRef(0);
  const [instOpen, setInstOpen] = useState(false);
  const [instTitle, setInstTitle] = useState('');
  const [instAutoSend, setInstAutoSend] = useState(false);
  const [instRecipients, setInstRecipients] = useState<Record<string, RecipientDraft>>({});
  const [instMergeValues, setInstMergeValues] = useState<Record<string, string>>({});
  const [instStarterValues, setInstStarterValues] = useState<Record<string, string>>({});
  const [instQuoteItems, setInstQuoteItems] = useState<SignQuoteTableRowInput[]>([]);
  const [instQuoteCurrency, setInstQuoteCurrency] = useState<string>('VND');
  const [instCrmContactId, setInstCrmContactId] = useState('');
  const [instCrmQuoteId, setInstCrmQuoteId] = useState('');
  const [instCrmSalesOrderId, setInstCrmSalesOrderId] = useState('');
  const [instPrefillNotes, setInstPrefillNotes] = useState('');
  const [instPrefillAiSuggested, setInstPrefillAiSuggested] = useState(false);
  const [instPrefillSummary, setInstPrefillSummary] = useState<string | null>(null);
  const [instPrefillWarning, setInstPrefillWarning] = useState<string | null>(null);
  const [instError, setInstError] = useState<string | null>(null);
  const [instCompleted, setInstCompleted] = useState<{
    envelopeId: string;
    links: Array<{ signerId: string; token: string; signerName: string | null; roleLabel: string | null }>;
  } | null>(null);
  const [vySuggestedFields, setVySuggestedFields] = useState<{
    templateId: string;
    source: 'ai' | 'deterministic';
    fields: SignTemplateSuggestedField[];
  } | null>(null);
  const [quickDirectFormPending, setQuickDirectFormPending] = useState(false);

  useEffect(() => {
    mountedRef.current = true;
    setHealthNowMs(Date.now());
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isSameActiveOrgContext = (capturedSlug: string | undefined): boolean => {
    if (!mountedRef.current) return false;
    if ((activeSlugRef.current ?? '') !== (capturedSlug ?? '')) return false;
    const liveOrg = typeof getCurrentOrg === 'function' ? getCurrentOrg() : null;
    if (liveOrg !== null && capturedSlug && liveOrg !== capturedSlug) return false;
    return true;
  };

  const updateRolesDraft = (
    updater: EditableTemplateRole[] | ((prev: EditableTemplateRole[]) => EditableTemplateRole[]),
  ) => {
    draftTracker.markRolesEdited();
    setRolesDraft(updater);
  };

  const updateFieldsDraft = (
    updater: DraftFieldPlacement[] | ((prev: readonly DraftFieldPlacement[]) => DraftFieldPlacement[]),
  ) => {
    draftTracker.markFieldsEdited();
    setFieldHistory((prev) => {
      const next = typeof updater === 'function' ? updater(prev.present) : updater;
      return pushFieldHistory(prev, next);
    });
  };

  const updateFieldsDraftLive = (
    updater: DraftFieldPlacement[] | ((prev: readonly DraftFieldPlacement[]) => DraftFieldPlacement[]),
  ) => {
    draftTracker.markFieldsEdited();
    setFieldHistory((prev) => ({
      ...prev,
      present: typeof updater === 'function' ? updater(prev.present) : updater,
    }));
  };

  const handleCommitFieldBox = (fieldId: string, originBox: NormalizedBox, finalBox: NormalizedBox) => {
    draftTracker.markFieldsEdited();
    setFieldHistory((prev) => {
      const before = prev.present.map((f) => (f.localId === fieldId ? { ...f, ...clampFieldBox(originBox) } : f));
      const after = prev.present.map((f) => (f.localId === fieldId ? { ...f, ...clampFieldBox(finalBox) } : f));
      return commitDraggedFieldHistory(prev, before, after);
    });
  };

  const handleUndoFields = () => {
    if (!canUndoFields) return;
    draftTracker.markFieldsEdited();
    setFieldHistory((prev) => undoFieldHistory(prev));
  };

  const handleRedoFields = () => {
    if (!canRedoFields) return;
    draftTracker.markFieldsEdited();
    setFieldHistory((prev) => redoFieldHistory(prev));
  };

  useEffect(() => {
    if (prevSlugForResetRef.current === slug) return;
    prevSlugForResetRef.current = slug;
    createPickTokenRef.current += 1;
    pendingCreatedIdRef.current = null;
    autoOpenedStudioForRef.current = null;
    draftTracker.clearLoaded();
    setTab('all');
    setSearchQuery('');
    setQuickFilter('all');
    setNeedsReviewOnly(false);
    setInsightsFilter('all');
    setPendingStudioTemplateId(null);
    setSortMode('newest');
    setSelectedId(null);
    setStudioOpen(false);
    setFieldHistory(createFieldHistory([]));
    setSelectedFieldId(null);
    setSnappingEnabled(true);
    setFreshDirectUrl(null);
    setVySuggestedFields(null);
    setQuickDirectFormPending(false);
    setCreateOpen(false);
    setCreateInspecting(false);
    setCreateFile(null);
    setCreateError(null);
    setCreateDocxStatus('idle');
    setCreateDocxResult(null);
    setCreatedDocxNotice(null);
    setInstOpen(false);
    setInstCompleted(null);
    setInstError(null);
    setDrafterOpen(false);
    setDrafterInitialKind(undefined);
    setDryRunOpen(false);
    setDuplicateTarget(null);
    setQuickPreviewTarget(null);
    setPendingInstantiateTemplateId(null);
    setFieldResponsesOpen(false);
  }, [slug, draftTracker]);

  useEffect(() => {
    if (!deepLinkTemplateId || appliedDeepLinkRef.current === deepLinkTemplateId) return;
    appliedDeepLinkRef.current = deepLinkTemplateId;
    // Keep the linked template selected even before the list shows it (a just-saved template).
    pendingCreatedIdRef.current = deepLinkTemplateId;
    setSelectedId(deepLinkTemplateId);
  }, [deepLinkTemplateId]);

  const listQuery = useQuery({
    queryKey: ['sign', 'templates', 'list', tab, ''],
    queryFn: () =>
      signApi.listTemplates({
        ...(tab === 'all' ? {} : { status: tab as SignTemplateStatus }),
        limit: 100,
      }),
    refetchInterval: (query) => shouldPollTemplateList(query.state.data),
  });

  const baseItems: readonly SignTemplateSummary[] = listQuery.data?.items ?? [];
  const trimmedSearchQuery = searchQuery.trim();
  const serverSearchQuery = useQuery({
    queryKey: ['sign', 'templates', 'list-overflow', tab, trimmedSearchQuery],
    queryFn: () =>
      signApi.listTemplates({
        ...(tab === 'all' ? {} : { status: tab as SignTemplateStatus }),
        query: trimmedSearchQuery.slice(0, 120),
        limit: 100,
      }),
    enabled: baseItems.length >= 100 && trimmedSearchQuery.length > 0,
    refetchInterval: (query) => shouldPollTemplateList(query.state.data),
  });

  const items: readonly SignTemplateSummary[] = useMemo(() => {
    const extra = serverSearchQuery.data?.items;
    if (!extra || extra.length === 0) return baseItems;
    const seen = new Set(baseItems.map((item) => item.id));
    const merged = [...baseItems];
    for (const item of extra) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        merged.push(item);
      }
    }
    return merged;
  }, [baseItems, serverSearchQuery.data?.items]);
  const resolvedSelectedId =
    selectedId &&
    (items.length === 0 || items.some((item) => item.id === selectedId) || pendingCreatedIdRef.current === selectedId)
      ? selectedId
      : (items[0]?.id ?? null);

  useEffect(() => {
    if (pendingCreatedIdRef.current && items.some((item) => item.id === pendingCreatedIdRef.current)) {
      pendingCreatedIdRef.current = null;
    }
    if (!selectedId && items.length > 0) {
      setSelectedId(items[0]!.id);
    } else if (
      selectedId &&
      items.length > 0 &&
      !items.some((item) => item.id === selectedId) &&
      pendingCreatedIdRef.current !== selectedId
    ) {
      setSelectedId(items[0]!.id);
    }
  }, [items, selectedId]);

  const detailQuery = useQuery({
    queryKey: ['sign', 'templates', 'detail', resolvedSelectedId],
    queryFn: () => signApi.getTemplate(resolvedSelectedId!),
    enabled: Boolean(resolvedSelectedId),
    refetchInterval: (query) => shouldPollTemplateDetail(query.state.data),
  });

  const quickPreviewDetailQuery = useQuery({
    queryKey: ['sign', 'templates', 'detail', quickPreviewTarget?.id ?? null],
    queryFn: () => signApi.getTemplate(quickPreviewTarget!.id),
    enabled: Boolean(quickPreviewTarget),
  });

  // A deep-linked UUID the org cannot read is let go once the list loaded without it (#8486).
  const dropDeepLinkedTemplate = shouldDropDeepLinkedTemplate({
    pendingId: pendingCreatedIdRef.current,
    selectedId,
    listLoaded: listQuery.isSuccess,
    listIds: items.map((item) => item.id),
    detailError: detailQuery.error,
  });
  useEffect(() => {
    if (!dropDeepLinkedTemplate) return;
    const droppedId = pendingCreatedIdRef.current;
    pendingCreatedIdRef.current = null;
    setSelectedId(items[0]?.id ?? null);
    // Clear `?template=<uuid>` too (replace, no new history entry), so a reload does not open the dropped id (#8552).
    const nextSearch = signTemplatesSearchAfterDrop({ template: deepLinkTemplateId ?? undefined }, droppedId);
    if (nextSearch && slug) {
      appliedDeepLinkRef.current = null;
      void navigate({
        to: '/$slug/sign/templates',
        params: { slug },
        search: nextSearch,
        replace: true,
        resetScroll: false,
      });
    }
  }, [dropDeepLinkedTemplate, items, deepLinkTemplateId, slug, navigate]);

  const detail = detailQuery.data ?? null;
  // Evaluate list cards strictly from list summaries so card badges and the "Needs review"
  // filter stay 100% independent of which template card is currently selected.
  const libraryHealth = useMemo(
    () => summarizeLibraryHealth(items, { nowMs: healthNowMs }),
    [items, healthNowMs],
  );
  const libraryInsights = useMemo(
    () => analyzeTemplateLibraryInsights(items, { nowMs: healthNowMs }),
    [items, healthNowMs],
  );
  // Detail pane evaluates exact per-role and required-signature health from full roles and fields.
  const selectedDetailHealth = useMemo(() => {
    if (!detail) return null;
    return evaluateTemplateHealth(
      {
        id: detail.template.id,
        status: detail.template.status,
        inspectStatus: detail.template.inspectStatus,
        documents: detail.documents,
        roleCount: detail.roles.length,
        nonCcRoleCount: detail.roles.filter((r) => r.signerRole !== 'cc').length,
        fieldCount: detail.fields.length,
        directLink: detail.directLink ? { enabled: detail.directLink.enabled } : null,
        createdAt: detail.template.createdAt,
        updatedAt: detail.template.updatedAt,
        roles: detail.roles,
        fields: detail.fields,
      },
      { nowMs: healthNowMs },
    );
  }, [detail, healthNowMs]);
  const filterableItems = useMemo(() => {
    if (!detail) return items;
    const detailRoleLabels = detail.roles.map((r) => r.roleLabel);
    return items.map((item) =>
      item.id === detail.template.id ? { ...item, roleLabels: detailRoleLabels } : item,
    );
  }, [items, detail]);
  const filterCounts = useMemo(() => computeTemplateFilterCounts(filterableItems), [filterableItems]);
  const recentTemplates = useMemo(() => selectRecentTemplates(items), [items]);
  const baseVisibleItems = useMemo(
    () =>
      filterAndSortTemplates(filterableItems, {
        query: searchQuery,
        filter: quickFilter,
        sort: sortMode,
        pinnedTemplateId: needsReviewOnly || insightsFilter !== 'all' ? null : deepLinkTemplateId,
      }),
    [filterableItems, searchQuery, quickFilter, sortMode, deepLinkTemplateId, needsReviewOnly, insightsFilter],
  );
  const visibleItems = useMemo(() => {
    const afterReview = needsReviewOnly
      ? filterTemplatesNeedingReview(baseVisibleItems, libraryHealth.healthById)
      : baseVisibleItems;
    return filterTemplatesByInsight(afterReview, insightsFilter, libraryInsights);
  }, [baseVisibleItems, needsReviewOnly, libraryHealth.healthById, insightsFilter, libraryInsights]);
  const quickMatch = useMemo(
    () => suggestTemplateQuickMatch(filterableItems, searchQuery),
    [filterableItems, searchQuery],
  );
  // The tidy panel's "Open template": move focus to the opened template's heading once its detail shows.
  const detailHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const pendingDetailFocusIdRef = useRef<string | null>(null);
  const shownDetailId = detail?.template.id ?? null;
  useEffect(() => {
    if (!shownDetailId || pendingDetailFocusIdRef.current !== shownDetailId) return;
    pendingDetailFocusIdRef.current = null;
    detailHeadingRef.current?.focus();
  }, [shownDetailId]);
  const detailMergeVars = detail?.template.mergeVariables ?? [];

  const hasOrgAppsQuery = Boolean(
    (orpc as { org?: { apps?: { queryOptions?: () => unknown } } }).org?.apps?.queryOptions,
  );
  const orgAppsQuery = useQuery(
    hasOrgAppsQuery
      ? {
          ...orpc.org.apps.queryOptions(),
          enabled: instOpen && detailMergeVars.length > 0,
        }
      : {
          queryKey: ['org', 'apps', 'noop'],
          queryFn: async () => null,
          enabled: false,
        },
  );
  const crmEnabled = Boolean(orgAppsQuery.data?.apps.find((a) => a.id === 'crm')?.effective === true);

  const hasCrmContactsQuery = Boolean(
    (orpc as { crm?: { contacts?: { list?: { queryOptions?: (args: unknown) => unknown } } } }).crm?.contacts?.list
      ?.queryOptions,
  );
  const crmContactsQuery = useQuery(
    hasCrmContactsQuery
      ? {
          ...orpc.crm.contacts.list.queryOptions({ input: { limit: 50 } }),
          enabled: instOpen && detailMergeVars.length > 0 && crmEnabled,
          retry: false,
        }
      : {
          queryKey: ['crm', 'contacts', 'list', 'noop'],
          queryFn: async () => null,
          enabled: false,
        },
  );
  const hasCrmQuotesQuery = Boolean(
    (orpc as { crm?: { quotes?: { list?: { queryOptions?: (args: unknown) => unknown } } } }).crm?.quotes?.list
      ?.queryOptions,
  );
  const crmQuotesQuery = useQuery(
    hasCrmQuotesQuery
      ? {
          ...orpc.crm.quotes.list.queryOptions({ input: { limit: 50 } }),
          enabled: instOpen && detailMergeVars.length > 0 && crmEnabled,
          retry: false,
        }
      : {
          queryKey: ['crm', 'quotes', 'list', 'noop'],
          queryFn: async () => null,
          enabled: false,
        },
  );
  const hasCrmSalesOrdersQuery = Boolean(
    (orpc as { crm?: { salesOrders?: { list?: { queryOptions?: (args: unknown) => unknown } } } }).crm?.salesOrders
      ?.list?.queryOptions,
  );
  const crmSalesOrdersQuery = useQuery(
    hasCrmSalesOrdersQuery
      ? {
          ...orpc.crm.salesOrders.list.queryOptions({ input: { limit: 50 } }),
          enabled: instOpen && detailMergeVars.length > 0 && crmEnabled,
          retry: false,
        }
      : {
          queryKey: ['crm', 'salesOrders', 'list', 'noop'],
          queryFn: async () => null,
          enabled: false,
        },
  );

  useEffect(() => {
    if (!detailQuery.isFetching && pendingDetailRetryFocusRef.current) {
      pendingDetailRetryFocusRef.current = false;
      if (detailQuery.error) {
        detailRetryBtnRef.current?.focus();
      }
    }
  }, [detailQuery.isFetching, detailQuery.error]);

  const bundleDocuments = useMemo<SignTemplateDocumentSummary[]>(() => {
    if (!detail) return [];
    if (detail.documents && detail.documents.length > 0) {
      return detail.documents;
    }
    return [
      {
        id: null,
        docIndex: 1,
        title: detail.template.title,
        fileId: detail.template.sourceFileId,
        sourceSha256: detail.template.sourceSha256,
        sourceDocxFileId: detail.template.sourceDocxFileId ?? null,
        sourceDocxSha256: detail.template.sourceDocxSha256 ?? null,
        mergeVariables: detail.template.mergeVariables ?? [],
        inspectStatus: detail.template.inspectStatus,
        inspectError: detail.template.inspectError,
        pageCount: detail.template.pageCount,
        pageDimensions: detail.template.pageDimensions,
        detectedTags: detail.template.detectedTags ?? [],
        sizeBytes: null,
        createdAt: detail.template.createdAt,
        updatedAt: detail.template.updatedAt,
      },
    ];
  }, [detail]);

  const activeDoc = useMemo(
    () => bundleDocuments.find((d) => d.docIndex === activeDocIndex) ?? bundleDocuments[0] ?? null,
    [bundleDocuments, activeDocIndex],
  );

  const activePdfFileId = activeDoc?.fileId ?? detail?.template.sourceFileId;
  const pdfQuery = useQuery({
    queryKey: ['sign', 'templates', 'pdf', activePdfFileId],
    queryFn: () => downloadSignPdfBytes(activePdfFileId!),
    enabled: Boolean(activePdfFileId),
    staleTime: 60_000,
  });

  useEffect(() => {
    if (!resolvedSelectedId) {
      draftTracker.clearLoaded();
      return;
    }
    if (!detail) return;
    const sync = draftTracker.onDetailEffect(detail.template.id, detail.template.version);
    if (sync.kind === 'none') return;
    if (sync.kind === 'switched') {
      setMetaTitle(detail.template.title);
      setMetaDesc(detail.template.description ?? '');
      setMetaRouting(detail.template.routingMode);
      setMetaSubject(detail.template.subject ?? '');
      setMetaMessage(detail.template.message ?? '');
      setRolesDraft(toEditableRoles(detail.roles));
      setFieldHistory(createFieldHistory(toDraftFields(detail.fields)));
      setSelectedFieldId(null);
      setStudioOpen(false);
      setVySuggestedFields(null);
      setActiveDocIndex(1);
      setPageNumber(1);
      setDetectedPages(null);
      setFreshDirectUrl(null);
      setDryRunOpen(false);
      setFieldResponsesOpen(false);
      const firstNonCc = detail.roles.find((r) => r.signerRole !== 'cc');
      setActiveRoleId(firstNonCc?.id ?? '');
      return;
    }
    if (sync.syncRoles) {
      setRolesDraft(toEditableRoles(detail.roles));
      const nonCcRoles = detail.roles.filter((r) => r.signerRole !== 'cc');
      const nonCcIds = new Set(nonCcRoles.map((r) => r.id));
      setActiveRoleId((prev) => (prev && nonCcIds.has(prev) ? prev : nonCcRoles[0]?.id ?? ''));
    }
    if (sync.syncFields) {
      const nextFields = toDraftFields(detail.fields);
      setFieldHistory(createFieldHistory(nextFields));
      setSelectedFieldId((prev) => (prev && nextFields.some((f) => f.localId === prev) ? prev : null));
    }
    if (bundleDocuments.length > 0 && activeDocIndex > bundleDocuments.length) {
      setActiveDocIndex(bundleDocuments.length);
      setPageNumber(1);
    }
  }, [resolvedSelectedId, detail, draftTracker, bundleDocuments.length, activeDocIndex]);

  const invalidateTemplates = async (id?: string) => {
    // The list, overflow search hits, the tidy-up panel's list and role check (Slice 80, #8552:
    // a field save clears its stale flag) and the template's detail.
    for (const queryKey of signTemplateChangeQueryKeys(id)) {
      await queryClient.invalidateQueries({ queryKey });
    }
    await queryClient.invalidateQueries({ queryKey: ['sign', 'templates', 'list-overflow'] });
  };

  const handleCreateFileChange = async (file: File | null) => {
    const token = ++createPickTokenRef.current;
    setCreateFile(null);
    setCreateDriveImported(null);
    setCreateError(null);
    setCreateDocxStatus('idle');
    setCreateDocxResult(null);
    if (!file) {
      setCreateInspecting(false);
      return;
    }
    setCreateInspecting(true);
    const checked = await inspectSelectedSignUploadFile(file);
    if (!mountedRef.current || createPickTokenRef.current !== token) return;
    setCreateInspecting(false);
    if (!checked.ok) {
      setCreateError(tSign(checked.errorKey));
      setCreateFile(null);
      return;
    }
    setCreateFile(file);
    setCreateTitle((prev) => (prev.trim() ? prev : checked.fallbackTitle));
    if (checked.kind === 'docx') {
      setCreateDocxStatus('converting');
      try {
        const converted = await convertSignDocx(file, slug ?? undefined);
        if (!mountedRef.current || createPickTokenRef.current !== token) return;
        setCreateDocxResult(converted);
        setCreateDocxStatus('ready');
      } catch (err) {
        if (!mountedRef.current || createPickTokenRef.current !== token) return;
        setCreateFile(null);
        setCreateDocxStatus('error');
        setCreateError(errorMessage(err));
      }
    }
  };

  const createMutation = useMutation({
    mutationFn: async (vars: {
      capturedSlug: string | undefined;
      file: File | null;
      converted: SignDocxConvertCompletedResult | null;
      driveImported: SignDriveImportCompletedResult | null;
    }) => {
      if (vars.driveImported) {
        return {
          created: await signApi.createTemplate({
            title: createTitle.trim(),
            description: createDesc.trim() || null,
            routingMode: createRouting,
            subject: createSubject.trim() || null,
            message: createMessage.trim() || null,
            sourceFileId: vars.driveImported.fileId,
            ...(vars.driveImported.sourceDocxFileId ? { sourceDocxFileId: vars.driveImported.sourceDocxFileId } : {}),
            ...(vars.driveImported.sourceDocxSha256 ? { sourceDocxSha256: vars.driveImported.sourceDocxSha256 } : {}),
          }),
          warnings: vars.driveImported.warnings,
        };
      }
      if (vars.converted) {
        return {
          created: await signApi.createTemplate({
            title: createTitle.trim(),
            description: createDesc.trim() || null,
            routingMode: createRouting,
            subject: createSubject.trim() || null,
            message: createMessage.trim() || null,
            sourceFileId: vars.converted.fileId,
            ...(vars.converted.sourceDocxFileId ? { sourceDocxFileId: vars.converted.sourceDocxFileId } : {}),
            sourceDocxSha256: vars.converted.sourceDocxSha256,
          }),
          warnings: vars.converted.warnings,
        };
      }
      if (!vars.file || isSignDocxFile(vars.file)) {
        throw new Error(t('pdfFileLabel'));
      }
      const uploaded = await uploadSignPdf(vars.file, vars.capturedSlug ?? undefined);
      return {
        created: await signApi.createTemplate({
          title: createTitle.trim(),
          description: createDesc.trim() || null,
          routingMode: createRouting,
          subject: createSubject.trim() || null,
          message: createMessage.trim() || null,
          sourceFileId: uploaded.fileId,
        }),
        warnings: [] as SignDocxToPdfWarning[],
      };
    },
    onSuccess: async ({ created: res, warnings }, vars) => {
      if (!isSameActiveOrgContext(vars.capturedSlug)) return;
      setCreateOpen(false);
      setCreateTitle('');
      setCreateDesc('');
      setCreateSubject('');
      setCreateMessage('');
      setCreateFile(null);
      setCreateDriveImported(null);
      setCreateError(null);
      setCreateDocxStatus('idle');
      setCreateDocxResult(null);
      setCreatedDocxNotice(warnings.length > 0 ? { templateId: res.templateId, warnings } : null);
      pendingCreatedIdRef.current = res.templateId;
      const nextFilters = nextFiltersAfterTemplateCreate(tab);
      if (nextFilters.tab !== tab) {
        setTab(nextFilters.tab);
      }
      setSearchQuery(nextFilters.searchQuery);
      setQuickFilter('all');
      setNeedsReviewOnly(false);
      setInsightsFilter('all');
      setSelectedId(res.templateId);
      await invalidateTemplates(res.templateId);
      if (!isSameActiveOrgContext(vars.capturedSlug)) return;
      toast(warnings.length > 0 ? tSign('docxWarningBanner') : t('savedToast'));
    },
    onError: (err, vars) => {
      if (!isSameActiveOrgContext(vars.capturedSlug)) return;
      setCreateError(errorMessage(err));
    },
  });

  const updateMutation = useMutation({
    mutationFn: (patch: { templateId?: string; status?: 'draft' | 'active'; routingMode?: SignRoutingMode; includeMeta?: boolean }) =>
      signApi.updateTemplate({
        templateId: patch.templateId ?? detail!.template.id,
        ...(patch.includeMeta
          ? {
              title: metaTitle.trim(),
              description: metaDesc.trim() || null,
              routingMode: metaRouting,
              subject: metaSubject.trim() || null,
              message: metaMessage.trim() || null,
            }
          : patch.routingMode
            ? { routingMode: patch.routingMode }
            : {}),
        ...(patch.status ? { status: patch.status } : {}),
      }),
    onSuccess: async (res) => {
      if (res.status === 'draft') {
        setFreshDirectUrl(null);
      }
      await invalidateTemplates(res.templateId);
      toast(t('savedToast'));
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const rolesMutation = useMutation({
    mutationFn: (vars: {
      templateId: string;
      rolesRev: number;
      routingMode?: SignRoutingMode;
      roles: Array<{
        id?: string;
        roleKey: string;
        signerRole: SignSignerRole;
        roleLabel: string;
        routingOrder: number;
        deliveryMode: SignDeliveryMode;
        requireEmailOtp: boolean;
        fixedUserId?: string | null;
      }>;
    }) => signApi.setTemplateRoles(vars.templateId, vars.roles, vars.routingMode),
    onSuccess: async (res, vars) => {
      if (draftTracker.getLoadedTemplateId() === res.templateId) {
        if (draftTracker.acceptSavedRoles(res.templateId, vars.rolesRev, res.version)) {
          setRolesDraft(toEditableRoles(res.roles));
        }
        const nonCcRoles = res.roles.filter((r) => r.signerRole !== 'cc');
        const nonCcIds = new Set(nonCcRoles.map((r) => r.id));
        setFieldHistory((prev) => {
          const filtered = prev.present.filter((f) => nonCcIds.has(f.signerId));
          if (filtered.length !== prev.present.length) {
            draftTracker.markFieldsEdited(res.templateId);
            return pushFieldHistory(prev, filtered);
          }
          return prev;
        });
        setActiveRoleId((prev) => (prev && nonCcIds.has(prev) ? prev : nonCcRoles[0]?.id ?? ''));
        if (!hasDirectLinkEligibleRoles(res.roles, vars.routingMode ?? detail?.template.routingMode ?? metaRouting)) {
          setFreshDirectUrl(null);
        }
      }
      await invalidateTemplates(res.templateId);
      toast(t('savedRolesToast'));
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const [templateIntakeCheckResult, setTemplateIntakeCheckResult] = useState<{
    templateId: string;
    result: SignIntakeCheckResult;
  } | null>(null);
  const [templateIntakeCheckError, setTemplateIntakeCheckError] = useState<{
    templateId: string;
    message: string;
  } | null>(null);
  const templateIntakeCheckMutation = useMutation({
    mutationFn: (vars: { templateId: string; language: 'vi' | 'en' }) => signApi.checkIntake(vars),
    onSuccess: (result, vars) => {
      setTemplateIntakeCheckError(null);
      setTemplateIntakeCheckResult({ templateId: vars.templateId, result });
    },
    onError: (err, vars) => {
      setTemplateIntakeCheckError({ templateId: vars.templateId, message: errorMessage(err) });
    },
  });

  const fieldsMutation = useMutation({
    mutationFn: (vars: {
      templateId: string;
      fieldsRev: number;
      fields: Array<{
        templateRoleId: string;
        docIndex?: number;
        fieldType: SignFieldType;
        pageNumber: number;
        xNorm: number;
        yNorm: number;
        wNorm: number;
        hNorm: number;
        label: string | null;
        required: boolean;
        fontSizePt: number | null;
        options?: string[] | SignPricingTableConfig | null;
        fieldKey?: string | null;
        condition?: SignFieldCondition | null;
        formula?: SignFieldFormula | null;
      }>;
    }) => signApi.setTemplateFields(vars.templateId, vars.fields),
    onSuccess: async (res, vars) => {
      draftTracker.markFieldsSavedClean(res.templateId, vars.fieldsRev);
      await invalidateTemplates(res.templateId);
      const fresh = queryClient.getQueryData<SignTemplateDetail>(['sign', 'templates', 'detail', res.templateId]);
      if (fresh && draftTracker.acceptSavedFields(res.templateId, vars.fieldsRev, fresh.template.version)) {
        const nextFields = toDraftFields(fresh.fields);
        setFieldHistory(createFieldHistory(nextFields));
        setSelectedFieldId((prev) => (prev && nextFields.some((f) => f.localId === prev) ? prev : null));
      }
      toast(t('savedFieldsToast'));
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const archiveMutation = useMutation({
    mutationFn: (templateId: string) => signApi.archiveTemplate(templateId),
    onSuccess: async (res) => {
      setArchiveOpen(false);
      if (draftTracker.getLoadedTemplateId() === res.templateId) {
        setFreshDirectUrl(null);
      }
      await invalidateTemplates(res.templateId);
      toast(t('savedToast'));
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const directLinkSetMutation = useMutation({
    mutationFn: (input: {
      templateId: string;
      enabled: boolean;
      requireEmailOtp?: boolean;
      listedOnPublicHub?: boolean;
      intakeSchema?: SignDirectIntakeField[] | null;
    }) => signApi.setTemplateDirectLink(input),
    onSuccess: async (res, vars) => {
      if (draftTracker.getLoadedTemplateId() === vars.templateId) {
        if (res.token) setFreshDirectUrl(buildDirectSigningUrl(res.token));
        else if (!res.enabled) setFreshDirectUrl(null);
      }
      await invalidateTemplates(vars.templateId);
      toast(t('directLinkUpdatedToast'));
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const directLinkRotateMutation = useMutation({
    mutationFn: (input: { templateId: string; requireEmailOtp?: boolean; listedOnPublicHub?: boolean }) =>
      signApi.rotateTemplateDirectLink(input),
    onSuccess: async (res, vars) => {
      if (draftTracker.getLoadedTemplateId() === vars.templateId && res.token) {
        setFreshDirectUrl(buildDirectSigningUrl(res.token));
      }
      await invalidateTemplates(vars.templateId);
      toast(t('directLinkUpdatedToast'));
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const vySuggestFieldsMutation = useMutation({
    mutationFn: (input: { templateId: string; language: 'vi' | 'en'; omitTitle?: boolean }) =>
      signApi.suggestTemplateFields(input),
    onSuccess: (res, vars) => {
      setVySuggestedFields({
        templateId: vars.templateId,
        source: res.source,
        fields: res.fields,
      });
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const buildStarterFormFields = (pageCount: number, isEn: boolean) => {
    const lastPage = Math.max(1, pageCount || 1);
    return [
      {
        fieldKey: 'full_name',
        fieldType: 'text' as const,
        pageNumber: 1,
        xNorm: 0.08,
        yNorm: 0.22,
        wNorm: 0.4,
        hNorm: 0.045,
        label: isEn ? 'Full name' : 'Họ và tên',
        required: true,
        fontSizePt: null,
      },
      {
        fieldKey: 'phone',
        fieldType: 'text' as const,
        pageNumber: 1,
        xNorm: 0.52,
        yNorm: 0.22,
        wNorm: 0.38,
        hNorm: 0.045,
        label: isEn ? 'Phone number' : 'Số điện thoại',
        required: true,
        fontSizePt: null,
      },
      {
        fieldKey: 'cccd',
        fieldType: 'text' as const,
        pageNumber: 1,
        xNorm: 0.08,
        yNorm: 0.29,
        wNorm: 0.4,
        hNorm: 0.045,
        label: isEn ? 'National ID' : 'Số CCCD / CMND',
        required: false,
        fontSizePt: null,
      },
      {
        fieldKey: 'date',
        fieldType: 'date' as const,
        pageNumber: lastPage,
        xNorm: 0.08,
        yNorm: 0.76,
        wNorm: 0.26,
        hNorm: 0.045,
        label: isEn ? 'Signing date' : 'Ngày ký',
        required: true,
        fontSizePt: null,
      },
      {
        fieldKey: 'signature',
        fieldType: 'signature' as const,
        pageNumber: lastPage,
        xNorm: 0.56,
        yNorm: 0.74,
        wNorm: 0.32,
        hNorm: 0.11,
        label: isEn ? 'Signature' : 'Chữ ký',
        required: true,
        fontSizePt: null,
      },
    ];
  };

  const handleApplyVySuggestedFields = async (currentDetail: SignTemplateDetail) => {
    if (!canWriteSign || !vySuggestedFields || vySuggestedFields.templateId !== currentDetail.template.id) return;
    const capturedSlug = slug;
    const templateId = currentDetail.template.id;
    const rolesRev = draftTracker.getRolesRevision(templateId);
    const fieldsRev = draftTracker.getFieldsRevision(templateId);
    let rolesUpdated = false;
    try {
      let targetRole = currentDetail.roles.find((r) => r.signerRole !== 'cc' && !r.fixedUserId) ?? null;
      if (!targetRole) {
        const savedRoles = await signApi.setTemplateRoles(templateId, [
          {
            roleKey: 'r1',
            signerRole: 'signer',
            roleLabel: t('twoWayGuestDefaultLabel'),
            routingOrder: 1,
            deliveryMode: 'link',
            requireEmailOtp: false,
            fixedUserId: null,
          },
        ]);
        rolesUpdated = true;
        targetRole = savedRoles.roles.find((r) => r.signerRole !== 'cc' && !r.fixedUserId) ?? null;
      }
      if (!targetRole) return;
      const payload = vySuggestedFields.fields.map((f) => ({
        templateRoleId: targetRole.id,
        fieldKey: f.fieldKey,
        fieldType: f.fieldType,
        pageNumber: f.pageNumber,
        xNorm: f.xNorm,
        yNorm: f.yNorm,
        wNorm: f.wNorm,
        hNorm: f.hNorm,
        label: f.label,
        required: f.required,
        fontSizePt: null,
      }));
      await signApi.setTemplateFields(templateId, payload);
      if (!isSameActiveOrgContext(capturedSlug)) return;
      draftTracker.markFieldsSavedClean(templateId, fieldsRev);
      setVySuggestedFields(null);
      await invalidateTemplates(templateId);
      const fresh = queryClient.getQueryData<SignTemplateDetail>(['sign', 'templates', 'detail', templateId]);
      if (fresh) {
        if (rolesUpdated && draftTracker.acceptSavedRoles(templateId, rolesRev, fresh.template.version)) {
          setRolesDraft(toEditableRoles(fresh.roles));
          const nonCc = fresh.roles.filter((r) => r.signerRole !== 'cc');
          const nonCcIds = new Set(nonCc.map((r) => r.id));
          setActiveRoleId((prev) => (prev && nonCcIds.has(prev) ? prev : (nonCc[0]?.id ?? '')));
        }
        if (draftTracker.acceptSavedFields(templateId, fieldsRev, fresh.template.version)) {
          const nextFields = toDraftFields(fresh.fields);
          setFieldHistory(createFieldHistory(nextFields));
          setSelectedFieldId((prev) => (prev && nextFields.some((f) => f.localId === prev) ? prev : null));
        }
      }
      toast(t('vySuggestFieldsApplied', { count: String(payload.length) }));
    } catch (err) {
      if (isSameActiveOrgContext(capturedSlug)) {
        toast(errorMessage(err), 'error');
      }
    }
  };

  const handleQuickDirectForm = async (currentDetail: SignTemplateDetail) => {
    if (!canWriteSign || quickDirectFormPending) return;
    const capturedSlug = slug;
    const templateId = currentDetail.template.id;
    const rolesRev = draftTracker.getRolesRevision(templateId);
    const fieldsRev = draftTracker.getFieldsRevision(templateId);
    let rolesUpdated = false;
    let fieldsUpdated = false;
    setQuickDirectFormPending(true);
    try {
      const nonCcRoles = currentDetail.roles.filter((r) => r.signerRole !== 'cc');
      const unfixedRoles = nonCcRoles.filter((r) => !r.fixedUserId);
      let externalRole = unfixedRoles.length === 1 && nonCcRoles.length <= 2 ? unfixedRoles[0] : null;
      if (!externalRole) {
        const savedRoles = await signApi.setTemplateRoles(templateId, [
          {
            roleKey: 'r1',
            signerRole: 'signer',
            roleLabel: t('twoWayGuestDefaultLabel'),
            routingOrder: 1,
            deliveryMode: 'link',
            requireEmailOtp: false,
            fixedUserId: null,
          },
        ]);
        rolesUpdated = true;
        externalRole = savedRoles.roles.find((r) => r.signerRole !== 'cc' && !r.fixedUserId) ?? null;
      }
      if (!externalRole) return;

      const hasExternalFields = currentDetail.fields.some((f) => f.templateRoleId === externalRole.id);
      if (!hasExternalFields) {
        const starter = buildStarterFormFields(currentDetail.template.pageCount ?? 1, locale === 'en');
        await signApi.setTemplateFields(
          templateId,
          starter.map((f) => ({ ...f, templateRoleId: externalRole.id })),
        );
        fieldsUpdated = true;
      }

      if (currentDetail.template.status === 'draft') {
        await signApi.updateTemplate({ templateId, status: 'active' });
      }

      const dl = await signApi.setTemplateDirectLink({
        templateId,
        enabled: true,
        requireEmailOtp: false,
      });

      if (!isSameActiveOrgContext(capturedSlug)) return;
      if (fieldsUpdated) {
        draftTracker.markFieldsSavedClean(templateId, fieldsRev);
      }
      if (dl.token) {
        const directUrl = buildDirectSigningUrl(dl.token);
        setFreshDirectUrl(directUrl);
        if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          void navigator.clipboard.writeText(directUrl).catch(() => undefined);
        }
      }
      await invalidateTemplates(templateId);
      const fresh = queryClient.getQueryData<SignTemplateDetail>(['sign', 'templates', 'detail', templateId]);
      if (fresh) {
        if (rolesUpdated && draftTracker.acceptSavedRoles(templateId, rolesRev, fresh.template.version)) {
          setRolesDraft(toEditableRoles(fresh.roles));
          const nonCc = fresh.roles.filter((r) => r.signerRole !== 'cc');
          const nonCcIds = new Set(nonCc.map((r) => r.id));
          setActiveRoleId((prev) => (prev && nonCcIds.has(prev) ? prev : (nonCc[0]?.id ?? '')));
        }
        if (fieldsUpdated && draftTracker.acceptSavedFields(templateId, fieldsRev, fresh.template.version)) {
          const nextFields = toDraftFields(fresh.fields);
          setFieldHistory(createFieldHistory(nextFields));
          setSelectedFieldId((prev) => (prev && nextFields.some((f) => f.localId === prev) ? prev : null));
        }
      }
      toast(t('quickDirectFormDone'));
    } catch (err) {
      if (isSameActiveOrgContext(capturedSlug)) {
        toast(errorMessage(err), 'error');
      }
    } finally {
      if (isSameActiveOrgContext(capturedSlug)) {
        setQuickDirectFormPending(false);
      }
    }
  };

  const hasMeQuery = Boolean((orpc as { me?: { get?: { queryOptions?: () => unknown } } }).me?.get?.queryOptions);
  const meQuery = useQuery(
    hasMeQuery
      ? orpc.me.get.queryOptions()
      : { queryKey: ['me', 'get', 'noop'], queryFn: async () => null, enabled: false },
  );
  const hasOrgQuery = Boolean((orpc as { org?: { get?: { queryOptions?: () => unknown } } }).org?.get?.queryOptions);
  const orgQuery = useQuery(
    hasOrgQuery
      ? orpc.org.get.queryOptions()
      : { queryKey: ['org', 'get', 'noop'], queryFn: async () => null, enabled: false },
  );
  const brandingOrpc = (orpc as { sign?: { branding?: typeof orpc.sign.branding } } | undefined)?.sign?.branding;
  const signBrandingQuery = useQuery(
    brandingOrpc
      ? {
          ...brandingOrpc.get.queryOptions({ input: {} }),
          enabled: Boolean(slug),
          staleTime: 60_000,
          retry: false,
        }
      : {
          queryKey: ['sign', 'branding', 'get', 'noop'],
          queryFn: async () => ({ configured: false, branding: null }),
          enabled: false,
        },
  );
  const roleHere = meQuery.data?.orgs.find((o) => o.slug === slug)?.role ?? orgQuery.data?.role ?? null;
  const canWriteSign = Boolean(meQuery.data || orgQuery.data) && Boolean(roleHere && roleHere !== 'viewer');
  const defaultPartyAName = meQuery.data?.orgs.find((o) => o.slug === slug)?.name ?? '';

  const canEditTemplateSharedSummary = useMemo(() => {
    if (!detail || detail.template.status === 'archived') return false;
    const me = meQuery.data;
    if (!me) return true;
    const orgSummary = me.orgs.find((o) => o.slug === slug);
    if (!orgSummary) return false;
    if (orgSummary.role === 'owner' || orgSummary.role === 'admin') return true;
    return orgSummary.role === 'member' && me.userId === detail.template.createdBy;
  }, [detail, meQuery.data, slug]);

  const templateSharedSummaryMutation = useMutation({
    mutationFn: (vars: {
      templateId: string;
      shareSummaryWithSigners: boolean;
      sharedSummary: SignSharedSummary | null;
    }) => signApi.setTemplateSharedSummary(vars),
    onSuccess: async (_res, vars) => {
      await invalidateTemplates(vars.templateId);
      toast(tSign('sharedSummary.savedToast'));
    },
    onError: (err) => toast(errorMessage(err), 'error'),
  });

  const setTemplateApproversMutation = useSetTemplateApproversMutation();

  const handleSaveTemplateApprovers = async (
    templateId: string,
    input: { approvalMode: SignApprovalMode; approvers: Array<{ userId: string; stepOrder: number }> },
  ) => {
    try {
      await setTemplateApproversMutation.mutateAsync({ templateId, ...input });
      await invalidateTemplates(templateId);
      toast(t('approvers.savedToast'));
    } catch (err) {
      toast(errorMessage(err), 'error');
      throw err;
    }
  };

  const instantiateMutation = useMutation({
    mutationFn: async (vars: { capturedSlug: string | undefined }) => {
      if (!detail) throw new Error('No template selected');
      const recipients = detail.roles.flatMap((role) => {
        if (role.signerRole !== 'cc' && role.fixedUserId) return [];
        const rec = instRecipients[role.roleKey];
        const name = rec?.name.trim() ?? '';
        const email = rec?.email.trim() || null;
        const phone = rec?.phone.trim() || null;
        const deliveryMode = rec?.deliveryMode ?? role.deliveryMode;
        if (!name && role.signerRole === 'cc') return [];
        return [
          {
            roleKey: role.roleKey,
            name,
            email,
            phone,
            deliveryMode,
            requireEmailOtp: role.requireEmailOtp,
          },
        ];
      });
      const mergeVariables = detail.template.mergeVariables ?? [];
      const hasQuoteTable = hasQuoteTableMergeVariables(mergeVariables);
      const validQuoteItems = hasQuoteTable
        ? instQuoteItems.filter((row) => row.description.trim().length > 0)
        : [];
      const cleanStarterValues = Object.fromEntries(
        Object.entries(instStarterValues)
          .map(([k, v]) => [k, v.trim()] as const)
          .filter(([, v]) => v.length > 0),
      );
      const res = await signApi.instantiateTemplate({
        templateId: detail.template.id,
        title: instTitle.trim() || detail.template.title,
        autoSend: mergeVariables.length > 0 ? false : instAutoSend,
        recipients,
        ...(mergeVariables.length > 0 ? { mergeValues: instMergeValues } : {}),
        ...(detail.template.starterConfig && Object.keys(cleanStarterValues).length > 0
          ? { starterValues: cleanStarterValues }
          : {}),
        ...(validQuoteItems.length > 0
          ? { quoteItems: validQuoteItems, quoteCurrency: normalizeSignQuoteCurrency(instQuoteCurrency) }
          : {}),
      });
      return { res, capturedSlug: vars.capturedSlug };
    },
    onSuccess: async ({ res, capturedSlug }) => {
      if (!isSameActiveOrgContext(capturedSlug)) return;
      setInstError(null);
      await completeTemplateInstantiate({
        res,
        capturedSlug,
        isMounted: () => mountedRef.current,
        getActiveOrg: () => (typeof getCurrentOrg === 'function' ? getCurrentOrg() : null),
        getCurrentSlug: () => activeSlugRef.current,
        invalidateEnvelopes: () => queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] }),
        getEnvelope: (envelopeId) => signApi.getEnvelope(envelopeId),
        onCompletedLinks: (completed) => setInstCompleted(completed),
        onCloseDialog: () => setInstOpen(false),
        navigateToEnvelope: (targetSlug, envelopeId) =>
          navigate({ to: '/$slug/sign/envelopes/$id', params: { slug: targetSlug, id: envelopeId } }),
      });
    },
    onError: (err, vars) => {
      if (!isSameActiveOrgContext(vars.capturedSlug)) return;
      setInstError(errorMessage(err));
    },
  });

  const prefillMutation = useMutation({
    mutationFn: async (vars: { capturedSlug: string | undefined; mode: 'crm' | 'vy' }) => {
      if (!detail) throw new Error('No template selected');
      const sessionId = instSessionRef.current;
      const crmQuoteId = instCrmQuoteId;
      const crmSalesOrderId = instCrmSalesOrderId;
      const hasCrmRecord = Boolean(instCrmContactId || crmQuoteId || crmSalesOrderId);
      const trimmedNotes = instPrefillNotes.trim();
      const includeNotes = vars.mode === 'vy' || !hasCrmRecord;
      const res = await signApi.prefillTemplateVariables({
        templateId: detail.template.id,
        ...(instCrmContactId ? { crmContactId: instCrmContactId } : {}),
        ...(crmQuoteId ? { crmQuoteId } : {}),
        ...(crmSalesOrderId ? { crmSalesOrderId } : {}),
        ...(includeNotes && trimmedNotes ? { notes: trimmedNotes } : {}),
        ...(vars.mode === 'vy' ? { language: locale === 'en' ? 'en' : 'vi' } : {}),
      });
      return {
        res,
        capturedSlug: vars.capturedSlug,
        sessionId,
        crmQuoteId,
        crmSalesOrderId,
      };
    },
    onSuccess: ({ res, capturedSlug, sessionId, crmQuoteId, crmSalesOrderId }) => {
      if (!isSameActiveOrgContext(capturedSlug) || sessionId !== instSessionRef.current) return;
      setInstMergeValues((prev) => ({ ...prev, ...res.values }));
      if (res.quoteItems && res.quoteItems.length > 0) {
        const selectedOrderCurrency = crmSalesOrderId
          ? crmSalesOrdersQuery.data?.items.find((o) => o.id === crmSalesOrderId)?.currency
          : undefined;
        const selectedQuoteCurrency = crmQuoteId
          ? crmQuotesQuery.data?.items.find((q) => q.id === crmQuoteId)?.currency
          : undefined;
        const applied = applyPrefillQuoteTableResult({
          currentItems: instQuoteItems,
          currentCurrency: instQuoteCurrency,
          nextItems: res.quoteItems,
          prefillCurrency: res.quoteTotals?.currency,
          selectedSalesOrderCurrency: selectedOrderCurrency,
          selectedQuoteCurrency,
        });
        setInstQuoteItems(applied.items);
        setInstQuoteCurrency(applied.currency);
      }
      setInstPrefillAiSuggested(res.proposedByAi);
      setInstPrefillSummary(res.summary);
      setInstPrefillWarning(res.warning);
      const hasMatchedValues = Object.keys(res.values).length > 0 || (res.quoteItems?.length ?? 0) > 0;
      if (!hasMatchedValues) {
        toast(t('prefillNoMatchToast'));
        return;
      }
      toast(res.proposedByAi ? t('prefillAiToast') : t('prefillDeterministicToast'));
    },
    onError: (err, vars) => {
      if (!isSameActiveOrgContext(vars.capturedSlug)) return;
      toast(errorMessage(err), 'error');
    },
  });

  const openInstantiateDialog = () => {
    if (!detail) return;
    instSessionRef.current += 1;
    setInstTitle(detail.template.title);
    setInstAutoSend(false);
    setInstError(null);
    setInstCompleted(null);
    setInstCrmContactId('');
    setInstCrmQuoteId('');
    setInstCrmSalesOrderId('');
    setInstPrefillNotes('');
    setInstPrefillAiSuggested(false);
    setInstPrefillSummary(null);
    setInstPrefillWarning(null);
    const mergeVars = detail.template.mergeVariables ?? [];
    const nextVars: Record<string, string> = {};
    for (const v of mergeVars) {
      if (!v.startsWith('items.')) {
        nextVars[v] = '';
      }
    }
    setInstMergeValues(nextVars);
    setInstStarterValues({});
    setInstQuoteItems(hasQuoteTableMergeVariables(mergeVars) ? [createEmptyQuoteRow()] : []);
    setInstQuoteCurrency('VND');
    const nextRecipients: Record<string, RecipientDraft> = {};
    for (const r of detail.roles) {
      nextRecipients[r.roleKey] = {
        name: '',
        email: '',
        phone: '',
        deliveryMode: r.deliveryMode,
      };
    }
    setInstRecipients(nextRecipients);
    setInstOpen(true);
  };

  const overlaySigners = useMemo(() => (detail ? toOverlaySigners(detail.roles) : []), [detail]);
  const nonCcSavedRoles = useMemo(() => (detail ? detail.roles.filter((r) => r.signerRole !== 'cc') : []), [detail]);
  const fieldsForActiveDoc = useMemo(
    () => fieldsDraft.filter((f) => (f.docIndex ?? 1) === (activeDoc?.docIndex ?? 1)),
    [fieldsDraft, activeDoc?.docIndex],
  );
  const selectedField = useMemo(
    () => fieldsForActiveDoc.find((f) => f.localId === selectedFieldId) ?? null,
    [fieldsForActiveDoc, selectedFieldId],
  );
  const editable = detail ? detail.template.status !== 'archived' : false;
  const canOpenStudio = Boolean(
    detail &&
      canOpenTemplateStudio({
        status: detail.template.status,
        role: roleHere,
        canWriteSign,
      }),
  );
  const fieldsSaving = fieldsMutation.isPending;
  const fieldsEditable = editable && !fieldsSaving;
  const fieldsDirty = Boolean(detail && draftTracker.hasDirtyFields(detail.template.id));
  const effectivePageCount = activeDoc?.pageCount ?? detectedPages ?? 1;

  // Close Studio immediately if the template becomes non-editable or role is viewer.
  useEffect(() => {
    if (!canOpenStudio && studioOpen) {
      setStudioOpen(false);
    }
  }, [canOpenStudio, studioOpen]);

  // Honor `?studio=1` deep link once per org slug for writers only (viewers never open Studio).
  useEffect(() => {
    const wantsStudio =
      search.studio === '1' ||
      (typeof window !== 'undefined' && hasStudioQueryParam(window.location.search));
    if (!wantsStudio || !detail || !canOpenStudio) return;
    const key = slug ?? 'default';
    if (autoOpenedStudioForRef.current === key) return;
    autoOpenedStudioForRef.current = key;
    setStudioOpen(true);
  }, [search.studio, detail, canOpenStudio, slug]);

  // Complete a 1-click "Fix in Studio" jump from a template card once that template's detail loads.
  useEffect(() => {
    if (!pendingStudioTemplateId) return;
    if (resolvedSelectedId !== pendingStudioTemplateId || detailQuery.error) {
      setPendingStudioTemplateId(null);
      return;
    }
    if (detail && detail.template.id === pendingStudioTemplateId) {
      setPendingStudioTemplateId(null);
      if (canOpenStudio) {
        setStudioOpen(true);
      }
    }
  }, [pendingStudioTemplateId, resolvedSelectedId, detail, detailQuery.error, canOpenStudio]);

  const handleJumpToStudio = (templateId: string, triggerEl?: HTMLButtonElement | null) => {
    if (!canWriteSign || !roleHere || roleHere === 'viewer') return;
    if (triggerEl) studioTriggerRef.current = triggerEl;
    pendingCreatedIdRef.current = null;
    if (detail && detail.template.id === templateId && canOpenStudio) {
      setPendingStudioTemplateId(null);
      setStudioOpen(true);
      return;
    }
    setSelectedId(templateId);
    setPendingStudioTemplateId(templateId);
  };

  const openInstantiateRef = useRef(openInstantiateDialog);
  openInstantiateRef.current = openInstantiateDialog;

  useEffect(() => {
    if (!pendingInstantiateTemplateId) return;
    if (resolvedSelectedId !== pendingInstantiateTemplateId || detailQuery.error) {
      setPendingInstantiateTemplateId(null);
      return;
    }
    if (detail && detail.template.id === pendingInstantiateTemplateId) {
      setPendingInstantiateTemplateId(null);
      if (detail.template.status !== 'archived') {
        openInstantiateRef.current();
      }
    }
  }, [pendingInstantiateTemplateId, resolvedSelectedId, detail, detailQuery.error]);

  const handleUseTemplateFromQuickPreview = (templateId: string) => {
    if (!canWriteSign) return;
    setQuickPreviewTarget(null);
    pendingCreatedIdRef.current = null;
    if (detail && detail.template.id === templateId) {
      if (detail.template.status !== 'archived') {
        openInstantiateDialog();
      }
      return;
    }
    setSelectedId(templateId);
    setPendingInstantiateTemplateId(templateId);
  };
  const autoSendAllowed = detail ? canAutoSendTemplate(detail) : false;
  const detectedTags = activeDoc?.detectedTags ?? detail?.template.detectedTags ?? [];
  const tplTagPlan = useMemo(() => {
    const curDocIndex = activeDoc?.docIndex ?? 1;
    const effectiveExisting =
      detail && draftTracker.getLoadedTemplateId() !== detail.template.id
        ? toDraftFields(detail.fields).filter((f) => (f.docIndex ?? 1) === curDocIndex)
        : fieldsForActiveDoc;
    return planDetectedTagsForTemplateRoles({
      detectedTags,
      roles: nonCcSavedRoles,
      existingFields: effectiveExisting,
      pageCount: effectivePageCount,
    });
  }, [detail, activeDoc?.docIndex, detectedTags, nonCcSavedRoles, fieldsForActiveDoc, effectivePageCount, draftTracker]);

  const dryRunRoles = useMemo<readonly DryRunRoleInput[]>(() => {
    if (!dryRunOpen || !detail) return [];
    if (draftTracker.getLoadedTemplateId() === detail.template.id) {
      return rolesDraft.map((r) => ({
        id: r.id ?? r.localId,
        roleKey: r.roleKey,
        signerRole: r.signerRole,
        roleLabel: r.roleLabel?.trim() || r.roleKey || '',
        routingOrder: r.routingOrder,
        deliveryMode: r.deliveryMode,
        requireEmailOtp: r.signerRole === 'cc' ? false : r.requireEmailOtp,
        fixedUserId: r.signerRole === 'cc' ? null : (r.fixedUserId ?? null),
      }));
    }
    return detail.roles.map((r) => ({
      id: r.id,
      roleKey: r.roleKey,
      signerRole: r.signerRole,
      roleLabel: r.roleLabel,
      routingOrder: r.routingOrder,
      deliveryMode: r.deliveryMode,
      requireEmailOtp: r.requireEmailOtp,
      fixedUserId: r.fixedUserId ?? null,
    }));
  }, [dryRunOpen, detail, draftTracker, rolesDraft]);

  const dryRunFields = useMemo<readonly DryRunFieldInput[]>(() => {
    if (!dryRunOpen || !detail) return [];
    const source =
      draftTracker.getLoadedTemplateId() === detail.template.id ? fieldsDraft : toDraftFields(detail.fields);
    return source.map((df) => ({
      id: df.localId,
      signerId: df.signerId,
      docIndex: df.docIndex ?? 1,
      fieldKey: df.fieldKey ?? null,
      fieldType: df.fieldType,
      pageNumber: df.pageNumber,
      xNorm: df.xNorm,
      yNorm: df.yNorm,
      label: df.label,
      required: df.required,
      options: df.options,
      condition: df.condition ?? null,
      formula: df.formula ?? null,
    }));
  }, [dryRunOpen, detail, draftTracker, fieldsDraft]);

  const dryRunDocuments = useMemo<readonly DryRunDocumentInput[]>(
    () =>
      dryRunOpen
        ? bundleDocuments.map((doc) => ({
            id: doc.id,
            docIndex: doc.docIndex,
            title: doc.title,
            pageCount: doc.pageCount,
          }))
        : [],
    [dryRunOpen, bundleDocuments],
  );

  const defaultTplChoiceOptions = () => [
    tSign('fields.defaultOptionN', { index: '1' }),
    tSign('fields.defaultOptionN', { index: '2' }),
  ];

  const handleApplyDetectedTags = () => {
    if (!fieldsEditable || tplTagPlan.applicable.length === 0) return;
    const curDocIndex = activeDoc?.docIndex ?? 1;
    const placed: DraftFieldPlacement[] = tplTagPlan.applicable.map((item) => ({
      localId: `tpl-tag-${crypto.randomUUID()}`,
      docIndex: curDocIndex,
      signerId: item.signerId,
      fieldType: item.fieldType,
      pageNumber: item.pageNumber,
      xNorm: item.xNorm,
      yNorm: item.yNorm,
      wNorm: item.wNorm,
      hNorm: item.hNorm,
      label: item.label,
      required: item.required,
      proposedByAi: false,
      fontSizePt: null,
      options: isChoiceFieldType(item.fieldType)
        ? (item.options && item.options.length > 0 ? item.options : defaultTplChoiceOptions())
        : null,
    }));
    updateFieldsDraft((prev) => [...prev, ...placed]);
    setSelectedFieldId(placed[0]!.localId);
    setPageNumber(placed[0]!.pageNumber);
    toast(tSign('tags.appliedToast', { count: String(placed.length) }));
  };

  const handleAddField = (
    fieldType: SignFieldType,
    coords?: { pageNumber: number; xCenterNorm: number; yCenterNorm: number },
    labelOverride?: string,
  ) => {
    if (!fieldsEditable || !activeRoleId) return;
    const curDocIndex = activeDoc?.docIndex ?? 1;
    const localId = `tpl-field-${crypto.randomUUID()}`;
    updateFieldsDraft((prev) => {
      const existingOnDoc = prev.filter((f) => (f.docIndex ?? 1) === curDocIndex);
      const next = buildTemplateFieldDraft({
        localId,
        docIndex: curDocIndex,
        roleId: activeRoleId,
        fieldType,
        pageNumber,
        existingOnDoc,
        existingAll: prev,
        coords,
        labelOverride,
        defaultAttachmentLabel: tSign('fields.attachmentPresets.idCard'),
        defaultChoiceOptions: defaultTplChoiceOptions(),
      });
      return [...prev, next];
    });
    if (coords?.pageNumber && coords.pageNumber !== pageNumber) {
      setPageNumber(coords.pageNumber);
    }
    setSelectedFieldId(localId);
  };

  const handleAddAttachmentPack = (packKey: SignAttachmentChecklistPackKey) => {
    if (!fieldsEditable || !activeRoleId) return;
    const curDocIndex = activeDoc?.docIndex ?? 1;
    const presetKeys = SIGN_ATTACHMENT_CHECKLIST_PACKS[packKey];
    const labels = presetKeys.map((key) => tSign(`fields.attachmentPresets.${key}`));
    const planned = planAttachmentChecklistPack({
      signerId: activeRoleId,
      pageNumber,
      labels,
      existingFields: fieldsForActiveDoc,
    });
    if (planned.length === 0) return;
    const placed: DraftFieldPlacement[] = planned.map((item) => ({
      localId: `tpl-field-${crypto.randomUUID()}`,
      docIndex: curDocIndex,
      signerId: item.signerId,
      fieldType: 'attachment',
      pageNumber: item.pageNumber,
      xNorm: item.xNorm,
      yNorm: item.yNorm,
      wNorm: item.wNorm,
      hNorm: item.hNorm,
      label: item.label,
      required: true,
      proposedByAi: false,
      fontSizePt: null,
      options: null,
      fieldKey: item.fieldKey,
      condition: null,
      formula: null,
    }));
    updateFieldsDraft((prev) => [...prev, ...placed]);
    setSelectedFieldId(placed[0]!.localId);
    toast(
      tSign('fields.attachmentPackAddedToast', {
        pack: tSign(`fields.attachmentPacks.${packKey}`),
        count: String(placed.length),
      }),
    );
  };

  const handleInitialAllPrecedingPages = () => {
    if (!fieldsEditable || !activeRoleId || effectivePageCount < 2) return;
    const curDocIndex = activeDoc?.docIndex ?? 1;
    const plan = planInitialAllPrecedingPages({
      signerId: activeRoleId,
      pageCount: effectivePageCount,
      existingFields: fieldsForActiveDoc,
      position: initialAllPosition,
      scope: initialAllScope,
    });
    if (plan.added.length === 0) {
      toast(tSign('fields.initialAllAlreadyPlacedToast'));
      return;
    }
    const placed: DraftFieldPlacement[] = plan.added.map((item) => ({
      localId: `tpl-field-${crypto.randomUUID()}`,
      docIndex: curDocIndex,
      signerId: item.signerId,
      fieldType: 'initials',
      pageNumber: item.pageNumber,
      xNorm: item.xNorm,
      yNorm: item.yNorm,
      wNorm: item.wNorm,
      hNorm: item.hNorm,
      label: item.label,
      required: item.required,
      proposedByAi: false,
      fontSizePt: null,
    }));
    updateFieldsDraft((prev) => [...prev, ...placed]);
    setSelectedFieldId(placed[0]!.localId);
    setPageNumber(placed[0]!.pageNumber);
    toast(tSign('fields.initialAllAddedToast', { count: String(placed.length) }));
  };

  const handleInitialAllSigners = () => {
    if (!fieldsEditable || !detail || effectivePageCount < 2) return;
    const curDocIndex = activeDoc?.docIndex ?? 1;
    const plan = planInitialsForAllSigners({
      signers: detail.roles,
      pageCount: effectivePageCount,
      existingFields: fieldsForActiveDoc,
      position: initialAllPosition,
      scope: initialAllScope,
    });
    if (plan.added.length === 0) {
      toast(tSign('fields.initialAllAlreadyPlacedToast'));
      return;
    }
    const placed: DraftFieldPlacement[] = plan.added.map((item) => ({
      localId: `tpl-field-${crypto.randomUUID()}`,
      docIndex: curDocIndex,
      signerId: item.signerId,
      fieldType: 'initials',
      pageNumber: item.pageNumber,
      xNorm: item.xNorm,
      yNorm: item.yNorm,
      wNorm: item.wNorm,
      hNorm: item.hNorm,
      label: item.label,
      required: item.required,
      proposedByAi: false,
      fontSizePt: null,
    }));
    updateFieldsDraft((prev) => [...prev, ...placed]);
    setSelectedFieldId(placed[0]!.localId);
    setPageNumber(placed[0]!.pageNumber);
    toast(tSign('fields.initialAllAddedToast', { count: String(placed.length) }));
  };

  const handleClearPlacedInitials = () => {
    if (!fieldsEditable) return;
    const curDocIndex = activeDoc?.docIndex ?? 1;
    const result = clearTemplateDocInitials(fieldsDraft, curDocIndex);
    if (result.removedCount === 0) return;
    updateFieldsDraft(result.remaining);
    setSelectedFieldId((prev) => (prev && result.remaining.some((f) => f.localId === prev) ? prev : null));
  };

  const handleApplyVySuggestionsInStudio = () => {
    if (!detail || !vySuggestedFields || vySuggestedFields.templateId !== detail.template.id) return;
    const targetRoleId = activeRoleId || nonCcSavedRoles[0]?.id || null;
    if (!targetRoleId) {
      void handleApplyVySuggestedFields(detail);
      return;
    }
    const curDocIndex = activeDoc?.docIndex ?? 1;
    const placed = buildTemplateFieldsFromVySuggestions({
      suggested: vySuggestedFields.fields,
      roleId: targetRoleId,
      docIndex: curDocIndex,
      pageCount: effectivePageCount,
      existingAll: fieldsDraft,
      defaultChoiceOptions: defaultTplChoiceOptions(),
      nextLocalId: () => `tpl-vy-${crypto.randomUUID()}`,
    });
    if (placed.length === 0) return;
    updateFieldsDraft((prev) => [...prev, ...placed]);
    setSelectedFieldId(placed[0]!.localId);
    setPageNumber(placed[0]!.pageNumber);
    setVySuggestedFields(null);
    toast(t('vySuggestFieldsApplied', { count: String(placed.length) }));
  };

  const handleApplySingleVyProposal = (proposal: SignProposedField, adjustedBox?: NormalizedBox) => {
    if (!fieldsEditable) return;
    const targetRoleId = activeRoleId || proposal.signerId || nonCcSavedRoles[0]?.id;
    if (!targetRoleId) return;
    const curDocIndex = activeDoc?.docIndex ?? 1;
    const clamped = clampFieldBox(
      adjustedBox ?? {
        xNorm: proposal.xNorm,
        yNorm: proposal.yNorm,
        wNorm: proposal.wNorm,
        hNorm: proposal.hNorm,
      },
    );
    const localId = `tpl-vy-${crypto.randomUUID()}`;
    updateFieldsDraft((prev) => {
      const existingKeys = new Set(prev.map((f) => f.fieldKey).filter((k): k is string => Boolean(k)));
      const fieldKey = autoFieldKeyFromLabel(proposal.label, proposal.fieldType, existingKeys);
      const next: DraftFieldPlacement = {
        localId,
        docIndex: curDocIndex,
        signerId: targetRoleId,
        fieldType: proposal.fieldType,
        pageNumber: proposal.pageNumber,
        ...clamped,
        label: proposal.label,
        required: proposal.fieldType === 'formula' ? false : proposal.required,
        proposedByAi: true,
        fontSizePt: null,
        options: isChoiceFieldType(proposal.fieldType)
          ? defaultTplChoiceOptions()
          : isPricingTableFieldType(proposal.fieldType)
            ? createDefaultPricingTableConfig()
            : null,
        fieldKey,
        condition: null,
        formula: proposal.fieldType === 'formula' ? { expression: '0', decimals: 0, currency: 'VND' } : null,
      };
      return [...prev, next];
    });
    setSelectedFieldId(localId);
  };

  const handleSelectBundleDoc = (docIndex: number, targetPage = 1) => {
    setActiveDocIndex(docIndex);
    setSelectedFieldId(null);
    setDetectedPages(null);
    setPageNumber(targetPage);
  };

  const saveDraftFieldsBeforeBundleMutation = async () => {
    if (!detail || !editable || nonCcSavedRoles.length === 0) return;
    if (!draftTracker.hasDirtyFields(detail.template.id)) return;
    await fieldsMutation.mutateAsync({
      templateId: detail.template.id,
      fieldsRev: draftTracker.getFieldsRevision(detail.template.id),
      fields: toTemplateFieldsSetPayload(fieldsDraft),
    });
  };

  const handleCopy = async (value: string) => {
    const ok = await copyTextToClipboard(value);
    if (ok) toast(t('copiedToast'));
  };

  const onSubmitCreate = (e: FormEvent) => {
    e.preventDefault();
    if (createMutation.isPending || createInspecting || createDocxStatus === 'converting' || createDocxStatus === 'error') {
      return;
    }
    if (!createDriveImported && (!createFile || (isSignDocxFile(createFile) && !createDocxResult))) {
      setCreateFile(null);
      setCreateDocxStatus('error');
      setCreateError(tSign('pdfRequired'));
      return;
    }
    setCreateError(null);
    createMutation.mutate({
      capturedSlug: slug,
      file: createFile,
      converted: createDocxResult,
      driveImported: createDriveImported,
    });
  };

  const onSubmitInstantiate = (e: FormEvent) => {
    e.preventDefault();
    if (instantiateMutation.isPending) return;
    setInstError(null);
    instantiateMutation.mutate({ capturedSlug: slug });
  };

  return (
    <PageCanvas>
      <PageHeader
        title={t('title')}
        subtitle={t('subtitle')}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {slug ? (
              <Link
                to="/$slug/sign/bulk"
                params={{ slug }}
                className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11 gap-1.5')}
                data-testid="sign-tpl-bulk-page-link"
              >
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="size-4 shrink-0"
                  aria-hidden="true"
                >
                  <path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2" />
                  <circle cx="9" cy="7" r="4" />
                  <path d="M22 21v-2a4 4 0 0 0-3-3.87" />
                  <path d="M16 3.13a4 4 0 0 1 0 7.75" />
                </svg>
                <span>{t('bulkSendPageButton')}</span>
              </Link>
            ) : null}
            <Button
              type="button"
              variant="outline"
              className="min-h-11 gap-1.5"
              onClick={() => setSmeLibraryOpen(true)}
              data-testid="sign-tpl-open-sme-library-btn"
            >
              <span>{tSign('vnSmeStarterLibrary.openButton')}</span>
            </Button>
            <Button
              type="button"
              variant="outline"
              className="min-h-11 gap-1.5"
              onClick={() => {
                setDrafterInitialKind(undefined);
                setDrafterOpen(true);
              }}
              data-testid="sign-tpl-open-drafter-btn"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.75"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="size-4 shrink-0"
                aria-hidden="true"
              >
                <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z" />
              </svg>
              <span>{tSign('drafter.openButton')}</span>
            </Button>
            <SignExternalCatalogImportDialog
              slug={slug}
              onImported={async (res) => {
                pendingCreatedIdRef.current = res.templateId;
                const nextFilters = nextFiltersAfterTemplateCreate(tab);
                if (nextFilters.tab !== tab) setTab(nextFilters.tab);
                setSearchQuery(nextFilters.searchQuery);
                setQuickFilter('all');
                setNeedsReviewOnly(false);
                setInsightsFilter('all');
                setSelectedId(res.templateId);
                await invalidateTemplates(res.templateId);
              }}
            />
            <Button
              type="button"
              className="min-h-11 gap-1.5"
              onClick={() => setCreateOpen(true)}
              data-testid="sign-tpl-new-btn"
            >
              <svg
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="size-4 shrink-0"
                aria-hidden="true"
              >
                <path d="M5 12h14" />
                <path d="M12 5v14" />
              </svg>
              <span>{t('createButton')}</span>
            </Button>
          </div>
        }
      />

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Tabs
          value={tab}
          onValueChange={(next) => {
            pendingCreatedIdRef.current = null;
            setTab(next as TemplateFilterTab);
            setQuickFilter('all');
            if (next === 'archived') {
              setNeedsReviewOnly(false);
              setInsightsFilter('all');
            }
          }}
          className="w-full sm:w-auto"
        >
          <TabsList className="max-w-full overflow-x-auto">
            <TabsTrigger value="all">{t('tabAll')}</TabsTrigger>
            <TabsTrigger value="active">{t('tabActive')}</TabsTrigger>
            <TabsTrigger value="draft">{t('tabDraft')}</TabsTrigger>
            <TabsTrigger value="archived">{t('tabArchived')}</TabsTrigger>
          </TabsList>
        </Tabs>
      </div>

      {listQuery.isLoading ? <ListSkeleton rows={4} /> : null}
      {listQuery.isError ? <ErrorText>{errorMessage(listQuery.error)}</ErrorText> : null}

      {!listQuery.isLoading && !listQuery.isError && items.length === 0 ? (
        <div className="space-y-4">
          <SignStarterGallery
            onInstalled={async (res) => {
              pendingCreatedIdRef.current = res.templateId;
              const nextFilters = nextFiltersAfterTemplateCreate(tab);
              if (nextFilters.tab !== tab) setTab(nextFilters.tab);
              setSearchQuery(nextFilters.searchQuery);
              setQuickFilter('all');
              setNeedsReviewOnly(false);
              setInsightsFilter('all');
              setSelectedId(res.templateId);
              if (res.directLinkToken) {
                setFreshDirectUrl(buildDirectSigningUrl(res.directLinkToken));
              }
              await invalidateTemplates(res.templateId);
            }}
            onCustomizeWithVy={(kind) => {
              setDrafterInitialKind(kind);
              setDrafterOpen(true);
            }}
          />
          <SignBundleStarterGallery
            canWrite={canWriteSign}
            orgName={orgQuery.data?.name}
            onTemplateCreated={async (templateId) => {
              pendingCreatedIdRef.current = templateId;
              const nextFilters = nextFiltersAfterTemplateCreate(tab);
              if (nextFilters.tab !== tab) setTab(nextFilters.tab);
              setSearchQuery(nextFilters.searchQuery);
              setQuickFilter('all');
              setNeedsReviewOnly(false);
              setInsightsFilter('all');
              setSelectedId(templateId);
              await invalidateTemplates(templateId);
            }}
            onDraftCreated={async (envelopeId) => {
              if (slug) {
                await navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: envelopeId } });
              }
            }}
          />
          <Empty
            title={t('emptyTitle')}
            hint={t('emptyHint')}
            action={
              <Button type="button" className="min-h-11" onClick={() => setCreateOpen(true)}>
                {t('createButton')}
              </Button>
            }
          />
        </div>
      ) : null}

      {items.length > 0 ? (
        <div className="space-y-4">
          <SignStarterGallery
            compact
            collapsible
            defaultExpanded={false}
            onInstalled={async (res) => {
              pendingCreatedIdRef.current = res.templateId;
              const nextFilters = nextFiltersAfterTemplateCreate(tab);
              if (nextFilters.tab !== tab) setTab(nextFilters.tab);
              setSearchQuery(nextFilters.searchQuery);
              setQuickFilter('all');
              setNeedsReviewOnly(false);
              setInsightsFilter('all');
              setSelectedId(res.templateId);
              if (res.directLinkToken) {
                setFreshDirectUrl(buildDirectSigningUrl(res.directLinkToken));
              }
              await invalidateTemplates(res.templateId);
            }}
            onCustomizeWithVy={(kind) => {
              setDrafterInitialKind(kind);
              setDrafterOpen(true);
            }}
          />
          <SignBundleStarterGallery
            compact
            collapsible
            defaultExpanded={false}
            canWrite={canWriteSign}
            orgName={orgQuery.data?.name}
            onTemplateCreated={async (templateId) => {
              pendingCreatedIdRef.current = templateId;
              const nextFilters = nextFiltersAfterTemplateCreate(tab);
              if (nextFilters.tab !== tab) setTab(nextFilters.tab);
              setSearchQuery(nextFilters.searchQuery);
              setQuickFilter('all');
              setNeedsReviewOnly(false);
              setInsightsFilter('all');
              setSelectedId(templateId);
              await invalidateTemplates(templateId);
            }}
            onDraftCreated={async (envelopeId) => {
              if (slug) {
                await navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: envelopeId } });
              }
            }}
          />
          {tab !== 'archived' ? (
            <TemplateLibraryInsightsStrip
              insights={libraryInsights}
              activeFilter={insightsFilter}
              onFilterChange={(next) => {
                setInsightsFilter(next);
                if (next !== 'all') {
                  if (quickFilter === 'archived') setQuickFilter('all');
                }
              }}
              onSelectTemplate={(templateId) => {
                pendingCreatedIdRef.current = null;
                setPendingStudioTemplateId(null);
                setSelectedId(templateId);
                if (!visibleItems.some((item) => item.id === templateId)) {
                  setQuickFilter('all');
                  setNeedsReviewOnly(false);
                  setInsightsFilter('all');
                  setSearchQuery('');
                }
              }}
            />
          ) : null}
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
          <div className="min-w-0 space-y-2">
            <SignRecentTemplatesStrip
              items={recentTemplates}
              selectedId={resolvedSelectedId}
              onSelect={(templateId) => {
                pendingCreatedIdRef.current = null;
                setPendingStudioTemplateId(null);
                setSelectedId(templateId);
                if (!visibleItems.some((item) => item.id === templateId)) {
                  setQuickFilter('all');
                  setNeedsReviewOnly(false);
                  setInsightsFilter('all');
                  setSearchQuery('');
                }
              }}
            />
            <SignTemplateFilterBar
              query={searchQuery}
              onQueryChange={(next) => {
                setSearchQuery(next);
              }}
              filter={quickFilter}
              onFilterChange={(next) => {
                setQuickFilter(next);
                if (next === 'archived') {
                  setNeedsReviewOnly(false);
                  setInsightsFilter('all');
                }
              }}
              sort={sortMode}
              onSortChange={(next) => {
                setSortMode(next);
              }}
              counts={filterCounts}
              visibleCount={visibleItems.length}
              totalCount={items.length}
              quickMatch={quickMatch}
              onSelectQuickMatch={(templateId) => {
                pendingCreatedIdRef.current = null;
                setPendingStudioTemplateId(null);
                setSelectedId(templateId);
                if (!visibleItems.some((item) => item.id === templateId)) {
                  setQuickFilter('all');
                  setNeedsReviewOnly(false);
                  setInsightsFilter('all');
                  setSearchQuery('');
                }
              }}
              onResetFilters={() => {
                setSearchQuery('');
                setQuickFilter('all');
                setNeedsReviewOnly(false);
                setInsightsFilter('all');
              }}
              resetKey={slug}
            />
            <SignTemplateNeedsReviewFilterChip
              chipRef={needsReviewChipRef}
              active={needsReviewOnly}
              onToggle={(next) => {
                setNeedsReviewOnly(next);
                if (next) {
                  if (tab === 'archived') setTab('all');
                  if (quickFilter === 'archived') setQuickFilter('all');
                }
              }}
              needsReviewCount={libraryHealth.needsReviewCount}
              okCount={libraryHealth.okCount}
              visibleCount={visibleItems.length}
              totalCount={items.length}
              resetKey={slug}
            />
            {needsReviewOnly &&
            insightsFilter === 'all' &&
            visibleItems.length === 0 &&
            searchQuery.trim().length === 0 &&
            quickFilter === 'all' ? (
              <SignTemplateHealthEmptyState
                onClearFilter={() => {
                  setNeedsReviewOnly(false);
                  needsReviewChipRef.current?.focus();
                }}
              />
            ) : null}
            {insightsFilter !== 'all' &&
            visibleItems.length === 0 &&
            searchQuery.trim().length === 0 &&
            quickFilter === 'all' ? (
              <div
                data-testid="sign-tpl-insights-empty-state"
                className="flex flex-col items-start gap-2 rounded-lg border border-border bg-muted/20 p-3 text-xs text-muted-foreground"
              >
                <p className="[overflow-wrap:anywhere]">{tSign('templateFilters.emptyTitle')}</p>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11"
                  onClick={() => {
                    setInsightsFilter('all');
                    setNeedsReviewOnly(false);
                  }}
                >
                  {tSign('templateFilters.resetButton')}
                </Button>
              </div>
            ) : null}
            <div className="space-y-1.5">
            {visibleItems.map((item) => {
              const isSelected = item.id === resolvedSelectedId;
              const itemHealth =
                libraryHealth.healthById.get(item.id) ??
                evaluateTemplateHealth(item, { nowMs: healthNowMs });
              const itemCanOpenStudio = canOpenTemplateStudio({
                status: item.status,
                role: roleHere,
                canWriteSign,
              });
              return (
                <div
                  key={item.id}
                  className={cn(
                    'rounded-lg border transition-colors',
                    isSelected
                      ? 'border-primary/60 bg-primary/5 ring-1 ring-primary/15'
                      : 'border-border bg-card hover:bg-muted/40',
                  )}
                >
                  <button
                    type="button"
                    aria-current={isSelected ? 'true' : undefined}
                    onClick={() => {
                      pendingCreatedIdRef.current = null;
                      setPendingStudioTemplateId(null);
                      setSelectedId(item.id);
                    }}
                    className="w-full rounded-lg px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-1"
                    data-testid={`sign-tpl-item-${item.id}`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">{item.title}</span>
                      <Badge variant={TEMPLATE_BADGE_VARIANT[item.status]} className="shrink-0">
                        {t(`status.${item.status}`)}
                      </Badge>
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">
                      {t('roleSummary', { roles: String(item.roleCount), fields: String(item.fieldCount) })}
                    </p>
                    {itemHealth.status !== 'archived' ||
                    item.directLink?.enabled ||
                    item.isStarterReflow ||
                    (item.mergeVariables?.length ?? 0) > 0 ||
                    (item.documentCount ?? 1) > 1 ||
                    (item.approverCount ?? 0) > 0 ? (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        <SignTemplateHealthBadge health={itemHealth} />
                        {item.isStarterReflow ? (
                          <Badge variant="secondary" data-testid={`sign-tpl-reflow-badge-${item.id}`}>
                            {t('starterReflowBadge')}
                          </Badge>
                        ) : null}
                        {(item.approverCount ?? 0) > 0 ? (
                          <Badge variant="outline" data-testid={`sign-tpl-approvers-badge-${item.id}`}>
                            {t('approvers.countBadge', { count: String(item.approverCount) })}
                          </Badge>
                        ) : null}
                        {(item.documentCount ?? 1) > 1 ? (
                          <Badge variant="outline" data-testid={`sign-tpl-multi-doc-badge-${item.id}`}>
                            {t('multiDocBadge', { count: String(item.documentCount) })}
                          </Badge>
                        ) : null}
                        {item.mergeVariables && item.mergeVariables.length > 0 ? (
                          <Badge variant="secondary">
                            {t('mergeVarsBadge', { count: String(item.mergeVariables.length) })}
                          </Badge>
                        ) : null}
                        {item.directLink?.enabled ? <Badge variant="outline">{t('directLinkBadge')}</Badge> : null}
                        {item.directLink?.enabled && item.directLink.listedOnPublicHub ? (
                          <Badge variant="secondary">{t('publicHubBadge')}</Badge>
                        ) : null}
                      </div>
                    ) : null}
                  </button>
                  <div className="flex flex-wrap items-center justify-end gap-1 border-t border-border/60 px-2 py-1">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="min-h-11 px-2.5 text-xs"
                      aria-label={t('quickPreview.cardButtonAria', { title: item.title })}
                      onClick={(e) => {
                        quickPreviewTriggerRef.current = e.currentTarget;
                        setQuickPreviewTarget(item);
                      }}
                      data-testid={`sign-tpl-card-quick-preview-${item.id}`}
                    >
                      {t('quickPreview.cardButton')}
                    </Button>
                    {canWriteSign && itemHealth.needsReview && itemCanOpenStudio ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 px-2.5 text-xs"
                        aria-label={t('health.fixInStudioAria', { title: item.title })}
                        onClick={(e) => handleJumpToStudio(item.id, e.currentTarget)}
                        data-testid={`sign-tpl-card-fix-studio-${item.id}`}
                      >
                        {t('health.fixInStudioButton')}
                      </Button>
                    ) : null}
                    {canWriteSign ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 px-2.5 text-xs"
                        aria-label={`${tSign('duplicateTemplate.cardButton')} ${item.title}`}
                        onClick={(e) => {
                          duplicateTriggerRef.current = e.currentTarget;
                          setDuplicateTarget({
                            id: item.id,
                            title: item.title,
                            description: item.description,
                            routingMode: item.routingMode,
                            documentCount: item.documentCount ?? 1,
                            roleCount: item.roleCount,
                            fieldCount: item.fieldCount,
                          });
                        }}
                        data-testid={`sign-tpl-card-duplicate-${item.id}`}
                      >
                        {tSign('duplicateTemplate.cardButton')}
                      </Button>
                    ) : null}
                  </div>
                </div>
              );
            })}
            </div>
          </div>

          <div className="min-w-0 space-y-4">
            {!detail ? (
              <Card>
                <CardContent className="py-8 text-center text-sm text-muted-foreground">
                  {resolvedSelectedId && detailQuery.error ? (
                    <div className="space-y-3 text-left" data-testid="sign-tpl-detail-error">
                      <ErrorText>{errorMessage(detailQuery.error)}</ErrorText>
                      <div>
                        <Button
                          ref={detailRetryBtnRef}
                          type="button"
                          variant="outline"
                          size="sm"
                          loading={detailQuery.isFetching}
                          onClick={() => {
                            pendingDetailRetryFocusRef.current = true;
                            void detailQuery.refetch();
                          }}
                          data-testid="sign-tpl-detail-retry-btn"
                        >
                          {t('retryButton')}
                        </Button>
                      </div>
                    </div>
                  ) : detailQuery.isLoading ? (
                    <ListSkeleton rows={3} />
                  ) : (
                    t('selectPrompt')
                  )}
                </CardContent>
              </Card>
            ) : (
              <>
                <Card>
                  <CardContent className="space-y-3 pt-4">
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                      <div className="min-w-0 space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <h2
                            ref={detailHeadingRef}
                            tabIndex={-1}
                            className="truncate text-lg font-semibold text-foreground focus-visible:outline-none"
                          >
                            {detail.template.title}
                          </h2>
                          <Badge variant={TEMPLATE_BADGE_VARIANT[detail.template.status]}>
                            {t(`status.${detail.template.status}`)}
                          </Badge>
                          {selectedDetailHealth ? (
                            <SignTemplateHealthBadge
                              health={selectedDetailHealth}
                              testId="sign-tpl-detail-health-badge"
                            />
                          ) : null}
                          {detail.template.starterConfig ? (
                            <Badge variant="secondary" data-testid="sign-tpl-detail-reflow-badge">
                              {t('starterReflowBadge')}
                            </Badge>
                          ) : null}
                        </div>
                        {detail.template.description ? (
                          <p className="text-sm text-muted-foreground">{detail.template.description}</p>
                        ) : null}
                      </div>

                      <div className="flex flex-wrap gap-2">
                        {canOpenStudio ? (
                          <Button
                            ref={openStudioBtnRef}
                            type="button"
                            className="min-h-11"
                            onClick={(e) => {
                              studioTriggerRef.current = e.currentTarget;
                              setStudioOpen(true);
                            }}
                            data-testid="sign-tpl-open-studio-btn"
                          >
                            {tTplStudio('openButton')}
                          </Button>
                        ) : null}
                        {detail.template.status !== 'archived' ? (
                          <Button
                            type="button"
                            variant={canOpenStudio ? 'outline' : 'default'}
                            className="min-h-11"
                            onClick={openInstantiateDialog}
                            data-testid="sign-tpl-instantiate-btn"
                          >
                            {t('instantiateButton')}
                          </Button>
                        ) : null}
                        {canWriteSign ? (
                          <Button
                            type="button"
                            variant="outline"
                            className="min-h-11"
                            onClick={(e) => {
                              duplicateTriggerRef.current = e.currentTarget;
                              setDuplicateTarget({
                                id: detail.template.id,
                                title: detail.template.title,
                                description: detail.template.description,
                                routingMode: detail.template.routingMode,
                                documentCount: bundleDocuments.length || 1,
                                roleCount: detail.roles.length,
                                fieldCount: detail.fields.length,
                              });
                            }}
                            data-testid="sign-tpl-duplicate-open-btn"
                          >
                            {tSign('duplicateTemplate.openButton')}
                          </Button>
                        ) : null}
                        {rolesDraft.length > 0 ||
                        detail.roles.length > 0 ||
                        fieldsDraft.length > 0 ||
                        detail.fields.length > 0 ? (
                          <Button
                            ref={dryRunTriggerRef}
                            type="button"
                            variant="outline"
                            className="min-h-11"
                            onClick={() => setDryRunOpen(true)}
                            data-testid="sign-tpl-dry-run-open-btn"
                          >
                            {tSign('signerDryRun.openButton')}
                          </Button>
                        ) : null}
                        {slug ? (
                          <Button
                            ref={fieldResponsesTriggerRef}
                            type="button"
                            variant="outline"
                            className="min-h-11"
                            onClick={() => setFieldResponsesOpen(true)}
                            data-testid="sign-tpl-field-responses-open-btn"
                          >
                            {tSign('fieldResponses.openTemplateButton')}
                          </Button>
                        ) : null}
                        {canWriteSign &&
                        slug &&
                        (detail.approvers?.length ?? 0) === 0 &&
                        evaluateBulkTemplateEligibility(detail).eligible ? (
                          <Link
                            to="/$slug/sign/bulk"
                            params={{ slug }}
                            search={{ templateId: detail.template.id }}
                            className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11')}
                            data-testid="sign-tpl-bulk-send-btn"
                          >
                            {t('bulkSendButton')}
                          </Link>
                        ) : null}
                        {canWriteSign &&
                        detail.template.status === 'draft' &&
                        detail.template.inspectStatus === 'passed' &&
                        (detail.template.mergeVariables?.length ?? 0) === 0 &&
                        (detail.documents?.length ?? 1) <= 1 &&
                        (detail.approvers?.length ?? 0) === 0 ? (
                          <Button
                            type="button"
                            className="min-h-11"
                            loading={quickDirectFormPending}
                            disabled={quickDirectFormPending || updateMutation.isPending}
                            onClick={() => void handleQuickDirectForm(detail)}
                            data-testid="template-quick-direct-form-btn"
                          >
                            {quickDirectFormPending ? t('quickDirectFormRunning') : t('quickDirectFormBtn')}
                          </Button>
                        ) : null}
                        {detail.template.status === 'draft' ? (
                          <Button
                            type="button"
                            variant="outline"
                            loading={updateMutation.isPending && updateMutation.variables?.status === 'active'}
                            disabled={detail.template.inspectStatus !== 'passed' || updateMutation.isPending}
                            onClick={() => updateMutation.mutate({ templateId: detail.template.id, status: 'active' })}
                            data-testid="sign-tpl-activate-btn"
                          >
                            {t('activate')}
                          </Button>
                        ) : null}
                        {detail.template.status === 'active' ? (
                          <Button
                            type="button"
                            variant="outline"
                            loading={updateMutation.isPending && updateMutation.variables?.status === 'draft'}
                            disabled={updateMutation.isPending}
                            onClick={() => updateMutation.mutate({ templateId: detail.template.id, status: 'draft' })}
                          >
                            {t('deactivateToDraft')}
                          </Button>
                        ) : null}
                        {detail.template.status !== 'archived' ? (
                          <Button
                            type="button"
                            variant="outline"
                            loading={archiveMutation.isPending}
                            onClick={() => setArchiveOpen(true)}
                            data-testid="sign-tpl-archive-btn"
                          >
                            {t('archive')}
                          </Button>
                        ) : null}
                      </div>
                    </div>

                    {createdDocxNotice?.templateId === detail.template.id ? (
                      <DocxWarningsAlert
                        warnings={createdDocxNotice.warnings}
                        onDismiss={() => setCreatedDocxNotice(null)}
                      />
                    ) : null}
                    {detail.template.inspectStatus === 'pending' ? (
                      <Alert>
                        <AlertDescription>{t('inspectPending')}</AlertDescription>
                      </Alert>
                    ) : null}
                    {detail.template.inspectStatus === 'failed' ? (
                      <Alert variant="destructive">
                        <AlertDescription>{t('inspectFailed', { reason: detail.template.inspectError ?? '' })}</AlertDescription>
                      </Alert>
                    ) : null}
                    {selectedDetailHealth ? (
                      <SignTemplateHealthCallout
                        health={selectedDetailHealth}
                        templateTitle={detail.template.title}
                        canOpenStudio={canOpenStudio}
                        onFixInStudio={(triggerEl) => {
                          studioTriggerRef.current = triggerEl;
                          setStudioOpen(true);
                        }}
                      />
                    ) : null}
                    {(detail.template.mergeVariables?.length ?? 0) > 0 ? (
                      <div
                        className="space-y-1.5 rounded-md border border-border bg-muted/30 p-3"
                        data-testid="sign-tpl-merge-variables"
                      >
                        <p className="text-xs font-semibold text-foreground">
                          {t('mergeVarsTitle', { count: String(detail.template.mergeVariables!.length) })}
                        </p>
                        <p className="text-xs text-muted-foreground">{t('mergeVarsHint')}</p>
                        <div className="flex flex-wrap gap-1.5 pt-1">
                          {detail.template.mergeVariables!.map((v) => (
                            <Badge key={v} variant="outline" className="font-mono text-xs">
                              {`{{${v}}}`}
                            </Badge>
                          ))}
                        </div>
                      </div>
                    ) : null}
                  </CardContent>
                </Card>

                <Card>
                  <CardContent className="space-y-3 pt-4">
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor="sign-tpl-meta-title">{t('titleLabel')}</Label>
                        <Input
                          id="sign-tpl-meta-title"
                          disabled={!editable}
                          value={metaTitle}
                          onChange={(e) => setMetaTitle(e.target.value)}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="sign-tpl-meta-routing">{t('routingModeLabel')}</Label>
                        <NativeSelect
                          id="sign-tpl-meta-routing"
                          disabled={!editable}
                          value={metaRouting}
                          onChange={(e) => setMetaRouting(e.target.value as SignRoutingMode)}
                        >
                          {SIGN_ROUTING_MODES.map((m) => (
                            <NativeSelectOption key={m} value={m}>
                              {m === 'parallel' ? t('routingParallel') : t('routingSequential')}
                            </NativeSelectOption>
                          ))}
                        </NativeSelect>
                      </div>
                    </div>
                    <div className="space-y-1">
                      <Label htmlFor="sign-tpl-meta-desc">{t('descriptionLabel')}</Label>
                      <Input
                        id="sign-tpl-meta-desc"
                        disabled={!editable}
                        value={metaDesc}
                        onChange={(e) => setMetaDesc(e.target.value)}
                      />
                    </div>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor="sign-tpl-meta-subject">{t('subjectLabel')}</Label>
                        <Input
                          id="sign-tpl-meta-subject"
                          disabled={!editable}
                          value={metaSubject}
                          onChange={(e) => setMetaSubject(e.target.value)}
                        />
                      </div>
                      <div className="space-y-1">
                        <Label htmlFor="sign-tpl-meta-message">{t('messageLabel')}</Label>
                        <Textarea
                          id="sign-tpl-meta-message"
                          rows={2}
                          disabled={!editable}
                          value={metaMessage}
                          onChange={(e) => setMetaMessage(e.target.value)}
                        />
                      </div>
                    </div>
                    {editable ? (
                      <div className="flex justify-end">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          loading={updateMutation.isPending && Boolean(updateMutation.variables?.includeMeta)}
                          disabled={updateMutation.isPending || !metaTitle.trim()}
                          onClick={() => updateMutation.mutate({ templateId: detail.template.id, includeMeta: true })}
                          data-testid="sign-tpl-save-meta-btn"
                        >
                          {t('saveMetadata')}
                        </Button>
                      </div>
                    ) : null}
                  </CardContent>
                </Card>

                <TemplateRolesCard
                  roles={rolesDraft}
                  editable={editable}
                  saving={rolesMutation.isPending}
                  members={orgQuery.data?.members ?? []}
                  currentUserId={meQuery.data?.userId ?? null}
                  onApplyTwoWayPreset={() => {
                    const userId = meQuery.data?.userId ?? null;
                    if (!userId || !detail) return;
                    const first = rolesDraft[0];
                    const second = rolesDraft[1];
                    const firstKey = first?.roleKey || 'r1';
                    const secondKey =
                      second?.roleKey && second.roleKey !== firstKey
                        ? second.roleKey
                        : nextRoleKey([
                            {
                              localId: first?.localId ?? 'r1',
                              roleKey: firstKey,
                              signerRole: 'signer',
                              roleLabel: first?.roleLabel ?? '',
                              routingOrder: 1,
                              deliveryMode: 'link',
                              requireEmailOtp: false,
                              fixedUserId: null,
                            },
                          ]);
                    const nextRoles: EditableTemplateRole[] = [
                      {
                        localId: first?.localId ?? `new-${crypto.randomUUID()}`,
                        ...(first?.id ? { id: first.id } : {}),
                        roleKey: firstKey,
                        signerRole: 'signer',
                        roleLabel: first?.roleLabel?.trim() || t('twoWayGuestDefaultLabel'),
                        routingOrder: 1,
                        deliveryMode: 'link',
                        requireEmailOtp: first?.requireEmailOtp ?? false,
                        fixedUserId: null,
                      },
                      {
                        localId: second?.localId ?? `new-${crypto.randomUUID()}`,
                        ...(second?.id ? { id: second.id } : {}),
                        roleKey: secondKey,
                        signerRole: 'signer',
                        roleLabel: second?.roleLabel?.trim() || t('twoWayInternalDefaultLabel'),
                        routingOrder: 2,
                        deliveryMode: 'link',
                        requireEmailOtp: false,
                        fixedUserId: userId,
                      },
                    ];
                    updateRolesDraft(nextRoles);
                    if (metaRouting !== 'sequential') {
                      setMetaRouting('sequential');
                    }
                  }}
                  onChangeRoles={updateRolesDraft}
                  onSaveRoles={() =>
                    rolesMutation.mutate({
                      templateId: detail.template.id,
                      rolesRev: draftTracker.getRolesRevision(detail.template.id),
                      ...(metaRouting !== detail.template.routingMode ? { routingMode: metaRouting } : {}),
                      roles: rolesDraft.map((r) => ({
                        ...(r.id ? { id: r.id } : {}),
                        roleKey: r.roleKey,
                        signerRole: r.signerRole,
                        roleLabel: r.roleLabel.trim() || r.roleKey,
                        routingOrder: r.routingOrder,
                        deliveryMode: r.deliveryMode,
                        requireEmailOtp: r.signerRole === 'cc' ? false : r.requireEmailOtp,
                        fixedUserId: r.signerRole === 'cc' ? null : (r.fixedUserId ?? null),
                      })),
                    })
                  }
                />

                <TemplateApproversCard
                  templateId={detail.template.id}
                  initialMode={detail.template.approvalMode ?? 'sequential'}
                  initialApprovers={detail.approvers ?? []}
                  members={orgQuery.data?.members ?? []}
                  editable={editable && canWriteSign}
                  saving={setTemplateApproversMutation.isPending}
                  onSave={(input) => handleSaveTemplateApprovers(detail.template.id, input)}
                />

                <SignTemplateVariablePreviewCard
                  templateId={detail.template.id}
                  templateTitle={metaTitle}
                  templateDescription={metaDesc}
                  templateSubject={metaSubject}
                  templateMessage={metaMessage}
                  mergeVariables={detail.template.mergeVariables}
                />

                <DirectLinkCard
                  detail={detail}
                  freshDirectUrl={freshDirectUrl}
                  orgSlug={slug}
                  orgName={
                    signBrandingQuery.data?.branding?.displayName ||
                    orgQuery.data?.name ||
                    (defaultPartyAName || undefined)
                  }
                  accentColor={signBrandingQuery.data?.branding?.accentColor ?? null}
                  pending={directLinkSetMutation.isPending || directLinkRotateMutation.isPending}
                  rotating={directLinkRotateMutation.isPending}
                  onToggleEnabled={(enabled) => directLinkSetMutation.mutate({ templateId: detail.template.id, enabled })}
                  onToggleOtp={(requireEmailOtp) =>
                    directLinkSetMutation.mutate({ templateId: detail.template.id, enabled: true, requireEmailOtp })
                  }
                  onTogglePublicHub={(listedOnPublicHub) =>
                    directLinkSetMutation.mutate({ templateId: detail.template.id, enabled: true, listedOnPublicHub })
                  }
                  onSaveIntakeSchema={(intakeSchema) =>
                    directLinkSetMutation.mutate({ templateId: detail.template.id, enabled: true, intakeSchema })
                  }
                  onRotate={() =>
                    directLinkRotateMutation.mutate({
                      templateId: detail.template.id,
                      ...(detail.directLink?.requireEmailOtp !== undefined
                        ? { requireEmailOtp: detail.directLink.requireEmailOtp }
                        : {}),
                      ...(detail.directLink?.listedOnPublicHub !== undefined
                        ? { listedOnPublicHub: detail.directLink.listedOnPublicHub }
                        : {}),
                    })
                  }
                  onCopyUrl={(url) => void handleCopy(url)}
                  onRunIntakeCheck={() =>
                    templateIntakeCheckMutation.mutate({
                      templateId: detail.template.id,
                      language: locale === 'en' ? 'en' : 'vi',
                    })
                  }
                  intakeResult={
                    templateIntakeCheckResult?.templateId === detail.template.id
                      ? templateIntakeCheckResult.result
                      : null
                  }
                  intakePending={templateIntakeCheckMutation.isPending}
                  intakeError={
                    templateIntakeCheckError?.templateId === detail.template.id
                      ? templateIntakeCheckError.message
                      : null
                  }
                />

                {canEditTemplateSharedSummary ||
                Boolean(detail.template.sharedSummary) ||
                Boolean(detail.template.shareSummaryWithSigners) ? (
                  <SenderSharedSummaryEditor
                    recordKey={`tpl-${detail.template.id}`}
                    initialShare={Boolean(detail.template.shareSummaryWithSigners)}
                    initialSummary={detail.template.sharedSummary ?? null}
                    pageCount={detail.template.pageCount ?? detectedPages}
                    editable={canEditTemplateSharedSummary}
                    saving={templateSharedSummaryMutation.isPending}
                    onSave={(payload) =>
                      templateSharedSummaryMutation.mutateAsync({
                        templateId: detail.template.id,
                        shareSummaryWithSigners: payload.shareSummaryWithSigners,
                        sharedSummary: payload.sharedSummary,
                      })
                    }
                  />
                ) : null}

                <SignTemplatePacketManager
                  templateId={detail.template.id}
                  orgSlug={slug ?? undefined}
                  canEdit={editable}
                  documents={bundleDocuments}
                  activeDocIndex={activeDoc?.docIndex ?? 1}
                  fields={fieldsDraft}
                  onSelectDocument={handleSelectBundleDoc}
                  onBeforeMutatePacket={saveDraftFieldsBeforeBundleMutation}
                  onBundleChanged={() => invalidateTemplates(detail.template.id)}
                />

                <Card>
                  <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-2 pb-3">
                    <CardTitle className="text-base">{t('fieldsSectionTitle', { count: String(fieldsDraft.length) })}</CardTitle>
                    {editable ? (
                      <div className="flex flex-wrap items-center gap-2">
                        {canOpenStudio ? (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="min-h-11"
                            onClick={(e) => {
                              studioTriggerRef.current = e.currentTarget;
                              setStudioOpen(true);
                            }}
                            data-testid="sign-tpl-fields-open-studio-btn"
                          >
                            {tTplStudio('openButton')}
                          </Button>
                        ) : null}
                        {canWriteSign ? (
                          <AiActionButton
                            aiModule="sign"
                            type="button"
                            variant="outline"
                            size="sm"
                            loading={vySuggestFieldsMutation.isPending}
                            disabled={detail.template.inspectStatus !== 'passed' || vySuggestFieldsMutation.isPending}
                            onClick={() =>
                              vySuggestFieldsMutation.mutate({
                                templateId: detail.template.id,
                                language: locale === 'en' ? 'en' : 'vi',
                                // A template title often names a past counterparty;
                                // Vy gets a neutral title instead (#8426, #8486).
                                omitTitle: true,
                              })
                            }
                            data-testid="template-vy-suggest-fields-btn"
                          >
                            {vySuggestFieldsMutation.isPending ? t('vySuggestFieldsRunning') : t('vySuggestFieldsBtn')}
                          </AiActionButton>
                        ) : null}
                        <Button
                          type="button"
                          size="sm"
                          loading={fieldsSaving}
                          disabled={nonCcSavedRoles.length === 0}
                          onClick={() =>
                            fieldsMutation.mutate({
                              templateId: detail.template.id,
                              fieldsRev: draftTracker.getFieldsRevision(detail.template.id),
                              fields: toTemplateFieldsSetPayload(fieldsDraft),
                            })
                          }
                          data-testid="sign-tpl-save-fields-btn"
                        >
                          {t('saveFieldsButton')}
                        </Button>
                      </div>
                    ) : null}
                  </CardHeader>
                  <CardContent className="space-y-3">
                    {editable &&
                    canWriteSign &&
                    vySuggestedFields?.templateId === detail.template.id &&
                    vySuggestedFields.fields.length > 0 ? (
                      <div
                        className="flex flex-col gap-2.5 rounded-md border border-border bg-muted/30 p-3 sm:flex-row sm:items-center sm:justify-between"
                        data-testid="template-vy-suggest-fields-panel"
                      >
                        <div className="min-w-0 space-y-1.5">
                          <p className="text-xs font-medium text-foreground">
                            {vySuggestedFields.source === 'ai'
                              ? t('vySuggestFieldsReady', { count: String(vySuggestedFields.fields.length) })
                              : t('vySuggestFieldsDeterministic', { count: String(vySuggestedFields.fields.length) })}
                          </p>
                          <div className="flex flex-wrap gap-1.5">
                            {vySuggestedFields.fields.map((f) => (
                              <Badge key={f.fieldKey} variant="secondary" className="text-xs">
                                {f.label}
                              </Badge>
                            ))}
                          </div>
                        </div>
                        <div className="flex shrink-0 flex-wrap gap-2">
                          <Button
                            type="button"
                            size="sm"
                            onClick={() => void handleApplyVySuggestedFields(detail)}
                            data-testid="template-vy-suggest-fields-apply-btn"
                          >
                            {t('vySuggestFieldsApply')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            onClick={() => setVySuggestedFields(null)}
                            data-testid="template-vy-suggest-fields-dismiss-btn"
                          >
                            {t('vySuggestFieldsDismiss')}
                          </Button>
                        </div>
                      </div>
                    ) : null}
                    <SignPacketTabs
                      items={bundleDocuments.map((doc) => ({
                        key: String(doc.docIndex),
                        documentId: doc.id,
                        docIndex: doc.docIndex,
                        title: doc.title,
                        pageCount: doc.pageCount,
                        inspectStatus: doc.inspectStatus,
                        badgeCount: fieldsDraft.filter((f) => (f.docIndex ?? 1) === doc.docIndex).length,
                      }))}
                      activeKey={String(activeDoc?.docIndex ?? 1)}
                      onSelect={(nextKey) => {
                        const parsed = Number(nextKey);
                        if (Number.isInteger(parsed) && parsed >= 1) {
                          handleSelectBundleDoc(parsed);
                        }
                      }}
                      idPrefix="sign-tpl-bundle"
                    />
                    {editable && tplTagPlan.totalTags > 0 ? (
                      <div
                        className="flex flex-col gap-2.5 rounded-md border border-border bg-muted/30 p-3 sm:flex-row sm:items-center sm:justify-between"
                        data-testid="sign-tpl-detected-tags-banner"
                      >
                        <div className="min-w-0 space-y-1 text-xs">
                          <p className="font-semibold text-foreground">
                            {tSign('tags.bannerTitle', { count: String(tplTagPlan.totalTags) })}
                          </p>
                          <p className="text-muted-foreground">{tSign('tags.bannerHint')}</p>
                          {tplTagPlan.unmatchedRoleKeys.length > 0 ? (
                            <p className="text-warning" data-testid="sign-tpl-detected-tags-unmatched">
                              {tSign('tags.unmatchedRolesHint', { roles: tplTagPlan.unmatchedRoleKeys.join(', ') })}
                            </p>
                          ) : tplTagPlan.applicable.length === 0 ? (
                            <p className="text-muted-foreground">
                              {tSign('tags.allAppliedHint', { count: String(tplTagPlan.totalTags) })}
                            </p>
                          ) : null}
                        </div>
                        {tplTagPlan.applicable.length > 0 || tplTagPlan.alreadyAppliedCount < tplTagPlan.totalTags ? (
                          <Button
                            type="button"
                            size="sm"
                            disabled={!fieldsEditable || tplTagPlan.applicable.length === 0}
                            onClick={handleApplyDetectedTags}
                            data-testid="sign-tpl-apply-detected-tags-btn"
                          >
                            {tSign('tags.applyButton', {
                              count: String(
                                tplTagPlan.applicable.length > 0 ? tplTagPlan.applicable.length : tplTagPlan.totalTags,
                              ),
                            })}
                          </Button>
                        ) : null}
                      </div>
                    ) : null}

                    {nonCcSavedRoles.length === 0 ? (
                      <p className="text-xs text-muted-foreground">{t('noNonCcRolesHint')}</p>
                    ) : (
                      <div className="flex flex-col gap-3 rounded-md border border-border bg-muted/30 p-3 sm:flex-row sm:items-end sm:justify-between">
                        <div className="w-full space-y-1 sm:w-64">
                          <Label htmlFor="sign-tpl-active-role">{t('activeRoleLabel')}</Label>
                          <NativeSelect
                            id="sign-tpl-active-role"
                            disabled={!fieldsEditable}
                            value={activeRoleId}
                            onChange={(e) => setActiveRoleId(e.target.value)}
                          >
                            {nonCcSavedRoles.map((r) => (
                              <NativeSelectOption key={r.id} value={r.id}>
                                {r.roleLabel} ({r.roleKey})
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        </div>

                        {editable ? (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="text-xs font-medium text-muted-foreground">{t('addFieldLabel')}</span>
                            {SIGN_FIELD_TYPES.map((ft) => (
                              <Button
                                key={ft}
                                type="button"
                                variant="outline"
                                size="sm"
                                disabled={!fieldsEditable || !activeRoleId}
                                onClick={() => handleAddField(ft)}
                                data-testid={`sign-tpl-add-field-${ft}`}
                              >
                                + {tSign(`fields.types.${ft}`)}
                              </Button>
                            ))}
                          </div>
                        ) : null}
                        {editable ? (
                          <div
                            className="flex flex-wrap items-center gap-1.5"
                            data-testid="sign-tpl-attachment-packs"
                          >
                            <span className="text-xs font-medium text-muted-foreground">
                              {tSign('fields.attachmentPackHeading')}
                            </span>
                            {(Object.keys(SIGN_ATTACHMENT_CHECKLIST_PACKS) as SignAttachmentChecklistPackKey[]).map(
                              (packKey) => (
                                <Button
                                  key={packKey}
                                  type="button"
                                  variant="outline"
                                  size="sm"
                                  className="min-h-11 text-xs sm:min-h-8"
                                  disabled={!fieldsEditable || !activeRoleId}
                                  onClick={() => handleAddAttachmentPack(packKey)}
                                  data-testid={`sign-tpl-add-checklist-pack-${packKey}`}
                                >
                                  + {tSign(`fields.attachmentPacks.${packKey}`)}
                                </Button>
                              ),
                            )}
                          </div>
                        ) : null}
                        {editable && effectivePageCount >= 2 ? (
                          <div
                            className="flex flex-wrap items-center gap-2"
                            data-testid="sign-tpl-initial-all-row"
                          >
                            <NativeSelect
                              aria-label={tSign('fields.initialAllPositionLabel')}
                              className="min-h-11 w-auto text-xs"
                              value={initialAllPosition}
                              onChange={(e) => setInitialAllPosition(e.target.value as InitialAllPosition)}
                              data-testid="sign-tpl-initial-all-position"
                            >
                              <NativeSelectOption value="bottom-right">
                                {tSign('fields.initialAllBottomRight')}
                              </NativeSelectOption>
                              <NativeSelectOption value="bottom-left">
                                {tSign('fields.initialAllBottomLeft')}
                              </NativeSelectOption>
                            </NativeSelect>
                            <Button
                              type="button"
                              variant="secondary"
                              className="min-h-11"
                              disabled={!fieldsEditable || !activeRoleId}
                              onClick={handleInitialAllPrecedingPages}
                              data-testid="sign-tpl-initial-all-pages"
                            >
                              {tSign('fields.initialAllPages')}
                            </Button>
                          </div>
                        ) : null}
                      </div>
                    )}

                    {selectedField && editable && !studioOpen ? (
                      <div className="space-y-3 rounded-md border border-border bg-card p-3">
                        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                          <div className="space-y-1">
                            <Label htmlFor="sign-tpl-field-role">{tSign('fields.assignedSignerSelect')}</Label>
                            <NativeSelect
                              id="sign-tpl-field-role"
                              disabled={!fieldsEditable}
                              value={selectedField.signerId}
                              onChange={(e) =>
                                updateFieldsDraft((prev) =>
                                  prev.map((f) => (f.localId === selectedField.localId ? { ...f, signerId: e.target.value } : f)),
                                )
                              }
                            >
                              {nonCcSavedRoles.map((r) => (
                                <NativeSelectOption key={r.id} value={r.id}>
                                  {r.roleLabel} ({r.roleKey})
                                </NativeSelectOption>
                              ))}
                            </NativeSelect>
                          </div>
                          <div className="space-y-1">
                            <Label htmlFor="sign-tpl-field-label">{tSign('fields.fieldLabelInput')}</Label>
                            <Input
                              id="sign-tpl-field-label"
                              disabled={!fieldsEditable}
                              value={selectedField.label ?? ''}
                              onChange={(e) =>
                                updateFieldsDraft((prev) =>
                                  prev.map((f) =>
                                    f.localId === selectedField.localId ? { ...f, label: e.target.value || null } : f,
                                  ),
                                )
                              }
                            />
                          </div>
                          <div className="flex items-end justify-between gap-2">
                            <div className="flex items-center gap-2 pb-2">
                              <Checkbox
                                id="sign-tpl-field-required"
                                disabled={!fieldsEditable}
                                checked={selectedField.required}
                                onCheckedChange={(checked) =>
                                  updateFieldsDraft((prev) =>
                                    prev.map((f) =>
                                      f.localId === selectedField.localId ? { ...f, required: checked === true } : f,
                                    ),
                                  )
                                }
                              />
                              <Label htmlFor="sign-tpl-field-required">{tSign('fields.requiredToggle')}</Label>
                            </div>
                            <Button
                              type="button"
                              variant="destructive"
                              size="sm"
                              disabled={!fieldsEditable}
                              onClick={() => {
                                updateFieldsDraft((prev) => prev.filter((f) => f.localId !== selectedField.localId));
                                setSelectedFieldId(null);
                              }}
                            >
                              {tSign('fields.deleteField')}
                            </Button>
                          </div>
                        </div>

                        <FieldOptionsAndAttachmentEditor
                          field={selectedField}
                          disabled={!fieldsEditable}
                          onChangeOptions={(nextOptions) =>
                            updateFieldsDraft((prev) =>
                              prev.map((f) => (f.localId === selectedField.localId ? { ...f, options: nextOptions } : f)),
                            )
                          }
                          onChangeLabel={(nextLabel) =>
                            updateFieldsDraft((prev) =>
                              prev.map((f) => (f.localId === selectedField.localId ? { ...f, label: nextLabel } : f)),
                            )
                          }
                        />
                        {isPricingTableFieldType(selectedField.fieldType) ? (
                          <PricingTableConfigEditor
                            value={selectedField.options}
                            disabled={!fieldsEditable}
                            onChange={(nextConfig) =>
                              updateFieldsDraft((prev) =>
                                prev.map((f) =>
                                  f.localId === selectedField.localId ? { ...f, options: nextConfig } : f,
                                ),
                              )
                            }
                          />
                        ) : null}
                        <FieldValidationEditor
                          fieldType={selectedField.fieldType}
                          validation={selectedField.validation}
                          disabled={!fieldsEditable}
                          onChangeValidation={(nextValidation) =>
                            updateFieldsDraft((prev) =>
                              prev.map((f) =>
                                f.localId === selectedField.localId ? { ...f, validation: nextValidation } : f,
                              ),
                            )
                          }
                        />
                        {fieldsEditable ? (
                          <FieldLogicEditor
                            field={{
                              localId: selectedField.localId,
                              ownerId: selectedField.signerId,
                              fieldType: selectedField.fieldType,
                              label: selectedField.label,
                              options: selectedField.options,
                              fieldKey: selectedField.fieldKey ?? null,
                              condition: selectedField.condition ?? null,
                              formula: selectedField.formula ?? null,
                            }}
                            allFields={fieldsDraft.map((f) => ({
                              localId: f.localId,
                              ownerId: f.signerId,
                              fieldType: f.fieldType,
                              label: f.label,
                              options: f.options,
                              fieldKey: f.fieldKey ?? null,
                              condition: f.condition ?? null,
                              formula: f.formula ?? null,
                            }))}
                            owners={detail.roles.map((r) => ({
                              id: r.id,
                              label: r.roleLabel,
                              routingOrder: r.routingOrder,
                            }))}
                            routingMode={detail.template.routingMode}
                            onChangeFieldKey={(nextKey) =>
                              updateFieldsDraft((prev) =>
                                prev.map((f) =>
                                  f.localId === selectedField.localId ? { ...f, fieldKey: nextKey } : f,
                                ),
                              )
                            }
                            onChangeCondition={(nextCond) =>
                              updateFieldsDraft((prev) =>
                                prev.map((f) =>
                                  f.localId === selectedField.localId ? { ...f, condition: nextCond } : f,
                                ),
                              )
                            }
                            onChangeFormula={(nextFormula) =>
                              updateFieldsDraft((prev) =>
                                prev.map((f) =>
                                  f.localId === selectedField.localId ? { ...f, formula: nextFormula } : f,
                                ),
                              )
                            }
                          />
                        ) : null}
                      </div>
                    ) : null}

                    {!studioOpen ? (
                      <PdfCanvasViewer
                        pdfBytes={pdfQuery.data ?? null}
                        pageNumber={pageNumber}
                        pageCount={effectivePageCount}
                        scale={scale}
                        onPageChange={setPageNumber}
                        onScaleChange={setScale}
                        onPageCountDetected={setDetectedPages}
                        renderOverlay={(page) => (
                          <FieldOverlayLayer
                            pageNumber={page}
                            fields={fieldsForActiveDoc}
                            proposals={[]}
                            signers={overlaySigners}
                            selectedFieldId={selectedFieldId}
                            editable={fieldsEditable}
                            snappingEnabled={snappingEnabled}
                            onSelectField={setSelectedFieldId}
                            onUpdateFieldBox={(fieldId, box) =>
                              updateFieldsDraftLive((prev) =>
                                prev.map((f) => (f.localId === fieldId ? { ...f, ...clampFieldBox(box) } : f)),
                              )
                            }
                            onCommitFieldBox={handleCommitFieldBox}
                            onDeleteField={(fieldId) => {
                              updateFieldsDraft((prev) => prev.filter((f) => f.localId !== fieldId));
                              if (selectedFieldId === fieldId) setSelectedFieldId(null);
                            }}
                            onApplyProposal={() => {}}
                            onDismissProposal={() => {}}
                          />
                        )}
                      />
                    ) : null}

                    {selectedField && editable && !studioOpen ? (
                      <div className="flex flex-wrap items-center gap-1.5 text-xs">
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={!fieldsEditable}
                          onClick={() =>
                            updateFieldsDraft((prev) =>
                              prev.map((f) => (f.localId === selectedField.localId ? { ...f, ...nudgeFieldBox(f, -0.01, 0) } : f)),
                            )
                          }
                        >
                          {tSign('fields.moveLeft')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={!fieldsEditable}
                          onClick={() =>
                            updateFieldsDraft((prev) =>
                              prev.map((f) => (f.localId === selectedField.localId ? { ...f, ...nudgeFieldBox(f, 0.01, 0) } : f)),
                            )
                          }
                        >
                          {tSign('fields.moveRight')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={!fieldsEditable}
                          onClick={() =>
                            updateFieldsDraft((prev) =>
                              prev.map((f) => (f.localId === selectedField.localId ? { ...f, ...nudgeFieldBox(f, 0, -0.01) } : f)),
                            )
                          }
                        >
                          {tSign('fields.moveUp')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={!fieldsEditable}
                          onClick={() =>
                            updateFieldsDraft((prev) =>
                              prev.map((f) => (f.localId === selectedField.localId ? { ...f, ...nudgeFieldBox(f, 0, 0.01) } : f)),
                            )
                          }
                        >
                          {tSign('fields.moveDown')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={!fieldsEditable}
                          onClick={() =>
                            updateFieldsDraft((prev) =>
                              prev.map((f) => (f.localId === selectedField.localId ? { ...f, ...resizeFieldBox(f, 0.02, 0) } : f)),
                            )
                          }
                        >
                          {tSign('fields.wider')}
                        </Button>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          disabled={!fieldsEditable}
                          onClick={() =>
                            updateFieldsDraft((prev) =>
                              prev.map((f) => (f.localId === selectedField.localId ? { ...f, ...resizeFieldBox(f, -0.02, 0) } : f)),
                            )
                          }
                        >
                          {tSign('fields.narrower')}
                        </Button>
                      </div>
                    ) : null}
                  </CardContent>
                </Card>
              </>
            )}
          </div>
        </div>
        </div>
      ) : null}

      <SignTemplateTidyPanel
        orgSlug={slug}
        canWrite={canWriteSign}
        onOpenTemplate={(templateId) => {
          // Keep it selected even when the current tab or search hides it, then bring the detail into view.
          pendingCreatedIdRef.current = templateId;
          pendingDetailFocusIdRef.current = templateId;
          setSelectedId(templateId);
          if (typeof document !== 'undefined') {
            document.querySelector<HTMLElement>('[data-app-shell-scroller]')?.scrollTo({ top: 0 });
          }
          if (typeof window !== 'undefined') window.scrollTo({ top: 0 });
          // Already shown: focus now, the effect only runs when the shown template changes.
          if (shownDetailId === templateId) {
            pendingDetailFocusIdRef.current = null;
            detailHeadingRef.current?.focus();
          }
        }}
      />

      <ClauseLibraryPanel orgSlug={slug} canWrite={canWriteSign} />

      <Dialog
        open={createOpen}
        onOpenChange={(next) => {
          setCreateOpen(next);
          if (!next) {
            createPickTokenRef.current += 1;
            setCreateInspecting(false);
            setCreateFile(null);
            setCreateDriveImported(null);
            setCreateError(null);
            setCreateDocxStatus('idle');
            setCreateDocxResult(null);
          }
        }}
      >
        <DialogContent className="max-w-lg" closeLabel={common('close')}>
          <DialogHeader>
            <DialogTitle>{t('createTitle')}</DialogTitle>
            <DialogDescription>{t('createHint')}</DialogDescription>
          </DialogHeader>
          <CreateTemplateForm
            title={createTitle}
            description={createDesc}
            routingMode={createRouting}
            subject={createSubject}
            message={createMessage}
            file={createFile}
            error={createError}
            pending={createMutation.isPending}
            inspecting={createInspecting}
            docxStatus={createDocxStatus}
            docxResult={createDocxResult}
            driveImported={createDriveImported}
            onChangeTitle={setCreateTitle}
            onChangeDescription={setCreateDesc}
            onChangeRoutingMode={setCreateRouting}
            onChangeSubject={setCreateSubject}
            onChangeMessage={setCreateMessage}
            onChangeFile={(file) => void handleCreateFileChange(file)}
            onDriveImported={(imported) => {
              createPickTokenRef.current += 1;
              setCreateInspecting(false);
              setCreateFile(null);
              setCreateDocxStatus('idle');
              setCreateDocxResult(null);
              setCreateError(null);
              setCreateDriveImported(imported);
              setCreateTitle((prev) => (prev.trim() ? prev : imported.filename.replace(/\.(pdf|docx)$/i, '')));
            }}
            onDriveImportError={(message) => setCreateError(message)}
            onSubmit={onSubmitCreate}
          />
        </DialogContent>
      </Dialog>

      <Dialog
        open={instOpen}
        onOpenChange={(next) => {
          if (!next) instSessionRef.current += 1;
          setInstOpen(next);
        }}
      >
        <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto" closeLabel={common('close')}>
          <DialogHeader>
            <DialogTitle>{instCompleted ? t('mintedLinksTitle') : t('instantiateTitle')}</DialogTitle>
            <DialogDescription>
              {instCompleted ? t('mintedLinksHint') : t('instantiateDescription')}
            </DialogDescription>
          </DialogHeader>

          {instCompleted ? (
            <div className="space-y-3">
              {instCompleted.links.map((link) => {
                const url = buildSigningUrl(link.token);
                const label = link.signerName
                  ? link.roleLabel
                    ? `${link.signerName} (${link.roleLabel})`
                    : link.signerName
                  : link.signerId;
                return (
                  <div key={link.signerId} className="space-y-2 rounded-md border border-border p-3">
                    <p className="text-sm font-medium text-foreground">{label}</p>
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                      <span className="min-w-0 flex-1 break-all font-mono text-xs">{url}</span>
                      <Button type="button" variant="outline" size="sm" onClick={() => void handleCopy(url)}>
                        {t('copyButton')}
                      </Button>
                    </div>
                  </div>
                );
              })}
              <DialogFooter>
                <Button
                  type="button"
                  onClick={() => {
                    setInstOpen(false);
                    if (slug) {
                      void navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: instCompleted.envelopeId } });
                    }
                  }}
                >
                  {t('openEnvelopeButton')}
                </Button>
              </DialogFooter>
            </div>
          ) : (
            <InstantiateTemplateForm
              roles={detail?.roles ?? []}
              members={orgQuery.data?.members ?? []}
              documents={bundleDocuments}
              title={instTitle}
              recipients={instRecipients}
              mergeVariables={detail?.template.mergeVariables ?? []}
              mergeValues={instMergeValues}
              isStarterReflow={Boolean(detail?.template.starterConfig)}
              starterValues={instStarterValues}
              quoteItems={instQuoteItems}
              quoteCurrency={instQuoteCurrency}
              crmEnabled={crmEnabled}
              crmContacts={(crmContactsQuery.data?.items ?? []).map((c) => ({
                id: c.id,
                name: c.name,
                kind: c.kind,
                taxCode: c.taxCode,
              }))}
              crmQuotes={(crmQuotesQuery.data?.items ?? []).map((q) => ({
                id: q.id,
                number: q.number,
                partyName: q.partyName,
                total: q.total,
                currency: q.currency,
              }))}
              crmSalesOrders={(crmSalesOrdersQuery.data?.items ?? []).map((o) => ({
                id: o.id,
                number: o.number,
                buyerName: o.buyerName,
                total: o.total,
                currency: o.currency,
              }))}
              selectedContactId={instCrmContactId}
              selectedQuoteId={instCrmQuoteId}
              selectedSalesOrderId={instCrmSalesOrderId}
              prefillNotes={instPrefillNotes}
              prefillAiSuggested={instPrefillAiSuggested}
              prefillSummary={instPrefillSummary}
              prefillWarning={instPrefillWarning}
              prefillPending={prefillMutation.isPending}
              autoSend={instAutoSend}
              autoSendAllowed={autoSendAllowed}
              hasDefaultApprovers={(detail?.approvers?.length ?? 0) > 0}
              error={instError}
              pending={instantiateMutation.isPending}
              onChangeTitle={setInstTitle}
              onChangeRecipient={(roleKey, next) =>
                setInstRecipients((prev) => ({ ...prev, [roleKey]: next }))
              }
              onChangeStarterValue={(varKey, value) =>
                setInstStarterValues((prev) => ({ ...prev, [varKey]: value }))
              }
              onChangeMergeValue={(varKey, value) =>
                setInstMergeValues((prev) => ({ ...prev, [varKey]: value }))
              }
              onChangeQuoteItems={setInstQuoteItems}
              onChangeSelectedContactId={setInstCrmContactId}
              onChangeSelectedQuoteId={setInstCrmQuoteId}
              onChangeSelectedSalesOrderId={setInstCrmSalesOrderId}
              onChangePrefillNotes={setInstPrefillNotes}
              onRunPrefill={() => prefillMutation.mutate({ capturedSlug: slug, mode: 'crm' })}
              onRunVyPrefill={() => prefillMutation.mutate({ capturedSlug: slug, mode: 'vy' })}
              onChangeAutoSend={setInstAutoSend}
              onSubmit={onSubmitInstantiate}
            />
          )}
        </DialogContent>
      </Dialog>

      <TemplateQuickPreviewModal
        open={quickPreviewTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setQuickPreviewTarget(null);
        }}
        triggerRef={quickPreviewTriggerRef}
        template={quickPreviewTarget}
        detail={
          quickPreviewTarget && detail && detail.template.id === quickPreviewTarget.id
            ? detail
            : (quickPreviewDetailQuery.data ?? null)
        }
        canWrite={canWriteSign}
        loadingDetail={
          Boolean(quickPreviewTarget) &&
          (quickPreviewDetailQuery.isLoading || quickPreviewDetailQuery.isFetching)
        }
        detailError={quickPreviewDetailQuery.error ? errorMessage(quickPreviewDetailQuery.error) : null}
        onRetryDetail={() => {
          void quickPreviewDetailQuery.refetch();
        }}
        onUseTemplate={handleUseTemplateFromQuickPreview}
      />

      <DuplicateTemplateDialog
        open={duplicateTarget !== null}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) setDuplicateTarget(null);
        }}
        triggerRef={duplicateTriggerRef}
        sourceTemplate={duplicateTarget}
        canUseAi={canWriteSign}
        onOpenVariant={(newTemplateId, newStatus) => {
          setDuplicateTarget(null);
          pendingCreatedIdRef.current = newTemplateId;
          pendingDetailFocusIdRef.current = newTemplateId;
          const nextFilters = nextFiltersAfterTemplateDuplicate(tab, newStatus);
          if (nextFilters.tab !== tab) {
            setTab(nextFilters.tab);
          }
          setSearchQuery(nextFilters.searchQuery);
          setQuickFilter('all');
          setNeedsReviewOnly(false);
          setInsightsFilter('all');
          setSelectedId(newTemplateId);
          if (shownDetailId === newTemplateId) {
            pendingDetailFocusIdRef.current = null;
            detailHeadingRef.current?.focus();
          }
        }}
      />

      {detail && canOpenStudio ? (
        <SignTemplateStudioAdapter
          open={studioOpen}
          onClose={() => {
            if (!studioTriggerRef.current?.isConnected) {
              studioTriggerRef.current = openStudioBtnRef.current;
            }
            setStudioOpen(false);
          }}
          triggerRef={studioTriggerRef}
          nestedDialogOpen={dryRunOpen || instOpen || archiveOpen || duplicateTarget !== null || quickPreviewTarget !== null}
          orgKey={slug ?? 'default'}
          templateId={detail.template.id}
          templateTitle={metaTitle.trim() || detail.template.title}
          templateStatus={detail.template.status}
          inspectStatus={detail.template.inspectStatus}
          routingMode={metaRouting}
          pdfBytes={pdfQuery.data ?? null}
          pageNumber={pageNumber}
          pageCount={effectivePageCount}
          scale={scale}
          onPageChange={setPageNumber}
          onScaleChange={setScale}
          onPageCountDetected={setDetectedPages}
          documents={bundleDocuments}
          activeDocIndex={activeDoc?.docIndex ?? 1}
          onSelectDocument={(docIndex) => handleSelectBundleDoc(docIndex, 1)}
          roles={detail.roles}
          activeRoleId={activeRoleId || null}
          onSelectRole={setActiveRoleId}
          savingRoles={rolesMutation.isPending}
          onSaveQuickRoles={async (nextRoles) => {
            try {
              await rolesMutation.mutateAsync({
                templateId: detail.template.id,
                rolesRev: draftTracker.getRolesRevision(detail.template.id),
                ...(metaRouting !== detail.template.routingMode ? { routingMode: metaRouting } : {}),
                roles: nextRoles,
              });
              return true;
            } catch {
              return false;
            }
          }}
          fields={fieldsDraft}
          fieldsOnDoc={fieldsForActiveDoc}
          selectedFieldId={selectedFieldId}
          onSelectField={setSelectedFieldId}
          onAddField={handleAddField}
          onUpdateFieldBox={(fieldId, box) =>
            updateFieldsDraftLive((prev) =>
              prev.map((f) => (f.localId === fieldId ? { ...f, ...clampFieldBox(box) } : f)),
            )
          }
          onCommitFieldBox={handleCommitFieldBox}
          onDuplicateField={(sourceLocalId, nextBox) => {
            if (!fieldsDraft.some((f) => f.localId === sourceLocalId)) return;
            const newLocalId = `dup-${globalThis.crypto.randomUUID()}`;
            updateFieldsDraft((prev) => {
              const source = prev.find((f) => f.localId === sourceLocalId);
              if (!source) return [...prev];
              const existingKeys = new Set(prev.map((f) => f.fieldKey).filter((k): k is string => Boolean(k)));
              const fieldKey = autoFieldKeyFromLabel(source.label, source.fieldType, existingKeys);
              const clone = cloneFieldPlacement(source);
              return [
                ...prev,
                {
                  ...clone,
                  ...clampFieldBox(nextBox),
                  localId: newLocalId,
                  fieldKey,
                  proposedByAi: false,
                },
              ];
            });
            setSelectedFieldId(newLocalId);
          }}
          onCopyFieldToNextPage={(sourceLocalId, targetPage, nextBox) => {
            if (!Number.isInteger(targetPage) || targetPage < 1) return;
            if (!fieldsDraft.some((f) => f.localId === sourceLocalId)) return;
            const newLocalId = `dup-${globalThis.crypto.randomUUID()}`;
            updateFieldsDraft((prev) => {
              const source = prev.find((f) => f.localId === sourceLocalId);
              if (!source) return [...prev];
              const existingKeys = new Set(prev.map((f) => f.fieldKey).filter((k): k is string => Boolean(k)));
              const fieldKey = autoFieldKeyFromLabel(source.label, source.fieldType, existingKeys);
              const clone = cloneFieldPlacement(source);
              return [
                ...prev,
                {
                  ...clone,
                  ...clampFieldBox(nextBox),
                  pageNumber: targetPage,
                  localId: newLocalId,
                  fieldKey,
                  proposedByAi: false,
                },
              ];
            });
            setSelectedFieldId(newLocalId);
          }}
          onBatchUpdateFieldBoxes={(updates) => {
            if (updates.length === 0) return;
            const byId = new Map<string, NormalizedBox>(updates.map((u) => [u.fieldId, clampFieldBox(u.box)]));
            updateFieldsDraft((prev) =>
              prev.map((f) => {
                const nextBox = byId.get(f.localId);
                return nextBox ? { ...f, ...nextBox } : f;
              }),
            );
          }}
          onBatchDeleteFields={(fieldIds) => {
            if (fieldIds.length === 0) return;
            const idSet = new Set(fieldIds);
            updateFieldsDraft((prev) => prev.filter((f) => !idSet.has(f.localId)));
            if (selectedFieldId && idSet.has(selectedFieldId)) setSelectedFieldId(null);
          }}
          onDeleteField={(fieldId) => {
            updateFieldsDraft((prev) => prev.filter((f) => f.localId !== fieldId));
            if (selectedFieldId === fieldId) setSelectedFieldId(null);
          }}
          onPatchSelectedField={(fieldId, patch) =>
            updateFieldsDraft((prev) =>
              prev.map((f) => (f.localId === fieldId ? { ...f, ...patch } : f)),
            )
          }
          onAddAttachmentPack={handleAddAttachmentPack}
          initialAllPosition={initialAllPosition}
          onChangeInitialAllPosition={setInitialAllPosition}
          initialAllScope={initialAllScope}
          onChangeInitialAllScope={setInitialAllScope}
          onInitialAllPrecedingPages={handleInitialAllPrecedingPages}
          onInitialAllSigners={handleInitialAllSigners}
          onClearPlacedInitials={handleClearPlacedInitials}
          canUndo={canUndoFields}
          canRedo={canRedoFields}
          onUndo={handleUndoFields}
          onRedo={handleRedoFields}
          snappingEnabled={snappingEnabled}
          onToggleSnapping={() => setSnappingEnabled((prev) => !prev)}
          onOpenPreview={() => setDryRunOpen(true)}
          canPreview={
            rolesDraft.length > 0 ||
            detail.roles.length > 0 ||
            fieldsDraft.length > 0 ||
            detail.fields.length > 0
          }
          fieldsDirty={fieldsDirty}
          savingFields={fieldsSaving}
          onSaveFields={() => {
            if (nonCcSavedRoles.length === 0) return;
            fieldsMutation.mutate({
              templateId: detail.template.id,
              fieldsRev: draftTracker.getFieldsRevision(detail.template.id),
              fields: toTemplateFieldsSetPayload(fieldsDraft),
            });
          }}
          onPrimaryAction={() => {
            if (detail.template.status === 'draft') {
              updateMutation.mutate({ templateId: detail.template.id, status: 'active' });
            } else {
              openInstantiateDialog();
            }
          }}
          canPrimaryAction={
            detail.template.status === 'draft'
              ? detail.template.inspectStatus === 'passed' && !updateMutation.isPending
              : detail.template.status === 'active'
          }
          primaryActionLoading={
            updateMutation.isPending && updateMutation.variables?.status === 'active'
          }
          onVySuggestFields={() =>
            vySuggestFieldsMutation.mutate({
              templateId: detail.template.id,
              language: locale === 'en' ? 'en' : 'vi',
              // A template title often names a past counterparty;
              // Vy gets a neutral title instead (#8426, #8486).
              omitTitle: true,
            })
          }
          vySuggestingFields={vySuggestFieldsMutation.isPending}
          vySuggestions={vySuggestedFields}
          onApplyAllVySuggestions={handleApplyVySuggestionsInStudio}
          onApplySingleVyProposal={handleApplySingleVyProposal}
          onDismissVySuggestions={() => setVySuggestedFields(null)}
        />
      ) : null}

      {detail ? (
        <SignSignerDryRunDialog
          open={dryRunOpen}
          onOpenChange={setDryRunOpen}
          triggerRef={dryRunTriggerRef}
          mode="template"
          templateId={detail.template.id}
          title={metaTitle.trim() || detail.template.title}
          routingMode={metaRouting}
          roles={dryRunRoles}
          fields={dryRunFields}
          documents={dryRunDocuments}
          canWrite={canWriteSign}
          hasUnsavedChanges={
            editable &&
            (draftTracker.hasDirtyRoles(detail.template.id) ||
              draftTracker.hasDirtyFields(detail.template.id))
          }
        />
      ) : null}
      {detail && slug ? (
        <SignFieldResponsesDrawer
          open={fieldResponsesOpen}
          onOpenChange={setFieldResponsesOpen}
          slug={slug}
          triggerRef={fieldResponsesTriggerRef}
          initialTemplateId={detail.template.id}
          initialTemplateTitle={metaTitle.trim() || detail.template.title}
          templates={listQuery.data?.items.map((item) => ({ id: item.id, title: item.title }))}
          canAskVy={canWriteSign}
        />
      ) : null}

      <ConfirmDialog
        open={archiveOpen}
        onOpenChange={setArchiveOpen}
        title={t('archiveConfirmTitle')}
        description={t('archiveConfirmBody')}
        confirm={t('archive')}
        onConfirm={() => {
          if (!archiveMutation.isPending && detail) archiveMutation.mutate(detail.template.id);
        }}
      />

      {smeLibraryOpen ? (
        <SignStarterTemplatesDialog
          open={smeLibraryOpen}
          onOpenChange={setSmeLibraryOpen}
          canWrite={canWriteSign}
          defaultOrgName={defaultPartyAName}
          onInstalled={async (res) => {
            pendingCreatedIdRef.current = res.templateId;
            const nextFilters = nextFiltersAfterTemplateCreate(tab);
            if (nextFilters.tab !== tab) setTab(nextFilters.tab);
            setSearchQuery(nextFilters.searchQuery);
            setQuickFilter('all');
            setNeedsReviewOnly(false);
            setInsightsFilter('all');
            setSelectedId(res.templateId);
            await invalidateTemplates(res.templateId);
          }}
        />
      ) : null}

      {drafterOpen ? (
        <ContractDrafterDialog
          open={drafterOpen}
          onOpenChange={(next) => {
            setDrafterOpen(next);
            if (!next) setDrafterInitialKind(undefined);
          }}
          initialKind={drafterInitialKind}
          defaultPartyAName={defaultPartyAName}
          orgSlug={slug}
          hasWriterRole={canWriteSign}
          onEnvelopeCreated={async (envelopeId) => {
            await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
            if (slug) {
              await navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: envelopeId } });
            }
          }}
          onTemplateCreated={async (templateId) => {
            pendingCreatedIdRef.current = templateId;
            const nextFilters = nextFiltersAfterTemplateCreate(tab);
            if (nextFilters.tab !== tab) setTab(nextFilters.tab);
            setSearchQuery(nextFilters.searchQuery);
            setQuickFilter('all');
            setNeedsReviewOnly(false);
            setInsightsFilter('all');
            setSelectedId(templateId);
            await invalidateTemplates(templateId);
          }}
        />
      ) : null}
    </PageCanvas>
  );
}
