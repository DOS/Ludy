// SPDX-License-Identifier: AGPL-3.0-only
// Completed contract verification certificate and handoff kit (eSign Slice 73, #8327).
// Shown on a completed, sealed envelope: certificate code, completion time, sealed SHA-256, a verify link with QR, the
// signer completion summary, a 1-page printable verification summary, 1-tap Zalo and email handoff messages for the
// accountant or the counterparty (copy only, a person sends), and a handoff note Vy can draft. Works fully with AI off.
// It complements, and does not repeat, the Slice 48 ZIP handover package and the Zalo handoff panel.
import { useMutation } from '@tanstack/react-query';
import { useEffect, useId, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { CopyField } from '@ludy/ui/components/copy-field';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage } from '../../lib/api.ts';
import { safeQrSvgPath } from '../../lib/qr-svg.ts';
import { signApi } from '../../lib/sign-api.ts';
import {
  buildCompletionCertificateData,
  buildCompletionCertificatePrintHtml,
  buildCompletionHandoffMessage,
  buildDeterministicHandoffNote,
  COMPLETION_NOTE_MAX_LENGTH,
  cleanCompletionNote,
  completionCertificateFilename,
  formatCompletionEmailForClipboard,
  getCompletionKitDraft,
  isCompletionHandoffEligible,
  openPrintableCompletionCertificate,
  rememberCompletionKitDraft,
  resolveVyNoteDraft,
  sameOriginStylesheetHrefs,
  type CompletionEnvelopeLike,
  type CompletionHandoffAudience,
  type CompletionLocale,
  type CompletionSignerLike,
} from '../../lib/sign-completion-handoff.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';

const QR_QUIET_ZONE = 4;

function currentStylesheetHrefs(): string[] {
  if (typeof document === 'undefined' || typeof window === 'undefined') return [];
  const hrefs = Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'), (link) => link.href);
  return sameOriginStylesheetHrefs(hrefs, window.location.origin);
}

export interface SignCompletionHandoffKitProps {
  envelope: CompletionEnvelopeLike;
  signers: readonly CompletionSignerLike[];
  orgName?: string | null | undefined;
  /** Test seam: the origin the verify link is built on (defaults to window.location.origin). */
  origin?: string | undefined;
  /** Whether this member may ask Vy (viewers cannot read the post-seal draft source); print and copy stay open. */
  canUseAi?: boolean | undefined;
  /**
   * Scope of the remembered note (`<slug>:<userId>`): the sidebar section unmounts the kit when collapsed, so the
   * note is kept per envelope for the session, and a different scope (org switch, another member) starts clean.
   */
  draftScope?: string | null | undefined;
}

