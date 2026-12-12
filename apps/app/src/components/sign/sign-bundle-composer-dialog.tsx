// SPDX-License-Identifier: AGPL-3.0-only
// Interactive Vietnam SME vertical packet presets and 1-tap multi-doc bundle composer dialog (Slice 70).
// Creates multi-document draft envelopes or draft templates using sign-starter-bundles.ts + signApi;
// never auto-sends envelopes and works 100% deterministically with AI off.
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type { SignContractCurrency, SignStarterTemplateKind } from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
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
import { cn } from '@ludy/ui/lib/utils';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage, queryClient } from '../../lib/api.ts';
import { getCurrentOrg } from '../../lib/http-fetch.ts';
import { SIGN_PACKET_MAX_BYTES, signApi, uploadSignPdf } from '../../lib/sign-api.ts';
import {
  SIGN_COMPOSER_DOC_CATALOG,
  SIGN_CUSTOM_PRESET_NAME_MAX,
  SIGN_PACKET_MAX_DOCS,
  SIGN_PACKET_MIN_DOCS,
  SIGN_VERTICAL_PACKET_PRESETS,
  addComposerDocument,
  buildComposerDocVariablesList,
  buildComposerDocsFromKinds,
  buildComposerDocsFromPreset,
  deleteCustomPacketPreset,
  executeComposedBundleAction,
  getVerticalPacketPreset,
  loadSavedCustomPacketPresets,
  parseComposerContractValue,
  recommendMissingPacketDocuments,
  removeComposerDocument,
  reorderComposerDocument,
  saveCustomPacketPreset,
  validateComposerSelection,
  type SignComposerDocItem,
  type SignSavedCustomPacketPreset,
  type SignVerticalPacketPresetDef,
  type SignVerticalPacketPresetId,
} from '../../lib/sign-packet-presets.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

export interface SignBundleComposerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Only writers can create bundle templates or draft envelopes. Defaults to true. */
  canWrite?: boolean | undefined;
  /** Organization display name used to prefill Party A. */
  orgName?: string | null | undefined;
  /** Organization slug or ID used to scope saved local custom presets cleanly per tenant. */
  orgScope?: string | null | undefined;
  /** Called after a multi-doc draft template is created. */
  onTemplateCreated?: ((templateId: string, presetKey: string) => void | Promise<void>) | undefined;
  /** Called after a multi-doc draft envelope is created. */
  onDraftCreated?: ((envelopeId: string, presetKey: string) => void | Promise<void>) | undefined;
}

interface VyBundleReviewState {
  readonly proposedByAi: boolean;
  readonly summaryNote: string;
  readonly notes: ReadonlyArray<{ heading: string; body: string }>;
}

const TODAY_ISO = () => new Date().toISOString().slice(0, 10);

