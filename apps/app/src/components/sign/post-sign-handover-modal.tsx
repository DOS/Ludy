// SPDX-License-Identifier: AGPL-3.0-only
// Wave 50B (Slice 170, #12860): Completed Envelope Post-Sign Handover Checklist &
// Email/Zalo Composer modal. 100% deterministic / AI-off, @ludy/ui primitives only,
// >= 44px touch targets (min-h-11), [overflow-wrap:anywhere], Desktop 1440px + Mobile 375px.
import { useEffect, useId, useMemo, useState, type RefObject } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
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
import { Textarea } from '@ludy/ui/components/textarea';
import {
  POST_SIGN_HANDOVER_DELIVERABLE_IDS,
  buildPostSignHandoverEmail,
  buildPostSignHandoverModel,
  buildPostSignHandoverZalo,
  type PostSignHandoverDeliverableId,
  type PostSignHandoverDeliverableStatus,
  type PostSignHandoverEnvelopeInput,
  type PostSignHandoverLocale,
  type PostSignHandoverSignerInput,
} from '../../features/sign/post-sign-handover.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';

export interface PostSignHandoverModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly envelope: PostSignHandoverEnvelopeInput;
  readonly signers?: readonly PostSignHandoverSignerInput[] | null | undefined;
  readonly orgName?: string | null | undefined;
  readonly origin?: string | null | undefined;
  readonly triggerRef?: RefObject<HTMLElement | null> | undefined;
  readonly onCopyText?: ((text: string) => Promise<boolean> | boolean) | undefined;
}

const DELIVERABLE_LABEL_KEYS: Record<
  PostSignHandoverDeliverableId,
  | 'deliverableSignedPdf'
  | 'deliverableSha256Seal'
  | 'deliverableAuditCertificate'
  | 'deliverableFilingCoverSheet'
  | 'deliverablePublicVerifyUrl'
> = {
  signed_pdf: 'deliverableSignedPdf',
  sha256_seal: 'deliverableSha256Seal',
  audit_certificate: 'deliverableAuditCertificate',
  filing_cover_sheet: 'deliverableFilingCoverSheet',
  public_verify_url: 'deliverablePublicVerifyUrl',
};

const DELIVERABLE_STATUS_BADGE: Record<
  PostSignHandoverDeliverableStatus,
  {
    readonly variant: 'success' | 'secondary' | 'destructive' | 'outline';
    readonly key: 'statusReady' | 'statusPending' | 'statusFailed' | 'statusNotApplicable';
  }
> = {
  ready: { variant: 'success', key: 'statusReady' },
  pending: { variant: 'secondary', key: 'statusPending' },
  failed: { variant: 'destructive', key: 'statusFailed' },
  not_applicable: { variant: 'outline', key: 'statusNotApplicable' },
};

function defaultSelectedDeliverables(): ReadonlySet<PostSignHandoverDeliverableId> {
  return new Set(POST_SIGN_HANDOVER_DELIVERABLE_IDS);
}

