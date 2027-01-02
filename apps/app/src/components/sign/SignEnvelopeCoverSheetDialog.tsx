// SPDX-License-Identifier: AGPL-3.0-only
// Printable 1-page A4 Envelope Filing Cover Sheet dialog for Vietnam OPC/SME accounting binders
// (Wave 42B, Slice 128). Uses pure offline SVG QR via safeQrSvgPath, @ludy/ui primitives,
// usePrintInLight() for crisp paper output, and zero LLM calls (100% AI-off parity).
import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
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
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import {
  formatActingDelegateBaseTitle,
  formatActingDelegateMemoSummary,
} from '../../features/sign/acting-delegate.ts';
import {
  buildEnvelopeCoverSheet,
  type CoverSheetDepositLike,
  type CoverSheetDocumentLike,
  type CoverSheetEnvelopeLike,
  type CoverSheetFieldLike,
  type CoverSheetLocale,
  type CoverSheetMoneyOverride,
  type CoverSheetSignerLike,
} from '../../features/sign/envelope-cover-sheet.ts';
import { usePrintInLight } from '../../lib/print.ts';
import { safeQrSvgPath } from '../../lib/qr-svg.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import { toast } from '../../lib/toast.ts';
import { canNativeShare, shareOrCopy } from '../../lib/web-share.ts';

function ShareIcon() {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="size-4 shrink-0"
    >
      <circle cx="18" cy="5" r="3" />
      <circle cx="6" cy="12" r="3" />
      <circle cx="18" cy="19" r="3" />
      <path d="m8.59 13.51 6.83 3.98" />
      <path d="m15.41 6.51-6.82 3.98" />
    </svg>
  );
}

const COVER_SHEET_QR_QUIET_ZONE = 4;

const KNOWN_ENVELOPE_STATUSES = [
  'draft',
  'sent',
  'in_progress',
  'completed',
  'declined',
  'voided',
  'expired',
] as const;
type KnownEnvelopeStatus = (typeof KNOWN_ENVELOPE_STATUSES)[number];
const KNOWN_ENVELOPE_STATUS_SET: ReadonlySet<string> = new Set(KNOWN_ENVELOPE_STATUSES);

const KNOWN_SEAL_STATUSES = ['pending', 'sealed', 'failed'] as const;
type KnownSealStatus = (typeof KNOWN_SEAL_STATUSES)[number];
const KNOWN_SEAL_STATUS_SET: ReadonlySet<string> = new Set(KNOWN_SEAL_STATUSES);

const KNOWN_SIGNER_STATUSES = [
  'waiting',
  'pending',
  'viewed',
  'signed',
  'declined',
  'voided',
  'expired',
] as const;
type KnownSignerStatus = (typeof KNOWN_SIGNER_STATUSES)[number];
const KNOWN_SIGNER_STATUS_SET: ReadonlySet<string> = new Set(KNOWN_SIGNER_STATUSES);

function isKnownEnvelopeStatus(status: string): status is KnownEnvelopeStatus {
  return KNOWN_ENVELOPE_STATUS_SET.has(status);
}

function isKnownSealStatus(status: string): status is KnownSealStatus {
  return KNOWN_SEAL_STATUS_SET.has(status);
}

function isKnownSignerStatus(status: string): status is KnownSignerStatus {
  return KNOWN_SIGNER_STATUS_SET.has(status);
}

export interface SignEnvelopeCoverSheetDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly envelope: CoverSheetEnvelopeLike;
  readonly signers: readonly CoverSheetSignerLike[];
  readonly documents?: readonly CoverSheetDocumentLike[] | null | undefined;
  readonly fields?: readonly CoverSheetFieldLike[] | null | undefined;
  readonly deposit?: CoverSheetDepositLike | null | undefined;
  readonly contractValue?: CoverSheetMoneyOverride | null | undefined;
  readonly orgName?: string | null | undefined;
  readonly origin?: string | null | undefined;
  readonly generatedAtIso?: string | null | undefined;
  readonly triggerRef?: RefObject<HTMLElement | null> | undefined;
  readonly onPrint?: (() => void) | undefined;
}

