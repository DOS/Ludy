// SPDX-License-Identifier: AGPL-3.0-only
// Offline client-side Web Crypto SHA-256 PDF verifier (/$slug/sign/verify & public /-/sign/verify): zero file bytes ever leave the browser (#3325, #7831).
import { useMutation } from '@tanstack/react-query';
import { useParams, useRouter } from '@tanstack/react-router';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { AiActionButton } from '../components/ai-action-button.tsx';
import { CoworkerAttribution } from '../components/proposal-surface.tsx';
import { SignBrandedHeader } from '../components/sign/sign-public-branding.tsx';
import { SignVerifyProofCard, SignVerifyStepsStrip } from '../components/sign/sign-verify-proof-card.tsx';
import { ErrorText, PageCanvas, PageHeader, ScreenTitle } from '../components/ui.tsx';
import { formatShortSha256, parseVerifySha256Fragment } from '../features/sign/verify-fragment.ts';
import { LocaleSwitcher, useFormat, useLocaleSetting } from '../i18n/provider.tsx';
import { errorMessage } from '../lib/api.ts';
import { publicErrorMessage } from '../lib/public-errors.ts';
import { publicSignApi, signApi } from '../lib/sign-api.ts';
import type { SignHashAnchorReceipt } from '../lib/sign-anchor-display.ts';
import {
  SIGN_CERTIFICATE_CODE_PATTERN,
  buildPublicVerifyUrl,
  copyTextToClipboard,
  hashFileSha256,
  readVerifyCodeFromHash,
  scrubVerifyCodeHash,
  subscribeToHash,
} from '../lib/sign-hash.ts';
import { resolveVerifyStepStatus } from '../lib/sign-verify-visual.ts';
import { toast } from '../lib/toast.ts';

interface ParsedCertificateJson {
  certificateCode?: string;
  envelopeTitle?: string;
  sealedSha256?: string;
  sourceSha256?: string;
  completedAt?: string;
}

export interface VerifyVerdict {
  matched: boolean;
  title?: string;
  certificateCode?: string;
  expectedSha256?: string;
  completedAt?: string;
  signerCount?: number;
  anchorReceipt?: SignHashAnchorReceipt | undefined;
}

export function extractCertificateJsonFields(rawText: string): ParsedCertificateJson | null {
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    const files = (parsed.files ?? {}) as Record<string, unknown>;
    const envelope = (parsed.envelope ?? {}) as Record<string, unknown>;
    const sealedSha256 =
      typeof parsed.sealedSha256 === 'string'
        ? parsed.sealedSha256
        : typeof files.sealedSha256 === 'string'
          ? files.sealedSha256
          : undefined;
    const sourceSha256 =
      typeof parsed.sourceSha256 === 'string'
        ? parsed.sourceSha256
        : typeof files.sourceSha256 === 'string'
          ? files.sourceSha256
          : undefined;
    const certificateCode =
      typeof parsed.certificateCode === 'string'
        ? parsed.certificateCode
        : typeof envelope.certificateCode === 'string'
          ? envelope.certificateCode
          : typeof files.certificateCode === 'string'
            ? files.certificateCode
            : undefined;
    const envelopeTitle =
      typeof parsed.envelopeTitle === 'string'
        ? parsed.envelopeTitle
        : typeof envelope.title === 'string'
          ? envelope.title
          : undefined;
    if (!sealedSha256 && !sourceSha256) return null;
    return {
      ...(sealedSha256 ? { sealedSha256: sealedSha256.toLowerCase() } : {}),
      ...(sourceSha256 ? { sourceSha256: sourceSha256.toLowerCase() } : {}),
      ...(certificateCode ? { certificateCode } : {}),
      ...(envelopeTitle ? { envelopeTitle } : {}),
    };
  } catch {
    return null;
  }
}

interface SignVerifyWorkspaceBodyProps {
  scopeKey?: string;
  certificateCode: string;
  onCertificateCodeChange: (code: string) => void;
  onVerdictChange?: (verdict: VerifyVerdict | null) => void;
  prefilledFromHash?: boolean;
  expectedQrSha256?: string | null | undefined;
  onClearQrSha256?: (() => void) | undefined;
}

