// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 42B Slice 3 (#12815): Metered click-only @Vy (gm) Handover Readiness &
// Snag Triage Advisor for Project Punch List, Site Verification Photos, and Client Handover.
// Mounted in ProjectPunchHandoverPanel's advisorSlot (`punch-handover-advisor-slot`).
// Zero auto-spend on mount, tab switch, selection change, or scope switch: executes
// orpc.projects.punchHandover.advisor strictly on explicit user click.
// Strict human-approval boundary: Vy only analyzes handover readiness and proposes safe
// non-destructive actions (`create_remediation_task` or `add_punch_item_draft`,
// tainted=true, humanApprovalRequired=true). Applying a proposal calls atomic
// projects.punchHandover.applyProposal (manager-only) and NEVER signs/voids/marks ready
// handovers, NEVER deletes/verifies/waives punch items, and NEVER mutates money/expenses.
// Strictly Vy (gm) only, fenced against org/project/selection/scope/cache-epoch staleness,
// semantic theme tokens, >= 44px (min-h-11) mobile touch targets, accessible labels.
import { useMutation } from '@tanstack/react-query';
import type {
  ProjectPunchHandoverAdvisorAiState,
  ProjectPunchHandoverAdvisorFlagCode,
  ProjectPunchHandoverAdvisorPriority,
  ProjectPunchHandoverAdvisorProposal,
  ProjectPunchHandoverAdvisorProposalKind,
  ProjectPunchHandoverAdvisorResult,
  ProjectPunchHandoverAdvisorSeverity,
  ProjectPunchHandoverAdvisorVerdict,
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
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export type ProjectPunchHandoverAdvisorScope = 'all' | 'selectedPunch' | 'selectedHandover';

export interface ProjectPunchHandoverAdvisorProps {
  projectId: string;
  selectedPunchItemId?: string | null | undefined;
  selectedHandoverId?: string | null | undefined;
  canUse?: boolean | undefined;
  canManage?: boolean | undefined;
  isArchived?: boolean | undefined;
  initialResult?: ProjectPunchHandoverAdvisorResult | null | undefined;
  onReload?: (() => void) | undefined;
}

function verdictBadgeVariant(
  verdict: ProjectPunchHandoverAdvisorVerdict,
): 'success' | 'warning' | 'destructive' {
  if (verdict === 'ready') return 'success';
  if (verdict === 'caution') return 'warning';
  return 'destructive';
}

function severityBadgeVariant(
  severity: ProjectPunchHandoverAdvisorSeverity,
): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'critical') return 'destructive';
  if (severity === 'warn') return 'warning';
  return 'secondary';
}

function punchSeverityBadgeVariant(
  severity: ProjectPunchHandoverAdvisorProposal['severity'],
): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'critical') return 'destructive';
  if (severity === 'major') return 'warning';
  return 'secondary';
}

function priorityBadgeVariant(
  priority: ProjectPunchHandoverAdvisorPriority,
): 'destructive' | 'warning' | 'outline' {
  if (priority === 'high') return 'destructive';
  if (priority === 'medium') return 'warning';
  return 'outline';
}

function proposalKindBadgeVariant(
  kind: ProjectPunchHandoverAdvisorProposalKind,
): 'warning' | 'secondary' {
  return kind === 'create_remediation_task' ? 'warning' : 'secondary';
}

