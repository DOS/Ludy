// SPDX-License-Identifier: AGPL-3.0-only
// 1-Click Routine Batch Approval Card (#13563, Refs #13366; docs/plan/vy-routines.md §5.2):
// - Loads grouped proposals for a Vy Routine run via vy.routine.run.proposals({ runId }).
// - batchEligibleItems: 1-click "Duyệt nhanh N đề xuất" (kernel.proposal.approve_run_batch + single StepUpDialog
//   for R3) and "Từ chối cả nhóm" (kernel.proposal.reject_run_batch with per-item revision & STALE_REVISION handling).
// - singleReviewItems: rendered directly underneath with inline summary/diff preview and 1-tap Duyệt / Từ chối
//   calling kernel.proposal.approve / kernel.proposal.reject (never bypassing SINGLE_APPROVAL_COMMANDS or anomalies).
import { useEffect, useId, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'use-intl';
import type {
  ApproveRunBatchInput,
  CoworkerKey,
  InboxDetail,
  VyRoutineRunProposalItem,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NavIcon } from '@ludy/ui/components/nav-icon';
import { Skeleton } from '@ludy/ui/components/skeleton';
import { cn } from '@ludy/ui/lib/utils';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage, isStepUpRequired, orpc } from '../../lib/api.ts';
import { createIdempotencyKey } from '../../lib/coworker-chat.ts';
import { pollEvery, SAFETY_POLL_MS, useStreamLive } from '../../lib/stream-hook.ts';
import { toast } from '../../lib/toast.ts';
import { PHONE_TARGET } from '../../lib/touch-target.ts';
import { resolveCoworkerDisplayName } from '../../lib/vy-routines.ts';
import { ProposalSurface } from '../proposal-surface.tsx';
import { StepUpDialog } from '../two-factor.tsx';
import { ErrorText } from '../ui.tsx';

export interface VyRoutineBatchCardProps {
  runId: string;
  slug: string;
  /** True for non-viewer roles that may reject individual pending proposals. */
  canReject?: boolean | undefined;
  orgBookCurrency?: string | undefined;
  coworkerNames: Partial<Record<CoworkerKey, string>>;
  onSettled?: (() => void) | undefined;
}

interface RefusedBatchItem {
  id: string;
  title: string;
  code: string;
  rule: string | null;
}

interface BatchOutcomeSummary {
  kind: 'approve' | 'reject';
  succeeded: number;
  refused: readonly RefusedBatchItem[];
}

type PendingStepUpAction =
  | { kind: 'batch'; runId: string; items: ApproveRunBatchInput['items'] }
  | {
      kind: 'single';
      id: string;
      revision: number;
      acceptFailedChecks: boolean;
      acceptUnverifiedSignature: boolean;
    };

interface SingleItemErrorState {
  id: string;
  error: unknown;
  isStale: boolean;
}

function errorCodeOf(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null;
  const record = error as { code?: unknown; data?: { code?: unknown } };
  if (typeof record.code === 'string') return record.code;
  if (record.data && typeof record.data.code === 'string') return record.data.code;
  return null;
}

function decidedBadgeVariant(status: string): 'success' | 'secondary' | 'warning' | 'destructive' | 'outline' {
  if (status === 'approved' || status === 'executed') return 'success';
  if (status === 'rejected') return 'secondary';
  if (status === 'expired') return 'warning';
  if (status === 'failed') return 'destructive';
  return 'outline';
}

function describeRefusalCode(
  code: string,
  rule: string | null,
  t: ReturnType<typeof useTranslations<'vyWorkspace.routines'>>,
): string {
  switch (code) {
    case 'BULK_NOT_ALLOWED':
      return t('batch.refusals.BULK_NOT_ALLOWED');
    case 'STALE_REVISION':
      return t('batch.refusals.STALE_REVISION');
    case 'FOUR_EYES_REQUIRED':
      return t('batch.refusals.FOUR_EYES_REQUIRED');
    case 'NOT_ELIGIBLE':
      return t('batch.refusals.NOT_ELIGIBLE');
    case 'FORBIDDEN':
      return t('batch.refusals.FORBIDDEN');
    case 'PROPOSAL_DECIDED':
      return t('batch.refusals.PROPOSAL_DECIDED');
    case 'PROPOSAL_EXPIRED':
      return t('batch.refusals.PROPOSAL_EXPIRED');
    default:
      return errorMessage({ code, data: rule ? { rule } : undefined });
  }
}

function extractQuickPreviewFacts(detail: InboxDetail): Array<{ key: string; label: string; value: string }> {
  const facts: Array<{ key: string; label: string; value: string }> = [];
  if (detail.engage) {
    for (const [idx, item] of (detail.engage.about ?? []).entries()) {
      if (item.value) facts.push({ key: `about:${idx}`, label: item.label, value: item.value });
    }
    for (const [idx, field] of (detail.engage.fields ?? []).entries()) {
      if (field.value) facts.push({ key: `field:${idx}`, label: field.key, value: field.value });
    }
    return facts;
  }
  if (detail.supplierPayment) {
    if (detail.supplierPayment.partyName) {
      facts.push({ key: 'party', label: 'Counterparty', value: detail.supplierPayment.partyName });
    }
    facts.push({
      key: 'bank',
      label: detail.supplierPayment.bankName,
      value: `••••${detail.supplierPayment.last4}`,
    });
    return facts;
  }
  if (detail.voucher) {
    if (detail.voucher.party?.name) {
      facts.push({ key: 'party', label: detail.voucher.cashAccount, value: detail.voucher.party.name });
    }
    if (detail.voucher.description) {
      facts.push({ key: 'desc', label: detail.voucher.date, value: detail.voucher.description.slice(0, 200) });
    }
    return facts;
  }
  if (detail.payload) {
    const party = detail.payload.direction === 'sale' ? detail.payload.buyer : detail.payload.seller;
    if (party?.name) {
      facts.push({ key: 'party', label: detail.payload.invoice.issueDate, value: party.name });
    }
    for (const [idx, line] of detail.payload.lines.slice(0, 4).entries()) {
      const desc = line.description?.trim() || line.account;
      facts.push({ key: `line:${idx}`, label: line.account, value: desc });
    }
    return facts;
  }
  if (detail.advanceRequest?.purpose) {
    facts.push({ key: 'purpose', label: detail.advanceRequest.date, value: detail.advanceRequest.purpose.slice(0, 200) });
  } else if (detail.advanceRefund?.note) {
    facts.push({ key: 'note', label: detail.advanceRefund.date, value: detail.advanceRefund.note.slice(0, 200) });
  } else if (detail.expenseClaim?.title) {
    facts.push({ key: 'claim', label: detail.expenseClaim.date, value: detail.expenseClaim.title.slice(0, 200) });
  } else if (detail.reversal?.reason) {
    facts.push({ key: 'reversal', label: detail.reversal.entryDate, value: detail.reversal.reason.slice(0, 200) });
  }
  return facts;
}

