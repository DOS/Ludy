// SPDX-License-Identifier: AGPL-3.0-only
// Settings card for Inbox smart routing, team auto-assignment rules, optional overdue-reply threshold,
// deterministic 7-day workload digest, and Uy's AI bottleneck insights + human-approved routing proposals (#12124, Wave D4).
// Auto-assignment is OFF by default so 1-person OPCs need zero setup; routing is 100% deterministic (0 model calls).
// Uy is an operational coworker surfacing structured proposals for owner/admin approval, never a separate chat interface.
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  CONVERSATION_KINDS,
  CONVERSATION_ROUTING_ASSIGN_MODES,
  CONVERSATION_ROUTING_FALLBACK_MODES,
  CONVERSATION_ROUTING_KEYWORDS_MAX,
  CONVERSATION_ROUTING_NAME_MAX,
  CONVERSATION_ROUTING_PROVIDERS,
  CONVERSATION_ROUTING_RULES_MAX,
  OVERDUE_REPLY_DEFAULT_MINUTES,
  OVERDUE_REPLY_MINUTES_MAX,
  OVERDUE_REPLY_MINUTES_MIN,
  type ConversationKind,
  type ConversationRoutingAssignMode,
  type ConversationRoutingFallbackMode,
  type ConversationRoutingProposal,
  type ConversationRoutingProvider,
  type ConversationRoutingRuleView,
  type ConversationRoutingSettings,
  type ConversationWorkloadDigestAiResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { activeOrg, activeOrgEpoch, isSameOrgEpoch } from './conversation-drafts.tsx';
import { ErrorText } from './ui.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';

interface RoutingMemberOption {
  readonly userId: string;
  readonly displayName: string | null;
  readonly email: string;
  readonly role: string;
}

