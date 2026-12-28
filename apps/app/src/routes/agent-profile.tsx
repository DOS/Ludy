// SPDX-License-Identifier: AGPL-3.0-only
// AI Coworker 6-Section Employee Profile & Company Playbooks/SOP (/$slug/agents/$agentKey, #13441, Refs #13379).
// Product invariant (DESIGN.md 1.1 & Owner 2026-12-27): no domain coworker chat drawer ("Hỏi Ly"/"Hỏi Uy"/"Hỏi Dy").
// CTAs open Vy Workspace ("Mở trong Vy") or Ludy Chat ("Mở trong Chat"). Works 100% with AI off.
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link, useParams } from '@tanstack/react-router';
import { useEffect, useId, useMemo, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  AGENT_PLAYBOOK_INSTRUCTIONS_MAX,
  AGENT_PLAYBOOK_TITLE_MAX,
  isKnownModule,
  type AgentProfile,
  type AgentProfileActivityCategory,
  type AgentProfilePendingProposal,
  type CoworkerKey,
} from '@ludy/kernel-contract';
import { Alert, AlertDescription, AlertTitle } from '@ludy/ui/components/alert';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Input } from '@ludy/ui/components/input';
import { Label } from '@ludy/ui/components/label';
import { StatCard, StatStrip } from '@ludy/ui/components/stat-card';
import { Textarea } from '@ludy/ui/components/textarea';
import { cn } from '@ludy/ui/lib/utils';
import { StepUpPrompt } from '../components/two-factor.tsx';
import { Empty, ErrorText, ListSkeleton, LoadError, PageCanvas, PageHeader } from '../components/ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { budgetUsage } from '../lib/agents.ts';
import {
  COWORKER_GUARDRAIL_KEYS,
  COWORKER_PLAYBOOK_PRESETS,
  normalizeAgentKey,
  type PlaybookPreset,
} from '../lib/agent-playbook-presets.ts';
import { errorMessage, isStepUpRequired, orpc, queryClient } from '../lib/api.ts';
import { REVERSAL_KIND } from '../lib/reversal.ts';
import { bulkExclusion } from '../lib/review.ts';

type ActivityFilter = 'all' | AgentProfileActivityCategory;

const ACTIVITY_FILTERS: readonly ActivityFilter[] = ['all', 'step', 'proposal', 'run', 'playbook'];

function statusBadgeVariant(status: AgentProfile['liveStatus']): 'success' | 'warning' | 'destructive' | 'outline' {
  switch (status) {
    case 'active':
      return 'success';
    case 'waiting_approval':
      return 'warning';
    case 'paused':
      return 'destructive';
    case 'not_hired':
      return 'outline';
  }
}

function activityStatusVariant(status: string): 'success' | 'warning' | 'destructive' | 'secondary' | 'outline' {
  if (status === 'completed' || status === 'succeeded' || status === 'executed' || status === 'approved') return 'success';
  if (status === 'failed' || status === 'rejected' || status === 'cancelled' || status === 'expired') return 'destructive';
  if (status === 'pending' || status === 'running' || status === 'waiting' || status === 'needs_attention') return 'warning';
  return 'secondary';
}

const METER_TONE = { ok: 'text-muted-foreground', warn: 'text-warning', stop: 'text-destructive' } as const;
const METER_BAR = { ok: 'bg-primary', warn: 'bg-warning', stop: 'bg-destructive' } as const;

function ProfileAiMeter({ meter }: { meter: AgentProfile['meter'] }) {
  const t = useTranslations('aiMeter');
  const f = useFormat();
  if (!meter.aiOn) {
    return (
      <p className="text-xs text-muted-foreground" data-testid="ai-meter" data-state="off">
        {t('off')}
      </p>
    );
  }
  if (meter.state === 'none' || meter.percent === null) return null;
  const state = meter.state;
  return (
    <div className="space-y-1" data-testid="ai-meter" data-state={state}>
      <div
        className="h-1.5 w-full max-w-xs overflow-hidden rounded-full bg-muted"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={meter.percent}
        aria-label={t(state, { percent: String(meter.percent) })}
      >
        <div className={cn('h-full', METER_BAR[state])} style={{ width: `${meter.percent}%` }} />
      </div>
      <p className={cn('text-xs', METER_TONE[state])}>
        {t(state, { percent: String(meter.percent) })}
        {state !== 'ok' ? <span className="text-subtle-foreground"> {t('resets', { date: f.date(meter.resetAt) })}</span> : null}
      </p>
    </div>
  );
}

function canQuickApprove(p: AgentProfilePendingProposal): boolean {
  if (!p.canApprove || p.singleApprovalOnly || p.signatureStatus === 'unverified') return false;
  // Financial postings and cost-object allocations carry amounts/account lines not rendered on the compact profile row;
  // require opening the full Inbox detail view before approving.
  if (p.costObjectsCount > 0 || p.kind.startsWith('finance.')) return false;
  const exclusion = bulkExclusion(
    {
      failedChecks: p.failedChecks,
      kind: p.kind,
      duplicateOf: p.duplicateOf,
      unclassifiedLines: p.unclassifiedLines,
      anomalyChecks: p.anomalyChecks,
      costObjects: undefined,
    },
    REVERSAL_KIND,
  );
  return exclusion === null;
}

