// SPDX-License-Identifier: AGPL-3.0-only
// eSign Wave 16 Package BH / Slice 71: Bulk Send Progress Roster, Branch/Status Filter,
// Printable & CSV Attendance Export, and 1-Tap Group Zalo/SMS/Email Reminder Copy Panel.
// Works 100% deterministically with AI off; never auto-sends any reminder message.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import type {
  SignBulkRecipientSummary,
  SignBulkSummary,
  SignInviteDraftInput,
  SignInviteDraftResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card, CardContent, CardHeader, CardTitle } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { useAiAvailability } from '../../lib/ai-availability.ts';
import { errorMessage, orpc } from '../../lib/api.ts';
import { signApi, type SignEnvelopeSummary } from '../../lib/sign-api.ts';
import {
  BULK_ROSTER_REMINDER_GROUPS,
  BULK_ROSTER_STATUS_GROUPS,
  UNASSIGNED_BRANCH_KEY,
  buildBulkRosterAttendanceCsv,
  buildBulkRosterGroupReminder,
  buildBulkRosterPrintableHtml,
  buildBulkRosterRows,
  bulkRosterCsvFilename,
  bulkRosterPrintFilename,
  computeBulkRosterSummary,
  downloadBulkRosterCsv,
  filterBulkRosterRows,
  isErasedRecipientName,
  loadBulkRosterBranchOverrides,
  openBulkRosterPrintableSheet,
  sanitizeBranchTag,
  saveBulkRosterBranchOverrides,
  type BulkRosterLocale,
  type BulkRosterReminderChannel,
  type BulkRosterReminderGroup,
  type BulkRosterStatusGroup,
} from '../../lib/sign-bulk-roster.ts';
import { copyTextToClipboard } from '../../lib/sign-hash.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';

export interface SignBulkRosterPanelProps {
  batch: SignBulkSummary;
  templateTitle: string;
  recipients: readonly SignBulkRecipientSummary[];
  canManage: boolean;
  slug?: string | undefined;
  formatRecipientError: (errorCode: string | null) => string | null;
  onRefreshBatch?: (() => void) | undefined;
  envelopesOverride?: readonly SignEnvelopeSummary[] | null | undefined;
  onVyDraftOverride?: ((input: SignInviteDraftInput) => Promise<SignInviteDraftResult>) | undefined;
}

const STATUS_BADGE_VARIANT: Record<
  BulkRosterStatusGroup,
  'success' | 'brand' | 'warning' | 'destructive' | 'secondary' | 'outline'
> = {
  signed: 'success',
  waiting: 'brand',
  sent_unverified: 'outline',
  declined_or_expired: 'warning',
  dispatch_failed: 'destructive',
  queued: 'secondary',
  cancelled: 'outline',
};

function defaultReminderGroupForSummary(summary: {
  waiting: number;
  dispatchFailed: number;
  declinedOrExpired: number;
}): BulkRosterReminderGroup {
  if (summary.waiting > 0) return 'waiting';
  if (summary.dispatchFailed > 0) return 'dispatch_failed';
  if (summary.declinedOrExpired > 0) return 'declined_or_expired';
  return 'waiting';
}

interface ScopedVyDraft {
  scopeKey: string;
  result: SignInviteDraftResult;
}