function statusBadgeVariant(status: string): 'success' | 'warning' | 'destructive' | 'outline' {
  if (status === 'completed' || status === 'signed') return 'success';
  if (status === 'declined' || status === 'voided' || status === 'expired') return 'destructive';
  if (status === 'sent' || status === 'in_progress' || status === 'viewed') return 'warning';
  return 'outline';
}

function SignEnvelopeCoverSheetDialogBody({
  onOpenChange,
  envelope,
  signers,
  documents,
  fields,
  deposit,
  contractValue,
  orgName,
  origin,
  generatedAtIso,
  triggerRef,
  onPrint,
}: Omit<SignEnvelopeCoverSheetDialogProps, 'open'>) {
  const tSign = useTranslations('sign');
  const t = useTranslations('sign.coverSheet');
  const common = useTranslations('common');
  const rawLocale = useLocale();
  const locale: CoverSheetLocale = rawLocale === 'en' ? 'en' : 'vi';
  usePrintInLight();

  const [copiedVerifyLink, setCopiedVerifyLink] = useState(false);
  const [sharing, setSharing] = useState(false);
  const mountedRef = useRef(true);
  const sharingRef = useRef(false);
  const shareSeqRef = useRef(0);

  const model = useMemo(
    () =>
      buildEnvelopeCoverSheet({
        envelope,
        signers,
        documents,
        fields,
        deposit,
        contractValue,
        orgName,
        origin,
        locale,
        generatedAtIso,
      }),
    [envelope, signers, documents, fields, deposit, contractValue, orgName, origin, locale, generatedAtIso],
  );

  const targetUrl = model.verifyQrUrl ?? model.verifyPath;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      shareSeqRef.current += 1;
      sharingRef.current = false;
    };
  }, []);

  useEffect(() => {
    shareSeqRef.current += 1;
    sharingRef.current = false;
    setCopiedVerifyLink(false);
    setSharing(false);
  }, [envelope.id, model.documentSha256, targetUrl]);

  const qr = useMemo(() => {
    if (!model.verifyQrUrl) return null;
    const res = safeQrSvgPath(model.verifyQrUrl, COVER_SHEET_QR_QUIET_ZONE);
    return res.ok ? res : null;
  }, [model.verifyQrUrl]);

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen && triggerRef?.current?.isConnected) {
      const target = triggerRef.current;
      window.setTimeout(() => {
        if (target.isConnected) target.focus();
      }, 0);
    }
  };

  const handlePrint = () => {
    if (onPrint) {
      onPrint();
      return;
    }
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  };

  const sharePayload = targetUrl ? { title: model.title, url: targetUrl } : undefined;
  const showNativeShare = sharePayload !== undefined && canNativeShare(sharePayload);

  const handleCopyVerifyLink = async () => {
    if (!targetUrl) return;
    if (await copyTextToClipboard(targetUrl)) {
      if (!mountedRef.current) return;
      setCopiedVerifyLink(true);
      toast(t('verifyLinkCopiedToast'), 'success');
    }
  };

  const handleShareVerifyLink = async () => {
    if (!sharePayload || sharingRef.current) return;
    sharingRef.current = true;
    setSharing(true);
    const seq = ++shareSeqRef.current;
    try {
      const result = await shareOrCopy(sharePayload).catch(() => ({ ok: false as const, outcome: 'failed' as const }));
      if (!mountedRef.current || shareSeqRef.current !== seq) return;
      if (result.outcome === 'shared') {
        setCopiedVerifyLink(false);
        toast(t('verifyLinkSharedToast'), 'success');
      } else if (result.outcome === 'copied') {
        setCopiedVerifyLink(true);
        toast(t('verifyLinkCopiedToast'), 'success');
      } else if (result.outcome === 'failed' || result.outcome === 'invalid') {
        toast(t('verifyLinkShareFailedToast'), 'error');
      }
    } finally {
      if (shareSeqRef.current === seq) {
        sharingRef.current = false;
        if (mountedRef.current) {
          setSharing(false);
        }
      }
    }
  };

  const envelopeStatusLabel = isKnownEnvelopeStatus(model.status)
    ? tSign(`statuses.${model.status}`)
    : model.status;

  const sealStatusLabel =
    model.sealStatus && isKnownSealStatus(model.sealStatus)
      ? tSign(`sealStatuses.${model.sealStatus}`)
      : null;

  const routingModeLabel =
    model.routingMode === 'sequential'
      ? tSign('routing.sequential')
      : model.routingMode === 'parallel'
        ? tSign('routing.parallel')
        : null;

  return (
    <Dialog open={true} onOpenChange={handleOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        finalFocus={triggerRef}
        className="max-h-[92dvh] overflow-y-auto sm:max-w-3xl print:static print:max-h-none print:max-w-none print:translate-x-0 print:translate-y-0 print:overflow-visible print:border-0 print:p-0 print:shadow-none print:ring-0"
        data-testid="sign-cover-sheet-dialog"
      >
        <DialogHeader className="print:hidden">
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogDescription')}</DialogDescription>
        </DialogHeader>

        <article
          aria-label={t('sheetAriaLabel', { title: model.title })}
          data-testid="sign-cover-sheet-article"
          className="sign-cover-sheet mx-auto w-full max-w-[210mm] space-y-4 rounded-xl border border-border bg-card p-5 text-foreground shadow-xs print:mx-0 print:max-w-none print:space-y-3 print:rounded-none print:border-0 print:bg-background print:p-0 print:shadow-none"
        >
          {/* Sheet header */}
          <header className="space-y-2 border-b-2 border-border pb-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <p className="text-xs font-semibold text-muted-foreground">
                  {t('sheetKicker')}
                </p>
                {model.orgName ? (
                  <p
                    className="text-xs font-medium text-foreground [overflow-wrap:anywhere]"
                    data-testid="sign-cover-sheet-org"
                  >
                    {model.orgName}
                  </p>
                ) : null}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge
                  variant={statusBadgeVariant(model.status)}
                  data-testid="sign-cover-sheet-status-badge"
                >
                  {envelopeStatusLabel}
                </Badge>
                {sealStatusLabel ? (
                  <Badge variant="outline" data-testid="sign-cover-sheet-seal-badge">
                    {sealStatusLabel}
                  </Badge>
                ) : null}
                {model.isConfidential ? (
                  <Badge variant="warning" data-testid="sign-cover-sheet-confidential-badge">
                    {t('confidentialBadge')}
                  </Badge>
                ) : null}
                {model.actingDelegateCount > 0 ? (
                  <Badge variant="warning" data-testid="sign-cover-sheet-acting-delegate-badge">
                    {t('actingDelegateBadge')}
                  </Badge>
                ) : null}
              </div>
            </div>

            <h2
              className="text-lg font-bold leading-snug tracking-tight text-foreground [overflow-wrap:anywhere]"
              data-testid="sign-cover-sheet-title"
            >
              {model.title}
            </h2>

            {model.isConfidential ? (
              <p
                className="text-xs text-muted-foreground"
                data-testid="sign-cover-sheet-confidential-note"
              >
                {t('confidentialNotice')}
              </p>
            ) : null}
          </header>

          {/* Core filing metadata */}
          <section aria-label={t('metaSectionTitle')} className="space-y-2">
            <h3 className="text-xs font-semibold text-muted-foreground">
              {t('metaSectionTitle')}
            </h3>
            <dl
              className="grid grid-cols-1 gap-2.5 rounded-lg border border-border bg-muted/20 p-3 text-xs sm:grid-cols-2 lg:grid-cols-3 print:grid-cols-3 print:gap-2 print:bg-transparent print:p-2.5"
              data-testid="sign-cover-sheet-meta"
            >
              <div className="space-y-0.5">
                <dt className="text-muted-foreground">{t('labelCertificateCode')}</dt>
                <dd
                  className="font-mono font-semibold text-foreground [overflow-wrap:anywhere]"
                  data-testid="sign-cover-sheet-cert-code"
                >
                  {model.certificateCode ?? t('notAvailable')}
                </dd>
              </div>

              <div className="space-y-0.5">
                <dt className="text-muted-foreground">{t('labelEnvelopeId')}</dt>
                <dd className="font-mono text-foreground [overflow-wrap:anywhere]">
                  {model.envelopeId}
                </dd>
              </div>

              <div className="space-y-0.5">
                <dt className="text-muted-foreground">{t('labelSigningProgress')}</dt>
                <dd
                  className="font-medium text-foreground tabular-nums"
                  data-testid="sign-cover-sheet-progress"
                >
                  {model.signerCounts.totalApprovers > 0 && model.signerCounts.totalSigners > 0
                    ? t('progressCombinedSummary', {
                        signed: String(model.signerCounts.signedSigners),
                        total: String(model.signerCounts.totalSigners),
                        approved: String(model.signerCounts.approvedApprovers),
                        approvers: String(model.signerCounts.totalApprovers),
                      })
                    : model.signerCounts.totalApprovers > 0
                      ? t('progressApproversSummary', {
                          approved: String(model.signerCounts.approvedApprovers),
                          approvers: String(model.signerCounts.totalApprovers),
                        })
                      : t('progressSummary', {
                          signed: String(model.signerCounts.signedSigners),
                          total: String(model.signerCounts.totalSigners),
                        })}
                </dd>
              </div>

              {model.timestamps.createdAt ? (
                <div className="space-y-0.5">
                  <dt className="text-muted-foreground">{t('labelCreatedAt')}</dt>
                  <dd className="font-medium text-foreground tabular-nums">
                    {model.timestamps.createdAt} (GMT+7)
                  </dd>
                </div>
              ) : null}

              {model.timestamps.sentAt ? (
                <div className="space-y-0.5">
                  <dt className="text-muted-foreground">{t('labelSentAt')}</dt>
                  <dd className="font-medium text-foreground tabular-nums">
                    {model.timestamps.sentAt} (GMT+7)
                  </dd>
                </div>
              ) : null}

              {model.timestamps.completedAt ? (
                <div className="space-y-0.5">
                  <dt className="text-muted-foreground">{t('labelCompletedAt')}</dt>
                  <dd
                    className="font-semibold text-foreground tabular-nums"
                    data-testid="sign-cover-sheet-completed-at"
                  >
                    {model.timestamps.completedAt} (GMT+7)
                  </dd>
                </div>
              ) : null}

              {model.pageCount !== null ? (
                <div className="space-y-0.5">
                  <dt className="text-muted-foreground">{t('labelPageCount')}</dt>
                  <dd className="font-medium text-foreground tabular-nums">
                    {tSign('pagesCount', { count: String(model.pageCount) })}
                  </dd>
                </div>
              ) : null}

              {routingModeLabel ? (
                <div className="space-y-0.5">
                  <dt className="text-muted-foreground">{t('labelRoutingMode')}</dt>
                  <dd className="font-medium text-foreground">{routingModeLabel}</dd>
                </div>
              ) : null}

              {model.timestamps.expiresAt && model.status !== 'completed' ? (
                <div className="space-y-0.5">
                  <dt className="text-muted-foreground">{t('labelExpiresAt')}</dt>
                  <dd className="font-medium text-foreground tabular-nums">
                    {model.timestamps.expiresAt} (GMT+7)
                  </dd>
                </div>
              ) : null}
            </dl>
          </section>

          {/* Optional commercial value & deposit block (strictly omitted for confidential hr_contract / meeting_minutes) */}
          {model.financials ? (
            <section
              aria-label={t('financialsSectionTitle')}
              className="space-y-2"
              data-testid="sign-cover-sheet-financials"
            >
              <h3 className="text-xs font-semibold text-muted-foreground">
                {t('financialsSectionTitle')}
              </h3>
              <dl className="grid grid-cols-1 gap-2.5 rounded-lg border border-border bg-muted/20 p-3 text-xs sm:grid-cols-2 print:grid-cols-2 print:bg-transparent print:p-2.5">
                {model.financials.contractValueFormatted ? (
                  <div className="space-y-0.5">
                    <dt className="text-muted-foreground">{t('labelContractValue')}</dt>
                    <dd
                      className="text-sm font-bold text-foreground tabular-nums"
                      data-testid="sign-cover-sheet-contract-value"
                    >
                      {model.financials.contractValueFormatted}
                    </dd>
                  </div>
                ) : null}

                {model.financials.depositAmountFormatted || model.financials.depositPercent !== null ? (
                  <div className="space-y-0.5">
                    <dt className="text-muted-foreground">{t('labelDeposit')}</dt>
                    <dd
                      className="flex flex-wrap items-center gap-1.5 text-sm font-bold text-foreground tabular-nums"
                      data-testid="sign-cover-sheet-deposit-value"
                    >
                      <span>
                        {model.financials.depositAmountFormatted ??
                          t('depositPercentOnly', {
                            percent: String(model.financials.depositPercent ?? 0),
                          })}
                      </span>
                      {model.financials.depositAmountFormatted &&
                      model.financials.depositPercent !== null ? (
                        <span className="text-xs font-normal text-muted-foreground">
                          ({t('depositPercentTag', { percent: String(model.financials.depositPercent) })})
                        </span>
                      ) : null}
                      {model.financials.depositProofRecorded ? (
                        <Badge variant="success" data-testid="sign-cover-sheet-deposit-proof-badge">
                          {t('depositProofBadge')}
                        </Badge>
                      ) : model.financials.depositNoticeRecorded ? (
                        <Badge variant="warning" data-testid="sign-cover-sheet-deposit-notice-badge">
                          {t('depositTransferReportedBadge')}
                        </Badge>
                      ) : null}
                    </dd>
                  </div>
                ) : null}
              </dl>
            </section>
          ) : null}

          {/* Signer status & timestamp table */}
          <section aria-label={t('signersSectionTitle')} className="space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-xs font-semibold text-muted-foreground">
                {t('signersSectionTitle')}
              </h3>
              <span className="text-xs text-muted-foreground tabular-nums">
                {t('recipientCountLabel', { count: String(model.totalRecipients) })}
              </span>
            </div>

            {model.signers.length === 0 ? (
              <p
                className="rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground"
                data-testid="sign-cover-sheet-no-signers"
              >
                {t('noSignersRecorded')}
              </p>
            ) : (
              <div className="rounded-lg border border-border">
                <Table data-testid="sign-cover-sheet-signers-table">
                  <TableHeader>
                    <TableRow>
                      <TableHead className="w-10">{t('colOrder')}</TableHead>
                      <TableHead>{t('colSignerName')}</TableHead>
                      <TableHead>{t('colRole')}</TableHead>
                      <TableHead>{t('colStatus')}</TableHead>
                      <TableHead>{t('colSignedAt')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {model.signers.map((signer) => {
                      const baseRoleLabel = tSign(`signer.roles.${signer.signerRole}`);
                      const fullRoleLabel =
                        signer.roleLabel &&
                        signer.roleLabel.toLowerCase() !== baseRoleLabel.toLowerCase()
                          ? `${signer.roleLabel} (${baseRoleLabel})`
                          : (signer.roleLabel ?? baseRoleLabel);
                      const signerStatusLabel = isKnownSignerStatus(signer.status)
                        ? tSign(`signer.statuses.${signer.status}`)
                        : signer.status;

                      const acting = signer.actingDelegate;
                      const actingMemo = acting ? formatActingDelegateMemoSummary(acting, locale) : null;
                      const displayRoleLabel = acting
                        ? `${formatActingDelegateBaseTitle(acting)} (${baseRoleLabel})`
                        : fullRoleLabel;

                      return (
                        <TableRow key={signer.id} data-testid={`sign-cover-sheet-signer-${signer.id}`}>
                          <TableCell className="text-xs font-medium text-muted-foreground">
                            {signer.order}
                          </TableCell>
                          <TableCell className="whitespace-normal text-xs font-medium text-foreground [overflow-wrap:anywhere]">
                            <span>{signer.name}</span>
                            {signer.delegatedFromName ? (
                              <span className="mt-0.5 block text-xs font-normal text-muted-foreground">
                                {t('delegatedFromNote', { name: signer.delegatedFromName })}
                              </span>
                            ) : null}
                          </TableCell>
                          <TableCell className="whitespace-normal text-xs text-foreground [overflow-wrap:anywhere]">
                            {acting ? (
                              <div className="space-y-0.5">
                                <div className="flex flex-wrap items-center gap-1">
                                  <Badge
                                    variant="warning"
                                    data-testid={`sign-cover-sheet-acting-badge-${signer.id}`}
                                  >
                                    {acting.mode === 'tl'
                                      ? tSign('signer.actingDelegate.badgeTl')
                                      : tSign('signer.actingDelegate.badgeKt')}
                                  </Badge>
                                  <span className="font-medium">{displayRoleLabel}</span>
                                </div>
                                {actingMemo ? (
                                  <span
                                    className="block text-xs text-muted-foreground"
                                    data-testid={`sign-cover-sheet-acting-memo-${signer.id}`}
                                  >
                                    {actingMemo}
                                  </span>
                                ) : null}
                              </div>
                            ) : (
                              displayRoleLabel
                            )}
                          </TableCell>
                          <TableCell className="text-xs">
                            <div className="flex flex-wrap items-center gap-1">
                              <Badge variant={statusBadgeVariant(signer.status)}>
                                {signerStatusLabel}
                              </Badge>
                              {signer.otpVerified ? (
                                <Badge variant="outline">{t('otpVerifiedBadge')}</Badge>
                              ) : null}
                            </div>
                          </TableCell>
                          <TableCell
                            className="text-xs text-foreground tabular-nums"
                            data-testid={`sign-cover-sheet-signer-signed-at-${signer.id}`}
                          >
                            {signer.signedAtLabel ??
                              (signer.signerRole !== 'cc' &&
                              (signer.status === 'waiting' ||
                                signer.status === 'pending' ||
                                signer.status === 'viewed')
                                ? t('notSignedYet')
                                : '-')}
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            )}

            {model.omittedSignersCount > 0 ? (
              <p className="text-xs text-muted-foreground" data-testid="sign-cover-sheet-omitted-signers">
                {t('omittedSignersNote', { count: String(model.omittedSignersCount) })}
              </p>
            ) : null}
          </section>

          {/* Optional human-approved summary (only when already saved on non-confidential envelope; works 100% AI off) */}
          {model.approvedSummary ? (
            <section
              aria-label={t('approvedSummaryTitle')}
              className="space-y-1.5 rounded-lg border border-border bg-muted/20 p-3 print:bg-transparent print:p-2.5"
              data-testid="sign-cover-sheet-approved-summary"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-xs font-semibold text-muted-foreground">
                  {t('approvedSummaryTitle')}
                </h3>
                <Badge variant="outline">{t('approvedSummaryBadge')}</Badge>
              </div>
              {model.approvedSummary.lines.map((line, index) => (
                <p
                  key={index}
                  className="text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]"
                >
                  {line}
                </p>
              ))}
              {model.approvedSummary.keyTerms.length > 0 ? (
                <dl className="grid grid-cols-1 gap-1.5 pt-1 text-xs sm:grid-cols-3 print:grid-cols-3">
                  {model.approvedSummary.keyTerms.map((term, index) => (
                    <div key={`${index}-${term.label}`} className="space-y-0.5">
                      <dt className="text-muted-foreground">{term.label}</dt>
                      <dd className="font-medium text-foreground [overflow-wrap:anywhere]">
                        {term.value}
                      </dd>
                    </div>
                  ))}
                </dl>
              ) : null}
            </section>
          ) : null}

          {/* Cryptographic integrity & offline QR verification footer */}
          <footer
            className="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-3 sm:flex-row sm:items-center sm:justify-between print:flex-row print:items-center print:justify-between print:break-inside-avoid print:bg-transparent print:p-2.5"
            data-testid="sign-cover-sheet-verify-footer"
          >
            <div className="min-w-0 flex-1 space-y-1.5 text-xs">
              <div className="flex flex-wrap items-center gap-1.5">
                <h3 className="font-semibold text-muted-foreground">
                  {t('integritySectionTitle')}
                </h3>
                {model.sha256Source ? (
                  <Badge variant="outline">
                    {model.sha256Source === 'sealed'
                      ? t('sha256SourceSealed')
                      : t('sha256SourceOriginal')}
                  </Badge>
                ) : null}
              </div>

              <div className="space-y-0.5">
                <p className="text-muted-foreground">{t('labelDocumentSha256')}</p>
                <p
                  className="break-all font-mono text-xs font-medium text-foreground"
                  data-testid="sign-cover-sheet-sha256"
                >
                  {model.documentSha256 ?? t('sha256Unavailable')}
                </p>
              </div>

              {model.verifyQrUrl || model.verifyPath ? (
                <div className="space-y-0.5">
                  <p className="text-muted-foreground">{t('labelVerifyUrl')}</p>
                  <p
                    className="break-all font-mono text-xs text-foreground"
                    data-testid="sign-cover-sheet-verify-url"
                  >
                    {model.verifyQrUrl ?? model.verifyPath}
                  </p>
                </div>
              ) : null}

              <p className="text-xs text-muted-foreground">
                {model.timestamps.generatedAt
                  ? t('generatedFooterNote', { time: model.timestamps.generatedAt })
                  : t('offlineVerifyHint')}
              </p>
            </div>

            <div className="flex shrink-0 flex-col items-center gap-1">
              {qr ? (
                <div
                  className="flex items-center justify-center rounded-lg border border-border bg-image-surface p-2 text-foreground dark:text-background print:bg-background print:text-foreground"
                  data-testid="sign-cover-sheet-qr-wrap"
                >
                  <svg
                    role="img"
                    aria-label={t('qrAriaLabel', { title: model.title })}
                    viewBox={qr.viewBox}
                    className="size-28 print:size-24"
                    shapeRendering="crispEdges"
                    data-testid="sign-cover-sheet-qr-svg"
                  >
                    <path d={qr.d} fill="currentColor" />
                  </svg>
                </div>
              ) : (
                <Alert className="max-w-44" data-testid="sign-cover-sheet-qr-unavailable">
                  <AlertDescription className="text-xs">{t('qrUnavailableHint')}</AlertDescription>
                </Alert>
              )}
              <span className="max-w-36 text-center text-xs text-muted-foreground">
                {t('qrScanCaption')}
              </span>
            </div>
          </footer>
        </article>

        <DialogFooter className="print:hidden sm:flex-wrap">
          {targetUrl ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => void handleCopyVerifyLink()}
              data-testid="sign-cover-sheet-copy-verify-btn"
            >
              {copiedVerifyLink ? t('verifyLinkCopiedButton') : t('copyVerifyLinkButton')}
            </Button>
          ) : null}
          {showNativeShare ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              aria-busy={sharing}
              aria-label={t('shareVerifyLinkAriaLabel', { title: model.title })}
              onClick={() => void handleShareVerifyLink()}
              data-testid="sign-cover-sheet-share-verify-btn"
            >
              <ShareIcon />
              {t('shareVerifyLinkButton')}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => handleOpenChange(false)}
            data-testid="sign-cover-sheet-close-btn"
          >
            {common('close')}
          </Button>
          <Button
            type="button"
            className="min-h-11"
            onClick={handlePrint}
            data-testid="sign-cover-sheet-print-btn"
          >
            {t('printButton')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Lazy-mounted 1-page A4 Envelope Filing Cover Sheet dialog: mounts nothing while closed. */
export function SignEnvelopeCoverSheetDialog({
  open,
  ...rest
}: SignEnvelopeCoverSheetDialogProps) {
  if (!open) return null;
  return <SignEnvelopeCoverSheetDialogBody {...rest} />;
}