function StepUpRefusal<V>({
  error,
  variables,
  retry,
  reset,
  action,
}: {
  error: unknown;
  variables: V | undefined;
  retry: (variables: V) => void;
  reset: () => void;
  action: string;
}) {
  if (!error) return null;
  if (isStepUpRequired(error)) {
    return (
      <div className="mt-2">
        <StepUpPrompt action={action} onVerified={() => variables !== undefined && retry(variables)} onCancel={reset} />
      </div>
    );
  }
  return (
    <div className="mt-2">
      <ErrorText>{errorMessage(error)}</ErrorText>
    </div>
  );
}

function PendingProposalRow({
  slug,
  proposal,
  onChanged,
}: {
  slug: string;
  proposal: AgentProfilePendingProposal;
  onChanged: () => void;
}) {
  const t = useTranslations('agentProfile');
  const f = useFormat();
  const [approveKey, setApproveKey] = useState(() => crypto.randomUUID());
  const approve = useMutation(
    orpc.inbox.approve.mutationOptions({
      onSuccess: () => {
        setApproveKey(crypto.randomUUID());
        onChanged();
      },
    }),
  );
  const reject = useMutation(
    orpc.inbox.reject.mutationOptions({
      onSuccess: () => {
        onChanged();
      },
    }),
  );

  const quickOk = canQuickApprove(proposal);
  const busy = approve.isPending || reject.isPending;

  return (
    <li
      className="rounded-lg border border-border bg-card p-3"
      data-testid="profile-pending-proposal-item"
      data-proposal-id={proposal.id}
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <Link
              to="/$slug/inbox/$id"
              params={{ slug, id: proposal.id }}
              className="font-medium text-foreground hover:underline"
            >
              {proposal.title}
            </Link>
            <Badge variant="outline">{proposal.kind}</Badge>
            {proposal.singleApprovalOnly && <Badge variant="warning">{t('approvals.singleOnly')}</Badge>}
            {proposal.failedChecks > 0 && (
              <Badge variant="destructive">{t('approvals.failedChecks', { count: String(proposal.failedChecks) })}</Badge>
            )}
            {proposal.warnChecks > 0 && (
              <Badge variant="warning">{t('approvals.warnChecks', { count: String(proposal.warnChecks) })}</Badge>
            )}
            {proposal.signatureStatus === 'unverified' && (
              <Badge variant="warning">{t('approvals.unverifiedSignature')}</Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {f.dateTime(proposal.createdAt)}
            {proposal.requestedByAgentName ? ` · ${proposal.requestedByAgentName}` : ''}
            {proposal.selfApproved ? ` · ${t('approvals.selfApprovedNote')}` : ''}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {quickOk ? (
            <>
              <Button
                type="button"
                size="sm"
                loading={approve.isPending}
                disabled={busy}
                className="min-h-11 md:min-h-8"
                data-testid={`profile-approve-${proposal.id}`}
                onClick={() =>
                  approve.mutate({
                    id: proposal.id,
                    revision: proposal.revision,
                    idempotencyKey: approveKey,
                  })
                }
              >
                {t('approvals.approve')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                loading={reject.isPending}
                disabled={busy}
                className="min-h-11 md:min-h-8"
                data-testid={`profile-reject-${proposal.id}`}
                onClick={() => reject.mutate({ id: proposal.id })}
              >
                {t('approvals.reject')}
              </Button>
            </>
          ) : proposal.canApprove ? (
            <Link
              to="/$slug/inbox/$id"
              params={{ slug, id: proposal.id }}
              className={`${buttonVariants({ variant: 'default', size: 'sm' })} min-h-11 md:min-h-8`}
              data-testid={`profile-review-detail-${proposal.id}`}
            >
              {t('approvals.openToApprove')}
            </Link>
          ) : (
            <Badge variant="secondary">
              {proposal.approvalBlockReason === 'four_eyes'
                ? t('approvals.blockedFourEyes')
                : t('approvals.blockedNotEligible')}
            </Badge>
          )}
          {(quickOk || !proposal.canApprove) && (
            <Link
              to="/$slug/inbox/$id"
              params={{ slug, id: proposal.id }}
              className={`${buttonVariants({ variant: 'ghost', size: 'sm' })} min-h-11 md:min-h-8`}
            >
              {t('approvals.viewDetail')}
            </Link>
          )}
        </div>
      </div>

      <StepUpRefusal
        error={approve.error}
        variables={approve.variables}
        retry={(v) => approve.mutate(v)}
        reset={() => approve.reset()}
        action={t('approvals.stepUpAction')}
      />
      {reject.error && (
        <div className="mt-2">
          <ErrorText>{errorMessage(reject.error)}</ErrorText>
        </div>
      )}
    </li>
  );
}

export function AgentProfilePage() {
  const { slug, agentKey } = useParams({ strict: false }) as { slug: string; agentKey: string };
  const t = useTranslations('agentProfile');
  const tAgents = useTranslations('agents');
  const tModules = useTranslations('modules');
  const tc = useTranslations('common');
  const locale = useLocale();
  const f = useFormat();
  const idBase = useId();

  const coworkerKey: CoworkerKey | null = normalizeAgentKey(agentKey);

  const profileQuery = useQuery({
    ...orpc.agents.profile.queryOptions({
      input: { coworkerKey: coworkerKey ?? 'gm' },
    }),
    enabled: coworkerKey !== null,
  });

  const refreshProfile = () => {
    void queryClient.invalidateQueries({ queryKey: orpc.agents.profile.queryKey({ input: { coworkerKey: coworkerKey ?? 'gm' } }) });
    void queryClient.invalidateQueries({ queryKey: orpc.chart.get.queryKey() });
    void queryClient.invalidateQueries({ queryKey: orpc.inbox.list.queryKey({ input: {} }) });
  };

  // Inline rename state (owner-only, when primaryAgentId exists).
  const [renaming, setRenaming] = useState(false);
  const [nextDisplayName, setNextDisplayName] = useState('');
  const [renameKey, setRenameKey] = useState(() => crypto.randomUUID());
  const renameAgent = useMutation(
    orpc.agents.update.mutationOptions({
      onSuccess: () => {
        setRenaming(false);
        setRenameKey(crypto.randomUUID());
        refreshProfile();
      },
    }),
  );

  // Emergency Pause / Release state.
  const [pauseOpen, setPauseOpen] = useState(false);
  const [pauseReason, setPauseReason] = useState('');
  const [pauseKey, setPauseKey] = useState(() => crypto.randomUUID());
  const stopAgent = useMutation(
    orpc.agents.stop.mutationOptions({
      onSuccess: () => {
        setPauseOpen(false);
        setPauseReason('');
        setPauseKey(crypto.randomUUID());
        refreshProfile();
      },
    }),
  );
  const releaseSwitch = useMutation(
    orpc.agents.release.mutationOptions({
      onSuccess: () => {
        refreshProfile();
      },
    }),
  );

  // Company Playbook / SOP editor state.
  const [playbookTitle, setPlaybookTitle] = useState('');
  const [playbookInstructions, setPlaybookInstructions] = useState('');
  const [playbookKey, setPlaybookKey] = useState(() => crypto.randomUUID());
  const [playbookSaved, setPlaybookSaved] = useState(false);

  const upsertPlaybook = useMutation(
    orpc.agents.upsertPlaybook.mutationOptions({
      onSuccess: () => {
        setPlaybookKey(crypto.randomUUID());
        setPlaybookSaved(true);
        refreshProfile();
      },
    }),
  );

  // Activity filter state.
  const [activityFilter, setActivityFilter] = useState<ActivityFilter>('all');

  const profile = profileQuery.data;

  // Reset transient UI state only when switching coworkers so saving a playbook keeps the saved confirmation visible.
  useEffect(() => {
    setRenaming(false);
    setPauseOpen(false);
    setPauseReason('');
    setPlaybookSaved(false);
    setActivityFilter('all');
  }, [coworkerKey]);

  // Hydrate editable fields whenever profile data loads or playbook version / display name changes.
  useEffect(() => {
    if (!profile) return;
    setNextDisplayName(profile.displayName);
    setPlaybookTitle(profile.playbook?.title ?? '');
    setPlaybookInstructions(profile.playbook?.instructions ?? '');
    setPlaybookKey(crypto.randomUUID());
  }, [coworkerKey, profile?.playbook?.version, profile?.displayName]);

  const moduleName = (id: string) => {
    if (isKnownModule(id)) return tModules(id);
    if (id === 'kernel' || id === 'conversations' || id === 'conversation' || id === 'system') {
      return t(`modules.${id}`);
    }
    return id;
  };

  const filteredActivity = useMemo(() => {
    if (!profile) return [];
    if (activityFilter === 'all') return profile.activity;
    return profile.activity.filter((item) => item.category === activityFilter);
  }, [profile, activityFilter]);

  if (!coworkerKey) {
    return (
      <PageCanvas>
        <PageHeader title={t('notFoundTitle')} subtitle={t('notFoundBody')} />
        <Empty
          title={t('notFoundTitle')}
          hint={t('notFoundBody')}
          action={
            <Link to="/$slug/agents" params={{ slug }} className={`${buttonVariants({ variant: 'outline' })} min-h-11 md:min-h-9`}>
              {t('backToTeam')}
            </Link>
          }
        />
      </PageCanvas>
    );
  }

  if (profileQuery.isPending) {
    return (
      <PageCanvas>
        <ListSkeleton rows={4} />
      </PageCanvas>
    );
  }

  if (profileQuery.error || !profile) {
    return (
      <PageCanvas>
        <LoadError error={profileQuery.error} refetch={profileQuery.refetch} isFetching={profileQuery.isFetching} />
      </PageCanvas>
    );
  }

  const monogram = profile.displayName.trim().slice(0, 2).toUpperCase();
  const presets = COWORKER_PLAYBOOK_PRESETS[profile.coworkerKey];
  const guardrails = COWORKER_GUARDRAIL_KEYS[profile.coworkerKey];
  const lang: 'vi' | 'en' = locale.startsWith('en') ? 'en' : 'vi';

  const applyPreset = (preset: PlaybookPreset) => {
    setPlaybookTitle(preset.title[lang]);
    setPlaybookInstructions(preset.instructions[lang]);
    setPlaybookKey(crypto.randomUUID());
    setPlaybookSaved(false);
  };

  const handleSavePlaybook = (e: FormEvent) => {
    e.preventDefault();
    const titleTrimmed = playbookTitle.trim();
    if (!titleTrimmed) return;
    setPlaybookSaved(false);
    upsertPlaybook.mutate({
      coworkerKey: profile.coworkerKey,
      title: titleTrimmed,
      instructions: playbookInstructions,
      idempotencyKey: playbookKey,
    });
  };

  const handleRenameSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!profile.primaryAgentId || !nextDisplayName.trim()) return;
    renameAgent.mutate({
      id: profile.primaryAgentId,
      displayName: nextDisplayName.trim(),
      idempotencyKey: renameKey,
    });
  };

  const pauseTarget = profile.pauseTarget;

  const ownerNames = profile.owners
    .map((o) => o.displayName || o.email)
    .filter((v): v is string => Boolean(v));

  return (
    <PageCanvas>
      <div className="mb-4">
        <Link
          to="/$slug/agents"
          params={{ slug }}
          className="inline-flex min-h-11 items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground md:min-h-8"
          data-testid="profile-back-link"
        >
          ← {t('backToTeam')}
        </Link>
      </div>

      {!profile.aiOn && (
        <Alert className="mb-6" role="status" data-testid="profile-ai-off-banner">
          <AlertTitle>{t('aiOffTitle')}</AlertTitle>
          <AlertDescription>{t('aiOffBody')}</AlertDescription>
        </Alert>
      )}

      {/* Section 1: Identity & Org-Chart Header */}
      <Card className="mb-6 p-5" data-testid="profile-section-identity">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="flex min-w-0 items-start gap-4">
            <span
              aria-hidden="true"
              className={
                profile.coworkerKey === 'gm'
                  ? 'flex size-12 shrink-0 items-center justify-center rounded-xl border border-primary/25 bg-primary/10 text-base font-semibold text-primary'
                  : 'flex size-12 shrink-0 items-center justify-center rounded-xl border border-border bg-muted text-base font-semibold text-foreground'
              }
            >
              {monogram}
            </span>
            <div className="min-w-0 flex-1 space-y-1.5">
              <div className="flex flex-wrap items-center gap-2">
                {!renaming ? (
                  <h1 className="text-xl font-semibold text-foreground">{profile.displayName}</h1>
                ) : (
                  <form onSubmit={handleRenameSubmit} className="flex flex-wrap items-center gap-2">
                    <Input
                      value={nextDisplayName}
                      maxLength={200}
                      aria-label={t('identity.renameInputLabel')}
                      onChange={(e) => {
                        setNextDisplayName(e.target.value);
                        setRenameKey(crypto.randomUUID());
                      }}
                      className="h-9 w-56"
                    />
                    <Button type="submit" size="sm" loading={renameAgent.isPending} className="min-h-11 md:min-h-8">
                      {t('identity.save')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={renameAgent.isPending}
                      onClick={() => {
                        setRenaming(false);
                        setNextDisplayName(profile.displayName);
                        renameAgent.reset();
                      }}
                      className="min-h-11 md:min-h-8"
                    >
                      {tc('cancel')}
                    </Button>
                  </form>
                )}
                <Badge variant="secondary">{tAgents('aiBadge')}</Badge>
                <Badge variant={statusBadgeVariant(profile.liveStatus)} data-testid="profile-live-status">
                  {t(`status.${profile.liveStatus}`)}
                </Badge>
                {profile.stopState === 'partial' && (
                  <Badge variant="warning" data-testid="profile-partial-pause-badge">
                    {t('identity.partialPauseBadge')}
                  </Badge>
                )}
                {profile.canManage && profile.primaryAgentId && !renaming && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => setRenaming(true)}
                    className="min-h-11 md:min-h-8"
                    data-testid="profile-rename-btn"
                  >
                    {t('identity.rename')}
                  </Button>
                )}
              </div>

              <p className="text-sm font-medium text-subtle-foreground">{t(`roles.${profile.coworkerKey}`)}</p>
              <p className="text-xs text-muted-foreground">
                {profile.reportsToCoordinator
                  ? t('identity.reportsToCoordinator', {
                      owners: ownerNames.length > 0 ? ownerNames.join(', ') : tAgents('root'),
                    })
                  : t('identity.reportsToOwners', {
                      owners: ownerNames.length > 0 ? ownerNames.join(', ') : tAgents('root'),
                    })}
              </p>

              <StepUpRefusal
                error={renameAgent.error}
                variables={renameAgent.variables}
                retry={(v) => renameAgent.mutate(v)}
                reset={() => renameAgent.reset()}
                action={t('identity.stepUpRename', { name: profile.displayName })}
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Link
              to="/$slug/vy"
              params={{ slug }}
              className={`${buttonVariants({ variant: 'default', size: 'sm' })} min-h-11 md:min-h-9`}
              data-testid="profile-cta-vy"
            >
              {t('identity.openInVy')}
            </Link>
            <Link
              to="/$slug/messenger"
              params={{ slug }}
              className={`${buttonVariants({ variant: 'outline', size: 'sm' })} min-h-11 md:min-h-9`}
              data-testid="profile-cta-chat"
            >
              {t('identity.openInChat')}
            </Link>
            {profile.canPause && pauseTarget !== null && (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                className="min-h-11 md:min-h-9"
                data-testid="profile-emergency-pause"
                onClick={() => setPauseOpen((v) => !v)}
              >
                {t('identity.emergencyPause')}
              </Button>
            )}
          </div>
        </div>

        {pauseOpen && pauseTarget !== null && (
          <div
            className="mt-4 space-y-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm"
            role="region"
            aria-label={t('identity.pauseTitle', { name: profile.displayName })}
          >
            <p className="font-medium text-foreground">{t('identity.pauseTitle', { name: profile.displayName })}</p>
            <p className="text-xs text-muted-foreground">{t('identity.pauseBody')}</p>
            <p className="text-xs font-medium text-foreground" data-testid="profile-pause-scope-notice">
              {pauseTarget.scope === 'agent'
                ? t('identity.pauseTargetAgent', { name: pauseTarget.label ?? profile.displayName })
                : pauseTarget.scope === 'module'
                  ? t('identity.pauseTargetModule', { module: moduleName(pauseTarget.target) })
                  : t('identity.pauseTargetOrg')}
            </p>
            <div>
              <Label htmlFor={`${idBase}-pause-reason`} className="text-xs text-subtle-foreground">
                {tAgents('stopReason')}
              </Label>
              <Input
                id={`${idBase}-pause-reason`}
                value={pauseReason}
                maxLength={500}
                onChange={(e) => {
                  setPauseReason(e.target.value);
                  setPauseKey(crypto.randomUUID());
                }}
                className="mt-1"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="destructive"
                size="sm"
                loading={stopAgent.isPending}
                className="min-h-11 md:min-h-8"
                data-testid="profile-emergency-pause-confirm"
                onClick={() =>
                  stopAgent.mutate({
                    scope: pauseTarget.scope,
                    target: pauseTarget.target,
                    ...(pauseReason.trim() ? { reason: pauseReason.trim() } : {}),
                    idempotencyKey: pauseKey,
                  })
                }
              >
                {t('identity.pauseConfirm')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={stopAgent.isPending}
                onClick={() => setPauseOpen(false)}
                className="min-h-11 md:min-h-8"
              >
                {tc('cancel')}
              </Button>
            </div>
            {stopAgent.error && <ErrorText>{errorMessage(stopAgent.error)}</ErrorText>}
          </div>
        )}

        {profile.killSwitches.length > 0 && (
          <Alert variant="destructive" className="mt-4 border-destructive/30 bg-destructive/10" role="status">
            <AlertTitle>{t('identity.killSwitchActive')}</AlertTitle>
            <AlertDescription>
              {profile.stopState === 'partial' && (
                <p className="mt-1 text-xs">{t('identity.partialPauseHint')}</p>
              )}
              <ul className="mt-2 space-y-2">
                {profile.killSwitches.map((ks) => {
                  const scopeLabel =
                    ks.scope === 'org'
                      ? tAgents('scope.org')
                      : ks.scope === 'module'
                        ? tAgents('scopeModule', { module: moduleName(ks.target) })
                        : tAgents('scopeAgent', {
                            name: profile.agents.find((a) => a.id === ks.target)?.displayName ?? ks.target,
                          });
                  const targetMod = ks.target === 'conversation' ? 'conversations' : ks.target;
                  const affectsOthers =
                    ks.scope === 'org' || (ks.scope === 'module' && !profile.modules.includes(targetMod));
                  return (
                    <li key={ks.id} className="flex flex-wrap items-center justify-between gap-2">
                      <div className="space-y-0.5 text-xs">
                        <p data-testid={`profile-kill-switch-scope-${ks.id}`}>
                          <strong className="font-semibold">{scopeLabel}</strong>
                          {' · '}
                          {tAgents('killSwitchSince', { when: f.dateTime(ks.engagedAt) })}
                          {ks.reason ? ` · ${tAgents('killSwitchReason', { reason: ks.reason })}` : ''}
                        </p>
                        {affectsOthers && (
                          <p className="font-medium text-destructive" data-testid={`profile-kill-switch-shared-warn-${ks.id}`}>
                            {t('identity.killSwitchSharedScopeHint')}
                          </p>
                        )}
                      </div>
                      {profile.canManage && (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={releaseSwitch.isPending}
                          className="min-h-11 md:min-h-8"
                          data-testid={`profile-release-switch-${ks.id}`}
                          onClick={() =>
                            releaseSwitch.mutate({
                              id: ks.id,
                              idempotencyKey: crypto.randomUUID(),
                            })
                          }
                        >
                          {tAgents('release')}
                        </Button>
                      )}
                    </li>
                  );
                })}
              </ul>
              <StepUpRefusal
                error={releaseSwitch.error}
                variables={releaseSwitch.variables}
                retry={(v) => releaseSwitch.mutate(v)}
                reset={() => releaseSwitch.reset()}
                action={tAgents('stepUpRelease')}
              />
            </AlertDescription>
          </Alert>
        )}
      </Card>

      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Section 2: Scope, Guardrails & AI Budget */}
        <Card className="p-5" data-testid="profile-section-guardrails">
          <h2 className="text-base font-semibold text-foreground">{t('guardrails.title')}</h2>
          <p className="mt-1 text-xs text-muted-foreground">{t('guardrails.subtitle')}</p>

          <div className="mt-4 space-y-3">
            <div>
              <p className="text-xs font-medium text-subtle-foreground">{t('guardrails.modulesLabel')}</p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {profile.scope.modules.map((mod) => (
                  <Badge key={mod} variant="outline">
                    {moduleName(mod)}
                  </Badge>
                ))}
              </div>
            </div>

            <div>
              <p className="text-xs font-medium text-subtle-foreground">{t('guardrails.entitiesLabel')}</p>
              <div className="mt-1.5 flex flex-wrap gap-1.5">
                {profile.scope.wholeOrgScope ? (
                  <Badge variant="secondary">{tAgents('leScopeEvery')}</Badge>
                ) : profile.scope.legalEntities.length > 0 ? (
                  profile.scope.legalEntities.map((le) => (
                    <Badge key={le.id} variant="secondary">
                      {le.name}
                    </Badge>
                  ))
                ) : (
                  <Badge variant="secondary">{t('guardrails.entitiesRestricted')}</Badge>
                )}
              </div>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="rounded-lg border border-border bg-muted/30 p-3" data-testid="guardrails-auto">
                <p className="text-xs font-semibold text-foreground">{t('guardrails.autoTitle')}</p>
                <ul className="mt-2 list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                  {guardrails.autoRun.map((k) => (
                    <li key={k}>{t(`guardrails.items.${k}`)}</li>
                  ))}
                </ul>
              </div>
              <div className="rounded-lg border border-warning/30 bg-warning/5 p-3" data-testid="guardrails-approve">
                <p className="text-xs font-semibold text-foreground">{t('guardrails.approveTitle')}</p>
                <ul className="mt-2 list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                  {guardrails.alwaysApprove.map((k) => (
                    <li key={k}>{t(`guardrails.items.${k}`)}</li>
                  ))}
                </ul>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs">
              <span className="text-muted-foreground">
                {t('guardrails.dailyCap', {
                  used: String(profile.scope.runsToday),
                  cap: profile.scope.dailyRunCap > 0 ? String(profile.scope.dailyRunCap) : t('guardrails.capUnset'),
                })}
              </span>
              {profile.scope.maxRisk && (
                <Badge variant="outline">{t('guardrails.maxRisk', { risk: profile.scope.maxRisk })}</Badge>
              )}
            </div>

            <div className="space-y-2 pt-1">
              <ProfileAiMeter meter={profile.meter} />
              {profile.budgets !== null && profile.budgets.length > 0 && (
                <ul className="space-y-2" data-testid="profile-budget-details">
                  {profile.budgets.map((b) => {
                    const usage = budgetUsage(b.spent, b.monthlyLimit, b.warnPercent);
                    const unit = b.currency ?? tAgents('budgetUnitDefault');
                    const barWidth = Math.min(100, Math.max(0, usage.percent));
                    return (
                      <li key={b.id} className="rounded-lg border border-border/70 bg-muted/30 p-2.5 text-xs">
                        <div className="flex flex-wrap items-center justify-between gap-1">
                          <span className="font-medium text-foreground">
                            {b.scope === 'org'
                              ? tAgents('scope.org')
                              : b.scope === 'module'
                                ? tAgents('scopeModule', { module: moduleName(b.target) })
                                : tAgents('scopeAgent', { name: profile.displayName })}
                          </span>
                          <span className="tabular-nums text-muted-foreground">
                            {f.aiAmount(b.spent)} / {f.aiAmount(b.monthlyLimit)} {unit} ({usage.percent}%)
                          </span>
                        </div>
                        <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-muted" aria-hidden="true">
                          <div
                            className={
                              usage.state === 'spent'
                                ? 'h-full rounded-full bg-destructive'
                                : usage.state === 'warn'
                                  ? 'h-full rounded-full bg-warning'
                                  : 'h-full rounded-full bg-primary'
                            }
                            style={{ width: `${barWidth}%` }}
                          />
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        </Card>

        {/* Section 3: Company Playbook / SOP Editor */}
        <Card className="p-5" data-testid="profile-section-playbook">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-foreground">{t('playbook.title')}</h2>
              <p className="mt-1 text-xs text-muted-foreground">{t('playbook.subtitle')}</p>
            </div>
            {profile.playbook && (
              <Badge variant="outline" data-testid="playbook-version">
                v{profile.playbook.version}
              </Badge>
            )}
          </div>

          <Alert className="mt-3" data-testid="playbook-guardrail-notice">
            <AlertDescription className="text-xs">{t('playbook.subordinateNotice')}</AlertDescription>
          </Alert>

          {profile.canEditPlaybook ? (
            <form onSubmit={handleSavePlaybook} className="mt-4 space-y-3" data-testid="playbook-editor-form">
              {presets.length > 0 && (
                <div>
                  <p className="text-xs font-medium text-subtle-foreground">{t('playbook.presetsLabel')}</p>
                  <div className="mt-1.5 flex flex-wrap gap-2">
                    {presets.map((preset) => (
                      <Button
                        key={preset.id}
                        type="button"
                        variant="outline"
                        size="sm"
                        className="min-h-11 md:min-h-8"
                        data-testid={`playbook-preset-${preset.id}`}
                        onClick={() => applyPreset(preset)}
                      >
                        {preset.label[lang]}
                      </Button>
                    ))}
                  </div>
                </div>
              )}

              <div>
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor={`${idBase}-playbook-title`}>{t('playbook.titleField')}</Label>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {playbookTitle.length}/{AGENT_PLAYBOOK_TITLE_MAX}
                  </span>
                </div>
                <Input
                  id={`${idBase}-playbook-title`}
                  value={playbookTitle}
                  maxLength={AGENT_PLAYBOOK_TITLE_MAX}
                  required
                  placeholder={t('playbook.titlePlaceholder')}
                  onChange={(e) => {
                    setPlaybookTitle(e.target.value);
                    setPlaybookKey(crypto.randomUUID());
                    setPlaybookSaved(false);
                  }}
                  className="mt-1"
                />
              </div>

              <div>
                <div className="flex items-center justify-between gap-2">
                  <Label htmlFor={`${idBase}-playbook-instructions`}>{t('playbook.instructionsField')}</Label>
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {playbookInstructions.length}/{AGENT_PLAYBOOK_INSTRUCTIONS_MAX}
                  </span>
                </div>
                <Textarea
                  id={`${idBase}-playbook-instructions`}
                  value={playbookInstructions}
                  maxLength={AGENT_PLAYBOOK_INSTRUCTIONS_MAX}
                  rows={7}
                  placeholder={t('playbook.instructionsPlaceholder')}
                  onChange={(e) => {
                    setPlaybookInstructions(e.target.value);
                    setPlaybookKey(crypto.randomUUID());
                    setPlaybookSaved(false);
                  }}
                  className="mt-1"
                />
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                <span className="text-xs text-muted-foreground">
                  {profile.playbook
                    ? t('playbook.updatedMeta', {
                        when: f.dateTime(profile.playbook.updatedAt),
                        who: profile.playbook.updatedByName ?? t('playbook.unknownEditor'),
                      })
                    : t('playbook.notSavedYet')}
                </span>
                <Button
                  type="submit"
                  loading={upsertPlaybook.isPending}
                  disabled={!playbookTitle.trim()}
                  className="min-h-11 md:min-h-9"
                  data-testid="playbook-save-btn"
                >
                  {t('playbook.save')}
                </Button>
              </div>
              {playbookSaved && <p className="text-xs font-medium text-success">{t('playbook.saved')}</p>}
              {upsertPlaybook.error && <ErrorText>{errorMessage(upsertPlaybook.error)}</ErrorText>}
            </form>
          ) : (
            <div className="mt-4 space-y-2" data-testid="playbook-readonly">
              {profile.playbook ? (
                <>
                  <p className="text-sm font-medium text-foreground">{profile.playbook.title}</p>
                  <p className="whitespace-pre-wrap rounded-lg border border-border bg-muted/30 p-3 text-xs leading-5 text-foreground">
                    {profile.playbook.instructions}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    {t('playbook.updatedMeta', {
                      when: f.dateTime(profile.playbook.updatedAt),
                      who: profile.playbook.updatedByName ?? t('playbook.unknownEditor'),
                    })}
                  </p>
                </>
              ) : (
                <Empty title={t('playbook.emptyTitle')} hint={t('playbook.emptyReadonlyBody')} />
              )}
            </div>
          )}
        </Card>
      </div>

      {/* Section 4: Assigned Routines & Flows */}
      <Card className="mt-6 p-5" data-testid="profile-section-routines">
        <h2 className="text-base font-semibold text-foreground">{t('routines.title')}</h2>
        <p className="mt-1 text-xs text-muted-foreground">{t('routines.subtitle')}</p>
        {profile.routines.length === 0 ? (
          <div className="mt-4">
            <Empty title={t('routines.emptyTitle')} hint={t('routines.emptyBody')} />
          </div>
        ) : (
          <ul className="mt-4 space-y-2">
            {profile.routines.map((rt) => (
              <li
                key={rt.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-sm"
              >
                <div>
                  <p className="font-medium text-foreground">{rt.name}</p>
                  <p className="text-xs text-muted-foreground">{rt.cadence}</p>
                </div>
                <Badge variant={rt.status === 'active' ? 'success' : 'secondary'}>{rt.status}</Badge>
              </li>
            ))}
          </ul>
        )}
      </Card>

      {/* Section 5: 7d / 30d KPIs & 1-Click Pending Approvals */}
      <Card className="mt-6 p-5" data-testid="profile-section-kpis">
        <h2 className="text-base font-semibold text-foreground">{t('kpis.title')}</h2>
        <p className="mt-1 mb-4 text-xs text-muted-foreground">{t('kpis.subtitle')}</p>

        <StatStrip>
          <StatCard
            label={t('kpis.pendingApprovals')}
            value={String(profile.kpis.pendingApprovalsCount)}
          />
          <StatCard
            label={t('kpis.runs')}
            value={`${profile.kpis.runs7d} / ${profile.kpis.runs30d}`}
            hint={t('kpis.windowHint')}
          />
          <StatCard
            label={t('kpis.proposalsDecided')}
            value={`${profile.kpis.proposalsDecided7d} / ${profile.kpis.proposalsDecided30d}`}
            hint={t('kpis.windowHint')}
          />
          <StatCard
            label={t('kpis.tasksDone')}
            value={`${profile.kpis.tasksDone7d} / ${profile.kpis.tasksDone30d}`}
            hint={t('kpis.windowHint')}
          />
        </StatStrip>

        <div className="mt-5" data-testid="profile-pending-proposals">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h3 className="text-sm font-semibold text-foreground">{t('approvals.heading')}</h3>
            <Link
              to="/$slug/inbox"
              params={{ slug }}
              className="inline-flex min-h-11 items-center text-xs font-medium text-primary hover:underline md:min-h-8"
            >
              {t('approvals.openAll')}
            </Link>
          </div>
          {profile.pendingProposals.length === 0 ? (
            <Empty title={t('approvals.emptyTitle')} hint={t('approvals.emptyBody')} />
          ) : (
            <ul className="space-y-2.5">
              {profile.pendingProposals.map((p) => (
                <PendingProposalRow key={p.id} slug={slug} proposal={p} onChanged={refreshProfile} />
              ))}
            </ul>
          )}
        </div>
      </Card>

      {/* Section 6: Transparent Activity Audit Log */}
      <Card className="mt-6 p-5" data-testid="profile-section-activity">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div>
            <h2 className="text-base font-semibold text-foreground">{t('activity.title')}</h2>
            <p className="mt-1 text-xs text-muted-foreground">{t('activity.subtitle')}</p>
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label={t('activity.filterAria')}>
            {ACTIVITY_FILTERS.map((cat) => (
              <Button
                key={cat}
                type="button"
                size="sm"
                variant={activityFilter === cat ? 'default' : 'outline'}
                aria-pressed={activityFilter === cat}
                className="min-h-11 md:min-h-8"
                data-testid={`activity-filter-${cat}`}
                onClick={() => setActivityFilter(cat)}
              >
                {t(`activity.filters.${cat}`)}
              </Button>
            ))}
          </div>
        </div>

        {filteredActivity.length === 0 ? (
          <div className="mt-4">
            <Empty title={t('activity.emptyTitle')} hint={t('activity.emptyBody')} />
          </div>
        ) : (
          <ul className="mt-4 divide-y divide-border" data-testid="profile-activity-list">
            {filteredActivity.map((item) => (
              <li key={item.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline">{t(`activity.filters.${item.category}`)}</Badge>
                    <Badge variant={activityStatusVariant(item.status)}>{item.status}</Badge>
                    <span className="text-sm text-foreground">{item.summary}</span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {f.dateTime(item.occurredAt)} · {item.kind}
                  </p>
                </div>
                {item.subjectType === 'proposal' && item.subjectId && (
                  <Link
                    to="/$slug/inbox/$id"
                    params={{ slug, id: item.subjectId }}
                    className={`${buttonVariants({ variant: 'ghost', size: 'sm' })} min-h-11 md:min-h-8`}
                  >
                    {t('approvals.viewDetail')}
                  </Link>
                )}
                {item.subjectType === 'task' && item.subjectId && (
                  <Link
                    to="/$slug/tasks/$id"
                    params={{ slug, id: item.subjectId }}
                    className={`${buttonVariants({ variant: 'ghost', size: 'sm' })} min-h-11 md:min-h-8`}
                  >
                    {t('activity.openTask')}
                  </Link>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </PageCanvas>
  );
}