function PostSignHandoverModalBody({
  onOpenChange,
  envelope,
  signers,
  orgName,
  origin,
  triggerRef,
  onCopyText = copyTextToClipboard,
}: Omit<PostSignHandoverModalProps, 'open'>) {
  const t = useTranslations('sign.postSignHandover');
  const common = useTranslations('common');
  const rawLocale = useLocale();
  const initialLocale: PostSignHandoverLocale = rawLocale.startsWith('en') ? 'en' : 'vi';

  const recipientId = useId();
  const noteId = useId();
  const checklistId = useId();

  const [messageLocale, setMessageLocale] = useState<PostSignHandoverLocale>(initialLocale);
  const [recipientName, setRecipientName] = useState('');
  const [customNote, setCustomNote] = useState('');
  const [selectedDeliverables, setSelectedDeliverables] = useState<
    ReadonlySet<PostSignHandoverDeliverableId>
  >(defaultSelectedDeliverables);
  const [statusMessage, setStatusMessage] = useState('');

  useEffect(() => {
    setMessageLocale(initialLocale);
    setRecipientName('');
    setCustomNote('');
    setSelectedDeliverables(defaultSelectedDeliverables());
    setStatusMessage('');
  }, [envelope.id, initialLocale]);

  const model = useMemo(
    () =>
      buildPostSignHandoverModel({
        envelope,
        signers,
        orgName,
        origin,
        locale: messageLocale,
      }),
    [envelope, signers, orgName, origin, messageLocale],
  );

  const emailMessage = useMemo(
    () =>
      buildPostSignHandoverEmail(model, {
        locale: messageLocale,
        recipientName,
        customNote,
        selectedDeliverables,
      }),
    [model, messageLocale, recipientName, customNote, selectedDeliverables],
  );

  const zaloMessage = useMemo(
    () =>
      buildPostSignHandoverZalo(model, {
        locale: messageLocale,
        recipientName,
        customNote,
        includeConfidentialDetails: false,
      }),
    [model, messageLocale, recipientName, customNote],
  );

  const handleOpenChange = (nextOpen: boolean) => {
    onOpenChange(nextOpen);
    if (!nextOpen && triggerRef?.current?.isConnected) {
      const target = triggerRef.current;
      window.setTimeout(() => {
        if (target.isConnected) target.focus();
      }, 0);
    }
  };

  const toggleDeliverable = (id: PostSignHandoverDeliverableId, checked: boolean) => {
    setSelectedDeliverables((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(id);
      } else {
        next.delete(id);
      }
      return next;
    });
  };

  const runCopy = async (text: string, successKey: 'copiedEmailStatus' | 'copiedZaloStatus' | 'copiedVerifyUrlStatus') => {
    try {
      const ok = await onCopyText(text);
      setStatusMessage(ok ? t(successKey) : t('copyFailedStatus'));
    } catch {
      setStatusMessage(t('copyFailedStatus'));
    }
  };

  return (
    <Dialog open={true} onOpenChange={handleOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        finalFocus={triggerRef}
        className="min-w-0 max-h-[92dvh] overflow-y-auto sm:max-w-4xl"
        data-testid="sign-post-sign-handover-modal"
      >
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">{t('dialogTitle')}</DialogTitle>
          <DialogDescription className="[overflow-wrap:anywhere]">
            {t('dialogDescription')}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          {/* Envelope summary bar */}
          <div className="flex flex-wrap items-start justify-between gap-2 rounded-xl border border-border bg-muted/20 p-3">
            <div className="min-w-0 space-y-1">
              <p
                className="text-sm font-semibold text-foreground [overflow-wrap:anywhere]"
                data-testid="sign-post-sign-handover-title"
              >
                {model.contractTitle}
              </p>
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                {model.contractCode ? (
                  <span className="font-mono [overflow-wrap:anywhere]">
                    {model.contractCode}
                  </span>
                ) : null}
                {model.completedAtIct ? (
                  <span
                    className="tabular-nums [overflow-wrap:anywhere]"
                    data-testid="sign-post-sign-handover-completed-at"
                  >
                    {model.completedAtIct}
                  </span>
                ) : null}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge variant="success" data-testid="sign-post-sign-handover-progress-badge">
                {t('readyCountBadge', {
                  ready: String(model.readyCount),
                  total: String(model.totalCount),
                })}
              </Badge>
              {model.isSealed ? (
                <Badge variant="outline">{t('sealedBadge')}</Badge>
              ) : null}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            {/* Left column: Deliverables checklist & composer inputs */}
            <div className="min-w-0 space-y-4 lg:col-span-5">
              <section
                aria-label={t('checklistTitle')}
                className="min-w-0 space-y-2.5 rounded-xl border border-border bg-card p-3.5"
                data-testid="sign-post-sign-handover-checklist"
              >
                <div className="space-y-0.5">
                  <h3 className="text-sm font-semibold text-foreground">
                    {t('checklistTitle')}
                  </h3>
                  <p className="text-xs text-muted-foreground">{t('checklistHint')}</p>
                </div>

                <ul className="space-y-2">
                  {model.deliverables.map((item) => {
                    const checked = item.ready && selectedDeliverables.has(item.id);
                    const checkboxId = `${checklistId}-${item.id}`;
                    return (
                      <li
                        key={item.id}
                        className="flex min-h-11 items-start justify-between gap-2 rounded-lg border border-border bg-muted/15 p-2.5"
                        data-testid={`sign-post-sign-handover-item-${item.id}`}
                      >
                        <div className="flex min-w-0 flex-1 items-start gap-2.5">
                          <Checkbox
                            id={checkboxId}
                            checked={checked}
                            disabled={!item.ready}
                            onCheckedChange={(next) =>
                              toggleDeliverable(item.id, next === true)
                            }
                            className="mt-0.5"
                            data-testid={`sign-post-sign-handover-checkbox-${item.id}`}
                          />
                          <div className="min-w-0 space-y-0.5">
                            <Label
                              htmlFor={checkboxId}
                              className="cursor-pointer text-xs font-medium text-foreground [overflow-wrap:anywhere]"
                            >
                              {t(DELIVERABLE_LABEL_KEYS[item.id])}
                            </Label>
                            {item.detail ? (
                              <p className="font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                                {item.detail}
                              </p>
                            ) : null}
                          </div>
                        </div>
                        <Badge
                          variant={DELIVERABLE_STATUS_BADGE[item.status].variant}
                          className="shrink-0"
                        >
                          {t(DELIVERABLE_STATUS_BADGE[item.status].key)}
                        </Badge>
                      </li>
                    );
                  })}
                </ul>
              </section>

              <section
                aria-label={t('composerOptionsTitle')}
                className="min-w-0 space-y-3 rounded-xl border border-border bg-muted/20 p-3.5"
                data-testid="sign-post-sign-handover-options"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-foreground">
                    {t('languageLabel')}
                  </span>
                  <div
                    role="group"
                    aria-label={t('languageLabel')}
                    className="flex items-center gap-1.5"
                  >
                    <Button
                      type="button"
                      size="sm"
                      variant={messageLocale === 'vi' ? 'default' : 'outline'}
                      className="min-h-11"
                      aria-pressed={messageLocale === 'vi'}
                      onClick={() => setMessageLocale('vi')}
                      data-testid="sign-post-sign-handover-lang-vi"
                    >
                      {t('langVi')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant={messageLocale === 'en' ? 'default' : 'outline'}
                      className="min-h-11"
                      aria-pressed={messageLocale === 'en'}
                      onClick={() => setMessageLocale('en')}
                      data-testid="sign-post-sign-handover-lang-en"
                    >
                      {t('langEn')}
                    </Button>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={recipientId} className="text-xs font-medium text-foreground">
                    {t('recipientLabel')}
                  </Label>
                  <Input
                    id={recipientId}
                    type="text"
                    value={recipientName}
                    maxLength={100}
                    placeholder={t('recipientPlaceholder')}
                    onChange={(e) => setRecipientName(e.target.value)}
                    className="min-h-11"
                    data-testid="sign-post-sign-handover-recipient-input"
                  />
                </div>

                <div className="space-y-1.5">
                  <Label htmlFor={noteId} className="text-xs font-medium text-foreground">
                    {t('noteLabel')}
                  </Label>
                  <Textarea
                    id={noteId}
                    rows={3}
                    value={customNote}
                    maxLength={300}
                    placeholder={t('notePlaceholder')}
                    onChange={(e) => setCustomNote(e.target.value)}
                    className="min-h-20 [overflow-wrap:anywhere]"
                    data-testid="sign-post-sign-handover-note-input"
                  />
                </div>
              </section>
            </div>

            {/* Right column: Email & Zalo previews + 1-click copy actions */}
            <div className="min-w-0 space-y-4 lg:col-span-7">
              <section
                aria-label={t('emailSectionTitle')}
                className="min-w-0 space-y-2.5 rounded-xl border border-border bg-card p-3.5"
                data-testid="sign-post-sign-handover-email-section"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-foreground">
                    {t('emailSectionTitle')}
                  </h3>
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    className="min-h-11"
                    onClick={() => void runCopy(emailMessage.fullText, 'copiedEmailStatus')}
                    data-testid="sign-post-sign-handover-copy-email-btn"
                  >
                    {t('copyEmailButton')}
                  </Button>
                </div>

                <div
                  className="min-w-0 space-y-2 rounded-lg border border-border bg-muted/20 p-3 text-xs"
                  data-testid="sign-post-sign-handover-email-preview"
                >
                  <p className="font-semibold text-foreground [overflow-wrap:anywhere]">
                    <span className="text-muted-foreground">{t('emailSubjectLabel')}: </span>
                    {emailMessage.subject}
                  </p>
                  <pre className="whitespace-pre-wrap font-sans text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]">
                    {emailMessage.body}
                  </pre>
                </div>
              </section>

              <section
                aria-label={t('zaloSectionTitle')}
                className="min-w-0 space-y-2.5 rounded-xl border border-border bg-card p-3.5"
                data-testid="sign-post-sign-handover-zalo-section"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 className="text-sm font-semibold text-foreground">
                      {t('zaloSectionTitle')}
                    </h3>
                    <Badge variant="outline" className="tabular-nums">
                      {zaloMessage.length}/{zaloMessage.maxLength}
                    </Badge>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    onClick={() => void runCopy(zaloMessage.text, 'copiedZaloStatus')}
                    data-testid="sign-post-sign-handover-copy-zalo-btn"
                  >
                    {t('copyZaloButton')}
                  </Button>
                </div>

                {zaloMessage.confidentialRedacted ? (
                  <Alert
                    className="border-warning/40 bg-warning/10"
                    data-testid="sign-post-sign-handover-zalo-confidential-alert"
                  >
                    <AlertTitle className="[overflow-wrap:anywhere]">
                      {t('confidentialZaloTitle')}
                    </AlertTitle>
                    <AlertDescription className="[overflow-wrap:anywhere]">
                      {t('confidentialZaloDescription')}
                    </AlertDescription>
                  </Alert>
                ) : null}

                <pre
                  className="min-w-0 whitespace-pre-wrap rounded-lg border border-border bg-muted/20 p-3 font-sans text-xs leading-relaxed text-foreground [overflow-wrap:anywhere]"
                  data-testid="sign-post-sign-handover-zalo-preview"
                >
                  {zaloMessage.text}
                </pre>
              </section>

              {statusMessage ? (
                <Alert role="status" aria-live="polite" data-testid="sign-post-sign-handover-status">
                  <AlertDescription className="[overflow-wrap:anywhere]">
                    {statusMessage}
                  </AlertDescription>
                </Alert>
              ) : null}
            </div>
          </div>
        </div>

        <DialogFooter className="flex-wrap gap-2">
          {model.verifyUrl ? (
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() =>
                void runCopy(model.verifyUrl ?? '', 'copiedVerifyUrlStatus')
              }
              data-testid="sign-post-sign-handover-copy-verify-btn"
            >
              {t('copyVerifyUrlButton')}
            </Button>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            className="min-h-11"
            onClick={() => handleOpenChange(false)}
            data-testid="sign-post-sign-handover-close-btn"
          >
            {common('close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export function PostSignHandoverModal({ open, ...rest }: PostSignHandoverModalProps) {
  if (!open) return null;
  return <PostSignHandoverModalBody {...rest} />;
}