function SignVerifyWorkspaceBody({
  scopeKey = 'default',
  certificateCode,
  onCertificateCodeChange,
  onVerdictChange,
  prefilledFromHash = false,
  expectedQrSha256 = null,
  onClearQrSha256,
}: SignVerifyWorkspaceBodyProps) {
  const t = useTranslations('sign.verify');
  const tEvidence = useTranslations('sign.evidence');
  const f = useFormat();

  const [fileName, setFileName] = useState<string | null>(null);
  const [computedSha256, setComputedSha256] = useState<string | null>(null);
  const [computing, setComputing] = useState(false);
  const [fileError, setFileError] = useState<string | null>(null);
  const [isDragOver, setIsDragOver] = useState(false);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [verdict, setVerdict] = useState<VerifyVerdict | null>(null);
  const [verifiedAt, setVerifiedAt] = useState<string | null>(null);
  const pickGenerationRef = useRef(0);
  const prevScopeKeyRef = useRef(scopeKey);
  const pdfInputRef = useRef<HTMLInputElement>(null);
  const certJsonInputRef = useRef<HTMLInputElement>(null);

  const updateVerdict = (next: VerifyVerdict | null) => {
    setVerdict(next);
    setVerifiedAt(next ? new Date().toISOString() : null);
    onVerdictChange?.(next);
  };

  useEffect(() => {
    if (prevScopeKeyRef.current !== scopeKey) {
      prevScopeKeyRef.current = scopeKey;
      pickGenerationRef.current += 1;
      setFileName(null);
      setComputedSha256(null);
      setComputing(false);
      setFileError(null);
      setIsDragOver(false);
      setChecking(false);
      setError(null);
      setVerdict(null);
      setVerifiedAt(null);
      if (pdfInputRef.current) pdfInputRef.current.value = '';
      if (certJsonInputRef.current) certJsonInputRef.current.value = '';
    }
  }, [scopeKey]);

  const handleClearQrSha256 = () => {
    if (verdict && !verdict.certificateCode && !verdict.title && verdict.expectedSha256 === expectedQrSha256) {
      updateVerdict(null);
    }
    onClearQrSha256?.();
  };

  const handleReset = () => {
    pickGenerationRef.current += 1;
    setFileName(null);
    setComputedSha256(null);
    setComputing(false);
    setFileError(null);
    setIsDragOver(false);
    setChecking(false);
    setError(null);
    updateVerdict(null);
    onCertificateCodeChange('');
    onClearQrSha256?.();
    if (pdfInputRef.current) pdfInputRef.current.value = '';
    if (certJsonInputRef.current) certJsonInputRef.current.value = '';
    pdfInputRef.current?.focus();
  };

  const processPdfFile = async (file: File | null | undefined) => {
    const gen = ++pickGenerationRef.current;
    setFileError(null);
    setError(null);
    updateVerdict(null);
    setComputedSha256(null);
    setChecking(false);
    if (!file) {
      setFileName(null);
      setComputing(false);
      return;
    }
    const isPdf = file.type === 'application/pdf' || (!file.type && file.name.toLowerCase().endsWith('.pdf'));
    if (!isPdf) {
      setFileName(null);
      setComputedSha256(null);
      setComputing(false);
      setFileError(t('invalidPdfFile'));
      return;
    }
    setFileName(file.name);
    setComputing(true);
    try {
      const digest = await hashFileSha256(file);
      if (pickGenerationRef.current !== gen) return;
      setComputedSha256(digest);
      if (expectedQrSha256) {
        updateVerdict({
          matched: digest.toLowerCase() === expectedQrSha256,
          expectedSha256: expectedQrSha256,
        });
      }
    } catch (err) {
      if (pickGenerationRef.current !== gen) return;
      setFileName(null);
      setComputedSha256(null);
      setFileError(publicErrorMessage(err, t('hashFailed')));
    } finally {
      if (pickGenerationRef.current === gen) {
        setComputing(false);
      }
    }
  };

  const handlePdfPick = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    await processPdfFile(file);
  };

  const handleDropZoneDragOver = (event: React.DragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    if (!isDragOver) setIsDragOver(true);
  };

  const handleDropZoneDragLeave = (event: React.DragEvent<HTMLLabelElement>) => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setIsDragOver(false);
    }
  };

  const handleDropZoneDrop = (event: React.DragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    setIsDragOver(false);
    const file = event.dataTransfer.files?.[0];
    if (file) {
      void processPdfFile(file);
    }
  };

  const handleCertificateJsonPick = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const gen = pickGenerationRef.current;
    setError(null);
    updateVerdict(null);
    const file = event.target.files?.[0];
    if (!file || !computedSha256) return;
    let raw: string;
    try {
      raw = await file.text();
    } catch {
      if (pickGenerationRef.current === gen) {
        setError(t('invalidCertJson'));
      }
      return;
    }
    if (pickGenerationRef.current !== gen) return;
    const parsed = extractCertificateJsonFields(raw);
    if (!parsed) {
      setError(t('invalidCertJson'));
      return;
    }
    if (parsed.certificateCode) onCertificateCodeChange(parsed.certificateCode);
    const expected = parsed.sealedSha256 ?? parsed.sourceSha256;
    const matched = expected === computedSha256.toLowerCase();
    updateVerdict({
      matched,
      ...(parsed.envelopeTitle ? { title: parsed.envelopeTitle } : {}),
      ...(parsed.certificateCode ? { certificateCode: parsed.certificateCode } : {}),
      ...(expected ? { expectedSha256: expected } : {}),
    });
  };

  const handleServerCheck = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!computedSha256) return;
    const gen = pickGenerationRef.current;
    setError(null);
    updateVerdict(null);
    setChecking(true);
    try {
      const cleanCode = certificateCode.trim().toUpperCase();
      const res = await publicSignApi.verifyPublic({
        certificateCode: cleanCode,
        fileSha256: computedSha256,
      });
      if (pickGenerationRef.current !== gen) return;
      updateVerdict({
        matched: res.matched,
        ...(res.envelopeTitle ? { title: res.envelopeTitle } : {}),
        ...(res.certificateCode ? { certificateCode: res.certificateCode } : { certificateCode: cleanCode }),
        ...(res.sealedSha256 ? { expectedSha256: res.sealedSha256 } : {}),
        ...(res.completedAt ? { completedAt: res.completedAt } : {}),
        ...(typeof res.signerCount === 'number' ? { signerCount: res.signerCount } : {}),
        ...(res.anchorReceipt ? { anchorReceipt: res.anchorReceipt } : {}),
      });
    } catch (err) {
      if (pickGenerationRef.current !== gen) return;
      setError(publicErrorMessage(err, t('checkFailed')));
    } finally {
      if (pickGenerationRef.current === gen) {
        setChecking(false);
      }
    }
  };

  const qrMatched =
    expectedQrSha256 && computedSha256 ? computedSha256.toLowerCase() === expectedQrSha256 : null;

  const steps = resolveVerifyStepStatus({
    hasFile: Boolean(fileName),
    computing,
    hasComputedSha256: Boolean(computedSha256),
    hasFileError: Boolean(fileError),
    checking,
    hasVerdict: Boolean(verdict),
    verdictMatched: verdict ? verdict.matched : null,
    hasCheckError: Boolean(error),
  });

  return (
    <div className="space-y-6">
      <SignVerifyStepsStrip steps={steps} />

      {expectedQrSha256 ? (
        <Alert
          className="flex flex-col gap-3 border-primary/40 bg-primary/5 sm:flex-row sm:items-start sm:justify-between print:hidden"
          data-testid="verify-qr-sha256-banner"
        >
          <div className="min-w-0 flex-1 space-y-1">
            <AlertTitle>{t('qrSha256Banner', { short: formatShortSha256(expectedQrSha256) })}</AlertTitle>
            <AlertDescription className="space-y-1 text-xs">
              <p className="break-all font-mono text-foreground" data-testid="verify-qr-expected-sha256">
                {expectedQrSha256}
              </p>
              <p className="text-muted-foreground">{t('qrSha256Hint')}</p>
            </AlertDescription>
          </div>
          {onClearQrSha256 ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="min-h-11 shrink-0"
              onClick={handleClearQrSha256}
              data-testid="verify-clear-qr-sha256-btn"
            >
              {t('qrSha256Clear')}
            </Button>
          ) : null}
        </Alert>
      ) : null}

      {qrMatched !== null ? (
        <Alert
          variant={qrMatched ? 'default' : 'destructive'}
          className={cn(
            'flex items-start gap-3 print:hidden',
            qrMatched
              ? 'border-success/40 bg-success/10 text-success'
              : 'border-destructive/40 bg-destructive/10',
          )}
          data-testid="verify-qr-comparison-banner"
          data-qr-matched={qrMatched ? 'true' : 'false'}
        >
          <div className="min-w-0 flex-1 space-y-1">
            <AlertTitle>{qrMatched ? t('qrMatchExact') : t('qrMatchMismatch')}</AlertTitle>
            <AlertDescription className="text-xs">
              {qrMatched ? t('qrMatchExactDetail') : t('qrMatchMismatchDetail')}
            </AlertDescription>
          </div>
        </Alert>
      ) : null}

      <div className="grid gap-6 lg:grid-cols-2 print:hidden">
        <Card>
          <CardHeader className="space-y-1.5">
            <div className="flex items-center gap-2.5">
              <span
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary"
                aria-hidden="true"
              >
                1
              </span>
              <CardTitle className="text-base">{t('pickFile')}</CardTitle>
            </div>
            <CardDescription>{t('dropHint')}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <label
              htmlFor="verify-pdf-file"
              onDragOver={handleDropZoneDragOver}
              onDragLeave={handleDropZoneDragLeave}
              onDrop={handleDropZoneDrop}
              className={cn(
                'flex min-h-36 cursor-pointer flex-col items-center justify-center gap-2.5 rounded-xl border border-dashed px-4 py-6 text-center transition-colors focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2',
                isDragOver
                  ? 'border-primary bg-primary/5'
                  : computedSha256
                    ? 'border-success/50 bg-success/5 hover:bg-success/10'
                    : 'border-border bg-muted/20 hover:border-primary/50 hover:bg-muted/40',
              )}
              data-testid="verify-pdf-dropzone"
            >
              <input
                ref={pdfInputRef}
                id="verify-pdf-file"
                type="file"
                accept="application/pdf,.pdf"
                className="sr-only"
                onChange={(e) => void handlePdfPick(e)}
                data-testid="verify-pdf-input"
              />
            <span
              className={cn(
                'flex size-10 items-center justify-center rounded-xl transition-colors',
                computedSha256
                  ? 'bg-success/15 text-success'
                  : isDragOver
                    ? 'bg-primary/15 text-primary'
                    : 'bg-muted text-muted-foreground',
              )}
              aria-hidden="true"
            >
              {computedSha256 ? (
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="size-5"
                  aria-hidden="true"
                >
                  <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                  <polyline points="14 2 14 8 20 8" />
                  <path d="m9 15 2 2 4-4" />
                </svg>
              ) : (
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="size-5"
                  aria-hidden="true"
                >
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="17 8 12 3 7 8" />
                  <line x1="12" x2="12" y1="3" y2="15" />
                </svg>
              )}
            </span>
            <span className="block space-y-0.5">
              <span className="block text-sm font-medium text-foreground">
                {fileName ? fileName : t('pickFile')}
              </span>
              <span className="block text-xs text-muted-foreground">
                {computing ? t('computing') : fileName ? t('changeFile') : t('dropHint')}
              </span>
            </span>
          </label>

          {fileError ? <ErrorText>{fileError}</ErrorText> : null}

          {computedSha256 ? (
            <div className="rounded-lg border border-border bg-muted/40 p-3" data-testid="verify-computed-sha256">
              <CopyField
                value={computedSha256}
                label={`${t('computedDigest')} (${fileName})`}
                copyLabel={tEvidence('copyDigest')}
                copiedLabel={tEvidence('copiedToast')}
                onCopied={() => toast(tEvidence('copiedToast'))}
              />
            </div>
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardHeader className="space-y-1.5">
          <div className="flex items-center gap-2.5">
            <span
              className="inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-primary/10 text-xs font-semibold text-primary"
              aria-hidden="true"
            >
              2
            </span>
            <CardTitle className="text-base">{t('checkButton')}</CardTitle>
          </div>
          <CardDescription>{t('offlineNote')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {error ? <ErrorText>{error}</ErrorText> : null}

          {prefilledFromHash && certificateCode.trim() ? (
            <p className="text-xs text-muted-foreground" data-testid="verify-prefilled-notice">
              {t('prefilledFromQr')}
            </p>
          ) : null}

          <form onSubmit={(e) => void handleServerCheck(e)} className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="verify-cert-code">{t('certificateInputLabel')}</Label>
              <Input
                id="verify-cert-code"
                value={certificateCode}
                onChange={(e) => onCertificateCodeChange(e.target.value)}
                className="min-h-11 font-mono"
                placeholder="CS-XXXX-XXXX-XXXX"
                data-testid="verify-cert-code-input"
              />
            </div>
            <Button
              type="submit"
              className="min-h-11"
              disabled={!computedSha256 || !certificateCode.trim()}
              loading={checking}
              data-testid="verify-check-btn"
            >
              {t('checkButton')}
            </Button>
          </form>

          <div className="space-y-1.5 border-t border-border/60 pt-4">
            <Label htmlFor="verify-cert-json">{t('loadCertificateJson')}</Label>
            <Input
              ref={certJsonInputRef}
              id="verify-cert-json"
              type="file"
              accept="application/json,.json"
              disabled={!computedSha256}
              onChange={(e) => void handleCertificateJsonPick(e)}
              className="min-h-11"
              data-testid="verify-cert-json-input"
            />
          </div>

          {verdict ? (
            <Alert
              variant={verdict.matched ? 'default' : 'destructive'}
              className={cn(
                'flex items-start gap-3',
                verdict.matched
                  ? 'border-success/40 bg-success/10 text-success'
                  : 'border-destructive/40 bg-destructive/10',
              )}
              data-testid="verify-verdict-banner"
            >
              <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center" aria-hidden="true">
                {verdict.matched ? (
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="size-5"
                    aria-hidden="true"
                  >
                    <circle cx="12" cy="12" r="10" />
                    <path d="m9 12 2 2 4-4" />
                  </svg>
                ) : (
                  <svg
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="size-5"
                    aria-hidden="true"
                  >
                    <circle cx="12" cy="12" r="10" />
                    <line x1="15" x2="9" y1="9" y2="15" />
                    <line x1="9" x2="15" y1="9" y2="15" />
                  </svg>
                )}
              </span>
              <div className="min-w-0 flex-1">
                <AlertTitle>{verdict.matched ? t('matchOk') : t('matchFail')}</AlertTitle>
                {verdict.title ||
                verdict.certificateCode ||
                verdict.completedAt ||
                typeof verdict.signerCount === 'number' ? (
                  <AlertDescription className="mt-1 font-mono text-xs">
                    {[
                      verdict.title,
                      verdict.certificateCode,
                      verdict.completedAt ? f.dateTime(verdict.completedAt) : null,
                      typeof verdict.signerCount === 'number'
                        ? t('signerCountLabel', { count: String(verdict.signerCount) })
                        : null,
                    ]
                      .filter(Boolean)
                      .join(' - ')}
                  </AlertDescription>
                ) : null}
              </div>
            </Alert>
          ) : null}
        </CardContent>
      </Card>
      </div>

      <SignVerifyProofCard
        scopeKey={scopeKey}
        steps={steps}
        showStepsStrip={false}
        fileName={fileName}
        computedSha256={computedSha256}
        certificateCode={certificateCode}
        verdict={verdict}
        verifiedAt={verifiedAt}
        anchorReceipt={verdict?.anchorReceipt ?? null}
        onReset={handleReset}
      />
    </div>
  );
}

// Authenticated workspace-only helper: deterministic 2-line partner verification note with optional Vy enrichment.
// Never mounted on the unauthenticated public /-/sign/verify page.
function WorkspaceVerifyNoteCard({
  scopeKey,
  certificateCode,
  verdict,
}: {
  scopeKey: string;
  certificateCode: string;
  verdict: VerifyVerdict | null;
}) {
  const t = useTranslations('sign.verify');
  const tEvidence = useTranslations('sign.evidence');
  const { locale } = useLocaleSetting();

  const cleanCode = (verdict?.certificateCode ?? certificateCode).trim().toUpperCase();
  const isValidCode = SIGN_CERTIFICATE_CODE_PATTERN.test(cleanCode);
  const [vySummary, setVySummary] = useState<{ code: string; text: string } | null>(null);
  const prevScopeKeyRef = useRef(scopeKey);

  const vyMutation = useMutation({
    mutationFn: (code: string) =>
      signApi.analyzeDossierReadiness({
        search: code,
        language: locale === 'en' ? 'en' : 'vi',
      }),
    onSuccess: (res, code) => {
      const summary = res.ai === 'used' ? res.summaryText?.trim() : '';
      if (summary) {
        setVySummary({ code, text: summary });
        toast(t('vyNoteReadyToast'));
      } else {
        setVySummary(null);
        toast(t('vyNoteFallbackToast'));
      }
    },
    onError: (err) => {
      setVySummary(null);
      toast(errorMessage(err), 'error');
    },
  });

  useEffect(() => {
    if (prevScopeKeyRef.current !== scopeKey) {
      prevScopeKeyRef.current = scopeKey;
      setVySummary(null);
      vyMutation.reset();
    }
  }, [scopeKey, vyMutation]);

  if (!isValidCode) return null;

  const verifyUrl = buildPublicVerifyUrl(cleanCode);
  const baseNote = verdict?.title
    ? t('partnerNoteWithTitle', { title: verdict.title, code: cleanCode, url: verifyUrl })
    : t('partnerNoteWithoutTitle', { code: cleanCode, url: verifyUrl });
  const activeVySummary = vySummary?.code === cleanCode ? vySummary.text : null;
  const fullNote = activeVySummary ? `${baseNote}\n${activeVySummary}` : baseNote;

  const handleCopyNote = async () => {
    const ok = await copyTextToClipboard(fullNote);
    toast(ok ? t('partnerNoteCopied') : t('partnerNoteCopyFailed'), ok ? 'success' : 'error');
  };

  return (
    <Card className="mt-6 print:hidden" data-testid="verify-partner-note-card">
      <CardHeader className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle className="text-base">{t('partnerNoteTitle')}</CardTitle>
          {activeVySummary ? (
            <CoworkerAttribution coworker="gm" badgeLabel={t('vyNoteBadge')} badgeVariant="proposal" />
          ) : null}
        </div>
        <CardDescription>{t('partnerNoteSubtitle')}</CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <CopyField
          value={verifyUrl}
          label={t('partnerLinkLabel')}
          copyLabel={t('partnerLinkCopy')}
          copiedLabel={tEvidence('copiedToast')}
          onCopied={() => toast(tEvidence('copiedToast'))}
        />

        <div className="space-y-1.5">
          <Label htmlFor="verify-partner-note-text">{t('partnerNoteLabel')}</Label>
          <Textarea
            id="verify-partner-note-text"
            readOnly
            rows={activeVySummary ? 4 : 3}
            value={fullNote}
            className="font-sans text-sm"
            data-testid="verify-partner-note-textarea"
          />
          {activeVySummary ? (
            <p className="text-xs text-muted-foreground" data-testid="verify-vy-note-disclaimer">
              {t('vyNoteDisclaimer')}
            </p>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            className="min-h-11"
            onClick={() => void handleCopyNote()}
            data-testid="verify-copy-partner-note-btn"
          >
            {t('partnerNoteCopyButton')}
          </Button>
          <AiActionButton
            aiModule="sign"
            type="button"
            variant="outline"
            className="min-h-11"
            loading={vyMutation.isPending}
            onClick={() => vyMutation.mutate(cleanCode)}
            data-testid="verify-vy-note-btn"
          >
            {t('vyNoteButton')}
          </AiActionButton>
        </div>
      </CardContent>
    </Card>
  );
}

function SignVerifyPageInner({ orgSlug }: { orgSlug: string }) {
  const t = useTranslations('sign.verify');
  const [certificateCode, setCertificateCode] = useState('');
  const [expectedQrSha256, setExpectedQrSha256] = useState<string | null>(() =>
    parseVerifySha256Fragment(typeof window !== 'undefined' ? window.location.hash : ''),
  );
  const [verdict, setVerdict] = useState<VerifyVerdict | null>(null);
  const prevOrgSlugRef = useRef(orgSlug);

  useEffect(() => {
    const syncFromHash = () => {
      const hash = typeof window !== 'undefined' ? window.location.hash : '';
      const qrSha256 = parseVerifySha256Fragment(hash);
      if (qrSha256) {
        setExpectedQrSha256(qrSha256);
      }
      if (typeof window !== 'undefined' && qrSha256) {
        scrubVerifyCodeHash();
      }
    };
    syncFromHash();
    return subscribeToHash(syncFromHash);
  }, []);

  useEffect(() => {
    if (prevOrgSlugRef.current !== orgSlug) {
      prevOrgSlugRef.current = orgSlug;
      setCertificateCode('');
      setExpectedQrSha256(null);
      setVerdict(null);
    }
  }, [orgSlug]);

  return (
    <PageCanvas>
      <div className="print:hidden">
        <PageHeader title={t('title')} subtitle={t('subtitle')} info={t('offlineNote')} />
      </div>
      <SignVerifyWorkspaceBody
        scopeKey={orgSlug}
        certificateCode={certificateCode}
        onCertificateCodeChange={setCertificateCode}
        onVerdictChange={setVerdict}
        expectedQrSha256={expectedQrSha256}
        onClearQrSha256={() => setExpectedQrSha256(null)}
      />
      <WorkspaceVerifyNoteCard scopeKey={orgSlug} certificateCode={certificateCode} verdict={verdict} />
    </PageCanvas>
  );
}

function SignVerifyPageWithRouterParams({ orgSlug }: { orgSlug?: string | undefined }) {
  const { slug } = useParams({ strict: false }) as { slug?: string };
  const activeOrgSlug = orgSlug ?? slug ?? '';
  return <SignVerifyPageInner orgSlug={activeOrgSlug} />;
}

export function SignVerifyPage({ orgSlug }: { orgSlug?: string | undefined } = {}) {
  const router = useRouter({ warn: false });
  if (router) {
    return <SignVerifyPageWithRouterParams orgSlug={orgSlug} />;
  }
  return <SignVerifyPageInner orgSlug={orgSlug ?? ''} />;
}

// Public zero-login verifier (/-/sign/verify#code=<certificateCode> or #sha256=<64-hex>): standalone Ludy chrome,
// VI/EN toggle, zero workspace sidebar, zero auth redirect, zero AI calls.
export function SignPublicVerifyPage() {
  const t = useTranslations('sign.verify');
  const [certificateCode, setCertificateCode] = useState<string>(() => readVerifyCodeFromHash() ?? '');
  const [prefilledFromHash, setPrefilledFromHash] = useState<boolean>(() => readVerifyCodeFromHash() !== null);
  const [expectedQrSha256, setExpectedQrSha256] = useState<string | null>(() =>
    parseVerifySha256Fragment(typeof window !== 'undefined' ? window.location.hash : ''),
  );

  useEffect(() => {
    const syncFromHash = () => {
      const hash = typeof window !== 'undefined' ? window.location.hash : '';
      const code = readVerifyCodeFromHash(hash);
      const qrSha256 = parseVerifySha256Fragment(hash);
      if (code) {
        setCertificateCode(code);
        setPrefilledFromHash(true);
      }
      if (qrSha256) {
        setExpectedQrSha256(qrSha256);
      }
      if (typeof window !== 'undefined' && window.location.hash) {
        scrubVerifyCodeHash();
      }
    };
    syncFromHash();
    return subscribeToHash(syncFromHash);
  }, []);

  return (
    <div className="flex min-h-screen flex-col bg-background" data-testid="sign-public-verify-page">
      <ScreenTitle name={t('publicPageTitle')} />
      <div className="print:hidden">
        <SignBrandedHeader
          badgeContent={<Badge variant="outline">{t('publicBadge')}</Badge>}
          rightContent={<LocaleSwitcher />}
        />
      </div>
      <main className="mx-auto w-full max-w-4xl flex-1 space-y-6 px-4 py-6 sm:px-6">
        <div className="space-y-1.5 print:hidden">
          <h1 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">{t('title')}</h1>
          <p className="text-sm text-muted-foreground">{t('subtitle')}</p>
        </div>
        <SignVerifyWorkspaceBody
          scopeKey="public"
          certificateCode={certificateCode}
          onCertificateCodeChange={(next) => {
            setCertificateCode(next);
            setPrefilledFromHash(false);
          }}
          prefilledFromHash={prefilledFromHash}
          expectedQrSha256={expectedQrSha256}
          onClearQrSha256={() => setExpectedQrSha256(null)}
        />
      </main>
      <footer className="border-t bg-card/60 px-4 py-4 print:hidden">
        <div className="mx-auto max-w-4xl text-xs text-muted-foreground">{t('publicFooterNote')}</div>
      </footer>
    </div>
  );
}
