// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 40B Slice 3 (#12480): On-demand metered @Vy (gm) Payment Certificate Audit Advisor
// for Subcontractor Work Packages & Progress Acceptance Certificates.
// Mounted in ProjectSubcontractsPanel's advisorSlot (manager-only).
// Zero auto-spend on mount, package switch, or scope switch: executes
// orpc.projects.subcontracts.advisor strictly on explicit click.
// Strict human-approval & money boundary: Vy only audits certificates and proposes safe prep
// verification/checklist tasks (tainted=true, humanApprovalRequired=true). Applying a proposal
// calls atomic projects.subcontracts.applyProposal to create a project task and NEVER approves
// or rejects certificates, mutates money, or posts expenses.
// Strictly Vy (gm) only, fenced against org/project/scope/cache-epoch staleness, semantic theme
// tokens, >= 44px (min-h-11) mobile targets, accessible labels, zero uppercase Vietnamese headings.
import { useMutation } from '@tanstack/react-query';
import type {
  ProjectSubcontractAdvisorAiState,
  ProjectSubcontractAdvisorFlagCode,
  ProjectSubcontractAdvisorPriority,
  ProjectSubcontractAdvisorProposal,
  ProjectSubcontractAdvisorProposalKind,
  ProjectSubcontractAdvisorResult,
  ProjectSubcontractAdvisorSeverity,
  ProjectSubcontractDetail,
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
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { formatSubcontractAmount } from '../../lib/project-subcontracts.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export type ProjectSubcontractsAdvisorScope = 'all' | 'selected';

export interface ProjectSubcontractsAdvisorProps {
  projectId: string;
  selectedSubcontract?: ProjectSubcontractDetail | null | undefined;
  canManage?: boolean | undefined;
  isArchived?: boolean | undefined;
  initialResult?: ProjectSubcontractAdvisorResult | null | undefined;
  onReload?: (() => void) | undefined;
}

function severityBadgeVariant(
  severity: ProjectSubcontractAdvisorSeverity,
): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'critical') return 'destructive';
  if (severity === 'warn') return 'warning';
  return 'secondary';
}

function priorityBadgeVariant(
  priority: ProjectSubcontractAdvisorPriority,
): 'destructive' | 'warning' | 'outline' {
  if (priority === 'high') return 'destructive';
  if (priority === 'medium') return 'warning';
  return 'outline';
}

function proposalKindBadgeVariant(
  kind: ProjectSubcontractAdvisorProposalKind,
): 'warning' | 'secondary' {
  return kind === 'create_verification_task' ? 'warning' : 'secondary';
}