function flagBadgeVariant(
  code: ProjectPunchHandoverAdvisorFlagCode,
): 'destructive' | 'warning' | 'success' | 'secondary' {
  if (code === 'READY_FOR_SIGN_OFF') return 'success';
  if (code === 'OPEN_CRITICAL_SNAGS' || code === 'HANDOVER_READY_WITH_OPEN_CRITICAL') {
    return 'destructive';
  }
  if (
    code === 'MISSING_VERIFICATION_PHOTO' ||
    code === 'OVERDUE_PUNCH_ITEMS' ||
    code === 'UNASSIGNED_OPEN_SNAG' ||
    code === 'READY_FOR_VERIFY_BACKLOG' ||
    code === 'UNSIGNED_READY_HANDOVER' ||
    code === 'HANDOVER_MISSING_CLIENT_DETAILS' ||
    code === 'STALE_READY_HANDOVER'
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

function proposalSignature(proposal: ProjectPunchHandoverAdvisorProposal): string {
  const normTitle = proposal.title.trim().replace(/\s+/g, ' ').toLowerCase();
  const normDesc = proposal.description.trim().replace(/\s+/g, ' ').toLowerCase();
  return `${proposal.kind}:${proposal.punchItemId ?? ''}:${proposal.handoverId ?? ''}:${normTitle}:${normDesc}`;
}

export function ProjectPunchHandoverAdvisor({
  projectId,
  selectedPunchItemId = null,
  selectedHandoverId = null,
  canUse = true,
  canManage = false,
  isArchived = false,
  initialResult = null,
  onReload,
}: ProjectPunchHandoverAdvisorProps) {
  const t = useTranslations('projects.punchHandoverVyAdvisor');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const scopeSelectId = useId();
  const checklistTextareaId = useId();

  const [scope, setScope] = useState<ProjectPunchHandoverAdvisorScope>(() => {
    if (initialResult?.punchItemId) return 'selectedPunch';
    if (initialResult?.handoverId) return 'selectedHandover';
    return 'all';
  });
  const [result, setResult] = useState<ProjectPunchHandoverAdvisorResult | null>(initialResult);
  const [checklistText, setChecklistText] = useState(
    () => initialResult?.handoverChecklistDraft ?? '',
  );
  const [copiedChecklist, setCopiedChecklist] = useState(false);
  const [appliedProposalKeys, setAppliedProposalKeys] = useState<string[]>([]);
  const [applyingProposalId, setApplyingProposalId] = useState<string | null>(null);
  const [advisorError, setAdvisorError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const effectivePunchItemId = scope === 'selectedPunch' ? selectedPunchItemId : null;
  const effectiveHandoverId = scope === 'selectedHandover' ? selectedHandoverId : null;
  const isApplyDisabled = isArchived || !canManage;

  const proposalIdempotencyKeysRef = useRef<Map<string, string>>(new Map());
  const getProposalIdempotencyKey = (proposal: ProjectPunchHandoverAdvisorProposal): string => {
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
    punchItemId: string | null;
    handoverId: string | null;
    epoch: number;
    seq: number;
  }>({
    orgId: captureCurrentOrg(),
    projectId,
    punchItemId: effectivePunchItemId,
    handoverId: effectiveHandoverId,
    epoch: getCacheEpoch(queryClient),
    seq: 0,
  });

  const advisorMutation = useMutation(
    orpc.projects.punchHandover.advisor.mutationOptions({
      onMutate: (vars) => {
        const targetPunchItemId = vars.punchItemId ?? null;
        const targetHandoverId = vars.handoverId ?? null;
        const nextSeq = requestContextRef.current.seq + 1;
        requestContextRef.current = {
          orgId: captureCurrentOrg(),
          projectId,
          punchItemId: targetPunchItemId,
          handoverId: targetHandoverId,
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
          punchItemId: targetPunchItemId,
          handoverId: targetHandoverId,
          epoch: requestContextRef.current.epoch,
          seq: nextSeq,
        };
      },
      onSuccess: (data, _vars, ctx) => {
        if (
          !ctx ||
          ctx.seq !== requestContextRef.current.seq ||
          ctx.projectId !== projectId ||
          ctx.punchItemId !== requestContextRef.current.punchItemId ||
          ctx.handoverId !== requestContextRef.current.handoverId ||
          ctx.epoch !== getCacheEpoch(queryClient) ||
          !isSameOrgContext(ctx.orgId)
        ) {
          return;
        }
        setResult(data);
        setAdvisorError(null);
        setChecklistText(data.handoverChecklistDraft);
        setApplyingProposalId(null);
        setCopiedChecklist(false);
      },
      onError: (err, _vars, ctx) => {
        if (
          !ctx ||
          ctx.seq !== requestContextRef.current.seq ||
          ctx.projectId !== projectId ||
          ctx.punchItemId !== requestContextRef.current.punchItemId ||
          ctx.handoverId !== requestContextRef.current.handoverId ||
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
    mutationFn: async (proposal: ProjectPunchHandoverAdvisorProposal) => {
      const res = await client.projects.punchHandover.applyProposal({
        projectId,
        punchItemId: proposal.punchItemId,
        handoverId: proposal.handoverId,
        kind: proposal.kind,
        title: proposal.title,
        description: proposal.description,
        location: proposal.location,
        severity: proposal.severity,
        priority: proposal.priority,
        flagCodes: proposal.flagCodes,
        idempotencyKey: getProposalIdempotencyKey(proposal),
      });
      return {
        proposalId: proposal.id,
        proposalKey: proposalSignature(proposal),
        kind: res.kind,
        taskId: res.taskId,
        createdPunchItemId: res.createdPunchItemId,
        createdPunchItemCode: res.createdPunchItemCode,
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
        data.kind === 'add_punch_item_draft'
          ? t('proposalAppliedPunchToast')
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
    const nextScope: ProjectPunchHandoverAdvisorScope = initialResult?.punchItemId
      ? 'selectedPunch'
      : initialResult?.handoverId
        ? 'selectedHandover'
        : 'all';
    const nextPunchId = nextScope === 'selectedPunch' ? selectedPunchItemId : null;
    const nextHandoverId = nextScope === 'selectedHandover' ? selectedHandoverId : null;
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      punchItemId: nextPunchId,
      handoverId: nextHandoverId,
      epoch: getCacheEpoch(queryClient),
      seq: requestContextRef.current.seq + 1,
    };
    resetMutationsRef.current();
    proposalIdempotencyKeysRef.current.clear();
    setScope(nextScope);
    setResult(initialResult ?? null);
    setChecklistText(initialResult?.handoverChecklistDraft ?? '');
    setAppliedProposalKeys([]);
    setApplyingProposalId(null);
    setCopiedChecklist(false);
    setAdvisorError(null);
    setActionNotice(null);
    setActionError(null);
  }, [projectId, initialResult]);

  // Fence and clear stale results when the selected punch item or handover changes under a scoped mode (never auto-runs).
  const prevSelectionRef = useRef<{ punch: string | null; handover: string | null }>({
    punch: selectedPunchItemId,
    handover: selectedHandoverId,
  });
  useEffect(() => {
    const punchChanged = prevSelectionRef.current.punch !== selectedPunchItemId;
    const handoverChanged = prevSelectionRef.current.handover !== selectedHandoverId;
    prevSelectionRef.current = { punch: selectedPunchItemId, handover: selectedHandoverId };

    if (scope === 'selectedPunch' && punchChanged) {
      if (!selectedPunchItemId) setScope('all');
      requestContextRef.current = {
        orgId: captureCurrentOrg(),
        projectId,
        punchItemId: selectedPunchItemId,
        handoverId: null,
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
    } else if (scope === 'selectedHandover' && handoverChanged) {
      if (!selectedHandoverId) setScope('all');
      requestContextRef.current = {
        orgId: captureCurrentOrg(),
        projectId,
        punchItemId: null,
        handoverId: selectedHandoverId,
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
    }
  }, [selectedPunchItemId, selectedHandoverId, scope, projectId]);

  if (!canUse) {
    return null;
  }

  const appliedKeySet = new Set(appliedProposalKeys);
  const showScopeSelect = Boolean(selectedPunchItemId || selectedHandoverId);

  const handleScopeChange = (nextScope: ProjectPunchHandoverAdvisorScope) => {
    if (nextScope === scope || applyProposalMutation.isPending) return;
    const nextPunchId = nextScope === 'selectedPunch' ? selectedPunchItemId : null;
    const nextHandoverId = nextScope === 'selectedHandover' ? selectedHandoverId : null;
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      punchItemId: nextPunchId,
      handoverId: nextHandoverId,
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
    if (advisorMutation.isPending || applyProposalMutation.isPending) {
      return;
    }
    advisorMutation.mutate({
      projectId,
      ...(effectivePunchItemId ? { punchItemId: effectivePunchItemId } : {}),
      ...(effectiveHandoverId ? { handoverId: effectiveHandoverId } : {}),
      locale,
    });
  };

  const handleApplyProposal = (proposal: ProjectPunchHandoverAdvisorProposal) => {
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

  const aiStateLabel = (state: ProjectPunchHandoverAdvisorAiState): string =>
    state === 'used' ? t('badgeAi') : t('badgeDeterministic');

  const verdictLabel = (verdict: ProjectPunchHandoverAdvisorVerdict): string => {
    switch (verdict) {
      case 'ready':
        return t('verdicts.ready');
      case 'caution':
        return t('verdicts.caution');
      case 'blocked':
        return t('verdicts.blocked');
    }
  };

  const severityLabel = (severity: ProjectPunchHandoverAdvisorSeverity): string => {
    switch (severity) {
      case 'critical':
        return t('severities.critical');
      case 'warn':
        return t('severities.warn');
      case 'info':
        return t('severities.info');
    }
  };

  const punchSeverityLabel = (
    severity: ProjectPunchHandoverAdvisorProposal['severity'],
  ): string => {
    switch (severity) {
      case 'critical':
        return t('punchSeverities.critical');
      case 'major':
        return t('punchSeverities.major');
      case 'minor':
        return t('punchSeverities.minor');
    }
  };

  const priorityLabel = (priority: ProjectPunchHandoverAdvisorPriority): string => {
    switch (priority) {
      case 'high':
        return t('priorities.high');
      case 'medium':
        return t('priorities.medium');
      case 'low':
        return t('priorities.low');
    }
  };

  const proposalKindLabel = (kind: ProjectPunchHandoverAdvisorProposalKind): string => {
    switch (kind) {
      case 'create_remediation_task':
        return t('kinds.create_remediation_task');
      case 'add_punch_item_draft':
        return t('kinds.add_punch_item_draft');
    }
  };

  const flagLabel = (code: ProjectPunchHandoverAdvisorFlagCode): string => {
    switch (code) {
      case 'NO_PUNCH_OR_HANDOVERS':
        return t('flags.NO_PUNCH_OR_HANDOVERS');
      case 'READY_FOR_SIGN_OFF':
        return t('flags.READY_FOR_SIGN_OFF');
      case 'OPEN_CRITICAL_SNAGS':
        return t('flags.OPEN_CRITICAL_SNAGS');
      case 'MISSING_VERIFICATION_PHOTO':
        return t('flags.MISSING_VERIFICATION_PHOTO');
      case 'OVERDUE_PUNCH_ITEMS':
        return t('flags.OVERDUE_PUNCH_ITEMS');
      case 'UNASSIGNED_OPEN_SNAG':
        return t('flags.UNASSIGNED_OPEN_SNAG');
      case 'READY_FOR_VERIFY_BACKLOG':
        return t('flags.READY_FOR_VERIFY_BACKLOG');
      case 'UNSIGNED_READY_HANDOVER':
        return t('flags.UNSIGNED_READY_HANDOVER');
      case 'HANDOVER_READY_WITH_OPEN_CRITICAL':
        return t('flags.HANDOVER_READY_WITH_OPEN_CRITICAL');
      case 'HANDOVER_MISSING_CLIENT_DETAILS':
        return t('flags.HANDOVER_MISSING_CLIENT_DETAILS');
      case 'STALE_READY_HANDOVER':
        return t('flags.STALE_READY_HANDOVER');
      case 'NO_HANDOVER_DRAFT':
        return t('flags.NO_HANDOVER_DRAFT');
    }
  };

  return (
    <Card
      className="space-y-4 border-border bg-card p-4"
      data-testid="project-punch-handover-vy-card"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CoworkerAttribution coworker="gm" />
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            {result && (
              <Badge
                variant={result.mode === 'ai' ? 'default' : 'secondary'}
                data-testid="punch-handover-vy-mode-badge"
              >
                {aiStateLabel(result.aiState)}
              </Badge>
            )}
            {result && (
              <Badge
                variant={verdictBadgeVariant(result.verdict)}
                data-testid="punch-handover-vy-verdict-badge"
              >
                {verdictLabel(result.verdict)}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          {showScopeSelect && (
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
                  if (val === 'all' || val === 'selectedPunch' || val === 'selectedHandover') {
                    handleScopeChange(val);
                  }
                }}
                className="w-52 [&>select]:min-h-11"
                data-testid="punch-handover-vy-scope-select"
              >
                <NativeSelectOption value="all">{t('scopeAll')}</NativeSelectOption>
                {selectedPunchItemId && (
                  <NativeSelectOption value="selectedPunch">
                    {t('scopeSelectedPunch')}
                  </NativeSelectOption>
                )}
                {selectedHandoverId && (
                  <NativeSelectOption value="selectedHandover">
                    {t('scopeSelectedHandover')}
                  </NativeSelectOption>
                )}
              </NativeSelect>
            </div>
          )}

          <Button
            type="button"
            size="sm"
            variant={result ? 'outline' : 'default'}
            className="min-h-11 shrink-0 gap-1.5"
            disabled={advisorMutation.isPending || applyProposalMutation.isPending}
            onClick={handleAdviseClick}
            data-testid="punch-handover-vy-advise-btn"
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
        <p className="text-xs text-muted-foreground" data-testid="punch-handover-vy-idle-hint">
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
          data-testid="punch-handover-vy-action-notice"
        >
          {actionNotice}
        </div>
      )}

      {result && !advisorMutation.isPending && (
        <ProposalSurface
          as="section"
          proposed={result.mode === 'ai'}
          className="space-y-4"
          data-testid="punch-handover-vy-surface"
          data-advisor-mode={result.mode}
          data-advisor-ai-state={result.aiState}
          data-advisor-verdict={result.verdict}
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
              data-testid="punch-handover-vy-human-approval-notice"
            >
              {t('humanApprovalNotice')}
            </p>

            {result.notice && (
              <p
                className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="punch-handover-vy-fallback-notice"
              >
                {result.notice}
              </p>
            )}

            <div className="space-y-2">
              {result.verifiedFlagCodes.length > 0 && (
                <div className="flex flex-wrap gap-1.5" data-testid="punch-handover-vy-flags">
                  {result.verifiedFlagCodes.map((code) => (
                    <Badge key={code} variant={flagBadgeVariant(code)}>
                      {flagLabel(code)}
                    </Badge>
                  ))}
                </div>
              )}

              <p className="text-sm text-foreground" data-testid="punch-handover-vy-summary">
                {result.summary}
              </p>

              <div
                className="grid grid-cols-2 gap-2 sm:grid-cols-4"
                data-testid="punch-handover-vy-stats"
              >
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.openCritical')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.openCriticalValue', {
                      critical: String(result.stats.openCriticalCount),
                      open: String(result.stats.openPunchCount),
                    })}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.missingPhotos')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.countValue', {
                      count: String(result.stats.missingVerificationPhotoCount),
                    })}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.overdueSnags')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.countValue', {
                      count: String(result.stats.overdueSnagCount),
                    })}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">
                    {t('stats.unsignedHandovers')}
                  </div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.handoversValue', {
                      ready: String(result.stats.unsignedReadyHandoverCount),
                      total: String(result.stats.totalHandoverCount),
                    })}
                  </div>
                </div>
              </div>

              {result.highlights.length > 0 && (
                <ul
                  className="list-disc space-y-1 pl-5 text-xs text-muted-foreground"
                  data-testid="punch-handover-vy-highlights"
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
              data-testid="punch-handover-vy-findings"
            >
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('findingsHeading', { count: String(result.findings.length) })}
              </h4>

              {result.findings.length === 0 ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="punch-handover-vy-findings-empty"
                >
                  {t('findingsEmpty')}
                </p>
              ) : (
                <div className="space-y-2">
                  {result.findings.map((finding) => (
                    <div
                      key={finding.id}
                      className="space-y-1 rounded-md border border-border bg-background p-3"
                      data-testid={`punch-handover-vy-finding-${finding.id}`}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={severityBadgeVariant(finding.severity)}>
                          {severityLabel(finding.severity)}
                        </Badge>
                        {finding.punchItemCode && (
                          <Badge variant="outline">{finding.punchItemCode}</Badge>
                        )}
                        {finding.handoverNumber && (
                          <Badge variant="outline">{finding.handoverNumber}</Badge>
                        )}
                        <Badge variant={flagBadgeVariant(finding.flagCode)}>
                          {flagLabel(finding.flagCode)}
                        </Badge>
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
              data-testid="punch-handover-vy-checklist-draft"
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
                  data-testid="punch-handover-vy-copy-checklist-btn"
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
                data-testid="punch-handover-vy-checklist-textarea"
              />
              <p className="text-xs text-muted-foreground">{t('checklistNoAutoSendNote')}</p>
            </section>

            <section
              aria-label={t('proposalsRegionLabel')}
              className="space-y-2"
              data-testid="punch-handover-vy-proposals"
            >
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('proposalsHeading', { count: String(result.proposals.length) })}
              </h4>

              {!canManage && result.proposals.length > 0 && (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="punch-handover-vy-member-readonly-hint"
                >
                  {t('memberReadOnlyHint')}
                </p>
              )}

              {canManage && isArchived && result.proposals.length > 0 && (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="punch-handover-vy-archived-hint"
                >
                  {t('archivedReadOnlyHint')}
                </p>
              )}

              {result.proposals.length === 0 ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="punch-handover-vy-proposals-empty"
                >
                  {t('proposalsEmpty')}
                </p>
              ) : (
                <div className="space-y-2">
                  {result.proposals.map((proposal) => {
                    const isApplied = appliedKeySet.has(proposalSignature(proposal));
                    const isThisBusy = applyingProposalId === proposal.id;
                    const appliedBadgeLabel =
                      proposal.kind === 'add_punch_item_draft'
                        ? t('proposalAppliedPunchBadge')
                        : t('proposalAppliedTaskBadge');
                    const applyBtnLabel =
                      proposal.kind === 'add_punch_item_draft'
                        ? t('approveAddPunchBtn')
                        : t('approveCreateTaskBtn');
                    return (
                      <div
                        key={proposal.id}
                        className="space-y-2 rounded-md border border-border bg-background p-3"
                        data-testid={`punch-handover-vy-proposal-${proposal.id}`}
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
                              {proposal.punchItemCode && (
                                <Badge variant="outline">{proposal.punchItemCode}</Badge>
                              )}
                              {proposal.handoverNumber && (
                                <Badge variant="outline">{proposal.handoverNumber}</Badge>
                              )}
                              {isApplied && (
                                <Badge
                                  variant="success"
                                  data-testid={`punch-handover-vy-applied-badge-${proposal.id}`}
                                >
                                  {appliedBadgeLabel}
                                </Badge>
                              )}
                            </div>
                            <p className="text-xs text-muted-foreground">{proposal.rationale}</p>
                            <div
                              className="space-y-1 rounded border border-border bg-muted/30 px-2.5 py-2 text-xs"
                              data-testid={`punch-handover-vy-proposal-payload-${proposal.id}`}
                            >
                              <div className="flex flex-wrap items-center gap-2">
                                <span className="font-medium text-foreground">
                                  {t('proposalSeverityLabel')}:
                                </span>
                                <Badge
                                  variant={punchSeverityBadgeVariant(proposal.severity)}
                                  data-testid={`punch-handover-vy-proposal-severity-${proposal.id}`}
                                >
                                  {punchSeverityLabel(proposal.severity)}
                                </Badge>
                                {proposal.location.trim().length > 0 && (
                                  <span
                                    className="text-muted-foreground"
                                    data-testid={`punch-handover-vy-proposal-location-${proposal.id}`}
                                  >
                                    <span className="font-medium text-foreground">
                                      {t('proposalLocationLabel')}:
                                    </span>{' '}
                                    {proposal.location}
                                  </span>
                                )}
                              </div>
                              {proposal.description.trim().length > 0 && (
                                <p
                                  className="text-foreground"
                                  data-testid={`punch-handover-vy-proposal-description-${proposal.id}`}
                                >
                                  <span className="font-medium">
                                    {t('proposalDescriptionLabel')}:
                                  </span>{' '}
                                  {proposal.description}
                                </p>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                              {proposal.flagCodes.map((code) => (
                                <Badge key={code} variant={flagBadgeVariant(code)}>
                                  {flagLabel(code)}
                                </Badge>
                              ))}
                            </div>
                          </div>

                          {canManage && (
                            <Button
                              type="button"
                              size="sm"
                              variant={isApplied ? 'outline' : 'default'}
                              className="min-h-11 shrink-0"
                              disabled={
                                isApplyDisabled || isApplied || applyProposalMutation.isPending
                              }
                              onClick={() => handleApplyProposal(proposal)}
                              data-testid={`punch-handover-vy-apply-btn-${proposal.id}`}
                            >
                              {isApplied
                                ? appliedBadgeLabel
                                : isThisBusy
                                  ? t('creatingBtn')
                                  : applyBtnLabel}
                            </Button>
                          )}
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
