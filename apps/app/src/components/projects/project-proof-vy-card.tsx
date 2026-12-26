// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 38A Slice 3 (#12230): On-demand metered @Vy (gm) Proof Feedback
// Consolidation & Change-List Proposal Advisor card.
// Mounted in ProjectProofsPanel's advisorSlot (visible to managers when a proof is selected).
// Zero auto-spend on mount: executes orpc.projects.proofs.advise strictly on explicit manager click.
// Every task creation / pin link requires explicit human selection and confirmation:
//   - Selected proposals call atomic projects.proofs.applyProposal (creates tainted=true task and links open unlinked pins)
//   - Client summary reply draft is copy-only (never auto-sent)
// Strictly Vy (gm) only, fenced against org/project/proof/cache-epoch staleness, semantic theme
// tokens, >= 44px (min-h-11) mobile targets, keyboard-accessible checkboxes and landmarks.
import { useMutation } from '@tanstack/react-query';
import type {
  ProjectProofAdvisorAiState,
  ProjectProofAdvisorChangeKind,
  ProjectProofAdvisorFlagCode,
  ProjectProofAdvisorPriority,
  ProjectProofAdvisorResult,
  ProjectProofAdvisorTaskProposal,
  ProjectProofDetail,
} from '@ludy/kernel-contract';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Label } from '@ludy/ui/components/label';
import { ProjectIcon } from '@ludy/ui/components/project-icon';
import { Textarea } from '@ludy/ui/components/textarea';
import { client, errorMessage, orpc, queryClient } from '../../lib/api.ts';
import { getCacheEpoch } from '../../lib/cache-epoch.ts';
import { captureCurrentOrg, isSameOrgContext } from '../../lib/project-optimistic.ts';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export interface ProjectProofVyCardProps {
  projectId: string;
  proof: ProjectProofDetail;
  canManage?: boolean | undefined;
  disabled?: boolean | undefined;
  initialResult?: ProjectProofAdvisorResult | null | undefined;
  onReload?: (() => void) | undefined;
}

function priorityBadgeVariant(
  priority: ProjectProofAdvisorPriority,
): 'destructive' | 'warning' | 'outline' {
  if (priority === 'high') return 'destructive';
  if (priority === 'medium') return 'warning';
  return 'outline';
}

function changeKindBadgeVariant(
  kind: ProjectProofAdvisorChangeKind,
): 'destructive' | 'warning' | 'secondary' | 'outline' {
  if (kind === 'scope_change') return 'destructive';
  if (kind === 'revision_request') return 'warning';
  if (kind === 'clarification') return 'secondary';
  return 'outline';
}

function flagBadgeVariant(
  code: ProjectProofAdvisorFlagCode,
): 'success' | 'secondary' | 'destructive' | 'warning' {
  if (code === 'SCOPE_CHANGE_SIGNAL' || code === 'CHANGES_REQUESTED') return 'destructive';
  if (code === 'CLIENT_TAINTED_FEEDBACK' || code === 'UNLINKED_OPEN_PINS') return 'warning';
  if (code === 'NO_OPEN_PINS') return 'success';
  return 'secondary';
}

function newIdempotencyKey(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `01900000-0000-7000-8000-${Date.now().toString(16).padStart(12, '0').slice(0, 12)}`;
}

