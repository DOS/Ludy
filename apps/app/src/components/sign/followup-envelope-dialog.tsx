// SPDX-License-Identifier: AGPL-3.0-only
// 1-click Follow-up Contract Dialog (Gia han / Phu luc / Thanh ly, #5662, #7853):
// Creates linked renewal, addendum, or termination draft envelopes from a completed parent contract.
// Supports smart renewal dates (+1d effective, +6m/+12m/+24m chips), parent snapshot, opt-in installment
// carryover with decimal.js arithmetic, offline A4 PDF generation (100% functional with AI off),
// optional metered Vy clause & 3-point change summary drafting ('sign.addendum_draft'), or PDF/.docx upload.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  SIGN_CONTRACT_CURRENCIES,
  SIGN_FOLLOWUP_RELATIONSHIP_KINDS,
  type SignContractCurrency,
  type SignFollowupChangeSummaryItem,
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
  RENEWAL_DURATION_MONTHS,
  addMonthsIso,
  buildClientDeterministicChangeSummary,
  computeSmartRenewalDates,
  formatChangeSummaryForMessage,
  formatDecimalMoneyDisplay,
  isIsoDateString,
  shiftInstallmentsForRenewal,
  sumInstallmentAmountsDecimal,
  type RenewalDurationMonths,
} from '../../lib/sign-renewal-helpers.ts';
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
  parentEffectiveDate?: string | null | undefined;
  defaultExpiryDate?: string | null | undefined;
  defaultContractValue?: string | null | undefined;
  defaultCurrency?: string | null | undefined;
  parentSigners?: ReadonlyArray<{ name: string; roleLabel?: string | null | undefined }> | undefined;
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

function formatSignersPreview(
  signers: ReadonlyArray<{ name: string; roleLabel?: string | null | undefined }>,
): string {
  const names = signers
    .map((s) => s.name.trim())
    .filter((name) => name.length > 0);
  if (names.length <= 3) return names.join(', ');
  return `${names.slice(0, 3).join(', ')} +${names.length - 3}`;
}