export function ConversationRoutingCard({ members }: { members: readonly RoutingMemberOption[] }) {
  const t = useTranslations('conversations');
  const eligibleMembers = members.filter((m) => m.role !== 'viewer');
  const memberNameOf = (userId: string): string => {
    const found = members.find((m) => m.userId === userId);
    return found?.displayName?.trim() || found?.email || userId.slice(0, 8);
  };

  const settingsKey = orpc.conversations.routingSettings.queryKey({ input: {} });
  const rulesKey = orpc.conversations.routingRules.queryKey({ input: {} });
  const digestKey = orpc.conversations.workloadDigest.queryKey({ input: { days: 7 } });

  const settingsQuery = useQuery(orpc.conversations.routingSettings.queryOptions({ input: {} }));
  const rulesQuery = useQuery(orpc.conversations.routingRules.queryOptions({ input: {} }));
  const channelsQuery = useQuery(orpc.channels.list.queryOptions({ input: { includeMessaging: true } }));
  const digestQuery = useQuery({
    ...orpc.conversations.workloadDigest.queryOptions({ input: { days: 7 } }),
    refetchInterval: 60_000,
  });

  const [routingEnabled, setRoutingEnabled] = useState(false);
  const [fallbackMode, setFallbackMode] = useState<ConversationRoutingFallbackMode>('unassigned');
  const [overdueEnabled, setOverdueEnabled] = useState(false);
  const [overdueMinutesText, setOverdueMinutesText] = useState(String(OVERDUE_REPLY_DEFAULT_MINUTES));
  const [settingsDirty, setSettingsDirty] = useState(false);

  const [showAddForm, setShowAddForm] = useState(false);
  const [ruleName, setRuleName] = useState('');
  const [ruleProvider, setRuleProvider] = useState<string>('');
  const [ruleChannelId, setRuleChannelId] = useState<string>('');
  const [ruleKind, setRuleKind] = useState<string>('');
  const [ruleKeywordsText, setRuleKeywordsText] = useState('');
  const [ruleAssignMode, setRuleAssignMode] = useState<ConversationRoutingAssignMode>('round_robin');
  const [ruleAssigneeId, setRuleAssigneeId] = useState<string>('');
  const [rulePoolIds, setRulePoolIds] = useState<string[]>([]);

  const [uyResult, setUyResult] = useState<ConversationWorkloadDigestAiResult | null>(null);
  const [approvedProposalIdx, setApprovedProposalIdx] = useState<number[]>([]);

  const syncSettings = (data: ConversationRoutingSettings) => {
    setRoutingEnabled(data.routingEnabled);
    setFallbackMode(data.fallbackMode);
    setOverdueEnabled(data.overdueReplyMinutes !== null);
    setOverdueMinutesText(String(data.overdueReplyMinutes ?? OVERDUE_REPLY_DEFAULT_MINUTES));
    setSettingsDirty(false);
  };

  useEffect(() => {
    if (settingsQuery.data && !settingsDirty) syncSettings(settingsQuery.data);
  }, [settingsQuery.data, settingsDirty]);

  const parsedOverdueMinutes = Number.parseInt(overdueMinutesText, 10);
  const overdueInvalid =
    overdueEnabled &&
    (!Number.isInteger(parsedOverdueMinutes) ||
      parsedOverdueMinutes < OVERDUE_REPLY_MINUTES_MIN ||
      parsedOverdueMinutes > OVERDUE_REPLY_MINUTES_MAX);

  const saveSettings = useMutation({
    scope: { id: 'conversation-routing-settings' },
    mutationFn: async (override?: ConversationRoutingSettings) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const saved = await client.conversations.setRoutingSettings(
        override ?? {
          routingEnabled,
          fallbackMode,
          overdueReplyMinutes: overdueEnabled ? parsedOverdueMinutes : null,
        },
      );
      return { saved, org, orgEpoch };
    },
    onSuccess: ({ saved, org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      queryClient.setQueryData(settingsKey, saved);
      syncSettings(saved);
      void queryClient.invalidateQueries({ queryKey: digestKey });
    },
  });

  const createRule = useMutation({
    scope: { id: 'conversation-routing-rules' },
    mutationFn: async () => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const keywordTags = ruleKeywordsText
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, CONVERSATION_ROUTING_KEYWORDS_MAX);
      await client.conversations.createRoutingRule({
        name: ruleName.trim(),
        enabled: true,
        channelProvider: (ruleProvider || null) as ConversationRoutingProvider | null,
        channelConnectionId: ruleChannelId || null,
        conversationKind: (ruleKind || null) as ConversationKind | null,
        keywordTags,
        assignMode: ruleAssignMode,
        assigneeUserId: ruleAssignMode === 'member' ? ruleAssigneeId || null : null,
        poolUserIds: ruleAssignMode === 'round_robin' ? rulePoolIds : [],
      });
      return { org, orgEpoch };
    },
    onSuccess: ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      setRuleName('');
      setRuleProvider('');
      setRuleChannelId('');
      setRuleKind('');
      setRuleKeywordsText('');
      setRuleAssignMode('round_robin');
      setRuleAssigneeId('');
      setRulePoolIds([]);
      setShowAddForm(false);
      void queryClient.invalidateQueries({ queryKey: rulesKey });
      void queryClient.invalidateQueries({ queryKey: digestKey });
    },
  });

  const toggleRule = useMutation({
    scope: { id: 'conversation-routing-rules' },
    mutationFn: async (rule: ConversationRoutingRuleView) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      await client.conversations.updateRoutingRule({
        id: rule.id,
        name: rule.name,
        enabled: !rule.enabled,
        channelProvider: rule.channelProvider,
        channelConnectionId: rule.channelConnectionId,
        conversationKind: rule.conversationKind,
        keywordTags: rule.keywordTags,
        assignMode: rule.assignMode,
        assigneeUserId: rule.assigneeUserId,
        poolUserIds: rule.poolUserIds,
      });
      return { org, orgEpoch };
    },
    onSuccess: ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      void queryClient.invalidateQueries({ queryKey: rulesKey });
      void queryClient.invalidateQueries({ queryKey: digestKey });
    },
  });

  const deleteRule = useMutation({
    scope: { id: 'conversation-routing-rules' },
    mutationFn: async (id: string) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      await client.conversations.deleteRoutingRule({ id });
      return { org, orgEpoch };
    },
    onSuccess: ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      void queryClient.invalidateQueries({ queryKey: rulesKey });
      void queryClient.invalidateQueries({ queryKey: digestKey });
    },
  });

  const reorderRules = useMutation({
    scope: { id: 'conversation-routing-rules' },
    mutationFn: async (ruleIds: string[]) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const updated = await client.conversations.reorderRoutingRules({ ruleIds });
      return { updated, org, orgEpoch };
    },
    onSuccess: ({ updated, org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      queryClient.setQueryData(rulesKey, updated);
    },
  });

  const analyzeUy = useMutation({
    scope: { id: 'conversation-routing-uy' },
    mutationFn: async () => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const res = await client.conversations.workloadDigestAi({ days: 7 });
      return { res, org, orgEpoch };
    },
    onSuccess: ({ res, org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      setUyResult(res);
      setApprovedProposalIdx([]);
      void queryClient.invalidateQueries({ queryKey: digestKey });
    },
  });

  const approveProposal = useMutation({
    scope: { id: 'conversation-routing-rules' },
    mutationFn: async ({ proposal, idx }: { proposal: ConversationRoutingProposal; idx: number }) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      if (proposal.action === 'enable_round_robin_fallback') {
        const current = settingsQuery.data ?? {
          routingEnabled: true,
          fallbackMode: 'round_robin' as const,
          overdueReplyMinutes: null,
        };
        await client.conversations.setRoutingSettings({
          routingEnabled: true,
          fallbackMode: 'round_robin',
          overdueReplyMinutes: current.overdueReplyMinutes,
        });
        return { idx, org, orgEpoch };
      }
      if (proposal.action === 'create_rule' && proposal.suggestedRule) {
        await client.conversations.createRoutingRule({
          name: proposal.suggestedRule.name,
          enabled: true,
          channelProvider: proposal.suggestedRule.channelProvider,
          channelConnectionId: null,
          conversationKind: proposal.suggestedRule.conversationKind,
          keywordTags: [],
          assignMode: proposal.suggestedRule.assignMode,
          assigneeUserId:
            proposal.suggestedRule.assignMode === 'member' ? proposal.suggestedRule.assigneeUserId : null,
          poolUserIds:
            proposal.suggestedRule.assignMode === 'round_robin' ? proposal.suggestedRule.poolUserIds : [],
        });
      }
      return { idx, org, orgEpoch };
    },
    onSuccess: ({ idx, org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      setApprovedProposalIdx((prev) => (prev.includes(idx) ? prev : [...prev, idx]));
      void queryClient.invalidateQueries({ queryKey: settingsKey });
      void queryClient.invalidateQueries({ queryKey: rulesKey });
      void queryClient.invalidateQueries({ queryKey: digestKey });
    },
  });

  const heading = <h2 className="text-sm font-medium text-muted-foreground">{t('routing.title')}</h2>;
  if (settingsQuery.isError) {
    return (
      <Card id="conversation-routing" className="block space-y-2 p-4" data-testid="conversation-routing-error">
        {heading}
        <ErrorText>{errorMessage(settingsQuery.error)}</ErrorText>
        <Button type="button" size="sm" variant="outline" className="min-h-11 md:min-h-8" onClick={() => void settingsQuery.refetch()}>
          {t('retention.retry')}
        </Button>
      </Card>
    );
  }
  if (!settingsQuery.data) return null;

  const rules = rulesQuery.data?.rules ?? [];
  const channels = channelsQuery.data ?? [];
  const digest = digestQuery.data;
  const canSubmitNewRule =
    ruleName.trim().length > 0 &&
    (ruleAssignMode === 'round_robin' || ruleAssigneeId !== '') &&
    !createRule.isPending;

  const moveRule = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    if (target < 0 || target >= rules.length) return;
    const next = [...rules];
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(target, 0, moved);
    reorderRules.mutate(next.map((r) => r.id));
  };

  return (
    <Card id="conversation-routing" className="block space-y-5 p-4" data-testid="conversation-routing-card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {heading}
        <Badge variant={settingsQuery.data.routingEnabled ? 'default' : 'outline'} data-testid="conversation-routing-status">
          {settingsQuery.data.routingEnabled ? t('routing.statusOn') : t('routing.statusOff')}
        </Badge>
      </div>
      <p className="text-xs text-muted-foreground">{t('routing.hint')}</p>

      <div className="space-y-3 rounded-lg border border-border p-3">
        <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
          <Checkbox
            checked={routingEnabled}
            data-testid="conversation-routing-enabled"
            onCheckedChange={(checked) => {
              setSettingsDirty(true);
              setRoutingEnabled(checked === true);
            }}
          />
          <span>{t('routing.enableLabel')}</span>
        </label>

        <div className="grid gap-3 md:grid-cols-2">
          <label className="flex flex-col gap-1 text-sm">
            <span>{t('routing.fallbackLabel')}</span>
            <NativeSelect
              className="w-full [&_select]:h-11 md:[&_select]:h-8"
              value={fallbackMode}
              data-testid="conversation-routing-fallback"
              onChange={(e) => {
                setSettingsDirty(true);
                setFallbackMode(e.target.value as ConversationRoutingFallbackMode);
              }}
            >
              {CONVERSATION_ROUTING_FALLBACK_MODES.map((mode) => (
                <option key={mode} value={mode}>
                  {t(`routing.fallback_${mode}`)}
                </option>
              ))}
            </NativeSelect>
          </label>

          <div className="space-y-1">
            <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
              <Checkbox
                checked={overdueEnabled}
                data-testid="conversation-routing-overdue-toggle"
                onCheckedChange={(checked) => {
                  setSettingsDirty(true);
                  setOverdueEnabled(checked === true);
                }}
              />
              <span>{t('routing.overdueLabel')}</span>
            </label>
            {overdueEnabled && (
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  min={OVERDUE_REPLY_MINUTES_MIN}
                  max={OVERDUE_REPLY_MINUTES_MAX}
                  value={overdueMinutesText}
                  aria-label={t('routing.overdueMinutesLabel')}
                  data-testid="conversation-routing-overdue-minutes"
                  className="h-11 w-28 md:h-8"
                  onChange={(e) => {
                    setSettingsDirty(true);
                    setOverdueMinutesText(e.target.value);
                  }}
                />
                <span className="text-xs text-muted-foreground">{t('routing.minutesUnit')}</span>
              </div>
            )}
          </div>
        </div>

        {overdueInvalid && (
          <ErrorText>
            {t('routing.overdueInvalid', {
              min: String(OVERDUE_REPLY_MINUTES_MIN),
              max: String(OVERDUE_REPLY_MINUTES_MAX),
            })}
          </ErrorText>
        )}
        {saveSettings.error && <ErrorText>{errorMessage(saveSettings.error)}</ErrorText>}

        <Button
          type="button"
          size="sm"
          className="min-h-11 md:min-h-8"
          disabled={!settingsDirty || overdueInvalid || saveSettings.isPending}
          data-testid="conversation-routing-save"
          onClick={() => saveSettings.mutate(undefined)}
        >
          {t('routing.saveSettings')}
        </Button>
      </div>

      {/* Ordered deterministic routing rules */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium text-foreground">{t('routing.rulesTitle')}</h3>
            <p className="text-xs text-muted-foreground">{t('routing.rulesHint')}</p>
          </div>
          {rules.length < CONVERSATION_ROUTING_RULES_MAX && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 md:min-h-8"
              data-testid="conversation-routing-add-open"
              onClick={() => setShowAddForm((prev) => !prev)}
            >
              {showAddForm ? t('routing.cancelAdd') : t('routing.addRule')}
            </Button>
          )}
        </div>

        {showAddForm && (
          <div className="space-y-3 rounded-lg border border-border bg-muted/30 p-3" data-testid="conversation-routing-add-form">
            <label className="flex flex-col gap-1 text-sm">
              <span>{t('routing.ruleName')}</span>
              <Input
                value={ruleName}
                maxLength={CONVERSATION_ROUTING_NAME_MAX}
                placeholder={t('routing.ruleNamePlaceholder')}
                data-testid="conversation-routing-rule-name"
                className="h-11 md:h-8"
                onChange={(e) => setRuleName(e.target.value)}
              />
            </label>

            <div className="grid gap-3 md:grid-cols-2">
              <label className="flex flex-col gap-1 text-sm">
                <span>{t('routing.providerLabel')}</span>
                <NativeSelect
                  className="w-full [&_select]:h-11 md:[&_select]:h-8"
                  value={ruleProvider}
                  data-testid="conversation-routing-rule-provider"
                  onChange={(e) => {
                    setRuleProvider(e.target.value);
                    setRuleChannelId('');
                  }}
                >
                  <option value="">{t('routing.anyOption')}</option>
                  {CONVERSATION_ROUTING_PROVIDERS.map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </NativeSelect>
              </label>

              <label className="flex flex-col gap-1 text-sm">
                <span>{t('routing.channelLabel')}</span>
                <NativeSelect
                  className="w-full [&_select]:h-11 md:[&_select]:h-8"
                  value={ruleChannelId}
                  data-testid="conversation-routing-rule-channel"
                  onChange={(e) => setRuleChannelId(e.target.value)}
                >
                  <option value="">{t('routing.anyOption')}</option>
                  {channels
                    .filter((ch) => !ruleProvider || ch.provider === ruleProvider)
                    .map((ch) => (
                      <option key={ch.id} value={ch.id}>
                        {ch.displayName} ({ch.provider})
                      </option>
                    ))}
                </NativeSelect>
              </label>

              <label className="flex flex-col gap-1 text-sm">
                <span>{t('routing.kindLabel')}</span>
                <NativeSelect
                  className="w-full [&_select]:h-11 md:[&_select]:h-8"
                  value={ruleKind}
                  data-testid="conversation-routing-rule-kind"
                  onChange={(e) => setRuleKind(e.target.value)}
                >
                  <option value="">{t('routing.anyOption')}</option>
                  {CONVERSATION_KINDS.map((k) => (
                    <option key={k} value={k}>
                      {t(`kind.${k}`)}
                    </option>
                  ))}
                </NativeSelect>
              </label>
            </div>

            <label className="flex flex-col gap-1 text-sm">
              <span>{t('routing.keywordsLabel')}</span>
              <Input
                value={ruleKeywordsText}
                placeholder={t('routing.keywordsPlaceholder')}
                data-testid="conversation-routing-rule-keywords"
                className="h-11 md:h-8"
                onChange={(e) => setRuleKeywordsText(e.target.value)}
              />
            </label>

            <div className="grid gap-3 md:grid-cols-2">
              <label className="flex flex-col gap-1 text-sm">
                <span>{t('routing.assignModeLabel')}</span>
                <NativeSelect
                  className="w-full [&_select]:h-11 md:[&_select]:h-8"
                  value={ruleAssignMode}
                  data-testid="conversation-routing-rule-mode"
                  onChange={(e) => setRuleAssignMode(e.target.value as ConversationRoutingAssignMode)}
                >
                  {CONVERSATION_ROUTING_ASSIGN_MODES.map((m) => (
                    <option key={m} value={m}>
                      {t(`routing.mode_${m}`)}
                    </option>
                  ))}
                </NativeSelect>
              </label>

              {ruleAssignMode === 'member' && (
                <label className="flex flex-col gap-1 text-sm">
                  <span>{t('routing.assigneeLabel')}</span>
                  <NativeSelect
                    className="w-full [&_select]:h-11 md:[&_select]:h-8"
                    value={ruleAssigneeId}
                    data-testid="conversation-routing-rule-assignee"
                    onChange={(e) => setRuleAssigneeId(e.target.value)}
                  >
                    <option value="">{t('routing.chooseMember')}</option>
                    {eligibleMembers.map((m) => (
                      <option key={m.userId} value={m.userId}>
                        {m.displayName ?? m.email}
                      </option>
                    ))}
                  </NativeSelect>
                </label>
              )}
            </div>

            {ruleAssignMode === 'round_robin' && eligibleMembers.length > 0 && (
              <fieldset className="space-y-1.5">
                <legend className="text-xs font-medium text-muted-foreground">{t('routing.poolLabel')}</legend>
                <div className="flex flex-wrap gap-3">
                  {eligibleMembers.map((m) => (
                    <label key={m.userId} className="flex min-h-11 items-center gap-2 text-xs md:min-h-8">
                      <Checkbox
                        checked={rulePoolIds.includes(m.userId)}
                        onCheckedChange={(checked) => {
                          setRulePoolIds((prev) =>
                            checked === true
                              ? prev.includes(m.userId)
                                ? prev
                                : [...prev, m.userId]
                              : prev.filter((id) => id !== m.userId),
                          );
                        }}
                      />
                      <span>{m.displayName ?? m.email}</span>
                    </label>
                  ))}
                </div>
              </fieldset>
            )}

            {createRule.error && <ErrorText>{errorMessage(createRule.error)}</ErrorText>}
            <Button
              type="button"
              size="sm"
              className="min-h-11 md:min-h-8"
              disabled={!canSubmitNewRule}
              data-testid="conversation-routing-rule-submit"
              onClick={() => createRule.mutate()}
            >
              {t('routing.createRule')}
            </Button>
          </div>
        )}

        {rulesQuery.error && <ErrorText>{errorMessage(rulesQuery.error)}</ErrorText>}
        {(toggleRule.error || deleteRule.error || reorderRules.error) && (
          <ErrorText>{errorMessage(toggleRule.error ?? deleteRule.error ?? reorderRules.error)}</ErrorText>
        )}

        {rules.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="conversation-routing-rules-empty">
            {t('routing.rulesEmpty')}
          </p>
        ) : (
          <ul className="space-y-2" data-testid="conversation-routing-rules-list">
            {rules.map((rule, idx) => (
              <li
                key={rule.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border p-3 text-sm"
                data-testid="conversation-routing-rule-row"
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-medium text-foreground">
                      #{idx + 1} {rule.name}
                    </span>
                    <Badge variant={rule.enabled ? 'default' : 'outline'}>
                      {rule.enabled ? t('routing.ruleActive') : t('routing.rulePaused')}
                    </Badge>
                    <Badge variant="outline">
                      {rule.assignMode === 'member' && rule.assigneeUserId
                        ? t('routing.assignToMember', { name: memberNameOf(rule.assigneeUserId) })
                        : rule.poolUserIds.length > 0
                          ? t('routing.assignRoundRobinPool', { count: String(rule.poolUserIds.length) })
                          : t('routing.assignRoundRobinAll')}
                    </Badge>
                  </div>
                  <div className="flex flex-wrap gap-1.5 text-xs text-muted-foreground">
                    {rule.channelProvider && <span>{rule.channelProvider}</span>}
                    {rule.conversationKind && <span>· {t(`kind.${rule.conversationKind}`)}</span>}
                    {rule.keywordTags.length > 0 && (
                      <span>· {t('routing.keywordsSummary', { keywords: rule.keywordTags.join(', ') })}</span>
                    )}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 min-w-11 md:min-h-8 md:min-w-8"
                    disabled={idx === 0 || reorderRules.isPending}
                    aria-label={t('routing.moveUp')}
                    onClick={() => moveRule(idx, -1)}
                  >
                    ↑
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 min-w-11 md:min-h-8 md:min-w-8"
                    disabled={idx === rules.length - 1 || reorderRules.isPending}
                    aria-label={t('routing.moveDown')}
                    onClick={() => moveRule(idx, 1)}
                  >
                    ↓
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    className="min-h-11 md:min-h-8"
                    disabled={toggleRule.isPending}
                    onClick={() => toggleRule.mutate(rule)}
                  >
                    {rule.enabled ? t('routing.pauseRule') : t('routing.resumeRule')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="min-h-11 md:min-h-8 text-destructive"
                    disabled={deleteRule.isPending}
                    onClick={() => deleteRule.mutate(rule.id)}
                  >
                    {t('routing.deleteRule')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Deterministic 7-day workload & overdue digest + Uy AI bottleneck proposals */}
      {digestQuery.error && <ErrorText>{errorMessage(digestQuery.error)}</ErrorText>}
      {digest && (
        <div className="space-y-3 rounded-lg border border-border p-3" data-testid="conversation-workload-digest">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-medium text-foreground">{t('routing.digestTitle')}</h3>
              <p className="text-xs text-muted-foreground">
                {t('routing.digestHint', { days: String(digest.windowDays) })}
              </p>
            </div>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 md:min-h-8"
              disabled={analyzeUy.isPending}
              data-testid="conversation-routing-uy-analyze"
              onClick={() => analyzeUy.mutate()}
            >
              {analyzeUy.isPending ? t('routing.uyAnalyzing') : t('routing.uyAnalyze')}
            </Button>
          </div>

          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            <div className="rounded-md bg-muted/40 p-2.5">
              <div className="text-xs text-muted-foreground">{t('routing.metricOpen')}</div>
              <div className="text-base font-semibold tabular-nums text-foreground">{digest.totalOpen}</div>
            </div>
            <div className="rounded-md bg-muted/40 p-2.5">
              <div className="text-xs text-muted-foreground">{t('routing.metricUnassigned')}</div>
              <div className="text-base font-semibold tabular-nums text-foreground">{digest.totalUnassigned}</div>
            </div>
            <div className="rounded-md bg-muted/40 p-2.5">
              <div className="text-xs text-muted-foreground">{t('routing.metricOverdue')}</div>
              <div className="text-base font-semibold tabular-nums text-foreground">{digest.totalOverdue}</div>
            </div>
            <div className="rounded-md bg-muted/40 p-2.5">
              <div className="text-xs text-muted-foreground">{t('routing.metricMedianReply')}</div>
              <div className="text-base font-semibold tabular-nums text-foreground">
                {digest.medianFirstReplyMinutes !== null
                  ? t('routing.minutesValue', { minutes: String(digest.medianFirstReplyMinutes) })
                  : t('routing.noData')}
              </div>
            </div>
          </div>

          {digest.members.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-xs font-medium text-muted-foreground">{t('routing.memberLoadTitle')}</div>
              <ul className="space-y-1.5">
                {digest.members.map((m) => (
                  <li key={m.userId} className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-medium text-foreground">
                      {m.displayName} {!m.available && `(${t('routing.memberAway')})`}
                    </span>
                    <span className="text-muted-foreground tabular-nums">
                      {t('routing.memberRowStats', {
                        open: String(m.openCount),
                        share: String(m.sharePercent),
                        overdue: String(m.overdueCount),
                        median:
                          m.medianFirstReplyMinutes !== null
                            ? t('routing.minutesValue', { minutes: String(m.medianFirstReplyMinutes) })
                            : t('routing.noData'),
                      })}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {analyzeUy.error && <ErrorText>{errorMessage(analyzeUy.error)}</ErrorText>}
          {approveProposal.error && <ErrorText>{errorMessage(approveProposal.error)}</ErrorText>}

          {uyResult && (
            <div className="space-y-2 rounded-md border border-border bg-muted/30 p-3" data-testid="conversation-routing-uy-result">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">{t('routing.uyDraftBadge')}</Badge>
                {uyResult.status !== 'ok' && (
                  <span className="text-xs text-muted-foreground">
                    {uyResult.status === 'budget_exceeded'
                      ? t('routing.uyBudgetStopped')
                      : uyResult.status === 'ai_off'
                        ? t('routing.uyAiOff')
                        : t('routing.uyUnavailable')}
                  </span>
                )}
              </div>
              {uyResult.summary && <p className="text-sm text-foreground">{uyResult.summary}</p>}
              {uyResult.bottlenecks.length > 0 && (
                <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                  {uyResult.bottlenecks.map((item, i) => (
                    <li key={i}>{item}</li>
                  ))}
                </ul>
              )}
              {uyResult.proposals.length > 0 && (
                <div className="space-y-2 pt-1">
                  {uyResult.proposals.map((prop, idx) => {
                    const approved = approvedProposalIdx.includes(idx);
                    const canApprove =
                      !approved &&
                      (prop.action === 'enable_round_robin_fallback' ||
                        (prop.action === 'create_rule' && prop.suggestedRule !== null));
                    const rulePreview =
                      prop.action === 'create_rule' && prop.suggestedRule
                        ? t('routing.uyPreviewCreateRule', {
                            name: prop.suggestedRule.name,
                            scope: [
                              prop.suggestedRule.channelProvider ?? t('routing.anyOption'),
                              prop.suggestedRule.conversationKind ? t(`kind.${prop.suggestedRule.conversationKind}`) : null,
                            ]
                              .filter(Boolean)
                              .join(' · '),
                            target:
                              prop.suggestedRule.assignMode === 'member' && prop.suggestedRule.assigneeUserId
                                ? memberNameOf(prop.suggestedRule.assigneeUserId)
                                : prop.suggestedRule.poolUserIds.length > 0
                                  ? prop.suggestedRule.poolUserIds.map(memberNameOf).join(', ')
                                  : t('routing.assignRoundRobinAll'),
                          })
                        : prop.action === 'enable_round_robin_fallback'
                          ? t('routing.uyPreviewFallback')
                          : null;
                    return (
                      <div
                        key={idx}
                        className="flex flex-wrap items-start justify-between gap-2 rounded-md border border-border bg-card p-2.5"
                        data-testid="conversation-routing-uy-proposal"
                      >
                        <div className="min-w-0 flex-1 space-y-1">
                          <div className="text-xs font-medium text-foreground">{prop.title}</div>
                          <div className="text-xs text-muted-foreground">{prop.reason}</div>
                          {rulePreview && (
                            <div
                              className="space-y-1 rounded bg-muted/40 px-2 py-1 text-xs text-foreground"
                              data-testid="conversation-routing-uy-preview"
                            >
                              <div>{rulePreview}</div>
                              {prop.action === 'create_rule' && !settingsQuery.data.routingEnabled && (
                                <div className="text-muted-foreground">{t('routing.uyPreviewRoutingOffNote')}</div>
                              )}
                            </div>
                          )}
                        </div>
                        {canApprove ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="outline"
                            className="min-h-11 md:min-h-8"
                            disabled={approveProposal.isPending}
                            data-testid="conversation-routing-uy-approve"
                            onClick={() => approveProposal.mutate({ proposal: prop, idx })}
                          >
                            {t('routing.uyApproveProposal')}
                          </Button>
                        ) : approved ? (
                          <Badge variant="default">{t('routing.uyApproved')}</Badge>
                        ) : null}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
