// SPDX-License-Identifier: AGPL-3.0-only
// Projects Wave 43B Slice 3 (#12977): Metered click-only @Vy (gm) Equipment Overdue,
// Utilization & Idle Rental Cost Advisor card.
// Mounted in ProjectEquipmentPanel's advisorSlot (`equipment-advisor-slot`).
// Zero auto-spend on mount, tab switch, selection change, or scope switch: executes
// orpc.projects.equipmentAdvisor.analyze strictly on explicit user click.
// Strict human-approval & money boundary: Vy only analyzes equipment custody/rental risks
// and proposes safe non-destructive actions (`create_followup_task` or
// `create_equipment_audit_note`, tainted=true, humanApprovalRequired=true). Applying a
// proposal calls atomic projects.equipmentAdvisor.applyProposal (manager-only) and NEVER
// auto-returns, auto-cancels, auto-retires, overrides quarantine, or auto-posts expenses.
// Strictly Vy (gm) only, fenced against org/project/selection/scope/cache-epoch staleness,
// semantic theme tokens, >= 44px (min-h-11) mobile touch targets, accessible labels.
import { useMutation } from '@tanstack/react-query';
import type {
  ProjectEquipmentAdvisorAiState,
  ProjectEquipmentAdvisorIssueCategory,
  ProjectEquipmentAdvisorPriority,
  ProjectEquipmentAdvisorProposal,
  ProjectEquipmentAdvisorProposalKind,
  ProjectEquipmentAdvisorResult,
  ProjectEquipmentAdvisorSeverity,
  ProjectEquipmentAdvisorVerdict,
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
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText, RowsSkeleton } from '../ui.tsx';

export type ProjectEquipmentAdvisorScope = 'all' | 'selectedCheckout' | 'selectedAsset';

export interface ProjectEquipmentAdvisorCardProps {
  slug?: string | undefined;
  projectId: string;
  selectedCheckoutId?: string | null | undefined;
  selectedAssetId?: string | null | undefined;
  canUse?: boolean | undefined;
  canManage?: boolean | undefined;
  isArchived?: boolean | undefined;
  initialResult?: ProjectEquipmentAdvisorResult | null | undefined;
  onOpenTask?: ((taskId: string) => void) | undefined;
  onReload?: (() => void) | undefined;
}

interface AppliedProposalRecord {
  kind: ProjectEquipmentAdvisorProposalKind;
  taskId: string | null;
  noteId: string | null;
}

function verdictBadgeVariant(
  verdict: ProjectEquipmentAdvisorVerdict,
): 'success' | 'warning' | 'destructive' {
  if (verdict === 'healthy') return 'success';
  if (verdict === 'attention') return 'warning';
  return 'destructive';
}

function severityBadgeVariant(
  severity: ProjectEquipmentAdvisorSeverity,
): 'destructive' | 'warning' | 'secondary' {
  if (severity === 'critical') return 'destructive';
  if (severity === 'warn') return 'warning';
  return 'secondary';
}

function priorityBadgeVariant(
  priority: ProjectEquipmentAdvisorPriority,
): 'destructive' | 'warning' | 'outline' {
  if (priority === 'high') return 'destructive';
  if (priority === 'medium') return 'warning';
  return 'outline';
}

function proposalKindBadgeVariant(
  kind: ProjectEquipmentAdvisorProposalKind,
): 'warning' | 'secondary' {
  return kind === 'create_followup_task' ? 'warning' : 'secondary';
}

