// SPDX-License-Identifier: AGPL-3.0-only
// 1-Click Contract Addendum Composer (Phu luc hop dong) from any completed eSign envelope (#12563).
// Pre-fills the original contract title, completion date, SHA-256 verification hash, certificate code,
// and original signers/roles. Works 100% with AI off; optional Vy clause drafter runs through the
// existing AI budget meter (human reviews and edits before creating the draft envelope).
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  SIGN_CONTRACT_CURRENCIES,
  vietnamToday,
  type SignContractCurrency,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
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
import { Textarea } from '@ludy/ui/components/textarea';
import { errorMessage, getCurrentOrg, queryClient } from '../../lib/api.ts';
import {
  formatSignSessionError,
  readVerifiedSession,
  signApi,
  SignSessionMismatchError,
  SignSessionUnverifiedError,
  uploadSignPdf,
} from '../../lib/sign-api.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import { isIsoDateString } from '../../lib/sign-renewal-helpers.ts';
import {
  base64ToPdfBytes,
  buildOfflineFollowupContractPdfBytes,
  formatStarterAmountDisplay,
  neutralizeClientContractText,
  normalizeStarterDecimalValue,
} from '../../lib/sign-starter-pdf.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { AiMeter } from '../ai-meter.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';

export const ADDENDUM_PRESET_KINDS = [
  'price_adjustment',
  'scope_change',
  'term_extension',
  'general',
] as const;

export type AddendumPresetKind = (typeof ADDENDUM_PRESET_KINDS)[number];

export const MAX_ADDENDUM_USER_CLAUSES = 7;
export const MAX_ADDENDUM_PDF_CLAUSES = 8;

export interface AddendumSignerSummary {
  id?: string | undefined;
  name: string;
  email?: string | null | undefined;
  roleLabel?: string | null | undefined;
  signerRole?: string | null | undefined;
}

export interface AddendumEditableClause {
  localId: string;
  heading: string;
  body: string;
  proposedByAi: boolean;
}

export interface AddendumComposerProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef?: RefObject<HTMLButtonElement | null> | undefined;
  orgSlug?: string | null | undefined;
  parentEnvelopeId: string;
  parentTitle: string;
  completedAt?: string | null | undefined;
  certificateCode?: string | null | undefined;
  sealedSha256?: string | null | undefined;
  sourceSha256?: string | null | undefined;
  parentSigners: readonly AddendumSignerSummary[];
  defaultPreset?: AddendumPresetKind | undefined;
  defaultEffectiveDate?: string | null | undefined;
  defaultNewExpiryDate?: string | null | undefined;
  defaultContractValue?: string | null | undefined;
  defaultCurrency?: SignContractCurrency | undefined;
  defaultCoverMessage?: string | undefined;
  parentReferenceLoading?: boolean | undefined;
  parentReferenceError?: string | null | undefined;
  onRetryParentReference?: (() => void) | undefined;
  onCreated: (envelopeId: string) => void;
}

export function resolveAddendumVerificationHash(
  sealedSha256: string | null | undefined,
  sourceSha256: string | null | undefined,
): string | null {
  const sealed = sealedSha256?.trim();
  if (sealed) return sealed;
  const source = sourceSha256?.trim();
  return source ? source : null;
}

export function formatAddendumHashPreview(sha256: string | null | undefined): string {
  const clean = sha256?.trim() ?? '';
  if (!clean) return '';
  if (clean.length <= 20) return clean;
  return `${clean.slice(0, 10)}...${clean.slice(-8)}`;
}

export function formatAddendumCompletionDate(
  completedAt: string | null | undefined,
  locale: 'vi' | 'en',
): string {
  if (!completedAt) return '';
  const date = new Date(completedAt);
  if (Number.isNaN(date.getTime())) return '';
  if (locale === 'vi') {
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone: 'Asia/Ho_Chi_Minh',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    }).format(date);
  }
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
}

export function formatAddendumSignerLine(
  signers: readonly AddendumSignerSummary[],
  locale: 'vi' | 'en',
): string {
  const formatted = signers
    .map((signer) => {
      const name = neutralizeClientContractText(signer.name);
      if (!name) return '';
      const role = neutralizeClientContractText(signer.roleLabel ?? signer.signerRole ?? '');
      return role ? `${name} (${role})` : name;
    })
    .filter((entry) => entry.length > 0);
  if (formatted.length === 0) {
    return locale === 'en' ? 'Original contract signatories' : 'Các bên ký hợp đồng gốc';
  }
  return formatted.join('; ');
}

export function buildAddendumDefaultTitle(
  parentTitle: string,
  addendumNumber: string,
  locale: 'vi' | 'en',
): string {
  const cleanParent = neutralizeClientContractText(parentTitle);
  const cleanNumber = neutralizeClientContractText(addendumNumber).slice(0, 24) || '01';
  const prefix =
    locale === 'en' ? `Contract Addendum No. ${cleanNumber}` : `Phụ lục hợp đồng số ${cleanNumber}`;
  return `${prefix} - ${cleanParent}`.slice(0, 280);
}

