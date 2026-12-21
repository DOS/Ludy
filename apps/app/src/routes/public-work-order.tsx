// SPDX-License-Identifier: AGPL-3.0-only
// Zero-login Subcontractor / Freelancer Work Order Submission Page (/-/work-order#<token>, #11107, Wave 36A Slice 2).
// Token is read strictly from window.location.hash (never query string or localStorage) and sent only in
// the x-work-order-token header with Referrer-Policy: no-referrer. Zero raw HTML, strict https:// link validation,
// <= 10 MiB / max 5 file upload, and noindex meta.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  PROJECT_WORK_ORDER_DELIVERY_NOTE_MAX,
  PROJECT_WORK_ORDER_INVOICE_REF_MAX,
  PROJECT_WORK_ORDER_MAX_ATTACHMENTS_PER_SUBMISSION,
  PROJECT_WORK_ORDER_SUBMITTER_NAME_MAX,
  isStrictHttpsDeliverableUrl,
  vietnamToday,
  type ProjectWorkOrderBankInfo,
  type ProjectWorkOrderDeliverableLink,
  type ProjectWorkOrderPublicAttachmentResult,
  type ProjectWorkOrderPublicSubmitResult,
  type ProjectWorkOrderPublicViewResult,
} from '@ludy/kernel-contract';
import {
  useEffect,
  useId,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type FormEvent,
} from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { Textarea } from '@ludy/ui/components/textarea';
import { SafeRoadmapMarkdown } from '../components/roadmap-markdown.tsx';
import { ErrorText, PageSkeleton, ScreenTitle } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { addNoindexMeta } from '../lib/minutes-link.ts';
import {
  deletePublicWorkOrderAttachment,
  formatWorkOrderFileSize,
  formatWorkOrderInputAmount,
  isValidWorkOrderAmountInput,
  loadPublicWorkOrderView,
  safeWorkOrderDeliverableUrl,
  submitPublicWorkOrder,
  subscribeToWorkOrderHash,
  uploadPublicWorkOrderAttachment,
  validateWorkOrderAttachmentFile,
  workOrderTokenOfHash,
  type PublicWorkOrderViewResult,
} from '../lib/project-work-orders.ts';
import { formatDecimalMoney } from '../lib/projects-time.ts';
import { publicErrorMessage } from '../lib/public-errors.ts';

const MAX_DELIVERABLE_LINKS = 10;

export type PublicWorkOrderState =
  | { kind: 'loading' }
  | { kind: 'ok'; view: ProjectWorkOrderPublicViewResult }
  | { kind: 'invalid' }
  | { kind: 'rateLimited' }
  | { kind: 'error' };

interface LinkDraftRow {
  id: string;
  url: string;
  label: string;
}

interface UploadedAttachmentItem {
  id: string;
  filename: string;
  sizeBytes: number;
}

