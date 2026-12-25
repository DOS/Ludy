// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 41B Slice 3 (#12616): On-demand metered @Vy (gm) Material Waste &
// Over-Budget Consumption Audit Advisor for Project Site Material Delivery Receipts.
// Mounted in ProjectMaterialReceiptsPanel's advisorSlot (`material-receipts-advisor-slot`, manager-only).
// Zero auto-spend on mount, receipt switch, or scope switch: executes
// orpc.projects.materialReceipts.advisor strictly on explicit user click.
// Strict human-approval & money boundary: Vy only audits material consumption/waste risks and
// proposes safe non-financial preparation actions (`create_verification_task` or `create_audit_note`,
// tainted=true, humanApprovalRequired=true). Applying a proposal calls atomic
// projects.materialReceipts.applyProposal and NEVER approves/rejects receipts, modifies receipt
// quantities/unit prices/totals, or creates project_expense records.
// Strictly Vy (gm) only, fenced against org/project/receipt/scope/cache-epoch staleness,
// semantic theme tokens, >= 44px (min-h-11) mobile touch targets, accessible labels, zero
// uppercase Vietnamese headings.
import { useMutation } from '@tanstack/react-query';
import type {
  ProjectMaterialReceiptAdvisorAiState,
  ProjectMaterialReceiptAdvisorFlagCode,
  ProjectMaterialReceiptAdvisorPriority,
  ProjectMaterialReceiptAdvisorProposal,
  ProjectMaterialReceiptAdvisorProposalKind,
  ProjectMaterialReceiptAdvisorResult,
  ProjectMaterialReceiptAdvisorSeverity,
  ProjectMaterialReceiptDetail,
} from '@ludy/kernel-contract';
import { useEffect, useId, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../../i18n/provider.tsx';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { formatMaterialAmount } from '../../lib/project-material-receipts.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export type ProjectMaterialReceiptsAdvisorScope = 'all' | 'selected';

export interface ProjectMaterialReceiptsAdvisorProps {
  projectId: string;
  selectedReceiptId?: string | null | undefined;
  selectedReceiptLabel?: string | null | undefined;
  selectedReceiptLoading?: boolean | undefined;
  selectedReceipt?: ProjectMaterialReceiptDetail | null | undefined;
  canManage?: boolean | undefined;
  isArchived?: boolean | undefined;
  initialResult?: ProjectMaterialReceiptAdvisorResult | null | undefined;
  onReload?: (() => void) | undefined;
}

function severityBadgeVariant(
  severity: ProjectMaterialReceiptAdvisorSeverity,
): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'critical') return 'destructive';
  if (severity === 'warn') return 'warning';
  return 'secondary';
}

function priorityBadgeVariant(
  priority: ProjectMaterialReceiptAdvisorPriority,
): 'destructive' | 'warning' | 'outline' {
  if (priority === 'high') return 'destructive';
  if (priority === 'medium') return 'warning';
  return 'outline';
}

function proposalKindBadgeVariant(
  kind: ProjectMaterialReceiptAdvisorProposalKind,
): 'warning' | 'secondary' {
  return kind === 'create_verification_task' ? 'warning' : 'secondary';
}

function flagBadgeVariant(
  code: ProjectMaterialReceiptAdvisorFlagCode,
): 'destructive' | 'warning' | 'secondary' {
  if (
    code === 'BOQ_OVER_BUDGET' ||
    code === 'BOQ_LINE_ARCHIVED' ||
    code === 'DUPLICATE_RECEIPT_NUMBER' ||
    code === 'POTENTIAL_DUPLICATE_DELIVERY'
  ) {
    return 'destructive';
  }
  if (
    code === 'BOQ_NEAR_BUDGET' ||
    code === 'MISSING_SITE_LOG' ||
    code === 'DRAFT_SITE_LOG' ||
    code === 'SITE_LOG_NO_PHOTOS' ||
    code === 'UNIT_PRICE_SPIKE' ||
    code === 'ZERO_TOTAL_RECEIPT' ||
    code === 'STALE_SUBMITTED_RECEIPT' ||
    code === 'BOQ_UNALLOCATED' ||
    code === 'INCOMPLETE_RECEIPT_REFERENCE'
  ) {
    return 'warning';
  }
  return 'secondary';
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `01900000-0000-7000-8000-${Date.now().toString(16).padStart(12, '0').slice(0, 12)}`;
}