export function SignBundleComposerDialog({
  open,
  onOpenChange,
  canWrite = true,
  orgName,
  orgScope,
  onTemplateCreated,
  onDraftCreated,
}: SignBundleComposerDialogProps) {
  const t = useTranslations('sign.bundleComposer');
  const locale = useLocale();
  const isVi = locale.toLowerCase().startsWith('vi');
  const idPrefix = useId();
  const aiAvailability = useAiAvailability('sign', { enabled: open });

  const initialPreset = SIGN_VERTICAL_PACKET_PRESETS[0]!;
  const resolvedOrgScope = orgScope !== undefined ? orgScope : getCurrentOrg();

  const [selectedPresetId, setSelectedPresetId] = useState<SignVerticalPacketPresetId | 'custom'>(initialPreset.id);
  const [docs, setDocs] = useState<SignComposerDocItem[]>(() => buildComposerDocsFromPreset(initialPreset));
  const [addDocKind, setAddDocKind] = useState<SignStarterTemplateKind>('nda_mutual');
  const [bundleTitle, setBundleTitle] = useState(() => (isVi ? initialPreset.titleVi : initialPreset.titleEn));
  const [partyALabel, setPartyALabel] = useState(() => (isVi ? initialPreset.partyALabelVi : initialPreset.partyALabelEn));
  const [partyBLabel, setPartyBLabel] = useState(() => (isVi ? initialPreset.partyBLabelVi : initialPreset.partyBLabelEn));
  const [partyAName, setPartyAName] = useState(() => orgName?.trim() ?? '');
  const [partyBName, setPartyBName] = useState('');
  const [effectiveDate, setEffectiveDate] = useState(TODAY_ISO);
  const [contractValue, setContractValue] = useState('');
  const [currency, setCurrency] = useState<SignContractCurrency>('VND');
  const [savedPresets, setSavedPresets] = useState<SignSavedCustomPacketPreset[]>(() =>
    loadSavedCustomPacketPresets(resolvedOrgScope),
  );
  const [presetSaveName, setPresetSaveName] = useState('');
  const [vyPending, setVyPending] = useState(false);
  const [vyReview, setVyReview] = useState<VyBundleReviewState | null>(null);
  const [vyNotice, setVyNotice] = useState<string | null>(null);
  const [submittingMode, setSubmittingMode] = useState<'draft' | 'template' | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const busyRef = useRef(false);
  const wasOpenRef = useRef(false);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      setSavedPresets(loadSavedCustomPacketPresets(resolvedOrgScope));
      setPartyAName((prev) => prev || (orgName?.trim() ?? ''));
      setFormError(null);
      setVyNotice(null);
    }
    wasOpenRef.current = open;
  }, [open, orgName, resolvedOrgScope]);

  const recommendations = useMemo(() => recommendMissingPacketDocuments(docs), [docs]);
  const amountValidation = useMemo(() => parseComposerContractValue(contractValue), [contractValue]);
  const selectionValidation = useMemo(() => validateComposerSelection(docs), [docs]);

  const applyVerticalPreset = (preset: SignVerticalPacketPresetDef) => {
    setSelectedPresetId(preset.id);
    setDocs(buildComposerDocsFromPreset(preset));
    setBundleTitle(isVi ? preset.titleVi : preset.titleEn);
    setPartyALabel(isVi ? preset.partyALabelVi : preset.partyALabelEn);
    setPartyBLabel(isVi ? preset.partyBLabelVi : preset.partyBLabelEn);
    setFormError(null);
    setVyReview(null);
    setVyNotice(null);
  };

  const applySavedPreset = (preset: SignSavedCustomPacketPreset) => {
    setSelectedPresetId('custom');
    setDocs(buildComposerDocsFromKinds(preset.documentKinds, preset.id));
    setBundleTitle(preset.name);
    setCurrency(preset.currency);
    setFormError(null);
    setVyReview(null);
    setVyNotice(null);
  };

  const handleAddDoc = (kind: SignStarterTemplateKind) => {
    setDocs((prev) => addComposerDocument(prev, kind));
    setFormError(null);
  };

  const handleRemoveDoc = (docId: string) => {
    setDocs((prev) => removeComposerDocument(prev, docId));
    setFormError(null);
  };

  const handleMoveDoc = (index: number, direction: 'up' | 'down') => {
    setDocs((prev) => reorderComposerDocument(prev, index, direction));
  };

  const handleSavePreset = () => {
    const cleanName = presetSaveName.trim();
    if (!cleanName || !selectionValidation.ok) return;
    const updated = saveCustomPacketPreset(resolvedOrgScope, {
      name: cleanName,
      documentKinds: docs.map((doc) => doc.kind),
      currency,
    });
    setSavedPresets(updated);
    setPresetSaveName('');
    toast(t('presetSavedToast', { name: cleanName }));
  };

  const handleDeletePreset = (preset: SignSavedCustomPacketPreset) => {
    const updated = deleteCustomPacketPreset(resolvedOrgScope, preset.id);
    setSavedPresets(updated);
    toast(t('presetDeletedToast', { name: preset.name }));
  };

  const handleAskVy = async () => {
    if (vyPending || docs.length === 0) return;
    if (!amountValidation.ok) {
      setFormError(t('invalidAmountError'));
      return;
    }
    setVyPending(true);
    setVyNotice(null);
    setFormError(null);

    try {
      const varsList = buildComposerDocVariablesList(docs, {
        isVi,
        partyAName,
        partyALabel,
        partyBName,
        partyBLabel,
        contractValue,
        currency,
        effectiveDate,
      });
      const primaryVars = varsList[0];
      if (!primaryVars) return;
      const docLabels = docs.map((doc) => (isVi ? doc.labelVi : doc.labelEn)).join(', ');
      const instructions = isVi
        ? `Rà soát nhanh bộ hồ sơ gồm: ${docLabels}. Nêu ngắn gọn rủi ro thiếu tài liệu đi kèm hoặc điều khoản SME Việt Nam cần lưu ý trước khi tạo bản nháp.`
        : `Briefly review this Vietnam SME contract packet (${docLabels}) and suggest missing companion documents or key clauses to verify before drafting.`;

      const res = await signApi.proposeContractClauses({
        variables: primaryVars,
        instructions,
      });

      if (res.ai !== 'used') {
        setVyNotice(t('vyUnavailableNotice'));
        return;
      }

      setVyReview({
        proposedByAi: true,
        summaryNote: res.summaryNote?.trim() || t('vyReadyHint'),
        notes: res.proposedClauses.slice(0, 3).map((clause) => ({
          heading: clause.heading,
          body: clause.body,
        })),
      });
    } catch {
      setVyNotice(t('vyUnavailableNotice'));
    } finally {
      setVyPending(false);
    }
  };

  const handleSubmit = async (mode: 'draft' | 'template') => {
    if (!canWrite || busyRef.current) return;
    if (!bundleTitle.trim()) {
      setFormError(t('titleRequiredError'));
      return;
    }
    if (!selectionValidation.ok) {
      setFormError(t('minDocsHint', { min: String(SIGN_PACKET_MIN_DOCS), max: String(SIGN_PACKET_MAX_DOCS) }));
      return;
    }
    if (!amountValidation.ok) {
      setFormError(t('invalidAmountError'));
      return;
    }

    busyRef.current = true;
    setSubmittingMode(mode);
    setFormError(null);

    try {
      const activePreset =
        selectedPresetId !== 'custom' ? getVerticalPacketPreset(selectedPresetId) : null;
      const description = activePreset
        ? isVi
          ? activePreset.descriptionVi
          : activePreset.descriptionEn
        : undefined;

      const result = await executeComposedBundleAction({
        mode,
        title: bundleTitle,
        description,
        docs,
        shared: {
          isVi,
          partyAName,
          partyALabel,
          partyBName,
          partyBLabel,
          contractValue,
          currency,
          effectiveDate,
        },
        maxBytes: SIGN_PACKET_MAX_BYTES,
        api: {
          renderStarterContractPdf: signApi.renderStarterContractPdf,
          uploadSignPdf,
          createTemplate: signApi.createTemplate,
          addTemplateDocument: signApi.addTemplateDocument,
          setTemplateRoles: signApi.setTemplateRoles,
          setTemplateFields: signApi.setTemplateFields,
          createEnvelope: signApi.createEnvelope,
          addEnvelopeDocument: signApi.addEnvelopeDocument,
          addSigner: signApi.addSigner,
          setFields: signApi.setFields,
        },
      });

      if (!result.ok) {
        if (result.code === 'SIZE_LIMIT_EXCEEDED') {
          const msg = t('sizeLimitExceeded', { maxMb: '25' });
          setFormError(msg);
          toast(msg, 'error');
        } else if (result.code === 'INVALID_AMOUNT') {
          setFormError(t('invalidAmountError'));
        } else if (result.code === 'TITLE_REQUIRED') {
          setFormError(t('titleRequiredError'));
        } else {
          setFormError(t('minDocsHint', { min: String(SIGN_PACKET_MIN_DOCS), max: String(SIGN_PACKET_MAX_DOCS) }));
        }
        return;
      }

      if (result.mode === 'template') {
        await queryClient.invalidateQueries({ queryKey: ['sign', 'templates'] });
        toast(
          t('templateCreatedToast', {
            title: bundleTitle.trim(),
            docs: String(result.documentCount),
          }),
        );
        await onTemplateCreated?.(result.templateId, selectedPresetId);
        onOpenChange(false);
        return;
      }

      await queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
      toast(
        t('draftCreatedToast', {
          title: bundleTitle.trim(),
          docs: String(result.documentCount),
        }),
      );
      await onDraftCreated?.(result.envelopeId, selectedPresetId);
      onOpenChange(false);
    } catch (err) {
      const msg = errorMessage(err);
      setFormError(msg);
      toast(msg, 'error');
    } finally {
      busyRef.current = false;
      setSubmittingMode(null);
    }
  };

  const isSubmitting = submittingMode !== null;
  const canSubmit = canWrite && !isSubmitting && selectionValidation.ok && amountValidation.ok && bundleTitle.trim().length > 0;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[88vh] overflow-y-auto sm:max-w-2xl"
        closeLabel={t('closeButton')}
        data-testid="sign-bundle-composer-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogSubtitle')}</DialogDescription>
        </DialogHeader>

        <div className="space-y-4 text-xs">
          {/* 1. Curated Vietnam SME vertical presets */}
          <div className="space-y-2">
            <p className="font-medium text-foreground">{t('presetsHeading')}</p>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2" data-testid="bundle-composer-presets">
              {SIGN_VERTICAL_PACKET_PRESETS.map((preset) => {
                const isSelected = selectedPresetId === preset.id;
                const title = isVi ? preset.titleVi : preset.titleEn;
                const vertical = isVi ? preset.verticalVi : preset.verticalEn;
                const desc = isVi ? preset.descriptionVi : preset.descriptionEn;
                return (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => applyVerticalPreset(preset)}
                    aria-pressed={isSelected}
                    data-testid={`bundle-preset-btn-${preset.id}`}
                    className={cn(
                      'min-h-11 rounded-lg border p-2.5 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
                      isSelected
                        ? 'border-primary bg-primary/5 text-foreground'
                        : 'border-border bg-background text-foreground hover:bg-muted/40',
                    )}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-semibold">{title}</span>
                      <Badge variant="outline" className="shrink-0 text-[11px]">
                        {t('docCountBadge', { count: String(preset.documents.length) })}
                      </Badge>
                    </div>
                    <p className="mt-0.5 text-[11px] font-medium text-muted-foreground">{vertical}</p>
                    <p className="mt-1 line-clamp-2 text-[11px] text-muted-foreground">{desc}</p>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Saved organization custom presets (structural only, zero PII) */}
          {resolvedOrgScope && savedPresets.length > 0 ? (
            <div className="space-y-1.5" data-testid="bundle-composer-saved-presets">
              <p className="font-medium text-foreground">{t('savedPresetsHeading')}</p>
              <div className="flex flex-wrap gap-1.5">
                {savedPresets.map((preset) => (
                  <div
                    key={preset.id}
                    className="inline-flex items-center gap-1 rounded-lg border border-border bg-muted/20 pl-2 pr-1"
                  >
                    <button
                      type="button"
                      className="min-h-11 py-1 text-xs font-medium text-foreground hover:underline"
                      onClick={() => applySavedPreset(preset)}
                      data-testid={`bundle-saved-preset-${preset.id}`}
                    >
                      {preset.name} ({preset.documentKinds.length})
                    </button>
                    {canWrite ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 min-w-11 px-2 text-muted-foreground"
                        aria-label={t('deletePresetAria', { name: preset.name })}
                        onClick={() => handleDeletePreset(preset)}
                      >
                        x
                      </Button>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          {/* 2. Selected document list (2-5 docs) + reorder + add */}
          <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-medium text-foreground">
                {t('documentsHeading', { count: String(docs.length), max: String(SIGN_PACKET_MAX_DOCS) })}
              </p>
              <Badge variant="secondary">
                {t('documentsSummary', { fields: String(docs.length * 6), maxMb: '25' })}
              </Badge>
            </div>

            <ol className="space-y-1.5" data-testid="bundle-composer-doc-list">
              {docs.map((doc, idx) => {
                const label = isVi ? doc.labelVi : doc.labelEn;
                return (
                  <li
                    key={doc.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-2.5 py-1.5"
                    data-testid={`bundle-composer-doc-item-${idx + 1}`}
                  >
                    <div className="min-w-0 flex-1">
                      <span className="font-medium text-foreground">
                        {idx + 1}. {label}
                      </span>
                    </div>
                    <div className="flex items-center gap-1">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 min-w-11 px-2 md:min-h-8 md:min-w-8"
                        disabled={idx === 0 || isSubmitting}
                        aria-label={t('moveUpAria', { name: label })}
                        onClick={() => handleMoveDoc(idx, 'up')}
                      >
                        ↑
                      </Button>
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 min-w-11 px-2 md:min-h-8 md:min-w-8"
                        disabled={idx === docs.length - 1 || isSubmitting}
                        aria-label={t('moveDownAria', { name: label })}
                        onClick={() => handleMoveDoc(idx, 'down')}
                      >
                        ↓
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="min-h-11 min-w-11 px-2 text-muted-foreground md:min-h-8 md:min-w-8"
                        disabled={docs.length <= SIGN_PACKET_MIN_DOCS || isSubmitting}
                        aria-label={t('removeDocAria', { name: label })}
                        onClick={() => handleRemoveDoc(doc.id)}
                      >
                        ×
                      </Button>
                    </div>
                  </li>
                );
              })}
            </ol>

            <div className="flex flex-wrap items-end gap-2 pt-1">
              <div className="min-w-0 flex-1 space-y-1">
                <Label htmlFor={`${idPrefix}-add-doc`} className="text-xs font-medium text-foreground">
                  {t('addDocLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-add-doc`}
                  className="w-full"
                  value={addDocKind}
                  disabled={docs.length >= SIGN_PACKET_MAX_DOCS || isSubmitting}
                  onChange={(e) => setAddDocKind(e.target.value as SignStarterTemplateKind)}
                >
                  {SIGN_COMPOSER_DOC_CATALOG.map((item) => (
                    <NativeSelectOption key={item.kind} value={item.kind}>
                      {isVi ? item.labelVi : item.labelEn}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11 shrink-0"
                disabled={docs.length >= SIGN_PACKET_MAX_DOCS || isSubmitting}
                onClick={() => handleAddDoc(addDocKind)}
                data-testid="bundle-composer-add-doc-btn"
              >
                {t('addDocButton')}
              </Button>
            </div>
            <p className="text-[11px] text-muted-foreground">
              {t('minDocsHint', { min: String(SIGN_PACKET_MIN_DOCS), max: String(SIGN_PACKET_MAX_DOCS) })}
            </p>
          </div>

          {/* 3. Shared merge variables */}
          <div className="space-y-3 rounded-lg border border-border bg-card p-3">
            <p className="font-medium text-foreground">{t('sharedFieldsHeading')}</p>

            <div className="space-y-1">
              <Label htmlFor={`${idPrefix}-title`} className="text-xs font-medium text-foreground">
                {t('bundleTitleLabel')}
              </Label>
              <Input
                id={`${idPrefix}-title`}
                value={bundleTitle}
                maxLength={200}
                placeholder={t('bundleTitlePlaceholder')}
                onChange={(e) => setBundleTitle(e.target.value)}
                className="min-h-11 text-xs"
                data-testid="bundle-composer-title-input"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-party-a`} className="text-xs font-medium text-foreground">
                  {t('partyALabel')}
                </Label>
                <Input
                  id={`${idPrefix}-party-a`}
                  value={partyAName}
                  maxLength={200}
                  placeholder={t('partyAPlaceholder')}
                  onChange={(e) => setPartyAName(e.target.value)}
                  className="min-h-11 text-xs"
                  data-testid="bundle-composer-party-a-input"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-party-b`} className="text-xs font-medium text-foreground">
                  {t('partyBLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-party-b`}
                  value={partyBName}
                  maxLength={200}
                  placeholder={t('partyBPlaceholder')}
                  onChange={(e) => setPartyBName(e.target.value)}
                  className="min-h-11 text-xs"
                  data-testid="bundle-composer-party-b-input"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-effective-date`} className="text-xs font-medium text-foreground">
                  {t('effectiveDateLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-effective-date`}
                  type="date"
                  value={effectiveDate}
                  onChange={(e) => setEffectiveDate(e.target.value)}
                  className="min-h-11 text-xs"
                  data-testid="bundle-composer-date-input"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-contract-value`} className="text-xs font-medium text-foreground">
                  {t('contractValueLabel')}
                </Label>
                <Input
                  id={`${idPrefix}-contract-value`}
                  inputMode="decimal"
                  value={contractValue}
                  placeholder={t('contractValuePlaceholder')}
                  aria-invalid={!amountValidation.ok}
                  onChange={(e) => setContractValue(e.target.value)}
                  className="min-h-11 text-xs"
                  data-testid="bundle-composer-value-input"
                />
              </div>

              <div className="space-y-1">
                <Label htmlFor={`${idPrefix}-currency`} className="text-xs font-medium text-foreground">
                  {t('currencyLabel')}
                </Label>
                <NativeSelect
                  id={`${idPrefix}-currency`}
                  className="w-full"
                  value={currency}
                  onChange={(e) => setCurrency(e.target.value === 'USD' ? 'USD' : 'VND')}
                >
                  <NativeSelectOption value="VND">VND</NativeSelectOption>
                  <NativeSelectOption value="USD">USD</NativeSelectOption>
                </NativeSelect>
              </div>
            </div>

            {!amountValidation.ok ? (
              <div data-testid="bundle-composer-amount-error">
                <ErrorText>{t('invalidAmountError')}</ErrorText>
              </div>
            ) : null}
          </div>

          {/* 4. Deterministic completeness checklist + optional Vy review */}
          <div className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3" data-testid="bundle-composer-completeness">
            <p className="font-medium text-foreground">{t('completenessHeading')}</p>

            {recommendations.length > 0 ? (
              <ul className="space-y-1.5">
                {recommendations.map((rec) => (
                  <li
                    key={rec.reasonCode}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background p-2"
                    data-testid={`bundle-recommendation-${rec.kind}`}
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="font-medium text-foreground">{isVi ? rec.labelVi : rec.labelEn}</p>
                      <p className="text-[11px] text-muted-foreground">
                        {isVi ? rec.rationaleVi : rec.rationaleEn}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="min-h-11 shrink-0"
                      disabled={docs.length >= SIGN_PACKET_MAX_DOCS || isSubmitting}
                      onClick={() => handleAddDoc(rec.kind)}
                    >
                      {t('addSuggestedButton')}
                    </Button>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-muted-foreground" data-testid="bundle-composer-completeness-ok">
                {t('completenessAllGood')}
              </p>
            )}

            <div className="border-t border-border pt-2.5 space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-medium text-foreground">{t('vySectionTitle')}</p>
                <AiActionButton
                  type="button"
                  size="sm"
                  variant="outline"
                  aiModule="sign"
                  className="min-h-11"
                  loading={vyPending}
                  disabled={isSubmitting || docs.length === 0}
                  onClick={() => void handleAskVy()}
                  data-testid="bundle-composer-vy-btn"
                >
                  {vyPending ? t('vyCheckingButton') : t('vySuggestButton')}
                </AiActionButton>
              </div>

              {vyReview ? (
                <ProposalSurface
                  proposed={vyReview.proposedByAi}
                  className="space-y-1.5 p-2.5"
                  data-testid="bundle-composer-vy-surface"
                >
                  <CoworkerAttribution
                    coworker="gm"
                    badgeLabel={vyReview.proposedByAi ? t('vyProposedBadge') : t('vyDeterministicBadge')}
                    badgeVariant={vyReview.proposedByAi ? 'proposal' : 'secondary'}
                    tag={vyReview.proposedByAi ? 'ai' : null}
                  />
                  <p className="text-muted-foreground">{vyReview.summaryNote}</p>
                  {vyReview.notes.length > 0 ? (
                    <ul className="list-disc space-y-1 pl-4 text-muted-foreground">
                      {vyReview.notes.map((note, idx) => (
                        <li key={`${note.heading}-${idx}`}>
                          <span className="font-medium text-foreground">{note.heading}:</span> {note.body}
                        </li>
                      ))}
                    </ul>
                  ) : null}
                </ProposalSurface>
              ) : vyNotice ? (
                <p className="text-muted-foreground" data-testid="bundle-composer-vy-notice">
                  {vyNotice}
                </p>
              ) : aiAvailability.status === 'off' ? (
                <p className="text-muted-foreground" data-testid="bundle-composer-ai-off-note">
                  {t('vyAiOffNote')}
                </p>
              ) : (
                <p className="text-muted-foreground">{t('vyReadyHint')}</p>
              )}
            </div>
          </div>

          {/* Optional save structural custom preset */}
          {canWrite && resolvedOrgScope ? (
            <div className="space-y-1.5 rounded-lg border border-border bg-background p-2.5">
              <div className="flex flex-wrap items-end gap-2">
                <div className="min-w-0 flex-1 space-y-1">
                  <Label htmlFor={`${idPrefix}-save-preset`} className="text-xs font-medium text-foreground">
                    {t('savePresetLabel')}
                  </Label>
                  <Input
                    id={`${idPrefix}-save-preset`}
                    value={presetSaveName}
                    maxLength={SIGN_CUSTOM_PRESET_NAME_MAX}
                    placeholder={t('savePresetPlaceholder')}
                    onChange={(e) => setPresetSaveName(e.target.value)}
                    className="min-h-11 text-xs"
                  />
                </div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="min-h-11 shrink-0"
                  disabled={!presetSaveName.trim() || !selectionValidation.ok || isSubmitting}
                  onClick={handleSavePreset}
                  data-testid="bundle-composer-save-preset-btn"
                >
                  {t('savePresetButton')}
                </Button>
              </div>
              <p className="text-[11px] text-muted-foreground">{t('savePresetNoPiiNote')}</p>
            </div>
          ) : null}

          {formError ? (
            <div data-testid="bundle-composer-error">
              <ErrorText>{formError}</ErrorText>
            </div>
          ) : null}

          <p className="text-[11px] text-muted-foreground" data-testid="bundle-composer-draft-only-note">
            {t('draftOnlyNotice')}
          </p>
        </div>

        <DialogFooter className="flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11"
            disabled={!canSubmit}
            loading={submittingMode === 'template'}
            onClick={() => void handleSubmit('template')}
            data-testid="bundle-composer-create-template"
          >
            {t('createTemplateButton')}
          </Button>
          <Button
            type="button"
            size="sm"
            className="min-h-11"
            disabled={!canSubmit}
            loading={submittingMode === 'draft'}
            onClick={() => void handleSubmit('draft')}
            data-testid="bundle-composer-create-draft"
          >
            {t('createDraftButton')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
