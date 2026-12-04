// SPDX-License-Identifier: AGPL-3.0-only
// 1-click Follow-up Contract Dialog (Gia han / Phu luc / Thanh ly, #5662):
// Creates linked renewal, addendum, or termination draft envelopes from a completed parent contract.
// Supports offline A4 PDF generation from built-in templates (100% functional with AI off),
// optional metered Vy addendum clause drafting ('sign.addendum_draft' shown under tainted 'De xuat' badge),
// or direct PDF / .docx file upload, plus optional signer list copy.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  SIGN_CONTRACT_CURRENCIES,
  SIGN_FOLLOWUP_RELATIONSHIP_KINDS,
  type SignContractCurrency,
  type SignFollowupRelationshipKind,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { FormDialog } from '../form-dialog.tsx';
import { ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';
import { errorMessage, queryClient } from '../../lib/api.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import {
  SIGN_UPLOAD_ACCEPT,
  convertSignDocx,
  isSignDocxFile,
  signApi,
  uploadSignPdf,
  type SignDocxConvertCompletedResult,
} from '../../lib/sign-api.ts';
import {
  base64ToPdfBytes,
  buildOfflineFollowupContractPdfBytes,
  neutralizeClientContractText,
  normalizeStarterDecimalValue,
} from '../../lib/sign-starter-pdf.ts';
import { toast } from '../../lib/toast.ts';
import {
  DocxConversionNotice,
  inspectSelectedSignUploadFile,
  type DocxConversionStatus,
} from './docx-conversion-notice.tsx';

interface EditableClause {
  localId: string;
  heading: string;
  body: string;
  proposedByAi: boolean;
}

export interface FollowupEnvelopeDialogProps {
  parentEnvelopeId: string;
  parentTitle: string;
  defaultRelationshipKind?: SignFollowupRelationshipKind | undefined;
  defaultExpiryDate?: string | null | undefined;
  defaultContractValue?: string | null | undefined;
  defaultCurrency?: string | null | undefined;
  onClose: () => void;
  onCreated: (envelopeId: string) => void;
}

function defaultTodayVnIso(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function buildDefaultTitle(
  kind: SignFollowupRelationshipKind,
  parentTitle: string,
  t: ReturnType<typeof useTranslations<'sign.followup'>>,
): string {
  const prefix = t(`kinds.${kind}`);
  return `${prefix} - ${parentTitle}`.slice(0, 280);
}

function buildDefaultClauseForKind(
  kind: SignFollowupRelationshipKind,
  parentTitle: string,
  effectiveDate: string,
  newExpiryDate: string,
): EditableClause {
  const cleanTitle = neutralizeClientContractText(parentTitle);
  switch (kind) {
    case 'renewal':
      return {
        localId: 'clause-1',
        heading: 'Điều 1. Gia hạn thời hạn hợp đồng',
        body: newExpiryDate
          ? `Hai bên thống nhất gia hạn Hợp đồng "${cleanTitle}" từ ngày ${effectiveDate} đến hết ngày ${newExpiryDate}.`
          : `Hai bên thống nhất gia hạn Hợp đồng "${cleanTitle}" kể từ ngày ${effectiveDate} theo điều khoản gốc.`,
        proposedByAi: false,
      };
    case 'addendum':
      return {
        localId: 'clause-1',
        heading: 'Điều 1. Nội dung sửa đổi, bổ sung',
        body: `Hai bên thống nhất sửa đổi, bổ sung nội dung Hợp đồng "${cleanTitle}" kể từ ngày ${effectiveDate}.`,
        proposedByAi: false,
      };
    case 'termination':
      return {
        localId: 'clause-1',
        heading: 'Điều 1. Thanh lý và chấm dứt hợp đồng',
        body: `Hai bên xác nhận hoàn tất nghĩa vụ và chấm dứt Hợp đồng "${cleanTitle}" kể từ ngày ${effectiveDate}.`,
        proposedByAi: false,
      };
  }
}

function isClientOrDomainRenderError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as { status?: unknown; code?: unknown; data?: { status?: unknown } };
  const status =
    typeof rec.status === 'number'
      ? rec.status
      : typeof rec.data?.status === 'number'
        ? rec.data.status
        : null;
  if (status !== null) {
    return status >= 400 && status < 500;
  }
  const code = typeof rec.code === 'string' ? rec.code : '';
  if (!code) return false;
  return (
    code !== 'INTERNAL' &&
    code !== 'INTERNAL_SERVER_ERROR' &&
    code !== 'SERVICE_UNAVAILABLE' &&
    !code.startsWith('HTTP_5')
  );
}

