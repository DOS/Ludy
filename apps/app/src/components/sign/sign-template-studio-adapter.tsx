// SPDX-License-Identifier: AGPL-3.0-only
// Template adapter for the full-screen 3-pane Prepare Studio on /sign/templates (Slice 89, #8933).
import { useEffect, useId, useMemo, useState, type RefObject } from 'react';
import { useTranslations } from 'use-intl';
import type {
  SignFieldCondition,
  SignFieldFormula,
  SignFieldValidation,
  SignPricingTableConfig,
  SignTemplateSuggestedField,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import type {
  SignProposedField,
  SignTemplateDocumentSummary,
  SignTemplateRoleRecord,
  SignTemplateStatus,
} from '../../lib/sign-api.ts';
import {
  SIGN_SIGNER_ROLES,
  isPricingTableFieldType,
  nudgeFieldBox,
  resizeFieldBox,
  type DraftFieldPlacement,
  type InitialAllPosition,
  type InitialPageScope,
  type NormalizedBox,
  type SignAttachmentChecklistPackKey,
  type SignFieldType,
  type SignRoutingMode,
  type SignSignerRole,
} from '../../lib/sign-fields.ts';
import {
  buildQuickRolesSavePayload,
  computeTemplateInitialCoverage,
  nextTemplateQuickRoleKey,
  toStudioDocKey,
  toStudioDocumentsFromTemplateDocs,
  toStudioProposalsFromVyTemplateFields,
  toStudioSignersFromTemplateRoles,
  type TemplateQuickRoleDraft,
} from '../../lib/sign-template-studio.ts';
import { FieldLogicEditor } from './field-logic-editor.tsx';
import { FieldOptionsAndAttachmentEditor } from './field-options-editor.tsx';
import { FieldValidationEditor } from './field-validation-editor.tsx';
import { PricingTableConfigEditor } from './field-placer.tsx';
import { SignPrepareStudio } from './sign-prepare-studio.tsx';

export interface SignTemplateStudioVySuggestions {
  readonly templateId: string;
  readonly source: 'ai' | 'deterministic';
  readonly fields: readonly SignTemplateSuggestedField[];
}

export interface SignTemplateStudioAdapterProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly triggerRef?: RefObject<HTMLButtonElement | null> | undefined;
  readonly nestedDialogOpen?: boolean | undefined;
  readonly orgKey: string;
  readonly templateId: string;
  readonly templateTitle: string;
  readonly templateStatus: SignTemplateStatus;
  readonly inspectStatus: SignTemplateDocumentSummary['inspectStatus'];
  readonly routingMode: SignRoutingMode;
  readonly pdfBytes: Uint8Array | null;
  readonly pageNumber: number;
  readonly pageCount: number;
  readonly scale: number;
  readonly onPageChange: (nextPage: number) => void;
  readonly onScaleChange: (nextScale: number) => void;
  readonly onPageCountDetected?: ((count: number) => void) | undefined;
  readonly documents: readonly SignTemplateDocumentSummary[];
  readonly activeDocIndex: number;
  readonly onSelectDocument: (docIndex: number) => void;
  readonly roles: readonly SignTemplateRoleRecord[];
  readonly activeRoleId: string | null;
  readonly onSelectRole: (roleId: string) => void;
  readonly savingRoles: boolean;
  readonly onSaveQuickRoles: (
    nextRoles: ReturnType<typeof buildQuickRolesSavePayload>,
  ) => Promise<boolean> | void;
  readonly fields: readonly DraftFieldPlacement[];
  readonly fieldsOnDoc: readonly DraftFieldPlacement[];
  readonly selectedFieldId: string | null;
  readonly onSelectField: (fieldId: string | null) => void;
  readonly onAddField: (
    fieldType: SignFieldType,
    coords?: { pageNumber: number; xCenterNorm: number; yCenterNorm: number },
    labelOverride?: string,
  ) => void;
  readonly onUpdateFieldBox: (fieldId: string, box: NormalizedBox) => void;
  readonly onCommitFieldBox: (fieldId: string, originBox: NormalizedBox, finalBox: NormalizedBox) => void;
  readonly onDuplicateField?: (fieldId: string, nextBox: NormalizedBox) => void;
  readonly onCopyFieldToNextPage?: (fieldId: string, targetPage: number, nextBox: NormalizedBox) => void;
  readonly onBatchUpdateFieldBoxes?: (
    updates: readonly { readonly fieldId: string; readonly box: NormalizedBox }[],
  ) => void;
  readonly onBatchDeleteFields?: (fieldIds: readonly string[]) => void;
  readonly onDeleteField: (fieldId: string) => void;
  readonly onPatchSelectedField: (
    fieldId: string,
    patch: Partial<{
      signerId: string;
      label: string | null;
      required: boolean;
      options: string[] | SignPricingTableConfig | null;
      fieldKey: string | null;
      condition: SignFieldCondition | null;
      formula: SignFieldFormula | null;
      validation: SignFieldValidation | null;
    }>,
  ) => void;
  readonly onAddAttachmentPack: (packKey: SignAttachmentChecklistPackKey) => void;
  readonly initialAllPosition: InitialAllPosition;
  readonly onChangeInitialAllPosition: (position: InitialAllPosition) => void;
  readonly initialAllScope: InitialPageScope;
  readonly onChangeInitialAllScope: (scope: InitialPageScope) => void;
  readonly onInitialAllPrecedingPages: () => void;
  readonly onInitialAllSigners: () => void;
  readonly onClearPlacedInitials: () => void;
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
  readonly snappingEnabled: boolean;
  readonly onToggleSnapping: () => void;
  readonly onOpenPreview: () => void;
  readonly canPreview: boolean;
  readonly fieldsDirty: boolean;
  readonly savingFields: boolean;
  readonly onSaveFields: () => void;
  readonly onPrimaryAction: () => void;
  readonly canPrimaryAction: boolean;
  readonly primaryActionLoading: boolean;
  readonly onVySuggestFields?: (() => void) | undefined;
  readonly vySuggestingFields?: boolean | undefined;
  readonly vySuggestions?: SignTemplateStudioVySuggestions | null | undefined;
  readonly onApplyAllVySuggestions?: (() => void) | undefined;
  readonly onApplySingleVyProposal?: ((proposal: SignProposedField, adjustedBox?: NormalizedBox) => void) | undefined;
  readonly onDismissVySuggestions?: (() => void) | undefined;
}