export function SignCompletionHandoffKit({
  envelope,
  signers,
  orgName,
  origin,
  canUseAi = true,
  draftScope,
}: SignCompletionHandoffKitProps) {
  const t = useTranslations('sign.completionKit');
  const locale = useLocale();
  const language: CompletionLocale = locale.startsWith('en') ? 'en' : 'vi';
  const aiAvailability = useAiAvailability('sign');
  const noteId = useId();
  const previewId = useId();
  const audienceLabelId = useId();

  const data = useMemo(
    () => buildCompletionCertificateData({ envelope, signers, locale: language, origin }),
    [envelope, signers, language, origin],
  );
  const qr = useMemo(() => {
    const targetUrl = data.verifyQrUrl ?? data.verifyUrl;
    if (!targetUrl) return null;
    const result = safeQrSvgPath(targetUrl, QR_QUIET_ZONE);
    return result.ok ? { viewBox: result.viewBox, d: result.d } : null;
  }, [data.verifyQrUrl, data.verifyUrl]);

  const deterministicNote = useMemo(() => buildDeterministicHandoffNote(data, language), [data, language]);
  const [remembered] = useState(() => getCompletionKitDraft(draftScope, envelope.id));
  const [audience, setAudience] = useState<CompletionHandoffAudience>(remembered?.audience ?? 'accountant');
  const [noteDraft, setNoteDraft] = useState<string | null>(remembered?.noteDraft ?? null);
  const [noteFromVy, setNoteFromVy] = useState(remembered?.noteFromVy ?? false);
  const [noteEditedByPerson, setNoteEditedByPerson] = useState(remembered?.noteEditedByPerson ?? false);
  // Vy's draft waiting for the person's choice because they had already written their own note (#8381).
  const [pendingVyNote, setPendingVyNote] = useState<string | null>(null);
  const [manualCopy, setManualCopy] = useState<string | null>(null);
  const note = noteDraft ?? deterministicNote;

  useEffect(() => {
    rememberCompletionKitDraft(draftScope, envelope.id, { audience, noteDraft, noteFromVy, noteEditedByPerson });
  }, [draftScope, envelope.id, audience, noteDraft, noteFromVy, noteEditedByPerson]);

  const applyVyNote = (text: string) => {
    setNoteDraft(text);
    setNoteFromVy(true);
    setNoteEditedByPerson(false);
    setPendingVyNote(null);
  };

  const zaloMessage = useMemo(
    () => buildCompletionHandoffMessage({ data, channel: 'zalo', audience, locale: language, orgName }),
    [data, audience, language, orgName],
  );
  const emailMessage = useMemo(
    () => buildCompletionHandoffMessage({ data, channel: 'email', audience, locale: language, orgName }),
    [data, audience, language, orgName],
  );
  const emailClipboard = formatCompletionEmailForClipboard(emailMessage, language);

  const vyMutation = useMutation({
    mutationFn: () => signApi.draftPostSealSummary(envelope.id, language),
    onSuccess: (res) => {
      // AI output is tainted: it only fills an editable text box a person reviews before copying.
      const cleaned = cleanCompletionNote(res.summaryNote);
      const decision = res.proposedByAi
        ? resolveVyNoteDraft({ currentDraft: noteDraft, editedByPerson: noteEditedByPerson, vyText: cleaned })
        : 'skip';
      if (decision === 'apply') {
        applyVyNote(cleaned);
        toast(t('vyDraftReadyToast'));
      } else if (decision === 'confirm') {
        // Never overwrite a note the person typed: hold Vy's draft until they choose.
        setPendingVyNote(cleaned);
        toast(t('vyDraftPendingToast'));
      } else {
        toast(t('vyDraftFallbackToast'));
      }
    },
    onError: (err) => toast(errorMessage(err) || t('vyDraftFailedToast'), 'error'),
  });

  if (!isCompletionHandoffEligible(envelope)) {
    return null;
  }

  const copy = async (text: string, okMessage: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setManualCopy(null);
      toast(okMessage);
    } else {
      // Show the exact text that failed to copy so the person can select and copy it by hand.
      setManualCopy(text);
      toast(t('copyFailedToast'), 'error');
    }
  };

  const handlePrint = () => {
    const html = buildCompletionCertificatePrintHtml({
      data,
      locale: language,
      qr,
      orgName,
      stylesheetHrefs: currentStylesheetHrefs(),
    });
    const opened = openPrintableCompletionCertificate(html, completionCertificateFilename(data));
    toast(opened ? t('printOpenedToast') : t('printDownloadedToast'));
  };

  const notAvailable = t('notAvailable');

  return (
    <div className="space-y-3 text-xs" data-testid="sign-completion-handoff-kit">
      <p className="text-muted-foreground">{t('description')}</p>

      <dl className="grid grid-cols-1 gap-1.5 rounded-md border border-border bg-muted/20 p-2.5">
        <div>
          <dt className="text-muted-foreground">{t('certificateCodeLabel')}</dt>
          <dd className="break-all font-mono font-medium text-foreground" data-testid="sign-completion-kit-code">
            {data.certificateCode ?? notAvailable}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t('completedAtLabel')}</dt>
          <dd className="text-foreground">{data.completedAtLabel ?? notAvailable}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t('sealedHashLabel')}</dt>
          <dd className="break-all font-mono text-foreground" data-testid="sign-completion-kit-hash">
            {data.sealedSha256 ?? notAvailable}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">{t('envelopeIdLabel')}</dt>
          <dd className="break-all font-mono text-foreground">{data.envelopeId || notAvailable}</dd>
        </div>
      </dl>

      {data.verifyUrl ? (
        <div className="space-y-2" data-testid="sign-completion-kit-verify">
          <CopyField
            value={data.verifyUrl}
            label={t('verifyLinkLabel')}
            copyLabel={t('verifyLinkCopy')}
            copiedLabel={t('verifyLinkCopied')}
            copyAriaLabel={t('verifyLinkCopyAria')}
            inputAriaLabel={t('verifyLinkLabel')}
            inputTestId="sign-completion-kit-verify-url"
            buttonClassName="min-h-11 md:min-h-9"
          />
          <div className="flex flex-wrap items-center gap-3">
            {qr ? (
              <svg
                viewBox={qr.viewBox}
                className="h-28 w-28 shrink-0 rounded-md border border-border bg-background text-foreground"
                role="img"
                aria-label={t('qrAria')}
                shapeRendering="crispEdges"
                data-testid="sign-completion-kit-qr"
              >
                <path d={qr.d} fill="currentColor" />
              </svg>
            ) : null}
            <a
              href={data.verifyUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex min-h-11 items-center rounded-md px-1 font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 md:min-h-9"
              data-testid="sign-completion-kit-open-verify"
            >
              {t('openVerifyPage')}
            </a>
          </div>
        </div>
      ) : (
        <div className="space-y-2">
          <Alert data-testid="sign-completion-kit-no-code">
            <AlertDescription className="text-xs">
              {data.verifyQrUrl && qr ? t('noCertificateCodeWithQr') : t('noCertificateCode')}
            </AlertDescription>
          </Alert>
          {data.verifyQrUrl && qr ? (
            <div className="flex flex-wrap items-center gap-3" data-testid="sign-completion-kit-verify-qr-only">
              <svg
                viewBox={qr.viewBox}
                className="h-28 w-28 shrink-0 rounded-md border border-border bg-background text-foreground"
                role="img"
                aria-label={t('qrAria')}
                shapeRendering="crispEdges"
                data-testid="sign-completion-kit-qr"
              >
                <path d={qr.d} fill="currentColor" />
              </svg>
              <a
                href={data.verifyQrUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex min-h-11 items-center rounded-md px-1 font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/50 md:min-h-9"
                data-testid="sign-completion-kit-open-verify"
              >
                {t('openVerifyPage')}
              </a>
            </div>
          ) : null}
        </div>
      )}

      <section className="space-y-1.5" aria-labelledby={`${previewId}-signers`}>
        <h3 id={`${previewId}-signers`} className="font-semibold text-foreground">
          {t('signersHeading')}
        </h3>
        <p className="text-muted-foreground" data-testid="sign-completion-kit-signer-summary">
          {t('signersSummary', {
            signed: String(data.signedCount),
            total: String(data.totalSigners),
            otp: String(data.otpVerifiedCount),
          })}
          {data.totalApprovers > 0
            ? ` ${t('approversSummary', { approved: String(data.approvedCount), total: String(data.totalApprovers) })}`
            : null}
        </p>
        <ul className="space-y-1">
          {data.signers.map((row) => (
            <li
              key={row.id}
              className="rounded-md border border-border p-2"
              data-testid={`sign-completion-kit-signer-${row.id}`}
            >
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="break-words font-medium text-foreground">{row.name || notAvailable}</span>
                {row.roleLabel ? <span className="text-muted-foreground">{row.roleLabel}</span> : null}
                <Badge variant={row.otpVerified ? 'secondary' : 'outline'}>
                  {row.otpVerified ? t('otpVerifiedBadge') : t('otpNotUsedBadge')}
                </Badge>
              </div>
              <p className="text-muted-foreground">
                {row.action === 'approve'
                  ? row.signedAtLabel
                    ? t('signerApprovedAt', { time: row.signedAtLabel })
                    : t('signerNotApproved')
                  : row.signedAtLabel
                    ? t('signerSignedAt', { time: row.signedAtLabel })
                    : t('signerNotSigned')}
              </p>
            </li>
          ))}
        </ul>
      </section>

      <Button
        type="button"
        size="sm"
        className="min-h-11 w-full md:min-h-9"
        onClick={handlePrint}
        data-testid="sign-completion-kit-print"
      >
        {t('printButton')}
      </Button>

      <section className="space-y-2" aria-labelledby={`${previewId}-handoff`}>
        <h3 id={`${previewId}-handoff`} className="font-semibold text-foreground">
          {t('handoffHeading')}
        </h3>
        <p id={audienceLabelId} className="text-muted-foreground">
          {t('audienceLabel')}
        </p>
        <div className="flex flex-wrap gap-1.5" role="group" aria-labelledby={audienceLabelId}>
          {(['accountant', 'counterparty'] as const).map((value) => (
            <Button
              key={value}
              type="button"
              size="sm"
              variant={audience === value ? 'secondary' : 'outline'}
              aria-pressed={audience === value}
              className="min-h-11 md:min-h-9"
              onClick={() => setAudience(value)}
              data-testid={`sign-completion-kit-audience-${value}`}
            >
              {value === 'accountant' ? t('audienceAccountant') : t('audienceCounterparty')}
            </Button>
          ))}
        </div>
        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 md:min-h-9"
            onClick={() => void copy(zaloMessage.body, t('copiedZaloToast'))}
            data-testid="sign-completion-kit-copy-zalo"
          >
            {t('copyZaloButton')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 md:min-h-9"
            onClick={() => void copy(emailClipboard, t('copiedEmailToast'))}
            data-testid="sign-completion-kit-copy-email"
          >
            {t('copyEmailButton')}
          </Button>
        </div>
        <Label htmlFor={`${previewId}-email`} className="text-xs text-muted-foreground">
          {t('previewEmailLabel')}
        </Label>
        <Textarea
          id={`${previewId}-email`}
          readOnly
          value={emailClipboard}
          rows={6}
          className="font-mono text-xs"
          data-testid="sign-completion-kit-email-preview"
        />
        {manualCopy !== null ? (
          <div className="space-y-1" data-testid="sign-completion-kit-manual-copy">
            <Label htmlFor={`${previewId}-manual`} className="text-xs text-muted-foreground">
              {t('manualCopyLabel')}
            </Label>
            <Textarea
              id={`${previewId}-manual`}
              readOnly
              value={manualCopy}
              rows={5}
              onFocus={(event) => event.currentTarget.select()}
              className="font-mono text-xs"
            />
          </div>
        ) : null}
        <p className="text-muted-foreground">{t('personSendsHint')}</p>
      </section>

      <section className="space-y-2" aria-labelledby={`${noteId}-heading`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 id={`${noteId}-heading`} className="font-semibold text-foreground">
            {t('noteHeading')}
          </h3>
          {noteFromVy ? <Badge variant="proposal">{t('vyDraftBadge')}</Badge> : null}
        </div>
        <Label htmlFor={noteId} className="text-xs text-muted-foreground">
          {t('noteLabel')}
        </Label>
        <Textarea
          id={noteId}
          value={note}
          rows={4}
          maxLength={COMPLETION_NOTE_MAX_LENGTH}
          readOnly={vyMutation.isPending}
          aria-busy={vyMutation.isPending}
          onChange={(event) => {
            setNoteDraft(event.target.value);
            setNoteEditedByPerson(true);
          }}
          className="text-xs"
          data-testid="sign-completion-kit-note"
        />
        {pendingVyNote !== null ? (
          <div
            className="space-y-1.5 rounded-md border border-border bg-muted/20 p-2"
            role="group"
            aria-labelledby={`${noteId}-pending`}
            data-testid="sign-completion-kit-vy-pending"
          >
            <p id={`${noteId}-pending`} className="font-medium text-foreground">
              {t('vyDraftPendingTitle')}
            </p>
            <p className="whitespace-pre-wrap break-words text-muted-foreground">{pendingVyNote}</p>
            <div className="flex flex-wrap gap-1.5">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="min-h-11 md:min-h-9"
                onClick={() => applyVyNote(pendingVyNote)}
                data-testid="sign-completion-kit-vy-replace"
              >
                {t('vyDraftReplaceButton')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 md:min-h-9"
                onClick={() => setPendingVyNote(null)}
                data-testid="sign-completion-kit-vy-keep"
              >
                {t('vyDraftKeepButton')}
              </Button>
            </div>
          </div>
        ) : null}
        <div className="flex flex-wrap gap-1.5">
          {canUseAi ? (
            <AiActionButton
              type="button"
              size="sm"
              variant="secondary"
              aiModule="sign"
              className="min-h-11 md:min-h-9"
              loading={vyMutation.isPending}
              disabled={vyMutation.isPending}
              onClick={() => vyMutation.mutate()}
              data-testid="sign-completion-kit-vy-btn"
            >
              {t('vyDraftButton')}
            </AiActionButton>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 md:min-h-9"
            onClick={() => void copy(cleanCompletionNote(note), t('copiedNoteToast'))}
            data-testid="sign-completion-kit-copy-note"
          >
            {t('copyNoteButton')}
          </Button>
          {noteDraft !== null ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11 md:min-h-9"
              disabled={vyMutation.isPending}
              onClick={() => {
                setNoteDraft(null);
                setNoteFromVy(false);
                setNoteEditedByPerson(false);
                setPendingVyNote(null);
              }}
              data-testid="sign-completion-kit-reset-note"
            >
              {t('resetNoteButton')}
            </Button>
          ) : null}
        </div>
        <p className="text-muted-foreground">{t('noteHint')}</p>
        {canUseAi && aiAvailability.status === 'off' ? (
          <p className="text-muted-foreground" data-testid="sign-completion-kit-ai-off">
            {t('aiOffHint')}
          </p>
        ) : null}
      </section>
    </div>
  );
}