export function FollowupEnvelopeDialog({
  parentEnvelopeId,
  parentTitle,
  defaultRelationshipKind = 'renewal',
  defaultExpiryDate = null,
  defaultContractValue = null,
  defaultCurrency = 'VND',
  onClose,
  onCreated,
}: FollowupEnvelopeDialogProps) {
  const t = useTranslations('sign.followup');
  const tSign = useTranslations('sign');

  const initialEffective = defaultTodayVnIso();
  const initialCurrency: SignContractCurrency = defaultCurrency === 'USD' ? 'USD' : 'VND';
  const [relationshipKind, setRelationshipKind] = useState<SignFollowupRelationshipKind>(defaultRelationshipKind);
  const [title, setTitle] = useState(() => buildDefaultTitle(defaultRelationshipKind, parentTitle, t));
  const [titleEdited, setTitleEdited] = useState(false);
  const [sourceMode, setSourceMode] = useState<'template' | 'upload'>('template');
  const [effectiveDate, setEffectiveDate] = useState(initialEffective);
  const [newExpiryDate, setNewExpiryDate] = useState(defaultExpiryDate ?? '');
  const [contractValue, setContractValue] = useState(defaultContractValue ?? '');
  const [currency, setCurrency] = useState<SignContractCurrency>(initialCurrency);
  const [vyInstructions, setVyInstructions] = useState('');
  const [vyAiNotice, setVyAiNotice] = useState<string | null>(null);
  const [clauses, setClauses] = useState<EditableClause[]>(() => [
    buildDefaultClauseForKind(defaultRelationshipKind, parentTitle, initialEffective, defaultExpiryDate ?? ''),
  ]);
  const [clausesEdited, setClausesEdited] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [inspectingFile, setInspectingFile] = useState(false);
  const [docxStatus, setDocxStatus] = useState<DocxConversionStatus>('idle');
  const [docxResult, setDocxResult] = useState<SignDocxConvertCompletedResult | null>(null);
  const [copySigners, setCopySigners] = useState(true);
  const [formError, setFormError] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const pickTokenRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      pickTokenRef.current += 1;
    };
  }, []);

  const handleKindChange = (nextKind: SignFollowupRelationshipKind) => {
    setRelationshipKind(nextKind);
    setDirty(true);
    if (!titleEdited) {
      setTitle(buildDefaultTitle(nextKind, parentTitle, t));
    }
    if (!clausesEdited) {
      setClauses([buildDefaultClauseForKind(nextKind, parentTitle, effectiveDate, newExpiryDate)]);
    }
  };

  const vyDraftMutation = useMutation({
    mutationFn: async () => {
      setFormError(null);
      setVyAiNotice(null);
      return signApi.proposeFollowupDraft({
        parentEnvelopeId,
        relationshipKind,
        ...(vyInstructions.trim() ? { instructions: vyInstructions.trim() } : {}),
        ...(effectiveDate.trim() && /^\d{4}-\d{2}-\d{2}$/.test(effectiveDate.trim())
          ? { effectiveDate: effectiveDate.trim() }
          : {}),
        ...(relationshipKind !== 'termination' && newExpiryDate.trim() && /^\d{4}-\d{2}-\d{2}$/.test(newExpiryDate.trim())
          ? { newExpiryDate: newExpiryDate.trim() }
          : {}),
      });
    },
    onSuccess: (res) => {
      if (res.ai === 'off' || res.ai === 'budget') {
        setVyAiNotice(t('vyAiOffNotice'));
        return;
      }
      if (res.ai === 'busy' || res.ai === 'failed') {
        setVyAiNotice(t('vyAiFailedNotice'));
        return;
      }
      let changed = false;
      if (res.suggestedTitle && !titleEdited) {
        setTitle(res.suggestedTitle);
        changed = true;
      }
      if (res.suggestedEffectiveDate) {
        setEffectiveDate(res.suggestedEffectiveDate);
        changed = true;
      }
      if (relationshipKind !== 'termination' && res.suggestedExpiryDate) {
        setNewExpiryDate(res.suggestedExpiryDate);
        changed = true;
      }
      if (res.clauses.length > 0) {
        setClauses(
          res.clauses.slice(0, 8).map((c, idx) => ({
            localId: `vy-${Date.now()}-${idx}`,
            heading: c.heading,
            body: c.body,
            proposedByAi: true,
          })),
        );
        setClausesEdited(true);
        changed = true;
      } else {
        setVyAiNotice(t('vyAiEmptyNotice'));
      }
      if (changed) {
        setDirty(true);
      }
    },
    onError: (err) => setFormError(errorMessage(err)),
  });

  const submitMutation = useMutation({
    mutationFn: async () => {
      setFormError(null);
      const cleanTitle = neutralizeClientContractText(title);
      if (!cleanTitle) {
        throw new Error(t('validationTitleRequired'));
      }

      let sourceFileId: string;
      let sourceDocxSha256: string | undefined;

      if (sourceMode === 'upload') {
        if (!selectedFile) {
          throw new Error(t('validationFileRequired'));
        }
        if (isSignDocxFile(selectedFile)) {
          let converted = docxResult;
          if (!converted) {
            setDocxStatus('converting');
            converted = await convertSignDocx(selectedFile);
            setDocxResult(converted);
            setDocxStatus('ready');
          }
          sourceFileId = converted.fileId;
          sourceDocxSha256 = converted.sourceDocxSha256;
        } else {
          const uploaded = await uploadSignPdf(selectedFile);
          sourceFileId = uploaded.fileId;
        }
      } else {
        const cleanEffective = effectiveDate.trim();
        if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanEffective)) {
          throw new Error(t('validationEffectiveDateRequired'));
        }
        const cleanNewExpiry =
          relationshipKind !== 'termination' && newExpiryDate.trim()
            ? newExpiryDate.trim()
            : null;
        if (cleanNewExpiry && !/^\d{4}-\d{2}-\d{2}$/.test(cleanNewExpiry)) {
          throw new Error(t('validationExpiryDateInvalid'));
        }
        let normalizedVal: string | null = null;
        if (contractValue.trim()) {
          normalizedVal = normalizeStarterDecimalValue(contractValue);
          if (normalizedVal === null) {
            throw new Error(t('validationValueInvalid'));
          }
        }
        const cleanClauses = clauses
          .slice(0, 8)
          .map((c) => ({
            heading: neutralizeClientContractText(c.heading),
            body: neutralizeClientContractText(c.body),
            proposedByAi: c.proposedByAi,
          }))
          .filter((c) => c.body.length > 0);
        if (cleanClauses.length === 0) {
          throw new Error(t('validationClauseRequired'));
        }

        let pdfBytes: Uint8Array;
        let filename = `${relationshipKind}-${cleanEffective}.pdf`;
        try {
          const rendered = await signApi.renderFollowupPdf({
            parentEnvelopeId,
            relationshipKind,
            title: cleanTitle,
            effectiveDate: cleanEffective,
            newExpiryDate: cleanNewExpiry,
            contractValue: normalizedVal,
            currency,
            clauses: cleanClauses,
          });
          pdfBytes = base64ToPdfBytes(rendered.pdfBase64);
          filename = rendered.filename;
        } catch (err) {
          if (isClientOrDomainRenderError(err)) {
            throw err;
          }
          pdfBytes = buildOfflineFollowupContractPdfBytes({
            relationshipKind,
            parentTitle,
            effectiveDate: cleanEffective,
            newExpiryDate: cleanNewExpiry,
            contractValue: normalizedVal,
            currency,
            clauses: cleanClauses,
          });
        }

        const copy = new Uint8Array(pdfBytes.byteLength);
        copy.set(pdfBytes);
        const pdfFile = new File([copy], filename, { type: 'application/pdf' });
        const uploaded = await uploadSignPdf(pdfFile);
        sourceFileId = uploaded.fileId;
      }

      return signApi.createFollowupEnvelope({
        parentEnvelopeId,
        relationshipKind,
        title: cleanTitle,
        sourceFileId,
        ...(sourceDocxSha256 ? { sourceDocxSha256 } : {}),
        copySigners,
      });
    },
    onSuccess: async (created) => {
      await queryClient.invalidateQueries({ queryKey: ['sign'] });
      toast(t('createdToast'));
      onCreated(created.envelopeId);
    },
    onError: (err) => {
      setDocxStatus((prev) => (prev === 'converting' ? 'error' : prev));
      setFormError(errorMessage(err));
    },
  });

  const handleUploadFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const token = ++pickTokenRef.current;
    setFormError(null);
    setDocxStatus('idle');
    setDocxResult(null);
    const file = event.target.files?.[0] ?? null;
    if (!file) {
      setInspectingFile(false);
      setSelectedFile(null);
      return;
    }
    setInspectingFile(true);
    const checked = await inspectSelectedSignUploadFile(file);
    if (!mountedRef.current || pickTokenRef.current !== token) return;
    setInspectingFile(false);
    if (!checked.ok) {
      setSelectedFile(null);
      setDocxStatus('idle');
      setDocxResult(null);
      setFormError(tSign(checked.errorKey));
      return;
    }
    setSelectedFile(file);
    setDirty(true);
    if (checked.kind === 'docx') {
      setDocxStatus('converting');
      try {
        const converted = await convertSignDocx(file);
        if (!mountedRef.current || pickTokenRef.current !== token) return;
        setDocxResult(converted);
        setDocxStatus('ready');
      } catch (err) {
        if (!mountedRef.current || pickTokenRef.current !== token) return;
        setSelectedFile(null);
        setDocxStatus('error');
        setFormError(errorMessage(err));
      }
    }
  };

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitMutation.isPending) return;
    submitMutation.mutate();
  };

  return (
    <FormDialog
      title={t('dialogTitle')}
      description={t('dialogDescription', { parentTitle })}
      testId="sign-followup-dialog"
      submitTestId="sign-followup-submit-btn"
      busy={submitMutation.isPending}
      dirty={dirty}
      submitLabel={submitMutation.isPending ? t('creatingButton') : t('createButton')}
      submitDisabled={
        sourceMode === 'upload' &&
        (!selectedFile || inspectingFile || docxStatus === 'converting' || docxStatus === 'error')
      }
      onClose={onClose}
      onSubmit={handleSubmit}
    >
      {formError ? <ErrorText>{formError}</ErrorText> : null}

      <div className="space-y-1">
        <Label htmlFor="followup-relationship-kind">{t('relationshipLabel')}</Label>
        <NativeSelect
          id="followup-relationship-kind"
          value={relationshipKind}
          className="w-full max-md:min-h-11"
          onChange={(e) => handleKindChange(e.target.value as SignFollowupRelationshipKind)}
          data-testid="followup-relationship-select"
        >
          {SIGN_FOLLOWUP_RELATIONSHIP_KINDS.map((kind) => (
            <NativeSelectOption key={kind} value={kind}>
              {t(`kinds.${kind}`)}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </div>

      <div className="space-y-1">
        <Label htmlFor="followup-title">{t('titleLabel')}</Label>
        <Input
          id="followup-title"
          value={title}
          className="max-md:min-h-11"
          onChange={(e) => {
            setTitle(e.target.value);
            setTitleEdited(true);
            setDirty(true);
          }}
          data-testid="followup-title-input"
        />
      </div>

      <div className="space-y-1.5">
        <span className="text-xs font-medium text-foreground">{t('sourceModeLabel')}</span>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <Button
            type="button"
            variant={sourceMode === 'template' ? 'default' : 'outline'}
            size="sm"
            className="w-full max-md:min-h-11"
            onClick={() => {
              setSourceMode('template');
              setFormError(null);
            }}
            data-testid="followup-source-template-btn"
          >
            {t('sourceTemplateOption')}
          </Button>
          <Button
            type="button"
            variant={sourceMode === 'upload' ? 'default' : 'outline'}
            size="sm"
            className="w-full max-md:min-h-11"
            onClick={() => {
              setSourceMode('upload');
              setFormError(null);
            }}
            data-testid="followup-source-upload-btn"
          >
            {t('sourceUploadOption')}
          </Button>
        </div>
      </div>

      {sourceMode === 'template' ? (
        <div className="space-y-3 rounded-md border border-border bg-muted/20 p-3">
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="followup-effective-date">{t('effectiveDateLabel')}</Label>
              <Input
                id="followup-effective-date"
                type="date"
                value={effectiveDate}
                className="max-md:min-h-11"
                onChange={(e) => {
                  setEffectiveDate(e.target.value);
                  setDirty(true);
                }}
                data-testid="followup-effective-date-input"
              />
            </div>
            {relationshipKind !== 'termination' ? (
              <div className="space-y-1">
                <Label htmlFor="followup-expiry-date">{t('newExpiryDateLabel')}</Label>
                <Input
                  id="followup-expiry-date"
                  type="date"
                  value={newExpiryDate}
                  className="max-md:min-h-11"
                  onChange={(e) => {
                    setNewExpiryDate(e.target.value);
                    setDirty(true);
                  }}
                  data-testid="followup-new-expiry-input"
                />
              </div>
            ) : null}
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-[minmax(0,1fr)_110px]">
            <div className="space-y-1">
              <Label htmlFor="followup-contract-value">{t('contractValueLabel')}</Label>
              <Input
                id="followup-contract-value"
                value={contractValue}
                placeholder="24000000"
                className="max-md:min-h-11"
                onChange={(e) => {
                  setContractValue(e.target.value);
                  setDirty(true);
                }}
                data-testid="followup-value-input"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="followup-currency">{t('currencyLabel')}</Label>
              <NativeSelect
                id="followup-currency"
                value={currency}
                className="w-full max-md:min-h-11"
                onChange={(e) => {
                  setCurrency(e.target.value as SignContractCurrency);
                  setDirty(true);
                }}
              >
                {SIGN_CONTRACT_CURRENCIES.map((cur) => (
                  <NativeSelectOption key={cur} value={cur}>
                    {cur}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <div className="space-y-2 rounded-md border border-border bg-card p-2.5">
            <div className="space-y-1">
              <Label htmlFor="followup-vy-prompt">{t('vyPromptLabel')}</Label>
              <Input
                id="followup-vy-prompt"
                value={vyInstructions}
                placeholder={t('vyPromptPlaceholder')}
                className="max-md:min-h-11"
                onChange={(e) => {
                  setVyInstructions(e.target.value);
                  setDirty(true);
                }}
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <AiActionButton
                aiModule="sign"
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                loading={vyDraftMutation.isPending}
                onClick={() => vyDraftMutation.mutate()}
                data-testid="followup-vy-draft-btn"
              >
                {vyDraftMutation.isPending ? t('vyDraftingButton') : t('vyDraftButton')}
              </AiActionButton>
              <Badge variant="proposal">{t('proposalBadge')}</Badge>
            </div>
            {vyAiNotice ? (
              <p className="text-xs text-muted-foreground" data-testid="followup-vy-notice">
                {vyAiNotice}
              </p>
            ) : null}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">
                {t('clausesHeading', { count: String(clauses.length) })}
              </span>
              {clauses.length < 8 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="max-md:min-h-11"
                  onClick={() => {
                    setClauses((prev) => [
                      ...prev,
                      {
                        localId: `clause-${Date.now()}`,
                        heading: `Điều ${prev.length + 1}`,
                        body: '',
                        proposedByAi: false,
                      },
                    ]);
                    setClausesEdited(true);
                    setDirty(true);
                  }}
                >
                  {t('addClauseButton')}
                </Button>
              ) : null}
            </div>

            {clauses.map((clause, idx) => {
              const headingId = `followup-clause-heading-${idx}`;
              const bodyId = `followup-clause-body-${idx}`;
              const cardContent = (
                <div className="space-y-2 rounded-md border border-border bg-card p-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <Label htmlFor={headingId} className="text-xs">
                      {t('clauseHeadingLabel')}
                    </Label>
                    <div className="flex items-center gap-1.5">
                      {clause.proposedByAi ? <Badge variant="proposal">{t('proposalBadge')}</Badge> : null}
                      {clauses.length > 1 ? (
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="max-md:min-h-11"
                          onClick={() => {
                            setClauses((prev) => prev.filter((item) => item.localId !== clause.localId));
                            setClausesEdited(true);
                            setDirty(true);
                          }}
                        >
                          {t('removeClauseButton')}
                        </Button>
                      ) : null}
                    </div>
                  </div>
                  <Input
                    id={headingId}
                    value={clause.heading}
                    className="max-md:min-h-11"
                    onChange={(e) => {
                      const val = e.target.value;
                      setClauses((prev) =>
                        prev.map((item) =>
                          item.localId === clause.localId
                            ? { ...item, heading: val, proposedByAi: false }
                            : item,
                        ),
                      );
                      setClausesEdited(true);
                      setDirty(true);
                    }}
                  />
                  <div className="space-y-1">
                    <Label htmlFor={bodyId} className="text-xs">
                      {t('clauseBodyLabel')}
                    </Label>
                    <Textarea
                      id={bodyId}
                      rows={2}
                      value={clause.body}
                      onChange={(e) => {
                        const val = e.target.value;
                        setClauses((prev) =>
                          prev.map((item) =>
                            item.localId === clause.localId
                              ? { ...item, body: val, proposedByAi: false }
                              : item,
                          ),
                        );
                        setClausesEdited(true);
                        setDirty(true);
                      }}
                    />
                  </div>
                </div>
              );

              return clause.proposedByAi ? (
                <ProposalSurface key={clause.localId} proposed className="p-0.5">
                  {cardContent}
                </ProposalSurface>
              ) : (
                <div key={clause.localId}>{cardContent}</div>
              );
            })}
          </div>
        </div>
      ) : (
        <div className="space-y-2 rounded-md border border-border bg-muted/20 p-3">
          <div className="space-y-1">
            <Label htmlFor="followup-file-input">{t('uploadFileLabel')}</Label>
            <Input
              id="followup-file-input"
              type="file"
              accept={SIGN_UPLOAD_ACCEPT}
              className="max-md:min-h-11"
              onChange={(e) => void handleUploadFileChange(e)}
              data-testid="followup-file-input"
            />
          </div>
          <DocxConversionNotice status={docxStatus} result={docxResult} />
        </div>
      )}

      <label
        htmlFor="followup-copy-signers"
        className="flex min-h-11 cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-2 text-xs text-foreground"
      >
        <Checkbox
          id="followup-copy-signers"
          checked={copySigners}
          onCheckedChange={(checked) => {
            setCopySigners(checked === true);
            setDirty(true);
          }}
          data-testid="followup-copy-signers-checkbox"
        />
        <span>{t('copySignersLabel')}</span>
      </label>
    </FormDialog>
  );
}