function proposalSignature(proposal: ProjectMaterialReceiptAdvisorProposal): string {
  const normTitle = proposal.title.trim().replace(/\s+/g, ' ').toLowerCase();
  const normDesc = proposal.description.trim().replace(/\s+/g, ' ').toLowerCase();
  return `${proposal.kind}:${proposal.receiptId ?? ''}:${proposal.budgetLineId ?? ''}:${normTitle}:${normDesc}`;
}

export function ProjectMaterialReceiptsAdvisor({
  projectId,
  selectedReceiptId: selectedReceiptIdProp,
  selectedReceiptLabel: selectedReceiptLabelProp,
  selectedReceiptLoading = false,
  selectedReceipt = null,
  canManage = true,
  isArchived = false,
  initialResult = null,
  onReload,
}: ProjectMaterialReceiptsAdvisorProps) {
  const t = useTranslations('projects.materialReceiptsVyAdvisor');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const scopeSelectId = useId();
  const checklistTextareaId = useId();

  const selectedReceiptId =
    selectedReceiptIdProp !== undefined
      ? selectedReceiptIdProp
      : (selectedReceipt?.receipt.id ?? null);
  const selectedReceiptLabel =
    selectedReceiptLabelProp ??
    (selectedReceipt
      ? selectedReceipt.receipt.receiptNumber
        ? `${selectedReceipt.receipt.receiptNumber} - ${selectedReceipt.receipt.materialName}`
        : selectedReceipt.receipt.materialName
      : null);

  const [scope, setScope] = useState<ProjectMaterialReceiptsAdvisorScope>(() =>
    initialResult?.receiptId ? 'selected' : 'all',
  );
  const [result, setResult] = useState<ProjectMaterialReceiptAdvisorResult | null>(initialResult);
  const [checklistText, setChecklistText] = useState(
    () => initialResult?.clarificationChecklistDraft ?? '',
  );
  const [copiedChecklist, setCopiedChecklist] = useState(false);
  const [appliedProposalKeys, setAppliedProposalKeys] = useState<string[]>([]);
  const [applyingProposalId, setApplyingProposalId] = useState<string | null>(null);
  const [advisorError, setAdvisorError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const effectiveReceiptId = scope === 'selected' ? selectedReceiptId : null;
  const isApplyDisabled = isArchived || !canManage;
  const isWaitingForSelectedDetail = scope === 'selected' && selectedReceiptLoading;

  const proposalIdempotencyKeysRef = useRef<Map<string, string>>(new Map());
  const getProposalIdempotencyKey = (proposal: ProjectMaterialReceiptAdvisorProposal): string => {
    const key = `${projectId}:${proposalSignature(proposal)}`;
    const existing = proposalIdempotencyKeysRef.current.get(key);
    if (existing) return existing;
    const created = newIdempotencyKey();
    proposalIdempotencyKeysRef.current.set(key, created);
    return created;
  };

  const requestContextRef = useRef<{
    orgId: string | null;
    projectId: string;
    receiptId: string | null;
    epoch: number;
    seq: number;
  }>({
    orgId: captureCurrentOrg(),
    projectId,
    receiptId: effectiveReceiptId,
    epoch: getCacheEpoch(queryClient),
    seq: 0,
  });

  const advisorMutation = useMutation(
    orpc.projects.materialReceipts.advisor.mutationOptions({
      onMutate: (vars) => {
        const targetReceiptId = vars.receiptId ?? null;
        const nextSeq = requestContextRef.current.seq + 1;
        requestContextRef.current = {
          orgId: captureCurrentOrg(),
          projectId,
          receiptId: targetReceiptId,
          epoch: getCacheEpoch(queryClient),
          seq: nextSeq,
        };
        setCopiedChecklist(false);
        setAdvisorError(null);
        setActionNotice(null);
        setActionError(null);
        return {
          orgId: requestContextRef.current.orgId,
          projectId,
          receiptId: targetReceiptId,
          epoch: requestContextRef.current.epoch,
          seq: nextSeq,
        };
      },
      onSuccess: (data, _vars, ctx) => {
        if (
          !ctx ||
          ctx.seq !== requestContextRef.current.seq ||
          ctx.projectId !== projectId ||
          ctx.receiptId !== requestContextRef.current.receiptId ||
          ctx.epoch !== getCacheEpoch(queryClient) ||
          !isSameOrgContext(ctx.orgId)
        ) {
          return;
        }
        setResult(data);
        setAdvisorError(null);
        setChecklistText(data.clarificationChecklistDraft);
        setApplyingProposalId(null);
        setCopiedChecklist(false);
      },
      onError: (err, _vars, ctx) => {
        if (
          !ctx ||
          ctx.seq !== requestContextRef.current.seq ||
          ctx.projectId !== projectId ||
          ctx.receiptId !== requestContextRef.current.receiptId ||
          ctx.epoch !== getCacheEpoch(queryClient) ||
          !isSameOrgContext(ctx.orgId)
        ) {
          return;
        }
        setAdvisorError(errorMessage(err));
      },
    }),
  );

  const applyProposalMutation = useMutation({
    mutationFn: async (proposal: ProjectMaterialReceiptAdvisorProposal) => {
      const res = await client.projects.materialReceipts.applyProposal({
        projectId,
        receiptId: proposal.receiptId,
        budgetLineId: proposal.budgetLineId,
        kind: proposal.kind,
        title: proposal.title,
        description: proposal.description,
        priority: proposal.priority,
        flagCodes: proposal.flagCodes,
        idempotencyKey: getProposalIdempotencyKey(proposal),
      });
      return {
        proposalId: proposal.id,
        proposalKey: proposalSignature(proposal),
        kind: res.kind,
        taskId: res.taskId,
        noteId: res.noteId,
      };
    },
    onMutate: (proposal) => {
      setApplyingProposalId(proposal.id);
      setActionNotice(null);
      setActionError(null);
      return {
        orgId: captureCurrentOrg(),
        projectId,
        epoch: getCacheEpoch(queryClient),
        seq: requestContextRef.current.seq,
      };
    },
    onSuccess: async (data, _vars, ctx) => {
      if (ctx && ctx.epoch === getCacheEpoch(queryClient) && isSameOrgContext(ctx.orgId)) {
        await queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
        if (data.kind === 'create_audit_note') {
          await queryClient.invalidateQueries({ queryKey: orpc.notes.key() });
        }
      }
      if (
        !ctx ||
        ctx.seq !== requestContextRef.current.seq ||
        ctx.projectId !== projectId ||
        ctx.epoch !== getCacheEpoch(queryClient) ||
        !isSameOrgContext(ctx.orgId)
      ) {
        return;
      }
      setApplyingProposalId(null);
      setAppliedProposalKeys((prev) =>
        prev.includes(data.proposalKey) ? prev : [...prev, data.proposalKey],
      );
      setActionError(null);
      setActionNotice(
        data.kind === 'create_audit_note'
          ? t('proposalAppliedNoteToast')
          : t('proposalAppliedTaskToast'),
      );
      onReload?.();
    },
    onError: (err, _vars, ctx) => {
      if (
        !ctx ||
        ctx.seq !== requestContextRef.current.seq ||
        ctx.projectId !== projectId ||
        ctx.epoch !== getCacheEpoch(queryClient) ||
        !isSameOrgContext(ctx.orgId)
      ) {
        return;
      }
      setApplyingProposalId(null);
      setActionError(errorMessage(err));
    },
  });

  const resetMutationsRef = useRef(() => {});
  resetMutationsRef.current = () => {
    advisorMutation.reset();
    applyProposalMutation.reset();
  };

  // Reset advisor state cleanly whenever projectId or initialResult changes.
  useEffect(() => {
    const nextScope: ProjectMaterialReceiptsAdvisorScope = initialResult?.receiptId
      ? 'selected'
      : 'all';
    const nextReceiptId = nextScope === 'selected' ? selectedReceiptId : null;
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      receiptId: nextReceiptId,
      epoch: getCacheEpoch(queryClient),
      seq: requestContextRef.current.seq + 1,
    };
    resetMutationsRef.current();
    proposalIdempotencyKeysRef.current.clear();
    setScope(nextScope);
    setResult(initialResult ?? null);
    setChecklistText(initialResult?.clarificationChecklistDraft ?? '');
    setAppliedProposalKeys([]);
    setApplyingProposalId(null);
    setCopiedChecklist(false);
    setAdvisorError(null);
    setActionNotice(null);
    setActionError(null);
  }, [projectId, initialResult]);

  // If the user switches selected receipt while scoped to 'selected', fence and clear stale results without auto-running.
  const prevSelectedReceiptIdRef = useRef<string | null>(selectedReceiptId);
  useEffect(() => {
    if (prevSelectedReceiptIdRef.current === selectedReceiptId) return;
    prevSelectedReceiptIdRef.current = selectedReceiptId;
    if (scope !== 'selected') return;
    if (!selectedReceiptId) {
      setScope('all');
    }
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      receiptId: selectedReceiptId,
      epoch: getCacheEpoch(queryClient),
      seq: requestContextRef.current.seq + 1,
    };
    resetMutationsRef.current();
    setResult(null);
    setChecklistText('');
    setApplyingProposalId(null);
    setCopiedChecklist(false);
    setAdvisorError(null);
    setActionNotice(null);
    setActionError(null);
  }, [selectedReceiptId, scope, projectId]);

  if (!canManage) {
    return null;
  }

  const appliedKeySet = new Set(appliedProposalKeys);

  const handleScopeChange = (nextScope: ProjectMaterialReceiptsAdvisorScope) => {
    if (nextScope === scope || applyProposalMutation.isPending) return;
    const nextReceiptId = nextScope === 'selected' ? selectedReceiptId : null;
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      receiptId: nextReceiptId,
      epoch: getCacheEpoch(queryClient),
      seq: requestContextRef.current.seq + 1,
    };
    resetMutationsRef.current();
    setScope(nextScope);
    setResult(null);
    setChecklistText('');
    setApplyingProposalId(null);
    setCopiedChecklist(false);
    setAdvisorError(null);
    setActionNotice(null);
    setActionError(null);
  };

  const handleAdviseClick = () => {
    if (
      advisorMutation.isPending ||
      applyProposalMutation.isPending ||
      isWaitingForSelectedDetail
    ) {
      return;
    }
    advisorMutation.mutate({
      projectId,
      ...(effectiveReceiptId ? { receiptId: effectiveReceiptId } : {}),
      locale,
    });
  };

  const handleApplyProposal = (proposal: ProjectMaterialReceiptAdvisorProposal) => {
    if (
      isApplyDisabled ||
      appliedKeySet.has(proposalSignature(proposal)) ||
      applyProposalMutation.isPending
    ) {
      return;
    }
    applyProposalMutation.mutate(proposal);
  };

  const handleCopyChecklist = async () => {
    const textToCopy = checklistText.trim();
    if (!textToCopy) return;
    setActionError(null);
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setActionError(t('copyChecklistFailed'));
      return;
    }
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopiedChecklist(true);
      setActionNotice(t('copiedChecklistToast'));
    } catch {
      setActionError(t('copyChecklistFailed'));
    }
  };

  const aiStateLabel = (state: ProjectMaterialReceiptAdvisorAiState): string =>
    state === 'used' ? t('badgeAi') : t('badgeDeterministic');

  const severityLabel = (severity: ProjectMaterialReceiptAdvisorSeverity): string => {
    switch (severity) {
      case 'critical':
        return t('severities.critical');
      case 'warn':
        return t('severities.warn');
      case 'info':
        return t('severities.info');
    }
  };

  const priorityLabel = (priority: ProjectMaterialReceiptAdvisorPriority): string => {
    switch (priority) {
      case 'high':
        return t('priorities.high');
      case 'medium':
        return t('priorities.medium');
      case 'low':
        return t('priorities.low');
    }
  };

  const proposalKindLabel = (kind: ProjectMaterialReceiptAdvisorProposalKind): string => {
    switch (kind) {
      case 'create_verification_task':
        return t('kinds.create_verification_task');
      case 'create_audit_note':
        return t('kinds.create_audit_note');
    }
  };

  const flagLabel = (code: ProjectMaterialReceiptAdvisorFlagCode): string => {
    switch (code) {
      case 'NO_RECEIPTS':
        return t('flags.NO_RECEIPTS');
      case 'NO_PENDING_RECEIPTS':
        return t('flags.NO_PENDING_RECEIPTS');
      case 'BOQ_OVER_BUDGET':
        return t('flags.BOQ_OVER_BUDGET');
      case 'BOQ_NEAR_BUDGET':
        return t('flags.BOQ_NEAR_BUDGET');
      case 'BOQ_LINE_ARCHIVED':
        return t('flags.BOQ_LINE_ARCHIVED');
      case 'BOQ_UNALLOCATED':
        return t('flags.BOQ_UNALLOCATED');
      case 'MISSING_SITE_LOG':
        return t('flags.MISSING_SITE_LOG');
      case 'DRAFT_SITE_LOG':
        return t('flags.DRAFT_SITE_LOG');
      case 'SITE_LOG_NO_PHOTOS':
        return t('flags.SITE_LOG_NO_PHOTOS');
      case 'DUPLICATE_RECEIPT_NUMBER':
        return t('flags.DUPLICATE_RECEIPT_NUMBER');
      case 'POTENTIAL_DUPLICATE_DELIVERY':
        return t('flags.POTENTIAL_DUPLICATE_DELIVERY');
      case 'UNIT_PRICE_SPIKE':
        return t('flags.UNIT_PRICE_SPIKE');
      case 'ZERO_TOTAL_RECEIPT':
        return t('flags.ZERO_TOTAL_RECEIPT');
      case 'STALE_SUBMITTED_RECEIPT':
        return t('flags.STALE_SUBMITTED_RECEIPT');
      case 'INCOMPLETE_RECEIPT_REFERENCE':
        return t('flags.INCOMPLETE_RECEIPT_REFERENCE');
    }
  };

  return (
    <Card
      className="space-y-4 border-border bg-card p-4"
      data-testid="project-material-receipts-vy-card"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CoworkerAttribution coworker="gm" />
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            {result && (
              <Badge
                variant={result.mode === 'ai' ? 'default' : 'secondary'}
                data-testid="material-receipts-vy-mode-badge"
              >
                {aiStateLabel(result.aiState)}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          {selectedReceiptId && (
            <div className="space-y-1">
              <Label htmlFor={scopeSelectId} className="text-xs text-muted-foreground">
                {t('scopeLabel')}
              </Label>
              <NativeSelect
                id={scopeSelectId}
                value={scope}
                disabled={advisorMutation.isPending || applyProposalMutation.isPending}
                onChange={(e) => {
                  const val = e.target.value;
                  if (val === 'all' || val === 'selected') {
                    handleScopeChange(val);
                  }
                }}
                className="w-52 [&>select]:min-h-11"
                data-testid="material-receipts-vy-scope-select"
              >
                <NativeSelectOption value="all">{t('scopeAll')}</NativeSelectOption>
                <NativeSelectOption value="selected">
                  {t('scopeSelected', { label: selectedReceiptLabel ?? '' })}
                </NativeSelectOption>
              </NativeSelect>
            </div>
          )}

          <Button
            type="button"
            size="sm"
            variant={result ? 'outline' : 'default'}
            className="min-h-11 shrink-0 gap-1.5"
            disabled={
              advisorMutation.isPending ||
              applyProposalMutation.isPending ||
              isWaitingForSelectedDetail
            }
            onClick={handleAdviseClick}
            data-testid="material-receipts-vy-advise-btn"
          >
            <ProjectIcon name="sparkles" className="h-4 w-4" aria-hidden="true" />
            <span>
              {advisorMutation.isPending
                ? t('loadingBtn')
                : result
                  ? t('refreshBtn')
                  : t('adviseBtn')}
            </span>
          </Button>
        </div>
      </div>

      {!result && !advisorMutation.isPending && !advisorError && (
        <p className="text-xs text-muted-foreground" data-testid="material-receipts-vy-idle-hint">
          {t('idleHint')}
        </p>
      )}

      {advisorMutation.isPending && <RowsSkeleton rows={3} />}

      {advisorError && <ErrorText>{advisorError}</ErrorText>}

      {actionError && <ErrorText>{actionError}</ErrorText>}

      {actionNotice && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
          data-testid="material-receipts-vy-action-notice"
        >
          {actionNotice}
        </div>
      )}

      {result && !advisorMutation.isPending && (
        <ProposalSurface
          as="section"
          proposed={result.mode === 'ai'}
          className="space-y-4"
          data-testid="material-receipts-vy-surface"
          data-advisor-mode={result.mode}
          data-advisor-ai-state={result.aiState}
        >
          <CoworkerAttribution
            coworker="gm"
            title={t('surfaceTitle')}
            titleAs="h3"
            badgeLabel={aiStateLabel(result.aiState)}
            badgeVariant={result.mode === 'ai' ? 'proposal' : 'secondary'}
          />

          <div className="space-y-4">
            <p
              className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
              data-testid="material-receipts-vy-human-approval-notice"
            >
              {t('humanApprovalNotice')}
            </p>

            {result.notice && (
              <p
                className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="material-receipts-vy-fallback-notice"
              >
                {result.notice}
              </p>
            )}

            <div className="space-y-2">
              {result.verifiedFlagCodes.length > 0 && (
                <div className="flex flex-wrap gap-1.5" data-testid="material-receipts-vy-flags">
                  {result.verifiedFlagCodes.map((code) => (
                    <Badge key={code} variant={flagBadgeVariant(code)}>
                      {flagLabel(code)}
                    </Badge>
                  ))}
                </div>
              )}

              <p className="text-sm text-foreground" data-testid="material-receipts-vy-summary">
                {result.summary}
              </p>

              <div
                className="grid grid-cols-2 gap-2 sm:grid-cols-4"
                data-testid="material-receipts-vy-stats"
              >
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.scope')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.scopeValue', {
                      receipts: String(result.stats.scannedReceiptCount),
                      pending: String(result.stats.pendingReceiptCount),
                    })}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.pendingSpend')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {formatMaterialAmount(
                      result.stats.totalPendingSpend,
                      result.stats.currency,
                      f.money,
                    )}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.approvedSpend')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {formatMaterialAmount(
                      result.stats.totalApprovedSpend,
                      result.stats.currency,
                      f.money,
                    )}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.findings')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.findingsValue', {
                      critical: String(result.stats.criticalCount),
                      warn: String(result.stats.warnCount),
                      info: String(result.stats.infoCount),
                    })}
                  </div>
                </div>
              </div>

              {result.highlights.length > 0 && (
                <ul
                  className="list-disc space-y-1 pl-5 text-xs text-muted-foreground"
                  data-testid="material-receipts-vy-highlights"
                >
                  {result.highlights.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              )}
            </div>

            <section
              aria-label={t('findingsRegionLabel')}
              className="space-y-2"
              data-testid="material-receipts-vy-findings"
            >
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('findingsHeading', { count: String(result.findings.length) })}
              </h4>

              {result.findings.length === 0 ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="material-receipts-vy-findings-empty"
                >
                  {t('findingsEmpty')}
                </p>
              ) : (
                <div className="space-y-2">
                  {result.findings.map((finding) => (
                    <div
                      key={finding.id}
                      className="space-y-1 rounded-md border border-border bg-background p-3"
                      data-testid={`material-receipts-vy-finding-${finding.id}`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={severityBadgeVariant(finding.severity)}>
                            {severityLabel(finding.severity)}
                          </Badge>
                          {finding.receiptLabel && (
                            <Badge variant="outline">{finding.receiptLabel}</Badge>
                          )}
                          {finding.budgetLineCode && (
                            <Badge variant="outline">{finding.budgetLineCode}</Badge>
                          )}
                          <Badge variant={flagBadgeVariant(finding.flagCode)}>
                            {flagLabel(finding.flagCode)}
                          </Badge>
                        </div>
                        {finding.affectedAmount !== null && (
                          <span className="text-xs font-semibold tabular-nums text-foreground">
                            {formatMaterialAmount(
                              finding.affectedAmount,
                              result.stats.currency,
                              f.money,
                            )}
                          </span>
                        )}
                      </div>
                      <p className="text-sm font-medium text-foreground">{finding.title}</p>
                      <p className="text-xs text-muted-foreground">{finding.detail}</p>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section
              aria-label={t('checklistHeading')}
              className="space-y-2 rounded-md border border-border bg-background p-3"
              data-testid="material-receipts-vy-checklist-draft"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label
                  htmlFor={checklistTextareaId}
                  className="text-xs font-semibold text-foreground"
                >
                  {t('checklistHeading')}
                </Label>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  onClick={handleCopyChecklist}
                  data-testid="material-receipts-vy-copy-checklist-btn"
                >
                  {copiedChecklist ? t('copiedChecklistBtn') : t('copyChecklistBtn')}
                </Button>
              </div>
              <Textarea
                id={checklistTextareaId}
                rows={4}
                value={checklistText}
                onChange={(e) => {
                  setChecklistText(e.target.value);
                  setCopiedChecklist(false);
                }}
                data-testid="material-receipts-vy-checklist-textarea"
              />
              <p className="text-xs text-muted-foreground">{t('checklistNoAutoSendNote')}</p>
            </section>

            <section
              aria-label={t('proposalsRegionLabel')}
              className="space-y-2"
              data-testid="material-receipts-vy-proposals"
            >
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('proposalsHeading', { count: String(result.proposals.length) })}
              </h4>

              {isApplyDisabled && result.proposals.length > 0 && (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="material-receipts-vy-archived-hint"
                >
                  {t('archivedReadOnlyHint')}
                </p>
              )}

              {result.proposals.length === 0 ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="material-receipts-vy-proposals-empty"
                >
                  {t('proposalsEmpty')}
                </p>
              ) : (
                <div className="space-y-2">
                  {result.proposals.map((proposal) => {
                    const isApplied = appliedKeySet.has(proposalSignature(proposal));
                    const isThisBusy = applyingProposalId === proposal.id;
                    const appliedBadgeLabel =
                      proposal.kind === 'create_audit_note'
                        ? t('proposalAppliedNoteBadge')
                        : t('proposalAppliedTaskBadge');
                    const applyBtnLabel =
                      proposal.kind === 'create_audit_note'
                        ? t('approveCreateNoteBtn')
                        : t('approveCreateTaskBtn');
                    return (
                      <div
                        key={proposal.id}
                        className="space-y-2 rounded-md border border-border bg-background p-3"
                        data-testid={`material-receipts-vy-proposal-${proposal.id}`}
                      >
                        <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-sm font-medium text-foreground">
                                {proposal.title}
                              </span>
                              <Badge variant={proposalKindBadgeVariant(proposal.kind)}>
                                {proposalKindLabel(proposal.kind)}
                              </Badge>
                              <Badge variant={priorityBadgeVariant(proposal.priority)}>
                                {priorityLabel(proposal.priority)}
                              </Badge>
                              {proposal.receiptLabel && (
                                <Badge variant="outline">{proposal.receiptLabel}</Badge>
                              )}
                              {proposal.budgetLineCode && (
                                <Badge variant="outline">{proposal.budgetLineCode}</Badge>
                              )}
                              {isApplied && (
                                <Badge
                                  variant="success"
                                  data-testid={`material-receipts-vy-applied-badge-${proposal.id}`}
                                >
                                  {appliedBadgeLabel}
                                </Badge>
                              )}
                            </div>
                            <p className="text-xs text-muted-foreground">{proposal.rationale}</p>
                            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                              {proposal.flagCodes.map((code) => (
                                <Badge key={code} variant={flagBadgeVariant(code)}>
                                  {flagLabel(code)}
                                </Badge>
                              ))}
                            </div>
                          </div>

                          <Button
                            type="button"
                            size="sm"
                            variant={isApplied ? 'outline' : 'default'}
                            className="min-h-11 shrink-0"
                            disabled={
                              isApplyDisabled || isApplied || applyProposalMutation.isPending
                            }
                            onClick={() => handleApplyProposal(proposal)}
                            data-testid={`material-receipts-vy-apply-btn-${proposal.id}`}
                          >
                            {isApplied
                              ? appliedBadgeLabel
                              : isThisBusy
                                ? t('creatingBtn')
                                : applyBtnLabel}
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        </ProposalSurface>
      )}
    </Card>
  );
}
