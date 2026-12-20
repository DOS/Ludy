// SPDX-License-Identifier: AGPL-3.0-only
// Wave 34A Slice 2 (#10676): 1-Click eSign Handoff Dialogs for Project Change Orders and Handover Packs.
// Uses the idempotent uploadFiles('sign_document') -> sign.envelope.create(sourceKind: 'project_acceptance')
// -> sign.signer.add -> projects.{changeOrders,handoverPack}.linkEsign sequence with org + cache-epoch guards.
// Both dialogs expose a clean `vySlot` prop for Wave 34A Slice 3 (@Vy legal/warranty clause assist).
import { useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { useLocale, useTranslations } from 'use-intl';
import { z } from 'zod';
import {
  PROJECT_ESIGN_HANDOFF_NOTES_MAX,
  isCalendarDate,
  vietnamToday,
  type ProjectBudgetCurrency,
  type ProjectChangeOrderEsignStatusItem,
  type ProjectChangeOrderItem,
  type ProjectHandoverPack,
  type ProjectHandoverPackEsignStatusResult,
  type ProjectStatus,
  type ProjectVisibility,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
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
import { DateInput, hasInvalidDate } from '../date-input.tsx';
import { ErrorText } from '../ui.tsx';
import * as apiModule from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import {
  buildChangeOrderAddendumFilename,
  buildChangeOrderAddendumPdfBytes,
  buildHandoverAcceptanceFilename,
  buildHandoverAcceptancePdfBytes,
  type HandoverAcceptancePdfInput,
  type ProjectEsignPdfLocale,
} from '../../lib/project-esign-pdfs.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import type { Locale } from '../../i18n/locale.ts';
import type { SignDeliveryMode, SignEnvelopeStatus } from '../../lib/sign-fields.ts';
import {
  formatSignedAmountWithPlus,
  formatSignedDaysDelta,
  formatSignedHoursDelta,
} from './portal-change-orders-card.tsx';
import { ProjectEsignVyBar } from './project-esign-vy-bar.tsx';

const zValidEmail = z.email().max(254);

const ACTIVE_ESIGN_POLL_MS = 15_000;
const SEALING_ESIGN_POLL_MS = 5_000;

const KNOWN_ESIGN_STATUSES = new Set<SignEnvelopeStatus>([
  'draft',
  'sent',
  'in_progress',
  'completed',
  'declined',
  'voided',
  'expired',
]);

const ESIGN_STATUS_BADGE_VARIANTS: Record<
  SignEnvelopeStatus,
  'secondary' | 'warning' | 'success' | 'destructive' | 'outline'
> = {
  draft: 'secondary',
  sent: 'warning',
  in_progress: 'warning',
  completed: 'success',
  declined: 'destructive',
  voided: 'outline',
  expired: 'warning',
};

export function normalizeEsignStatusKey(status: string | null | undefined): SignEnvelopeStatus {
  if (status && KNOWN_ESIGN_STATUSES.has(status as SignEnvelopeStatus)) {
    return status as SignEnvelopeStatus;
  }
  return 'draft';
}

export function esignStatusBadgeVariant(
  status: string | null | undefined,
): 'secondary' | 'warning' | 'success' | 'destructive' | 'outline' {
  return ESIGN_STATUS_BADGE_VARIANTS[normalizeEsignStatusKey(status)];
}

export function changeOrderEsignPollMs(
  items: readonly ProjectChangeOrderEsignStatusItem[] | undefined,
): number | false {
  if (!items || items.length === 0) return false;
  if (
    items.some(
      (item) =>
        item.envelopeId !== null &&
        item.envelopeStatus === 'completed' &&
        (item.sealStatus === null || item.sealStatus === 'pending'),
    )
  ) {
    return SEALING_ESIGN_POLL_MS;
  }
  if (
    items.some(
      (item) =>
        item.envelopeId !== null &&
        (item.envelopeStatus === 'sent' || item.envelopeStatus === 'in_progress'),
    )
  ) {
    return ACTIVE_ESIGN_POLL_MS;
  }
  return false;
}

export function handoverEsignPollMs(
  status: Pick<ProjectHandoverPackEsignStatusResult, 'envelopeId' | 'envelopeStatus' | 'sealStatus'> | undefined,
): number | false {
  if (!status || status.envelopeId === null) return false;
  if (
    status.envelopeStatus === 'completed' &&
    (status.sealStatus === null || status.sealStatus === 'pending')
  ) {
    return SEALING_ESIGN_POLL_MS;
  }
  if (status.envelopeStatus === 'sent' || status.envelopeStatus === 'in_progress') {
    return ACTIVE_ESIGN_POLL_MS;
  }
  return false;
}

interface LooseEsignApiBindings {
  getCurrentOrg?: () => string | null;
  uploadFiles?: (
    files: readonly File[],
    purpose: string,
    orgSlug?: string | null,
  ) => Promise<{ files: Array<{ fileId: string }> }>;
  client?: typeof apiModule.client;
  clientForOrg?: typeof apiModule.clientForOrg;
  queryClient?: typeof apiModule.queryClient;
  errorMessage?: typeof apiModule.errorMessage;
}

function readApiBinding<K extends keyof LooseEsignApiBindings>(
  key: K,
): LooseEsignApiBindings[K] | undefined {
  try {
    return (apiModule as unknown as LooseEsignApiBindings)[key];
  } catch {
    return undefined;
  }
}

function safeErrorMessage(error: unknown): string {
  const formatter = readApiBinding('errorMessage');
  if (typeof formatter === 'function') {
    return formatter(error);
  }
  return error instanceof Error ? error.message : String(error);
}

function liveOrgSlug(): string | null {
  const fromApi = readApiBinding('getCurrentOrg');
  if (typeof fromApi === 'function') {
    const val = fromApi();
    if (val) return val;
  }
  return captureCurrentOrg();
}

function currentCacheEpoch(): number {
  const qc = readApiBinding('queryClient');
  return qc ? getCacheEpoch(qc) : 0;
}

function isSameOrgAndEpoch(pinnedOrg: string | null, originEpoch: number): boolean {
  if (pinnedOrg !== null) {
    const live = liveOrgSlug();
    if (live !== null && live !== pinnedOrg) return false;
    if (!isSameOrgContext(pinnedOrg) && live !== null) return false;
  }
  return currentCacheEpoch() === originEpoch;
}

function assertSameOrgAndEpoch(pinnedOrg: string | null, originEpoch: number): void {
  if (!isSameOrgAndEpoch(pinnedOrg, originEpoch)) {
    throw new Error('Organization context changed while preparing eSign envelope');
  }
}

async function defaultUploadSignPdf(file: File, orgSlug?: string | null): Promise<{ fileId: string }> {
  const uploadFn = readApiBinding('uploadFiles');
  if (typeof uploadFn !== 'function') {
    throw new Error('UPLOAD_UNAVAILABLE');
  }
  const result = await uploadFn([file], 'sign_document', orgSlug);
  const uploaded = result.files[0];
  if (!uploaded) {
    throw new Error('UPLOAD_FAILED');
  }
  return { fileId: uploaded.fileId };
}

function triggerPdfDownload(bytes: Uint8Array, filename: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') {
    return;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const blob = new Blob([copy], { type: 'application/pdf' });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = objectUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function parseClausesText(raw: string): string[] | null {
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return lines.length > 0 ? lines : null;
}

function mergeInsertedClausesNote(currentNote: string, insertedClauses: string): string {
  const maxLen = 2000;
  const trimmedCurrent = currentNote.trim();
  const trimmedInserted = insertedClauses.trim();
  if (trimmedCurrent.length > PROJECT_ESIGN_HANDOFF_NOTES_MAX) {
    const combined = `${trimmedCurrent}\n${trimmedInserted}`;
    return combined.slice(0, maxLen);
  }
  return trimmedInserted.slice(0, maxLen);
}

function pdfLocaleOf(locale: string): ProjectEsignPdfLocale {
  return locale.toLowerCase().startsWith('en') ? 'en' : 'vi';
}

export interface ProjectEsignProjectSource {
  id: string;
  name: string;
  status: ProjectStatus;
  visibility?: ProjectVisibility | undefined;
  targetOn?: string | null | undefined;
}

export interface ChangeOrderEsignHandoffAttempt {
  orgSlug?: string | null | undefined;
  sourceFileId?: string | undefined;
  envelopeCreateKey: string;
  envelopeId?: string | undefined;
  signerAddKey: string;
  signerAdded?: boolean | undefined;
  linkKey: string;
  linked?: boolean | undefined;
}

export function createChangeOrderEsignHandoffAttempt(): ChangeOrderEsignHandoffAttempt {
  return {
    envelopeCreateKey: crypto.randomUUID(),
    signerAddKey: crypto.randomUUID(),
    linkKey: crypto.randomUUID(),
  };
}

export interface PerformChangeOrderEsignHandoffDeps {
  slug: string;
  project: ProjectEsignProjectSource;
  changeOrder: ProjectChangeOrderItem;
  projectCurrency: ProjectBudgetCurrency;
  currentBudgetAmount?: string | null | undefined;
  currentBudgetHours?: string | null | undefined;
  locale: ProjectEsignPdfLocale;
  addendumDate: string;
  providerName: string;
  recipientName: string;
  deliveryMode: SignDeliveryMode;
  recipientEmail?: string | null | undefined;
  legalNote?: string | null | undefined;
  markSent: boolean;
  envelopeTitle: string;
  signerRoleLabel: string;
  navigate: (opts: { to: '/$slug/sign/envelopes/$id'; params: { slug: string; id: string } }) => unknown;
  attempt?: ChangeOrderEsignHandoffAttempt | undefined;
  uploadPdf?: ((file: File, orgSlug?: string | null) => Promise<{ fileId: string }>) | undefined;
  rpcClient?:
    | (Pick<typeof apiModule.client, 'sign'> & Partial<Pick<typeof apiModule.client, 'projects'>>)
    | undefined;
  onLinked?: ((envelopeId: string) => void) | undefined;
  skipNavigate?: boolean | undefined;
}

export async function performChangeOrderEsignHandoff({
  slug,
  project,
  changeOrder,
  projectCurrency,
  currentBudgetAmount = null,
  currentBudgetHours = null,
  locale,
  addendumDate,
  providerName,
  recipientName,
  deliveryMode,
  recipientEmail,
  legalNote,
  markSent,
  envelopeTitle,
  signerRoleLabel,
  navigate,
  attempt: givenAttempt,
  uploadPdf = defaultUploadSignPdf,
  rpcClient,
  onLinked,
  skipNavigate = false,
}: PerformChangeOrderEsignHandoffDeps): Promise<string> {
  if (project.visibility === 'private') {
    throw new Error('Private projects cannot link eSign envelopes');
  }
  const pinnedOrg = slug || liveOrgSlug() || null;
  const originEpoch = currentCacheEpoch();
  assertSameOrgAndEpoch(pinnedOrg, originEpoch);

  const attempt = givenAttempt ?? createChangeOrderEsignHandoffAttempt();
  if (attempt.orgSlug && pinnedOrg && attempt.orgSlug !== pinnedOrg) {
    throw new Error('Organization context changed while preparing eSign envelope');
  }
  attempt.orgSlug ??= pinnedOrg;

  const clientForOrgFn = readApiBinding('clientForOrg');
  const fallbackClient = readApiBinding('client');
  const orgClient =
    rpcClient ??
    (pinnedOrg && typeof clientForOrgFn === 'function'
      ? clientForOrgFn(pinnedOrg)
      : fallbackClient);
  if (!orgClient) {
    throw new Error('API_CLIENT_UNAVAILABLE');
  }

  const trimmedProvider = providerName.trim().slice(0, 200);
  const trimmedRecipient = recipientName.trim().slice(0, 200);
  if (!trimmedProvider) {
    throw new Error('Provider name is required');
  }
  if (!trimmedRecipient) {
    throw new Error('Signer recipient name is required');
  }
  if (changeOrder.amountDelta === null) {
    throw new Error('Change order monetary delta is hidden or unavailable');
  }
  const trimmedEmail = recipientEmail?.trim().toLowerCase() ?? '';
  const validEmail = trimmedEmail && zValidEmail.safeParse(trimmedEmail).success ? trimmedEmail : null;
  // Never leak hidden email into PDF or signer record when direct link mode is chosen.
  const effectiveEmail = deliveryMode === 'email' ? validEmail : null;
  const legalClauses = legalNote ? parseClausesText(legalNote) : null;

  if (!attempt.sourceFileId) {
    const pdfBytes = buildChangeOrderAddendumPdfBytes({
      locale,
      code: changeOrder.code,
      addendumDate,
      projectName: project.name,
      providerName: trimmedProvider,
      recipientName: trimmedRecipient,
      recipientEmail: effectiveEmail,
      title: changeOrder.title,
      description: changeOrder.description ?? null,
      amountDelta: changeOrder.amountDelta,
      currency: changeOrder.currency ?? projectCurrency,
      currentBudgetAmount,
      hoursDeltaMinutes: changeOrder.hoursDeltaMinutes ?? 0,
      currentBudgetHours,
      scheduleDeltaDays: changeOrder.scheduleDeltaDays ?? 0,
      currentTargetOn: project.targetOn ?? null,
      legalClauses,
    });
    const filename = buildChangeOrderAddendumFilename(changeOrder.code, addendumDate, changeOrder.id);
    const pdfBuffer = pdfBytes.buffer.slice(
      pdfBytes.byteOffset,
      pdfBytes.byteOffset + pdfBytes.byteLength,
    ) as ArrayBuffer;
    const pdfFile = new File([pdfBuffer], filename, { type: 'application/pdf' });
    const uploaded = await uploadPdf(pdfFile, pinnedOrg ?? undefined);
    assertSameOrgAndEpoch(pinnedOrg, originEpoch);
    attempt.sourceFileId = uploaded.fileId;
  }

  let attemptedMutation = false;
  try {
    if (!attempt.envelopeId) {
      assertSameOrgAndEpoch(pinnedOrg, originEpoch);
      attemptedMutation = true;
      const created = await orgClient.sign.envelope.create({
        title: envelopeTitle.trim().slice(0, 300),
        sourceKind: 'project_acceptance',
        sourceId: project.id,
        sourceFileId: attempt.sourceFileId,
        idempotencyKey: attempt.envelopeCreateKey,
      });
      attempt.envelopeId = created.envelopeId;
    }

    if (!attempt.signerAdded) {
      assertSameOrgAndEpoch(pinnedOrg, originEpoch);
      attemptedMutation = true;
      await orgClient.sign.signer.add({
        envelopeId: attempt.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: signerRoleLabel,
        name: trimmedRecipient,
        ...(effectiveEmail ? { email: effectiveEmail } : {}),
        deliveryMode,
        requireEmailOtp: false,
        idempotencyKey: attempt.signerAddKey,
      });
      attempt.signerAdded = true;
    }

    if (!attempt.linked && attempt.envelopeId) {
      assertSameOrgAndEpoch(pinnedOrg, originEpoch);
      if (!orgClient.projects?.changeOrders) {
        throw new Error('API_CLIENT_UNAVAILABLE');
      }
      attemptedMutation = true;
      await orgClient.projects.changeOrders.linkEsign({
        projectId: project.id,
        changeOrderId: changeOrder.id,
        envelopeId: attempt.envelopeId,
        markSent,
        idempotencyKey: attempt.linkKey,
      });
      attempt.linked = true;
    }
  } finally {
    if (attemptedMutation && isSameOrgAndEpoch(pinnedOrg, originEpoch)) {
      try {
        await apiModule.queryClient.invalidateQueries({ queryKey: apiModule.orpc.projects.changeOrders.key() });
        await apiModule.queryClient.invalidateQueries({ queryKey: apiModule.orpc.sign.envelope.by_source.key() });
        await apiModule.queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
      } catch {
        // Best-effort cache invalidation: never replace the original handoff error or skip onLinked.
      }
      if (attempt.envelopeId && attempt.linked) {
        onLinked?.(attempt.envelopeId);
      }
    }
  }

  assertSameOrgAndEpoch(pinnedOrg, originEpoch);
  const envelopeId = attempt.envelopeId;
  if (!envelopeId) {
    throw new Error('ENVELOPE_CREATE_FAILED');
  }
  if (slug && !skipNavigate) {
    await navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: envelopeId } });
  }
  return envelopeId;
}

export interface ProjectChangeOrderEsignDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  project: ProjectEsignProjectSource;
  changeOrder: ProjectChangeOrderItem;
  projectCurrency: ProjectBudgetCurrency;
  currentBudgetAmount?: string | null | undefined;
  currentBudgetHours?: string | null | undefined;
  providerDefaultName?: string | null | undefined;
  vySlot?: ReactNode | undefined;
  onLinked?: ((envelopeId: string) => void) | undefined;
  skipNavigate?: boolean | undefined;
}

export function ProjectChangeOrderEsignDialog({
  open,
  onOpenChange,
  slug,
  project,
  changeOrder,
  projectCurrency,
  currentBudgetAmount = null,
  currentBudgetHours = null,
  providerDefaultName = '',
  vySlot,
  onLinked,
  skipNavigate = false,
}: ProjectChangeOrderEsignDialogProps) {
  const t = useTranslations('projects.changeOrders.esign.dialog');
  const tFields = useTranslations('projects.changeOrders.fields');
  const locale = useLocale() as Locale;
  const navigate = useNavigate();
  const baseId = useId();
  const pdfLocale = pdfLocaleOf(locale);

  const [providerName, setProviderName] = useState(providerDefaultName?.trim() || '');
  const [recipientName, setRecipientName] = useState('');
  const [deliveryMode, setDeliveryMode] = useState<SignDeliveryMode>('link');
  const [recipientEmail, setRecipientEmail] = useState('');
  const [addendumDate, setAddendumDate] = useState(() => vietnamToday());
  const [legalNote, setLegalNote] = useState('');
  const [markSent, setMarkSent] = useState(changeOrder.status === 'draft');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);
  const formRef = useRef<HTMLFormElement | null>(null);
  const attemptRef = useRef<ChangeOrderEsignHandoffAttempt | null>(null);
  const initialDefaultsRef = useRef({
    providerName: providerDefaultName?.trim() || '',
    recipientName: changeOrder.decidedByName ?? '',
    markSent: changeOrder.status === 'draft',
  });
  initialDefaultsRef.current = {
    providerName: providerDefaultName?.trim() || '',
    recipientName: changeOrder.decidedByName ?? '',
    markSent: changeOrder.status === 'draft',
  };

  useEffect(() => {
    if (!open) return;
    setProviderName(initialDefaultsRef.current.providerName);
    setRecipientName(initialDefaultsRef.current.recipientName);
    setDeliveryMode('link');
    setRecipientEmail('');
    setAddendumDate(vietnamToday());
    setLegalNote('');
    setMarkSent(initialDefaultsRef.current.markSent);
    setValidationError(null);
    setSubmitError(null);
    setSubmitting(false);
    attemptRef.current = null;
  }, [open, changeOrder.id]);

  const pdfLocked = Boolean(attemptRef.current?.sourceFileId || attemptRef.current?.envelopeId);
  const hasPartialEnvelope = Boolean(attemptRef.current?.envelopeId && !attemptRef.current?.linked);

  const validateFields = (formEl?: ParentNode | null): string | null => {
    if (!providerName.trim()) return t('providerRequiredError');
    if (!recipientName.trim()) return t('recipientRequiredError');
    if (deliveryMode === 'email') {
      const cleaned = recipientEmail.trim().toLowerCase();
      if (!cleaned || !zValidEmail.safeParse(cleaned).success) {
        return t('emailRequiredError');
      }
    }
    const targetForm = formEl ?? formRef.current;
    if (!addendumDate || !isCalendarDate(addendumDate) || (targetForm ? hasInvalidDate(targetForm) : false)) {
      return t('dateInvalidError');
    }
    return null;
  };

  const handlePreviewPdf = () => {
    if (changeOrder.amountDelta === null) {
      setSubmitError(new Error('Change order monetary delta is hidden or unavailable'));
      return;
    }
    const err = validateFields();
    if (err) {
      setValidationError(err);
      return;
    }
    setValidationError(null);
    const effectiveEmail =
      deliveryMode === 'email' ? recipientEmail.trim().toLowerCase() || null : null;
    const bytes = buildChangeOrderAddendumPdfBytes({
      locale: pdfLocale,
      code: changeOrder.code,
      addendumDate,
      projectName: project.name,
      providerName: providerName.trim(),
      recipientName: recipientName.trim(),
      recipientEmail: effectiveEmail,
      title: changeOrder.title,
      description: changeOrder.description ?? null,
      amountDelta: changeOrder.amountDelta,
      currency: changeOrder.currency ?? projectCurrency,
      currentBudgetAmount,
      hoursDeltaMinutes: changeOrder.hoursDeltaMinutes ?? 0,
      currentBudgetHours,
      scheduleDeltaDays: changeOrder.scheduleDeltaDays ?? 0,
      currentTargetOn: project.targetOn ?? null,
      legalClauses: parseClausesText(legalNote),
    });
    const filename = buildChangeOrderAddendumFilename(changeOrder.code, addendumDate, changeOrder.id);
    triggerPdfDownload(bytes, filename);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    const err = validateFields(event.currentTarget);
    if (err) {
      setValidationError(err);
      return;
    }
    setValidationError(null);
    setSubmitError(null);
    setSubmitting(true);
    const attempt = attemptRef.current ?? createChangeOrderEsignHandoffAttempt();
    attemptRef.current = attempt;

    try {
      await performChangeOrderEsignHandoff({
        slug,
        project,
        changeOrder,
        projectCurrency,
        currentBudgetAmount,
        currentBudgetHours,
        locale: pdfLocale,
        addendumDate,
        providerName,
        recipientName,
        deliveryMode,
        recipientEmail: deliveryMode === 'email' ? recipientEmail : null,
        legalNote,
        markSent,
        envelopeTitle: t('envelopeTitleTemplate', { code: changeOrder.code, title: changeOrder.title }),
        signerRoleLabel: t('signerRoleLabel'),
        navigate,
        attempt,
        onLinked,
        skipNavigate,
      });
      attemptRef.current = null;
      onOpenChange(false);
    } catch (error) {
      setSubmitError(error);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!submitting) onOpenChange(next); }}>
      <DialogContent className="max-w-lg" closeLabel={t('cancelBtn')} data-testid="change-order-esign-dialog">
        <DialogHeader>
          <DialogTitle>{t('title', { code: changeOrder.code })}</DialogTitle>
          <DialogDescription>{t('desc')}</DialogDescription>
        </DialogHeader>
        <form ref={formRef} noValidate onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div className="rounded-md border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">{changeOrder.code}: {changeOrder.title}</p>
            <div className="mt-1 flex flex-wrap gap-x-4 gap-y-1 tabular-nums">
              {changeOrder.amountDelta !== null && (
                <span>
                  {t('summaryAmount')}: {formatSignedAmountWithPlus(changeOrder.amountDelta, locale)} {changeOrder.currency ?? projectCurrency}
                </span>
              )}
              {changeOrder.hoursDeltaMinutes !== 0 && (
                <span>
                  {t('summaryHours')}: {tFields('hoursValue', { value: formatSignedHoursDelta(changeOrder.hoursDeltaMinutes, locale) })}
                </span>
              )}
              {changeOrder.scheduleDeltaDays !== 0 && (
                <span>
                  {t('summarySchedule')}: {tFields('daysValue', { value: formatSignedDaysDelta(changeOrder.scheduleDeltaDays) })}
                </span>
              )}
            </div>
          </div>

          {hasPartialEnvelope && (
            <Alert data-testid="change-order-esign-retry-notice">
              <AlertDescription>{t('retryNotice')}</AlertDescription>
            </Alert>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-provider`}>{t('providerLabel')}</Label>
              <Input
                id={`${baseId}-provider`}
                value={providerName}
                disabled={submitting || pdfLocked}
                maxLength={200}
                placeholder={t('providerPlaceholder')}
                onChange={(e) => setProviderName(e.target.value)}
                data-testid="co-esign-provider-input"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-date`}>{t('addendumDateLabel')}</Label>
              <DateInput
                id={`${baseId}-date`}
                value={addendumDate}
                disabled={submitting || pdfLocked}
                onChange={setAddendumDate}
                data-testid="co-esign-date-input"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-recipient`}>{t('recipientNameLabel')}</Label>
              <Input
                id={`${baseId}-recipient`}
                value={recipientName}
                disabled={submitting || pdfLocked}
                maxLength={200}
                placeholder={t('recipientNamePlaceholder')}
                onChange={(e) => setRecipientName(e.target.value)}
                data-testid="co-esign-recipient-input"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-delivery`}>{t('deliveryModeLabel')}</Label>
              <NativeSelect
                id={`${baseId}-delivery`}
                value={deliveryMode}
                disabled={submitting || pdfLocked}
                onChange={(e) => setDeliveryMode(e.target.value === 'email' ? 'email' : 'link')}
                data-testid="co-esign-delivery-select"
              >
                <NativeSelectOption value="link">{t('deliveryModeLink')}</NativeSelectOption>
                <NativeSelectOption value="email">{t('deliveryModeEmail')}</NativeSelectOption>
              </NativeSelect>
            </div>
          </div>

          {deliveryMode === 'email' && (
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-email`}>{t('recipientEmailLabel')}</Label>
              <Input
                id={`${baseId}-email`}
                type="email"
                value={recipientEmail}
                disabled={submitting || pdfLocked}
                maxLength={254}
                placeholder={t('recipientEmailPlaceholder')}
                onChange={(e) => setRecipientEmail(e.target.value)}
                data-testid="co-esign-email-input"
              />
            </div>
          )}

          {(vySlot !== undefined ||
            (project.visibility !== 'private' && project.status !== 'archived')) && (
            <div data-testid="co-esign-vy-slot">
              {vySlot !== undefined ? (
                vySlot
              ) : (
                <ProjectEsignVyBar
                  mode="addendum_clauses"
                  slug={slug}
                  projectId={project.id}
                  changeOrderId={changeOrder.id}
                  existingNotes={legalNote}
                  disabled={submitting || pdfLocked}
                  onInsertClauses={(text) => setLegalNote((prev) => mergeInsertedClausesNote(prev, text))}
                  testIdPrefix="co-esign-vy"
                />
              )}
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor={`${baseId}-legal`}>{t('legalNoteLabel')}</Label>
            <Textarea
              id={`${baseId}-legal`}
              rows={3}
              value={legalNote}
              disabled={submitting || pdfLocked}
              maxLength={2000}
              placeholder={t('legalNotePlaceholder')}
              onChange={(e) => setLegalNote(e.target.value)}
              data-testid="co-esign-legal-note-input"
            />
          </div>

          {changeOrder.status === 'draft' && (
            <label className="flex min-h-11 cursor-pointer items-center gap-2 text-xs text-foreground">
              <Checkbox
                checked={markSent}
                disabled={submitting || pdfLocked}
                onCheckedChange={(checked) => setMarkSent(checked === true)}
                data-testid="co-esign-mark-sent-checkbox"
              />
              <span>{t('markSentLabel')}</span>
            </label>
          )}

          {validationError && <ErrorText>{validationError}</ErrorText>}
          {submitError !== null && <ErrorText>{safeErrorMessage(submitError)}</ErrorText>}

          <DialogFooter className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11"
              disabled={submitting}
              onClick={handlePreviewPdf}
              data-testid="co-esign-preview-pdf-btn"
            >
              {t('previewPdfBtn')}
            </Button>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                disabled={submitting}
                onClick={() => onOpenChange(false)}
              >
                {t('cancelBtn')}
              </Button>
              <Button
                type="submit"
                size="sm"
                className="min-h-11"
                loading={submitting}
                disabled={submitting}
                data-testid="co-esign-submit-btn"
              >
                {submitting ? t('submittingBtn') : t('submitBtn')}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

// Strict client-safe projection from ProjectHandoverPack -> HandoverAcceptancePdfInput.
// Never reads internalMargin, labor cost, expenses, or internal retrospective notes.
export function mapHandoverPackToPdfInput(
  pack: ProjectHandoverPack,
  opts: {
    locale: ProjectEsignPdfLocale;
    handoverDate: string;
    providerName: string;
    recipientName: string;
    recipientEmail?: string | null | undefined;
    warrantyClauses?: readonly string[] | null | undefined;
  },
): HandoverAcceptancePdfInput {
  const snap = pack.snapshot;
  const retainer = snap.retainer?.configured
    ? {
        cycleLabel: snap.retainer.periodKey ?? null,
        monthlyHours: snap.retainer.hoursCap ?? snap.retainer.effectiveCapHours ?? null,
        usedHours: snap.retainer.usedBillableHours,
        carryoverHours: snap.retainer.carryInHours,
        rolloverHours: null,
      }
    : null;

  return {
    locale: opts.locale,
    kind: pack.kind,
    handoverDate: opts.handoverDate,
    projectName: snap.project.name,
    projectBillingMode: snap.project.billingMode ?? null,
    projectStartOn: snap.project.startOn ?? null,
    projectTargetOn: snap.project.targetOn ?? null,
    providerName: opts.providerName.trim().slice(0, 200),
    recipientName: opts.recipientName.trim().slice(0, 200),
    recipientEmail: opts.recipientEmail ?? null,
    hours: {
      totalLoggedHours: snap.hours.totalLoggedHours,
      billableHours: snap.hours.billableHours,
      budgetHours: snap.hours.budgetHours ?? null,
    },
    retainer,
    milestones: snap.milestones.map((ms) => ({
      name: ms.name,
      status: ms.status,
      targetOn: ms.dueOn ?? null,
      completedAt: ms.acceptedAt ?? null,
      acceptanceCertificateCode: ms.acceptanceCertificateCode ?? null,
    })),
    deliverables: snap.portal.deliverables.map((item) => ({
      title: item.title,
      status: item.taskStatus ?? null,
      approvalStatus: item.latestVerdict ?? null,
      approvedByName: null,
    })),
    clientSummaryMd: pack.clientSummaryMd,
    warrantyClauses: opts.warrantyClauses ?? null,
  };
}

export interface HandoverEsignHandoffAttempt {
  orgSlug?: string | null | undefined;
  sourceFileId?: string | undefined;
  envelopeCreateKey: string;
  envelopeId?: string | undefined;
  signerAddKey: string;
  signerAdded?: boolean | undefined;
  linkKey: string;
  linked?: boolean | undefined;
}

export function createHandoverEsignHandoffAttempt(): HandoverEsignHandoffAttempt {
  return {
    envelopeCreateKey: crypto.randomUUID(),
    signerAddKey: crypto.randomUUID(),
    linkKey: crypto.randomUUID(),
  };
}

export interface PerformHandoverEsignHandoffDeps {
  slug: string;
  project: ProjectEsignProjectSource;
  pack: ProjectHandoverPack;
  locale: ProjectEsignPdfLocale;
  handoverDate: string;
  providerName: string;
  recipientName: string;
  deliveryMode: SignDeliveryMode;
  recipientEmail?: string | null | undefined;
  warrantyNote?: string | null | undefined;
  envelopeTitle: string;
  signerRoleLabel: string;
  navigate: (opts: { to: '/$slug/sign/envelopes/$id'; params: { slug: string; id: string } }) => unknown;
  attempt?: HandoverEsignHandoffAttempt | undefined;
  uploadPdf?: ((file: File, orgSlug?: string | null) => Promise<{ fileId: string }>) | undefined;
  rpcClient?:
    | (Pick<typeof apiModule.client, 'sign'> & Partial<Pick<typeof apiModule.client, 'projects'>>)
    | undefined;
  onLinked?: ((envelopeId: string) => void) | undefined;
  skipNavigate?: boolean | undefined;
}

export async function performHandoverEsignHandoff({
  slug,
  project,
  pack,
  locale,
  handoverDate,
  providerName,
  recipientName,
  deliveryMode,
  recipientEmail,
  warrantyNote,
  envelopeTitle,
  signerRoleLabel,
  navigate,
  attempt: givenAttempt,
  uploadPdf = defaultUploadSignPdf,
  rpcClient,
  onLinked,
  skipNavigate = false,
}: PerformHandoverEsignHandoffDeps): Promise<string> {
  if (project.visibility === 'private') {
    throw new Error('Private projects cannot link eSign envelopes');
  }
  const pinnedOrg = slug || liveOrgSlug() || null;
  const originEpoch = currentCacheEpoch();
  assertSameOrgAndEpoch(pinnedOrg, originEpoch);

  const attempt = givenAttempt ?? createHandoverEsignHandoffAttempt();
  if (attempt.orgSlug && pinnedOrg && attempt.orgSlug !== pinnedOrg) {
    throw new Error('Organization context changed while preparing eSign envelope');
  }
  attempt.orgSlug ??= pinnedOrg;

  const clientForOrgFn = readApiBinding('clientForOrg');
  const fallbackClient = readApiBinding('client');
  const orgClient =
    rpcClient ??
    (pinnedOrg && typeof clientForOrgFn === 'function'
      ? clientForOrgFn(pinnedOrg)
      : fallbackClient);
  if (!orgClient) {
    throw new Error('API_CLIENT_UNAVAILABLE');
  }

  const trimmedProvider = providerName.trim().slice(0, 200);
  const trimmedRecipient = recipientName.trim().slice(0, 200);
  if (!trimmedProvider) {
    throw new Error('Provider name is required');
  }
  if (!trimmedRecipient) {
    throw new Error('Signer recipient name is required');
  }
  const trimmedEmail = recipientEmail?.trim().toLowerCase() ?? '';
  const validEmail = trimmedEmail && zValidEmail.safeParse(trimmedEmail).success ? trimmedEmail : null;
  // Never leak hidden email into PDF or signer record when direct link mode is chosen.
  const effectiveEmail = deliveryMode === 'email' ? validEmail : null;
  const warrantyClauses = warrantyNote ? parseClausesText(warrantyNote) : null;

  if (!attempt.sourceFileId) {
    const pdfInput = mapHandoverPackToPdfInput(pack, {
      locale,
      handoverDate,
      providerName: trimmedProvider,
      recipientName: trimmedRecipient,
      recipientEmail: effectiveEmail,
      warrantyClauses,
    });
    const pdfBytes = buildHandoverAcceptancePdfBytes(pdfInput);
    const filename = buildHandoverAcceptanceFilename(pack.kind, handoverDate, pack.id);
    const pdfBuffer = pdfBytes.buffer.slice(
      pdfBytes.byteOffset,
      pdfBytes.byteOffset + pdfBytes.byteLength,
    ) as ArrayBuffer;
    const pdfFile = new File([pdfBuffer], filename, { type: 'application/pdf' });
    const uploaded = await uploadPdf(pdfFile, pinnedOrg ?? undefined);
    assertSameOrgAndEpoch(pinnedOrg, originEpoch);
    attempt.sourceFileId = uploaded.fileId;
  }

  let attemptedMutation = false;
  try {
    if (!attempt.envelopeId) {
      assertSameOrgAndEpoch(pinnedOrg, originEpoch);
      attemptedMutation = true;
      const created = await orgClient.sign.envelope.create({
        title: envelopeTitle.trim().slice(0, 300),
        sourceKind: 'project_acceptance',
        sourceId: project.id,
        sourceFileId: attempt.sourceFileId,
        idempotencyKey: attempt.envelopeCreateKey,
      });
      attempt.envelopeId = created.envelopeId;
    }

    if (!attempt.signerAdded) {
      assertSameOrgAndEpoch(pinnedOrg, originEpoch);
      attemptedMutation = true;
      await orgClient.sign.signer.add({
        envelopeId: attempt.envelopeId,
        routingOrder: 1,
        signerRole: 'signer',
        roleLabel: signerRoleLabel,
        name: trimmedRecipient,
        ...(effectiveEmail ? { email: effectiveEmail } : {}),
        deliveryMode,
        requireEmailOtp: false,
        idempotencyKey: attempt.signerAddKey,
      });
      attempt.signerAdded = true;
    }

    if (!attempt.linked && attempt.envelopeId) {
      assertSameOrgAndEpoch(pinnedOrg, originEpoch);
      if (!orgClient.projects?.handoverPack) {
        throw new Error('API_CLIENT_UNAVAILABLE');
      }
      attemptedMutation = true;
      await orgClient.projects.handoverPack.linkEsign({
        projectId: project.id,
        packId: pack.id,
        envelopeId: attempt.envelopeId,
        idempotencyKey: attempt.linkKey,
      });
      attempt.linked = true;
    }
  } finally {
    if (attemptedMutation && isSameOrgAndEpoch(pinnedOrg, originEpoch)) {
      try {
        await apiModule.queryClient.invalidateQueries({ queryKey: apiModule.orpc.projects.handoverPack.key() });
        await apiModule.queryClient.invalidateQueries({ queryKey: apiModule.orpc.sign.envelope.by_source.key() });
        await apiModule.queryClient.invalidateQueries({ queryKey: ['sign', 'envelopes'] });
      } catch {
        // Best-effort cache invalidation: never replace the original handoff error or skip onLinked.
      }
      if (attempt.envelopeId && attempt.linked) {
        onLinked?.(attempt.envelopeId);
      }
    }
  }

  assertSameOrgAndEpoch(pinnedOrg, originEpoch);
  const envelopeId = attempt.envelopeId;
  if (!envelopeId) {
    throw new Error('ENVELOPE_CREATE_FAILED');
  }
  if (slug && !skipNavigate) {
    await navigate({ to: '/$slug/sign/envelopes/$id', params: { slug, id: envelopeId } });
  }
  return envelopeId;
}

export interface ProjectHandoverEsignDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  slug: string;
  project: ProjectEsignProjectSource;
  pack: ProjectHandoverPack;
  providerDefaultName?: string | null | undefined;
  vySlot?: ReactNode | undefined;
  onLinked?: ((envelopeId: string) => void) | undefined;
  skipNavigate?: boolean | undefined;
}

export function ProjectHandoverEsignDialog({
  open,
  onOpenChange,
  slug,
  project,
  pack,
  providerDefaultName = '',
  vySlot,
  onLinked,
  skipNavigate = false,
}: ProjectHandoverEsignDialogProps) {
  const t = useTranslations('projects.handoverPack.esign.dialog');
  const locale = useLocale();
  const navigate = useNavigate();
  const baseId = useId();
  const pdfLocale = pdfLocaleOf(locale);

  const [providerName, setProviderName] = useState(providerDefaultName?.trim() || '');
  const [recipientName, setRecipientName] = useState('');
  const [deliveryMode, setDeliveryMode] = useState<SignDeliveryMode>('link');
  const [recipientEmail, setRecipientEmail] = useState('');
  const [handoverDate, setHandoverDate] = useState(() => vietnamToday());
  const [warrantyNote, setWarrantyNote] = useState('');
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<unknown>(null);
  const [submitting, setSubmitting] = useState(false);
  const formRef = useRef<HTMLFormElement | null>(null);
  const attemptRef = useRef<HandoverEsignHandoffAttempt | null>(null);
  const initialProviderRef = useRef(providerDefaultName?.trim() || '');
  initialProviderRef.current = providerDefaultName?.trim() || '';

  useEffect(() => {
    if (!open) return;
    setProviderName(initialProviderRef.current);
    setRecipientName('');
    setDeliveryMode('link');
    setRecipientEmail('');
    setHandoverDate(vietnamToday());
    setWarrantyNote('');
    setValidationError(null);
    setSubmitError(null);
    setSubmitting(false);
    attemptRef.current = null;
  }, [open, pack.id]);

  const pdfLocked = Boolean(attemptRef.current?.sourceFileId || attemptRef.current?.envelopeId);
  const hasPartialEnvelope = Boolean(attemptRef.current?.envelopeId && !attemptRef.current?.linked);

  const snapshotMeta = useMemo(
    () =>
      t('snapshotMeta', {
        milestones: pack.snapshot.milestones.length,
        deliverables: pack.snapshot.portal.deliverables.length,
      }),
    [pack.snapshot.milestones.length, pack.snapshot.portal.deliverables.length, t],
  );

  const validateFields = (formEl?: ParentNode | null): string | null => {
    if (!providerName.trim()) return t('providerRequiredError');
    if (!recipientName.trim()) return t('recipientRequiredError');
    if (deliveryMode === 'email') {
      const cleaned = recipientEmail.trim().toLowerCase();
      if (!cleaned || !zValidEmail.safeParse(cleaned).success) {
        return t('emailRequiredError');
      }
    }
    const targetForm = formEl ?? formRef.current;
    if (!handoverDate || !isCalendarDate(handoverDate) || (targetForm ? hasInvalidDate(targetForm) : false)) {
      return t('dateInvalidError');
    }
    return null;
  };

  const handlePreviewPdf = () => {
    const err = validateFields();
    if (err) {
      setValidationError(err);
      return;
    }
    setValidationError(null);
    const effectiveEmail =
      deliveryMode === 'email' ? recipientEmail.trim().toLowerCase() || null : null;
    const pdfInput = mapHandoverPackToPdfInput(pack, {
      locale: pdfLocale,
      handoverDate,
      providerName,
      recipientName,
      recipientEmail: effectiveEmail,
      warrantyClauses: parseClausesText(warrantyNote),
    });
    const bytes = buildHandoverAcceptancePdfBytes(pdfInput);
    const filename = buildHandoverAcceptanceFilename(pack.kind, handoverDate, pack.id);
    triggerPdfDownload(bytes, filename);
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (submitting) return;
    const err = validateFields(event.currentTarget);
    if (err) {
      setValidationError(err);
      return;
    }
    setValidationError(null);
    setSubmitError(null);
    setSubmitting(true);
    const attempt = attemptRef.current ?? createHandoverEsignHandoffAttempt();
    attemptRef.current = attempt;

    try {
      await performHandoverEsignHandoff({
        slug,
        project,
        pack,
        locale: pdfLocale,
        handoverDate,
        providerName,
        recipientName,
        deliveryMode,
        recipientEmail: deliveryMode === 'email' ? recipientEmail : null,
        warrantyNote,
        envelopeTitle: t('envelopeTitleTemplate', { project: project.name }),
        signerRoleLabel: t('signerRoleLabel'),
        navigate,
        attempt,
        onLinked,
        skipNavigate,
      });
      attemptRef.current = null;
      onOpenChange(false);
    } catch (error) {
      setSubmitError(error);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!submitting) onOpenChange(next); }}>
      <DialogContent className="max-w-lg" closeLabel={t('cancelBtn')} data-testid="handover-esign-dialog">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('desc')}</DialogDescription>
        </DialogHeader>
        <form ref={formRef} noValidate onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div className="rounded-md border border-border bg-muted/30 p-3 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">{project.name}</p>
            <p className="mt-1 tabular-nums">{snapshotMeta}</p>
          </div>

          {hasPartialEnvelope && (
            <Alert data-testid="handover-esign-retry-notice">
              <AlertDescription>{t('retryNotice')}</AlertDescription>
            </Alert>
          )}

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-provider`}>{t('providerLabel')}</Label>
              <Input
                id={`${baseId}-provider`}
                value={providerName}
                disabled={submitting || pdfLocked}
                maxLength={200}
                placeholder={t('providerPlaceholder')}
                onChange={(e) => setProviderName(e.target.value)}
                data-testid="handover-esign-provider-input"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-date`}>{t('handoverDateLabel')}</Label>
              <DateInput
                id={`${baseId}-date`}
                value={handoverDate}
                disabled={submitting || pdfLocked}
                onChange={setHandoverDate}
                data-testid="handover-esign-date-input"
              />
            </div>
          </div>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-recipient`}>{t('recipientNameLabel')}</Label>
              <Input
                id={`${baseId}-recipient`}
                value={recipientName}
                disabled={submitting || pdfLocked}
                maxLength={200}
                placeholder={t('recipientNamePlaceholder')}
                onChange={(e) => setRecipientName(e.target.value)}
                data-testid="handover-esign-recipient-input"
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-delivery`}>{t('deliveryModeLabel')}</Label>
              <NativeSelect
                id={`${baseId}-delivery`}
                value={deliveryMode}
                disabled={submitting || pdfLocked}
                onChange={(e) => setDeliveryMode(e.target.value === 'email' ? 'email' : 'link')}
                data-testid="handover-esign-delivery-select"
              >
                <NativeSelectOption value="link">{t('deliveryModeLink')}</NativeSelectOption>
                <NativeSelectOption value="email">{t('deliveryModeEmail')}</NativeSelectOption>
              </NativeSelect>
            </div>
          </div>

          {deliveryMode === 'email' && (
            <div className="space-y-1">
              <Label htmlFor={`${baseId}-email`}>{t('recipientEmailLabel')}</Label>
              <Input
                id={`${baseId}-email`}
                type="email"
                value={recipientEmail}
                disabled={submitting || pdfLocked}
                maxLength={254}
                placeholder={t('recipientEmailPlaceholder')}
                onChange={(e) => setRecipientEmail(e.target.value)}
                data-testid="handover-esign-email-input"
              />
            </div>
          )}

          {(vySlot !== undefined ||
            (project.visibility !== 'private' && project.status !== 'archived')) && (
            <div data-testid="handover-esign-vy-slot">
              {vySlot !== undefined ? (
                vySlot
              ) : (
                <ProjectEsignVyBar
                  mode="handover_clauses"
                  slug={slug}
                  projectId={project.id}
                  packId={pack.id}
                  existingNotes={warrantyNote}
                  disabled={submitting || pdfLocked}
                  onInsertClauses={(text) => setWarrantyNote((prev) => mergeInsertedClausesNote(prev, text))}
                  testIdPrefix="handover-esign-vy"
                />
              )}
            </div>
          )}

          <div className="space-y-1">
            <Label htmlFor={`${baseId}-warranty`}>{t('warrantyNoteLabel')}</Label>
            <Textarea
              id={`${baseId}-warranty`}
              rows={3}
              value={warrantyNote}
              disabled={submitting || pdfLocked}
              maxLength={2000}
              placeholder={t('warrantyNotePlaceholder')}
              onChange={(e) => setWarrantyNote(e.target.value)}
              data-testid="handover-esign-warranty-note-input"
            />
          </div>

          {validationError && <ErrorText>{validationError}</ErrorText>}
          {submitError !== null && <ErrorText>{safeErrorMessage(submitError)}</ErrorText>}

          <DialogFooter className="flex flex-wrap items-center justify-between gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11"
              disabled={submitting}
              onClick={handlePreviewPdf}
              data-testid="handover-esign-preview-pdf-btn"
            >
              {t('previewPdfBtn')}
            </Button>
            <div className="flex items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="min-h-11"
                disabled={submitting}
                onClick={() => onOpenChange(false)}
              >
                {t('cancelBtn')}
              </Button>
              <Button
                type="submit"
                size="sm"
                className="min-h-11"
                loading={submitting}
                disabled={submitting}
                data-testid="handover-esign-submit-btn"
              >
                {submitting ? t('submittingBtn') : t('submitBtn')}
              </Button>
            </div>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
