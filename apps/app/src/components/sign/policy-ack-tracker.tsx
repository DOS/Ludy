// SPDX-License-Identifier: AGPL-3.0-only
// Wave 44B (Slice 140, #12561): All-Staff Policy Acknowledgement Tracker & Compliance Export dialog.
// Groups envelopes created by Wave 43B All-Staff Policy Batch sender, filters Pending/Signed/Declined,
// copies 1-click Vietnamese Zalo/SMS reminders, exports UTF-8 BOM CSV & 1-page printable HR sign-off sheet,
// and offers an optional metered Vy reminder phrasing helper (works 100% with AI off).
import { useMutation } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  SIGN_INVITE_DRAFT_TONES,
  type SignInviteDraftInput,
  type SignInviteDraftResult,
  type SignInviteDraftTone,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import {
  buildPolicyComplianceCsv,
  buildPolicyCompliancePrintHtml,
  buildPolicyZaloReminder,
  filterPolicyAckRows,
  groupPolicyAckBatches,
  policyComplianceCsvFilename,
  policyCompliancePrintFilename,
  type PolicyAckFilter,
  type PolicyAckLocale,
  type PolicyAckStaffRow,
  type PolicyAckStatus,
} from '../../features/sign/policy-ack-tracker.ts';
import { useFormat } from '../../i18n/provider.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage, orpc } from '../../lib/api.ts';
import type { SignEnvelopeSummary } from '../../lib/sign-api.ts';
import {
  downloadBulkRosterCsv,
  openBulkRosterPrintableSheet,
} from '../../lib/sign-bulk-roster.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';

export {
  buildPolicyComplianceCsv,
  buildPolicyCompliancePrintHtml,
  buildPolicyZaloReminder,
  classifyPolicyAckStatus,
  filterPolicyAckRows,
  groupPolicyAckBatches,
  isPolicyKeywordTitle,
  normalizePolicyTitle,
  policyComplianceCsvFilename,
  policyCompliancePrintFilename,
  type PolicyAckBatchGroup,
  type PolicyAckFilter,
  type PolicyAckLocale,
  type PolicyAckStaffRow,
  type PolicyAckStatus,
  type PolicyZaloReminderResult,
} from '../../features/sign/policy-ack-tracker.ts';

export interface PolicyAckTrackerDialogProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly envelopes: readonly SignEnvelopeSummary[];
  readonly slug?: string | undefined;
  readonly orgName?: string | null | undefined;
  readonly hasMore?: boolean | undefined;
  readonly canManage?: boolean | undefined;
  readonly canCopyIndividualLink?: ((envelope: SignEnvelopeSummary) => boolean) | undefined;
  readonly onCopyIndividualLink?: ((envelope: SignEnvelopeSummary) => void | Promise<void>) | undefined;
  readonly onVyDraftOverride?: ((input: SignInviteDraftInput) => Promise<SignInviteDraftResult>) | undefined;
}

interface ScopedVyReminder {
  slug: string;
  batchKey: string;
  tone: SignInviteDraftTone;
  result: SignInviteDraftResult;
}

function statusBadgeVariant(status: PolicyAckStatus): 'success' | 'warning' | 'destructive' {
  if (status === 'signed') return 'success';
  if (status === 'declined') return 'destructive';
  return 'warning';
}