function SingleProposalQuickPreview({
  proposalId,
  revision,
  onLoaded,
}: {
  proposalId: string;
  revision: number;
  onLoaded: (key: string, hasFacts: boolean) => void;
}) {
  const t = useTranslations('vyWorkspace.routines');
  const detailQuery = useQuery({
    ...orpc.inbox.get.queryOptions({ input: { id: proposalId } }),
    staleTime: 15_000,
    retry: false,
  });

  const facts = detailQuery.data ? extractQuickPreviewFacts(detailQuery.data) : [];
  const loadedKey = `${proposalId}:${revision}`;
  const hasFacts = facts.length > 0;
  const loaded = detailQuery.isSuccess;

  useEffect(() => {
    if (loaded) {
      onLoaded(loadedKey, hasFacts);
    }
  }, [loaded, loadedKey, hasFacts, onLoaded]);

  if (detailQuery.isPending) {
    return (
      <div aria-busy="true" data-testid={`vy-single-preview-loading-${proposalId}`} className="space-y-1.5 rounded-md border border-border/60 bg-muted/20 p-2">
        <span className="sr-only">{t('batch.previewLoading')}</span>
        <Skeleton className="h-3.5 w-3/4" />
        <Skeleton className="h-3.5 w-1/2" />
      </div>
    );
  }

  if (detailQuery.isError || !detailQuery.data) {
    return (
      <div data-testid={`vy-single-preview-error-${proposalId}`}>
        <ErrorText>{t('batch.previewLoadError')}</ErrorText>
      </div>
    );
  }

  if (facts.length === 0) {
    return (
      <p
        data-testid={`vy-single-preview-empty-${proposalId}`}
        className="rounded-md bg-muted/50 px-2.5 py-1.5 text-xs text-muted-foreground"
      >
        {t('batch.previewEmptyNotice')}
      </p>
    );
  }

  return (
    <dl
      data-testid={`vy-single-preview-body-${proposalId}`}
      className="max-h-40 space-y-1 overflow-y-auto rounded-md border border-border/60 bg-muted/20 px-2.5 py-2 text-xs"
    >
      {facts.map((fact) => (
        <div key={fact.key} className="flex flex-wrap items-baseline justify-between gap-2">
          <dt className="shrink-0 text-muted-foreground">{fact.label}</dt>
          <dd className="min-w-0 break-words text-right text-foreground">{fact.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function VyRoutineBatchCard({
  runId,
  slug,
  canReject = true,
  orgBookCurrency,
  coworkerNames,
  onSettled,
}: VyRoutineBatchCardProps) {
  const t = useTranslations('vyWorkspace.routines');
  const tc = useTranslations('common');
  const f = useFormat();
  const qc = useQueryClient();
  const live = useStreamLive();
  const batchRejectReasonId = useId();

  const [batchRejectOpen, setBatchRejectOpen] = useState(false);
  const [batchRejectReason, setBatchRejectReason] = useState('');
  const [confirmedBatchSigKeys, setConfirmedBatchSigKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmedSingleSigKeys, setConfirmedSingleSigKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmedSingleFailedKeys, setConfirmedSingleFailedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [expandedPreviewIds, setExpandedPreviewIds] = useState<ReadonlySet<string>>(() => new Set());
  const [previewedSingleKeys, setPreviewedSingleKeys] = useState<ReadonlyMap<string, boolean>>(() => new Map());
  const [singleRejectItemId, setSingleRejectItemId] = useState<string | null>(null);
  const [singleRejectReason, setSingleRejectReason] = useState('');
  const [busySingleId, setBusySingleId] = useState<string | null>(null);
  const [singleItemError, setSingleItemError] = useState<SingleItemErrorState | null>(null);
  const [lastOutcome, setLastOutcome] = useState<BatchOutcomeSummary | null>(null);
  const [pendingStepUp, setPendingStepUp] = useState<PendingStepUpAction | null>(null);

  const batchApproveBtnRef = useRef<HTMLButtonElement>(null);
  const lastSingleApproveBtnRef = useRef<HTMLButtonElement | null>(null);
  const lastStepUpKindRef = useRef<'batch' | 'single'>('batch');
  const activeRunIdRef = useRef(runId);
  activeRunIdRef.current = runId;
  const activeScopeRef = useRef(`${slug}:${runId}`);
  activeScopeRef.current = `${slug}:${runId}`;

  const proposalsQuery = useQuery({
    ...orpc.vy.routines.runProposals.queryOptions({ input: { runId } }),
    enabled: Boolean(runId),
    staleTime: 10_000,
    refetchInterval: pollEvery(live, 30_000, SAFETY_POLL_MS),
    retry: false,
  });

  const invalidateAfterDecision = () => {
    void qc.invalidateQueries({ queryKey: orpc.vy.routines.runProposals.key() });
    void qc.invalidateQueries({ queryKey: orpc.vy.routines.runDetail.key() });
    void qc.invalidateQueries({ queryKey: orpc.vy.routines.runsList.key() });
    void qc.invalidateQueries({ queryKey: orpc.vy.routines.list.key() });
    void qc.invalidateQueries({ queryKey: orpc.vy.activity.list.key() });
    void qc.invalidateQueries({ queryKey: orpc.vy.activity.detail.key() });
    void qc.invalidateQueries({ queryKey: orpc.inbox.list.key() });
    void qc.invalidateQueries({ queryKey: orpc.today.list.key() });
    onSettled?.();
  };

  const itemsById = new Map<string, VyRoutineRunProposalItem>();
  if (proposalsQuery.data) {
    for (const item of proposalsQuery.data.batchEligibleItems) itemsById.set(item.id.toLowerCase(), item);
    for (const item of proposalsQuery.data.singleReviewItems) itemsById.set(item.id.toLowerCase(), item);
    for (const item of proposalsQuery.data.decidedItems) itemsById.set(item.id.toLowerCase(), item);
  }

  const approveBatchMutation = useMutation(
    orpc.vy.routines.approveRunBatch.mutationOptions({
      onSuccess: (res, variables) => {
        invalidateAfterDecision();
        if (activeRunIdRef.current !== variables.runId) return;
        setPendingStepUp(null);
        const approvedCount = res.results.filter((r) => r.outcome === 'approved').length;
        const refusedItems: RefusedBatchItem[] = res.results
          .filter((r): r is Extract<typeof r, { outcome: 'refused' }> => r.outcome === 'refused')
          .map((r) => ({
            id: r.id,
            title: itemsById.get(r.id.toLowerCase())?.title ?? r.id,
            code: r.code,
            rule: r.rule,
          }));

        setLastOutcome({ kind: 'approve', succeeded: approvedCount, refused: refusedItems });

        if (refusedItems.length === 0) {
          toast(t('batch.toasts.batchApprovedAll', { count: String(approvedCount) }), 'success');
        } else if (approvedCount > 0) {
          toast(
            t('batch.toasts.batchApprovedPartial', {
              approved: String(approvedCount),
              refused: String(refusedItems.length),
            }),
            'error',
          );
        }
      },
      onError: (err, variables) => {
        if (activeRunIdRef.current !== variables.runId) return;
        if (isStepUpRequired(err)) {
          lastStepUpKindRef.current = 'batch';
          setPendingStepUp({
            kind: 'batch',
            runId: variables.runId,
            items: variables.items,
          });
        }
      },
    }),
  );

  const rejectBatchMutation = useMutation(
    orpc.vy.routines.rejectRunBatch.mutationOptions({
      onSuccess: (res, variables) => {
        invalidateAfterDecision();
        if (activeRunIdRef.current !== variables.runId) return;
        setBatchRejectOpen(false);
        setBatchRejectReason('');
        const rejectedCount = res.results.filter((r) => r.outcome === 'rejected').length;
        const refusedItems: RefusedBatchItem[] = res.results
          .filter((r): r is Extract<typeof r, { outcome: 'refused' }> => r.outcome === 'refused')
          .map((r) => ({
            id: r.id,
            title: itemsById.get(r.id.toLowerCase())?.title ?? r.id,
            code: r.code,
            rule: r.rule,
          }));

        setLastOutcome({ kind: 'reject', succeeded: rejectedCount, refused: refusedItems });

        if (refusedItems.length === 0) {
          toast(t('batch.toasts.batchRejectedAll', { count: String(rejectedCount) }), 'success');
        } else if (rejectedCount > 0) {
          toast(
            t('batch.toasts.batchRejectedPartial', {
              rejected: String(rejectedCount),
              refused: String(refusedItems.length),
            }),
            'error',
          );
        }
      },
    }),
  );

  const singleApproveScopeRef = useRef<string | null>(null);
  const singleApproveMutation = useMutation(
    orpc.inbox.approve.mutationOptions({
      onSuccess: () => {
        invalidateAfterDecision();
        if (singleApproveScopeRef.current !== activeScopeRef.current) return;
        setPendingStepUp(null);
        setSingleItemError(null);
        toast(t('batch.toasts.singleApproved'), 'success');
      },
      onError: (err, variables) => {
        if (singleApproveScopeRef.current !== activeScopeRef.current) return;
        if (isStepUpRequired(err)) {
          lastStepUpKindRef.current = 'single';
          setPendingStepUp({
            kind: 'single',
            id: variables.id,
            revision: variables.revision,
            acceptFailedChecks: variables.acceptFailedChecks === true,
            acceptUnverifiedSignature: variables.acceptUnverifiedSignature === true,
          });
          return;
        }
        const code = errorCodeOf(err);
        setSingleItemError({
          id: variables.id,
          error: err,
          isStale: code === 'STALE_REVISION',
        });
      },
      onSettled: () => {
        if (singleApproveScopeRef.current === activeScopeRef.current) {
          setBusySingleId(null);
        }
      },
    }),
  );

  const singleRejectScopeRef = useRef<string | null>(null);
  const singleRejectMutation = useMutation(
    orpc.inbox.reject.mutationOptions({
      onSuccess: () => {
        invalidateAfterDecision();
        if (singleRejectScopeRef.current !== activeScopeRef.current) return;
        setSingleRejectItemId(null);
        setSingleRejectReason('');
        setSingleItemError(null);
        toast(t('batch.toasts.singleRejected'), 'success');
      },
      onError: (err, variables) => {
        if (singleRejectScopeRef.current !== activeScopeRef.current) return;
        setSingleItemError({
          id: variables.id,
          error: err,
          isStale: errorCodeOf(err) === 'STALE_REVISION',
        });
      },
      onSettled: () => {
        if (singleRejectScopeRef.current === activeScopeRef.current) {
          setBusySingleId(null);
        }
      },
    }),
  );

  const resetApproveBatch = approveBatchMutation.reset;
  const resetRejectBatch = rejectBatchMutation.reset;
  const resetSingleApprove = singleApproveMutation.reset;
  const resetSingleReject = singleRejectMutation.reset;

  // Reset all transient per-run UI and mutation state whenever runId or slug changes.
  useEffect(() => {
    setBatchRejectOpen(false);
    setBatchRejectReason('');
    setConfirmedBatchSigKeys(new Set());
    setConfirmedSingleSigKeys(new Set());
    setConfirmedSingleFailedKeys(new Set());
    setExpandedPreviewIds(new Set());
    setPreviewedSingleKeys(new Map());
    setSingleRejectItemId(null);
    setSingleRejectReason('');
    setBusySingleId(null);
    setSingleItemError(null);
    setLastOutcome(null);
    setPendingStepUp(null);
    lastSingleApproveBtnRef.current = null;
    resetApproveBatch();
    resetRejectBatch();
    resetSingleApprove();
    resetSingleReject();
  }, [runId, slug, resetApproveBatch, resetRejectBatch, resetSingleApprove, resetSingleReject]);

  const handlePreviewLoaded = useRef((key: string, hasFacts: boolean) => {
    setPreviewedSingleKeys((prev) => {
      if (prev.get(key) === hasFacts) return prev;
      const next = new Map(prev);
      next.set(key, hasFacts);
      return next;
    });
  }).current;

  if (proposalsQuery.isPending) {
    return (
      <div
        aria-busy="true"
        data-testid={`vy-routine-batch-loading-${runId}`}
        className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3"
      >
        <span className="sr-only">{t('batch.loading')}</span>
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="h-9 w-full" />
      </div>
    );
  }

  if (proposalsQuery.isError) {
    return (
      <div
        data-testid={`vy-routine-batch-error-${runId}`}
        className="space-y-2 rounded-lg border border-border/70 bg-muted/20 p-3"
      >
        <ErrorText>{errorMessage(proposalsQuery.error) || t('batch.loadError')}</ErrorText>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => void proposalsQuery.refetch()}
          className={cn('h-8 text-xs', PHONE_TARGET)}
        >
          {tc('retry')}
        </Button>
      </div>
    );
  }

  const data = proposalsQuery.data;
  if (!data) return null;

  const { batchEligibleItems, singleReviewItems, decidedItems } = data;
  const totalCount = batchEligibleItems.length + singleReviewItems.length + decidedItems.length;
  if (totalCount === 0 && !lastOutcome) return null;

  const hasPending = batchEligibleItems.length > 0 || singleReviewItems.length > 0;
  const batchSigConfirmed = batchEligibleItems.every(
    (item) =>
      item.signatureStatus !== 'unverified' || confirmedBatchSigKeys.has(`${item.id}:${item.revision}`),
  );
  const batchBusy = approveBatchMutation.isPending || rejectBatchMutation.isPending;
  const anyBusy = batchBusy || busySingleId !== null;
  const hasStaleOutcome = Boolean(lastOutcome?.refused.some((r) => r.code === 'STALE_REVISION'));

  const handleBatchApprove = () => {
    if (batchEligibleItems.length === 0 || !batchSigConfirmed || anyBusy) return;
    setLastOutcome(null);
    approveBatchMutation.reset();
    rejectBatchMutation.reset();
    approveBatchMutation.mutate({
      runId,
      items: batchEligibleItems.map((item) => {
        const itemKey = `${item.id}:${item.revision}`;
        return {
          id: item.id,
          revision: item.revision,
          ...(item.signatureStatus === 'unverified' && confirmedBatchSigKeys.has(itemKey)
            ? { acceptUnverifiedSignature: true }
            : {}),
        };
      }),
      idempotencyKey: createIdempotencyKey(),
    });
  };

  const handleBatchRejectConfirm = () => {
    if (batchEligibleItems.length === 0 || anyBusy) return;
    setLastOutcome(null);
    approveBatchMutation.reset();
    rejectBatchMutation.reset();
    const trimmedReason = batchRejectReason.trim();
    rejectBatchMutation.mutate({
      runId,
      items: batchEligibleItems.map((item) => ({
        id: item.id,
        revision: item.revision,
      })),
      ...(trimmedReason ? { reason: trimmedReason } : {}),
      idempotencyKey: createIdempotencyKey(),
    });
  };

  const handleSingleApprove = (item: VyRoutineRunProposalItem, buttonEl: HTMLButtonElement | null) => {
    if (!item.canApprove || anyBusy) return;
    const itemKey = `${item.id}:${item.revision}`;
    const acceptUnverifiedSignature =
      item.signatureStatus === 'unverified' && confirmedSingleSigKeys.has(itemKey);
    const acceptFailedChecks = item.failedChecks > 0 && confirmedSingleFailedKeys.has(itemKey);
    if (item.signatureStatus === 'unverified' && !acceptUnverifiedSignature) return;
    if (item.failedChecks > 0 && !acceptFailedChecks) return;

    lastSingleApproveBtnRef.current = buttonEl;
    singleApproveScopeRef.current = activeScopeRef.current;
    setSingleItemError(null);
    setBusySingleId(item.id);
    singleApproveMutation.reset();
    singleApproveMutation.mutate({
      id: item.id,
      revision: item.revision,
      ...(acceptFailedChecks ? { acceptFailedChecks: true } : {}),
      ...(acceptUnverifiedSignature ? { acceptUnverifiedSignature: true } : {}),
      idempotencyKey: createIdempotencyKey(),
    });
  };

  const handleSingleRejectConfirm = (item: VyRoutineRunProposalItem) => {
    if (anyBusy) return;
    singleRejectScopeRef.current = activeScopeRef.current;
    setSingleItemError(null);
    setBusySingleId(item.id);
    singleRejectMutation.reset();
    const trimmed = singleRejectReason.trim();
    singleRejectMutation.mutate({
      id: item.id,
      ...(trimmed ? { reason: trimmed } : {}),
    });
  };

  const handleStepUpVerified = () => {
    const action = pendingStepUp;
    setPendingStepUp(null);
    if (!action) return;
    if (action.kind === 'batch') {
      approveBatchMutation.reset();
      approveBatchMutation.mutate({
        runId: action.runId,
        items: action.items,
        idempotencyKey: createIdempotencyKey(),
      });
      return;
    }
    singleApproveScopeRef.current = activeScopeRef.current;
    setBusySingleId(action.id);
    singleApproveMutation.reset();
    singleApproveMutation.mutate({
      id: action.id,
      revision: action.revision,
      ...(action.acceptFailedChecks ? { acceptFailedChecks: true } : {}),
      ...(action.acceptUnverifiedSignature ? { acceptUnverifiedSignature: true } : {}),
      idempotencyKey: createIdempotencyKey(),
    });
  };

  const handleStepUpCancel = () => {
    setPendingStepUp(null);
    approveBatchMutation.reset();
    singleApproveMutation.reset();
  };

  const toggleKeyInSet = (
    setter: Dispatch<SetStateAction<ReadonlySet<string>>>,
    key: string,
    checked: boolean,
  ) => {
    setter((prev) => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  };

  const batchError =
    (approveBatchMutation.error && !isStepUpRequired(approveBatchMutation.error)
      ? approveBatchMutation.error
      : null) ?? rejectBatchMutation.error;

  const stepUpActionText =
    pendingStepUp?.kind === 'batch'
      ? t('batch.stepUpApproveAction', { count: String(pendingStepUp.items.length) })
      : t('batch.stepUpSingleAction');

  return (
    <ProposalSurface
      proposed={hasPending}
      data-testid={`vy-routine-batch-card-${runId}`}
      className="min-w-0 space-y-3 p-3.5"
    >
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-xs font-semibold text-foreground">
              {hasPending ? t('batch.heading') : t('batch.decidedHeading')}
            </h3>
            {batchEligibleItems.length > 0 ? (
              <Badge variant="proposal" data-testid={`vy-batch-eligible-count-${runId}`}>
                {t('batch.eligibleCountBadge', { count: String(batchEligibleItems.length) })}
              </Badge>
            ) : null}
            {singleReviewItems.length > 0 ? (
              <Badge variant="warning" data-testid={`vy-batch-single-count-${runId}`}>
                {t('batch.singleCountBadge', { count: String(singleReviewItems.length) })}
              </Badge>
            ) : null}
          </div>
        </div>

        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={proposalsQuery.isFetching}
          onClick={() => {
            setLastOutcome(null);
            setSingleItemError(null);
            void proposalsQuery.refetch();
          }}
          data-testid={`vy-batch-refresh-${runId}`}
          className={cn('h-8 text-xs text-muted-foreground', PHONE_TARGET)}
        >
          {t('batch.refresh')}
        </Button>
      </div>

      {/* Partial-refusal & settlement outcome feedback */}
      {lastOutcome ? (
        <div
          role="status"
          aria-live="polite"
          data-testid={`vy-batch-outcome-${runId}`}
          className={cn(
            'space-y-2 rounded-lg border px-3 py-2.5 text-xs',
            lastOutcome.refused.length > 0
              ? 'border-warning/40 bg-warning/10 text-foreground'
              : 'border-success/40 bg-success/10 text-foreground',
          )}
        >
          <p className="font-medium">
            {lastOutcome.kind === 'approve'
              ? lastOutcome.refused.length === 0
                ? t('batch.outcomeApprovedAll', { count: String(lastOutcome.succeeded) })
                : lastOutcome.succeeded > 0
                  ? t('batch.outcomeApprovedPartial', {
                      approved: String(lastOutcome.succeeded),
                      refused: String(lastOutcome.refused.length),
                    })
                  : t('batch.outcomeApprovedNone', { refused: String(lastOutcome.refused.length) })
              : lastOutcome.refused.length === 0
                ? t('batch.outcomeRejectedAll', { count: String(lastOutcome.succeeded) })
                : lastOutcome.succeeded > 0
                  ? t('batch.outcomeRejectedPartial', {
                      rejected: String(lastOutcome.succeeded),
                      refused: String(lastOutcome.refused.length),
                    })
                  : t('batch.outcomeRejectedNone', { refused: String(lastOutcome.refused.length) })}
          </p>

          {hasStaleOutcome ? (
            <div
              data-testid={`vy-batch-stale-notice-${runId}`}
              className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/40 bg-background/80 px-2.5 py-2"
            >
              <span className="text-foreground">{t('batch.staleRevisionBanner')}</span>
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setLastOutcome(null);
                  void proposalsQuery.refetch();
                }}
                data-testid={`vy-batch-refresh-stale-${runId}`}
                className={cn('h-8 text-xs', PHONE_TARGET)}
              >
                {t('batch.refreshStaleButton')}
              </Button>
            </div>
          ) : null}

          {lastOutcome.refused.length > 0 ? (
            <ul className="space-y-1.5 pl-0" data-testid={`vy-batch-refused-list-${runId}`}>
              {lastOutcome.refused.map((r) => (
                <li
                  key={r.id}
                  data-testid={`vy-batch-refused-item-${r.id}`}
                  className="flex flex-wrap items-baseline justify-between gap-2 rounded-md border border-border/70 bg-background/80 px-2.5 py-1.5"
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <Link
                      to="/$slug/inbox/$id"
                      params={{ slug, id: r.id }}
                      className={cn(
                        'inline-flex items-center rounded-sm font-medium text-primary underline-offset-4 hover:underline break-words focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                        PHONE_TARGET,
                      )}
                    >
                      {r.title}
                    </Link>
                    <p className="text-muted-foreground break-words">
                      {describeRefusalCode(r.code, r.rule, t)}
                    </p>
                  </div>
                  <Badge variant="outline" className="font-mono text-xs">
                    {r.code}
                  </Badge>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      {/* Top-level batch mutation error */}
      {batchError ? (
        <div data-testid={`vy-batch-error-${runId}`}>
          <ErrorText>{errorMessage(batchError)}</ErrorText>
        </div>
      ) : null}

      {/* Section A: Batch-Eligible Items (1-click batch approve / batch reject) */}
      {batchEligibleItems.length > 0 ? (
        <div
          data-testid={`vy-batch-eligible-section-${runId}`}
          className="space-y-2.5 rounded-lg border border-border/70 bg-background/80 p-3"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-semibold text-foreground">
              {t('batch.eligibleHeading', { count: String(batchEligibleItems.length) })}
            </p>
          </div>

          <ul className="space-y-1.5">
            {batchEligibleItems.map((item) => {
              const actorName = resolveCoworkerDisplayName(item.coworkerKey, coworkerNames);
              const currency = item.currency || orgBookCurrency;
              const itemKey = `${item.id}:${item.revision}`;
              const needsItemSigCheck = item.signatureStatus === 'unverified';
              return (
                <li
                  key={item.id}
                  data-testid={`vy-batch-eligible-item-${item.id}`}
                  className="space-y-1.5 rounded-md border border-border/60 bg-background px-2.5 py-2 text-xs"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Link
                          to="/$slug/inbox/$id"
                          params={{ slug, id: item.id }}
                          data-testid={`vy-routine-run-proposal-link-${item.id}`}
                          className={cn(
                            'inline-flex items-center rounded-sm font-medium text-foreground underline-offset-4 hover:text-primary hover:underline break-words focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                            PHONE_TARGET,
                          )}
                        >
                          {item.title}
                        </Link>
                        <Badge variant="outline" className="text-xs">
                          {actorName}
                        </Badge>
                        {item.warnChecks > 0 ? (
                          <Badge variant="warning" className="text-xs">
                            {t('batch.warnChecksBadge', { count: String(item.warnChecks) })}
                          </Badge>
                        ) : null}
                        {needsItemSigCheck ? (
                          <Badge variant="warning" className="text-xs">
                            {t('batch.unverifiedSignatureBadge')}
                          </Badge>
                        ) : null}
                      </div>
                      {item.sellerName || item.issueDate ? (
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground">
                          {item.sellerName ? <span className="break-words">{item.sellerName}</span> : null}
                          {item.issueDate ? <span className="tabular-nums">{f.date(item.issueDate)}</span> : null}
                        </div>
                      ) : null}
                    </div>
                    {item.total ? (
                      <span className="shrink-0 font-mono text-xs font-semibold text-foreground tabular-nums">
                        {f.money(item.total, currency)}
                      </span>
                    ) : null}
                  </div>
                  {needsItemSigCheck ? (
                    <label className="flex cursor-pointer items-start gap-2 border-t border-border/50 pt-1.5 text-xs text-foreground">
                      <Checkbox
                        checked={confirmedBatchSigKeys.has(itemKey)}
                        onCheckedChange={(next) =>
                          toggleKeyInSet(setConfirmedBatchSigKeys, itemKey, Boolean(next))
                        }
                        data-testid={`vy-batch-item-signature-confirm-${item.id}`}
                        className="mt-0.5"
                      />
                      <span>{t('batch.batchItemUnverifiedSignatureConfirm')}</span>
                    </label>
                  ) : null}
                </li>
              );
            })}
          </ul>

          {batchRejectOpen ? (
            <div
              data-testid={`vy-batch-reject-form-${runId}`}
              className="space-y-2 rounded-md border border-border bg-muted/30 p-2.5"
            >
              <label htmlFor={batchRejectReasonId} className="block text-xs font-medium text-foreground">
                {t('batch.rejectReasonLabel')}
              </label>
              <Input
                id={batchRejectReasonId}
                value={batchRejectReason}
                onChange={(event) => setBatchRejectReason(event.target.value)}
                placeholder={t('batch.rejectReasonPlaceholder')}
                maxLength={500}
                data-testid={`vy-batch-reject-reason-${runId}`}
                className={cn('h-9 text-xs', PHONE_TARGET)}
              />
              <div className="flex flex-wrap items-center gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={anyBusy}
                  onClick={handleBatchRejectConfirm}
                  data-testid={`vy-batch-reject-confirm-${runId}`}
                  className={cn('h-8 text-xs', PHONE_TARGET)}
                >
                  {rejectBatchMutation.isPending
                    ? t('batch.rejectingAll')
                    : t('batch.confirmRejectAll', { count: String(batchEligibleItems.length) })}
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={anyBusy}
                  onClick={() => {
                    setBatchRejectOpen(false);
                    setBatchRejectReason('');
                  }}
                  data-testid={`vy-batch-reject-cancel-${runId}`}
                  className={cn('h-8 text-xs', PHONE_TARGET)}
                >
                  {t('batch.cancel')}
                </Button>
              </div>
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <Button
                ref={batchApproveBtnRef}
                type="button"
                size="sm"
                variant="default"
                disabled={!batchSigConfirmed || anyBusy}
                onClick={handleBatchApprove}
                data-testid={`vy-batch-approve-btn-${runId}`}
                className={cn('h-9 text-xs font-medium', PHONE_TARGET)}
              >
                {approveBatchMutation.isPending
                  ? t('batch.approvingAll')
                  : t('batch.approveAllButton', { count: String(batchEligibleItems.length) })}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={anyBusy}
                onClick={() => setBatchRejectOpen(true)}
                data-testid={`vy-batch-reject-btn-${runId}`}
                className={cn('h-9 text-xs', PHONE_TARGET)}
              >
                {t('batch.rejectAllButton')}
              </Button>
            </div>
          )}
        </div>
      ) : null}

      {/* Section B: Single-Review Items (never bypasses SINGLE_APPROVAL_COMMANDS or anomaly checks) */}
      {singleReviewItems.length > 0 ? (
        <div
          data-testid={`vy-batch-single-section-${runId}`}
          className="space-y-2 rounded-lg border border-border/70 bg-background/80 p-3"
        >
          <div className="space-y-0.5">
            <h4 className="text-xs font-semibold text-foreground">
              {t('batch.singleReviewHeading', { count: String(singleReviewItems.length) })}
            </h4>
            <p className="text-xs text-muted-foreground">{t('batch.singleReviewHint')}</p>
          </div>

          <ul className="space-y-2">
            {singleReviewItems.map((item) => {
              const actorName = resolveCoworkerDisplayName(item.coworkerKey, coworkerNames);
              const currency = item.currency || orgBookCurrency;
              const itemKey = `${item.id}:${item.revision}`;
              const needsSigCheck = item.signatureStatus === 'unverified';
              const needsFailedCheck = item.failedChecks > 0;
              const sigChecked = !needsSigCheck || confirmedSingleSigKeys.has(itemKey);
              const failedChecked = !needsFailedCheck || confirmedSingleFailedKeys.has(itemKey);
              const hasInlineSummary = Boolean(item.total || item.sellerName);
              const isPreviewExpanded = expandedPreviewIds.has(item.id);
              const previewLoadedWithFacts = previewedSingleKeys.get(itemKey) === true;
              const previewSatisfied = hasInlineSummary || previewLoadedWithFacts;
              const canSubmitSingleApprove = item.canApprove && previewSatisfied && sigChecked && failedChecked;
              const isItemBusy = busySingleId === item.id;
              const isRejectingThis = singleRejectItemId === item.id;
              const itemErr = singleItemError?.id === item.id ? singleItemError : null;
              const allowReject = canReject;

              return (
                <li
                  key={item.id}
                  data-testid={`vy-single-proposal-${item.id}`}
                  className="space-y-2 rounded-md border border-border/70 bg-background p-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-medium text-foreground break-words">{item.title}</span>
                        <Badge variant="outline" className="text-xs">
                          {actorName}
                        </Badge>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-muted-foreground">
                        {item.sellerName ? <span className="break-words">{item.sellerName}</span> : null}
                        {item.issueDate ? <span className="tabular-nums">{f.date(item.issueDate)}</span> : null}
                      </div>
                    </div>
                    {item.total ? (
                      <span className="shrink-0 font-mono text-xs font-semibold text-foreground tabular-nums">
                        {f.money(item.total, currency)}
                      </span>
                    ) : null}
                  </div>

                  {/* Reason chips showing why individual review is required */}
                  <div className="flex flex-wrap items-center gap-1.5">
                    {item.isSingleApprovalOnly ? (
                      <Badge variant="proposal" data-testid={`vy-single-only-badge-${item.id}`}>
                        {t('batch.singleApprovalOnlyBadge')}
                      </Badge>
                    ) : null}
                    {item.anomalyChecks > 0 ? (
                      <Badge variant="warning" data-testid={`vy-single-anomaly-badge-${item.id}`}>
                        {t('batch.anomalyBadge', { count: String(item.anomalyChecks) })}
                      </Badge>
                    ) : null}
                    {item.failedChecks > 0 ? (
                      <Badge variant="destructive" data-testid={`vy-single-failed-badge-${item.id}`}>
                        {t('batch.failedChecksBadge', { count: String(item.failedChecks) })}
                      </Badge>
                    ) : null}
                    {item.warnChecks > 0 ? (
                      <Badge variant="warning">
                        {t('batch.warnChecksBadge', { count: String(item.warnChecks) })}
                      </Badge>
                    ) : null}
                    {needsSigCheck ? (
                      <Badge variant="warning">{t('batch.unverifiedSignatureBadge')}</Badge>
                    ) : null}
                  </div>

                  {isPreviewExpanded ? (
                    <SingleProposalQuickPreview
                      proposalId={item.id}
                      revision={item.revision}
                      onLoaded={handlePreviewLoaded}
                    />
                  ) : !hasInlineSummary && item.canApprove ? (
                    <p
                      data-testid={`vy-single-preview-required-${item.id}`}
                      className="rounded-md bg-muted/50 px-2.5 py-1.5 text-xs text-muted-foreground"
                    >
                      {t('batch.previewRequiredNotice')}
                    </p>
                  ) : null}

                  {!item.canApprove ? (
                    <p
                      data-testid={`vy-single-ineligible-${item.id}`}
                      className="rounded-md bg-muted/60 px-2.5 py-1.5 text-xs text-muted-foreground"
                    >
                      {item.approveRefusalCode === 'FOUR_EYES_REQUIRED'
                        ? t('batch.fourEyesIneligible')
                        : t('batch.notEligible')}
                    </p>
                  ) : (
                    <>
                      {needsSigCheck ? (
                        <label className="flex cursor-pointer items-start gap-2 text-xs text-foreground">
                          <Checkbox
                            checked={confirmedSingleSigKeys.has(itemKey)}
                            onCheckedChange={(next) =>
                              toggleKeyInSet(setConfirmedSingleSigKeys, itemKey, Boolean(next))
                            }
                            data-testid={`vy-single-sig-check-${item.id}`}
                            className="mt-0.5"
                          />
                          <span>{t('batch.singleUnverifiedSignatureConfirm')}</span>
                        </label>
                      ) : null}
                      {needsFailedCheck ? (
                        <label className="flex cursor-pointer items-start gap-2 text-xs text-foreground">
                          <Checkbox
                            checked={confirmedSingleFailedKeys.has(itemKey)}
                            onCheckedChange={(next) =>
                              toggleKeyInSet(setConfirmedSingleFailedKeys, itemKey, Boolean(next))
                            }
                            data-testid={`vy-single-failed-check-${item.id}`}
                            className="mt-0.5"
                          />
                          <span>{t('batch.singleFailedChecksConfirm')}</span>
                        </label>
                      ) : null}
                    </>
                  )}

                  {isRejectingThis ? (
                    <div
                      data-testid={`vy-single-reject-form-${item.id}`}
                      className="space-y-2 rounded-md border border-border bg-muted/30 p-2"
                    >
                      <Input
                        value={singleRejectReason}
                        onChange={(event) => setSingleRejectReason(event.target.value)}
                        placeholder={t('batch.rejectReasonPlaceholder')}
                        maxLength={500}
                        aria-label={t('batch.rejectReasonLabel')}
                        data-testid={`vy-single-reject-reason-${item.id}`}
                        className={cn('h-9 text-xs', PHONE_TARGET)}
                      />
                      <div className="flex flex-wrap items-center gap-2">
                        <Button
                          type="button"
                          size="sm"
                          variant="destructive"
                          disabled={anyBusy}
                          onClick={() => handleSingleRejectConfirm(item)}
                          data-testid={`vy-single-reject-confirm-${item.id}`}
                          className={cn('h-8 text-xs', PHONE_TARGET)}
                        >
                          {isItemBusy && singleRejectMutation.isPending
                            ? t('batch.singleRejecting')
                            : t('batch.confirmSingleReject')}
                        </Button>
                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={anyBusy}
                          onClick={() => {
                            setSingleRejectItemId(null);
                            setSingleRejectReason('');
                          }}
                          className={cn('h-8 text-xs', PHONE_TARGET)}
                        >
                          {t('batch.cancel')}
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center gap-2">
                      {item.canApprove ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="default"
                          disabled={!canSubmitSingleApprove || anyBusy}
                          onClick={(event) => handleSingleApprove(item, event.currentTarget)}
                          data-testid={`vy-single-approve-btn-${item.id}`}
                          className={cn('h-8 text-xs', PHONE_TARGET)}
                        >
                          {isItemBusy && singleApproveMutation.isPending
                            ? t('batch.singleApproving')
                            : t('batch.singleApprove')}
                        </Button>
                      ) : null}
                      {allowReject ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={anyBusy}
                          onClick={() => {
                            setSingleRejectItemId(item.id);
                            setSingleRejectReason('');
                          }}
                          data-testid={`vy-single-reject-btn-${item.id}`}
                          className={cn('h-8 text-xs', PHONE_TARGET)}
                        >
                          {t('batch.singleReject')}
                        </Button>
                      ) : null}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        aria-expanded={isPreviewExpanded}
                        onClick={() =>
                          toggleKeyInSet(setExpandedPreviewIds, item.id, !isPreviewExpanded)
                        }
                        data-testid={`vy-single-preview-toggle-${item.id}`}
                        className={cn('h-8 text-xs text-muted-foreground', PHONE_TARGET)}
                      >
                        {isPreviewExpanded ? t('batch.previewToggleHide') : t('batch.previewToggleShow')}
                      </Button>
                      <Link
                        to="/$slug/inbox/$id"
                        params={{ slug, id: item.id }}
                        data-testid={`vy-routine-run-proposal-link-${item.id}`}
                        className={cn(
                          'inline-flex items-center gap-1 text-xs font-medium text-primary underline-offset-4 hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                          PHONE_TARGET,
                        )}
                      >
                        <span>{t('batch.openDetail')}</span>
                        <NavIcon name="chevronRight" className="size-3" />
                      </Link>
                    </div>
                  )}

                  {itemErr ? (
                    <div data-testid={`vy-single-error-${item.id}`} className="space-y-1.5">
                      <ErrorText>
                        {itemErr.isStale ? t('batch.refusals.STALE_REVISION') : errorMessage(itemErr.error)}
                      </ErrorText>
                      {itemErr.isStale ? (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setSingleItemError(null);
                            void proposalsQuery.refetch();
                          }}
                          className={cn('h-8 text-xs', PHONE_TARGET)}
                        >
                          {t('batch.refreshStaleButton')}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {/* Section C: Already Decided Items */}
      {decidedItems.length > 0 ? (
        <div
          data-testid={`vy-batch-decided-section-${runId}`}
          className="space-y-1.5 border-t border-border/60 pt-2.5"
        >
          <p className="text-xs font-medium text-muted-foreground">
            {t('batch.decidedSectionHeading', { count: String(decidedItems.length) })}
          </p>
          <ul className="space-y-1">
            {decidedItems.map((item) => (
              <li
                key={item.id}
                data-testid={`vy-decided-proposal-${item.id}`}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/50 bg-background/60 px-2.5 py-1.5 text-xs"
              >
                <Link
                  to="/$slug/inbox/$id"
                  params={{ slug, id: item.id }}
                  data-testid={`vy-routine-run-proposal-link-${item.id}`}
                  className={cn(
                    'inline-flex min-w-0 flex-1 items-center truncate rounded-sm font-medium text-foreground underline-offset-4 hover:text-primary hover:underline focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none',
                    PHONE_TARGET,
                  )}
                >
                  {item.title}
                </Link>
                <Badge variant={decidedBadgeVariant(item.status)}>
                  {item.status === 'approved'
                    ? t('batch.proposalStatuses.approved')
                    : item.status === 'executed'
                      ? t('batch.proposalStatuses.executed')
                      : item.status === 'rejected'
                        ? t('batch.proposalStatuses.rejected')
                        : item.status === 'expired'
                          ? t('batch.proposalStatuses.expired')
                          : item.status === 'failed'
                            ? t('batch.proposalStatuses.failed')
                            : item.status}
                </Badge>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <StepUpDialog
        open={pendingStepUp !== null}
        action={stepUpActionText}
        onVerified={handleStepUpVerified}
        onCancel={handleStepUpCancel}
        returnFocus={() =>
          lastStepUpKindRef.current === 'single' ? lastSingleApproveBtnRef.current : batchApproveBtnRef.current
        }
      />
    </ProposalSurface>
  );
}