export function PublicWorkOrderView({
  state,
  token = '',
  onRetry,
  onInvalidLink,
  onAttachmentUploaded,
  onAttachmentDeleted,
  initialSubmittedResult = null,
}: {
  state: PublicWorkOrderState;
  token?: string | undefined;
  onRetry?: (() => void) | undefined;
  onInvalidLink?: (() => void) | undefined;
  onAttachmentUploaded?: ((attachment: ProjectWorkOrderPublicAttachmentResult['attachment']) => void) | undefined;
  onAttachmentDeleted?: ((attachmentId: string) => void) | undefined;
  initialSubmittedResult?: ProjectWorkOrderPublicSubmitResult | null | undefined;
}) {
  const t = useTranslations('projects.workOrders.public');
  const tRoot = useTranslations('projects.workOrders');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const idPrefix = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const linkIdSeqRef = useRef(0);

  const view = state.kind === 'ok' ? state.view : null;
  const wo = view?.workOrder ?? null;
  const formatDay = (iso: string) => f.date(vietnamToday(new Date(iso)));

  const [submitterName, setSubmitterName] = useState(wo?.vendorName ?? '');
  const [claimedAmount, setClaimedAmount] = useState(formatWorkOrderInputAmount(wo?.agreedAmount));
  const [invoiceRef, setInvoiceRef] = useState('');
  const [deliveryNote, setDeliveryNote] = useState('');
  const [links, setLinks] = useState<LinkDraftRow[]>([]);
  const [attachments, setAttachments] = useState<UploadedAttachmentItem[]>(() =>
    view
      ? view.attachments
          .filter((a) => a.submissionId === null)
          .slice(0, PROJECT_WORK_ORDER_MAX_ATTACHMENTS_PER_SUBMISSION)
          .map((a) => ({ id: a.id, filename: a.filename, sizeBytes: a.sizeBytes }))
      : [],
  );
  // Tracks unlinked uploads stored on the server for this round so the 5-file pending quota
  // stays accurate across uploads and deletions (DELETE /api/projects/work-order/attachments/:id).
  const [serverPendingUploads, setServerPendingUploads] = useState<number>(() =>
    view ? view.attachments.filter((a) => a.submissionId === null).length : 0,
  );
  const [deletingAttachmentId, setDeletingAttachmentId] = useState<string | null>(null);
  const [bankName, setBankName] = useState('');
  const [accountNumber, setAccountNumber] = useState('');
  const [accountHolder, setAccountHolder] = useState('');
  const [bankBranch, setBankBranch] = useState('');

  const [uploadingFileName, setUploadingFileName] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submittedResult, setSubmittedResult] =
    useState<ProjectWorkOrderPublicSubmitResult | null>(initialSubmittedResult);

  const viewIdentity = wo ? `${token}:${wo.id}:${wo.status}:${view?.submissions.length ?? 0}` : token;
  const viewIdentityRef = useRef(viewIdentity);
  viewIdentityRef.current = viewIdentity;

  useEffect(() => {
    if (!view || !wo) return;
    setSubmitterName(wo.vendorName);
    setClaimedAmount(formatWorkOrderInputAmount(wo.agreedAmount));
    setInvoiceRef('');
    setDeliveryNote('');
    setLinks([]);
    const pendingFromServer = view.attachments.filter((a) => a.submissionId === null);
    setAttachments(
      pendingFromServer
        .slice(0, PROJECT_WORK_ORDER_MAX_ATTACHMENTS_PER_SUBMISSION)
        .map((a) => ({ id: a.id, filename: a.filename, sizeBytes: a.sizeBytes })),
    );
    setServerPendingUploads(pendingFromServer.length);
    setDeletingAttachmentId(null);
    setUploadingFileName(null);
    setBankName('');
    setAccountNumber('');
    setAccountHolder('');
    setBankBranch('');
    setUploadError(null);
    setValidationError(null);
    setSubmitError(null);
    setSubmittedResult(initialSubmittedResult);
  }, [viewIdentity]);

  const latestRevisionFeedback =
    wo?.status === 'revision_requested'
      ? (view?.submissions.find((s) => s.decision === 'revision_requested' && s.decisionNote)
          ?.decisionNote ?? null)
      : null;

  const latestSubmittedSummary =
    submittedResult?.submission ??
    (wo?.status === 'submitted' ? (view?.submissions[0] ?? null) : null);

  const handleAddLinkRow = () => {
    if (links.length >= MAX_DELIVERABLE_LINKS) return;
    linkIdSeqRef.current += 1;
    setLinks((prev) => [...prev, { id: `link-${linkIdSeqRef.current}`, url: '', label: '' }]);
  };

  const handleRemoveLinkRow = (id: string) => {
    setLinks((prev) => prev.filter((item) => item.id !== id));
    setValidationError(null);
  };

  const handleUpdateLinkRow = (id: string, field: 'url' | 'label', value: string) => {
    setLinks((prev) => prev.map((item) => (item.id === id ? { ...item, [field]: value } : item)));
    setValidationError(null);
  };

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const selectedFiles = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = '';
    if (selectedFiles.length === 0 || !token.trim() || deletingAttachmentId !== null) return;

    setUploadError(null);
    let currentServerCount = Math.max(attachments.length, serverPendingUploads);

    for (const file of selectedFiles) {
      if (currentServerCount >= PROJECT_WORK_ORDER_MAX_ATTACHMENTS_PER_SUBMISSION) {
        setUploadError(
          t('uploadMaxFilesError', {
            max: String(PROJECT_WORK_ORDER_MAX_ATTACHMENTS_PER_SUBMISSION),
          }),
        );
        break;
      }

      const clientErr = validateWorkOrderAttachmentFile(file);
      if (clientErr === 'empty') {
        setUploadError(t('uploadEmptyError'));
        continue;
      }
      if (clientErr === 'tooLarge') {
        setUploadError(t('uploadTooLargeError', { name: file.name }));
        continue;
      }
      if (clientErr === 'unsupportedType') {
        setUploadError(t('uploadUnsupportedTypeError', { name: file.name }));
        continue;
      }

      setUploadingFileName(file.name);
      const startedIdentity = viewIdentityRef.current;
      try {
        const res = await uploadPublicWorkOrderAttachment(token, file);
        if (viewIdentityRef.current !== startedIdentity) return;
        if (res.kind === 'ok') {
          currentServerCount += 1;
          setServerPendingUploads((prev) => prev + 1);
          setAttachments((prev) => [
            ...prev,
            {
              id: res.attachment.id,
              filename: res.attachment.filename,
              sizeBytes: res.attachment.sizeBytes,
            },
          ]);
          onAttachmentUploaded?.(res.attachment);
        } else if (res.kind === 'invalidLink') {
          setUploadError(t('invalid'));
          onInvalidLink?.();
          break;
        } else if (res.kind === 'rateLimited') {
          setUploadError(t('rateLimited'));
          break;
        } else {
          setUploadError(
            publicErrorMessage(res.code ? { code: res.code } : null, t('uploadGenericError')),
          );
          break;
        }
      } catch (err) {
        if (viewIdentityRef.current !== startedIdentity) return;
        setUploadError(publicErrorMessage(err, t('uploadGenericError')));
        break;
      } finally {
        if (viewIdentityRef.current === startedIdentity) {
          setUploadingFileName(null);
        }
      }
    }
  };

  const handleRemoveAttachment = async (att: UploadedAttachmentItem) => {
    if (!token.trim() || deletingAttachmentId !== null || uploadingFileName !== null || submitting) {
      return;
    }
    const startedIdentity = viewIdentityRef.current;
    setUploadError(null);
    setDeletingAttachmentId(att.id);
    try {
      const res = await deletePublicWorkOrderAttachment(token, att.id);
      if (viewIdentityRef.current !== startedIdentity) return;
      if (res.kind === 'ok' || res.kind === 'notFound') {
        setAttachments((prev) => prev.filter((item) => item.id !== att.id));
        setServerPendingUploads((prev) => Math.max(0, prev - 1));
        onAttachmentDeleted?.(att.id);
      } else if (res.kind === 'invalidLink') {
        setUploadError(t('invalid'));
        onInvalidLink?.();
      } else if (res.kind === 'rateLimited') {
        setUploadError(t('rateLimited'));
      } else {
        setUploadError(
          publicErrorMessage(res.code ? { code: res.code } : null, t('deleteAttachmentError')),
        );
      }
    } catch (err) {
      if (viewIdentityRef.current !== startedIdentity) return;
      setUploadError(publicErrorMessage(err, t('deleteAttachmentError')));
    } finally {
      if (viewIdentityRef.current === startedIdentity) {
        setDeletingAttachmentId(null);
      }
    }
  };

  const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (
      !token.trim() ||
      !wo ||
      !wo.canSubmit ||
      submitting ||
      uploadingFileName !== null ||
      deletingAttachmentId !== null
    ) {
      return;
    }

    setValidationError(null);
    setSubmitError(null);

    const trimmedAmount = claimedAmount.trim();
    if (!isValidWorkOrderAmountInput(trimmedAmount)) {
      setValidationError(t('amountInvalidError'));
      return;
    }

    const parsedLinks: ProjectWorkOrderDeliverableLink[] = [];
    for (const row of links) {
      const trimmedUrl = row.url.trim();
      const trimmedLabel = row.label.trim();
      if (trimmedUrl === '' && trimmedLabel === '') continue;
      if (!isStrictHttpsDeliverableUrl(trimmedUrl)) {
        setValidationError(t('invalidHttpsUrlError'));
        return;
      }
      parsedLinks.push({
        url: trimmedUrl,
        ...(trimmedLabel ? { label: trimmedLabel } : {}),
      });
    }

    const trimmedBankName = bankName.trim();
    const trimmedAcctNum = accountNumber.trim();
    const trimmedAcctHolder = accountHolder.trim();
    const trimmedBranch = bankBranch.trim();
    const hasAnyBank =
      trimmedBankName !== '' ||
      trimmedAcctNum !== '' ||
      trimmedAcctHolder !== '' ||
      trimmedBranch !== '';
    let bankInfo: ProjectWorkOrderBankInfo | null = null;
    if (hasAnyBank) {
      if (!trimmedBankName || !trimmedAcctNum || !trimmedAcctHolder) {
        setValidationError(t('bankInfoIncompleteError'));
        return;
      }
      bankInfo = {
        bankName: trimmedBankName,
        accountNumber: trimmedAcctNum,
        accountHolder: trimmedAcctHolder,
        ...(trimmedBranch ? { branch: trimmedBranch } : {}),
      };
    }

    const trimmedNote = deliveryNote.trim();
    const trimmedRef = invoiceRef.trim();
    const trimmedSubmitter = submitterName.trim();

    setSubmitting(true);
    try {
      const res = await submitPublicWorkOrder(token, {
        claimedAmount: trimmedAmount,
        deliveryNote: trimmedNote || null,
        deliverableLinks: parsedLinks,
        bankInfo,
        invoiceRef: trimmedRef || null,
        submitterName: trimmedSubmitter || null,
        attachmentIds: attachments.map((a) => a.id),
      });
      if (res.kind === 'ok') {
        setSubmittedResult(res.result);
      } else if (res.kind === 'invalidLink') {
        setSubmitError(t('invalid'));
        onInvalidLink?.();
      } else if (res.kind === 'rateLimited') {
        setSubmitError(t('rateLimited'));
      } else {
        setSubmitError(
          publicErrorMessage(res.code ? { code: res.code } : null, t('submitGenericError')),
        );
      }
    } catch (err) {
      setSubmitError(publicErrorMessage(err, t('submitGenericError')));
    } finally {
      setSubmitting(false);
    }
  };

  const isConfirmedView =
    submittedResult !== null || (wo !== null && wo.status === 'submitted' && !wo.canSubmit);

  return (
    <main
      className="mx-auto min-h-screen max-w-2xl space-y-6 bg-background px-4 py-6 text-foreground"
      data-testid="public-work-order-page"
    >
      <ScreenTitle name={wo ? wo.title : t('heading')} />

      {!wo && (
        <header className="space-y-1">
          <h1 className="break-words text-xl font-semibold text-foreground">{t('heading')}</h1>
        </header>
      )}

      {state.kind === 'loading' && (
        <div data-testid="public-work-order-loading">
          <PageSkeleton />
        </div>
      )}

      {state.kind === 'invalid' && (
        <div
          className="space-y-2 rounded-lg border border-border bg-card p-6 text-sm text-muted-foreground"
          role="alert"
          data-testid="public-work-order-invalid"
        >
          <p className="font-medium text-foreground">{t('invalid')}</p>
          <p>{t('invalidHint')}</p>
        </div>
      )}

      {state.kind === 'rateLimited' && (
        <div
          className="space-y-3 rounded-lg border border-border bg-card p-6"
          data-testid="public-work-order-rate-limited"
        >
          <ErrorText>{t('rateLimited')}</ErrorText>
          {onRetry && (
            <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retryBtn')}
            </Button>
          )}
        </div>
      )}

      {state.kind === 'error' && (
        <div
          className="space-y-3 rounded-lg border border-border bg-card p-6"
          data-testid="public-work-order-error"
        >
          <ErrorText>{t('error')}</ErrorText>
          {onRetry && (
            <Button type="button" variant="outline" className="min-h-11" onClick={onRetry}>
              {t('retryBtn')}
            </Button>
          )}
        </div>
      )}

      {view && wo && (
        <article className="space-y-4">
          {/* Header summary */}
          <header className="space-y-3 rounded-xl border border-border bg-card px-5 py-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="min-w-0 space-y-0.5">
                <p
                  className="text-xs font-medium text-muted-foreground"
                  data-testid="public-work-order-org"
                >
                  {t('issuedBy', { org: view.orgName, project: view.projectName })}
                </p>
                <h1
                  className="break-words text-lg font-semibold text-foreground"
                  data-testid="public-work-order-title"
                >
                  {wo.title}
                </h1>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Badge
                  variant={
                    wo.status === 'submitted' || submittedResult !== null
                      ? 'success'
                      : wo.status === 'revision_requested'
                        ? 'warning'
                        : 'brand'
                  }
                  data-testid="public-work-order-status"
                >
                  {submittedResult !== null
                    ? tRoot('status.submitted')
                    : tRoot(`status.${wo.status}`)}
                </Badge>
                {wo.linkExpiresAt && (
                  <Badge variant="outline" data-testid="public-work-order-expiry">
                    {t('expiresOn', { date: formatDay(wo.linkExpiresAt) })}
                  </Badge>
                )}
              </div>
            </div>

            <dl className="grid grid-cols-2 gap-3 border-t border-border pt-3 text-xs sm:grid-cols-3">
              <div>
                <dt className="text-muted-foreground">{t('vendorLabel')}</dt>
                <dd className="mt-0.5 font-medium text-foreground">{wo.vendorName}</dd>
                <dd className="text-muted-foreground">{tRoot(`vendorKinds.${wo.vendorKind}`)}</dd>
              </div>
              <div>
                <dt className="text-muted-foreground">{t('agreedAmountLabel')}</dt>
                <dd
                  className="mt-0.5 font-semibold text-foreground tabular-nums"
                  data-testid="public-work-order-agreed-amount"
                >
                  {formatDecimalMoney(wo.agreedAmount, locale)} {wo.currency}
                </dd>
                <dd className="text-muted-foreground">
                  {tRoot('vatBadge', {
                    rate: wo.vatRate === 'KCT' ? tRoot('vatKctShort') : wo.vatRate,
                  })}
                </dd>
              </div>
              {wo.dueOn && (
                <div>
                  <dt className="text-muted-foreground">{t('dueOnLabel')}</dt>
                  <dd className="mt-0.5 font-medium text-foreground tabular-nums">
                    {f.date(`${wo.dueOn}T00:00:00Z`)}
                  </dd>
                </div>
              )}
            </dl>
          </header>

          {/* Scope of work */}
          {wo.scopeMd && (
            <Card>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">
                  <h2>{t('scopeTitle')}</h2>
                </CardTitle>
              </CardHeader>
              <CardContent data-testid="public-work-order-scope">
                <SafeRoadmapMarkdown markdown={wo.scopeMd} />
              </CardContent>
            </Card>
          )}

          {/* Revision feedback banner */}
          {wo.status === 'revision_requested' && submittedResult === null && (
            <Alert
              className="border-warning/40 bg-warning/10"
              data-testid="public-work-order-revision-banner"
            >
              <AlertTitle className="text-xs font-semibold text-warning">
                {t('revisionBannerTitle')}
              </AlertTitle>
              <AlertDescription className="text-xs text-foreground">
                {latestRevisionFeedback ?? t('revisionBannerFallback')}
              </AlertDescription>
            </Alert>
          )}

          {/* Post-submission confirmation screen */}
          {isConfirmedView ? (
            <Card className="border-success/40" data-testid="public-work-order-submitted">
              <CardHeader className="space-y-2">
                <div className="flex flex-wrap items-center gap-2">
                  <Badge variant="success">{t('submittedConfirmedBadge')}</Badge>
                </div>
                <CardTitle className="text-base">
                  <h2>{t('submittedTitle')}</h2>
                </CardTitle>
                <CardDescription>{t('submittedBody')}</CardDescription>
              </CardHeader>
              {latestSubmittedSummary && (
                <CardContent className="space-y-1.5 text-xs text-muted-foreground">
                  <p className="font-medium text-foreground tabular-nums">
                    {t('submittedSummaryLine', {
                      round: String(latestSubmittedSummary.roundNo),
                      amount: formatDecimalMoney(latestSubmittedSummary.claimedAmount, locale),
                      currency: wo.currency,
                    })}
                  </p>
                  {submittedResult && (
                    <p>
                      {t('submittedAttachmentsLinksLine', {
                        files: String(submittedResult.linkedAttachmentIds.length),
                        links: String(submittedResult.submission.deliverableLinks.length),
                      })}
                    </p>
                  )}
                </CardContent>
              )}
            </Card>
          ) : (
            wo.canSubmit && (
              <Card>
                <CardHeader>
                  <CardTitle className="text-base">
                    <h2>{t('submitFormTitle')}</h2>
                  </CardTitle>
                  <CardDescription>{t('submitFormDesc')}</CardDescription>
                </CardHeader>
                <CardContent>
                  <form
                    noValidate
                    onSubmit={handleSubmit}
                    className="space-y-4"
                    data-testid="public-work-order-form"
                  >
                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1">
                        <Label htmlFor={`${idPrefix}-submitter-name`} className="text-xs">
                          {t('submitterNameLabel')}
                        </Label>
                        <Input
                          id={`${idPrefix}-submitter-name`}
                          type="text"
                          maxLength={PROJECT_WORK_ORDER_SUBMITTER_NAME_MAX}
                          value={submitterName}
                          placeholder={t('submitterNamePlaceholder')}
                          onChange={(e) => setSubmitterName(e.target.value)}
                          className="min-h-11 text-sm"
                          data-testid="public-work-order-submitter-input"
                        />
                      </div>

                      <div className="space-y-1">
                        <Label htmlFor={`${idPrefix}-claimed-amount`} className="text-xs">
                          {t('claimedAmountLabel', { currency: wo.currency })}
                        </Label>
                        <Input
                          id={`${idPrefix}-claimed-amount`}
                          type="text"
                          inputMode="decimal"
                          value={claimedAmount}
                          onChange={(e) => {
                            setValidationError(null);
                            setClaimedAmount(e.target.value);
                          }}
                          className="min-h-11 text-sm tabular-nums"
                          data-testid="public-work-order-claimed-amount-input"
                        />
                      </div>

                      <div className="space-y-1 sm:col-span-2">
                        <Label htmlFor={`${idPrefix}-invoice-ref`} className="text-xs">
                          {t('invoiceRefLabel')}
                        </Label>
                        <Input
                          id={`${idPrefix}-invoice-ref`}
                          type="text"
                          maxLength={PROJECT_WORK_ORDER_INVOICE_REF_MAX}
                          value={invoiceRef}
                          placeholder={t('invoiceRefPlaceholder')}
                          onChange={(e) => setInvoiceRef(e.target.value)}
                          className="min-h-11 text-sm"
                          data-testid="public-work-order-invoice-ref-input"
                        />
                      </div>

                      <div className="space-y-1 sm:col-span-2">
                        <Label htmlFor={`${idPrefix}-delivery-note`} className="text-xs">
                          {t('deliveryNoteLabel')}
                        </Label>
                        <Textarea
                          id={`${idPrefix}-delivery-note`}
                          rows={4}
                          maxLength={PROJECT_WORK_ORDER_DELIVERY_NOTE_MAX}
                          value={deliveryNote}
                          placeholder={t('deliveryNotePlaceholder')}
                          onChange={(e) => setDeliveryNote(e.target.value)}
                          className="text-sm"
                          data-testid="public-work-order-delivery-note-input"
                        />
                      </div>
                    </div>

                    {/* Dynamic https:// deliverable links */}
                    <section className="space-y-2 rounded-lg border border-border bg-muted/15 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h3 className="text-xs font-semibold text-foreground">
                          {t('deliverableLinksSectionTitle')}
                        </h3>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 text-xs md:min-h-9"
                          disabled={links.length >= MAX_DELIVERABLE_LINKS}
                          onClick={handleAddLinkRow}
                          data-testid="public-work-order-add-link-btn"
                        >
                          {t('addLinkBtn')}
                        </Button>
                      </div>

                      {links.length === 0 ? (
                        <p className="text-xs text-muted-foreground">{t('linksHint')}</p>
                      ) : (
                        <ul className="space-y-2">
                          {links.map((row, index) => (
                            <li
                              key={row.id}
                              className="grid gap-2 sm:grid-cols-[1fr_10rem_auto]"
                              data-testid={`public-work-order-link-row-${index}`}
                            >
                              <Input
                                type="url"
                                value={row.url}
                                aria-label={t('linkUrlAria', { index: String(index + 1) })}
                                placeholder="https://drive.google.com/..."
                                onChange={(e) => handleUpdateLinkRow(row.id, 'url', e.target.value)}
                                className="min-h-11 text-xs"
                                data-testid={`public-work-order-link-url-${index}`}
                              />
                              <Input
                                type="text"
                                maxLength={120}
                                value={row.label}
                                aria-label={t('linkLabelAria', { index: String(index + 1) })}
                                placeholder={t('linkLabelPlaceholder')}
                                onChange={(e) =>
                                  handleUpdateLinkRow(row.id, 'label', e.target.value)
                                }
                                className="min-h-11 text-xs"
                                data-testid={`public-work-order-link-label-${index}`}
                              />
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="min-h-11 text-xs text-destructive hover:text-destructive"
                                onClick={() => handleRemoveLinkRow(row.id)}
                                data-testid={`public-work-order-remove-link-${index}`}
                              >
                                {t('removeBtn')}
                              </Button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </section>

                    {/* File upload dropzone */}
                    <section className="space-y-2 rounded-lg border border-border bg-muted/15 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="space-y-0.5">
                          <h3 className="text-xs font-semibold text-foreground">
                            {t('attachmentsSectionTitle', {
                              count: String(attachments.length),
                              max: String(PROJECT_WORK_ORDER_MAX_ATTACHMENTS_PER_SUBMISSION),
                            })}
                          </h3>
                          <p className="text-xs text-muted-foreground">{t('attachmentsHint')}</p>
                        </div>

                        <input
                          ref={fileInputRef}
                          id={`${idPrefix}-file-input`}
                          type="file"
                          multiple
                          hidden
                          tabIndex={-1}
                          aria-hidden="true"
                          aria-label={t('selectFilesBtn')}
                          accept=".pdf,.jpg,.jpeg,.png,.webp,.zip,application/pdf,image/jpeg,image/png,image/webp,application/zip"
                          disabled={
                            uploadingFileName !== null ||
                            deletingAttachmentId !== null ||
                            Math.max(attachments.length, serverPendingUploads) >=
                              PROJECT_WORK_ORDER_MAX_ATTACHMENTS_PER_SUBMISSION
                          }
                          onChange={(e) => void handleFileChange(e)}
                          data-testid="public-work-order-file-input"
                        />
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className="min-h-11 text-xs md:min-h-9"
                          loading={uploadingFileName !== null}
                          disabled={
                            uploadingFileName !== null ||
                            deletingAttachmentId !== null ||
                            Math.max(attachments.length, serverPendingUploads) >=
                              PROJECT_WORK_ORDER_MAX_ATTACHMENTS_PER_SUBMISSION
                          }
                          onClick={() => fileInputRef.current?.click()}
                          data-testid="public-work-order-upload-btn"
                        >
                          {uploadingFileName !== null
                            ? t('uploadingFileBtn', { name: uploadingFileName })
                            : t('selectFilesBtn')}
                        </Button>
                      </div>

                      {uploadError && (
                        <p
                          role="alert"
                          className="text-xs text-destructive"
                          data-testid="public-work-order-upload-error"
                        >
                          {uploadError}
                        </p>
                      )}

                      {attachments.length > 0 && (
                        <ul className="space-y-1.5" data-testid="public-work-order-attachments-list">
                          {attachments.map((att) => (
                            <li
                              key={att.id}
                              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card px-2.5 py-1.5 text-xs"
                            >
                              <div className="min-w-0">
                                <p className="truncate font-medium text-foreground">
                                  {att.filename}
                                </p>
                                <p className="text-muted-foreground tabular-nums">
                                  {formatWorkOrderFileSize(att.sizeBytes)}
                                </p>
                              </div>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="min-h-11 min-w-11 text-xs text-destructive hover:text-destructive"
                                loading={deletingAttachmentId === att.id}
                                disabled={
                                  deletingAttachmentId !== null ||
                                  uploadingFileName !== null ||
                                  submitting
                                }
                                aria-label={t('removeFileAria', { name: att.filename })}
                                onClick={() => void handleRemoveAttachment(att)}
                                data-testid={`public-work-order-remove-file-${att.id}`}
                              >
                                {deletingAttachmentId === att.id ? t('removingFileBtn') : t('removeBtn')}
                              </Button>
                            </li>
                          ))}
                        </ul>
                      )}
                    </section>

                    {/* Optional bank transfer info */}
                    <section className="space-y-2 rounded-lg border border-border bg-muted/15 p-3">
                      <div className="space-y-0.5">
                        <h3 className="text-xs font-semibold text-foreground">
                          {t('bankSectionTitle')}
                        </h3>
                        <p className="text-xs text-muted-foreground">{t('bankSectionHint')}</p>
                      </div>

                      <div className="grid gap-2.5 sm:grid-cols-2">
                        <div className="space-y-1">
                          <Label htmlFor={`${idPrefix}-bank-name`} className="text-xs">
                            {t('bankNameLabel')}
                          </Label>
                          <Input
                            id={`${idPrefix}-bank-name`}
                            type="text"
                            maxLength={120}
                            value={bankName}
                            placeholder={t('bankNamePlaceholder')}
                            onChange={(e) => {
                              setValidationError(null);
                              setBankName(e.target.value);
                            }}
                            className="min-h-11 text-xs"
                            data-testid="public-work-order-bank-name-input"
                          />
                        </div>

                        <div className="space-y-1">
                          <Label htmlFor={`${idPrefix}-account-number`} className="text-xs">
                            {t('accountNumberLabel')}
                          </Label>
                          <Input
                            id={`${idPrefix}-account-number`}
                            type="text"
                            maxLength={64}
                            value={accountNumber}
                            placeholder={t('accountNumberPlaceholder')}
                            onChange={(e) => {
                              setValidationError(null);
                              setAccountNumber(e.target.value);
                            }}
                            className="min-h-11 text-xs tabular-nums"
                            data-testid="public-work-order-account-number-input"
                          />
                        </div>

                        <div className="space-y-1">
                          <Label htmlFor={`${idPrefix}-account-holder`} className="text-xs">
                            {t('accountHolderLabel')}
                          </Label>
                          <Input
                            id={`${idPrefix}-account-holder`}
                            type="text"
                            maxLength={120}
                            value={accountHolder}
                            placeholder={t('accountHolderPlaceholder')}
                            onChange={(e) => {
                              setValidationError(null);
                              setAccountHolder(e.target.value);
                            }}
                            className="min-h-11 text-xs"
                            data-testid="public-work-order-account-holder-input"
                          />
                        </div>

                        <div className="space-y-1">
                          <Label htmlFor={`${idPrefix}-bank-branch`} className="text-xs">
                            {t('bankBranchLabel')}
                          </Label>
                          <Input
                            id={`${idPrefix}-bank-branch`}
                            type="text"
                            maxLength={120}
                            value={bankBranch}
                            placeholder={t('bankBranchPlaceholder')}
                            onChange={(e) => setBankBranch(e.target.value)}
                            className="min-h-11 text-xs"
                            data-testid="public-work-order-bank-branch-input"
                          />
                        </div>
                      </div>
                    </section>

                    {validationError && (
                      <p
                        role="alert"
                        className="text-xs text-destructive"
                        data-testid="public-work-order-validation-error"
                      >
                        {validationError}
                      </p>
                    )}
                    {submitError && <ErrorText>{submitError}</ErrorText>}

                    <Button
                      type="submit"
                      className="min-h-11 w-full"
                      loading={submitting}
                      disabled={submitting || uploadingFileName !== null || deletingAttachmentId !== null}
                      data-testid="public-work-order-submit-btn"
                    >
                      {submitting ? t('submittingBtn') : t('submitBtn')}
                    </Button>
                  </form>
                </CardContent>
              </Card>
            )
          )}

          {/* Previous submission rounds history */}
          {view.submissions.length > 0 && (
            <Card data-testid="public-work-order-history">
              <CardHeader className="pb-2">
                <CardTitle className="text-sm">
                  <h2>{t('historyTitle', { count: String(view.submissions.length) })}</h2>
                </CardTitle>
              </CardHeader>
              <CardContent>
                <ul className="space-y-2.5 text-xs">
                  {view.submissions.map((sub) => (
                    <li
                      key={sub.id}
                      className="space-y-1 rounded-lg border border-border bg-muted/15 p-3"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant="secondary">
                            {tRoot('roundBadge', { round: String(sub.roundNo) })}
                          </Badge>
                          <Badge
                            variant={
                              sub.decision === 'accepted'
                                ? 'success'
                                : sub.decision === 'revision_requested'
                                  ? 'warning'
                                  : 'brand'
                            }
                          >
                            {tRoot(`submissionDecisions.${sub.decision}`)}
                          </Badge>
                        </div>
                        <span className="text-muted-foreground tabular-nums">
                          {f.dateTime(sub.createdAt)}
                        </span>
                      </div>
                      <p className="font-medium text-foreground tabular-nums">
                        {formatDecimalMoney(sub.claimedAmount, locale)} {wo.currency}
                      </p>
                      {sub.deliveryNote && (
                        <p className="whitespace-pre-wrap break-words text-muted-foreground">
                          {sub.deliveryNote}
                        </p>
                      )}
                      {sub.deliverableLinks.length > 0 && (
                        <ul className="space-y-1.5">
                          {sub.deliverableLinks.map((link, idx) => {
                            const safeHref = safeWorkOrderDeliverableUrl(link.url);
                            if (!safeHref) return null;
                            return (
                              <li key={`${sub.id}-hlink-${idx}`}>
                                <a
                                  href={safeHref}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="inline-flex min-h-11 items-center break-all text-primary underline underline-offset-4 md:min-h-6"
                                >
                                  {link.label ?? safeHref}
                                </a>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                      {sub.decisionNote && (
                        <p className="rounded bg-card p-2 text-foreground">
                          <strong className="font-medium">{tRoot('managerNotePrefix')}</strong>{' '}
                          {sub.decisionNote}
                        </p>
                      )}
                    </li>
                  ))}
                </ul>
              </CardContent>
            </Card>
          )}
        </article>
      )}
    </main>
  );
}

export function PublicWorkOrderPage({ token }: { token: string }) {
  useEffect(() => addNoindexMeta(document), []);
  const queryClient = useQueryClient();

  const query = useQuery({
    queryKey: ['projects.workOrders.public.view', token],
    queryFn: () => loadPublicWorkOrderView(token),
    enabled: token.trim().length > 0,
    retry: false,
    staleTime: 30_000,
  });

  const handleAttachmentUploaded = (
    attachment: ProjectWorkOrderPublicAttachmentResult['attachment'],
  ) => {
    queryClient.setQueryData<PublicWorkOrderViewResult>(
      ['projects.workOrders.public.view', token],
      (prev) => {
        if (!prev || prev.kind !== 'ok') return prev;
        if (prev.view.attachments.some((item) => item.id === attachment.id)) return prev;
        return {
          ...prev,
          view: {
            ...prev.view,
            attachments: [
              ...prev.view.attachments,
              {
                id: attachment.id,
                submissionId: attachment.submissionId,
                filename: attachment.filename,
                contentType: attachment.contentType,
                sizeBytes: attachment.sizeBytes,
                createdAt: attachment.createdAt,
              },
            ],
          },
        };
      },
    );
  };

  const handleAttachmentDeleted = (attachmentId: string) => {
    queryClient.setQueryData<PublicWorkOrderViewResult>(
      ['projects.workOrders.public.view', token],
      (prev) => {
        if (!prev || prev.kind !== 'ok') return prev;
        return {
          ...prev,
          view: {
            ...prev.view,
            attachments: prev.view.attachments.filter((item) => item.id !== attachmentId),
          },
        };
      },
    );
  };

  let state: PublicWorkOrderState;
  if (token.trim().length === 0) {
    state = { kind: 'invalid' };
  } else if (query.isPending) {
    state = { kind: 'loading' };
  } else if (query.isError) {
    state = { kind: 'error' };
  } else if (query.data.kind === 'invalid') {
    state = { kind: 'invalid' };
  } else if (query.data.kind === 'rateLimited') {
    state = { kind: 'rateLimited' };
  } else {
    state = { kind: 'ok', view: query.data.view };
  }

  return (
    <PublicWorkOrderView
      key={token}
      state={state}
      token={token}
      onRetry={() => void query.refetch()}
      onInvalidLink={() => void query.refetch()}
      onAttachmentUploaded={handleAttachmentUploaded}
      onAttachmentDeleted={handleAttachmentDeleted}
    />
  );
}

export function PublicWorkOrderHashPage() {
  const token = useSyncExternalStore(subscribeToWorkOrderHash, workOrderTokenOfHash, () => null);
  return <PublicWorkOrderPage token={token ?? ''} />;
}
