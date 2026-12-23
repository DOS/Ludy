// SPDX-License-Identifier: AGPL-3.0-only
// Accounting Partner Connect Finance Inbox panel (#11953, Refs #11267, ADR-0070):
// Surfaces incoming partner document requests (with due date, partner name, linked bank-line context,
// and 1-click upload/fulfill) and partner-originated journal/reconciliation proposals routed through
// Ludy's human approval queue. Auto-hides completely when the org has no active partner grants and
// zero open partner requests/proposals. Works 100% with AI off; strictly vendor-neutral AGPL UI;
// zero coworker chat controls (DESIGN.md 1.1 / #1210).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useId, useRef, useState, type ChangeEvent } from 'react';
import { useTranslations } from 'use-intl';
import type {
  DocumentRequestItemStatus,
  DocumentRequestStatus,
  PartnerInboxDocumentRequest,
  PartnerInboxProposal,
  PartnerInboxResponse,
  PartnerProposalStatus,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import {
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, orpc, queryClient, uploadDocument } from '../../lib/api.ts';
import { SAFETY_POLL_MS, pollEvery, useStreamLive } from '../../lib/stream-hook.ts';
import { toast } from '../../lib/toast.ts';
import { ErrorText, MoneyText } from '../ui.tsx';

const FULFILL_UPLOAD_ACCEPT = '.pdf,.xml,image/jpeg,image/png,image/webp';

export interface PartnerFulfillUploadTarget {
  requestId: string;
  legalEntityId: string;
  itemId?: string | undefined;
}

export async function fulfillPartnerDocumentUpload(
  file: File,
  target: PartnerFulfillUploadTarget,
  deps: {
    upload: typeof uploadDocument;
    fulfill: (input: { requestId: string; itemId?: string; fileId: string }) => Promise<unknown>;
  },
): Promise<{ fileId: string }> {
  const uploaded = await deps.upload(file, target.legalEntityId);
  await deps.fulfill({
    requestId: target.requestId,
    ...(target.itemId ? { itemId: target.itemId } : {}),
    fileId: uploaded.fileId,
  });
  return { fileId: uploaded.fileId };
}

export function shouldShowPartnerRequestsPanel(data: PartnerInboxResponse | undefined): boolean {
  if (!data) return false;
  const hasOpenProposals = data.proposals.some((p) => p.status === 'pending_approval' || p.status === 'approved');
  if (data.documentRequests.length > 0 || hasOpenProposals) return true;
  return data.hasPartnerGrants && data.activeGrantCount > 0;
}

function requestStatusVariant(status: DocumentRequestStatus): 'success' | 'warning' | 'secondary' {
  if (status === 'completed') return 'success';
  if (status === 'partially_received') return 'warning';
  return 'secondary';
}

function itemStatusVariant(status: DocumentRequestItemStatus): 'success' | 'warning' | 'secondary' {
  if (status === 'matched') return 'success';
  if (status === 'received') return 'warning';
  return 'secondary';
}

function proposalStatusVariant(status: PartnerProposalStatus): 'success' | 'warning' | 'secondary' | 'outline' {
  if (status === 'applied') return 'success';
  if (status === 'pending_approval') return 'warning';
  if (status === 'approved') return 'secondary';
  return 'outline';
}

function RequestCard({
  request,
  canUpload,
  uploadingKey,
  onTriggerUpload,
}: {
  request: PartnerInboxDocumentRequest;
  canUpload: boolean;
  uploadingKey: string | null;
  onTriggerUpload: (target: PartnerFulfillUploadTarget) => void;
}) {
  const t = useTranslations('accountingPartnerInbox');
  const f = useFormat();
  const partnerLabel = request.partnerName ?? t('unknownPartner');
  const requestUploadKey = `${request.id}:general`;

  return (
    <li
      className="space-y-3 rounded-lg border border-border p-3.5 text-sm"
      data-testid="partner-inbox-doc-request-row"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">{partnerLabel}</span>
            <Badge variant={requestStatusVariant(request.status)}>
              {t(`requestStatus.${request.status}`)}
            </Badge>
            {request.overdue && (
              <Badge variant="destructive" data-testid="partner-inbox-doc-request-overdue">
                {t('overdue')}
              </Badge>
            )}
          </div>
          <p className="text-xs text-subtle-foreground">
            {t('dueMeta', {
              dueDate: f.date(request.dueDate),
              received: String(request.receivedItemCount),
              total: String(request.totalItemCount),
            })}
          </p>
          {request.note && (
            <p className="text-xs text-foreground/90">{request.note}</p>
          )}
        </div>
        {canUpload && (
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            loading={uploadingKey === requestUploadKey}
            disabled={uploadingKey !== null}
            aria-label={t('uploadForRequest', { partner: partnerLabel })}
            data-testid="partner-inbox-upload-request-btn"
            onClick={() =>
              onTriggerUpload({
                requestId: request.id,
                legalEntityId: request.legalEntityId,
              })
            }
          >
            {t('uploadFulfill')}
          </Button>
        )}
      </div>

      {request.items.length > 0 && (
        <div className="rounded-md border border-border">
          <Table className="text-xs">
            <TableCaption className="sr-only">{t('linkedTransactionsCaption', { partner: partnerLabel })}</TableCaption>
            <TableHeader>
              <TableRow className="bg-muted/40">
                <TableHead scope="col">{t('columns.date')}</TableHead>
                <TableHead scope="col">{t('columns.transaction')}</TableHead>
                <TableHead scope="col" className="text-right">{t('columns.amount')}</TableHead>
                <TableHead scope="col">{t('columns.status')}</TableHead>
                {canUpload && <TableHead scope="col" className="text-right">{t('columns.action')}</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {request.items.map((item) => {
                const itemKey = `${request.id}:${item.id}`;
                const itemCanUpload = canUpload && (item.status === 'pending' || item.status === 'received');
                return (
                  <TableRow key={item.id} data-testid="partner-inbox-doc-request-item">
                    <TableCell className="whitespace-nowrap text-subtle-foreground">{f.date(item.valueDate)}</TableCell>
                    <TableCell className="max-w-xs">
                      <p className="line-clamp-2 font-medium text-foreground">
                        {item.description || item.bankAccount}
                      </p>
                      <p className="text-subtle-foreground">{item.bankAccount}</p>
                    </TableCell>
                    <TableCell className="text-right tabular-nums whitespace-nowrap">
                      <MoneyText>{f.money(item.amount, item.currency)}</MoneyText>
                    </TableCell>
                    <TableCell>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={itemStatusVariant(item.status)}>
                          {t(`itemStatus.${item.status}`)}
                        </Badge>
                        {item.receivedFileCount > 0 && (
                          <span className="text-subtle-foreground">
                            {t('filesAttached', { count: item.receivedFileCount })}
                          </span>
                        )}
                      </div>
                    </TableCell>
                    {canUpload && (
                      <TableCell className="text-right">
                        {itemCanUpload && (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11"
                            loading={uploadingKey === itemKey}
                            disabled={uploadingKey !== null}
                            aria-label={t('uploadForLine', { date: f.date(item.valueDate) })}
                            data-testid="partner-inbox-upload-item-btn"
                            onClick={() =>
                              onTriggerUpload({
                                requestId: request.id,
                                legalEntityId: request.legalEntityId,
                                itemId: item.id,
                              })
                            }
                          >
                            {t('uploadFile')}
                          </Button>
                        )}
                      </TableCell>
                    )}
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
    </li>
  );
}

function ProposalRow({
  slug,
  proposal,
  canApprove,
}: {
  slug: string;
  proposal: PartnerInboxProposal;
  canApprove: boolean;
}) {
  const t = useTranslations('accountingPartnerInbox');
  const f = useFormat();
  const partnerLabel = proposal.partnerName ?? t('unknownPartner');

  return (
    <li
      className="flex flex-wrap items-start justify-between gap-3 rounded-lg border border-border p-3.5 text-sm"
      data-testid="partner-inbox-proposal-row"
    >
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <Badge variant="proposal" data-testid="partner-inbox-proposal-kind">
            {t(`proposalKind.${proposal.kind}`)}
          </Badge>
          <Badge variant={proposalStatusVariant(proposal.status)}>
            {t(`proposalStatus.${proposal.status}`)}
          </Badge>
          <span className="text-xs font-medium text-muted-foreground">
            {t('fromPartner', { partner: partnerLabel })}
          </span>
        </div>
        <p className="font-medium text-foreground">{proposal.summary}</p>
        <p className="text-xs text-subtle-foreground">
          {t('proposalMeta', {
            amount: f.money(proposal.totalAmount, proposal.currency),
            at: f.dateTime(proposal.createdAt),
          })}
        </p>
        {proposal.status === 'pending_approval' && (
          <p className="text-xs text-muted-foreground">
            {canApprove ? t('humanApprovalRequired') : t('ownerAdminApprovalRequired')}
          </p>
        )}
      </div>
      <Link
        to="/$slug/inbox/$id"
        params={{ slug, id: proposal.id }}
        className={buttonVariants({
          variant: proposal.status === 'pending_approval' ? 'default' : 'outline',
          size: 'sm',
          className: 'min-h-11 shrink-0',
        })}
        data-testid="partner-inbox-review-proposal-link"
      >
        {t('reviewInApprovals')}
      </Link>
    </li>
  );
}

export function PartnerRequestsPanel({
  slug,
  legalEntityId,
  ready,
  role,
}: {
  slug: string;
  legalEntityId?: string | undefined;
  ready: boolean;
  role?: string | undefined;
}) {
  const t = useTranslations('accountingPartnerInbox');
  const headingId = useId();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploadTargetRef = useRef<PartnerFulfillUploadTarget | null>(null);
  const [uploadingKey, setUploadingKey] = useState<string | null>(null);
  const [uploadError, setUploadError] = useState<string | null>(null);

  const live = useStreamLive();
  const canUpload = role === 'owner' || role === 'admin' || role === 'member';
  const canApprove = role === 'owner' || role === 'admin';

  const inboxQuery = useQuery({
    ...orpc.financePartnerConnect.partnerInbox.queryOptions({
      input: {
        ...(legalEntityId ? { legalEntityId } : {}),
        limit: 50,
      },
    }),
    enabled: ready && canUpload,
    refetchInterval: pollEvery(live, 60_000, SAFETY_POLL_MS),
  });

  const fulfillMutation = useMutation(
    orpc.financePartnerConnect.partnerDocumentRequestFulfill.mutationOptions(),
  );

  // Auto-hide completely for non-partner SMEs (including during initial load so there is zero UI flash/clutter).
  if (!canUpload || !shouldShowPartnerRequestsPanel(inboxQuery.data)) {
    return null;
  }

  const data = inboxQuery.data!;
  const pendingProposalsCount = data.proposals.filter((p) => p.status === 'pending_approval').length;

  const triggerUpload = (target: PartnerFulfillUploadTarget) => {
    setUploadError(null);
    uploadTargetRef.current = target;
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
      fileInputRef.current.click();
    }
  };

  const handleFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    const target = uploadTargetRef.current;
    if (!file || !target) return;

    const key = `${target.requestId}:${target.itemId ?? 'general'}`;
    setUploadingKey(key);
    setUploadError(null);
    try {
      await fulfillPartnerDocumentUpload(file, target, {
        upload: uploadDocument,
        fulfill: (input) => fulfillMutation.mutateAsync(input),
      });
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: orpc.financePartnerConnect.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.financeDocumentRequests.key() }),
        queryClient.invalidateQueries({ queryKey: orpc.financeBooksHealth.key() }),
      ]);
      toast(t('uploadSuccess', { filename: file.name }), 'success');
    } catch (error) {
      const message = errorMessage(error);
      setUploadError(message);
      toast(`${t('uploadFailed')}: ${message}`, 'error');
    } finally {
      setUploadingKey(null);
      uploadTargetRef.current = null;
      if (fileInputRef.current) {
        fileInputRef.current.value = '';
      }
    }
  };

  return (
    <section aria-labelledby={headingId} className="mb-6" data-testid="partner-requests-panel">
      <Card padding="md" className="block space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 id={headingId} className="text-sm font-semibold text-foreground">
                {t('title')}
              </h2>
              {data.documentRequests.length > 0 && (
                <Badge variant="warning" data-testid="partner-inbox-doc-count">
                  {t('openRequestsBadge', { count: data.documentRequests.length })}
                </Badge>
              )}
              {pendingProposalsCount > 0 && (
                <Badge variant="proposal" data-testid="partner-inbox-proposal-count">
                  {t('pendingProposalsBadge', { count: pendingProposalsCount })}
                </Badge>
              )}
            </div>
            <p className="text-xs text-subtle-foreground">{t('subtitle')}</p>
          </div>
          <Link
            to="/$slug/inbox"
            params={{ slug }}
            className={buttonVariants({ variant: 'outline', size: 'sm', className: 'min-h-11' })}
            data-testid="partner-inbox-open-approvals-link"
          >
            {t('openApprovalsQueue')}
          </Link>
        </div>

        <input
          ref={fileInputRef}
          type="file"
          accept={FULFILL_UPLOAD_ACCEPT}
          className="hidden"
          tabIndex={-1}
          aria-hidden="true"
          onChange={(e) => void handleFileChange(e)}
          data-testid="partner-inbox-file-input"
        />

        {uploadError && <ErrorText>{uploadError}</ErrorText>}

        {data.documentRequests.length === 0 && data.proposals.length === 0 ? (
          <p className="rounded-lg border border-dashed border-border p-3 text-sm text-muted-foreground" data-testid="partner-inbox-all-clear">
            {t('allClear')}
          </p>
        ) : (
          <div className="space-y-5">
            {data.documentRequests.length > 0 && (
              <div className="space-y-2.5" data-testid="partner-inbox-doc-requests-section">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t('documentRequestsHeading')}
                </h3>
                <ul className="space-y-3">
                  {data.documentRequests.map((req) => (
                    <RequestCard
                      key={req.id}
                      request={req}
                      canUpload={canUpload}
                      uploadingKey={uploadingKey}
                      onTriggerUpload={triggerUpload}
                    />
                  ))}
                </ul>
              </div>
            )}

            {data.proposals.length > 0 && (
              <div className="space-y-2.5" data-testid="partner-inbox-proposals-section">
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t('proposalsHeading')}
                </h3>
                <ul className="space-y-2.5">
                  {data.proposals.map((proposal) => (
                    <ProposalRow
                      key={proposal.id}
                      slug={slug}
                      proposal={proposal}
                      canApprove={canApprove}
                    />
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </Card>
    </section>
  );
}