export function ProjectProofVyCard({
  projectId,
  proof,
  canManage = true,
  disabled = false,
  initialResult = null,
  onReload,
}: ProjectProofVyCardProps) {
  const t = useTranslations('projects.proofVyAdvisor');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const replyTextareaId = useId();

  const proofId = proof.proof.id;
  const proofCode = proof.proof.code;
  const isArchived = proof.proof.status === 'archived';

  const [result, setResult] = useState<ProjectProofAdvisorResult | null>(initialResult);
  const [selectedProposalIds, setSelectedProposalIds] = useState<string[]>(() =>
    (initialResult?.taskProposals ?? [])
      .filter((p) => p.unlinkedPinIds.length > 0)
      .map((p) => p.id),
  );
  const [appliedProposalIds, setAppliedProposalIds] = useState<string[]>([]);
  const [confirmApplyOpen, setConfirmApplyOpen] = useState(false);
  const [replyDraftText, setReplyDraftText] = useState(initialResult?.clientReplyDraft ?? '');
  const [copiedReply, setCopiedReply] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const isReadOnly = isArchived || disabled;
  const proposalIdempotencyKeysRef = useRef<Map<string, string>>(new Map());
  const getProposalIdempotencyKey = (proposalId: string): string => {
    const key = `${projectId}:${proofId}:${proposalId}`;
    const existing = proposalIdempotencyKeysRef.current.get(key);
    if (existing) return existing;
    const created = newIdempotencyKey();
    proposalIdempotencyKeysRef.current.set(key, created);
    return created;
  };

  const requestContextRef = useRef<{
    orgId: string | null;
    projectId: string;
    proofId: string;
    epoch: number;
    seq: number;
  }>({
    orgId: captureCurrentOrg(),
    projectId,
    proofId,
    epoch: getCacheEpoch(queryClient),
    seq: 0,
  });

  const adviseMutation = useMutation(
    orpc.projects.proofs.advise.mutationOptions({
      onMutate: () => {
        const nextSeq = requestContextRef.current.seq + 1;
        requestContextRef.current = {
          orgId: captureCurrentOrg(),
          projectId,
          proofId,
          epoch: getCacheEpoch(queryClient),
          seq: nextSeq,
        };
        setConfirmApplyOpen(false);
        setCopiedReply(false);
        setActionNotice(null);
        setActionError(null);
        return {
          orgId: requestContextRef.current.orgId,
          projectId,
          proofId,
          epoch: requestContextRef.current.epoch,
          seq: nextSeq,
        };
      },
      onSuccess: (data, _vars, ctx) => {
        if (
          !ctx ||
          ctx.seq !== requestContextRef.current.seq ||
          ctx.projectId !== projectId ||
          ctx.proofId !== proofId ||
          ctx.epoch !== getCacheEpoch(queryClient) ||
          !isSameOrgContext(ctx.orgId)
        ) {
          return;
        }
        setResult(data);
        proposalIdempotencyKeysRef.current.clear();
        setReplyDraftText(data.clientReplyDraft);
        setSelectedProposalIds(
          data.taskProposals.filter((p) => p.unlinkedPinIds.length > 0).map((p) => p.id),
        );
        setAppliedProposalIds([]);
        setConfirmApplyOpen(false);
        setCopiedReply(false);
      },
    }),
  );

  const captureWriteContext = () => ({
    orgId: captureCurrentOrg(),
    projectId,
    proofId,
    epoch: getCacheEpoch(queryClient),
  });

  const isSameOrgAndEpoch = (
    ctx: { orgId: string | null; projectId: string; proofId: string; epoch: number } | undefined,
  ): boolean =>
    Boolean(ctx && ctx.epoch === getCacheEpoch(queryClient) && isSameOrgContext(ctx.orgId));

  const isStaleWriteContext = (
    ctx: { orgId: string | null; projectId: string; proofId: string; epoch: number } | undefined,
  ): boolean =>
    !ctx ||
    ctx.projectId !== projectId ||
    ctx.proofId !== proofId ||
    ctx.epoch !== getCacheEpoch(queryClient) ||
    !isSameOrgContext(ctx.orgId);

  const liveOpenPinIds = useMemo(
    () => new Set(proof.pins.filter((p) => p.status === 'open').map((p) => p.id)),
    [proof.pins],
  );

  const liveUnlinkedPinIds = useMemo(
    () =>
      new Set(
        proof.pins
          .filter((p) => p.status === 'open' && p.linkedTaskId === null)
          .map((p) => p.id),
      ),
    [proof.pins],
  );

  const applyProposalsMutation = useMutation({
    mutationFn: async (proposalsToApply: readonly ProjectProofAdvisorTaskProposal[]) => {
      const appliedIds: string[] = [];
      for (const proposal of proposalsToApply) {
        const openPinIds = proposal.pinIds.filter((pid) => liveOpenPinIds.has(pid));
        if (openPinIds.length === 0) continue;
        try {
          await client.projects.proofs.applyProposal({
            projectId,
            proofId,
            title: proposal.title,
            description: proposal.description,
            priority: proposal.priority,
            pinIds: openPinIds,
            idempotencyKey: getProposalIdempotencyKey(proposal.id),
          });
          appliedIds.push(proposal.id);
        } catch (err: unknown) {
          throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
            appliedIds,
          });
        }
      }
      return appliedIds;
    },
    onMutate: () => captureWriteContext(),
    onSuccess: async (appliedIds, _vars, ctx) => {
      if (isSameOrgAndEpoch(ctx)) {
        await queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
      }
      if (isStaleWriteContext(ctx)) return;
      setAppliedProposalIds((prev) => [...new Set([...prev, ...appliedIds])]);
      setSelectedProposalIds((prev) => prev.filter((id) => !appliedIds.includes(id)));
      setConfirmApplyOpen(false);
      setActionError(null);
      setActionNotice(t('appliedProposalsToast', { count: String(appliedIds.length) }));
      onReload?.();
    },
    onError: async (err, _vars, ctx) => {
      const partialApplied =
        err && typeof err === 'object' && 'appliedIds' in err && Array.isArray(err.appliedIds)
          ? (err.appliedIds as string[])
          : [];
      if (partialApplied.length > 0 && isSameOrgAndEpoch(ctx)) {
        await queryClient.invalidateQueries({ queryKey: orpc.projects.key() });
      }
      if (isStaleWriteContext(ctx)) return;
      if (partialApplied.length > 0) {
        setAppliedProposalIds((prev) => [...new Set([...prev, ...partialApplied])]);
        setSelectedProposalIds((prev) => prev.filter((id) => !partialApplied.includes(id)));
        setConfirmApplyOpen(false);
        setActionNotice(t('appliedProposalsToast', { count: String(partialApplied.length) }));
        onReload?.();
      }
      setActionError(errorMessage(err));
    },
  });

  const pinRevisionNoById = useMemo(() => {
    const revNoByRevId = new Map<string, number>();
    for (const rev of proof.revisions) {
      revNoByRevId.set(rev.id, rev.revisionNo);
    }
    const map = new Map<string, number>();
    for (const pin of proof.pins) {
      const revNo = revNoByRevId.get(pin.revisionId);
      if (revNo !== undefined) {
        map.set(pin.id, revNo);
      }
    }
    return map;
  }, [proof.revisions, proof.pins]);

  const formatGroupPinBadge = (pinIds: readonly string[], pinNo: number, idx: number): string => {
    const revNos = new Set<number>();
    for (const id of pinIds) {
      const revNo = pinRevisionNoById.get(id);
      if (revNo !== undefined) revNos.add(revNo);
    }
    if (revNos.size > 1) {
      const pinId = pinIds[idx];
      const revNo = pinId ? pinRevisionNoById.get(pinId) : undefined;
      if (revNo !== undefined) {
        return `v${revNo} #${pinNo}`;
      }
    }
    return `#${pinNo}`;
  };

  const getLiveUnlinkedCount = (proposal: ProjectProofAdvisorTaskProposal): number =>
    proposal.unlinkedPinIds.filter((pid) => liveUnlinkedPinIds.has(pid)).length;

  const resetMutationsRef = useRef(() => {});
  resetMutationsRef.current = () => {
    adviseMutation.reset();
    applyProposalsMutation.reset();
  };

  useEffect(() => {
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      proofId,
      epoch: getCacheEpoch(queryClient),
      seq: requestContextRef.current.seq + 1,
    };
    resetMutationsRef.current();
    proposalIdempotencyKeysRef.current.clear();
    setResult(initialResult ?? null);
    setReplyDraftText(initialResult?.clientReplyDraft ?? '');
    setSelectedProposalIds(
      (initialResult?.taskProposals ?? [])
        .filter((p) => p.unlinkedPinIds.length > 0)
        .map((p) => p.id),
    );
    setAppliedProposalIds([]);
    setConfirmApplyOpen(false);
    setCopiedReply(false);
    setActionNotice(null);
    setActionError(null);
  }, [projectId, proofId, initialResult]);

  if (!canManage) {
    return null;
  }

  const appliedSet = new Set(appliedProposalIds);
  const selectedSet = new Set(selectedProposalIds);
  const actionableSelectedProposals = (result?.taskProposals ?? []).filter(
    (p) => selectedSet.has(p.id) && !appliedSet.has(p.id) && getLiveUnlinkedCount(p) > 0,
  );

  const handleAdviseClick = () => {
    if (disabled || adviseMutation.isPending) return;
    adviseMutation.mutate({ projectId, proofId, locale });
  };

  const handleToggleProposal = (proposalId: string, nextChecked: boolean) => {
    if (appliedSet.has(proposalId)) return;
    setConfirmApplyOpen(false);
    setSelectedProposalIds((prev) => {
      if (nextChecked) {
        return prev.includes(proposalId) ? prev : [...prev, proposalId];
      }
      return prev.filter((id) => id !== proposalId);
    });
  };

  const handleConfirmApplySelected = () => {
    if (isReadOnly || actionableSelectedProposals.length === 0 || applyProposalsMutation.isPending) {
      return;
    }
    setActionError(null);
    applyProposalsMutation.mutate(actionableSelectedProposals);
  };

  const handleCopyClientReply = async () => {
    const textToCopy = replyDraftText.trim();
    if (!textToCopy) return;
    setActionError(null);
    if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) {
      setActionError(t('copyReplyFailed'));
      return;
    }
    try {
      await navigator.clipboard.writeText(textToCopy);
      setCopiedReply(true);
      setActionNotice(t('copiedReplyToast'));
    } catch {
      setActionError(t('copyReplyFailed'));
    }
  };

  const aiStateLabel = (state: ProjectProofAdvisorAiState): string =>
    state === 'used' ? t('badgeAi') : t('badgeDeterministic');

  const changeKindLabel = (kind: ProjectProofAdvisorChangeKind): string => {
    switch (kind) {
      case 'minor_fix':
        return t('changeKinds.minor_fix');
      case 'revision_request':
        return t('changeKinds.revision_request');
      case 'scope_change':
        return t('changeKinds.scope_change');
      case 'clarification':
        return t('changeKinds.clarification');
    }
  };

  const priorityLabel = (priority: ProjectProofAdvisorPriority): string => {
    switch (priority) {
      case 'high':
        return t('priorities.high');
      case 'medium':
        return t('priorities.medium');
      case 'low':
        return t('priorities.low');
    }
  };

  const flagLabel = (code: ProjectProofAdvisorFlagCode): string => {
    switch (code) {
      case 'OPEN_PINS_PENDING':
        return t('flags.OPEN_PINS_PENDING');
      case 'NO_OPEN_PINS':
        return t('flags.NO_OPEN_PINS');
      case 'CLIENT_TAINTED_FEEDBACK':
        return t('flags.CLIENT_TAINTED_FEEDBACK');
      case 'CHANGES_REQUESTED':
        return t('flags.CHANGES_REQUESTED');
      case 'UNLINKED_OPEN_PINS':
        return t('flags.UNLINKED_OPEN_PINS');
      case 'MULTI_REVISION_FEEDBACK':
        return t('flags.MULTI_REVISION_FEEDBACK');
      case 'SCOPE_CHANGE_SIGNAL':
        return t('flags.SCOPE_CHANGE_SIGNAL');
    }
  };

  return (
    <Card
      className="p-4 space-y-4 bg-card border-border"
      data-testid="project-proof-vy-card"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CoworkerAttribution coworker="gm" />
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            {result && (
              <Badge
                variant={result.mode === 'ai' ? 'default' : 'secondary'}
                data-testid="proof-vy-mode-badge"
              >
                {aiStateLabel(result.aiState)}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">{t('subtitle')}</p>
        </div>

        <Button
          type="button"
          size="sm"
          variant={result ? 'outline' : 'default'}
          className="min-h-11 shrink-0 gap-1.5"
          disabled={disabled || adviseMutation.isPending}
          onClick={handleAdviseClick}
          data-testid="proof-vy-advise-btn"
        >
          <ProjectIcon name="sparkles" className="h-4 w-4" aria-hidden="true" />
          <span>
            {adviseMutation.isPending
              ? t('loadingBtn')
              : result
                ? t('refreshBtn')
                : t('adviseBtn')}
          </span>
        </Button>
      </div>

      {!result && !adviseMutation.isPending && !adviseMutation.isError && (
        <p className="text-xs text-muted-foreground" data-testid="proof-vy-idle-hint">
          {t('idleHint')}
        </p>
      )}

      {adviseMutation.isPending && <RowsSkeleton rows={3} />}

      {adviseMutation.isError && <ErrorText>{errorMessage(adviseMutation.error)}</ErrorText>}

      {actionError && <ErrorText>{actionError}</ErrorText>}

      {actionNotice && (
        <div
          role="status"
          aria-live="polite"
          className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-foreground"
          data-testid="proof-vy-action-notice"
        >
          {actionNotice}
        </div>
      )}

      {result && !adviseMutation.isPending && (
        <ProposalSurface
          as="section"
          proposed={result.mode === 'ai'}
          className="space-y-4"
          data-testid="proof-vy-surface"
          data-advisor-mode={result.mode}
          data-advisor-ai-state={result.aiState}
        >
          <CoworkerAttribution
            coworker="gm"
            title={t('surfaceTitle', { code: result.proofCode || proofCode })}
            titleAs="h3"
            badgeLabel={aiStateLabel(result.aiState)}
            badgeVariant={result.mode === 'ai' ? 'proposal' : 'secondary'}
          />
          <div className="space-y-4">
            {result.notice && (
              <p
                className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="proof-vy-fallback-notice"
              >
                {result.notice}
              </p>
            )}

            {/* Verified flags & summary */}
            <div className="space-y-2">
              {result.verifiedFlagCodes.length > 0 && (
                <div className="flex flex-wrap gap-1.5" data-testid="proof-vy-flags">
                  {result.verifiedFlagCodes.map((code) => (
                    <Badge key={code} variant={flagBadgeVariant(code)}>
                      {flagLabel(code)}
                    </Badge>
                  ))}
                </div>
              )}

              <p className="text-sm text-foreground" data-testid="proof-vy-summary">
                {result.summary}
              </p>

              {result.highlights.length > 0 && (
                <ul
                  className="list-disc space-y-1 pl-5 text-xs text-muted-foreground"
                  data-testid="proof-vy-highlights"
                >
                  {result.highlights.map((item, idx) => (
                    <li key={idx}>{item}</li>
                  ))}
                </ul>
              )}
            </div>

            {/* Consolidated feedback clusters */}
            <section
              aria-label={t('clustersRegionLabel')}
              className="space-y-2"
              data-testid="proof-vy-clusters"
            >
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('clustersHeading', { count: String(result.clusters.length) })}
              </h4>

              {result.clusters.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('clustersEmpty')}</p>
              ) : (
                <div className="space-y-2">
                  {result.clusters.map((cluster) => (
                    <div
                      key={cluster.id}
                      className="rounded-md border border-border bg-background p-3 space-y-1.5"
                      data-testid={`proof-vy-cluster-${cluster.id}`}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-sm font-medium text-foreground">
                          {cluster.title}
                        </span>
                        <Badge variant={changeKindBadgeVariant(cluster.changeKind)}>
                          {changeKindLabel(cluster.changeKind)}
                        </Badge>
                        <Badge variant={priorityBadgeVariant(cluster.priority)}>
                          {priorityLabel(cluster.priority)}
                        </Badge>
                        {cluster.hasTaintedClientPin && (
                          <Badge
                            variant="warning"
                            data-testid={`proof-vy-cluster-tainted-${cluster.id}`}
                          >
                            {t('taintedClientBadge')}
                          </Badge>
                        )}
                      </div>
                      <p className="text-xs text-muted-foreground">{cluster.summary}</p>
                      <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                        {cluster.pageNos.map((pageNo) => (
                          <Badge key={`page-${pageNo}`} variant="outline">
                            {t('pageBadge', { page: String(pageNo) })}
                          </Badge>
                        ))}
                        {cluster.pinNos.map((pinNo, idx) => (
                          <Badge key={`pin-${cluster.pinIds[idx] ?? idx}`} variant="secondary">
                            {formatGroupPinBadge(cluster.pinIds, pinNo, idx)}
                          </Badge>
                        ))}
                        <span className="text-xs text-muted-foreground">
                          {t('clusterPinCounts', {
                            open: String(cluster.openPinCount),
                            resolved: String(cluster.resolvedPinCount),
                          })}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </section>

            {/* Selectable follow-up task proposals (explicit human approval) */}
            <section
              aria-label={t('proposalsRegionLabel')}
              className="space-y-2"
              data-testid="proof-vy-proposals"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-xs font-semibold text-muted-foreground">
                  {t('proposalsHeading', { count: String(result.taskProposals.length) })}
                </h4>
                {result.taskProposals.length > 0 && !isReadOnly && (
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    className="min-h-11"
                    disabled={
                      actionableSelectedProposals.length === 0 || applyProposalsMutation.isPending
                    }
                    onClick={() => {
                      setActionError(null);
                      setConfirmApplyOpen(true);
                    }}
                    data-testid="proof-vy-apply-selected-btn"
                  >
                    {t('applySelectedBtn', { count: String(actionableSelectedProposals.length) })}
                  </Button>
                )}
              </div>

              {isReadOnly && result.taskProposals.length > 0 && (
                <p className="text-xs text-muted-foreground">{t('archivedReadOnlyHint')}</p>
              )}

              {result.taskProposals.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t('proposalsEmpty')}</p>
              ) : (
                <div className="space-y-2">
                  {result.taskProposals.map((proposal) => {
                    const isApplied = appliedSet.has(proposal.id);
                    const unlinkedCount = getLiveUnlinkedCount(proposal);
                    const hasNoUnlinkedPins = unlinkedCount === 0;
                    const isCheckboxDisabled =
                      isReadOnly ||
                      isApplied ||
                      hasNoUnlinkedPins ||
                      applyProposalsMutation.isPending;
                    const isChecked =
                      !isApplied && !hasNoUnlinkedPins && selectedSet.has(proposal.id);
                    const checkboxId = `proof-vy-proposal-check-${proposal.id}`;
                    return (
                      <div
                        key={proposal.id}
                        className="rounded-md border border-border bg-background p-3 space-y-1.5"
                        data-testid={`proof-vy-proposal-${proposal.id}`}
                      >
                        <div className="flex items-start gap-2.5">
                          <label
                            htmlFor={checkboxId}
                            className="inline-flex min-h-11 min-w-11 shrink-0 cursor-pointer items-center justify-center rounded-md focus-within:ring-2 focus-within:ring-ring"
                          >
                            <Checkbox
                              id={checkboxId}
                              checked={isChecked}
                              disabled={isCheckboxDisabled}
                              onCheckedChange={(checked) =>
                                handleToggleProposal(proposal.id, checked === true)
                              }
                              aria-label={t('selectProposalAria', { title: proposal.title })}
                              data-testid={`proof-vy-proposal-checkbox-${proposal.id}`}
                            />
                          </label>
                          <div className="min-w-0 flex-1 space-y-1 pt-1.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-sm font-medium text-foreground">
                                {proposal.title}
                              </span>
                              <Badge variant={changeKindBadgeVariant(proposal.changeKind)}>
                                {changeKindLabel(proposal.changeKind)}
                              </Badge>
                              <Badge variant={priorityBadgeVariant(proposal.priority)}>
                                {priorityLabel(proposal.priority)}
                              </Badge>
                              {proposal.hasTaintedClientPin && (
                                <Badge variant="warning">{t('taintedClientBadge')}</Badge>
                              )}
                              {isApplied && (
                                <Badge
                                  variant="success"
                                  data-testid={`proof-vy-proposal-applied-${proposal.id}`}
                                >
                                  {t('proposalAppliedBadge')}
                                </Badge>
                              )}
                            </div>
                            <p className="text-xs text-muted-foreground">{proposal.rationale}</p>
                            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                              {proposal.pageNos.map((pageNo) => (
                                <Badge key={`p-page-${pageNo}`} variant="outline">
                                  {t('pageBadge', { page: String(pageNo) })}
                                </Badge>
                              ))}
                              {proposal.pinNos.map((pinNo, idx) => (
                                <Badge key={`p-pin-${proposal.pinIds[idx] ?? idx}`} variant="secondary">
                                  {formatGroupPinBadge(proposal.pinIds, pinNo, idx)}
                                </Badge>
                              ))}
                              <span className="text-xs text-muted-foreground">
                                {unlinkedCount > 0
                                  ? t('unlinkedPinsCount', { count: String(unlinkedCount) })
                                  : t('allPinsLinkedHint')}
                              </span>
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {!isReadOnly && confirmApplyOpen && actionableSelectedProposals.length > 0 && (
                <div
                  className="rounded-md border border-border bg-muted/40 p-3 space-y-2"
                  data-testid="proof-vy-confirm-apply-box"
                >
                  <p className="text-xs font-medium text-foreground">
                    {t('confirmApplyPrompt', { count: String(actionableSelectedProposals.length) })}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      type="button"
                      size="sm"
                      className="min-h-11"
                      disabled={applyProposalsMutation.isPending}
                      onClick={handleConfirmApplySelected}
                      data-testid="proof-vy-confirm-apply-btn"
                    >
                      {applyProposalsMutation.isPending ? t('savingBtn') : t('confirmBtn')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11"
                      disabled={applyProposalsMutation.isPending}
                      onClick={() => setConfirmApplyOpen(false)}
                      data-testid="proof-vy-cancel-apply-btn"
                    >
                      {t('cancelBtn')}
                    </Button>
                  </div>
                </div>
              )}
            </section>

            {/* Copyable Client Reply Draft (never auto-sent) */}
            <section
              aria-label={t('clientReplyHeading')}
              className="space-y-2"
              data-testid="proof-vy-client-reply"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Label
                  htmlFor={replyTextareaId}
                  className="text-xs font-semibold text-muted-foreground"
                >
                  {t('clientReplyHeading')}
                </Label>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="min-h-11"
                  onClick={handleCopyClientReply}
                  data-testid="proof-vy-copy-reply-btn"
                >
                  {copiedReply ? t('copiedReplyBtn') : t('copyReplyBtn')}
                </Button>
              </div>
              <Textarea
                id={replyTextareaId}
                value={replyDraftText}
                onChange={(e) => {
                  setReplyDraftText(e.target.value);
                  setCopiedReply(false);
                }}
                rows={4}
                className="text-sm"
                data-testid="proof-vy-reply-textarea"
              />
              <p className="text-xs text-muted-foreground">{t('clientReplyNoAutoSendNote')}</p>
            </section>
          </div>
        </ProposalSurface>
      )}
    </Card>
  );
}
