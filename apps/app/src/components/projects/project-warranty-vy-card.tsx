// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 37C Slice 3 (#11969): On-demand metered @Vy (gm) Warranty Coverage,
// Dispatch & Out-of-Warranty Quote Advisor card.
// Zero auto-spend on mount: executes orpc.projects.warranties.advise strictly on explicit
// manager click. Every write or outbound draft requires explicit human confirmation:
//   - Apply coverage verdict (maps to projects.snags.update or parent callback)
//   - Prefill subcontractor Work Order or assign recommended internal member
//   - Copy client reply draft to clipboard (zero auto-send)
//   - Prefill Change Order / out-of-warranty quote draft (parent callback or confirmed draft)
// Strictly Vy (gm) only, fenced against org/project/snag/cache-epoch staleness, decimal.js
// money formatting, semantic theme tokens, >= 44px (min-h-11) mobile targets, accessible regions.
import { useMutation } from '@tanstack/react-query';
import type {
  ProjectSnagCoverageVerdict,
  ProjectWarrantyAdvisorAiState,
  ProjectWarrantyAdvisorDispatchRecommendation,
  ProjectWarrantyAdvisorFlagCode,
  ProjectWarrantyAdvisorPriority,
  ProjectWarrantyAdvisorQuoteLine,
  ProjectWarrantyAdvisorResult,
  ProjectWarrantyAdvisorVerdict,
} from '@ludy/kernel-contract';
import { Decimal, money } from '@ludy/l10n-vn';
import { useEffect, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@ludy/ui/components/table';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { formatDecimalMoney } from '../../lib/projects-time.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export interface ProjectWarrantyVyCardProps {
  projectId: string;
  snagId: string;
  snagCode?: string | undefined;
  snagTitle?: string | undefined;
  canManage?: boolean | undefined;
  initialResult?: ProjectWarrantyAdvisorResult | null | undefined;
  memberDisplayNames?: Record<string, string> | undefined;
  workOrderDispatchBlocked?: boolean | undefined;
  disabled?: boolean | undefined;
  onApplyCoverageVerdict?:
    | ((payload: {
        snagId: string;
        coverageVerdict: ProjectSnagCoverageVerdict;
        warrantyId: string | null;
      }) => void)
    | undefined;
  onPrefillWorkOrder?:
    | ((payload: {
        snagId: string;
        recommendation: ProjectWarrantyAdvisorDispatchRecommendation;
        result: ProjectWarrantyAdvisorResult;
      }) => void)
    | undefined;
  onPrefillChangeOrder?:
    | ((payload: {
        snagId: string;
        title: string;
        description: string;
        amountDelta: string;
        lines: ProjectWarrantyAdvisorQuoteLine[];
        result: ProjectWarrantyAdvisorResult;
      }) => void)
    | undefined;
  onApplied?: (() => void) | undefined;
}

function mapAdvisorVerdictToSnagVerdict(
  result: ProjectWarrantyAdvisorResult,
): ProjectSnagCoverageVerdict | null {
  if (result.coverageVerdict === 'in_warranty') return 'covered';
  if (result.coverageVerdict === 'out_of_warranty') {
    return result.outOfWarrantyQuoteLines.length > 0 ? 'billable_change' : 'out_of_scope';
  }
  // needs_inspection requires on-site verification and must not overwrite an existing decision.
  return null;
}

function verdictBadgeVariant(
  verdict: ProjectWarrantyAdvisorVerdict,
): 'success' | 'warning' | 'destructive' {
  if (verdict === 'in_warranty') return 'success';
  if (verdict === 'out_of_warranty') return 'destructive';
  return 'warning';
}

function priorityBadgeVariant(
  priority: ProjectWarrantyAdvisorPriority,
): 'destructive' | 'warning' | 'outline' {
  if (priority === 'high') return 'destructive';
  if (priority === 'medium') return 'warning';
  return 'outline';
}

function flagBadgeVariant(
  code: ProjectWarrantyAdvisorFlagCode,
): 'success' | 'secondary' | 'destructive' | 'warning' {
  if (code === 'SLA_BREACHED' || code === 'CRITICAL_DEFECT' || code === 'WARRANTY_EXPIRED') {
    return 'destructive';
  }
  if (code === 'WITHIN_WARRANTY_WINDOW') return 'success';
  if (code === 'OUT_OF_SCOPE_SIGNAL' || code === 'PORTAL_TAINTED_DEFECT') return 'warning';
  return 'secondary';
}

function sumQuoteLinesDecimal(lines: readonly ProjectWarrantyAdvisorQuoteLine[]): string {
  let acc = new Decimal(0);
  for (const line of lines) {
    try {
      acc = acc.plus(money(line.estimatedTotal));
    } catch {
      // Ignore malformed rows; server contract guarantees valid decimals.
    }
  }
  return acc.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
}

// Client-safe scope summary for Change Order descriptions (portal-visible):
// strictly excludes internal hourly cost rates, unit prices, and internal rationale.
function buildClientSafeChangeOrderDescription(
  result: ProjectWarrantyAdvisorResult,
  snagTitle: string | undefined,
): string {
  const header = snagTitle ? `${result.snagCode}: ${snagTitle}` : result.snagCode;
  const lineSummary = result.outOfWarrantyQuoteLines
    .map((line, idx) => `${idx + 1}. ${line.description} (${line.quantity} ${line.unit})`)
    .join('\n');
  return [header, lineSummary].filter(Boolean).join('\n\n').slice(0, 3800);
}

const VALID_BILLABLE_AMOUNT_RE = /^\d{1,14}(?:\.\d{1,2})?$/;
const UNRESOLVED_MEMBER_LABEL_RE = /^(?:Thành viên|Member)\s+#\d+\b/i;

function resolveDispatchLabel(
  rec: ProjectWarrantyAdvisorDispatchRecommendation,
  memberDisplayNames?: Record<string, string>,
): string {
  if (rec.kind === 'member') {
    const mapped = memberDisplayNames?.[rec.targetId]?.trim();
    if (mapped) return mapped;
  }
  return rec.label;
}

function isUnresolvedMemberLabel(
  rec: ProjectWarrantyAdvisorDispatchRecommendation,
  resolvedLabel: string,
): boolean {
  return rec.kind === 'member' && UNRESOLVED_MEMBER_LABEL_RE.test(resolvedLabel.trim());
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `01900000-0000-7000-8000-${Date.now().toString(16).padStart(12, '0').slice(0, 12)}`;
}

export function ProjectWarrantyVyCard({
  projectId,
  snagId,
  snagCode,
  snagTitle,
  canManage = true,
  initialResult = null,
  memberDisplayNames,
  workOrderDispatchBlocked = false,
  disabled = false,
  onApplyCoverageVerdict,
  onPrefillWorkOrder,
  onPrefillChangeOrder,
  onApplied,
}: ProjectWarrantyVyCardProps) {
  const t = useTranslations('projects.warrantyVyAdvisor');
  const locale = useLocale() === 'en' ? 'en' : 'vi';

  const [result, setResult] = useState<ProjectWarrantyAdvisorResult | null>(initialResult);
  const [confirmApplyVerdict, setConfirmApplyVerdict] = useState<ProjectSnagCoverageVerdict | null>(
    null,
  );
  const [alsoLinkWarranty, setAlsoLinkWarranty] = useState(false);
  const [confirmAssignMember, setConfirmAssignMember] =
    useState<ProjectWarrantyAdvisorDispatchRecommendation | null>(null);
  const [confirmCreateChangeOrder, setConfirmCreateChangeOrder] = useState(false);
  const [billableAmountInput, setBillableAmountInput] = useState('');
  const [changeOrderIdemKey, setChangeOrderIdemKey] = useState<string | null>(null);
  const [copiedReply, setCopiedReply] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const requestContextRef = useRef<{
    orgId: string | null;
    projectId: string;
    snagId: string;
    epoch: number;
    seq: number;
  }>({
    orgId: captureCurrentOrg(),
    projectId,
    snagId,
    epoch: getCacheEpoch(queryClient),
    seq: 0,
  });

  const adviseMutation = useMutation(
    orpc.projects.warranties.advise.mutationOptions({
      onMutate: () => {
        const nextSeq = requestContextRef.current.seq + 1;
        requestContextRef.current = {
          orgId: captureCurrentOrg(),
          projectId,
          snagId,
          epoch: getCacheEpoch(queryClient),
          seq: nextSeq,
        };
        setConfirmApplyVerdict(null);
        setAlsoLinkWarranty(false);
        setConfirmAssignMember(null);
        setConfirmCreateChangeOrder(false);
        setBillableAmountInput('');
        setChangeOrderIdemKey(null);
        setCopiedReply(false);
        setActionNotice(null);
        setActionError(null);
        return {
          orgId: requestContextRef.current.orgId,
          projectId,
          snagId,
          epoch: requestContextRef.current.epoch,
          seq: nextSeq,
        };
      },
      onSuccess: (data, _vars, ctx) => {
        if (
          !ctx ||
          ctx.seq !== requestContextRef.current.seq ||
          ctx.projectId !== projectId ||
          ctx.snagId !== snagId ||
          ctx.epoch !== getCacheEpoch(queryClient) ||
          !isSameOrgContext(ctx.orgId)
        ) {
          return;
        }
        setConfirmApplyVerdict(null);
        setAlsoLinkWarranty(false);
        setConfirmAssignMember(null);
        setConfirmCreateChangeOrder(false);
        setBillableAmountInput('');
        setChangeOrderIdemKey(null);
        setCopiedReply(false);
        setResult(data);
      },
    }),
  );

  const captureWriteContext = () => ({
    orgId: captureCurrentOrg(),
    projectId,
    snagId,
    epoch: getCacheEpoch(queryClient),
  });

  const isSameOrgAndEpoch = (
    ctx: { orgId: string | null; projectId: string; snagId: string; epoch: number } | undefined,
  ): boolean =>
    Boolean(ctx && ctx.epoch === getCacheEpoch(queryClient) && isSameOrgContext(ctx.orgId));

  const isStaleWriteContext = (
    ctx: { orgId: string | null; projectId: string; snagId: string; epoch: number } | undefined,
  ): boolean =>
    !ctx ||
    ctx.projectId !== projectId ||
    ctx.snagId !== snagId ||
    ctx.epoch !== getCacheEpoch(queryClient) ||
    !isSameOrgContext(ctx.orgId);

  const applyVerdictMutation = useMutation({
    mutationFn: async (payload: {
      coverageVerdict: ProjectSnagCoverageVerdict;
      warrantyId?: string | undefined;
    }) => {
      return client.projects.snags.update({
        projectId,
        snagId,
        coverageVerdict: payload.coverageVerdict,
        ...(payload.warrantyId ? { warrantyId: payload.warrantyId } : {}),
        idempotencyKey: newIdempotencyKey(),
      });
    },
    onMutate: () => captureWriteContext(),
    onSuccess: async (_data, _vars, ctx) => {
      if (isSameOrgAndEpoch(ctx)) {
        await queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
      }
      if (isStaleWriteContext(ctx)) return;
      setConfirmApplyVerdict(null);
      setAlsoLinkWarranty(false);
      setActionError(null);
      setActionNotice(t('appliedVerdictToast'));
      onApplied?.();
    },
    onError: (err, _vars, ctx) => {
      if (isStaleWriteContext(ctx)) return;
      setActionError(errorMessage(err));
    },
  });

  const assignMemberMutation = useMutation({
    mutationFn: async (assigneeUserId: string) => {
      return client.projects.snags.update({
        projectId,
        snagId,
        assigneeUserId,
        idempotencyKey: newIdempotencyKey(),
      });
    },
    onMutate: () => captureWriteContext(),
    onSuccess: async (_data, _vars, ctx) => {
      if (isSameOrgAndEpoch(ctx)) {
        await queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
      }
      if (isStaleWriteContext(ctx)) return;
      setConfirmAssignMember(null);
      setActionError(null);
      setActionNotice(t('assignedMemberToast'));
      onApplied?.();
    },
    onError: (err, _vars, ctx) => {
      if (isStaleWriteContext(ctx)) return;
      setActionError(errorMessage(err));
    },
  });

  const createChangeOrderMutation = useMutation({
    mutationFn: async (payload: {
      activeResult: ProjectWarrantyAdvisorResult;
      billableAmount: string;
      idempotencyKey: string;
    }) => {
      const title = t('changeOrderDraftTitle', { code: payload.activeResult.snagCode }).slice(0, 180);
      const description = buildClientSafeChangeOrderDescription(payload.activeResult, snagTitle);
      return client.projects.changeOrders.create({
        projectId,
        title,
        description,
        amountDelta: payload.billableAmount,
        idempotencyKey: payload.idempotencyKey,
      });
    },
    onMutate: () => captureWriteContext(),
    onSuccess: async (_data, _vars, ctx) => {
      if (isSameOrgAndEpoch(ctx)) {
        await queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
      }
      if (isStaleWriteContext(ctx)) return;
      setConfirmCreateChangeOrder(false);
      setBillableAmountInput('');
      setChangeOrderIdemKey(null);
      setActionError(null);
      setActionNotice(t('changeOrderDraftCreatedToast'));
      onApplied?.();
    },
    onError: (err, _vars, ctx) => {
      if (isStaleWriteContext(ctx)) return;
      setActionError(errorMessage(err));
    },
  });

  const resetMutationsRef = useRef(() => {});
  resetMutationsRef.current = () => {
    adviseMutation.reset();
    applyVerdictMutation.reset();
    assignMemberMutation.reset();
    createChangeOrderMutation.reset();
  };

  useEffect(() => {
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      snagId,
      epoch: getCacheEpoch(queryClient),
      seq: requestContextRef.current.seq + 1,
    };
    resetMutationsRef.current();
    setResult(initialResult ?? null);
    setConfirmApplyVerdict(null);
    setAlsoLinkWarranty(false);
    setConfirmAssignMember(null);
    setConfirmCreateChangeOrder(false);
    setBillableAmountInput('');
    setChangeOrderIdemKey(null);
    setCopiedReply(false);
    setActionNotice(null);
    setActionError(null);
  }, [projectId, snagId, initialResult]);

  if (!canManage) {
    return null;
  }

  const handleAdviseClick = () => {
    if (disabled || adviseMutation.isPending) return;
    adviseMutation.mutate({ projectId, snagId, locale });
  };

  const handleApplyVerdictClick = () => {
    if (!result) return;
    const mapped = mapAdvisorVerdictToSnagVerdict(result);
    if (!mapped) return;
    if (onApplyCoverageVerdict) {
      onApplyCoverageVerdict({
        snagId: result.snagId,
        coverageVerdict: mapped,
        warrantyId: result.matchedWarrantyId,
      });
      setActionNotice(t('appliedVerdictCallbackToast'));
      setActionError(null);
      return;
    }
    setConfirmApplyVerdict(mapped);
    setAlsoLinkWarranty(false);
    setActionNotice(null);
    setActionError(null);
  };

  const handleDispatchActionClick = (rec: ProjectWarrantyAdvisorDispatchRecommendation) => {
    if (!result) return;
    const displayLabel = resolveDispatchLabel(rec, memberDisplayNames);
    if (isUnresolvedMemberLabel(rec, displayLabel)) return;
    const resolvedRec: ProjectWarrantyAdvisorDispatchRecommendation =
      displayLabel === rec.label ? rec : { ...rec, label: displayLabel };
    setActionNotice(null);
    setActionError(null);
    if (resolvedRec.kind === 'subcontractor') {
      if (workOrderDispatchBlocked) return;
      if (onPrefillWorkOrder) {
        onPrefillWorkOrder({ snagId: result.snagId, recommendation: resolvedRec, result });
        setActionNotice(t('workOrderPrefilledToast'));
      } else {
        setActionNotice(t('workOrderManualHint', { label: resolvedRec.label }));
      }
      return;
    }
    setConfirmAssignMember(resolvedRec);
  };

  const handleCopyClientReply = async () => {
    if (!result) return;
    setActionError(null);
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setActionError(t('copyReplyFailed'));
      return;
    }
    try {
      await navigator.clipboard.writeText(result.clientReplyDraft);
      setCopiedReply(true);
      setActionNotice(t('copiedReplyToast'));
    } catch {
      setActionError(t('copyReplyFailed'));
    }
  };

  const handlePrefillChangeOrderClick = () => {
    if (!result || result.outOfWarrantyQuoteLines.length === 0) return;
    setActionNotice(null);
    setActionError(null);
    const title = t('changeOrderDraftTitle', { code: result.snagCode }).slice(0, 180);
    const description = buildClientSafeChangeOrderDescription(result, snagTitle);
    if (onPrefillChangeOrder) {
      // Leave billable amount empty so the manager sets a client-facing rate instead of billing internal cost.
      onPrefillChangeOrder({
        snagId: result.snagId,
        title,
        description,
        amountDelta: '',
        lines: result.outOfWarrantyQuoteLines,
        result,
      });
      setActionNotice(t('changeOrderPrefilledToast'));
      return;
    }
    setBillableAmountInput('');
    setChangeOrderIdemKey(newIdempotencyKey());
    setConfirmCreateChangeOrder(true);
  };

  const handleConfirmCreateChangeOrder = () => {
    if (!result) return;
    const trimmed = billableAmountInput.trim();
    if (!VALID_BILLABLE_AMOUNT_RE.test(trimmed)) {
      setActionError(t('billableAmountInvalid'));
      return;
    }
    let normalized: string;
    try {
      const dec = money(trimmed);
      if (dec.lessThanOrEqualTo(0)) {
        setActionError(t('billableAmountInvalid'));
        return;
      }
      normalized = dec.toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toFixed(2);
    } catch {
      setActionError(t('billableAmountInvalid'));
      return;
    }
    const idempotencyKey = changeOrderIdemKey ?? newIdempotencyKey();
    if (!changeOrderIdemKey) {
      setChangeOrderIdemKey(idempotencyKey);
    }
    setActionError(null);
    createChangeOrderMutation.mutate({
      activeResult: result,
      billableAmount: normalized,
      idempotencyKey,
    });
  };

  const aiStateLabel = (state: ProjectWarrantyAdvisorAiState): string => {
    switch (state) {
      case 'used':
        return t('badgeAi');
      default:
        return t('badgeDeterministic');
    }
  };

  const verdictLabel = (verdict: ProjectWarrantyAdvisorVerdict): string => {
    switch (verdict) {
      case 'in_warranty':
        return t('verdicts.in_warranty');
      case 'out_of_warranty':
        return t('verdicts.out_of_warranty');
      case 'needs_inspection':
        return t('verdicts.needs_inspection');
    }
  };

  const flagLabel = (code: ProjectWarrantyAdvisorFlagCode): string => {
    switch (code) {
      case 'WITHIN_WARRANTY_WINDOW':
        return t('flags.WITHIN_WARRANTY_WINDOW');
      case 'WARRANTY_EXPIRED':
        return t('flags.WARRANTY_EXPIRED');
      case 'WARRANTY_VOIDED_OR_CLOSED':
        return t('flags.WARRANTY_VOIDED_OR_CLOSED');
      case 'NO_ACTIVE_WARRANTY':
        return t('flags.NO_ACTIVE_WARRANTY');
      case 'OUT_OF_SCOPE_SIGNAL':
        return t('flags.OUT_OF_SCOPE_SIGNAL');
      case 'SLA_BREACHED':
        return t('flags.SLA_BREACHED');
      case 'CRITICAL_DEFECT':
        return t('flags.CRITICAL_DEFECT');
      case 'PORTAL_TAINTED_DEFECT':
        return t('flags.PORTAL_TAINTED_DEFECT');
    }
  };

  const priorityLabel = (priority: ProjectWarrantyAdvisorPriority): string => {
    switch (priority) {
      case 'high':
        return t('priorities.high');
      case 'medium':
        return t('priorities.medium');
      case 'low':
        return t('priorities.low');
    }
  };

  const quoteTotalFormatted =
    result && result.outOfWarrantyQuoteLines.length > 0
      ? `${formatDecimalMoney(sumQuoteLinesDecimal(result.outOfWarrantyQuoteLines), locale)} ${result.currency}`
      : null;

  return (
    <Card
      className="p-4 space-y-4 bg-card border-border"
      data-testid="project-warranty-vy-card"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CoworkerAttribution coworker="gm" />
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            {snagCode ? (
              <Badge variant="outline" className="text-xs">
                {snagCode}
              </Badge>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <Button
          type="button"
          variant={result ? 'outline' : 'default'}
          className="min-h-11 shrink-0"
          disabled={disabled || adviseMutation.isPending}
          onClick={handleAdviseClick}
          data-testid="warranty-vy-advise-trigger"
        >
          <ProjectIcon name="sparkles" className="size-4 mr-1.5" />
          {adviseMutation.isPending
            ? t('loadingBtn')
            : result
              ? t('refreshBtn')
              : t('adviseBtn')}
        </Button>
      </div>

      {!result && !adviseMutation.isPending && !adviseMutation.isError ? (
        <p className="text-xs text-muted-foreground" data-testid="warranty-vy-idle-hint">
          {t('idleHint')}
        </p>
      ) : null}

      {adviseMutation.isPending ? <RowsSkeleton rows={3} /> : null}

      {adviseMutation.isError ? (
        <ErrorText>{errorMessage(adviseMutation.error)}</ErrorText>
      ) : null}

      {result ? (
        <ProposalSurface
          as="section"
          proposed={result.mode === 'ai'}
          className="space-y-4"
          data-testid="warranty-vy-surface"
          data-advisor-mode={result.mode}
          data-advisor-ai-state={result.aiState}
        >
          <CoworkerAttribution
            coworker="gm"
            title={t('surfaceTitle', { code: result.snagCode })}
            titleAs="h3"
            badgeLabel={aiStateLabel(result.aiState)}
            badgeVariant={result.mode === 'ai' ? 'proposal' : 'secondary'}
            badgeTestId="warranty-vy-source-badge"
            source={t('humanApprovalNote')}
          />
          <div className="space-y-4">
            {result.notice ? (
              <div
                role="status"
                className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="warranty-vy-fallback-notice"
              >
                {result.notice}
              </div>
            ) : null}

            {/* Coverage Verdict & Rationale */}
            <div className="space-y-2 rounded-md border border-border bg-background p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-medium text-muted-foreground">
                    {t('verdictHeading')}
                  </span>
                  <Badge
                    variant={verdictBadgeVariant(result.coverageVerdict)}
                    data-testid="warranty-vy-verdict-badge"
                  >
                    {verdictLabel(result.coverageVerdict)}
                  </Badge>
                  {result.matchedWarrantyCode ? (
                    <Badge variant="outline" data-testid="warranty-vy-matched-warranty">
                      {result.matchedWarrantyCode}
                    </Badge>
                  ) : null}
                </div>

                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  disabled={
                    disabled ||
                    adviseMutation.isPending ||
                    applyVerdictMutation.isPending ||
                    mapAdvisorVerdictToSnagVerdict(result) === null
                  }
                  onClick={handleApplyVerdictClick}
                  data-testid="warranty-vy-apply-verdict-btn"
                >
                  {t('applyVerdictBtn')}
                </Button>
              </div>
              {mapAdvisorVerdictToSnagVerdict(result) === null ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="warranty-vy-needs-inspection-note"
                >
                  {t('needsInspectionApplyDisabledNote')}
                </p>
              ) : null}

              <p className="text-sm text-foreground" data-testid="warranty-vy-rationale">
                {result.coverageRationale}
              </p>

              {result.verifiedFlagCodes.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 pt-1" data-testid="warranty-vy-flags">
                  {result.verifiedFlagCodes.map((flag) => (
                    <Badge key={flag} variant={flagBadgeVariant(flag)} className="text-xs">
                      {flagLabel(flag)}
                    </Badge>
                  ))}
                </div>
              ) : null}

              {result.highlights.length > 0 ? (
                <ul className="list-disc pl-4 space-y-1 text-xs text-muted-foreground">
                  {result.highlights.map((item, idx) => (
                    <li key={`${idx}-${item.slice(0, 24)}`}>{item}</li>
                  ))}
                </ul>
              ) : null}

              {confirmApplyVerdict ? (
                <div
                  className="mt-2 space-y-2 rounded-md border border-border bg-muted/40 p-2.5"
                  data-testid="warranty-vy-confirm-verdict-bar"
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs text-foreground">
                      {t('confirmApplyVerdictPrompt', {
                        verdict: t(`snagVerdicts.${confirmApplyVerdict}`),
                      })}
                    </span>
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        className="min-h-11"
                        disabled={applyVerdictMutation.isPending}
                        onClick={() =>
                          applyVerdictMutation.mutate({
                            coverageVerdict: confirmApplyVerdict,
                            ...(alsoLinkWarranty && result.matchedWarrantyId
                              ? { warrantyId: result.matchedWarrantyId }
                              : {}),
                          })
                        }
                        data-testid="warranty-vy-confirm-verdict-submit"
                      >
                        {applyVerdictMutation.isPending ? t('savingBtn') : t('confirmBtn')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11"
                        onClick={() => {
                          setConfirmApplyVerdict(null);
                          setAlsoLinkWarranty(false);
                        }}
                      >
                        {t('cancelBtn')}
                      </Button>
                    </div>
                  </div>
                  {result.matchedWarrantyId &&
                  result.matchedWarrantyCode &&
                  result.verifiedFlagCodes.includes('WITHIN_WARRANTY_WINDOW') ? (
                    <label className="flex min-h-11 items-center gap-2 text-xs text-muted-foreground">
                      <Checkbox
                        checked={alsoLinkWarranty}
                        onCheckedChange={(checked) => setAlsoLinkWarranty(Boolean(checked))}
                        data-testid="warranty-vy-also-link-warranty-checkbox"
                      />
                      <span>
                        {t('confirmAlsoLinkWarrantyLabel', {
                          code: result.matchedWarrantyCode,
                        })}
                      </span>
                    </label>
                  ) : null}
                </div>
              ) : null}
            </div>

            {/* Dispatch Recommendations */}
            <div className="space-y-2">
              <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                {t('dispatchHeading')}
              </h4>
              {result.dispatchRecommendations.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('dispatchEmpty')}</p>
              ) : (
                <div className="space-y-2" data-testid="warranty-vy-dispatch-list">
                  {result.dispatchRecommendations.map((rec) => {
                    const displayLabel = resolveDispatchLabel(rec, memberDisplayNames);
                    const unresolvedMember = isUnresolvedMemberLabel(rec, displayLabel);
                    const subcontractorBlocked =
                      rec.kind === 'subcontractor' && workOrderDispatchBlocked;
                    return (
                      <div
                        key={`${rec.kind}:${rec.targetId}`}
                        className="flex flex-col gap-2 rounded-md border border-border bg-background p-3 sm:flex-row sm:items-center sm:justify-between"
                      >
                        <div className="space-y-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <Badge variant={priorityBadgeVariant(rec.priority)} className="text-xs">
                              {priorityLabel(rec.priority)}
                            </Badge>
                            <Badge variant="outline" className="text-xs">
                              {rec.kind === 'subcontractor'
                                ? t('dispatchKinds.subcontractor')
                                : t('dispatchKinds.member')}
                            </Badge>
                            <span className="text-sm font-medium text-foreground">
                              {displayLabel}
                            </span>
                          </div>
                          <p className="text-xs text-muted-foreground">{rec.rationale}</p>
                          {subcontractorBlocked ? (
                            <p
                              className="text-xs text-muted-foreground"
                              data-testid="warranty-vy-wo-already-linked-hint"
                            >
                              {t('workOrderAlreadyLinkedHint')}
                            </p>
                          ) : null}
                        </div>

                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          className="min-h-11 shrink-0"
                          disabled={
                            disabled ||
                            adviseMutation.isPending ||
                            assignMemberMutation.isPending ||
                            unresolvedMember ||
                            subcontractorBlocked
                          }
                          onClick={() => handleDispatchActionClick(rec)}
                          data-testid={`warranty-vy-dispatch-btn-${rec.kind}`}
                        >
                          {rec.kind === 'subcontractor'
                            ? t('prefillWorkOrderBtn')
                            : t('assignMemberBtn')}
                        </Button>
                      </div>
                    );
                  })}
                </div>
              )}

              {confirmAssignMember ? (
                <div
                  className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/40 p-2.5"
                  data-testid="warranty-vy-confirm-assign-bar"
                >
                  <span className="text-xs text-foreground">
                    {t('confirmAssignMemberPrompt', { label: confirmAssignMember.label })}
                  </span>
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      variant="default"
                      className="min-h-11"
                      disabled={assignMemberMutation.isPending}
                      onClick={() => assignMemberMutation.mutate(confirmAssignMember.targetId)}
                      data-testid="warranty-vy-confirm-assign-submit"
                    >
                      {assignMemberMutation.isPending ? t('savingBtn') : t('confirmBtn')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11"
                      onClick={() => setConfirmAssignMember(null)}
                    >
                      {t('cancelBtn')}
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>

            {/* Client Reply Draft */}
            <div className="space-y-2 rounded-md border border-border bg-background p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  {t('clientReplyHeading')}
                </h4>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  onClick={() => {
                    void handleCopyClientReply();
                  }}
                  data-testid="warranty-vy-copy-reply-btn"
                >
                  {copiedReply ? t('copiedReplyBtn') : t('copyReplyBtn')}
                </Button>
              </div>
              <p
                className="whitespace-pre-line text-sm text-foreground"
                data-testid="warranty-vy-client-reply"
              >
                {result.clientReplyDraft}
              </p>
              <p className="text-xs text-muted-foreground">{t('clientReplyNoAutoSendNote')}</p>
            </div>

            {/* Out-of-Warranty Quote Skeleton */}
            {result.outOfWarrantyQuoteLines.length > 0 ? (
              <div className="space-y-2 rounded-md border border-border bg-background p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h4 className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                      {t('quoteHeading')}
                    </h4>
                    {quoteTotalFormatted ? (
                      <p className="text-xs text-muted-foreground">
                        {t('quoteEstimatedTotal', { amount: quoteTotalFormatted })}
                      </p>
                    ) : null}
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11"
                    disabled={
                      disabled || adviseMutation.isPending || createChangeOrderMutation.isPending
                    }
                    onClick={handlePrefillChangeOrderClick}
                    data-testid="warranty-vy-prefill-co-btn"
                  >
                    {t('prefillChangeOrderBtn')}
                  </Button>
                </div>

                <div
                  role="region"
                  tabIndex={0}
                  aria-label={t('quoteTableRegionLabel')}
                  className="overflow-x-auto rounded-md border border-border focus:outline-none focus:ring-2 focus:ring-ring"
                >
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('quoteCols.description')}</TableHead>
                        <TableHead>{t('quoteCols.unit')}</TableHead>
                        <TableHead className="text-right">{t('quoteCols.quantity')}</TableHead>
                        <TableHead className="text-right">{t('quoteCols.unitPrice')}</TableHead>
                        <TableHead className="text-right">{t('quoteCols.total')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {result.outOfWarrantyQuoteLines.map((line, idx) => (
                        <TableRow key={`${idx}-${line.description.slice(0, 20)}`}>
                          <TableCell>
                            <div className="text-sm font-medium text-foreground">
                              {line.description}
                            </div>
                            <div className="text-xs text-muted-foreground">{line.rationale}</div>
                          </TableCell>
                          <TableCell className="text-sm">{line.unit}</TableCell>
                          <TableCell className="text-right text-sm tabular-nums">
                            {line.quantity}
                          </TableCell>
                          <TableCell className="text-right text-sm tabular-nums">
                            {`${formatDecimalMoney(line.estimatedUnitPrice, locale)} ${result.currency}`}
                          </TableCell>
                          <TableCell className="text-right text-sm font-medium tabular-nums">
                            {`${formatDecimalMoney(line.estimatedTotal, locale)} ${result.currency}`}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>

                {confirmCreateChangeOrder ? (
                  <div
                    className="space-y-2 rounded-md border border-border bg-muted/40 p-2.5"
                    data-testid="warranty-vy-confirm-co-bar"
                  >
                    <p className="text-xs text-foreground">
                      {t('confirmChangeOrderPrompt', { code: result.snagCode })}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {t('billableAmountReferenceHint')}
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <Input
                        type="text"
                        inputMode="decimal"
                        value={billableAmountInput}
                        onChange={(e) => {
                          setBillableAmountInput(e.target.value);
                          setChangeOrderIdemKey(newIdempotencyKey());
                        }}
                        placeholder={t('billableAmountPlaceholder', {
                          currency: result.currency,
                        })}
                        aria-label={t('billableAmountLabel', { currency: result.currency })}
                        className="min-h-11 w-48"
                        data-testid="warranty-vy-billable-amount-input"
                      />
                      <Button
                        type="button"
                        size="sm"
                        variant="default"
                        className="min-h-11"
                        disabled={createChangeOrderMutation.isPending}
                        onClick={handleConfirmCreateChangeOrder}
                        data-testid="warranty-vy-confirm-co-submit"
                      >
                        {createChangeOrderMutation.isPending ? t('savingBtn') : t('confirmBtn')}
                      </Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11"
                        onClick={() => {
                          setConfirmCreateChangeOrder(false);
                          setBillableAmountInput('');
                          setChangeOrderIdemKey(null);
                        }}
                      >
                        {t('cancelBtn')}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            ) : null}

            {actionNotice ? (
              <p
                role="status"
                className="text-xs text-muted-foreground"
                data-testid="warranty-vy-action-notice"
              >
                {actionNotice}
              </p>
            ) : null}
            {actionError ? <ErrorText>{actionError}</ErrorText> : null}
          </div>
        </ProposalSurface>
      ) : null}
    </Card>
  );
}