export function PolicyAckTrackerDialog({
  open,
  onOpenChange,
  envelopes,
  slug,
  orgName,
  hasMore = false,
  canManage = true,
  canCopyIndividualLink,
  onCopyIndividualLink,
  onVyDraftOverride,
}: PolicyAckTrackerDialogProps) {
  const t = useTranslations('sign.policyTracker');
  const common = useTranslations('common');
  const f = useFormat();
  const rawLocale = useLocale();
  const locale: PolicyAckLocale = rawLocale === 'en' ? 'en' : 'vi';
  const idPrefix = useId();

  const batches = useMemo(() => groupPolicyAckBatches(envelopes, locale), [envelopes, locale]);
  const [selectedBatchKey, setSelectedBatchKey] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<PolicyAckFilter>('all');
  const [searchText, setSearchText] = useState('');
  const [vyTone, setVyTone] = useState<SignInviteDraftTone>('friendly');
  const [vyState, setVyState] = useState<ScopedVyReminder | null>(null);
  const [copyingRowId, setCopyingRowId] = useState<string | null>(null);
  const vyReqSeqRef = useRef(0);

  const activeBatch = useMemo(() => {
    if (batches.length === 0) return null;
    return batches.find((b) => b.key === selectedBatchKey) ?? batches[0] ?? null;
  }, [batches, selectedBatchKey]);

  const normalizedSlug = slug ?? '';

  useEffect(() => {
    vyReqSeqRef.current += 1;
    setVyState(null);
    setSelectedBatchKey('');
    setStatusFilter('all');
    setSearchText('');
  }, [normalizedSlug]);

  useEffect(() => {
    if (activeBatch && activeBatch.key !== selectedBatchKey) {
      setSelectedBatchKey(activeBatch.key);
    }
  }, [activeBatch, selectedBatchKey]);

  const filteredRows = useMemo(() => {
    if (!activeBatch) return [];
    return filterPolicyAckRows(activeBatch.rows, statusFilter, searchText);
  }, [activeBatch, statusFilter, searchText]);

  const aiAvailability = useAiAvailability('sign', { enabled: open && canManage });
  const aiUnavailable = aiAvailability.status === 'off' || aiAvailability.status === 'budgetStop';
  const vyBlockedReason = !canManage
    ? t('vyViewerBlockedReason')
    : aiUnavailable
      ? t('vyAiOffNotice')
      : null;

  const draftInviteOrpc = (
    orpc as {
      sign?: {
        ai?: {
          draft_invite?: typeof orpc.sign.ai.draft_invite;
        };
      };
    } | undefined
  )?.sign?.ai?.draft_invite;

  const vyDraftMutation = useMutation({
    mutationFn: async (vars: {
      input: SignInviteDraftInput;
      slug: string;
      batchKey: string;
      tone: SignInviteDraftTone;
      reqId: number;
    }): Promise<{
      result: SignInviteDraftResult;
      slug: string;
      batchKey: string;
      tone: SignInviteDraftTone;
      reqId: number;
    }> => {
      if (onVyDraftOverride) {
        const result = await onVyDraftOverride(vars.input);
        return { result, slug: vars.slug, batchKey: vars.batchKey, tone: vars.tone, reqId: vars.reqId };
      }
      if (draftInviteOrpc) {
        const opts = draftInviteOrpc.mutationOptions();
        if (typeof opts.mutationFn === 'function') {
          const result = await opts.mutationFn(vars.input, {} as never);
          return { result, slug: vars.slug, batchKey: vars.batchKey, tone: vars.tone, reqId: vars.reqId };
        }
      }
      throw new Error(t('vyUnavailableToast'));
    },
    onSuccess: ({ result, slug: resSlug, batchKey, tone, reqId }) => {
      if (reqId !== vyReqSeqRef.current) return;
      setVyState({ slug: resSlug, batchKey, tone, result });
    },
    onError: (err, vars) => {
      if (vars.reqId !== vyReqSeqRef.current) return;
      toast(errorMessage(err) || t('vyUnavailableToast'), 'error');
    },
  });

  const activeVyResult =
    activeBatch && vyState && vyState.slug === normalizedSlug && vyState.batchKey === activeBatch.key
      ? vyState.result
      : null;

  const handleCopyGroupReminder = async () => {
    if (!activeBatch) return;
    const reminder = buildPolicyZaloReminder(activeBatch, locale);
    if (reminder.pendingCount === 0 || !reminder.text) {
      toast(t('noPendingToast'));
      return;
    }
    const copied = await copyTextToClipboard(reminder.text);
    if (copied) {
      toast(t('copyGroupSuccess', { count: String(reminder.pendingCount) }), 'success');
    } else {
      toast(t('copyFailedToast'), 'error');
    }
  };

  const canMintRowLink = (row: PolicyAckStaffRow): boolean =>
    Boolean(
      onCopyIndividualLink &&
        canManage &&
        row.status === 'pending' &&
        (canCopyIndividualLink ? canCopyIndividualLink(row.envelope) : true),
    );

  const handleCopyIndividual = async (row: PolicyAckStaffRow) => {
    if (!activeBatch) return;
    if (canMintRowLink(row) && onCopyIndividualLink) {
      setCopyingRowId(row.envelopeId);
      try {
        await onCopyIndividualLink(row.envelope);
      } finally {
        setCopyingRowId((prev) => (prev === row.envelopeId ? null : prev));
      }
      return;
    }
    const reminder = buildPolicyZaloReminder(activeBatch, locale, { singleRow: row });
    const copied = await copyTextToClipboard(reminder.text);
    if (copied) {
      toast(t('copySingleSuccess', { name: row.staffName }), 'success');
    } else {
      toast(t('copyFailedToast'), 'error');
    }
  };

  const handleExportCsv = () => {
    if (!activeBatch) return;
    const csv = buildPolicyComplianceCsv(activeBatch, filteredRows, locale);
    const filename = policyComplianceCsvFilename(activeBatch.title);
    downloadBulkRosterCsv(filename, csv);
    toast(t('exportCsvSuccess', { count: String(filteredRows.length) }), 'success');
  };

  const handlePrintSummary = () => {
    if (!activeBatch) return;
    const filterLabel = t(`filters.${statusFilter}`);
    const vyNote =
      activeVyResult && activeVyResult.message.trim().length > 0
        ? `${activeVyResult.subject ? `${activeVyResult.subject}\n` : ''}${activeVyResult.message}`
        : null;
    const html = buildPolicyCompliancePrintHtml({
      batch: activeBatch,
      rows: filteredRows,
      filterLabel,
      orgName,
      generatedAtLabel: f.dateTime(new Date().toISOString()),
      locale,
      vyNote,
    });
    const opened = openBulkRosterPrintableSheet(html, policyCompliancePrintFilename(activeBatch.title));
    toast(opened ? t('printOpenedToast') : t('printFallbackToast'), 'success');
  };

  const handleAskVyReminder = () => {
    if (!activeBatch || vyBlockedReason || activeBatch.pendingCount === 0) return;
    const firstPending = activeBatch.rows.find((row) => row.status === 'pending');
    const reqId = ++vyReqSeqRef.current;
    vyDraftMutation.mutate({
      slug: normalizedSlug,
      batchKey: activeBatch.key,
      tone: vyTone,
      reqId,
      input: {
        docTitle: activeBatch.title,
        recipientName:
          activeBatch.pendingCount === 1 && firstPending
            ? firstPending.staffName
            : locale === 'en'
              ? `${activeBatch.pendingCount} pending staff members`
              : `${activeBatch.pendingCount} nhân sự chờ ký`,
        tone: vyTone,
        language: locale,
        isReminder: true,
      },
    });
  };

  const handleCopyVyDraft = async () => {
    if (!activeVyResult) return;
    const text = activeVyResult.subject
      ? `${activeVyResult.subject}\n\n${activeVyResult.message}`
      : activeVyResult.message;
    const copied = await copyTextToClipboard(text);
    toast(copied ? t('vyCopySuccess') : t('copyFailedToast'), copied ? 'success' : 'error');
  };

  const filterOptions: readonly { value: PolicyAckFilter; count: number }[] = activeBatch
    ? [
        { value: 'all', count: activeBatch.total },
        { value: 'pending', count: activeBatch.pendingCount },
        { value: 'signed', count: activeBatch.signedCount },
        { value: 'declined', count: activeBatch.declinedCount },
      ]
    : [];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        closeLabel={common('close')}
        className="max-h-[90vh] w-[calc(100vw-1rem)] max-w-4xl overflow-y-auto p-4 sm:p-6"
        data-testid="sign-policy-ack-tracker-dialog"
      >
        <DialogHeader>
          <DialogTitle>{t('dialogTitle')}</DialogTitle>
          <DialogDescription>{t('dialogDescription')}</DialogDescription>
        </DialogHeader>

        {hasMore ? (
          <Alert data-testid="sign-policy-ack-truncated-note">
            <AlertDescription>{t('truncatedNote')}</AlertDescription>
          </Alert>
        ) : null}

        {!activeBatch ? (
          <Card data-testid="sign-policy-ack-empty">
            <CardContent className="space-y-3 py-8 text-center">
              <p className="text-sm font-medium text-foreground">{t('emptyTitle')}</p>
              <p className="text-xs text-muted-foreground">{t('emptyHint')}</p>
              {slug ? (
                <Link
                  to="/$slug/sign/bulk"
                  params={{ slug }}
                  onClick={() => onOpenChange(false)}
                  className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11')}
                  data-testid="sign-policy-ack-go-bulk-link"
                >
                  {t('emptyGoBulkCta')}
                </Link>
              ) : null}
            </CardContent>
          </Card>
        ) : (
          <div className="space-y-4">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
              <div className="min-w-0 flex-1 space-y-1">
                {batches.length > 1 ? (
                  <>
                    <Label htmlFor={`${idPrefix}-batch-select`}>{t('batchLabel')}</Label>
                    <NativeSelect
                      id={`${idPrefix}-batch-select`}
                      value={activeBatch.key}
                      onChange={(event) => {
                        setSelectedBatchKey(event.target.value);
                        setStatusFilter('all');
                        setSearchText('');
                      }}
                      className="min-h-11 w-full"
                      data-testid="sign-policy-ack-batch-select"
                    >
                      {batches.map((batch) => (
                        <NativeSelectOption key={batch.key} value={batch.key}>
                          {`${batch.title} (${batch.signedCount}/${batch.total} - ${batch.completionPct}%)`}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </>
                ) : (
                  <>
                    <p className="text-xs font-medium text-muted-foreground">{t('batchLabel')}</p>
                    <p
                      className="truncate text-sm font-semibold text-foreground"
                      data-testid="sign-policy-ack-batch-title"
                    >
                      {activeBatch.title}
                    </p>
                  </>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  variant="default"
                  className="min-h-11"
                  disabled={activeBatch.pendingCount === 0}
                  onClick={() => {
                    void handleCopyGroupReminder();
                  }}
                  data-testid="sign-policy-ack-copy-zalo-btn"
                >
                  {t('copyGroupButton', { count: String(activeBatch.pendingCount) })}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={handleExportCsv}
                  data-testid="sign-policy-ack-export-csv-btn"
                >
                  {t('exportCsvButton')}
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  className="min-h-11"
                  onClick={handlePrintSummary}
                  data-testid="sign-policy-ack-print-btn"
                >
                  {t('printButton')}
                </Button>
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4" data-testid="sign-policy-ack-kpis">
              <div className="rounded-lg border border-border bg-card p-3">
                <p className="text-xs text-muted-foreground">{t('kpiTotal')}</p>
                <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
                  {activeBatch.total}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-card p-3">
                <p className="text-xs text-muted-foreground">{t('kpiSigned')}</p>
                <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
                  {activeBatch.signedCount} ({activeBatch.completionPct}%)
                </p>
              </div>
              <div className="rounded-lg border border-border bg-card p-3">
                <p className="text-xs text-muted-foreground">{t('kpiPending')}</p>
                <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
                  {activeBatch.pendingCount}
                </p>
              </div>
              <div className="rounded-lg border border-border bg-card p-3">
                <p className="text-xs text-muted-foreground">{t('kpiDeclined')}</p>
                <p className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
                  {activeBatch.declinedCount}
                </p>
              </div>
            </div>

            <div className="space-y-1">
              <div className="flex items-center justify-between text-xs text-muted-foreground">
                <span>{t('completionLabel')}</span>
                <span className="font-medium tabular-nums text-foreground">
                  {t('completionValue', {
                    signed: String(activeBatch.signedCount),
                    total: String(activeBatch.total),
                    pct: String(activeBatch.completionPct),
                  })}
                </span>
              </div>
              <div
                role="progressbar"
                aria-label={t('completionLabel')}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={activeBatch.completionPct}
                className="h-2.5 w-full overflow-hidden rounded-full bg-muted"
                data-testid="sign-policy-ack-progress-bar"
              >
                <div
                  className="h-full rounded-full bg-primary transition-all"
                  style={{ width: `${activeBatch.completionPct}%` }}
                />
              </div>
            </div>

            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
              <div
                className="flex flex-wrap items-center gap-1.5"
                role="group"
                aria-label={t('filterGroupAria')}
                data-testid="sign-policy-ack-filters"
              >
                {filterOptions.map((opt) => {
                  const selected = statusFilter === opt.value;
                  return (
                    <Button
                      key={opt.value}
                      type="button"
                      size="sm"
                      variant={selected ? 'default' : 'outline'}
                      className="min-h-11"
                      aria-pressed={selected}
                      onClick={() => setStatusFilter(opt.value)}
                      data-testid={`sign-policy-ack-filter-${opt.value}`}
                    >
                      {t(`filters.${opt.value}`)} ({opt.count})
                    </Button>
                  );
                })}
              </div>
              <div className="w-full sm:w-56">
                <Input
                  type="search"
                  value={searchText}
                  onChange={(event) => setSearchText(event.target.value)}
                  placeholder={t('searchPlaceholder')}
                  aria-label={t('searchPlaceholder')}
                  className="min-h-11 w-full"
                  data-testid="sign-policy-ack-search-input"
                />
              </div>
            </div>

            <div
              className="rounded-lg border border-border bg-muted/30 p-3 space-y-2.5"
              data-testid="sign-policy-ack-vy-box"
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-foreground">{t('vyHeading')}</p>
                  <p className="text-xs text-muted-foreground">{t('vyHint')}</p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <NativeSelect
                    value={vyTone}
                    onChange={(event) => setVyTone(event.target.value as SignInviteDraftTone)}
                    aria-label={t('vyToneLabel')}
                    className="min-h-11 w-auto min-w-36"
                    data-testid="sign-policy-ack-vy-tone-select"
                  >
                    {SIGN_INVITE_DRAFT_TONES.map((tone) => (
                      <NativeSelectOption key={tone} value={tone}>
                        {t(`vyTones.${tone}`)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <AiActionButton
                    aiModule="sign"
                    blockedReason={vyBlockedReason}
                    variant="outline"
                    className="min-h-11"
                    loading={vyDraftMutation.isPending}
                    disabled={activeBatch.pendingCount === 0}
                    onClick={handleAskVyReminder}
                    data-testid="sign-policy-ack-vy-draft-btn"
                  >
                    {t('vyDraftButton')}
                  </AiActionButton>
                </div>
              </div>

              {vyBlockedReason ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="sign-policy-ack-ai-off-notice"
                >
                  {vyBlockedReason}
                </p>
              ) : null}

              {activeVyResult ? (
                <ProposalSurface
                  proposed
                  data-testid="sign-policy-ack-vy-proposal"
                >
                  <div className="space-y-2">
                    <CoworkerAttribution coworker="gm" title={t('vyProposalTitle')} />
                    {activeVyResult.subject ? (
                      <p className="text-xs font-semibold text-foreground">
                        {activeVyResult.subject}
                      </p>
                    ) : null}
                    <p className="whitespace-pre-wrap text-xs text-foreground [overflow-wrap:anywhere]">
                      {activeVyResult.message}
                    </p>
                    <div className="flex flex-wrap items-center gap-2 pt-1">
                      <Button
                        type="button"
                        size="sm"
                        className="min-h-11"
                        onClick={() => {
                          void handleCopyVyDraft();
                        }}
                        data-testid="sign-policy-ack-vy-copy-btn"
                      >
                        {t('vyCopyButton')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11"
                        onClick={() => {
                          vyReqSeqRef.current += 1;
                          setVyState(null);
                        }}
                        data-testid="sign-policy-ack-vy-dismiss-btn"
                      >
                        {t('vyDismissButton')}
                      </Button>
                    </div>
                  </div>
                </ProposalSurface>
              ) : null}
            </div>

            {filteredRows.length === 0 ? (
              <Alert data-testid="sign-policy-ack-no-matches">
                <AlertDescription>{t('noMatchesHint')}</AlertDescription>
              </Alert>
            ) : (
              <>
                <div className="space-y-2 sm:hidden" data-testid="sign-policy-ack-mobile-list">
                  {filteredRows.map((row) => {
                    const statusText =
                      row.rawStatus === 'expired'
                        ? t('statuses.expired')
                        : t(`statuses.${row.status}`);
                    return (
                      <div
                        key={row.envelopeId}
                        className="rounded-lg border border-border bg-card p-3 space-y-2"
                        data-testid={`sign-policy-ack-card-${row.envelopeId}`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="truncate text-sm font-medium text-foreground">
                              {row.staffName}
                            </p>
                            <p className="text-xs text-muted-foreground">
                              {row.signedAt
                                ? t('signedAtLabel', { date: f.dateTime(row.signedAt) })
                                : row.viewedAt
                                  ? t('viewedLabel')
                                  : row.sentAt
                                    ? t('sentAtLabel', { date: f.dateTime(row.sentAt) })
                                    : ''}
                            </p>
                          </div>
                          <Badge variant={statusBadgeVariant(row.status)}>{statusText}</Badge>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                          {row.status === 'pending' ? (
                            <Button
                              type="button"
                              size="sm"
                              variant="outline"
                              className="min-h-11 flex-1"
                              loading={copyingRowId === row.envelopeId}
                              onClick={() => {
                                void handleCopyIndividual(row);
                              }}
                              data-testid={`sign-policy-ack-copy-row-${row.envelopeId}`}
                            >
                              {canMintRowLink(row)
                                ? t('copyLinkButton')
                                : t('copySingleButton')}
                            </Button>
                          ) : null}
                          {slug ? (
                            <Link
                              to="/$slug/sign/envelopes/$id"
                              params={{ slug, id: row.envelopeId }}
                              onClick={() => onOpenChange(false)}
                              className={cn(
                                buttonVariants({ variant: 'ghost', size: 'sm' }),
                                'min-h-11',
                              )}
                            >
                              {t('viewEnvelopeButton')}
                            </Link>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div
                  className="hidden overflow-x-auto rounded-lg border border-border sm:block"
                  data-testid="sign-policy-ack-table"
                >
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('colStaff')}</TableHead>
                        <TableHead>{t('colStatus')}</TableHead>
                        <TableHead>{t('colSent')}</TableHead>
                        <TableHead>{t('colSigned')}</TableHead>
                        <TableHead className="text-right">{t('colActions')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredRows.map((row) => {
                        const statusText =
                          row.rawStatus === 'expired'
                            ? t('statuses.expired')
                            : t(`statuses.${row.status}`);
                        return (
                          <TableRow key={row.envelopeId}>
                            <TableCell className="font-medium">
                              <div>{row.staffName}</div>
                              {row.certificateCode ? (
                                <div className="font-mono text-xs text-muted-foreground">
                                  {row.certificateCode}
                                </div>
                              ) : null}
                            </TableCell>
                            <TableCell>
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge variant={statusBadgeVariant(row.status)}>{statusText}</Badge>
                                {row.status === 'pending' && row.viewedAt ? (
                                  <span className="text-xs text-muted-foreground">
                                    {t('viewedLabel')}
                                  </span>
                                ) : null}
                              </div>
                            </TableCell>
                            <TableCell className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                              {row.sentAt ? f.dateTime(row.sentAt) : '-'}
                            </TableCell>
                            <TableCell className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                              {row.signedAt ? f.dateTime(row.signedAt) : '-'}
                            </TableCell>
                            <TableCell className="text-right">
                              <div className="inline-flex items-center justify-end gap-1.5">
                                {row.status === 'pending' ? (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="outline"
                                    className="min-h-11"
                                    loading={copyingRowId === row.envelopeId}
                                    onClick={() => {
                                      void handleCopyIndividual(row);
                                    }}
                                  >
                                    {canMintRowLink(row)
                                      ? t('copyLinkButton')
                                      : t('copySingleButton')}
                                  </Button>
                                ) : null}
                                {slug ? (
                                  <Link
                                    to="/$slug/sign/envelopes/$id"
                                    params={{ slug, id: row.envelopeId }}
                                    onClick={() => onOpenChange(false)}
                                    className={cn(
                                      buttonVariants({ variant: 'ghost', size: 'sm' }),
                                      'min-h-11',
                                    )}
                                  >
                                    {t('viewEnvelopeButton')}
                                  </Link>
                                ) : null}
                              </div>
                            </TableCell>
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
              </>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
