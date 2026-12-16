// SPDX-License-Identifier: AGPL-3.0-only
// Visual 8-block SHA-256 fingerprint comparison and printable/copyable Verification Proof Card
// for both public /-/sign/verify and workspace /$slug/sign/verify (Slice 91, #8968).
import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import {
  buildAnchorProofSummaryLines,
  formatAnchorTimestampSafe,
  type SignHashAnchorReceipt,
} from '../../lib/sign-anchor-display.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import {
  buildVerifyProofText,
  compareSha256Fingerprints,
  normalizeSha256Hex,
  splitSha256Blocks,
  type VerifyStepState,
  type VerifyStepStatus,
} from '../../lib/sign-verify-visual.ts';
import { toast } from '../../lib/toast.ts';
import { SignVerifyAnchorBlock } from './sign-verify-anchor-block.tsx';

export interface SignVerifyProofVerdict {
  readonly matched: boolean;
  readonly title?: string | undefined;
  readonly certificateCode?: string | undefined;
  readonly expectedSha256?: string | undefined;
  readonly completedAt?: string | undefined;
  readonly signerCount?: number | undefined;
}

export interface SignVerifyStepsStripProps {
  readonly steps: VerifyStepStatus;
  readonly className?: string | undefined;
}

function stepCircleClass(state: VerifyStepState): string {
  if (state === 'done') return 'border-success/40 bg-success/15 text-success';
  if (state === 'error') return 'border-destructive/40 bg-destructive/15 text-destructive';
  if (state === 'active') return 'border-primary/50 bg-primary/10 text-primary ring-2 ring-primary/15';
  return 'border-border bg-muted text-muted-foreground';
}

function stepLabelClass(state: VerifyStepState): string {
  if (state === 'done') return 'text-foreground';
  if (state === 'error') return 'text-destructive';
  if (state === 'active') return 'text-foreground font-medium';
  return 'text-muted-foreground';
}

export function SignVerifyStepsStrip({ steps, className }: SignVerifyStepsStripProps) {
  const t = useTranslations('sign.verifyVisual');

  const items: ReadonlyArray<{
    readonly key: 'pickPdf' | 'computeHash' | 'matchCertificate';
    readonly number: number;
    readonly label: string;
    readonly state: VerifyStepState;
  }> = [
    { key: 'pickPdf', number: 1, label: t('step1Label'), state: steps.pickPdf },
    { key: 'computeHash', number: 2, label: t('step2Label'), state: steps.computeHash },
    { key: 'matchCertificate', number: 3, label: t('step3Label'), state: steps.matchCertificate },
  ];

  return (
    <div
      className={cn(
        'flex flex-col gap-3 rounded-xl border border-border bg-card/80 px-4 py-3 sm:flex-row sm:items-center sm:justify-between print:hidden',
        className,
      )}
      data-testid="verify-steps-strip"
    >
      <ol className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs sm:text-sm" aria-label={t('stepsAriaLabel')}>
        {items.map((item, idx) => (
          <li
            key={item.key}
            className="flex items-center gap-2"
            data-testid={`verify-step-${item.number}`}
            data-step-state={item.state}
          >
            <span
              className={cn(
                'inline-flex size-6 shrink-0 items-center justify-center rounded-full border text-xs font-semibold transition-colors',
                stepCircleClass(item.state),
              )}
              aria-hidden="true"
            >
              {item.state === 'done' ? (
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="size-3.5"
                  aria-hidden="true"
                >
                  <path d="m5 12 5 5L20 7" />
                </svg>
              ) : item.state === 'error' ? (
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.25"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="size-3.5"
                  aria-hidden="true"
                >
                  <path d="M18 6 6 18" />
                  <path d="m6 6 12 12" />
                </svg>
              ) : (
                item.number
              )}
            </span>
            <span className={cn('text-xs sm:text-sm', stepLabelClass(item.state))}>{item.label}</span>
            {idx < items.length - 1 ? (
              <span className="hidden text-muted-foreground/50 sm:inline" aria-hidden="true">
                /
              </span>
            ) : null}
          </li>
        ))}
      </ol>

      <Badge
        variant="outline"
        className="w-fit shrink-0 gap-1.5 border-success/40 bg-success/5 text-success"
        data-testid="verify-privacy-badge"
      >
        <svg
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="size-3.5 shrink-0"
          aria-hidden="true"
        >
          <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
          <path d="m9 12 2 2 4-4" />
        </svg>
        <span>{t('privacyBadge')}</span>
      </Badge>
    </div>
  );
}