export function FollowupEnvelopeDialog({
  parentEnvelopeId,
  parentTitle,
  defaultRelationshipKind = 'renewal',
  parentEffectiveDate = null,
  defaultExpiryDate = null,
  defaultContractValue = null,
  defaultCurrency = 'VND',
  parentSigners,
  onClose,
  onCreated,
}: FollowupEnvelopeDialogProps) {
  const t = useTranslations('sign.followup');
  const tSign = useTranslations('sign');
  const locale = useLocale();
  const uiLocale: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';

  const todayIso = useMemo(() => defaultTodayVnIso(), []);
  const initialSmartDates = useMemo(
    () =>
      computeSmartRenewalDates({
        parentExpiryDate: defaultExpiryDate,
        todayIso,
        relationshipKind: defaultRelationshipKind,
        durationMonths: 12,
      }),
    [defaultExpiryDate, todayIso, defaultRelationshipKind],
  );
  const initialCurrency: SignContractCurrency = defaultCurrency === 'USD' ? 'USD' : 'VND';

  const [relationshipKind, setRelationshipKind] = useState<SignFollowupRelationshipKind>(defaultRelationshipKind);
  const [title, setTitle] = useState(() => buildDefaultTitle(defaultRelationshipKind, parentTitle, t));
  const [titleEdited, setTitleEdited] = useState(false);
  const [sourceMode, setSourceMode] = useState<'template' | 'upload'>('template');
  const [effectiveDate, setEffectiveDate] = useState(initialSmartDates.effectiveDate);
  const [newExpiryDate, setNewExpiryDate] = useState(initialSmartDates.newExpiryDate);
  const [activeDurationMonths, setActiveDurationMonths] = useState<RenewalDurationMonths | null>(
    defaultRelationshipKind !== 'termination' ? 12 : null,
  );
  const [contractValue, setContractValue] = useState(defaultContractValue ?? '');
  const [currency, setCurrency] = useState<SignContractCurrency>(initialCurrency);
  const [vyInstructions, setVyInstructions] = useState('');
  const [vyAiNotice, setVyAiNotice] = useState<string | null>(null);
  const [aiChangeSummary, setAiChangeSummary] = useState<SignFollowupChangeSummaryItem[] | null>(null);
  const [coverMessage, setCoverMessage] = useState('');
  const [clauses, setClauses] = useState<EditableClause[]>(() => [
    buildDefaultClauseForKind(
      defaultRelationshipKind,
      parentTitle,
      initialSmartDates.effectiveDate,
      initialSmartDates.newExpiryDate,
    ),
  ]);
  const [clausesEdited, setClausesEdited] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [inspectingFile, setInspectingFile] = useState(false);
  const [docxStatus, setDocxStatus] = useState<DocxConversionStatus>('idle');
  const [docxResult, setDocxResult] = useState<SignDocxConvertCompletedResult | null>(null);
  const [copySigners, setCopySigners] = useState(true);
  const [carryoverInstallments, setCarryoverInstallments] = useState(defaultRelationshipKind !== 'termination');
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

  const parentInstallmentsQuery = useQuery({
    queryKey: ['sign', 'installments', parentEnvelopeId],
    queryFn: () => signApi.listInstallments(parentEnvelopeId),
    retry: false,
  });

  const parentDetailQuery = useQuery({
    queryKey: ['sign', 'envelope', parentEnvelopeId],
    queryFn: () => signApi.getEnvelope(parentEnvelopeId),
    enabled: parentSigners === undefined,
    retry: false,
  });

  const resolvedParentSigners = useMemo(() => {
    if (parentSigners !== undefined) return parentSigners;
    const rawSigners = parentDetailQuery.data?.signers;
    if (!Array.isArray(rawSigners)) return [];
    return rawSigners.map((s) => ({ name: s.name, roleLabel: s.roleLabel }));
  }, [parentSigners, parentDetailQuery.data]);

  const parentInstallments = useMemo(
    () => parentInstallmentsQuery.data?.items ?? [],
    [parentInstallmentsQuery.data],
  );

  const shiftedInstallments = useMemo(
    () =>
      shiftInstallmentsForRenewal(parentInstallments, {
        parentEffectiveDate,
        parentExpiryDate: defaultExpiryDate,
        newEffectiveDate: effectiveDate,
      }),
    [parentInstallments, parentEffectiveDate, defaultExpiryDate, effectiveDate],
  );

  const shiftedInstallmentsTotal = useMemo(
    () => sumInstallmentAmountsDecimal(shiftedInstallments),
    [shiftedInstallments],
  );

  const deterministicChangeSummary = useMemo(
    () =>
      buildClientDeterministicChangeSummary({
        locale: uiLocale,
        relationshipKind,
        parentExpiryDate: defaultExpiryDate,
        effectiveDate,
        newExpiryDate,
        parentContractValue: defaultContractValue,
        parentCurrency: defaultCurrency,
        proposedContractValue: contractValue.trim() || defaultContractValue,
        proposedCurrency: currency,
        installmentCount: parentInstallments.length,
        carryoverInstallments:
          relationshipKind !== 'termination' && carryoverInstallments && parentInstallments.length > 0,
      }),
    [
      uiLocale,
      relationshipKind,
      defaultExpiryDate,
      effectiveDate,
      newExpiryDate,
      defaultContractValue,
      defaultCurrency,
      contractValue,
      currency,
      parentInstallments.length,
      carryoverInstallments,
    ],
  );

  const activeChangeSummary =
    aiChangeSummary && aiChangeSummary.length > 0 ? aiChangeSummary : deterministicChangeSummary;
  const isAiChangeSummary = Boolean(aiChangeSummary && aiChangeSummary.length > 0);

  const handleKindChange = (nextKind: SignFollowupRelationshipKind) => {
    setRelationshipKind(nextKind);
    setAiChangeSummary(null);
    setCarryoverInstallments(nextKind !== 'termination');
    setDirty(true);
    const nextSmart = computeSmartRenewalDates({
      parentExpiryDate: defaultExpiryDate,
      todayIso,
      relationshipKind: nextKind,
      durationMonths: activeDurationMonths ?? 12,
    });
    const nextEff = nextKind === 'termination' ? todayIso : effectiveDate || nextSmart.effectiveDate;
    const nextExp = nextKind === 'termination' ? '' : newExpiryDate || nextSmart.newExpiryDate;
    setEffectiveDate(nextEff);
    setNewExpiryDate(nextExp);
    if (nextKind === 'termination') {
      setActiveDurationMonths(null);
    } else if (activeDurationMonths === null && isIsoDateString(nextEff) && nextExp === addMonthsIso(nextEff, 12)) {
      setActiveDurationMonths(12);
    }
    if (!titleEdited) {
      setTitle(buildDefaultTitle(nextKind, parentTitle, t));
    }
    if (!clausesEdited) {
      setClauses([buildDefaultClauseForKind(nextKind, parentTitle, nextEff, nextExp)]);
    }
  };

  const handleQuickDuration = (months: RenewalDurationMonths) => {
    const baseEff = isIsoDateString(effectiveDate) ? effectiveDate : initialSmartDates.effectiveDate;
    const computedExpiry = addMonthsIso(baseEff, months);
    setEffectiveDate(baseEff);
    setNewExpiryDate(computedExpiry);
    setActiveDurationMonths(months);
    setAiChangeSummary(null);
    setDirty(true);
    if (!clausesEdited) {
      setClauses([buildDefaultClauseForKind(relationshipKind, parentTitle, baseEff, computedExpiry)]);
    }
  };

  const handleApplyChangeSummary = () => {
    const formatted = formatChangeSummaryForMessage(activeChangeSummary, uiLocale);
    if (!formatted) return;
    setCoverMessage(formatted);
    setDirty(true);
    toast(t('appliedChangeSummaryToast'), 'success');
  };

  const vyDraftMutation = useMutation({
    mutationFn: async () => {
      setFormError(null);
      setVyAiNotice(null);
      const normalizedVal = contractValue.trim()
        ? normalizeStarterDecimalValue(contractValue)
        : null;
      return signApi.proposeFollowupDraft({
        parentEnvelopeId,
        relationshipKind,
        ...(vyInstructions.trim() ? { instructions: vyInstructions.trim() } : {}),
        ...(isIsoDateString(effectiveDate) ? { effectiveDate: effectiveDate.trim() } : {}),
        ...(relationshipKind !== 'termination' && isIsoDateString(newExpiryDate)
          ? { newExpiryDate: newExpiryDate.trim() }
          : {}),
        ...(normalizedVal ? { contractValue: normalizedVal, currency } : {}),
      });
    },
    onSuccess: (res) => {
      if (res.ai === 'off' || res.ai === 'budget') {
        setVyAiNotice(t('vyAiOffNotice'));
        if (Array.isArray(res.changeSummary) && res.changeSummary.length > 0) {
          setAiChangeSummary(null);
        }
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
        setActiveDurationMonths(null);
        changed = true;
      }
      if (Array.isArray(res.changeSummary) && res.changeSummary.length > 0) {
        setAiChangeSummary(res.changeSummary.slice(0, 3));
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
    mutationFn: async (): Promise<{ envelopeId: string; installmentCarryoverFailed: boolean }> => {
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
        if (!isIsoDateString(cleanEffective)) {
          throw new Error(t('validationEffectiveDateRequired'));
        }
        const cleanNewExpiry =
          relationshipKind !== 'termination' && newExpiryDate.trim()
            ? newExpiryDate.trim()
            : null;
        if (cleanNewExpiry && !isIsoDateString(cleanNewExpiry)) {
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

      const cleanMessage = neutralizeClientContractText(coverMessage);
      const created = await signApi.createFollowupEnvelope({
        parentEnvelopeId,
        relationshipKind,
        title: cleanTitle,
        ...(cleanMessage ? { message: cleanMessage } : {}),
        sourceFileId,
        ...(sourceDocxSha256 ? { sourceDocxSha256 } : {}),
        copySigners,
      });

      let installmentCarryoverFailed = false;
      if (relationshipKind !== 'termination' && carryoverInstallments && shiftedInstallments.length > 0) {
        try {
          await signApi.replaceInstallments({
            envelopeId: created.envelopeId,
            items: shiftedInstallments,
          });
        } catch {
          installmentCarryoverFailed = true;
        }
      }

      return { envelopeId: created.envelopeId, installmentCarryoverFailed };
    },
    onSuccess: async ({ envelopeId, installmentCarryoverFailed }) => {
      await queryClient.invalidateQueries({ queryKey: ['sign'] });
      if (installmentCarryoverFailed) {
        toast(t('installmentCarryoverFailedToast'), 'error');
      } else {
        toast(t('createdToast'), 'success');
      }
      onCreated(envelopeId);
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

  const parentValueDisplay = formatDecimalMoneyDisplay(defaultContractValue, defaultCurrency);
  const shiftedTotalDisplay =
    formatDecimalMoneyDisplay(shiftedInstallmentsTotal, 'VND') ?? `${shiftedInstallmentsTotal} VND`;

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

      <div
        className="space-y-1 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs"
        data-testid="followup-parent-snapshot"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="font-medium text-foreground">{t('parentSnapshotHeading')}</span>
          {defaultExpiryDate ? (
            <Badge variant="outline" className="font-mono tabular-nums">
              {t('parentSnapshotExpiry', { date: defaultExpiryDate })}
            </Badge>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted-foreground">
          <span className="truncate font-medium text-foreground">{parentTitle}</span>
          {parentValueDisplay ? (
            <span className="font-sans tabular-nums whitespace-nowrap">{t('parentSnapshotValue', { value: parentValueDisplay })}</span>
          ) : null}
        </div>
        {resolvedParentSigners.length > 0 ? (
          <p className="text-muted-foreground" data-testid="followup-parent-signers-summary">
            {t('parentSnapshotSigners', {
              count: String(resolvedParentSigners.length),
              names: formatSignersPreview(resolvedParentSigners),
            })}
          </p>
        ) : parentDetailQuery.isLoading ? (
          <p className="text-muted-foreground">{t('parentSnapshotSignersLoading')}</p>
        ) : null}
      </div>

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
                  const nextEff = e.target.value;
                  setEffectiveDate(nextEff);
                  setAiChangeSummary(null);
                  if (relationshipKind !== 'termination' && activeDurationMonths !== null && isIsoDateString(nextEff)) {
                    const nextExp = addMonthsIso(nextEff, activeDurationMonths);
                    setNewExpiryDate(nextExp);
                    if (!clausesEdited) {
                      setClauses([buildDefaultClauseForKind(relationshipKind, parentTitle, nextEff, nextExp)]);
                    }
                  }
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
                    setActiveDurationMonths(null);
                    setAiChangeSummary(null);
                    setDirty(true);
                  }}
                  data-testid="followup-new-expiry-input"
                />
              </div>
            ) : null}
          </div>

          {relationshipKind !== 'termination' ? (
            <div className="space-y-1" role="group" aria-label={t('quickDurationLabel')}>
              <span className="text-xs text-muted-foreground">{t('quickDurationLabel')}</span>
              <div className="flex flex-wrap items-center gap-2">
                {RENEWAL_DURATION_MONTHS.map((months) => (
                  <Button
                    key={months}
                    type="button"
                    size="sm"
                    variant={activeDurationMonths === months ? 'default' : 'outline'}
                    aria-pressed={activeDurationMonths === months}
                    className="min-h-11 px-3"
                    onClick={() => handleQuickDuration(months)}
                    data-testid={`followup-duration-${months}m`}
                  >
                    {t('quickDurationMonths', { months: String(months) })}
                  </Button>
                ))}
              </div>
            </div>
          ) : null}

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
                  setAiChangeSummary(null);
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
                  setAiChangeSummary(null);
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

          <div
            className="space-y-2 rounded-md border border-border bg-card p-2.5"
            data-testid="followup-change-summary-card"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">{t('changeSummaryHeading')}</span>
              <Badge variant={isAiChangeSummary ? 'proposal' : 'secondary'}>
                {isAiChangeSummary ? t('changeSummaryAiBadge') : t('changeSummaryDeterministicBadge')}
              </Badge>
            </div>
            <ul className="space-y-1.5 text-xs">
              {activeChangeSummary.slice(0, 3).map((item, idx) => (
                <li
                  key={`${item.label}-${idx}`}
                  className="rounded border border-border/60 bg-muted/20 px-2.5 py-1.5"
                >
                  <div className="font-medium text-foreground">{item.label}</div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-muted-foreground">
                    <span>
                      {t('changeSummaryBeforeLabel')}: {item.before}
                    </span>
                    <span aria-hidden="true">-&gt;</span>
                    <span className="font-medium text-foreground">
                      {t('changeSummaryAfterLabel')}: {item.after}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
            <div className="flex justify-end">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="max-md:min-h-11"
                onClick={handleApplyChangeSummary}
                data-testid="followup-apply-summary-btn"
              >
                {t('applyChangeSummaryButton')}
              </Button>
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor="followup-cover-message">{t('coverMessageLabel')}</Label>
            <Textarea
              id="followup-cover-message"
              rows={3}
              value={coverMessage}
              placeholder={t('coverMessagePlaceholder')}
              onChange={(e) => {
                setCoverMessage(e.target.value);
                setDirty(true);
              }}
              data-testid="followup-cover-message-input"
            />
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

      {relationshipKind !== 'termination' && parentInstallments.length > 0 ? (
        <div
          className="space-y-2 rounded-md border border-border bg-muted/20 p-2.5 text-xs"
          data-testid="followup-installments-preview"
        >
          <label
            htmlFor="followup-carryover-installments"
            className="flex min-h-11 cursor-pointer items-center gap-2 text-foreground"
          >
            <Checkbox
              id="followup-carryover-installments"
              checked={carryoverInstallments}
              onCheckedChange={(checked) => {
                setCarryoverInstallments(checked === true);
                setDirty(true);
              }}
              data-testid="followup-carryover-installments-checkbox"
            />
            <span className="font-medium">
              {t('carryoverInstallmentsLabel', {
                count: String(parentInstallments.length),
                total: shiftedTotalDisplay,
              })}
            </span>
          </label>
          <p className="text-muted-foreground">{t('carryoverInstallmentsHint')}</p>
          {carryoverInstallments ? (
            <ul className="space-y-1 border-t border-border/60 pt-1.5">
              {shiftedInstallments.slice(0, 6).map((item, idx) => (
                <li key={`${item.label}-${idx}`} className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-foreground">{item.label}</span>
                  <span className="flex items-center gap-2 font-sans tabular-nums text-muted-foreground">
                    {item.dueDate ? <span>{item.dueDate}</span> : null}
                    <span className="whitespace-nowrap text-foreground">
                      {formatDecimalMoneyDisplay(item.amount, 'VND') ?? `${item.amount} VND`}
                    </span>
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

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