export function buildAddendumReferenceClause(input: {
  parentTitle: string;
  completedAt?: string | null | undefined;
  certificateCode?: string | null | undefined;
  verificationSha256?: string | null | undefined;
  signers: readonly AddendumSignerSummary[];
  addendumNumber: string;
  effectiveDate: string;
  locale: 'vi' | 'en';
}): { heading: string; body: string; proposedByAi: false } {
  const cleanParent = neutralizeClientContractText(input.parentTitle);
  const cleanNumber = neutralizeClientContractText(input.addendumNumber).slice(0, 24) || '01';
  const cleanEffective = neutralizeClientContractText(input.effectiveDate);
  const completedLabel = formatAddendumCompletionDate(input.completedAt, input.locale);
  const cleanCert = neutralizeClientContractText(input.certificateCode ?? '');
  const cleanHash = neutralizeClientContractText(input.verificationSha256 ?? '');
  const partiesLine = formatAddendumSignerLine(input.signers, input.locale);

  if (input.locale === 'en') {
    const parts: string[] = [
      `This Contract Addendum No. ${cleanNumber} (effective ${cleanEffective}) forms an integral part of "${cleanParent}"`,
    ];
    if (completedLabel) {
      parts.push(`completed on ${completedLabel} (UTC+7)`);
    }
    const refs: string[] = [];
    if (cleanCert) refs.push(`Certificate Code: ${cleanCert}`);
    if (cleanHash) refs.push(`SHA-256: ${cleanHash}`);
    const refSuffix = refs.length > 0 ? ` (${refs.join(', ')})` : '';
    return {
      heading: 'Reference to Original Contract & Parties',
      body: `${parts.join(', ')}${refSuffix}. Signatories: ${partiesLine}.`,
      proposedByAi: false,
    };
  }

  const parts: string[] = [
    `Phụ lục hợp đồng số ${cleanNumber} (hiệu lực từ ngày ${cleanEffective}) là bộ phận không tách rời của Hợp đồng "${cleanParent}"`,
  ];
  if (completedLabel) {
    parts.push(`đã hoàn tất ký ngày ${completedLabel} (UTC+7)`);
  }
  const refs: string[] = [];
  if (cleanCert) refs.push(`Mã chứng thư: ${cleanCert}`);
  if (cleanHash) refs.push(`Mã băm SHA-256: ${cleanHash}`);
  const refSuffix = refs.length > 0 ? ` (${refs.join(', ')})` : '';
  return {
    heading: 'Căn cứ hợp đồng gốc và các bên tham gia',
    body: `${parts.join(', ')}${refSuffix}. Các bên ký kết: ${partiesLine}.`,
    proposedByAi: false,
  };
}

export function buildAddendumPresetClauses(input: {
  preset: AddendumPresetKind;
  parentTitle: string;
  effectiveDate: string;
  newExpiryDate?: string | null | undefined;
  contractValue?: string | null | undefined;
  currency?: SignContractCurrency | undefined;
  locale: 'vi' | 'en';
}): AddendumEditableClause[] {
  const cleanTitle = neutralizeClientContractText(input.parentTitle);
  const cleanEffective = neutralizeClientContractText(input.effectiveDate);
  const cleanExpiry = neutralizeClientContractText(input.newExpiryDate ?? '');
  const currency: SignContractCurrency = input.currency === 'USD' ? 'USD' : 'VND';
  const normalizedValue = input.contractValue ? normalizeStarterDecimalValue(input.contractValue) : null;
  const formattedValue = normalizedValue ? formatStarterAmountDisplay(normalizedValue, currency) : null;

  if (input.locale === 'en') {
    const unchangedClause: AddendumEditableClause = {
      localId: `preset-${input.preset}-2`,
      heading: 'Article 2. Continuity of Original Terms',
      body: `All other terms and obligations of "${cleanTitle}" not amended by this Addendum remain in full force and effect.`,
      proposedByAi: false,
    };
    switch (input.preset) {
      case 'price_adjustment':
        return [
          {
            localId: 'preset-price_adjustment-1',
            heading: 'Article 1. Contract Price Adjustment',
            body: formattedValue
              ? `Effective ${cleanEffective}, the parties agree to adjust the total value of "${cleanTitle}" to ${formattedValue}.`
              : `Effective ${cleanEffective}, the parties agree to adjust the unit pricing and payment terms of "${cleanTitle}" as specified below.`,
            proposedByAi: false,
          },
          unchangedClause,
        ];
      case 'scope_change':
        return [
          {
            localId: 'preset-scope_change-1',
            heading: 'Article 1. Scope of Work Amendment',
            body: `Effective ${cleanEffective}, the parties agree to update the deliverables, milestones, and scope of work under "${cleanTitle}" as detailed herein.`,
            proposedByAi: false,
          },
          unchangedClause,
        ];
      case 'term_extension':
        return [
          {
            localId: 'preset-term_extension-1',
            heading: 'Article 1. Contract Term Extension',
            body: cleanExpiry
              ? `The parties agree to extend the term of "${cleanTitle}" from ${cleanEffective} through ${cleanExpiry}.`
              : `The parties agree to extend the term of "${cleanTitle}" starting ${cleanEffective} under the existing commercial conditions.`,
            proposedByAi: false,
          },
          unchangedClause,
        ];
      case 'general':
        return [
          {
            localId: 'preset-general-1',
            heading: 'Article 1. Amended and Supplemented Provisions',
            body: `Effective ${cleanEffective}, the parties agree to amend and supplement "${cleanTitle}" according to the terms stated in this Addendum.`,
            proposedByAi: false,
          },
          unchangedClause,
        ];
    }
  }

  const unchangedVi: AddendumEditableClause = {
    localId: `preset-${input.preset}-2`,
    heading: 'Điều 2. Hiệu lực thi hành',
    body: `Các điều khoản khác của Hợp đồng "${cleanTitle}" không được sửa đổi, bổ sung tại Phụ lục này vẫn giữ nguyên giá trị pháp lý và tiếp tục có hiệu lực thi hành.`,
    proposedByAi: false,
  };

  switch (input.preset) {
    case 'price_adjustment':
      return [
        {
          localId: 'preset-price_adjustment-1',
          heading: 'Điều 1. Điều chỉnh giá trị và đơn giá hợp đồng',
          body: formattedValue
            ? `Kể từ ngày ${cleanEffective}, hai bên thống nhất điều chỉnh tổng giá trị Hợp đồng "${cleanTitle}" thành ${formattedValue}.`
            : `Kể từ ngày ${cleanEffective}, hai bên thống nhất điều chỉnh đơn giá và phương thức thanh toán của Hợp đồng "${cleanTitle}" theo nội dung chi tiết dưới đây.`,
          proposedByAi: false,
        },
        unchangedVi,
      ];
    case 'scope_change':
      return [
        {
          localId: 'preset-scope_change-1',
          heading: 'Điều 1. Sửa đổi, bổ sung phạm vi công việc',
          body: `Kể từ ngày ${cleanEffective}, hai bên thống nhất điều chỉnh hạng mục bàn giao, tiến độ thực hiện và phạm vi công việc của Hợp đồng "${cleanTitle}".`,
          proposedByAi: false,
        },
        unchangedVi,
      ];
    case 'term_extension':
      return [
        {
          localId: 'preset-term_extension-1',
          heading: 'Điều 1. Gia hạn thời hạn thực hiện hợp đồng',
          body: cleanExpiry
            ? `Hai bên thống nhất gia hạn thời hạn thực hiện Hợp đồng "${cleanTitle}" từ ngày ${cleanEffective} đến hết ngày ${cleanExpiry}.`
            : `Hai bên thống nhất gia hạn thời hạn thực hiện Hợp đồng "${cleanTitle}" kể từ ngày ${cleanEffective} theo các điều kiện thương mại hiện hành.`,
          proposedByAi: false,
        },
        unchangedVi,
      ];
    case 'general':
      return [
        {
          localId: 'preset-general-1',
          heading: 'Điều 1. Nội dung sửa đổi, bổ sung',
          body: `Kể từ ngày ${cleanEffective}, hai bên thống nhất sửa đổi, bổ sung một số nội dung của Hợp đồng "${cleanTitle}" theo quy định tại Phụ lục này.`,
          proposedByAi: false,
        },
        unchangedVi,
      ];
  }
}

