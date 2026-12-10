// SPDX-License-Identifier: AGPL-3.0-only
// Pre-send internal approval workflow card, multi-round timeline, and Vy Readiness Brief (#6347, Slice 9b).
import { useEffect, useId, useMemo, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@ludy/ui/components/card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@ludy/ui/components/dialog';
import { Label } from '@ludy/ui/components/label';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { useFormat } from '../../i18n/provider.tsx';
import { errorMessage } from '../../lib/api.ts';
import {
  SIGN_APPROVAL_MODES,
  SIGN_MAX_APPROVERS,
  useConfigureEnvelopeApprovalMutation,
  useDecideEnvelopeApprovalMutation,
  useGenerateEnvelopeApprovalBriefMutation,
  useReopenEnvelopeApprovalMutation,
  useRequestEnvelopeApprovalMutation,
  useWithdrawEnvelopeApprovalMutation,
  type SignApprovalBriefHighlight,
  type SignApprovalBriefResult,
  type SignApprovalMode,
  type SignApprovalStatus,
  type SignApprovalStepStatus,
  type SignEnvelopeApprovalStateResult,
  type SignEnvelopeDepositRecordContract,
} from '../../lib/sign-api.ts';
import type { SendReadinessIssue, SignEnvelopeStatus, SignInspectStatus } from '../../lib/sign-fields.ts';
import { toast } from '../../lib/toast.ts';
import { AiActionButton } from '../ai-action-button.tsx';
import { CoworkerAttribution, ProposalSurface } from '../proposal-surface.tsx';
import { ErrorText } from '../ui.tsx';
import { formatVndGrouping } from './sign-approval-threshold-card.tsx';
import { memberOptionLabel, type ApprovalOrgMemberOption } from './template-approvers-card.tsx';

export interface EnvelopeApprovalCardProps {
  envelopeId: string;
  envelopeTitle: string;
  envelopeStatus: SignEnvelopeStatus;
  sourceKind: string;
  createdBy: string;
  currentUserId: string | null;
  currentUserRole: string | null | undefined;
  inspectStatus: SignInspectStatus;
  documentCount: number;
  signerCount: number;
  fieldCount: number;
  hasAllSignerSignatures: boolean;
  expiresAt: string | null;
  deposit: SignEnvelopeDepositRecordContract | null;
  readinessIssue: SendReadinessIssue | null;
  members: readonly ApprovalOrgMemberOption[];
  approvalState: SignEnvelopeApprovalStateResult | null | undefined;
  approvalLoading?: boolean | undefined;
  onBeforeRequestApproval?: (() => Promise<void>) | undefined;
  onPendingConfigChange?:
    | ((config: { approvalMode: SignApprovalMode; approvers: Array<{ userId: string; stepOrder: number }> } | null) => void)
    | undefined;
  onApprovalChanged?: (() => Promise<void> | void) | undefined;
  onJumpToPage?: ((docIndex: number, pageNumber: number) => void) | undefined;
  onSendApprovedEnvelope?: (() => void) | undefined;
  sendPending?: boolean | undefined;
  sendDisabledReason?: string | null | undefined;
}

const APPROVAL_STATUS_BADGE_VARIANT: Record<
  SignApprovalStatus,
  'secondary' | 'warning' | 'success' | 'destructive'
> = {
  none: 'secondary',
  pending: 'warning',
  approved: 'success',
  changes_requested: 'destructive',
};

const STEP_STATUS_BADGE_VARIANT: Record<
  SignApprovalStepStatus,
  'outline' | 'secondary' | 'warning' | 'success' | 'destructive'
> = {
  configured: 'outline',
  waiting: 'outline',
  pending: 'warning',
  approved: 'success',
  changes_requested: 'destructive',
  skipped: 'secondary',
  withdrawn: 'secondary',
};

export function buildApprovalChangesPrefill(highlight: Pick<SignApprovalBriefHighlight, 'label' | 'value' | 'quote'>): string {
  const base = `${highlight.label}: ${highlight.value} ("${highlight.quote}")`;
  return base.slice(0, 1000);
}

export function canManageEnvelopeApproval(input: {
  role: string | null | undefined;
  userId: string | null | undefined;
  createdBy: string | null | undefined;
}): boolean {
  if (!input.role) return false;
  if (input.role === 'owner' || input.role === 'admin') return true;
  return input.role === 'member' && Boolean(input.userId && input.createdBy === input.userId);
}

export function resolveApprovalCardExpanded(
  toggleByEnvelope: { envelopeId: string; expanded: boolean } | null,
  envelopeId: string,
  hasApprovalActivity: boolean,
): boolean {
  return toggleByEnvelope?.envelopeId === envelopeId ? toggleByEnvelope.expanded : hasApprovalActivity;
}

export function EnvelopeApprovalCard({
  envelopeId,
  envelopeTitle,
  envelopeStatus,
  sourceKind,
  createdBy,
  currentUserId,
  currentUserRole,
  inspectStatus,
  documentCount,
  signerCount,
  fieldCount,
  hasAllSignerSignatures,
  expiresAt,
  deposit,
  readinessIssue,
  members,
  approvalState,
  approvalLoading = false,
  onBeforeRequestApproval,
  onPendingConfigChange,
  onApprovalChanged,
  onJumpToPage,
  onSendApprovedEnvelope,
  sendPending = false,
  sendDisabledReason,
}: EnvelopeApprovalCardProps) {
  const t = useTranslations('sign.approval');
  const tSign = useTranslations('sign');
  const common = useTranslations('common');
  const locale = useLocale() === 'en' ? 'en' : 'vi';
  const f = useFormat();
  const resolvedSendDisabledReason =
    sendDisabledReason ?? (readinessIssue ? tSign(`sendConfirm.readyHints.${readinessIssue}`) : null);

  const liveRegionId = useId();
  const changesNoteErrorId = useId();

  const approvalStatus: SignApprovalStatus = approvalState?.approvalStatus ?? 'none';
  const approvalMode: SignApprovalMode = approvalState?.approvalMode ?? 'sequential';
  const configuredApprovers = useMemo(
    () => approvalState?.configuredApprovers ?? [],
    [approvalState?.configuredApprovers],
  );
  const currentRoundSteps = useMemo(
    () => approvalState?.currentRoundSteps ?? [],
    [approvalState?.currentRoundSteps],
  );
  const rounds = useMemo(() => approvalState?.rounds ?? [], [approvalState?.rounds]);
  const contentChangedSinceApproval = Boolean(approvalState?.contentChangedSinceApproval);
  const thresholdRequired = Boolean(approvalState?.thresholdRequired);
  const thresholdVnd = approvalState?.thresholdVnd ?? null;
  const contractValueVnd = approvalState?.contractValueVnd ?? null;
  const ownerAdminApproved = Boolean(approvalState?.ownerAdminApproved);

  const isDraft = envelopeStatus === 'draft';
  const canManage = canManageEnvelopeApproval({
    role: currentUserRole,
    userId: currentUserId,
    createdBy,
  });
  const canConfigure =
    isDraft && canManage && (approvalStatus === 'none' || approvalStatus === 'changes_requested');

  const myPendingStep = useMemo(() => {
    if (!isDraft || approvalStatus !== 'pending' || !currentUserId || currentUserRole === 'viewer') return null;
    if (approvalState?.approvalRequestedBy && approvalState.approvalRequestedBy === currentUserId) {
      return null;
    }
    return (
      currentRoundSteps.find((s) => s.approverUserId === currentUserId && s.status === 'pending') ?? null
    );
  }, [isDraft, approvalStatus, currentUserId, currentUserRole, approvalState?.approvalRequestedBy, currentRoundSteps]);

  const canDecide = Boolean(myPendingStep);
  const hasApprovalActivity =
    configuredApprovers.length > 0 ||
    approvalStatus !== 'none' ||
    rounds.length > 0 ||
    canDecide ||
    thresholdRequired;

  const [toggleByEnvelope, setToggleByEnvelope] = useState<{ envelopeId: string; expanded: boolean } | null>(null);
  const expanded = resolveApprovalCardExpanded(toggleByEnvelope, envelopeId, hasApprovalActivity);
  const setExpanded = (next: boolean) => {
    setToggleByEnvelope({ envelopeId, expanded: next });
  };

  const assignableMembers = useMemo(
    () =>
      members.filter(
        (m) =>
          (m.role === 'owner' || m.role === 'admin' || m.role === 'member') &&
          m.userId !== currentUserId &&
          (sourceKind !== 'hr_contract' || m.role === 'owner' || m.role === 'admin'),
      ),
    [members, currentUserId, sourceKind],
  );

  const memberLabelById = useMemo(
    () => new Map(members.map((m) => [m.userId, memberOptionLabel(m)])),
    [members],
  );

  const [draftMode, setDraftMode] = useState<SignApprovalMode>(approvalMode);
  const [draftApprovers, setDraftApprovers] = useState<Array<{ userId: string; label: string }>>([]);
  const [configDirty, setConfigDirty] = useState(false);
  const [selectedUserId, setSelectedUserId] = useState('');

  const [approveDialogOpen, setApproveDialogOpen] = useState(false);
  const [approveNote, setApproveNote] = useState('');
  const [changesDialogOpen, setChangesDialogOpen] = useState(false);
  const [changesNote, setChangesNote] = useState('');
  const [changesValidationError, setChangesValidationError] = useState<string | null>(null);

  const [briefResult, setBriefResult] = useState<SignApprovalBriefResult | null>(null);
  const [liveStatusText, setLiveStatusText] = useState('');

  useEffect(() => {
    setConfigDirty(false);
    setBriefResult(null);
    setLiveStatusText('');
    setApproveDialogOpen(false);
    setChangesDialogOpen(false);
    setApproveNote('');
    setChangesNote('');
    setChangesValidationError(null);
  }, [envelopeId]);

  useEffect(() => {
    if (configDirty) return;
    setDraftMode(approvalMode);
    const baseList =
      configuredApprovers.length > 0
        ? configuredApprovers
        : currentRoundSteps.length > 0
          ? currentRoundSteps
          : [];
    setDraftApprovers(
      [...baseList]
        .sort((a, b) => a.stepOrder - b.stepOrder)
        .map((s) => ({ userId: s.approverUserId, label: s.approverName })),
    );
  }, [approvalMode, configuredApprovers, currentRoundSteps, configDirty]);

  const availableMembers = useMemo(() => {
    const used = new Set(draftApprovers.map((a) => a.userId));
    return assignableMembers.filter((m) => !used.has(m.userId));
  }, [assignableMembers, draftApprovers]);

  useEffect(() => {
    if (selectedUserId && availableMembers.some((m) => m.userId === selectedUserId)) return;
    setSelectedUserId(availableMembers[0]?.userId ?? '');
  }, [availableMembers, selectedUserId]);

  useEffect(() => {
    if (!onPendingConfigChange) return;
    if (!configDirty) {
      onPendingConfigChange(null);
      return;
    }
    onPendingConfigChange({
      approvalMode: draftMode,
      approvers: draftApprovers.map((a, idx) => ({ userId: a.userId, stepOrder: idx + 1 })),
    });
  }, [configDirty, draftApprovers, draftMode, onPendingConfigChange]);

  const configureMutation = useConfigureEnvelopeApprovalMutation();
  const requestMutation = useRequestEnvelopeApprovalMutation();
  const decideMutation = useDecideEnvelopeApprovalMutation();
  const withdrawMutation = useWithdrawEnvelopeApprovalMutation();
  const reopenMutation = useReopenEnvelopeApprovalMutation();
  const briefMutation = useGenerateEnvelopeApprovalBriefMutation();

  const anyMutating =
    configureMutation.isPending ||
    requestMutation.isPending ||
    decideMutation.isPending ||
    withdrawMutation.isPending ||
    reopenMutation.isPending;

  const hasSelfApproverInDraft = Boolean(
    currentUserId && draftApprovers.some((a) => a.userId === currentUserId),
  );

  const handleAddApprover = () => {
    if (!canConfigure || !selectedUserId || draftApprovers.length >= SIGN_MAX_APPROVERS) return;
    const member = assignableMembers.find((m) => m.userId === selectedUserId);
    const label = member ? memberOptionLabel(member) : selectedUserId;
    setDraftApprovers((prev) => [...prev, { userId: selectedUserId, label }]);
    setConfigDirty(true);
  };

  const handleRemoveApprover = (index: number) => {
    if (!canConfigure) return;
    setDraftApprovers((prev) => prev.filter((_, i) => i !== index));
    setConfigDirty(true);
  };

  const handleMoveApprover = (index: number, delta: -1 | 1) => {
    if (!canConfigure) return;
    const target = index + delta;
    if (target < 0 || target >= draftApprovers.length) return;
    setDraftApprovers((prev) => {
      const next = [...prev];
      const current = next[index]!;
      next[index] = next[target]!;
      next[target] = current;
      return next;
    });
    setConfigDirty(true);
  };

  const handleSaveConfig = async () => {
    try {
      await configureMutation.mutateAsync({
        envelopeId,
        approvalMode: draftMode,
        approvers: draftApprovers.map((a, idx) => ({ userId: a.userId, stepOrder: idx + 1 })),
      });
      setConfigDirty(false);
      toast(t('toasts.configured'));
      setLiveStatusText(t('toasts.configured'));
      await onApprovalChanged?.();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const handleRequestApproval = async () => {
    try {
      await onBeforeRequestApproval?.();
      await requestMutation.mutateAsync({
        envelopeId,
        approvalMode: draftMode,
        ...(draftApprovers.length > 0
          ? {
              approvers: draftApprovers.map((a, idx) => ({
                userId: a.userId,
                stepOrder: idx + 1,
              })),
            }
          : {}),
      });
      setConfigDirty(false);
      toast(t('toasts.requested'));
      setLiveStatusText(t('toasts.requested'));
      await onApprovalChanged?.();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const handleWithdraw = async () => {
    try {
      await withdrawMutation.mutateAsync({ envelopeId });
      toast(t('toasts.withdrawn'));
      setLiveStatusText(t('toasts.withdrawn'));
      await onApprovalChanged?.();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const handleReopen = async () => {
    try {
      await reopenMutation.mutateAsync({ envelopeId });
      toast(t('toasts.reopened'));
      setLiveStatusText(t('toasts.reopened'));
      await onApprovalChanged?.();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const handleConfirmApprove = async () => {
    if (!myPendingStep) return;
    try {
      const trimmed = approveNote.trim();
      await decideMutation.mutateAsync({
        envelopeId,
        decision: 'approve',
        ...(trimmed ? { note: trimmed } : {}),
        ...(approvalState?.approvalRound ? { expectedRound: approvalState.approvalRound } : {}),
        stepId: myPendingStep.id,
      });
      setApproveDialogOpen(false);
      setApproveNote('');
      toast(t('toasts.approved'));
      setLiveStatusText(t('toasts.approved'));
      await onApprovalChanged?.();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const handleConfirmRequestChanges = async () => {
    if (!myPendingStep) return;
    const trimmed = changesNote.trim();
    if (trimmed.length === 0) {
      setChangesValidationError(t('dialogs.changesNoteRequired'));
      return;
    }
    if (trimmed.length > 1000) {
      setChangesValidationError(t('dialogs.changesNoteTooLong'));
      return;
    }
    setChangesValidationError(null);
    try {
      await decideMutation.mutateAsync({
        envelopeId,
        decision: 'request_changes',
        note: trimmed,
        ...(approvalState?.approvalRound ? { expectedRound: approvalState.approvalRound } : {}),
        stepId: myPendingStep.id,
      });
      setChangesDialogOpen(false);
      setChangesNote('');
      toast(t('toasts.changesRequested'));
      setLiveStatusText(t('toasts.changesRequested'));
      await onApprovalChanged?.();
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const handleRunVyBrief = async () => {
    try {
      const res = await briefMutation.mutateAsync({
        envelopeId,
        language: locale,
      });
      setBriefResult(res);
      setLiveStatusText(
        res.aiStatus === 'used' ? t('vyBrief.loadedLive') : t(`vyBrief.statuses.${res.aiStatus}`),
      );
    } catch (err) {
      toast(errorMessage(err), 'error');
    }
  };

  const handlePrefillHighlight = (highlight: SignApprovalBriefHighlight) => {
    setChangesNote(buildApprovalChangesPrefill(highlight));
    setChangesValidationError(null);
    setChangesDialogOpen(true);
  };

  // Collapsed summary bar (OPC default when no approval activity, or user-collapsed view).
  if (!expanded) {
    if (!hasApprovalActivity && (!isDraft || !canManage)) return null;
    return (
      <div
        className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-card px-3 py-2 text-xs"
        data-testid="sign-approval-collapsed-bar"
      >
        <div className="space-y-0.5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-foreground">
              {hasApprovalActivity ? t('title') : t('collapsedTitle')}
            </span>
            {hasApprovalActivity ? (
              <Badge
                variant={APPROVAL_STATUS_BADGE_VARIANT[approvalStatus]}
                data-testid="sign-approval-collapsed-status-badge"
              >
                {t(`statuses.${approvalStatus}`)}
              </Badge>
            ) : null}
            {approvalState?.approvalRound ? (
              <Badge variant="outline">
                {t('roundLabel', { round: String(approvalState.approvalRound) })}
              </Badge>
            ) : null}
          </div>
          <p className="text-muted-foreground">
            {hasApprovalActivity ? t('description') : t('collapsedHint')}
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="min-h-11 shrink-0"
          onClick={() => setExpanded(true)}
          data-testid="sign-approval-configure-open-btn"
        >
          {hasApprovalActivity ? t('expandButton') : t('configureOpenButton')}
        </Button>
      </div>
    );
  }

  return (
    <Card className="min-w-0" data-testid="sign-approval-card">
      <CardHeader className="space-y-2 pb-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle className="text-base">{t('title')}</CardTitle>
            <Badge
              variant={APPROVAL_STATUS_BADGE_VARIANT[approvalStatus]}
              data-testid="sign-approval-status-badge"
            >
              {t(`statuses.${approvalStatus}`)}
            </Badge>
            {approvalState?.approvalRound ? (
              <Badge variant="outline" data-testid="sign-approval-round-badge">
                {t('roundLabel', { round: String(approvalState.approvalRound) })}
              </Badge>
            ) : null}
          </div>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-11"
            onClick={() => setExpanded(false)}
            data-testid="sign-approval-collapse-btn"
          >
            {t('collapseButton')}
          </Button>
        </div>
        <CardDescription className="text-xs">{t('description')}</CardDescription>
        <div id={liveRegionId} aria-live="polite" className="sr-only" data-testid="sign-approval-live-region">
          {liveStatusText}
        </div>
      </CardHeader>

      <CardContent className="space-y-4 text-xs">
        {approvalLoading ? <p className="text-muted-foreground">{t('loading')}</p> : null}

        {contentChangedSinceApproval && approvalStatus === 'approved' ? (
          <Alert variant="destructive" role="alert" data-testid="sign-approval-stale-alert">
            <AlertTitle>{t('staleAlertTitle')}</AlertTitle>
            <AlertDescription>{t('staleAlertBody')}</AlertDescription>
          </Alert>
        ) : null}

        {thresholdRequired && thresholdVnd && contractValueVnd ? (
          <Alert
            variant={ownerAdminApproved && !contentChangedSinceApproval ? 'default' : 'destructive'}
            role={ownerAdminApproved && !contentChangedSinceApproval ? 'status' : 'alert'}
            data-testid={
              ownerAdminApproved && !contentChangedSinceApproval
                ? 'sign-approval-threshold-satisfied-alert'
                : 'sign-approval-threshold-required-alert'
            }
          >
            <AlertTitle>
              {ownerAdminApproved && !contentChangedSinceApproval
                ? t('threshold.satisfiedTitle')
                : t('threshold.requiredTitle')}
            </AlertTitle>
            <AlertDescription className="text-xs">
              {ownerAdminApproved && !contentChangedSinceApproval
                ? t('threshold.satisfiedBody', {
                    contractValue: formatVndGrouping(contractValueVnd, locale),
                    threshold: formatVndGrouping(thresholdVnd, locale),
                  })
                : t('threshold.requiredBody', {
                    contractValue: formatVndGrouping(contractValueVnd, locale),
                    threshold: formatVndGrouping(thresholdVnd, locale),
                  })}
            </AlertDescription>
          </Alert>
        ) : null}

        {canDecide && myPendingStep ? (
          <div
            className="flex flex-col gap-3 rounded-lg border border-warning/40 bg-warning/10 p-3 sm:flex-row sm:items-center sm:justify-between"
            data-testid="sign-approval-decision-bar"
          >
            <div className="space-y-0.5">
              <p className="font-semibold text-foreground">{t('yourTurnTitle')}</p>
              <p className="text-muted-foreground">
                {t('yourTurnHint', {
                  step: String(myPendingStep.stepOrder),
                  mode: t(`modes.${approvalMode}`),
                })}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                className="min-h-11"
                disabled={anyMutating}
                onClick={() => {
                  setApproveNote('');
                  setApproveDialogOpen(true);
                }}
                data-testid="sign-approval-approve-btn"
              >
                {t('actions.approve')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                disabled={anyMutating}
                onClick={() => {
                  setChangesValidationError(null);
                  setChangesDialogOpen(true);
                }}
                data-testid="sign-approval-request-changes-btn"
              >
                {t('actions.requestChanges')}
              </Button>
            </div>
          </div>
        ) : null}

        {/* Deterministic Readiness Facts + Vy Pre-send Readiness Brief */}
        <div
          className="space-y-3 rounded-lg border border-border bg-muted/15 p-3"
          data-testid="sign-approval-deterministic-facts"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="font-semibold text-foreground">{t('brief.title')}</p>
              <p className="text-muted-foreground">{t('brief.subtitle')}</p>
            </div>
            <AiActionButton
              aiModule="sign"
              type="button"
              variant="secondary"
              size="sm"
              className="max-md:min-h-11 min-h-11"
              loading={briefMutation.isPending}
              disabled={briefMutation.isPending}
              onClick={() => void handleRunVyBrief()}
              data-testid="sign-approval-vy-brief-btn"
            >
              {briefMutation.isPending ? t('vyBrief.loadingButton') : t('vyBrief.triggerButton')}
            </AiActionButton>
          </div>

          <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3">
            <div className="min-w-0 rounded-md border border-border bg-card p-2">
              <dt className="text-subtle-foreground">{t('brief.facts.documents')}</dt>
              <dd className="mt-0.5 font-medium text-foreground">
                {t('brief.facts.documentsValue', {
                  count: String(briefResult?.documentCount ?? documentCount),
                  inspect: t(`brief.facts.inspect.${inspectStatus}`),
                })}
              </dd>
            </div>
            <div className="min-w-0 rounded-md border border-border bg-card p-2">
              <dt className="text-subtle-foreground">{t('brief.facts.signers')}</dt>
              <dd className="mt-0.5 font-medium text-foreground">
                {t('brief.facts.signersValue', {
                  signers: String(briefResult?.signerCount ?? signerCount),
                  fields: String(briefResult?.fieldCount ?? fieldCount),
                  covered: hasAllSignerSignatures
                    ? t('brief.facts.fieldsCovered')
                    : t('brief.facts.fieldsMissing'),
                })}
              </dd>
            </div>
            <div className="min-w-0 rounded-md border border-border bg-card p-2">
              <dt className="text-subtle-foreground">{t('brief.facts.expiry')}</dt>
              <dd className="mt-0.5 font-medium text-foreground">
                {expiresAt ? f.dateTime(expiresAt) : t('brief.facts.noExpiry')}
              </dd>
            </div>
            <div className="min-w-0 rounded-md border border-border bg-card p-2">
              <dt className="text-subtle-foreground">{t('brief.facts.deposit')}</dt>
              <dd className="mt-0.5 font-medium text-foreground">
                {deposit
                  ? deposit.amountMode === 'formula'
                    ? t('brief.facts.depositFormula', { percent: String(deposit.depositPercent ?? 0) })
                    : f.money(deposit.amount ?? '0', deposit.currency)
                  : t('brief.facts.noDeposit')}
              </dd>
            </div>
            <div className="min-w-0 rounded-md border border-border bg-card p-2">
              <dt className="text-subtle-foreground">{t('brief.facts.sourceScope')}</dt>
              <dd className="mt-0.5 font-mono text-foreground [overflow-wrap:anywhere]">
                {briefResult?.sourceKind ?? sourceKind}
              </dd>
            </div>
            <div className="min-w-0 rounded-md border border-border bg-card p-2">
              <dt className="text-subtle-foreground">{t('brief.facts.envelopeTitle')}</dt>
              <dd className="mt-0.5 truncate font-medium text-foreground">
                {briefResult?.title ?? envelopeTitle}
              </dd>
            </div>
          </dl>

          {briefResult?.deterministicChecks.length ? (
            <ul className="flex flex-wrap gap-1.5" data-testid="sign-approval-deterministic-checks">
              {briefResult.deterministicChecks.map((check) => (
                <li key={check.kind}>
                  <Badge variant={check.ok ? 'success' : 'warning'}>{check.label}</Badge>
                </li>
              ))}
            </ul>
          ) : null}

          {briefResult && briefResult.aiStatus !== 'used' ? (
            <Alert data-testid="sign-approval-vy-status-notice">
              <AlertDescription>{t(`vyBrief.statuses.${briefResult.aiStatus}`)}</AlertDescription>
            </Alert>
          ) : null}

          {briefResult?.warning ? (
            <Alert data-testid="sign-approval-vy-warning-notice">
              <AlertDescription>{briefResult.warning}</AlertDescription>
            </Alert>
          ) : null}

          {briefResult && (briefResult.aiSummary || briefResult.aiHighlights.length > 0) ? (
            <ProposalSurface proposed={briefResult.proposedByAi} className="space-y-2.5 p-3" data-testid="sign-approval-vy-brief-panel">
              <CoworkerAttribution
                coworker="gm"
                badgeLabel={t('vyBrief.proposedBadge')}
                source={t('vyBrief.advisoryHint')}
              />
              {briefResult.aiSummary ? (
                <p className="text-sm leading-relaxed text-foreground" data-testid="sign-approval-vy-summary">
                  {briefResult.aiSummary}
                </p>
              ) : null}
              {briefResult.aiHighlights.length > 0 ? (
                <ul className="space-y-2" data-testid="sign-approval-vy-highlights">
                  {briefResult.aiHighlights.map((highlight, idx) => (
                    <li
                      key={`${highlight.docIndex}-${highlight.pageNumber}-${idx}`}
                      className="space-y-1.5 rounded-md border border-border bg-card p-2.5"
                      data-testid={`sign-approval-vy-highlight-${idx}`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <span className="font-semibold text-foreground">{highlight.label}</span>
                        <Badge variant="outline">{highlight.value}</Badge>
                      </div>
                      <blockquote className="border-l-2 border-primary/50 pl-2 italic text-muted-foreground [overflow-wrap:anywhere]">
                        &ldquo;{highlight.quote}&rdquo;
                      </blockquote>
                      <div className="flex flex-wrap items-center gap-2 pt-1">
                        {onJumpToPage ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11"
                            onClick={() => onJumpToPage(highlight.docIndex, highlight.pageNumber)}
                            data-testid={`sign-approval-vy-jump-${idx}`}
                          >
                            {t('vyBrief.jumpPageButton', {
                              doc: String(highlight.docIndex),
                              page: String(highlight.pageNumber),
                            })}
                          </Button>
                        ) : null}
                        {canDecide ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11"
                            onClick={() => handlePrefillHighlight(highlight)}
                            data-testid={`sign-approval-prefill-note-${idx}`}
                          >
                            {t('vyBrief.prefillChangesButton')}
                          </Button>
                        ) : null}
                      </div>
                    </li>
                  ))}
                </ul>
              ) : null}
            </ProposalSurface>
          ) : null}
        </div>

        {/* Approvers configuration & creator actions */}
        {canConfigure ? (
          <div className="space-y-3 rounded-lg border border-border p-3" data-testid="sign-approval-config-section">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="min-w-0 space-y-1">
                <Label htmlFor="sign-env-approval-mode">{t('config.modeLabel')}</Label>
                <NativeSelect
                  id="sign-env-approval-mode"
                  disabled={anyMutating}
                  className="min-h-11 w-full [&_select]:min-h-11"
                  value={draftMode}
                  onChange={(e) => {
                    setDraftMode(e.target.value as SignApprovalMode);
                    setConfigDirty(true);
                  }}
                  data-testid="sign-approval-mode-select"
                >
                  {SIGN_APPROVAL_MODES.map((m) => (
                    <NativeSelectOption key={m} value={m}>
                      {t(`modes.${m}`)}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <div className="min-w-0 space-y-1">
                <Label htmlFor="sign-env-approver-select">{t('config.addLabel')}</Label>
                <div className="flex min-w-0 items-center gap-2">
                  <NativeSelect
                    id="sign-env-approver-select"
                    disabled={anyMutating || availableMembers.length === 0 || draftApprovers.length >= SIGN_MAX_APPROVERS}
                    className="min-h-11 min-w-0 flex-1 [&_select]:min-h-11 [&_select]:w-full [&_select]:min-w-0"
                    value={selectedUserId}
                    onChange={(e) => setSelectedUserId(e.target.value)}
                    data-testid="sign-approval-member-select"
                  >
                    {availableMembers.length === 0 ? (
                      <NativeSelectOption value="">{t('config.noMoreMembers')}</NativeSelectOption>
                    ) : (
                      availableMembers.map((m) => (
                        <NativeSelectOption key={m.userId} value={m.userId}>
                          {memberOptionLabel(m)}
                        </NativeSelectOption>
                      ))
                    )}
                  </NativeSelect>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 shrink-0"
                    disabled={anyMutating || !selectedUserId || draftApprovers.length >= SIGN_MAX_APPROVERS}
                    onClick={handleAddApprover}
                    data-testid="sign-approval-add-btn"
                  >
                    {t('config.addButton')}
                  </Button>
                </div>
              </div>
            </div>

            {hasSelfApproverInDraft ? (
              <ErrorText>{t('config.selfApproverError')}</ErrorText>
            ) : null}

            {draftApprovers.length === 0 ? (
              <p className="text-muted-foreground">{t('config.emptyHint')}</p>
            ) : (
              <ul className="space-y-2" data-testid="sign-approval-configured-list">
                {draftApprovers.map((item, idx) => (
                  <li
                    key={item.userId}
                    className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 p-2"
                    data-testid={`sign-approval-configured-row-${idx}`}
                  >
                    <div className="flex min-w-0 flex-1 items-center gap-2">
                      <Badge variant="outline">#{idx + 1}</Badge>
                      <span className="min-w-0 flex-1 font-medium text-foreground [overflow-wrap:anywhere]">
                        {memberLabelById.get(item.userId) ?? item.label}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {draftMode === 'sequential' ? (
                        <>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="min-h-11"
                            disabled={anyMutating || idx === 0}
                            onClick={() => handleMoveApprover(idx, -1)}
                            data-testid={`sign-approval-move-up-${idx}`}
                          >
                            {t('config.moveUp')}
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            className="min-h-11"
                            disabled={anyMutating || idx === draftApprovers.length - 1}
                            onClick={() => handleMoveApprover(idx, 1)}
                            data-testid={`sign-approval-move-down-${idx}`}
                          >
                            {t('config.moveDown')}
                          </Button>
                        </>
                      ) : null}
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        className="min-h-11 text-destructive hover:text-destructive"
                        disabled={anyMutating}
                        onClick={() => handleRemoveApprover(idx)}
                        data-testid={`sign-approval-remove-${idx}`}
                      >
                        {t('config.remove')}
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}

            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                loading={configureMutation.isPending}
                disabled={anyMutating || !configDirty}
                onClick={() => void handleSaveConfig()}
                data-testid="sign-approval-save-config-btn"
              >
                {t('actions.saveConfig')}
              </Button>
              <Button
                type="button"
                size="sm"
                className="min-h-11"
                loading={requestMutation.isPending}
                disabled={
                  anyMutating ||
                  draftApprovers.length === 0 ||
                  hasSelfApproverInDraft ||
                  readinessIssue !== null
                }
                onClick={() => void handleRequestApproval()}
                data-testid="sign-approval-request-btn"
              >
                {approvalStatus === 'changes_requested'
                  ? t('actions.resubmitForApproval')
                  : t('actions.submitForApproval')}
              </Button>
            </div>
          </div>
        ) : null}

        {isDraft && canManage && approvalStatus === 'pending' ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 p-2.5">
            <span className="text-muted-foreground">{t('pendingLockedHint')}</span>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11"
              loading={withdrawMutation.isPending}
              disabled={anyMutating}
              onClick={() => void handleWithdraw()}
              data-testid="sign-approval-withdraw-btn"
            >
              {t('actions.withdraw')}
            </Button>
          </div>
        ) : null}

        {isDraft && canManage && approvalStatus === 'approved' ? (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 p-2.5">
            <div className="space-y-0.5">
              <span className="block text-muted-foreground">
                {contentChangedSinceApproval ? t('staleAlertBody') : t('approvedReadyHint')}
              </span>
              {!contentChangedSinceApproval && resolvedSendDisabledReason ? (
                <p className="text-warning" data-testid="sign-approval-send-disabled-reason">
                  {resolvedSendDisabledReason}
                </p>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11"
                loading={reopenMutation.isPending}
                disabled={anyMutating || sendPending}
                onClick={() => void handleReopen()}
                data-testid="sign-approval-reopen-btn"
              >
                {t('actions.reopen')}
              </Button>
              {!contentChangedSinceApproval && onSendApprovedEnvelope ? (
                <Button
                  type="button"
                  size="sm"
                  className="min-h-11"
                  loading={sendPending}
                  disabled={anyMutating || Boolean(sendPending) || Boolean(resolvedSendDisabledReason)}
                  {...(resolvedSendDisabledReason ? { title: resolvedSendDisabledReason } : {})}
                  onClick={onSendApprovedEnvelope}
                  data-testid="sign-approval-send-now-btn"
                >
                  {t('actions.sendNow')}
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Multi-round History Timeline */}
        {rounds.length > 0 ? (
          <div className="space-y-2 border-t border-border pt-3" data-testid="sign-approval-timeline">
            <p className="font-semibold text-foreground">{t('timeline.heading')}</p>
            <div className="space-y-2.5">
              {[...rounds]
                .sort((a, b) => b.round - a.round)
                .map((roundBlock) => (
                  <div
                    key={roundBlock.round}
                    className="space-y-2 rounded-md border border-border bg-card p-2.5"
                    data-testid={`sign-approval-round-${roundBlock.round}`}
                  >
                    <p className="font-medium text-foreground">
                      {t('roundLabel', { round: String(roundBlock.round) })}
                    </p>
                    <ul className="space-y-1.5">
                      {roundBlock.steps.map((step) => (
                        <li
                          key={step.id}
                          className="min-w-0 space-y-1 rounded border border-border bg-muted/15 p-2"
                          data-testid={`sign-approval-step-${roundBlock.round}-${step.stepOrder}`}
                        >
                          <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                            <span className="min-w-0 max-w-full font-medium text-foreground [overflow-wrap:anywhere]">
                              #{step.stepOrder} {step.approverName}
                            </span>
                            <Badge variant={STEP_STATUS_BADGE_VARIANT[step.status]}>
                              {t(`stepStatuses.${step.status}`)}
                            </Badge>
                          </div>
                          {step.decisionNote ? (
                            <p className="whitespace-pre-wrap break-words text-foreground">
                              {step.decisionNote}
                            </p>
                          ) : null}
                          {step.decidedAt ? (
                            <p className="text-xs text-subtle-foreground tabular-nums [overflow-wrap:anywhere]">
                              {t('timeline.decidedMeta', {
                                name: step.decidedByName ?? step.approverName,
                                time: f.dateTime(step.decidedAt),
                              })}
                            </p>
                          ) : null}
                        </li>
                      ))}
                    </ul>
                  </div>
                ))}
            </div>
          </div>
        ) : null}
      </CardContent>

      {/* Approve confirmation dialog (optional note) */}
      <Dialog open={approveDialogOpen} onOpenChange={setApproveDialogOpen}>
        <DialogContent className="sm:max-w-md" closeLabel={common('close')} data-testid="sign-approval-approve-dialog">
          <DialogHeader>
            <DialogTitle>{t('dialogs.approveTitle')}</DialogTitle>
            <DialogDescription>{t('dialogs.approveDescription', { title: envelopeTitle })}</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="sign-approval-approve-note">{t('dialogs.approveNoteLabel')}</Label>
            <Textarea
              id="sign-approval-approve-note"
              rows={3}
              maxLength={1000}
              placeholder={t('dialogs.approveNotePlaceholder')}
              value={approveNote}
              onChange={(e) => setApproveNote(e.target.value)}
              data-testid="sign-approval-approve-note-input"
            />
          </div>
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setApproveDialogOpen(false)}
            >
              {common('cancel')}
            </Button>
            <Button
              type="button"
              className="min-h-11"
              loading={decideMutation.isPending}
              onClick={() => void handleConfirmApprove()}
              data-testid="sign-approval-approve-confirm-btn"
            >
              {t('actions.approve')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Request changes dialog (required 1..1000 char note) */}
      <Dialog
        open={changesDialogOpen}
        onOpenChange={(open) => {
          setChangesDialogOpen(open);
          if (!open) setChangesValidationError(null);
        }}
      >
        <DialogContent className="sm:max-w-md" closeLabel={common('close')} data-testid="sign-approval-changes-dialog">
          <DialogHeader>
            <DialogTitle>{t('dialogs.changesTitle')}</DialogTitle>
            <DialogDescription>{t('dialogs.changesDescription', { title: envelopeTitle })}</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="sign-approval-changes-note">{t('dialogs.changesNoteLabel')}</Label>
            <Textarea
              id="sign-approval-changes-note"
              rows={4}
              maxLength={1000}
              required
              placeholder={t('dialogs.changesNotePlaceholder')}
              value={changesNote}
              aria-invalid={changesValidationError ? 'true' : undefined}
              aria-describedby={changesValidationError ? changesNoteErrorId : undefined}
              onChange={(e) => {
                setChangesNote(e.target.value);
                if (changesValidationError && e.target.value.trim().length > 0) {
                  setChangesValidationError(null);
                }
              }}
              data-testid="sign-approval-changes-note-input"
            />
            {changesValidationError ? (
              <div id={changesNoteErrorId} role="alert" data-testid="sign-approval-changes-note-error">
                <ErrorText>{changesValidationError}</ErrorText>
              </div>
            ) : null}
          </div>
          <DialogFooter className="gap-2">
            <Button
              type="button"
              variant="outline"
              className="min-h-11"
              onClick={() => setChangesDialogOpen(false)}
            >
              {common('cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              className="min-h-11"
              loading={decideMutation.isPending}
              onClick={() => void handleConfirmRequestChanges()}
              data-testid="sign-approval-changes-confirm-btn"
            >
              {t('actions.requestChanges')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Card>
  );
}