function toQuickRoleDrafts(roles: readonly SignTemplateRoleRecord[]): TemplateQuickRoleDraft[] {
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

export function SignTemplateStudioAdapter({
  open,
  onClose,
  triggerRef,
  nestedDialogOpen = false,
  orgKey,
  templateId,
  templateTitle,
  templateStatus,
  inspectStatus,
  routingMode,
  pdfBytes,
  pageNumber,
  pageCount,
  scale,
  onPageChange,
  onScaleChange,
  onPageCountDetected,
  documents,
  activeDocIndex,
  onSelectDocument,
  roles,
  activeRoleId,
  onSelectRole,
  savingRoles,
  onSaveQuickRoles,
  fields,
  fieldsOnDoc,
  selectedFieldId,
  onSelectField,
  onAddField,
  onUpdateFieldBox,
  onCommitFieldBox,
  onDuplicateField,
  onCopyFieldToNextPage,
  onBatchUpdateFieldBoxes,
  onBatchDeleteFields,
  onDeleteField,
  onPatchSelectedField,
  onAddAttachmentPack,
  initialAllPosition,
  onChangeInitialAllPosition,
  initialAllScope,
  onChangeInitialAllScope,
  onInitialAllPrecedingPages,
  onInitialAllSigners,
  onClearPlacedInitials,
  canUndo,
  canRedo,
  onUndo,
  onRedo,
  snappingEnabled,
  onToggleSnapping,
  onOpenPreview,
  canPreview,
  fieldsDirty,
  savingFields,
  onSaveFields,
  onPrimaryAction,
  canPrimaryAction,
  primaryActionLoading,
  onVySuggestFields,
  vySuggestingFields = false,
  vySuggestions = null,
  onApplyAllVySuggestions,
  onApplySingleVyProposal,
  onDismissVySuggestions,
}: SignTemplateStudioAdapterProps) {
  const tSign = useTranslations('sign');
  const tTpl = useTranslations('sign.templates');
  const tTplStudio = useTranslations('sign.templateStudio');
  const idPrefix = useId();

  const [quickRoleEditOpen, setQuickRoleEditOpen] = useState(false);
  const [quickRolesDraft, setQuickRolesDraft] = useState<TemplateQuickRoleDraft[]>(() => toQuickRoleDrafts(roles));
  const [dismissedProposalIds, setDismissedProposalIds] = useState<string[]>([]);
  const [externalAnnouncement, setExternalAnnouncement] = useState('');

  // Reset adapter-local state cleanly on org/template switch or studio close.
  useEffect(() => {
    setQuickRoleEditOpen(false);
    setDismissedProposalIds([]);
    setExternalAnnouncement('');
  }, [orgKey, templateId, open]);

  // Keep quick role draft synced with saved roles when editor is closed.
  useEffect(() => {
    if (!quickRoleEditOpen) {
      setQuickRolesDraft(toQuickRoleDrafts(roles));
    }
  }, [roles, quickRoleEditOpen]);

  // Clear dismissed proposal list whenever a fresh Vy suggestion batch arrives.
  useEffect(() => {
    setDismissedProposalIds([]);
  }, [vySuggestions]);

  const studioSigners = useMemo(() => toStudioSignersFromTemplateRoles(roles), [roles]);
  const nonCcRoles = useMemo(() => roles.filter((r) => r.signerRole !== 'cc'), [roles]);
  const signingRolesCount = useMemo(
    () => roles.filter((r) => r.signerRole === 'signer').length,
    [roles],
  );
  const studioDocuments = useMemo(() => toStudioDocumentsFromTemplateDocs(documents), [documents]);
  const activeDocKey = useMemo(
    () => toStudioDocKey(activeDocIndex, documents),
    [activeDocIndex, documents],
  );

  const initialCoverage = useMemo(
    () =>
      computeTemplateInitialCoverage({
        fieldsOnDoc,
        activeRoleId,
        pageCount,
        scope: initialAllScope,
      }),
    [fieldsOnDoc, activeRoleId, pageCount, initialAllScope],
  );
  const docInitialsCount = useMemo(
    () => fieldsOnDoc.filter((f) => f.fieldType === 'initials').length,
    [fieldsOnDoc],
  );

  const selectedField = useMemo(
    () => fieldsOnDoc.find((f) => f.localId === selectedFieldId) ?? null,
    [fieldsOnDoc, selectedFieldId],
  );

  const activeVySuggestions =
    vySuggestions && vySuggestions.templateId === templateId && vySuggestions.fields.length > 0
      ? vySuggestions
      : null;

  const studioProposals = useMemo(() => {
    if (!activeVySuggestions || activeDocIndex !== 1) return [];
    const targetRoleId = activeRoleId || nonCcRoles[0]?.id || null;
    return toStudioProposalsFromVyTemplateFields({
      templateId,
      suggested: activeVySuggestions.fields,
      dismissedIds: new Set(dismissedProposalIds),
      targetRoleId,
      pageCount,
    });
  }, [activeVySuggestions, activeDocIndex, activeRoleId, nonCcRoles, templateId, dismissedProposalIds, pageCount]);

  const handleToggleQuickRoles = () => {
    setQuickRoleEditOpen((prev) => {
      if (!prev) {
        setQuickRolesDraft(toQuickRoleDrafts(roles));
      }
      return !prev;
    });
  };

  const handleAddQuickRole = () => {
    if (savingRoles) return;
    const roleKey = nextTemplateQuickRoleKey(quickRolesDraft);
    setQuickRolesDraft((prev) => [
      ...prev,
      {
        localId: `quick-${roleKey}-${String(prev.length + 1)}`,
        roleKey,
        signerRole: 'signer',
        roleLabel: `${tTpl('roleTypeSigner')} ${String(prev.length + 1)}`,
        routingOrder: prev.length + 1,
        deliveryMode: 'link',
        requireEmailOtp: false,
        fixedUserId: null,
      },
    ]);
  };

  const handleCommitQuickRoles = async () => {
    if (savingRoles || quickRolesDraft.length === 0) return;
    const res = await onSaveQuickRoles(buildQuickRolesSavePayload(quickRolesDraft));
    if (res === false) return;
    setQuickRoleEditOpen(false);
    setExternalAnnouncement(tTplStudio('announceRolesSaved'));
  };

  const quickRolesPanel = quickRoleEditOpen ? (
    <div
      className="space-y-2 rounded-lg border border-border bg-muted/30 p-2.5"
      data-testid="studio-template-quick-roles-panel"
    >
      <p className="text-xs font-semibold text-foreground">{tTplStudio('quickEditTitle')}</p>
      {quickRolesDraft.length === 0 ? (
        <p className="text-xs text-muted-foreground">{tTplStudio('quickEditNoRolesHint')}</p>
      ) : (
        <div className="space-y-2">
          {quickRolesDraft.map((role, idx) => {
            const labelId = `${idPrefix}-quick-role-label-${String(idx)}`;
            const typeId = `${idPrefix}-quick-role-type-${String(idx)}`;
            return (
              <div key={role.localId} className="space-y-1.5 rounded border border-border bg-background p-2">
                <div className="space-y-1">
                  <Label htmlFor={labelId} className="text-xs">
                    {tTplStudio('quickEditRoleLabel', { index: String(idx + 1) })}
                  </Label>
                  <Input
                    id={labelId}
                    className="min-h-11 text-xs"
                    value={role.roleLabel}
                    aria-disabled={savingRoles || undefined}
                    onChange={(e) => {
                      if (savingRoles) return;
                      const val = e.target.value;
                      setQuickRolesDraft((prev) =>
                        prev.map((item, i) => (i === idx ? { ...item, roleLabel: val } : item)),
                      );
                    }}
                    data-testid={`studio-quick-role-label-${String(idx)}`}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={typeId} className="text-xs">
                    {tTplStudio('quickEditRoleType', { index: String(idx + 1) })}
                  </Label>
                  <NativeSelect
                    id={typeId}
                    className="min-h-11 w-full text-xs"
                    value={role.signerRole}
                    disabled={savingRoles}
                    onChange={(e) => {
                      const nextRole = e.target.value as SignSignerRole;
                      setQuickRolesDraft((prev) =>
                        prev.map((item, i) =>
                          i === idx
                            ? {
                                ...item,
                                signerRole: nextRole,
                                requireEmailOtp: nextRole === 'cc' ? false : item.requireEmailOtp,
                                fixedUserId: nextRole === 'cc' ? null : item.fixedUserId,
                              }
                            : item,
                        ),
                      );
                    }}
                    data-testid={`studio-quick-role-type-${String(idx)}`}
                  >
                    {SIGN_SIGNER_ROLES.map((sr) => (
                      <NativeSelectOption key={sr} value={sr}>
                        {sr === 'signer'
                          ? tTpl('roleTypeSigner')
                          : sr === 'approver'
                            ? tTpl('roleTypeApprover')
                            : tTpl('roleTypeCc')}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="min-h-11 flex-1 text-xs"
          aria-disabled={savingRoles || undefined}
          onClick={handleAddQuickRole}
          data-testid="studio-quick-role-add-btn"
        >
          + {tTplStudio('quickEditAddRole')}
        </Button>
        <Button
          type="button"
          size="sm"
          className="min-h-11 text-xs aria-disabled:cursor-not-allowed aria-disabled:opacity-50"
          focusableWhenDisabled
          aria-disabled={savingRoles || quickRolesDraft.length === 0 || undefined}
          loading={savingRoles}
          onClick={() => void handleCommitQuickRoles()}
          data-testid="studio-quick-role-save-btn"
        >
          {tTplStudio('quickEditSave')}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="min-h-11 text-xs"
          onClick={() => setQuickRoleEditOpen(false)}
          data-testid="studio-quick-role-cancel-btn"
        >
          {tTplStudio('quickEditCancel')}
        </Button>
      </div>
    </div>
  ) : null;

  const canvasBanner =
    activeVySuggestions && onApplyAllVySuggestions ? (
      <div
        className="mx-auto mb-3 flex w-full max-w-2xl flex-wrap items-center justify-between gap-2 rounded-lg border border-primary/30 bg-card px-3 py-2 shadow-sm"
        data-testid="studio-template-vy-banner"
      >
        <div className="min-w-0 space-y-1">
          <p className="text-xs font-semibold text-foreground">
            {activeVySuggestions.source === 'ai'
              ? tTplStudio('vyBannerTitle', { count: String(activeVySuggestions.fields.length) })
              : tTplStudio('vyBannerDeterministicTitle', {
                  count: String(activeVySuggestions.fields.length),
                })}
          </p>
          <div className="flex flex-wrap gap-1">
            {activeVySuggestions.fields.map((f) => (
              <Badge key={f.fieldKey} variant="secondary" className="text-xs">
                {f.label}
              </Badge>
            ))}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            className="min-h-11 text-xs"
            onClick={() => {
              onApplyAllVySuggestions();
              setExternalAnnouncement(
                tTplStudio('announceVyApplied', { count: String(activeVySuggestions.fields.length) }),
              );
            }}
            data-testid="studio-template-vy-apply-all-btn"
          >
            {tTplStudio('vyBannerApplyAll')}
          </Button>
          {onDismissVySuggestions ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 text-xs"
              onClick={onDismissVySuggestions}
              data-testid="studio-template-vy-dismiss-btn"
            >
              {tTplStudio('vyBannerDismiss')}
            </Button>
          ) : null}
        </div>
      </div>
    ) : null;

  const roleSelectId = `${idPrefix}-field-role`;
  const labelInputId = `${idPrefix}-field-label`;
  const requiredCheckboxId = `${idPrefix}-field-required`;

  const inspectorContent = selectedField ? (
    <div className="space-y-3" data-testid="studio-template-field-inspector">
      <div className="space-y-1">
        <Label htmlFor={roleSelectId} className="text-xs">
          {tSign('fields.assignedSignerSelect')}
        </Label>
        <NativeSelect
          id={roleSelectId}
          className="min-h-11 w-full text-xs"
          disabled={savingFields}
          value={selectedField.signerId}
          onChange={(e) => onPatchSelectedField(selectedField.localId, { signerId: e.target.value })}
          data-testid="studio-inspector-role-select"
        >
          {nonCcRoles.map((r) => (
            <NativeSelectOption key={r.id} value={r.id}>
              {r.roleLabel} ({r.roleKey})
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      <div className="space-y-1">
        <Label htmlFor={labelInputId} className="text-xs">
          {tSign('fields.fieldLabelInput')}
        </Label>
        <Input
          id={labelInputId}
          className="min-h-11 text-xs"
          disabled={savingFields}
          value={selectedField.label ?? ''}
          onChange={(e) =>
            onPatchSelectedField(selectedField.localId, { label: e.target.value || null })
          }
          data-testid="studio-inspector-label-input"
        />
      </div>

      <div className="flex items-center justify-between gap-2">
        <div className="flex min-h-11 items-center gap-2">
          <Checkbox
            id={requiredCheckboxId}
            disabled={savingFields}
            checked={selectedField.required}
            onCheckedChange={(checked) =>
              onPatchSelectedField(selectedField.localId, { required: checked === true })
            }
            data-testid="studio-inspector-required-checkbox"
          />
          <Label htmlFor={requiredCheckboxId} className="text-xs">
            {tSign('fields.requiredToggle')}
          </Label>
        </div>
        <Button
          type="button"
          variant="destructive"
          size="sm"
          className="min-h-11 text-xs"
          aria-disabled={savingFields || undefined}
          onClick={() => {
            if (savingFields) return;
            onDeleteField(selectedField.localId);
          }}
          data-testid="studio-inspector-delete-btn"
        >
          {tSign('fields.deleteField')}
        </Button>
      </div>

      <FieldOptionsAndAttachmentEditor
        field={selectedField}
        disabled={savingFields}
        onChangeOptions={(nextOptions) =>
          onPatchSelectedField(selectedField.localId, { options: nextOptions })
        }
        onChangeLabel={(nextLabel) =>
          onPatchSelectedField(selectedField.localId, { label: nextLabel })
        }
      />

      {isPricingTableFieldType(selectedField.fieldType) ? (
        <PricingTableConfigEditor
          value={selectedField.options}
          disabled={savingFields}
          onChange={(nextConfig) =>
            onPatchSelectedField(selectedField.localId, { options: nextConfig })
          }
        />
      ) : null}

      <FieldValidationEditor
        fieldType={selectedField.fieldType}
        validation={selectedField.validation}
        disabled={savingFields}
        onChangeValidation={(nextValidation) =>
          onPatchSelectedField(selectedField.localId, { validation: nextValidation })
        }
      />

      {!savingFields ? (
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
          allFields={fields.map((f) => ({
            localId: f.localId,
            ownerId: f.signerId,
            fieldType: f.fieldType,
            label: f.label,
            options: f.options,
            fieldKey: f.fieldKey ?? null,
            condition: f.condition ?? null,
            formula: f.formula ?? null,
          }))}
          owners={roles.map((r) => ({
            id: r.id,
            label: r.roleLabel,
            routingOrder: r.routingOrder,
          }))}
          routingMode={routingMode}
          onChangeFieldKey={(nextKey) =>
            onPatchSelectedField(selectedField.localId, { fieldKey: nextKey })
          }
          onChangeCondition={(nextCond) =>
            onPatchSelectedField(selectedField.localId, { condition: nextCond })
          }
          onChangeFormula={(nextFormula) =>
            onPatchSelectedField(selectedField.localId, { formula: nextFormula })
          }
        />
      ) : null}

      <div className="grid grid-cols-2 gap-1.5 border-t border-border pt-2.5 text-xs">
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 text-xs"
          aria-disabled={savingFields || undefined}
          onClick={() => {
            if (savingFields) return;
            onCommitFieldBox(selectedField.localId, selectedField, nudgeFieldBox(selectedField, -0.01, 0));
          }}
        >
          {tSign('fields.moveLeft')}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 text-xs"
          aria-disabled={savingFields || undefined}
          onClick={() => {
            if (savingFields) return;
            onCommitFieldBox(selectedField.localId, selectedField, nudgeFieldBox(selectedField, 0.01, 0));
          }}
        >
          {tSign('fields.moveRight')}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 text-xs"
          aria-disabled={savingFields || undefined}
          onClick={() => {
            if (savingFields) return;
            onCommitFieldBox(selectedField.localId, selectedField, nudgeFieldBox(selectedField, 0, -0.01));
          }}
        >
          {tSign('fields.moveUp')}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 text-xs"
          aria-disabled={savingFields || undefined}
          onClick={() => {
            if (savingFields) return;
            onCommitFieldBox(selectedField.localId, selectedField, nudgeFieldBox(selectedField, 0, 0.01));
          }}
        >
          {tSign('fields.moveDown')}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 text-xs"
          aria-disabled={savingFields || undefined}
          onClick={() => {
            if (savingFields) return;
            onCommitFieldBox(selectedField.localId, selectedField, resizeFieldBox(selectedField, 0.02, 0));
          }}
        >
          {tSign('fields.wider')}
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 text-xs"
          aria-disabled={savingFields || undefined}
          onClick={() => {
            if (savingFields) return;
            onCommitFieldBox(selectedField.localId, selectedField, resizeFieldBox(selectedField, -0.02, 0));
          }}
        >
          {tSign('fields.narrower')}
        </Button>
      </div>
    </div>
  ) : null;

  const primaryActionLabel =
    templateStatus === 'draft'
      ? tTplStudio('activateTemplateButton')
      : tTplStudio('instantiateTemplateButton');
  const sendDisabledReason =
    templateStatus === 'draft' && inspectStatus !== 'passed'
      ? inspectStatus === 'failed'
        ? tSign('sendConfirm.readyHints.INSPECT_FAILED')
        : tSign('sendConfirm.readyHints.NOT_INSPECTED')
      : null;

  return (
    <SignPrepareStudio
      open={open}
      onClose={onClose}
      {...(triggerRef ? { triggerRef } : {})}
      nestedDialogOpen={nestedDialogOpen}
      orgKey={orgKey}
      envelopeTitle={templateTitle}
      breadcrumbText={tTplStudio('stepBreadcrumb')}
      recipientsHeading={tTplStudio('rolesHeading')}
      editSignersLabel={tTplStudio('editRolesButton')}
      onEditSigners={handleToggleQuickRoles}
      extraRecipientPanel={quickRolesPanel}
      canvasBanner={canvasBanner}
      externalAnnouncement={externalAnnouncement}
      pdfBytes={pdfBytes}
      pageNumber={pageNumber}
      pageCount={pageCount}
      scale={scale}
      onPageChange={onPageChange}
      onScaleChange={onScaleChange}
      {...(onPageCountDetected ? { onPageCountDetected } : {})}
      documents={studioDocuments}
      activeDocKey={activeDocKey}
      onSelectDocument={(_docId, docIndex) => onSelectDocument(docIndex)}
      signers={studioSigners}
      activeSignerId={activeRoleId}
      onSelectSigner={onSelectRole}
      fields={fields}
      fieldsOnDoc={fieldsOnDoc}
      proposals={studioProposals}
      selectedFieldId={selectedFieldId}
      onSelectField={onSelectField}
      onAddField={onAddField}
      onUpdateFieldBox={onUpdateFieldBox}
      onCommitFieldBox={onCommitFieldBox}
      {...(onDuplicateField ? { onDuplicateField } : {})}
      {...(onCopyFieldToNextPage ? { onCopyFieldToNextPage } : {})}
      {...(onBatchUpdateFieldBoxes ? { onBatchUpdateFieldBoxes } : {})}
      {...(onBatchDeleteFields ? { onBatchDeleteFields } : {})}
      onDeleteField={onDeleteField}
      onApplyProposal={(proposal, adjustedBox) => {
        onApplySingleVyProposal?.(proposal, adjustedBox);
        setDismissedProposalIds((prev) =>
          prev.includes(proposal.proposalId) ? prev : [...prev, proposal.proposalId],
        );
      }}
      onDismissProposal={(proposalId) => {
        setDismissedProposalIds((prev) =>
          prev.includes(proposalId) ? prev : [...prev, proposalId],
        );
      }}
      onAddAttachmentPack={onAddAttachmentPack}
      initialAllPosition={initialAllPosition}
      onChangeInitialAllPosition={onChangeInitialAllPosition}
      initialAllScope={initialAllScope}
      onChangeInitialAllScope={onChangeInitialAllScope}
      onInitialAllPrecedingPages={onInitialAllPrecedingPages}
      signingSignersCount={signingRolesCount}
      onInitialAllSigners={onInitialAllSigners}
      initialCoverage={initialCoverage}
      docInitialsCount={docInitialsCount}
      onClearPlacedInitials={onClearPlacedInitials}
      canUndo={canUndo}
      canRedo={canRedo}
      onUndo={onUndo}
      onRedo={onRedo}
      snappingEnabled={snappingEnabled}
      onToggleSnapping={onToggleSnapping}
      onOpenPreview={onOpenPreview}
      canPreview={canPreview}
      fieldsDirty={fieldsDirty}
      savingFields={savingFields}
      onSaveDraft={onSaveFields}
      saveButtonLabel={tTplStudio('saveFieldsButton')}
      saveButtonTestId="studio-template-save-fields-btn"
      canSend={canPrimaryAction && (templateStatus !== 'draft' || inspectStatus === 'passed')}
      sendDisabledReason={sendDisabledReason}
      onOpenSend={onPrimaryAction}
      primaryActionLabel={primaryActionLabel}
      primaryActionTestId="studio-template-primary-btn"
      primaryActionLoading={primaryActionLoading}
      {...(onVySuggestFields && inspectStatus === 'passed' ? { onVySuggestFields } : {})}
      vySuggestingFields={vySuggestingFields}
      inspectorContent={inspectorContent}
    />
  );
}