function flagBadgeVariant(
  code: ProjectSubcontractAdvisorFlagCode,
): 'destructive' | 'warning' | 'secondary' {
  if (
    code === 'OVER_CONTRACT_CLAIM' ||
    code === 'BOQ_LINE_ARCHIVED' ||
    code === 'BOQ_HEADROOM_EXCEEDED'
  ) {
    return 'destructive';
  }
  if (
    code === 'MISSING_SITE_LOG' ||
    code === 'DRAFT_SITE_LOG' ||
    code === 'SITE_LOG_NO_PHOTOS' ||
    code === 'NEAR_CONTRACT_CEILING' ||
    code === 'RETENTION_BELOW_CONTRACT' ||
    code === 'BOQ_UNALLOCATED' ||
    code === 'STALE_SUBMITTED_CERT' ||
    code === 'INCOMPLETE_CERT_PERIOD'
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

function proposalSignature(proposal: ProjectSubcontractAdvisorProposal): string {
  const normTitle = proposal.title.trim().replace(/\s+/g, ' ').toLowerCase();
  const normDesc = proposal.description.trim().replace(/\s+/g, ' ').toLowerCase();
  return `${proposal.kind}:${proposal.subcontractId}:${proposal.certificateId ?? ''}:${normTitle}:${normDesc}`;
}

export function ProjectSubcontractsAdvisor({
  projectId,
  selectedSubcontract = null,
  canManage = true,
  isArchived = false,
  initialResult = null,
  onReload,
}: ProjectSubcontractsAdvisorProps) {
  const t = useTranslations('projects.subcontractsVyAdvisor');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const scopeSelectId = useId();
  const checklistTextareaId = useId();

  const selectedSubcontractId = selectedSubcontract?.subcontract.id ?? null;
  const selectedSubcontractCode = selectedSubcontract?.subcontract.code ?? null;

  const [scope, setScope] = useState<ProjectSubcontractsAdvisorScope>(() =>
    initialResult?.subcontractId ? 'selected' : 'all',
  );
  const [result, setResult] = useState<ProjectSubcontractAdvisorResult | null>(initialResult);
  const [checklistText, setChecklistText] = useState(
    () => initialResult?.clarificationChecklistDraft ?? '',
  );
  const [copiedChecklist, setCopiedChecklist] = useState(false);
  const [appliedProposalKeys, setAppliedProposalKeys] = useState<string[]>([]);
  const [applyingProposalId, setApplyingProposalId] = useState<string | null>(null);
  const [advisorError, setAdvisorError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const effectiveSubcontractId = scope === 'selected' ? selectedSubcontractId : null;
  const isApplyDisabled = isArchived || !canManage;

  const proposalIdempotencyKeysRef = useRef<Map<string, string>>(new Map());
  const getProposalIdempotencyKey = (proposal: ProjectSubcontractAdvisorProposal): string => {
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
    subcontractId: string | null;
    epoch: number;
    seq: number;
  }>({
    orgId: captureCurrentOrg(),
    projectId,
    subcontractId: effectiveSubcontractId,
    epoch: getCacheEpoch(queryClient),
    seq: 0,
  });

  const advisorMutation = useMutation(
    orpc.projects.subcontracts.advisor.mutationOptions({
      onMutate: (vars) => {
        const targetSubcontractId = vars.subcontractId ?? null;
        const nextSeq = requestContextRef.current.seq + 1;
        requestContextRef.current = {
          orgId: captureCurrentOrg(),
          projectId,
          subcontractId: targetSubcontractId,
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
          subcontractId: targetSubcontractId,
          epoch: requestContextRef.current.epoch,
          seq: nextSeq,
        };
      },
      onSuccess: (data, _vars, ctx) => {
        if (
          !ctx ||
          ctx.seq !== requestContextRef.current.seq ||
          ctx.projectId !== projectId ||
          ctx.subcontractId !== requestContextRef.current.subcontractId ||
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
          ctx.subcontractId !== requestContextRef.current.subcontractId ||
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
    mutationFn: async (proposal: ProjectSubcontractAdvisorProposal) => {
      const res = await client.projects.subcontracts.applyProposal({
        projectId,
        subcontractId: proposal.subcontractId,
        certificateId: proposal.certificateId,
        kind: proposal.kind,
        title: proposal.title,
        description: proposal.description,
        priority: proposal.priority,
        idempotencyKey: getProposalIdempotencyKey(proposal),
      });
      return {
        proposalId: proposal.id,
        proposalKey: proposalSignature(proposal),
        taskId: res.taskId,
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
      setActionNotice(t('proposalAppliedToast'));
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
    const nextScope: ProjectSubcontractsAdvisorScope = initialResult?.subcontractId
      ? 'selected'
      : 'all';
    const nextSubcontractId = nextScope === 'selected' ? selectedSubcontractId : null;
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      subcontractId: nextSubcontractId,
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

  // If the user switches selected package while scoped to 'selected', fence and clear stale package results without auto-running.
  const prevSelectedSubcontractIdRef = useRef<string | null>(selectedSubcontractId);
  useEffect(() => {
    if (prevSelectedSubcontractIdRef.current === selectedSubcontractId) return;
    prevSelectedSubcontractIdRef.current = selectedSubcontractId;
    if (scope !== 'selected') return;
    if (!selectedSubcontractId) {
      setScope('all');
    }
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      subcontractId: selectedSubcontractId,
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
  }, [selectedSubcontractId, scope, projectId]);

  if (!canManage) {
    return null;
  }

  const appliedKeySet = new Set(appliedProposalKeys);

  const handleScopeChange = (nextScope: ProjectSubcontractsAdvisorScope) => {
    if (nextScope === scope || applyProposalMutation.isPending) return;
    const nextSubcontractId = nextScope === 'selected' ? selectedSubcontractId : null;
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      subcontractId: nextSubcontractId,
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
    if (advisorMutation.isPending || applyProposalMutation.isPending) return;
    advisorMutation.mutate({
      projectId,
      ...(effectiveSubcontractId ? { subcontractId: effectiveSubcontractId } : {}),
      locale,
    });
  };

  const handleApplyProposal = (proposal: ProjectSubcontractAdvisorProposal) => {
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

  const aiStateLabel = (state: ProjectSubcontractAdvisorAiState): string =>
    state === 'used' ? t('badgeAi') : t('badgeDeterministic');

  const severityLabel = (severity: ProjectSubcontractAdvisorSeverity): string => {
    switch (severity) {
      case 'critical':
        return t('severities.critical');
      case 'warn':
        return t('severities.warn');
      case 'info':
        return t('severities.info');
    }
  };

  const priorityLabel = (priority: ProjectSubcontractAdvisorPriority): string => {
    switch (priority) {
      case 'high':
        return t('priorities.high');
      case 'medium':
        return t('priorities.medium');
      case 'low':
        return t('priorities.low');
    }
  };

  const proposalKindLabel = (kind: ProjectSubcontractAdvisorProposalKind): string => {
    switch (kind) {
      case 'create_verification_task':
        return t('kinds.create_verification_task');
      case 'create_audit_checklist_task':
        return t('kinds.create_audit_checklist_task');
    }
  };

  const flagLabel = (code: ProjectSubcontractAdvisorFlagCode): string => {
    switch (code) {
      case 'NO_SUBCONTRACTS':
        return t('flags.NO_SUBCONTRACTS');
      case 'NO_PENDING_CERTS':
        return t('flags.NO_PENDING_CERTS');
      case 'MISSING_SITE_LOG':
        return t('flags.MISSING_SITE_LOG');
      case 'DRAFT_SITE_LOG':
        return t('flags.DRAFT_SITE_LOG');
      case 'SITE_LOG_NO_PHOTOS':
        return t('flags.SITE_LOG_NO_PHOTOS');
      case 'OVER_CONTRACT_CLAIM':
        return t('flags.OVER_CONTRACT_CLAIM');
      case 'NEAR_CONTRACT_CEILING':
        return t('flags.NEAR_CONTRACT_CEILING');
      case 'RETENTION_BELOW_CONTRACT':
        return t('flags.RETENTION_BELOW_CONTRACT');
      case 'BOQ_LINE_ARCHIVED':
        return t('flags.BOQ_LINE_ARCHIVED');
      case 'BOQ_UNALLOCATED':
        return t('flags.BOQ_UNALLOCATED');
      case 'BOQ_HEADROOM_EXCEEDED':
        return t('flags.BOQ_HEADROOM_EXCEEDED');
      case 'STALE_SUBMITTED_CERT':
        return t('flags.STALE_SUBMITTED_CERT');
      case 'INCOMPLETE_CERT_PERIOD':
        return t('flags.INCOMPLETE_CERT_PERIOD');
    }
  };

  return (
    <Card
      className="space-y-4 border-border bg-card p-4"
      data-testid="project-subcontracts-vy-card"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CoworkerAttribution coworker="gm" />
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            {result && (
              <Badge
                variant={result.mode === 'ai' ? 'default' : 'secondary'}
                data-testid="subcontracts-vy-mode-badge"
              >
                {aiStateLabel(result.aiState)}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <div className="flex flex-wrap items-end gap-2">
          {selectedSubcontractId && (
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
                className="w-48 [&>select]:min-h-11"
                data-testid="subcontracts-vy-scope-select"
              >
                <NativeSelectOption value="all">{t('scopeAll')}</NativeSelectOption>
                <NativeSelectOption value="selected">
                  {t('scopeSelected', { code: selectedSubcontractCode ?? '' })}
                </NativeSelectOption>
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
            data-testid="subcontracts-vy-advise-btn"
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
        <p className="text-xs text-muted-foreground" data-testid="subcontracts-vy-idle-hint">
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
          data-testid="subcontracts-vy-action-notice"
        >
          {actionNotice}
        </div>
      )}

      {result && !advisorMutation.isPending && (
        <ProposalSurface
          as="section"
          proposed={result.mode === 'ai'}
          className="space-y-4"
          data-testid="subcontracts-vy-surface"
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
            {/* Explicit human-approval & money boundary notice */}
            <p
              className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
              data-testid="subcontracts-vy-human-approval-notice"
            >
              {t('humanApprovalNotice')}
            </p>

            {result.notice && (
              <p
                className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="subcontracts-vy-fallback-notice"
              >
                {result.notice}
              </p>
            )}

            {/* Verified flags, summary, stats, and highlights */}
            <div className="space-y-2">
              {result.verifiedFlagCodes.length > 0 && (
                <div className="flex flex-wrap gap-1.5" data-testid="subcontracts-vy-flags">
                  {result.verifiedFlagCodes.map((code) => (
                    <Badge key={code} variant={flagBadgeVariant(code)}>
                      {flagLabel(code)}
                    </Badge>
                  ))}
                </div>
              )}

              <p className="text-sm text-foreground" data-testid="subcontracts-vy-summary">
                {result.summary}
              </p>

              {/* Audit KPI strip */}
              <div
                className="grid grid-cols-2 gap-2 sm:grid-cols-4"
                data-testid="subcontracts-vy-stats"
              >
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.scope')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.scopeValue', {
                      packages: String(result.stats.scannedPackageCount),
                      pending: String(result.stats.pendingCertCount),
                    })}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.pendingNet')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {formatSubcontractAmount(
                      result.stats.totalPendingNetPayable,
                      result.stats.currency,
                      f.money,
                    )}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.remaining')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {formatSubcontractAmount(
                      result.stats.totalRemaining,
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
                  data-testid="subcontracts-vy-highlights"
                >
                  {result.highlights.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              )}
            </div>

            {/* Structured Audit Findings */}
            <section
              aria-label={t('findingsRegionLabel')}
              className="space-y-2"
              data-testid="subcontracts-vy-findings"
            >
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('findingsHeading', { count: String(result.findings.length) })}
              </h4>

              {result.findings.length === 0 ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="subcontracts-vy-findings-empty"
                >
                  {t('findingsEmpty')}
                </p>
              ) : (
                <div className="space-y-2">
                  {result.findings.map((finding) => (
                    <div
                      key={finding.id}
                      className="space-y-1 rounded-md border border-border bg-background p-3"
                      data-testid={`subcontracts-vy-finding-${finding.id}`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <Badge variant={severityBadgeVariant(finding.severity)}>
                            {severityLabel(finding.severity)}
                          </Badge>
                          <Badge variant="outline">{finding.subcontractCode}</Badge>
                          {finding.certNo !== null && (
                            <Badge variant="outline">
                              {t('certBadge', { num: String(finding.certNo) })}
                            </Badge>
                          )}
                          <Badge variant={flagBadgeVariant(finding.flagCode)}>
                            {flagLabel(finding.flagCode)}
                          </Badge>
                        </div>
                        {finding.affectedAmount !== null && (
                          <span className="text-xs font-semibold tabular-nums text-foreground">
                            {formatSubcontractAmount(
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

            {/* Copyable Subcontractor Clarification Checklist Draft */}
            <section
              aria-label={t('checklistHeading')}
              className="space-y-2 rounded-md border border-border bg-background p-3"
              data-testid="subcontracts-vy-checklist-draft"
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
                  data-testid="subcontracts-vy-copy-checklist-btn"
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
                data-testid="subcontracts-vy-checklist-textarea"
              />
              <p className="text-xs text-muted-foreground">{t('checklistNoAutoSendNote')}</p>
            </section>

            {/* Safe Prep Task Proposals (per-proposal explicit human approval) */}
            <section
              aria-label={t('proposalsRegionLabel')}
              className="space-y-2"
              data-testid="subcontracts-vy-proposals"
            >
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('proposalsHeading', { count: String(result.proposals.length) })}
              </h4>

              {isApplyDisabled && result.proposals.length > 0 && (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="subcontracts-vy-archived-hint"
                >
                  {t('archivedReadOnlyHint')}
                </p>
              )}

              {result.proposals.length === 0 ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="subcontracts-vy-proposals-empty"
                >
                  {t('proposalsEmpty')}
                </p>
              ) : (
                <div className="space-y-2">
                  {result.proposals.map((proposal) => {
                    const isApplied = appliedKeySet.has(proposalSignature(proposal));
                    const isThisBusy = applyingProposalId === proposal.id;
                    return (
                      <div
                        key={proposal.id}
                        className="space-y-2 rounded-md border border-border bg-background p-3"
                        data-testid={`subcontracts-vy-proposal-${proposal.id}`}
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
                              <Badge variant="outline">{proposal.subcontractCode}</Badge>
                              {proposal.certNo !== null && (
                                <Badge variant="outline">
                                  {t('certBadge', { num: String(proposal.certNo) })}
                                </Badge>
                              )}
                              {isApplied && (
                                <Badge
                                  variant="success"
                                  data-testid={`subcontracts-vy-applied-badge-${proposal.id}`}
                                >
                                  {t('proposalAppliedBadge')}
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
                            data-testid={`subcontracts-vy-apply-btn-${proposal.id}`}
                          >
                            {isApplied
                              ? t('proposalAppliedBadge')
                              : isThisBusy
                                ? t('creatingTaskBtn')
                                : t('approveCreateTaskBtn')}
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