export function buildAddendumPdfClauses(input: {
  referenceClause: { heading: string; body: string; proposedByAi: false };
  userClauses: readonly AddendumEditableClause[];
}): Array<{ heading: string; body: string; proposedByAi: boolean }> {
  const cleanRefHeading = neutralizeClientContractText(input.referenceClause.heading).slice(0, 200);
  const cleanRefBody = neutralizeClientContractText(input.referenceClause.body).slice(0, 3000);
  const cleanUserClauses = input.userClauses
    .slice(0, MAX_ADDENDUM_USER_CLAUSES)
    .map((clause) => ({
      heading: neutralizeClientContractText(clause.heading).slice(0, 200),
      body: neutralizeClientContractText(clause.body).slice(0, 3000),
      proposedByAi: clause.proposedByAi,
    }))
    .filter((clause) => clause.body.length > 0);

  if (cleanUserClauses.length === 0) {
    return [];
  }

  return [
    { heading: cleanRefHeading, body: cleanRefBody, proposedByAi: false },
    ...cleanUserClauses,
  ].slice(0, MAX_ADDENDUM_PDF_CLAUSES);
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

export type ExecuteAddendumCreationResult =
  | { readonly cancelled: true }
  | { readonly cancelled: false; readonly envelopeId: string };

export interface ExecuteAddendumCreationInput {
  readonly parentEnvelopeId: string;
  readonly parentTitle: string;
  readonly title: string;
  readonly addendumNumber: string;
  readonly effectiveDate: string;
  readonly newExpiryDate: string | null;
  readonly contractValue: string | null;
  readonly currency: SignContractCurrency;
  readonly pdfClauses: readonly { heading: string; body: string; proposedByAi: boolean }[];
  readonly coverMessage: string;
  readonly copySigners: boolean;
  readonly pinnedOrgSlug: string | null;
  readonly requestGen: number;
  readonly getActiveOrg: () => string | null;
  readonly getOpenGen: () => number;
  readonly isMounted: () => boolean;
  readonly readSessionId: () => Promise<string | null>;
  readonly renderFollowupPdf: (
    input: {
      parentEnvelopeId: string;
      relationshipKind: 'addendum';
      title: string;
      effectiveDate: string;
      newExpiryDate: string | null;
      contractValue: string | null;
      currency: SignContractCurrency;
      clauses: Array<{ heading: string; body: string; proposedByAi: boolean }>;
    },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{ filename: string; pdfBase64: string }>;
  readonly uploadPdf: (
    file: File,
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{ fileId: string }>;
  readonly createFollowupEnvelope: (
    input: {
      parentEnvelopeId: string;
      relationshipKind: 'addendum';
      title: string;
      message?: string | undefined;
      sourceFileId: string;
      copySigners: boolean;
    },
    orgSlug?: string | null,
    expectedSessionId?: string | null,
  ) => Promise<{ envelopeId: string }>;
}

export async function executeAddendumCreation(
  input: ExecuteAddendumCreationInput,
): Promise<ExecuteAddendumCreationResult> {
  const { pinnedOrgSlug, requestGen } = input;
  const isSyncScopeCurrent = (): boolean => {
    if (!input.isMounted()) return false;
    if (input.getOpenGen() !== requestGen) return false;
    const liveOrg = input.getActiveOrg();
    return liveOrg === pinnedOrgSlug;
  };

  if (!isSyncScopeCurrent()) {
    return { cancelled: true };
  }

  const pinnedSessionId = await input.readSessionId();

  const verifyScopeBeforeWrite = async (): Promise<boolean> => {
    if (!isSyncScopeCurrent()) return false;
    let liveSessionId: string | null;
    try {
      liveSessionId = await input.readSessionId();
    } catch (err) {
      if (!isSyncScopeCurrent()) return false;
      throw err instanceof SignSessionUnverifiedError ? err : new SignSessionUnverifiedError();
    }
    if (!isSyncScopeCurrent()) return false;
    if (liveSessionId !== pinnedSessionId) {
      throw new SignSessionMismatchError();
    }
    return true;
  };

  if (!(await verifyScopeBeforeWrite())) {
    return { cancelled: true };
  }

  const clausesCopy = input.pdfClauses.map((clause) => ({ ...clause }));
  let pdfBytes: Uint8Array;
  let filename = `addendum-${neutralizeClientContractText(input.addendumNumber).replace(/[^a-zA-Z0-9_-]/g, '') || '01'}-${input.effectiveDate}.pdf`;

  try {
    const rendered = await input.renderFollowupPdf(
      {
        parentEnvelopeId: input.parentEnvelopeId,
        relationshipKind: 'addendum',
        title: input.title,
        effectiveDate: input.effectiveDate,
        newExpiryDate: input.newExpiryDate,
        contractValue: input.contractValue,
        currency: input.currency,
        clauses: clausesCopy,
      },
      pinnedOrgSlug,
      pinnedSessionId,
    );
    pdfBytes = base64ToPdfBytes(rendered.pdfBase64);
    filename = rendered.filename;
  } catch (err) {
    if (!isSyncScopeCurrent()) {
      return { cancelled: true };
    }
    if (err instanceof SignSessionMismatchError || err instanceof SignSessionUnverifiedError) {
      throw err;
    }
    if (isClientOrDomainRenderError(err)) {
      throw err;
    }
    pdfBytes = buildOfflineFollowupContractPdfBytes({
      relationshipKind: 'addendum',
      parentTitle: input.parentTitle,
      effectiveDate: input.effectiveDate,
      newExpiryDate: input.newExpiryDate,
      contractValue: input.contractValue,
      currency: input.currency,
      clauses: clausesCopy,
    });
  }

  // Fence before uploadSignPdf so a mid-flight org/session switch or dialog close never uploads cross-org.
  if (!(await verifyScopeBeforeWrite())) {
    return { cancelled: true };
  }

  const copy = new Uint8Array(pdfBytes.byteLength);
  copy.set(pdfBytes);
  const pdfFile = new File([copy], filename, { type: 'application/pdf' });

  let uploaded: { fileId: string };
  try {
    uploaded = await input.uploadPdf(pdfFile, pinnedOrgSlug, pinnedSessionId);
  } catch (err) {
    if (!isSyncScopeCurrent()) {
      return { cancelled: true };
    }
    throw err;
  }

  // Fence before envelope creation so a mid-upload org/session switch never writes an envelope in another org.
  if (!(await verifyScopeBeforeWrite())) {
    return { cancelled: true };
  }

  const cleanMessage = neutralizeClientContractText(input.coverMessage).slice(0, 1000);
  let created: { envelopeId: string };
  try {
    created = await input.createFollowupEnvelope(
      {
        parentEnvelopeId: input.parentEnvelopeId,
        relationshipKind: 'addendum',
        title: input.title,
        ...(cleanMessage ? { message: cleanMessage } : {}),
        sourceFileId: uploaded.fileId,
        copySigners: input.copySigners,
      },
      pinnedOrgSlug,
      pinnedSessionId,
    );
  } catch (err) {
    if (!isSyncScopeCurrent()) {
      return { cancelled: true };
    }
    throw err;
  }

  // Envelope is already created in pinnedOrgSlug; return its ID so the UI can navigate if still in scope.
  return { cancelled: false, envelopeId: created.envelopeId };
}

export function AddendumComposer({
  open,
  onOpenChange,
  triggerRef,
  orgSlug,
  parentEnvelopeId,
  parentTitle,
  completedAt = null,
  certificateCode = null,
  sealedSha256 = null,
  sourceSha256 = null,
  parentSigners,
  defaultPreset = 'price_adjustment',
  defaultEffectiveDate = null,
  defaultNewExpiryDate = null,
  defaultContractValue = null,
  defaultCurrency = 'VND',
  defaultCoverMessage = '',
  parentReferenceLoading = false,
  parentReferenceError = null,
  onRetryParentReference,
  onCreated,
}: AddendumComposerProps) {
  const t = useTranslations('sign.addendumComposer');
  const tp = useTranslations('proposalSurface');
  const locale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const todayIso = useMemo(() => vietnamToday(), []);
  const initialEffectiveDate = isIsoDateString(defaultEffectiveDate) ? defaultEffectiveDate.trim() : todayIso;
  const initialNewExpiryDate = isIsoDateString(defaultNewExpiryDate) ? defaultNewExpiryDate.trim() : '';
  const initialContractValue = defaultContractValue?.trim() ?? '';
  const initialCurrency: SignContractCurrency = defaultCurrency === 'USD' ? 'USD' : 'VND';
  const verificationSha256 = useMemo(
    () => resolveAddendumVerificationHash(sealedSha256, sourceSha256),
    [sealedSha256, sourceSha256],
  );
  const completedDateLabel = useMemo(
    () => formatAddendumCompletionDate(completedAt, locale),
    [completedAt, locale],
  );

  const [preset, setPreset] = useState<AddendumPresetKind>(defaultPreset);
  const [addendumNumber, setAddendumNumber] = useState('01');
  const [title, setTitle] = useState(() => buildAddendumDefaultTitle(parentTitle, '01', locale));
  const [titleEdited, setTitleEdited] = useState(false);
  const [effectiveDate, setEffectiveDate] = useState(initialEffectiveDate);
  const [newExpiryDate, setNewExpiryDate] = useState(initialNewExpiryDate);
  const [contractValue, setContractValue] = useState(initialContractValue);
  const [currency, setCurrency] = useState<SignContractCurrency>(initialCurrency);
  const [vyNote, setVyNote] = useState('');
  const [vyNotice, setVyNotice] = useState<string | null>(null);
  const [clauses, setClauses] = useState<AddendumEditableClause[]>(() =>
    buildAddendumPresetClauses({
      preset: defaultPreset,
      parentTitle,
      effectiveDate: initialEffectiveDate,
      newExpiryDate: initialNewExpiryDate || null,
      contractValue: initialContractValue || null,
      currency: initialCurrency,
      locale,
    }),
  );
  const [clausesEdited, setClausesEdited] = useState(false);
  const [copySigners, setCopySigners] = useState(true);
  const [coverMessage, setCoverMessage] = useState(defaultCoverMessage);
  const [formError, setFormError] = useState<string | null>(null);
  const wasOpenRef = useRef(false);
  const openGenRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      openGenRef.current += 1;
    };
  }, []);

  useEffect(() => {
    openGenRef.current += 1;
  }, [orgSlug]);

  useEffect(() => {
    if (open && !wasOpenRef.current) {
      openGenRef.current += 1;
      setPreset(defaultPreset);
      setAddendumNumber('01');
      setTitle(buildAddendumDefaultTitle(parentTitle, '01', locale));
      setTitleEdited(false);
      setEffectiveDate(initialEffectiveDate);
      setNewExpiryDate(initialNewExpiryDate);
      setContractValue(initialContractValue);
      setCurrency(initialCurrency);
      setVyNote('');
      setVyNotice(null);
      setClauses(
        buildAddendumPresetClauses({
          preset: defaultPreset,
          parentTitle,
          effectiveDate: initialEffectiveDate,
          newExpiryDate: initialNewExpiryDate || null,
          contractValue: initialContractValue || null,
          currency: initialCurrency,
          locale,
        }),
      );
      setClausesEdited(false);
      setCopySigners(true);
      setCoverMessage(defaultCoverMessage);
      setFormError(null);
    } else if (!open && wasOpenRef.current) {
      openGenRef.current += 1;
    }
    wasOpenRef.current = open;
  }, [
    open,
    parentTitle,
    locale,
    defaultPreset,
    initialEffectiveDate,
    initialNewExpiryDate,
    initialContractValue,
    initialCurrency,
    defaultCoverMessage,
  ]);

  const referenceClause = useMemo(
    () =>
      buildAddendumReferenceClause({
        parentTitle,
        completedAt,
        certificateCode,
        verificationSha256,
        signers: parentSigners,
        addendumNumber,
        effectiveDate,
        locale,
      }),
    [parentTitle, completedAt, certificateCode, verificationSha256, parentSigners, addendumNumber, effectiveDate, locale],
  );

  const handleClose = () => {
    openGenRef.current += 1;
    onOpenChange(false);
    window.setTimeout(() => {
      if (triggerRef?.current?.isConnected) {
        triggerRef.current.focus();
      }
    }, 0);
  };

  const syncPresetClausesIfUnedited = (next: {
    preset?: AddendumPresetKind;
    effectiveDate?: string;
    newExpiryDate?: string;
    contractValue?: string;
    currency?: SignContractCurrency;
  }) => {
    if (clausesEdited) return;
    const eff = next.effectiveDate ?? effectiveDate;
    const exp = next.newExpiryDate ?? newExpiryDate;
    const val = next.contractValue ?? contractValue;
    const cur = next.currency ?? currency;
    setClauses(
      buildAddendumPresetClauses({
        preset: next.preset ?? preset,
        parentTitle,
        effectiveDate: isIsoDateString(eff) ? eff : todayIso,
        newExpiryDate: isIsoDateString(exp) ? exp : null,
        contractValue: val.trim() || null,
        currency: cur,
        locale,
      }),
    );
  };

  const handlePresetSelect = (nextPreset: AddendumPresetKind) => {
    setPreset(nextPreset);
    setFormError(null);
    setVyNotice(null);
    setClauses(
      buildAddendumPresetClauses({
        preset: nextPreset,
        parentTitle,
        effectiveDate: isIsoDateString(effectiveDate) ? effectiveDate : todayIso,
        newExpiryDate: isIsoDateString(newExpiryDate) ? newExpiryDate : null,
        contractValue: contractValue.trim() || null,
        currency,
        locale,
      }),
    );
    setClausesEdited(false);
  };

  const handleAddendumNumberChange = (nextNumber: string) => {
    setAddendumNumber(nextNumber);
    if (!titleEdited) {
      setTitle(buildAddendumDefaultTitle(parentTitle, nextNumber, locale));
    }
  };

  const handleEffectiveDateChange = (nextDate: string) => {
    setEffectiveDate(nextDate);
    if (isIsoDateString(nextDate)) {
      syncPresetClausesIfUnedited({ effectiveDate: nextDate });
    }
  };

  const handleNewExpiryDateChange = (nextDate: string) => {
    setNewExpiryDate(nextDate);
    syncPresetClausesIfUnedited({ newExpiryDate: nextDate });
  };

  const handleContractValueChange = (nextValue: string) => {
    setContractValue(nextValue);
    syncPresetClausesIfUnedited({ contractValue: nextValue });
  };

  const handleCurrencyChange = (nextCurrency: SignContractCurrency) => {
    setCurrency(nextCurrency);
    syncPresetClausesIfUnedited({ currency: nextCurrency });
  };

  const vyDraftMutation = useMutation({
    mutationFn: async (_requestGen: number) => {
      setFormError(null);
      setVyNotice(null);
      const normalizedVal = contractValue.trim()
        ? normalizeStarterDecimalValue(contractValue)
        : null;
      return signApi.proposeFollowupDraft({
        parentEnvelopeId,
        relationshipKind: 'addendum',
        ...(vyNote.trim() ? { instructions: vyNote.trim() } : {}),
        ...(isIsoDateString(effectiveDate) ? { effectiveDate: effectiveDate.trim() } : {}),
        ...(isIsoDateString(newExpiryDate) ? { newExpiryDate: newExpiryDate.trim() } : {}),
        ...(normalizedVal ? { contractValue: normalizedVal, currency } : {}),
      });
    },
    onSuccess: (res, requestGen) => {
      if (requestGen !== openGenRef.current) return;
      if (res.ai === 'off' || res.ai === 'budget') {
        setVyNotice(t('vyAiOffNotice'));
        return;
      }
      if (res.ai === 'busy' || res.ai === 'failed') {
        setVyNotice(t('vyAiFailedNotice'));
        return;
      }
      if (res.suggestedTitle && !titleEdited) {
        setTitle(res.suggestedTitle);
      }
      if (res.suggestedEffectiveDate) {
        setEffectiveDate(res.suggestedEffectiveDate);
      }
      if (res.suggestedExpiryDate) {
        setNewExpiryDate(res.suggestedExpiryDate);
      }
      if (res.clauses.length > 0) {
        setClauses(
          res.clauses.slice(0, MAX_ADDENDUM_USER_CLAUSES).map((clause, idx) => ({
            localId: `vy-${Date.now()}-${idx}`,
            heading: clause.heading,
            body: clause.body,
            proposedByAi: true,
          })),
        );
        setClausesEdited(true);
      } else {
        setVyNotice(t('vyAiEmptyNotice'));
      }
    },
    onError: (err, requestGen) => {
      if (requestGen !== openGenRef.current) return;
      setFormError(errorMessage(err));
    },
  });

  const createMutation = useMutation({
    mutationFn: async (vars: {
      requestGen: number;
      pinnedOrgSlug: string | null;
    }): Promise<ExecuteAddendumCreationResult> => {
      setFormError(null);
      const cleanTitle = neutralizeClientContractText(title).slice(0, 280);
      if (!cleanTitle) {
        throw new Error(t('validationTitleRequired'));
      }
      const cleanEffective = effectiveDate.trim();
      if (!isIsoDateString(cleanEffective)) {
        throw new Error(t('validationEffectiveDateRequired'));
      }
      const cleanNewExpiry = newExpiryDate.trim() ? newExpiryDate.trim() : null;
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

      const pdfClauses = buildAddendumPdfClauses({
        referenceClause,
        userClauses: clauses,
      });
      if (pdfClauses.length === 0) {
        throw new Error(t('validationClauseRequired'));
      }

      return executeAddendumCreation({
        parentEnvelopeId,
        parentTitle,
        title: cleanTitle,
        addendumNumber,
        effectiveDate: cleanEffective,
        newExpiryDate: cleanNewExpiry,
        contractValue: normalizedVal,
        currency,
        pdfClauses,
        coverMessage,
        copySigners,
        pinnedOrgSlug: vars.pinnedOrgSlug,
        requestGen: vars.requestGen,
        getActiveOrg: () => getCurrentOrg() ?? null,
        getOpenGen: () => openGenRef.current,
        isMounted: () => mountedRef.current,
        readSessionId: async () => (await readVerifiedSession()).sessionId,
        renderFollowupPdf: (payload, targetSlug, expectedSessionId) =>
          signApi.renderFollowupPdf(payload, targetSlug, expectedSessionId),
        uploadPdf: (file, targetSlug, expectedSessionId) =>
          uploadSignPdf(file, targetSlug, expectedSessionId),
        createFollowupEnvelope: (payload, targetSlug, expectedSessionId) =>
          signApi.createFollowupEnvelope(payload, targetSlug, expectedSessionId),
      });
    },
    onSuccess: async (result, vars) => {
      if (result.cancelled) return;
      if ((getCurrentOrg() ?? null) !== vars.pinnedOrgSlug) {
        return;
      }
      // Envelope already exists in pinnedOrgSlug: always invalidate queries and show toast even if dialog closed.
      await queryClient.invalidateQueries({ queryKey: ['sign'] });
      toast(t('createdToast'), 'success');
      if (
        !mountedRef.current ||
        vars.requestGen !== openGenRef.current ||
        (getCurrentOrg() ?? null) !== vars.pinnedOrgSlug
      ) {
        return;
      }
      onOpenChange(false);
      onCreated(result.envelopeId);
    },
    onError: (err, vars) => {
      if (
        !mountedRef.current ||
        vars.requestGen !== openGenRef.current ||
        (getCurrentOrg() ?? null) !== vars.pinnedOrgSlug
      ) {
        return;
      }
      const msg = formatSignSessionError(err, locale) ?? errorMessage(err);
      setFormError(msg);
      toast(msg, 'error');
    },
  });

  const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (createMutation.isPending) return;
    createMutation.mutate({
      requestGen: openGenRef.current,
      pinnedOrgSlug: orgSlug ?? getCurrentOrg() ?? null,
    });
  };

  const handleCopyHash = async () => {
    if (!verificationSha256) return;
    if (await copyTextToClipboard(verificationSha256)) {
      toast(t('hashCopiedToast'), 'success');
    }
  };

  const handleAddClause = () => {
    if (clauses.length >= MAX_ADDENDUM_USER_CLAUSES) return;
    const nextNum = clauses.length + 1;
    setClauses((prev) => [
      ...prev,
      {
        localId: `clause-${Date.now()}-${nextNum}`,
        heading: locale === 'en' ? `Article ${nextNum}. Additional Provision` : `Điều ${nextNum}. Điều khoản bổ sung`,
        body: '',
        proposedByAi: false,
      },
    ]);
    setClausesEdited(true);
  };

  const handleRemoveClause = (localId: string) => {
    if (clauses.length <= 1) return;
    setClauses((prev) => prev.filter((clause) => clause.localId !== localId));
    setClausesEdited(true);
  };

  const handleClauseChange = (localId: string, field: 'heading' | 'body', value: string) => {
    setClauses((prev) =>
      prev.map((clause) =>
        clause.localId === localId ? { ...clause, [field]: value, proposedByAi: false } : clause,
      ),
    );
    setClausesEdited(true);
  };

  const numberId = `${idPrefix}-number`;
  const effectiveDateId = `${idPrefix}-effective-date`;
  const titleId = `${idPrefix}-title`;
  const expiryDateId = `${idPrefix}-expiry-date`;
  const valueId = `${idPrefix}-value`;
  const currencyId = `${idPrefix}-currency`;
  const vyNoteId = `${idPrefix}-vy-note`;
  const copySignersId = `${idPrefix}-copy-signers`;
  const coverMessageId = `${idPrefix}-cover-message`;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) handleClose();
      }}
    >
      <DialogContent
        className="max-h-[88vh] overflow-y-auto sm:max-w-2xl"
        closeLabel={t('cancelButton')}
        data-testid="sign-addendum-composer-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogDescription', { parentTitle })}</DialogDescription>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-4 text-xs">
          {formError ? <ErrorText>{formError}</ErrorText> : null}

          <section
            aria-label={t('parentReferenceHeading')}
            className="space-y-2 rounded-lg border border-border bg-muted/25 p-3"
            data-testid="addendum-parent-reference"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">{t('parentReferenceHeading')}</span>
              {certificateCode ? (
                <Badge variant="outline" className="font-mono text-xs" data-testid="addendum-parent-cert-code">
                  {certificateCode}
                </Badge>
              ) : null}
            </div>

            {parentReferenceError ? (
              <div className="flex flex-wrap items-center justify-between gap-2" data-testid="addendum-parent-ref-error">
                <ErrorText>{parentReferenceError}</ErrorText>
                {onRetryParentReference ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 text-xs"
                    onClick={onRetryParentReference}
                    data-testid="addendum-parent-ref-retry-btn"
                  >
                    {t('retryReferenceButton')}
                  </Button>
                ) : null}
              </div>
            ) : null}

            <dl className="space-y-1.5">
              <div className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-2">
                <dt className="text-muted-foreground">{t('parentTitleLabel')}</dt>
                <dd className="min-w-0 font-medium text-foreground [overflow-wrap:anywhere] sm:text-right">{parentTitle}</dd>
              </div>
              {completedDateLabel ? (
                <div className="flex flex-col gap-0.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-2">
                  <dt className="text-muted-foreground">{t('parentCompletedDateLabel')}</dt>
                  <dd className="font-mono tabular-nums text-foreground sm:text-right" data-testid="addendum-parent-completed-date">
                    {completedDateLabel}
                  </dd>
                </div>
              ) : null}
              {verificationSha256 ? (
                <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-2">
                  <dt className="text-muted-foreground">{t('parentSha256Label')}</dt>
                  <dd className="flex flex-wrap items-center gap-1.5">
                    <span
                      className="rounded bg-muted px-1.5 py-0.5 font-mono text-xs text-foreground"
                      data-testid="addendum-parent-sha256"
                    >
                      {formatAddendumHashPreview(verificationSha256)}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11 px-2 text-xs sm:min-h-8"
                      onClick={() => void handleCopyHash()}
                      data-testid="addendum-copy-sha256-btn"
                    >
                      {t('copyHashButton')}
                    </Button>
                  </dd>
                </div>
              ) : null}
            </dl>

            <div className="space-y-1 border-t border-border/60 pt-2" data-testid="addendum-parent-signers">
              <span className="block text-muted-foreground">
                {t('parentSignersLabel', { count: String(parentSigners.length) })}
              </span>
              {parentSigners.length > 0 ? (
                <ul className="flex flex-wrap gap-1.5">
                  {parentSigners.map((signer, idx) => {
                    const roleText = signer.roleLabel?.trim() || signer.signerRole?.trim() || null;
                    return (
                      <li key={signer.id ?? `${signer.name}-${idx}`} className="min-w-0 max-w-full">
                        <Badge variant="secondary" className="max-w-full gap-1 font-normal">
                          <span className="truncate font-medium text-foreground">{signer.name}</span>
                          {roleText ? <span className="min-w-0 truncate text-muted-foreground">({roleText})</span> : null}
                        </Badge>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="text-muted-foreground">{t('parentSignersEmpty')}</p>
              )}
            </div>
          </section>

          <div className="space-y-1.5" role="group" aria-label={t('presetLabel')}>
            <span className="font-medium text-foreground">{t('presetLabel')}</span>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {ADDENDUM_PRESET_KINDS.map((kind) => (
                <Button
                  key={kind}
                  type="button"
                  size="sm"
                  variant={preset === kind ? 'default' : 'outline'}
                  aria-pressed={preset === kind}
                  className="min-h-11 whitespace-normal text-center text-xs leading-tight"
                  onClick={() => handlePresetSelect(kind)}
                  data-testid={`addendum-preset-${kind}`}
                >
                  {t(`presets.${kind}`)}
                </Button>
              ))}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor={numberId} className="text-xs">
                {t('addendumNumberLabel')}
              </Label>
              <Input
                id={numberId}
                value={addendumNumber}
                maxLength={24}
                className="min-h-11 text-xs"
                onChange={(e) => handleAddendumNumberChange(e.target.value)}
                data-testid="addendum-number-input"
              />
            </div>
            <div className="space-y-1 sm:col-span-2">
              <Label htmlFor={effectiveDateId} className="text-xs">
                {t('effectiveDateLabel')}
              </Label>
              <Input
                id={effectiveDateId}
                type="date"
                value={effectiveDate}
                className="min-h-11 text-xs"
                onChange={(e) => handleEffectiveDateChange(e.target.value)}
                data-testid="addendum-effective-date-input"
              />
            </div>
          </div>

          <div className="space-y-1">
            <Label htmlFor={titleId} className="text-xs">
              {t('titleLabel')}
            </Label>
            <Input
              id={titleId}
              value={title}
              maxLength={280}
              className="min-h-11 text-xs"
              onChange={(e) => {
                setTitle(e.target.value);
                setTitleEdited(true);
              }}
              data-testid="addendum-title-input"
            />
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor={expiryDateId} className="text-xs">
                {t('newExpiryDateLabel')}
              </Label>
              <Input
                id={expiryDateId}
                type="date"
                value={newExpiryDate}
                className="min-h-11 text-xs"
                onChange={(e) => handleNewExpiryDateChange(e.target.value)}
                data-testid="addendum-expiry-date-input"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={valueId} className="text-xs">
                {t('contractValueLabel')}
              </Label>
              <Input
                id={valueId}
                inputMode="decimal"
                value={contractValue}
                placeholder={t('contractValuePlaceholder')}
                className="min-h-11 font-mono tabular-nums text-xs"
                onChange={(e) => handleContractValueChange(e.target.value)}
                data-testid="addendum-value-input"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={currencyId} className="text-xs">
                {t('currencyLabel')}
              </Label>
              <NativeSelect
                id={currencyId}
                value={currency}
                className="min-h-11 text-xs"
                onChange={(e) => handleCurrencyChange(e.target.value === 'USD' ? 'USD' : 'VND')}
                data-testid="addendum-currency-select"
              >
                {SIGN_CONTRACT_CURRENCIES.map((code) => (
                  <NativeSelectOption key={code} value={code}>
                    {code}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>
          </div>

          <section
            aria-label={t('vySectionHeading')}
            className="space-y-2 rounded-lg border border-border bg-muted/20 p-3"
            data-testid="addendum-vy-section"
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <CoworkerAttribution coworker="gm" tag="ai" />
              <AiMeter module="sign" />
            </div>
            <div className="space-y-1">
              <Label htmlFor={vyNoteId} className="text-xs">
                {t('vyNoteLabel')}
              </Label>
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
                  id={vyNoteId}
                  value={vyNote}
                  maxLength={1500}
                  placeholder={t('vyNotePlaceholder')}
                  className="min-h-11 flex-1 text-xs"
                  onChange={(e) => setVyNote(e.target.value)}
                  data-testid="addendum-vy-note-input"
                />
                <AiActionButton
                  aiModule="sign"
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11 shrink-0"
                  loading={vyDraftMutation.isPending}
                  onClick={() => vyDraftMutation.mutate(openGenRef.current)}
                  data-testid="addendum-vy-draft-btn"
                >
                  {vyDraftMutation.isPending ? t('vyDraftingButton') : t('vyDraftButton')}
                </AiActionButton>
              </div>
            </div>
            {vyNotice ? (
              <p className="text-muted-foreground" data-testid="addendum-vy-notice">
                {vyNotice}
              </p>
            ) : (
              <p className="text-muted-foreground">{t('vyReviewHint')}</p>
            )}
          </section>

          <div
            className="space-y-1 rounded-md border border-dashed border-border bg-muted/15 p-2.5"
            data-testid="addendum-reference-preview"
          >
            <span className="font-medium text-foreground">{referenceClause.heading}</span>
            <p className="leading-relaxed text-muted-foreground [overflow-wrap:anywhere]">{referenceClause.body}</p>
          </div>

          <div className="space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-medium text-foreground">
                {t('clausesHeading', {
                  count: String(clauses.length),
                  max: String(MAX_ADDENDUM_USER_CLAUSES),
                })}
              </span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                disabled={clauses.length >= MAX_ADDENDUM_USER_CLAUSES}
                onClick={handleAddClause}
                data-testid="addendum-add-clause-btn"
              >
                {t('addClauseButton')}
              </Button>
            </div>

            {clauses.map((clause, idx) => {
              const headingInputId = `${idPrefix}-clause-heading-${idx}`;
              const bodyInputId = `${idPrefix}-clause-body-${idx}`;
              return (
                <ProposalSurface
                  key={clause.localId}
                  proposed={clause.proposedByAi}
                  className="space-y-2 rounded-lg border border-border p-3"
                  data-testid={`addendum-clause-${idx}`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Label htmlFor={headingInputId} className="text-xs font-medium">
                        {t('clauseHeadingLabel', { index: String(idx + 1) })}
                      </Label>
                      {clause.proposedByAi ? (
                        <Badge variant="proposal" data-testid={`addendum-clause-ai-badge-${idx}`}>
                          {tp('proposedBadge')}
                        </Badge>
                      ) : null}
                    </div>
                    {clauses.length > 1 ? (
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11 text-xs text-muted-foreground"
                        onClick={() => handleRemoveClause(clause.localId)}
                        data-testid={`addendum-remove-clause-${idx}`}
                      >
                        {t('removeClauseButton')}
                      </Button>
                    ) : null}
                  </div>
                  <Input
                    id={headingInputId}
                    value={clause.heading}
                    maxLength={200}
                    className="min-h-11 text-xs"
                    onChange={(e) => handleClauseChange(clause.localId, 'heading', e.target.value)}
                    data-testid={`addendum-clause-heading-input-${idx}`}
                  />
                  <Label htmlFor={bodyInputId} className="sr-only">
                    {t('clauseBodyLabel', { index: String(idx + 1) })}
                  </Label>
                  <Textarea
                    id={bodyInputId}
                    rows={3}
                    maxLength={3000}
                    value={clause.body}
                    className="text-xs"
                    onChange={(e) => handleClauseChange(clause.localId, 'body', e.target.value)}
                    data-testid={`addendum-clause-body-input-${idx}`}
                  />
                </ProposalSurface>
              );
            })}
          </div>

          <div className="space-y-2 rounded-md border border-border bg-muted/15 p-3">
            <div className="flex items-center gap-2">
              <Checkbox
                id={copySignersId}
                checked={copySigners}
                onCheckedChange={(checked) => setCopySigners(checked === true)}
                data-testid="addendum-copy-signers-checkbox"
              />
              <Label htmlFor={copySignersId} className="cursor-pointer text-xs font-normal leading-snug">
                {t('copySignersLabel', { count: String(parentSigners.length) })}
              </Label>
            </div>

            <div className="space-y-1 pt-1">
              <Label htmlFor={coverMessageId} className="text-xs">
                {t('coverMessageLabel')}
              </Label>
              <Textarea
                id={coverMessageId}
                rows={2}
                value={coverMessage}
                placeholder={t('coverMessagePlaceholder')}
                className="text-xs"
                onChange={(e) => setCoverMessage(e.target.value)}
                data-testid="addendum-cover-message-input"
              />
            </div>
          </div>

          <p className="text-muted-foreground">{t('draftReviewNote')}</p>

          <DialogFooter className="gap-2 sm:justify-end">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={handleClose}
              data-testid="addendum-cancel-btn"
            >
              {t('cancelButton')}
            </Button>
            <Button
              type="submit"
              className="min-h-11"
              loading={createMutation.isPending}
              disabled={createMutation.isPending || parentReferenceLoading}
              data-testid="addendum-submit-btn"
            >
              {createMutation.isPending ? t('creatingButton') : t('createButton')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