export function SignBulkRosterPanel({
  batch,
  templateTitle,
  recipients,
  canManage,
  slug,
  formatRecipientError,
  onRefreshBatch,
  envelopesOverride,
  onVyDraftOverride,
}: SignBulkRosterPanelProps) {
  const t = useTranslations('sign.bulkRoster');
  const bulkT = useTranslations('sign.bulk');
  const f = useFormat();
  const localeRaw = useLocale();
  const locale: BulkRosterLocale = localeRaw === 'en' ? 'en' : 'vi';
  const idPrefix = useId();

  const [branchOverrides, setBranchOverrides] = useState<Record<string, string>>(() =>
    loadBulkRosterBranchOverrides(batch.id),
  );
  const [branchFilter, setBranchFilter] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<BulkRosterStatusGroup | 'all'>('all');
  const [searchText, setSearchText] = useState('');
  const [editingRecipientId, setEditingRecipientId] = useState<string | null>(null);
  const [branchDraft, setBranchDraft] = useState('');
  const [reminderGroup, setReminderGroup] = useState<BulkRosterReminderGroup>('waiting');
  const [reminderGroupTouched, setReminderGroupTouched] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [vyDraftState, setVyDraftState] = useState<ScopedVyDraft | null>(null);
  const vyReqSeqRef = useRef(0);

  useEffect(() => {
    setBranchOverrides(loadBulkRosterBranchOverrides(batch.id));
    setBranchFilter('all');
    setStatusFilter('all');
    setSearchText('');
    setEditingRecipientId(null);
    setBranchDraft('');
    setReminderGroupTouched(false);
    setPreviewOpen(false);
    setVyDraftState(null);
    vyReqSeqRef.current += 1;
  }, [batch.id]);

  // Prune any locally stored branch override for recipients whose personal data was erased.
  useEffect(() => {
    const erasedIds = recipients
      .filter((r) => isErasedRecipientName(r.recipientName) && Boolean(branchOverrides[r.id]))
      .map((r) => r.id);
    if (erasedIds.length === 0) return;
    const next = { ...branchOverrides };
    for (const id of erasedIds) {
      delete next[id];
    }
    setBranchOverrides(next);
    saveBulkRosterBranchOverrides(batch.id, next);
  }, [batch.id, recipients, branchOverrides]);

  const hasListEnvelopes =
    typeof (signApi as { listEnvelopes?: unknown } | undefined)?.listEnvelopes === 'function';
  const hasAnyEnvelopeId = useMemo(
    () => recipients.some((recipient) => Boolean(recipient.envelopeId)),
    [recipients],
  );

  const envelopesQuery = useQuery({
    queryKey: ['sign', 'bulk', 'roster-envelopes', batch.id],
    queryFn: () => signApi.listEnvelopes({ limit: 100 }),
    enabled: envelopesOverride === undefined && hasListEnvelopes && hasAnyEnvelopeId,
    staleTime: 15_000,
    refetchOnWindowFocus: true,
    retry: false,
  });

  const envelopes = useMemo<readonly SignEnvelopeSummary[]>(() => {
    if (envelopesOverride !== undefined) {
      return envelopesOverride ?? [];
    }
    return envelopesQuery.data?.items ?? [];
  }, [envelopesOverride, envelopesQuery.data]);

  const rosterRows = useMemo(
    () =>
      buildBulkRosterRows({
        recipients,
        envelopes,
        branchOverrides,
      }),
    [recipients, envelopes, branchOverrides],
  );

  const summary = useMemo(() => computeBulkRosterSummary(rosterRows), [rosterRows]);

  const effectiveReminderGroup = reminderGroupTouched
    ? reminderGroup
    : defaultReminderGroupForSummary(summary);

  const filteredRows = useMemo(
    () =>
      filterBulkRosterRows(rosterRows, {
        branchKey: branchFilter,
        statusGroup: statusFilter,
        search: searchText,
      }),
    [rosterRows, branchFilter, statusFilter, searchText],
  );

  const filteredSummary = useMemo(() => computeBulkRosterSummary(filteredRows), [filteredRows]);

  const activeBranchLabel = useMemo(() => {
    if (branchFilter === 'all') return null;
    if (branchFilter === UNASSIGNED_BRANCH_KEY) return t('branchUnassigned');
    return summary.branches.find((b) => b.branchKey === branchFilter)?.label ?? branchFilter;
  }, [branchFilter, summary.branches, t]);

  const reminderScopeRows = useMemo(() => {
    if (branchFilter === 'all') return rosterRows;
    return rosterRows.filter((row) => row.branchKey === branchFilter);
  }, [rosterRows, branchFilter]);

  const reminderGroupCounts = useMemo<Record<BulkRosterReminderGroup, number>>(() => {
    const counts: Record<BulkRosterReminderGroup, number> = {
      waiting: 0,
      dispatch_failed: 0,
      declined_or_expired: 0,
    };
    for (const row of reminderScopeRows) {
      if (
        row.statusGroup === 'waiting' ||
        row.statusGroup === 'dispatch_failed' ||
        row.statusGroup === 'declined_or_expired'
      ) {
        counts[row.statusGroup] += 1;
      }
    }
    return counts;
  }, [reminderScopeRows]);

  const zaloReminder = useMemo(
    () =>
      buildBulkRosterGroupReminder({
        batchTitle: batch.title,
        templateTitle,
        statusGroup: effectiveReminderGroup,
        channel: 'zalo_sms',
        rows: reminderScopeRows,
        branchLabel: activeBranchLabel,
        locale,
      }),
    [batch.title, templateTitle, effectiveReminderGroup, reminderScopeRows, activeBranchLabel, locale],
  );

  const emailReminder = useMemo(
    () =>
      buildBulkRosterGroupReminder({
        batchTitle: batch.title,
        templateTitle,
        statusGroup: effectiveReminderGroup,
        channel: 'email',
        rows: reminderScopeRows,
        branchLabel: activeBranchLabel,
        locale,
      }),
    [batch.title, templateTitle, effectiveReminderGroup, reminderScopeRows, activeBranchLabel, locale],
  );

  const currentVyScopeKey = `${batch.id}::${branchFilter}::${effectiveReminderGroup}::${locale}`;
  const activeVyDraft =
    vyDraftState && vyDraftState.scopeKey === currentVyScopeKey ? vyDraftState.result : null;

  const displayedVyCopy = useMemo(() => {
    if (!activeVyDraft) return null;
    if (activeVyDraft.ai === 'used') {
      return {
        subject: activeVyDraft.subject,
        message: activeVyDraft.message,
        usedAi: true,
      };
    }
    return {
      subject: emailReminder.subject,
      message: zaloReminder.body,
      usedAi: false,
    };
  }, [activeVyDraft, emailReminder.subject, zaloReminder.body]);

  const aiAvailability = useAiAvailability('sign');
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
      scopeKey: string;
      reqId: number;
    }): Promise<{ result: SignInviteDraftResult; scopeKey: string; reqId: number }> => {
      if (onVyDraftOverride) {
        const result = await onVyDraftOverride(vars.input);
        return { result, scopeKey: vars.scopeKey, reqId: vars.reqId };
      }
      if (draftInviteOrpc) {
        const opts = draftInviteOrpc.mutationOptions();
        if (typeof opts.mutationFn === 'function') {
          const result = await opts.mutationFn(vars.input, {} as never);
          return { result, scopeKey: vars.scopeKey, reqId: vars.reqId };
        }
      }
      throw new Error(t('vyUnavailableToast'));
    },
    onSuccess: ({ result, scopeKey, reqId }) => {
      if (reqId !== vyReqSeqRef.current) return;
      setVyDraftState({ scopeKey, result });
    },
    onError: (err, vars) => {
      if (vars.reqId !== vyReqSeqRef.current) return;
      toast(errorMessage(err) || t('vyUnavailableToast'), 'error');
    },
  });

  const hasActiveFilters =
    branchFilter !== 'all' || statusFilter !== 'all' || searchText.trim().length > 0;

  const handleRefreshStatus = () => {
    if (envelopesOverride === undefined && hasListEnvelopes && hasAnyEnvelopeId) {
      void envelopesQuery.refetch();
    }
    onRefreshBatch?.();
  };

  const handleCopyReminder = async (channel: BulkRosterReminderChannel) => {
    const target = channel === 'zalo_sms' ? zaloReminder : emailReminder;
    if (target.recipientCount === 0) return;
    const copied = await copyTextToClipboard(target.body);
    if (copied) {
      toast(
        channel === 'zalo_sms'
          ? t('copyZaloSuccess', { count: String(target.recipientCount) })
          : t('copyEmailSuccess', { count: String(target.recipientCount) }),
        'success',
      );
      return;
    }
    toast(t('copyFailedToast'), 'error');
  };

  const handleExportCsv = () => {
    const csv = buildBulkRosterAttendanceCsv({
      batchTitle: batch.title,
      rows: filteredRows,
      locale,
      statusLabel: (status) => t(`statusGroups.${status}`),
      dispatchStatusLabel: (status) => bulkT(`recipientStatuses.${status}`),
      unassignedBranchLabel: t('branchUnassigned'),
      errorLabel: (code) => formatRecipientError(code) ?? '',
    });
    const filename = bulkRosterCsvFilename(batch.id, activeBranchLabel);
    downloadBulkRosterCsv(filename, csv);
    toast(t('exportCsvSuccess', { count: String(filteredRows.length) }), 'success');
  };

  const handlePrintAttendance = () => {
    const vyNoteText =
      displayedVyCopy && displayedVyCopy.message.trim().length > 0
        ? `${displayedVyCopy.subject ? `${displayedVyCopy.subject}\n` : ''}${displayedVyCopy.message}`
        : null;
    const html = buildBulkRosterPrintableHtml({
      batchTitle: batch.title,
      templateTitle,
      generatedAtLabel: f.dateTime(new Date().toISOString()),
      branchFilterLabel: activeBranchLabel ?? t('branchAllOption'),
      statusFilterLabel:
        statusFilter === 'all'
          ? t('summaryAll', { count: String(filteredSummary.total) })
          : t(`statusGroups.${statusFilter}`),
      searchFilterLabel: searchText.trim() || null,
      summary: filteredSummary,
      rows: filteredRows,
      locale,
      statusLabel: (status) => t(`statusGroups.${status}`),
      unassignedBranchLabel: t('branchUnassigned'),
      vyNote: vyNoteText,
    });
    const opened = openBulkRosterPrintableSheet(html, bulkRosterPrintFilename(batch.id));
    toast(opened ? t('printSheetOpenedToast') : t('printSheetFallbackToast'), 'success');
  };

  const handleStartEditBranch = (recipientId: string, currentBranch: string) => {
    if (!canManage) return;
    setEditingRecipientId(recipientId);
    setBranchDraft(currentBranch);
  };

  const handleSaveBranch = (recipientId: string, recipientName: string) => {
    if (!canManage || isErasedRecipientName(recipientName)) return;
    const cleaned = sanitizeBranchTag(branchDraft);
    const next = { ...branchOverrides };
    if (cleaned) {
      next[recipientId] = cleaned;
    } else {
      delete next[recipientId];
    }
    const saved = saveBulkRosterBranchOverrides(batch.id, next);
    if (!saved) {
      toast(t('branchSaveFailedToast'), 'error');
      return;
    }
    setBranchOverrides(next);
    setEditingRecipientId(null);
    setBranchDraft('');
    toast(
      cleaned
        ? t('branchSavedToast', { name: recipientName })
        : t('branchClearedToast', { name: recipientName }),
      'success',
    );
  };

  const handleClearBranchOverride = (recipientId: string, recipientName: string) => {
    if (!canManage) return;
    const next = { ...branchOverrides };
    delete next[recipientId];
    const saved = saveBulkRosterBranchOverrides(batch.id, next);
    if (!saved) {
      toast(t('branchSaveFailedToast'), 'error');
      return;
    }
    setBranchOverrides(next);
    setEditingRecipientId(null);
    setBranchDraft('');
    toast(t('branchClearedToast', { name: recipientName }), 'success');
  };

  const handleAskVyReminder = () => {
    if (vyBlockedReason !== null || vyDraftMutation.isPending) return;
    const count = reminderGroupCounts[effectiveReminderGroup];
    if (count === 0) return;
    const groupStatusName = t(`statusGroups.${effectiveReminderGroup}`);
    const scopeLabel = activeBranchLabel
      ? `${activeBranchLabel} - ${groupStatusName} (${String(count)})`
      : `${groupStatusName} (${String(count)})`;
    const reqId = ++vyReqSeqRef.current;
    vyDraftMutation.mutate({
      reqId,
      scopeKey: currentVyScopeKey,
      input: {
        docTitle: batch.title.slice(0, 300),
        recipientName: scopeLabel.slice(0, 200),
        tone: 'friendly',
        language: locale,
        isReminder: true,
      },
    });
  };

  const handleCopyVyDraft = async () => {
    if (!displayedVyCopy) return;
    const composed = displayedVyCopy.subject
      ? `${displayedVyCopy.subject}\n\n${displayedVyCopy.message}`
      : displayedVyCopy.message;
    const copied = await copyTextToClipboard(composed);
    toast(copied ? t('vyCopiedToast') : t('copyFailedToast'), copied ? 'success' : 'error');
  };

  const statusCountMap: Record<BulkRosterStatusGroup, number> = {
    signed: summary.signed,
    waiting: summary.waiting,
    sent_unverified: summary.sentUnverified,
    declined_or_expired: summary.declinedOrExpired,
    dispatch_failed: summary.dispatchFailed,
    queued: summary.queued,
    cancelled: summary.cancelled,
  };

  return (
    <Card data-testid="sign-bulk-roster-panel" className="min-w-0">
      <CardHeader className="flex flex-col gap-3 pb-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-base">{t('heading')}</CardTitle>
            <Badge
              variant={summary.liveMatchedCount > 0 ? 'success' : 'secondary'}
              className="tabular-nums"
              data-testid="sign-bulk-roster-sync-badge"
            >
              {summary.liveMatchedCount > 0
                ? t('liveSyncedBadge', {
                    matched: String(summary.liveMatchedCount),
                    total: String(summary.total),
                  })
                : t('dispatchFallbackBadge')}
            </Badge>
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {hasListEnvelopes || onRefreshBatch ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              loading={envelopesQuery.isFetching}
              onClick={handleRefreshStatus}
              data-testid="sign-bulk-roster-refresh-btn"
            >
              {t('refreshStatusButton')}
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            disabled={filteredRows.length === 0}
            onClick={handleExportCsv}
            data-testid="sign-bulk-roster-export-csv-btn"
          >
            {t('exportCsvButton')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11"
            onClick={handlePrintAttendance}
            data-testid="sign-bulk-roster-print-btn"
          >
            {t('printSheetButton')}
          </Button>
        </div>
      </CardHeader>

      <CardContent className="min-w-0 space-y-4">
        {/* Progress bar & status pills */}
        <div className="space-y-2.5 rounded-lg border border-border bg-muted/20 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
            <span className="font-medium text-foreground">{t('completionLabel')}</span>
            <span
              className="font-mono font-semibold tabular-nums text-foreground"
              data-testid="sign-bulk-roster-completion-text"
            >
              {t('completionSummary', {
                signed: String(summary.signed),
                active: String(summary.active),
                pct: String(summary.completionPct),
              })}
            </span>
          </div>
          <div
            role="progressbar"
            aria-label={t('completionLabel')}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={summary.completionPct}
            data-testid="sign-bulk-roster-progress-bar"
            className="h-2.5 w-full overflow-hidden rounded-full bg-muted"
          >
            <div
              className="h-full rounded-full bg-primary transition-all"
              style={{ width: `${String(summary.completionPct)}%` }}
            />
          </div>

          <div
            className="flex flex-wrap items-center gap-2 pt-1"
            data-testid="sign-bulk-roster-status-pills"
          >
            <Button
              type="button"
              size="sm"
              variant={statusFilter === 'all' ? 'secondary' : 'outline'}
              className="min-h-11 text-xs"
              aria-pressed={statusFilter === 'all'}
              onClick={() => setStatusFilter('all')}
              data-testid="sign-bulk-roster-status-all"
            >
              {t('summaryAll', { count: String(summary.total) })}
            </Button>
            {BULK_ROSTER_STATUS_GROUPS.map((group) => {
              const count = statusCountMap[group];
              const selected = statusFilter === group;
              return (
                <Button
                  key={group}
                  type="button"
                  size="sm"
                  variant={selected ? 'secondary' : 'outline'}
                  className="min-h-11 gap-1.5 text-xs"
                  aria-pressed={selected}
                  onClick={() => setStatusFilter(selected ? 'all' : group)}
                  data-testid={`sign-bulk-roster-status-${group}`}
                >
                  <span>{t(`statusGroups.${group}`)}</span>
                  <Badge variant={STATUS_BADGE_VARIANT[group]} className="tabular-nums">
                    {String(count)}
                  </Badge>
                </Button>
              );
            })}
          </div>
        </div>

        {/* Branch breakdown pills */}
        {summary.branches.length > 0 ? (
          <div className="space-y-1.5" data-testid="sign-bulk-roster-branch-summary">
            <p className="text-xs font-medium text-muted-foreground">{t('summaryBranchHeading')}</p>
            <div className="flex flex-wrap items-center gap-2">
              {summary.branches.map((branch) => {
                const label = branch.label || t('branchUnassigned');
                const selected = branchFilter === branch.branchKey;
                return (
                  <Button
                    key={branch.branchKey}
                    type="button"
                    size="sm"
                    variant={selected ? 'secondary' : 'outline'}
                    className="min-h-11 gap-1.5 text-xs tabular-nums"
                    aria-pressed={selected}
                    onClick={() => setBranchFilter(selected ? 'all' : branch.branchKey)}
                    data-testid={`sign-bulk-roster-branch-pill-${branch.branchKey}`}
                  >
                    <span>
                      {t('branchCountPill', {
                        label,
                        signed: String(branch.signed),
                        total: String(branch.total),
                      })}
                    </span>
                    <span className="font-mono text-muted-foreground">
                      {String(branch.completionPct)}%
                    </span>
                  </Button>
                );
              })}
            </div>
          </div>
        ) : null}

        {/* Search + Branch/Status Filters */}
        <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
          <div className="min-w-0 space-y-1">
            <Label htmlFor={`${idPrefix}-search`} className="text-xs">
              {t('searchLabel')}
            </Label>
            <Input
              id={`${idPrefix}-search`}
              type="search"
              className="min-h-11"
              value={searchText}
              placeholder={t('searchPlaceholder')}
              onChange={(event) => setSearchText(event.target.value)}
              data-testid="sign-bulk-roster-search-input"
            />
          </div>

          <div className="min-w-0 space-y-1">
            <Label htmlFor={`${idPrefix}-branch`} className="text-xs">
              {t('branchFilterLabel')}
            </Label>
            <NativeSelect
              id={`${idPrefix}-branch`}
              className="min-h-11 w-full [&_select]:min-h-11"
              value={branchFilter}
              onChange={(event) => setBranchFilter(event.target.value)}
              data-testid="sign-bulk-roster-branch-select"
            >
              <NativeSelectOption value="all">{t('branchAllOption')}</NativeSelectOption>
              {summary.branches.map((branch) => (
                <NativeSelectOption key={branch.branchKey} value={branch.branchKey}>
                  {t('branchCountPill', {
                    label: branch.label || t('branchUnassigned'),
                    signed: String(branch.signed),
                    total: String(branch.total),
                  })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>

          <div className="min-w-0 space-y-1">
            <Label htmlFor={`${idPrefix}-status`} className="text-xs">
              {t('statusFilterLabel')}
            </Label>
            <NativeSelect
              id={`${idPrefix}-status`}
              className="min-h-11 w-full [&_select]:min-h-11"
              value={statusFilter}
              onChange={(event) =>
                setStatusFilter(event.target.value as BulkRosterStatusGroup | 'all')
              }
              data-testid="sign-bulk-roster-status-select"
            >
              <NativeSelectOption value="all">
                {t('summaryAll', { count: String(summary.total) })}
              </NativeSelectOption>
              {BULK_ROSTER_STATUS_GROUPS.map((group) => (
                <NativeSelectOption key={group} value={group}>
                  {t('reminderGroupOption', {
                    status: t(`statusGroups.${group}`),
                    count: String(statusCountMap[group]),
                  })}
                </NativeSelectOption>
              ))}
            </NativeSelect>
          </div>
        </div>

        {hasActiveFilters ? (
          <div className="flex justify-end">
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="min-h-11 text-xs"
              onClick={() => {
                setBranchFilter('all');
                setStatusFilter('all');
                setSearchText('');
              }}
              data-testid="sign-bulk-roster-clear-filters-btn"
            >
              {t('clearFiltersButton')}
            </Button>
          </div>
        ) : null}

        {/* 1-Tap Group Reminder Copy + Optional Vy Helper */}
        <div
          className="space-y-3 rounded-lg border border-border bg-muted/20 p-3"
          data-testid="sign-bulk-roster-reminder-box"
        >
          <div className="space-y-0.5">
            <p className="text-xs font-semibold text-foreground">{t('reminderHeading')}</p>
            <p className="text-xs text-muted-foreground">{t('reminderHintInfo')}</p>
          </div>

          <div className="flex flex-col gap-2.5 lg:flex-row lg:items-end lg:justify-between">
            <div className="min-w-0 space-y-1 lg:w-64">
              <Label htmlFor={`${idPrefix}-reminder-group`} className="text-xs">
                {t('reminderGroupLabel')}
              </Label>
              <NativeSelect
                id={`${idPrefix}-reminder-group`}
                className="min-h-11 w-full [&_select]:min-h-11"
                value={effectiveReminderGroup}
                onChange={(event) => {
                  setReminderGroup(event.target.value as BulkRosterReminderGroup);
                  setReminderGroupTouched(true);
                }}
                data-testid="sign-bulk-roster-reminder-group-select"
              >
                {BULK_ROSTER_REMINDER_GROUPS.map((group) => (
                  <NativeSelectOption key={group} value={group}>
                    {t('reminderGroupOption', {
                      status: t(`statusGroups.${group}`),
                      count: String(reminderGroupCounts[group]),
                    })}
                  </NativeSelectOption>
                ))}
              </NativeSelect>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                className="min-h-11 text-xs"
                disabled={zaloReminder.recipientCount === 0}
                onClick={() => void handleCopyReminder('zalo_sms')}
                data-testid="sign-bulk-roster-copy-zalo-btn"
              >
                {t('copyZaloButton', { count: String(zaloReminder.recipientCount) })}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 text-xs"
                disabled={emailReminder.recipientCount === 0}
                onClick={() => void handleCopyReminder('email')}
                data-testid="sign-bulk-roster-copy-email-btn"
              >
                {t('copyEmailButton', { count: String(emailReminder.recipientCount) })}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="min-h-11 text-xs"
                onClick={() => setPreviewOpen((prev) => !prev)}
                data-testid="sign-bulk-roster-preview-toggle-btn"
              >
                {previewOpen ? t('previewToggleHide') : t('previewToggleShow')}
              </Button>
              <AiActionButton
                aiModule="sign"
                blockedReason={vyBlockedReason}
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 gap-1.5 text-xs"
                disabled={
                  vyBlockedReason === null &&
                  (reminderGroupCounts[effectiveReminderGroup] === 0 || vyDraftMutation.isPending)
                }
                loading={vyDraftMutation.isPending}
                onClick={handleAskVyReminder}
                data-testid="sign-bulk-roster-vy-draft-btn"
              >
                <NavIcon name="appAi" className="text-proposal" />
                <span>
                  {vyDraftMutation.isPending ? t('vyDraftingButton') : t('vyDraftButton')}
                </span>
              </AiActionButton>
            </div>
          </div>

          {aiUnavailable ? (
            <p className="text-xs text-muted-foreground" data-testid="sign-bulk-roster-ai-off-notice">
              {t('vyAiOffNotice')}
            </p>
          ) : null}

          {previewOpen ? (
            <div
              className="grid grid-cols-1 gap-3 lg:grid-cols-2"
              data-testid="sign-bulk-roster-reminder-preview"
            >
              <div className="min-w-0 space-y-1 rounded-md border border-border bg-card p-2.5 text-xs">
                <p className="font-medium text-muted-foreground">{t('previewZaloLabel')}</p>
                <pre className="whitespace-pre-wrap font-sans text-foreground [overflow-wrap:anywhere]">
                  {zaloReminder.body}
                </pre>
              </div>
              <div className="min-w-0 space-y-1 rounded-md border border-border bg-card p-2.5 text-xs">
                <p className="font-medium text-muted-foreground">{t('previewEmailLabel')}</p>
                <pre className="whitespace-pre-wrap font-sans text-foreground [overflow-wrap:anywhere]">
                  {emailReminder.body}
                </pre>
              </div>
            </div>
          ) : null}

          {displayedVyCopy ? (
            <ProposalSurface
              proposed
              className="space-y-2.5 p-3"
              data-testid="sign-bulk-roster-vy-proposal"
            >
              <CoworkerAttribution
                coworker="gm"
                title={t('vyProposalTitle')}
                badgeLabel={displayedVyCopy.usedAi ? t('vyProposalBadge') : t('vyRuleBadge')}
                badgeVariant={displayedVyCopy.usedAi ? 'proposal' : 'secondary'}
                tag={displayedVyCopy.usedAi ? 'ai' : 'rule'}
                source={t('vyAdvisorySource')}
              />
              <div className="space-y-1.5 rounded-md border border-border bg-card p-2.5 text-xs">
                {displayedVyCopy.subject ? (
                  <p className="font-semibold text-foreground [overflow-wrap:anywhere]">
                    {displayedVyCopy.subject}
                  </p>
                ) : null}
                <p className="whitespace-pre-line text-foreground [overflow-wrap:anywhere]">
                  {displayedVyCopy.message}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  className="min-h-11 text-xs"
                  onClick={() => void handleCopyVyDraft()}
                  data-testid="sign-bulk-roster-vy-copy-btn"
                >
                  {t('vyCopyButton')}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="min-h-11 text-xs"
                  onClick={() => setVyDraftState(null)}
                  data-testid="sign-bulk-roster-vy-dismiss-btn"
                >
                  {t('vyDismissButton')}
                </Button>
              </div>
            </ProposalSurface>
          ) : null}
        </div>

        {/* Filtered Roster Table */}
        {filteredRows.length === 0 ? (
          <p
            className="rounded-md border border-dashed border-border px-3 py-6 text-center text-xs text-muted-foreground"
            data-testid="sign-bulk-roster-empty"
          >
            {t('emptyFiltered')}
          </p>
        ) : (
          <div className="min-w-0 overflow-x-auto rounded-md border border-border">
            <Table className="min-w-[720px]">
              <TableHeader>
                <TableRow>
                  <TableHead>{t('colRow')}</TableHead>
                  <TableHead>{t('colName')}</TableHead>
                  <TableHead>{t('colBranch')}</TableHead>
                  <TableHead>{t('colContact')}</TableHead>
                  <TableHead>{t('colSigningStatus')}</TableHead>
                  <TableHead>{t('colSignedAt')}</TableHead>
                  <TableHead className="text-right">{t('colActions')}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredRows.map((row) => {
                  const errText = formatRecipientError(row.recipient.errorCode);
                  const isErased = isErasedRecipientName(row.recipient.recipientName);
                  const canEditRowBranch = canManage && !isErased;
                  const isEditing = canEditRowBranch && editingRecipientId === row.recipient.id;
                  const editInputId = `${idPrefix}-branch-edit-${row.recipient.id}`;
                  const sourceLabel =
                    row.branchSource === 'override'
                      ? t('branchSourceOverride')
                      : row.branchSource === 'name'
                        ? t('branchSourceName')
                        : row.branchSource === 'email_domain'
                          ? t('branchSourceEmail')
                          : null;

                  return (
                    <TableRow
                      key={row.recipient.id}
                      data-testid={`sign-bulk-roster-row-${row.recipient.rowIndex}`}
                    >
                      <TableCell data-label={t('colRow')} className="tabular-nums text-xs">
                        {String(row.recipient.rowIndex)}
                      </TableCell>
                      <TableCell
                        data-label={t('colName')}
                        className="text-sm font-medium text-foreground"
                      >
                        {row.recipient.recipientName}
                      </TableCell>
                      <TableCell data-label={t('colBranch')} className="min-w-[170px]">
                        {isEditing ? (
                          <div className="space-y-1.5">
                            <Label htmlFor={editInputId} className="sr-only">
                              {t('editBranchLabel')}
                            </Label>
                            <Input
                              id={editInputId}
                              type="text"
                              className="min-h-11 text-xs"
                              value={branchDraft}
                              placeholder={t('editBranchPlaceholder')}
                              onChange={(event) => setBranchDraft(event.target.value)}
                              data-testid={`sign-bulk-roster-branch-input-${row.recipient.rowIndex}`}
                            />
                            <div className="flex flex-wrap gap-1.5">
                              <Button
                                type="button"
                                size="sm"
                                className="min-h-11 text-xs"
                                onClick={() =>
                                  handleSaveBranch(row.recipient.id, row.recipient.recipientName)
                                }
                                data-testid={`sign-bulk-roster-branch-save-${row.recipient.rowIndex}`}
                              >
                                {t('saveBranchButton')}
                              </Button>
                              {row.branchSource === 'override' ? (
                                <Button
                                  type="button"
                                  size="sm"
                                  variant="outline"
                                  className="min-h-11 text-xs"
                                  onClick={() =>
                                    handleClearBranchOverride(
                                      row.recipient.id,
                                      row.recipient.recipientName,
                                    )
                                  }
                                  data-testid={`sign-bulk-roster-branch-clear-${row.recipient.rowIndex}`}
                                >
                                  {t('clearBranchButton')}
                                </Button>
                              ) : null}
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="min-h-11 text-xs"
                                onClick={() => {
                                  setEditingRecipientId(null);
                                  setBranchDraft('');
                                }}
                                data-testid={`sign-bulk-roster-branch-cancel-${row.recipient.rowIndex}`}
                              >
                                {t('cancelBranchButton')}
                              </Button>
                            </div>
                          </div>
                        ) : (
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant={row.branch ? 'outline' : 'secondary'}>
                              {row.branch || t('branchUnassigned')}
                            </Badge>
                            {sourceLabel ? (
                              <span className="text-xs text-muted-foreground">{sourceLabel}</span>
                            ) : null}
                            {canEditRowBranch ? (
                              <Button
                                type="button"
                                size="sm"
                                variant="ghost"
                                className="min-h-11 px-2 text-xs"
                                aria-label={t('editBranchAria', {
                                  name: row.recipient.recipientName,
                                })}
                                onClick={() =>
                                  handleStartEditBranch(row.recipient.id, row.branch)
                                }
                                data-testid={`sign-bulk-roster-edit-branch-${row.recipient.rowIndex}`}
                              >
                                {t('editBranchButton')}
                              </Button>
                            ) : null}
                          </div>
                        )}
                      </TableCell>
                      <TableCell
                        data-label={t('colContact')}
                        className="text-xs text-muted-foreground"
                      >
                        <div>{row.recipient.recipientEmail || '-'}</div>
                        {row.recipient.recipientPhone ? (
                          <div>{row.recipient.recipientPhone}</div>
                        ) : null}
                      </TableCell>
                      <TableCell data-label={t('colSigningStatus')} className="space-y-1">
                        <Badge variant={STATUS_BADGE_VARIANT[row.statusGroup]}>
                          {t(`statusGroups.${row.statusGroup}`)}
                        </Badge>
                        {errText ? <p className="text-xs text-destructive">{errText}</p> : null}
                      </TableCell>
                      <TableCell
                        data-label={t('colSignedAt')}
                        className="whitespace-nowrap text-xs tabular-nums text-muted-foreground"
                      >
                        {row.signedAt ? f.dateTime(row.signedAt) : '-'}
                      </TableCell>
                      <TableCell data-label={t('colActions')} className="text-right">
                        {slug && row.recipient.envelopeId ? (
                          <Link
                            to="/o/$slug/sign/envelopes/$id"
                            params={{ slug, id: row.recipient.envelopeId }}
                            className={cn(
                              buttonVariants({ variant: 'outline', size: 'sm' }),
                              'min-h-11',
                            )}
                            data-testid={`sign-bulk-roster-open-envelope-${row.recipient.rowIndex}`}
                          >
                            {t('openEnvelopeLink')}
                          </Link>
                        ) : (
                          <span className="text-xs text-muted-foreground">-</span>
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