export interface SignVerifyProofCardProps {
  readonly scopeKey?: string | undefined;
  readonly steps: VerifyStepStatus;
  readonly showStepsStrip?: boolean | undefined;
  readonly fileName: string | null;
  readonly computedSha256: string | null;
  readonly certificateCode: string;
  readonly verdict: SignVerifyProofVerdict | null;
  readonly verifiedAt: string | null;
  readonly anchorReceipt?: SignHashAnchorReceipt | null | undefined;
  readonly onReset: () => void;
  readonly onPrint?: (() => void) | undefined;
}

export function SignVerifyProofCard({
  scopeKey = 'default',
  steps,
  showStepsStrip = true,
  fileName,
  computedSha256,
  certificateCode,
  verdict,
  verifiedAt,
  anchorReceipt,
  onReset,
  onPrint,
}: SignVerifyProofCardProps) {
  const t = useTranslations('sign.verifyVisual');
  const tVerify = useTranslations('sign.verify');
  const locale = useLocale();
  const f = useFormat();

  const [copyBusy, setCopyBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [announcement, setAnnouncement] = useState('');
  const copyBusyRef = useRef(false);
  const scopeKeyRef = useRef(scopeKey);
  const lastAnnouncementRef = useRef('');
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const announce = (message: string) => {
    // Append a no-break space when repeating the exact same message so VoiceOver re-announces it.
    const nextMessage = message === lastAnnouncementRef.current ? `${message}\u00A0` : message;
    lastAnnouncementRef.current = nextMessage;
    setAnnouncement(nextMessage);
  };

  useEffect(() => {
    scopeKeyRef.current = scopeKey;
    copyBusyRef.current = false;
    setCopyBusy(false);
    setCopied(false);
    setAnnouncement('');
    lastAnnouncementRef.current = '';
    if (copiedTimerRef.current) {
      clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = null;
    }
  }, [scopeKey]);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const normComputed = normalizeSha256Hex(computedSha256);
  const normExpected = normalizeSha256Hex(verdict?.expectedSha256);

  const comparison = useMemo(() => {
    if (!normComputed || !normExpected) return null;
    return compareSha256Fingerprints(normComputed, normExpected);
  }, [normComputed, normExpected]);

  const computedBlocksOnly = useMemo(() => {
    if (!normComputed || comparison) return [];
    return splitSha256Blocks(normComputed);
  }, [normComputed, comparison]);

  const effectiveCode = (verdict?.certificateCode ?? certificateCode).trim().toUpperCase();
  const formattedVerifiedAt = verifiedAt ? f.dateTime(verifiedAt) : '';
  const formattedCompletedAt = verdict?.completedAt ? f.dateTime(verdict.completedAt) : '';
  const formattedAnchoredAt = formatAnchorTimestampSafe(anchorReceipt?.anchoredAt, (iso) => f.dateTime(iso));

  const proofText = useMemo(() => {
    if (!verdict || !normComputed) return '';
    const normalizedLocale: 'vi' | 'en' = locale === 'en' ? 'en' : 'vi';
    const baseText = buildVerifyProofText({
      locale: normalizedLocale,
      matched: verdict.matched,
      documentTitle: verdict.title,
      fileName,
      certificateCode: effectiveCode || undefined,
      verifiedAt: formattedVerifiedAt || verifiedAt || '',
      completedAt: formattedCompletedAt || verdict.completedAt || undefined,
      signerCount: verdict.signerCount,
      computedSha256: normComputed,
      expectedSha256: normExpected || undefined,
    });
    if (anchorReceipt?.status === 'anchored' && anchorReceipt.providerKind !== 'none') {
      const anchorLines = buildAnchorProofSummaryLines(
        {
          ...anchorReceipt,
          anchoredAt: formattedAnchoredAt || anchorReceipt.anchoredAt,
        },
        normalizedLocale,
      );
      if (anchorLines.length > 0) {
        return `${baseText}\n${anchorLines.join('\n')}`;
      }
    }
    return baseText;
  }, [
    verdict,
    normComputed,
    normExpected,
    locale,
    fileName,
    effectiveCode,
    formattedVerifiedAt,
    verifiedAt,
    formattedCompletedAt,
    anchorReceipt,
    formattedAnchoredAt,
  ]);

  const handleCopyProof = async () => {
    if (!proofText || copyBusyRef.current) return;
    const activeScope = scopeKeyRef.current;
    copyBusyRef.current = true;
    setCopyBusy(true);
    try {
      const ok = await copyTextToClipboard(proofText);
      if (scopeKeyRef.current !== activeScope) return;
      if (ok) {
        setCopied(true);
        announce(t('copyProofSuccess'));
        toast(t('copyProofSuccess'), 'success');
        if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => {
          setCopied(false);
          copiedTimerRef.current = null;
        }, 2500);
      } else {
        setCopied(false);
        announce(t('copyProofFailed'));
        toast(t('copyProofFailed'), 'error');
      }
    } finally {
      if (scopeKeyRef.current === activeScope) {
        copyBusyRef.current = false;
        setCopyBusy(false);
      }
    }
  };

  const handlePrintProof = () => {
    if (onPrint) {
      onPrint();
      return;
    }
    if (typeof window !== 'undefined' && typeof window.print === 'function') {
      window.print();
    }
  };

  const handleResetClick = () => {
    setCopied(false);
    announce(t('resetAnnouncement'));
    onReset();
  };

  const hasResettableState = Boolean(fileName || normComputed || verdict || certificateCode.trim());

  return (
    <div className="space-y-4">
      {showStepsStrip ? <SignVerifyStepsStrip steps={steps} /> : null}

      <p
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid="verify-proof-live-region"
      >
        {announcement}
      </p>

      {verdict && normComputed ? (
        <Card
          className="border-border bg-card print:border-border print:shadow-none"
          data-testid="verify-proof-card"
        >
          <CardHeader className="space-y-2 border-b border-border/60 pb-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <CardTitle className="text-base">{t('proofCardTitle')}</CardTitle>
                  <Badge variant={verdict.matched ? 'success' : 'destructive'} data-testid="verify-proof-verdict-badge">
                    {verdict.matched ? t('verdictMatchedBadge') : t('verdictMismatchedBadge')}
                  </Badge>
                </div>
                <CardDescription>
                  {verdict.matched ? t('proofCardSubtitleMatched') : t('proofCardSubtitleMismatched')}
                </CardDescription>
              </div>
              <Badge
                variant="outline"
                className="shrink-0 gap-1.5 border-success/40 bg-success/5 text-success"
              >
                {t('privacyBadge')}
              </Badge>
            </div>
          </CardHeader>

          <CardContent className="space-y-5 pt-4">
            <dl className="grid gap-3 rounded-lg border border-border/70 bg-muted/25 p-3.5 text-sm sm:grid-cols-2 lg:grid-cols-3">
              {verdict.title ? (
                <div className="space-y-0.5">
                  <dt className="text-xs text-muted-foreground">{t('metaDocument')}</dt>
                  <dd className="font-medium text-foreground">{verdict.title}</dd>
                </div>
              ) : null}
              {effectiveCode ? (
                <div className="space-y-0.5">
                  <dt className="text-xs text-muted-foreground">{t('metaCertificateCode')}</dt>
                  <dd className="font-mono text-xs font-medium text-foreground">{effectiveCode}</dd>
                </div>
              ) : null}
              {fileName ? (
                <div className="space-y-0.5">
                  <dt className="text-xs text-muted-foreground">{t('metaCheckedFile')}</dt>
                  <dd className="break-all font-medium text-foreground">{fileName}</dd>
                </div>
              ) : null}
              {formattedVerifiedAt ? (
                <div className="space-y-0.5">
                  <dt className="text-xs text-muted-foreground">{t('metaVerifiedAt')}</dt>
                  <dd className="font-mono text-xs text-foreground">{formattedVerifiedAt}</dd>
                </div>
              ) : null}
              {formattedCompletedAt ? (
                <div className="space-y-0.5">
                  <dt className="text-xs text-muted-foreground">{t('metaSealedAt')}</dt>
                  <dd className="font-mono text-xs text-foreground">{formattedCompletedAt}</dd>
                </div>
              ) : null}
              {typeof verdict.signerCount === 'number' ? (
                <div className="space-y-0.5">
                  <dt className="text-xs text-muted-foreground">{t('metaSigners')}</dt>
                  <dd className="font-medium text-foreground">
                    {tVerify('signerCountLabel', { count: String(verdict.signerCount) })}
                  </dd>
                </div>
              ) : null}
            </dl>

            {comparison ? (
              <section className="space-y-3" data-testid="verify-fingerprint-comparison">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="space-y-0.5">
                    <h3 className="text-sm font-semibold text-foreground">{t('fingerprintTitle')}</h3>
                    <p className="text-xs text-muted-foreground">
                      {comparison.matched
                        ? t('fingerprintAllMatched', { total: String(comparison.blocks.length) })
                        : comparison.firstMismatchIndex !== null
                          ? t('fingerprintFirstMismatch', {
                              block: String(comparison.firstMismatchIndex + 1),
                              total: String(comparison.blocks.length),
                            })
                          : t('fingerprintMismatchGeneric')}
                    </p>
                  </div>
                  <div className="flex items-center gap-3 text-xs text-muted-foreground">
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2.5 rounded-full bg-success" aria-hidden="true" />
                      {t('legendMatched')}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <span className="size-2.5 rounded-full bg-destructive" aria-hidden="true" />
                      {t('legendMismatched')}
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {comparison.blocks.map((block) => {
                    const isFirstMismatch = !block.matched && block.index === comparison.firstMismatchIndex;
                    return (
                      <div
                        key={block.index}
                        className={cn(
                          'rounded-lg border p-2.5 transition-colors',
                          block.matched
                            ? 'border-success/35 bg-success/5'
                            : isFirstMismatch
                              ? 'border-destructive/60 bg-destructive/10 ring-2 ring-destructive/20'
                              : 'border-destructive/35 bg-destructive/5',
                        )}
                        data-testid={`verify-sha-block-${block.index}`}
                        data-matched={block.matched ? 'true' : 'false'}
                      >
                        <div className="mb-1.5 flex items-center justify-between gap-1">
                          <span className="font-mono text-xs font-semibold text-muted-foreground">
                            #{block.index + 1}
                          </span>
                          {isFirstMismatch ? (
                            <span
                              className="rounded bg-destructive/15 px-1.5 py-0.5 text-xs font-semibold text-destructive"
                              data-testid="verify-first-mismatch-badge"
                            >
                              {t('firstMismatchTag')}
                            </span>
                          ) : (
                            <span
                              className={cn(
                                'text-xs font-semibold',
                                block.matched ? 'text-success' : 'text-destructive',
                              )}
                              aria-label={block.matched ? t('legendMatched') : t('legendMismatched')}
                            >
                              {block.matched ? 'OK' : 'DIFF'}
                            </span>
                          )}
                        </div>
                        <div className="space-y-1 font-mono text-xs">
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-xs text-muted-foreground">{t('rowLocal')}</span>
                            <span className={cn('font-medium', block.matched ? 'text-foreground' : 'text-destructive')}>
                              {block.computed || '--------'}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-1">
                            <span className="text-xs text-muted-foreground">{t('rowSealed')}</span>
                            <span className="text-foreground">{block.expected || '--------'}</span>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>
            ) : computedBlocksOnly.length > 0 ? (
              <section className="space-y-2" data-testid="verify-fingerprint-comparison">
                <h3 className="text-sm font-semibold text-foreground">{t('fingerprintTitle')}</h3>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                  {computedBlocksOnly.map((block, index) => (
                    <div
                      key={index}
                      className="rounded-lg border border-border bg-muted/30 p-2.5"
                      data-testid={`verify-sha-block-${index}`}
                    >
                      <span className="block font-mono text-xs text-muted-foreground">#{index + 1}</span>
                      <span className="mt-1 block font-mono text-xs font-medium text-foreground">{block}</span>
                    </div>
                  ))}
                </div>
              </section>
            ) : null}

            <SignVerifyAnchorBlock receipt={anchorReceipt} scopeKey={scopeKey} />

            <div className="flex flex-wrap items-center gap-2 border-t border-border/60 pt-4 print:hidden">
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                aria-disabled={copyBusy ? 'true' : undefined}
                onClick={() => void handleCopyProof()}
                data-testid="verify-copy-proof-btn"
              >
                {copied ? t('copyProofCopied') : t('copyProofButton')}
              </Button>
              <Button
                type="button"
                variant="outline"
                className="min-h-11"
                onClick={handlePrintProof}
                data-testid="verify-print-proof-btn"
              >
                {t('printProofButton')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                className="min-h-11"
                onClick={handleResetClick}
                data-testid="verify-reset-btn"
              >
                {t('resetButton')}
              </Button>
            </div>
          </CardContent>
        </Card>
      ) : hasResettableState ? (
        <div className="flex justify-end print:hidden">
          <Button
            type="button"
            variant="ghost"
            className="min-h-11"
            onClick={handleResetClick}
            data-testid="verify-reset-btn"
          >
            {t('resetButton')}
          </Button>
        </div>
      ) : null}
    </div>
  );
}