function categoryBadgeVariant(
  category: ProjectEquipmentAdvisorIssueCategory,
): 'destructive' | 'warning' | 'secondary' {
  if (category === 'overdue_checkout' || category === 'damaged_or_lost_followup') {
    return 'destructive';
  }
  if (
    category === 'idle_rental_burn' ||
    category === 'missing_return_photo' ||
    category === 'unrecorded_rental_expense'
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

function proposalSignature(proposal: ProjectEquipmentAdvisorProposal): string {
  const normTitle = proposal.title.trim().replace(/\s+/g, ' ').toLowerCase();
  const normDesc = proposal.description.trim().replace(/\s+/g, ' ').toLowerCase();
  return `${proposal.kind}:${proposal.checkoutId ?? ''}:${proposal.assetId ?? ''}:${normTitle}:${normDesc}`;
}

export function ProjectEquipmentAdvisorCard({
  slug,
  projectId,
  selectedCheckoutId = null,
  selectedAssetId = null,
  canUse = true,
  canManage = false,
  isArchived = false,
  initialResult = null,
  onOpenTask,
  onReload,
}: ProjectEquipmentAdvisorCardProps) {
  const t = useTranslations('projects.equipmentVyAdvisor');
  const f = useFormat();
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const scopeSelectId = useId();
  const checklistTextareaId = useId();

  const [scope, setScope] = useState<ProjectEquipmentAdvisorScope>(() => {
    if (initialResult?.checkoutId) return 'selectedCheckout';
    if (initialResult?.assetId) return 'selectedAsset';
    return 'all';
  });
  const [result, setResult] = useState<ProjectEquipmentAdvisorResult | null>(initialResult);
  const [checklistText, setChecklistText] = useState(
    () => initialResult?.auditChecklistDraft ?? '',
  );
  const [copiedChecklist, setCopiedChecklist] = useState(false);
  const [appliedByKey, setAppliedByKey] = useState<Record<string, AppliedProposalRecord>>({});
  const [applyingProposalId, setApplyingProposalId] = useState<string | null>(null);
  const [advisorError, setAdvisorError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const effectiveCheckoutId = scope === 'selectedCheckout' ? selectedCheckoutId : null;
  const effectiveAssetId = scope === 'selectedAsset' ? selectedAssetId : null;
  const isApplyDisabled = isArchived || !canManage;

  const proposalIdempotencyKeysRef = useRef<Map<string, string>>(new Map());
  const getProposalIdempotencyKey = (proposal: ProjectEquipmentAdvisorProposal): string => {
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
    checkoutId: string | null;
    assetId: string | null;
    epoch: number;
    seq: number;
  }>({
    orgId: captureCurrentOrg(),
    projectId,
    checkoutId: effectiveCheckoutId,
    assetId: effectiveAssetId,
    epoch: getCacheEpoch(queryClient),
    seq: 0,
  });

  const advisorMutation = useMutation(
    orpc.projects.equipmentAdvisor.analyze.mutationOptions({
      onMutate: (vars) => {
        const targetCheckoutId = vars.checkoutId ?? null;
        const targetAssetId = vars.assetId ?? null;
        const nextSeq = requestContextRef.current.seq + 1;
        requestContextRef.current = {
          orgId: captureCurrentOrg(),
          projectId,
          checkoutId: targetCheckoutId,
          assetId: targetAssetId,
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
          checkoutId: targetCheckoutId,
          assetId: targetAssetId,
          epoch: requestContextRef.current.epoch,
          seq: nextSeq,
        };
      },
      onSuccess: (data, _vars, ctx) => {
        if (
          !ctx ||
          ctx.seq !== requestContextRef.current.seq ||
          ctx.projectId !== projectId ||
          ctx.checkoutId !== requestContextRef.current.checkoutId ||
          ctx.assetId !== requestContextRef.current.assetId ||
          ctx.epoch !== getCacheEpoch(queryClient) ||
          !isSameOrgContext(ctx.orgId)
        ) {
          return;
        }
        setResult(data);
        setAdvisorError(null);
        setChecklistText(data.auditChecklistDraft);
        setApplyingProposalId(null);
        setCopiedChecklist(false);
      },
      onError: (err, _vars, ctx) => {
        if (
          !ctx ||
          ctx.seq !== requestContextRef.current.seq ||
          ctx.projectId !== projectId ||
          ctx.checkoutId !== requestContextRef.current.checkoutId ||
          ctx.assetId !== requestContextRef.current.assetId ||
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
    mutationFn: async (proposal: ProjectEquipmentAdvisorProposal) => {
      const res = await client.projects.equipmentAdvisor.applyProposal({
        projectId,
        checkoutId: proposal.checkoutId,
        assetId: proposal.assetId,
        kind: proposal.kind,
        title: proposal.title,
        description: proposal.description,
        priority: proposal.priority,
        categories: proposal.categories,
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
        if (data.kind === 'create_equipment_audit_note') {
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
      setAppliedByKey((prev) => ({
        ...prev,
        [data.proposalKey]: {
          kind: data.kind,
          taskId: data.taskId,
          noteId: data.noteId,
        },
      }));
      setActionError(null);
      setActionNotice(
        data.kind === 'create_equipment_audit_note'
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
    const nextScope: ProjectEquipmentAdvisorScope = initialResult?.checkoutId
      ? 'selectedCheckout'
      : initialResult?.assetId
        ? 'selectedAsset'
        : 'all';
    const nextCheckoutId = nextScope === 'selectedCheckout' ? selectedCheckoutId : null;
    const nextAssetId = nextScope === 'selectedAsset' ? selectedAssetId : null;
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      checkoutId: nextCheckoutId,
      assetId: nextAssetId,
      epoch: getCacheEpoch(queryClient),
      seq: requestContextRef.current.seq + 1,
    };
    resetMutationsRef.current();
    proposalIdempotencyKeysRef.current.clear();
    setScope(nextScope);
    setResult(initialResult ?? null);
    setChecklistText(initialResult?.auditChecklistDraft ?? '');
    setAppliedByKey({});
    setApplyingProposalId(null);
    setCopiedChecklist(false);
    setAdvisorError(null);
    setActionNotice(null);
    setActionError(null);
  }, [projectId, initialResult]);

  // Fence and clear stale results when the selected checkout or asset changes under a scoped mode (never auto-runs).
  const prevSelectionRef = useRef<{ checkout: string | null; asset: string | null }>({
    checkout: selectedCheckoutId,
    asset: selectedAssetId,
  });
  useEffect(() => {
    const checkoutChanged = prevSelectionRef.current.checkout !== selectedCheckoutId;
    const assetChanged = prevSelectionRef.current.asset !== selectedAssetId;
    prevSelectionRef.current = { checkout: selectedCheckoutId, asset: selectedAssetId };

    if (scope === 'selectedCheckout' && checkoutChanged) {
      if (!selectedCheckoutId) setScope('all');
      requestContextRef.current = {
        orgId: captureCurrentOrg(),
        projectId,
        checkoutId: selectedCheckoutId,
        assetId: null,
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
    } else if (scope === 'selectedAsset' && assetChanged) {
      if (!selectedAssetId) setScope('all');
      requestContextRef.current = {
        orgId: captureCurrentOrg(),
        projectId,
        checkoutId: null,
        assetId: selectedAssetId,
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
  }, [selectedCheckoutId, selectedAssetId, scope, projectId]);

  if (!canUse) {
    return null;
  }

  const showScopeSelect = Boolean(selectedCheckoutId || selectedAssetId);

  const handleScopeChange = (nextScope: ProjectEquipmentAdvisorScope) => {
    if (nextScope === scope || applyProposalMutation.isPending) return;
    const nextCheckoutId = nextScope === 'selectedCheckout' ? selectedCheckoutId : null;
    const nextAssetId = nextScope === 'selectedAsset' ? selectedAssetId : null;
    requestContextRef.current = {
      orgId: captureCurrentOrg(),
      projectId,
      checkoutId: nextCheckoutId,
      assetId: nextAssetId,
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
      ...(effectiveCheckoutId ? { checkoutId: effectiveCheckoutId } : {}),
      ...(effectiveAssetId ? { assetId: effectiveAssetId } : {}),
      locale,
    });
  };

  const handleApplyProposal = (proposal: ProjectEquipmentAdvisorProposal) => {
    if (
      isApplyDisabled ||
      appliedByKey[proposalSignature(proposal)] !== undefined ||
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

  const aiStateLabel = (state: ProjectEquipmentAdvisorAiState): string =>
    state === 'used' ? t('badgeAi') : t('badgeDeterministic');

  const verdictLabel = (verdict: ProjectEquipmentAdvisorVerdict): string => {
    switch (verdict) {
      case 'healthy':
        return t('verdicts.healthy');
      case 'attention':
        return t('verdicts.attention');
      case 'critical':
        return t('verdicts.critical');
    }
  };

  const severityLabel = (severity: ProjectEquipmentAdvisorSeverity): string => {
    switch (severity) {
      case 'critical':
        return t('severities.critical');
      case 'warn':
        return t('severities.warn');
      case 'info':
        return t('severities.info');
    }
  };

  const priorityLabel = (priority: ProjectEquipmentAdvisorPriority): string => {
    switch (priority) {
      case 'high':
        return t('priorities.high');
      case 'medium':
        return t('priorities.medium');
      case 'low':
        return t('priorities.low');
    }
  };

  const proposalKindLabel = (kind: ProjectEquipmentAdvisorProposalKind): string => {
    switch (kind) {
      case 'create_followup_task':
        return t('kinds.create_followup_task');
      case 'create_equipment_audit_note':
        return t('kinds.create_equipment_audit_note');
    }
  };

  const categoryLabel = (category: ProjectEquipmentAdvisorIssueCategory): string => {
    switch (category) {
      case 'overdue_checkout':
        return t('categories.overdue_checkout');
      case 'idle_rental_burn':
        return t('categories.idle_rental_burn');
      case 'missing_return_photo':
        return t('categories.missing_return_photo');
      case 'damaged_or_lost_followup':
        return t('categories.damaged_or_lost_followup');
      case 'maintenance_backlog':
        return t('categories.maintenance_backlog');
      case 'unrecorded_rental_expense':
        return t('categories.unrecorded_rental_expense');
    }
  };

  const renderRentalBurnStat = (res: ProjectEquipmentAdvisorResult): string => {
    if (res.stats.rentalBurnRedacted) {
      return t('stats.rentalBurnRestricted');
    }
    if (res.stats.accruedRentalBurnByCurrency.length === 0) {
      return t('stats.rentalBurnZero');
    }
    return res.stats.accruedRentalBurnByCurrency
      .map((row) => f.money(row.accruedAmount, row.currency))
      .join(' · ');
  };

  return (
    <Card
      className="space-y-4 border-border bg-card p-4"
      data-testid="project-equipment-vy-card"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <CoworkerAttribution coworker="gm" />
            <h3 className="text-sm font-semibold text-foreground">{t('title')}</h3>
            {result && (
              <Badge
                variant={result.mode === 'ai' ? 'default' : 'secondary'}
                data-testid="equipment-vy-mode-badge"
              >
                {aiStateLabel(result.aiState)}
              </Badge>
            )}
            {result && (
              <Badge
                variant={verdictBadgeVariant(result.verdict)}
                data-testid="equipment-vy-verdict-badge"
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
                  if (val === 'all' || val === 'selectedCheckout' || val === 'selectedAsset') {
                    handleScopeChange(val);
                  }
                }}
                className="w-52 [&>select]:min-h-11"
                data-testid="equipment-vy-scope-select"
              >
                <NativeSelectOption value="all">{t('scopeAll')}</NativeSelectOption>
                {selectedCheckoutId && (
                  <NativeSelectOption value="selectedCheckout">
                    {t('scopeSelectedCheckout')}
                  </NativeSelectOption>
                )}
                {selectedAssetId && (
                  <NativeSelectOption value="selectedAsset">
                    {t('scopeSelectedAsset')}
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
            data-testid="equipment-vy-advise-btn"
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
        <p className="text-xs text-muted-foreground" data-testid="equipment-vy-idle-hint">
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
          data-testid="equipment-vy-action-notice"
        >
          {actionNotice}
        </div>
      )}

      {result && !advisorMutation.isPending && (
        <ProposalSurface
          as="section"
          proposed={result.mode === 'ai'}
          className="space-y-4"
          data-testid="equipment-vy-surface"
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
              data-testid="equipment-vy-human-approval-notice"
            >
              {t('humanApprovalNotice')}
            </p>

            {result.stats.rentalBurnRedacted && (
              <p
                className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
                data-testid="equipment-vy-rental-redacted-notice"
              >
                {t('rentalBurnRedactedNotice')}
              </p>
            )}

            {result.notice && (
              <p
                className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground"
                data-testid="equipment-vy-fallback-notice"
              >
                {result.notice}
              </p>
            )}

            <div className="space-y-2">
              {result.verifiedCategories.length > 0 && (
                <div className="flex flex-wrap gap-1.5" data-testid="equipment-vy-categories">
                  {result.verifiedCategories.map((cat) => (
                    <Badge key={cat} variant={categoryBadgeVariant(cat)}>
                      {categoryLabel(cat)}
                    </Badge>
                  ))}
                </div>
              )}

              <p className="text-sm text-foreground" data-testid="equipment-vy-summary">
                {result.summary}
              </p>

              <div
                className="grid grid-cols-2 gap-2 sm:grid-cols-4"
                data-testid="equipment-vy-stats"
              >
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.activeOverdue')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.activeOverdueValue', {
                      overdue: String(result.stats.overdueCheckouts),
                      active: String(result.stats.activeCheckouts),
                    })}
                  </div>
                </div>
                <div
                  className="rounded-md border border-border bg-background px-3 py-2"
                  data-testid="equipment-vy-rental-burn-stat"
                >
                  <div className="text-xs text-muted-foreground">
                    {t('stats.accruedRentalBurn')}
                  </div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {renderRentalBurnStat(result)}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">{t('stats.missingPhotos')}</div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.countValue', {
                      count: String(result.stats.missingPhotoCount),
                    })}
                  </div>
                </div>
                <div className="rounded-md border border-border bg-background px-3 py-2">
                  <div className="text-xs text-muted-foreground">
                    {result.stats.unrecordedRentalExpenseCount > 0
                      ? t('stats.unrecordedExpenses')
                      : t('stats.longMaintenance')}
                  </div>
                  <div className="text-sm font-semibold tabular-nums text-foreground">
                    {t('stats.countValue', {
                      count: String(
                        result.stats.unrecordedRentalExpenseCount > 0
                          ? result.stats.unrecordedRentalExpenseCount
                          : result.stats.longMaintenanceAssetCount,
                      ),
                    })}
                  </div>
                </div>
              </div>

              {result.highlights.length > 0 && (
                <ul
                  className="list-disc space-y-1 pl-5 text-xs text-muted-foreground"
                  data-testid="equipment-vy-highlights"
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
              data-testid="equipment-vy-findings"
            >
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('findingsHeading', { count: String(result.findings.length) })}
              </h4>

              {result.findings.length === 0 ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="equipment-vy-findings-empty"
                >
                  {t('findingsEmpty')}
                </p>
              ) : (
                <div className="space-y-2">
                  {result.findings.map((finding) => (
                    <div
                      key={finding.id}
                      className="space-y-1 rounded-md border border-border bg-background p-3"
                      data-testid={`equipment-vy-finding-${finding.id}`}
                    >
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Badge variant={severityBadgeVariant(finding.severity)}>
                          {severityLabel(finding.severity)}
                        </Badge>
                        {finding.checkoutNumber && (
                          <Badge variant="outline">{finding.checkoutNumber}</Badge>
                        )}
                        {finding.assetCode && <Badge variant="outline">{finding.assetCode}</Badge>}
                        <Badge variant={categoryBadgeVariant(finding.category)}>
                          {categoryLabel(finding.category)}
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
              data-testid="equipment-vy-checklist-draft"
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
                  data-testid="equipment-vy-copy-checklist-btn"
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
                data-testid="equipment-vy-checklist-textarea"
              />
              <p className="text-xs text-muted-foreground">{t('checklistNoAutoSendNote')}</p>
            </section>

            <section
              aria-label={t('proposalsRegionLabel')}
              className="space-y-2"
              data-testid="equipment-vy-proposals"
            >
              <h4 className="text-xs font-semibold text-muted-foreground">
                {t('proposalsHeading', { count: String(result.proposals.length) })}
              </h4>

              {!canManage && result.proposals.length > 0 && (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="equipment-vy-member-readonly-hint"
                >
                  {t('memberReadOnlyHint')}
                </p>
              )}

              {canManage && isArchived && result.proposals.length > 0 && (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="equipment-vy-archived-hint"
                >
                  {t('archivedReadOnlyHint')}
                </p>
              )}

              {result.proposals.length === 0 ? (
                <p
                  className="text-xs text-muted-foreground"
                  data-testid="equipment-vy-proposals-empty"
                >
                  {t('proposalsEmpty')}
                </p>
              ) : (
                <div className="space-y-2">
                  {result.proposals.map((proposal) => {
                    const applied = appliedByKey[proposalSignature(proposal)];
                    const isApplied = applied !== undefined;
                    const isThisBusy = applyingProposalId === proposal.id;
                    const appliedBadgeLabel =
                      proposal.kind === 'create_equipment_audit_note'
                        ? t('proposalAppliedNoteBadge')
                        : t('proposalAppliedTaskBadge');
                    const applyBtnLabel =
                      proposal.kind === 'create_equipment_audit_note'
                        ? t('approveCreateNoteBtn')
                        : t('approveCreateTaskBtn');
                    const targetRef = [proposal.checkoutNumber, proposal.assetCode]
                      .filter(Boolean)
                      .join(' / ');
                    return (
                      <div
                        key={proposal.id}
                        className="space-y-2 rounded-md border border-border bg-background p-3"
                        data-testid={`equipment-vy-proposal-${proposal.id}`}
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
                              {proposal.checkoutNumber && (
                                <Badge variant="outline">{proposal.checkoutNumber}</Badge>
                              )}
                              {proposal.assetCode && (
                                <Badge variant="outline">{proposal.assetCode}</Badge>
                              )}
                              {isApplied && (
                                <Badge
                                  variant="success"
                                  data-testid={`equipment-vy-applied-badge-${proposal.id}`}
                                >
                                  {appliedBadgeLabel}
                                </Badge>
                              )}
                            </div>
                            <p className="text-xs text-muted-foreground">{proposal.rationale}</p>
                            <div
                              className="space-y-1 rounded border border-border bg-muted/30 px-2.5 py-2 text-xs"
                              data-testid={`equipment-vy-proposal-payload-${proposal.id}`}
                            >
                              {targetRef.length > 0 && (
                                <p
                                  className="text-muted-foreground"
                                  data-testid={`equipment-vy-proposal-target-${proposal.id}`}
                                >
                                  <span className="font-medium text-foreground">
                                    {t('proposalTargetLabel')}:
                                  </span>{' '}
                                  {targetRef}
                                </p>
                              )}
                              {proposal.description.trim().length > 0 && (
                                <p
                                  className="text-foreground"
                                  data-testid={`equipment-vy-proposal-description-${proposal.id}`}
                                >
                                  <span className="font-medium">
                                    {t('proposalDescriptionLabel')}:
                                  </span>{' '}
                                  {proposal.description}
                                </p>
                              )}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                              {proposal.categories.map((cat) => (
                                <Badge key={cat} variant={categoryBadgeVariant(cat)}>
                                  {categoryLabel(cat)}
                                </Badge>
                              ))}
                            </div>
                            {applied?.taskId && (
                              <div className="pt-1">
                                {onOpenTask ? (
                                  <Button
                                    type="button"
                                    size="sm"
                                    variant="link"
                                    className="h-auto min-h-11 px-0 text-xs"
                                    onClick={() => onOpenTask(applied.taskId!)}
                                    data-testid={`equipment-vy-open-task-${proposal.id}`}
                                  >
                                    {t('openCreatedTaskLink')}
                                  </Button>
                                ) : slug ? (
                                  <a
                                    href={`/${encodeURIComponent(slug)}/projects/${encodeURIComponent(projectId)}?task=${encodeURIComponent(applied.taskId)}`}
                                    className="inline-flex min-h-11 items-center gap-1 text-xs font-medium text-primary underline underline-offset-4 hover:opacity-80"
                                    data-testid={`equipment-vy-open-task-${proposal.id}`}
                                  >
                                    {t('openCreatedTaskLink')}
                                  </a>
                                ) : null}
                              </div>
                            )}
                            {applied?.noteId && slug && (
                              <div className="pt-1">
                                <a
                                  href={`/${encodeURIComponent(slug)}/notes?note=${encodeURIComponent(applied.noteId)}`}
                                  className="inline-flex min-h-11 items-center gap-1 text-xs font-medium text-primary underline underline-offset-4 hover:opacity-80"
                                  data-testid={`equipment-vy-open-note-${proposal.id}`}
                                >
                                  {t('openCreatedNoteLink')}
                                </a>
                              </div>
                            )}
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
                              data-testid={`equipment-vy-apply-btn-${proposal.id}`}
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
