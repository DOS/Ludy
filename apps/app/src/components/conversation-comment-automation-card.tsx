// SPDX-License-Identifier: AGPL-3.0-only
// Settings card for Facebook/Instagram comment anti-sniping auto-hide and keyword comment-to-DM funnel (#12845, Wave I1).
// CRITICAL PRODUCT & SAFETY INVARIANT:
// - Both org toggles default OFF and require explicit owner/admin opt-in.
// - Auto-DM sends ONLY exact, deterministic, owner-approved fixed text (optional live-validated same-org link).
// - Zero AI free-text auto-send; Dy surfaces tainted suggestions only for explicit owner/admin approval.
// - Vy remains the sole user-facing Q&A / task-dispatch interface (zero coworker chat buttons or drawers).
import { useMutation, useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { useEffect, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  CONVERSATION_COMMENT_ALLOWED_CHANNELS,
  CONVERSATION_COMMENT_COOLDOWN_DEFAULT_HOURS,
  CONVERSATION_COMMENT_COOLDOWN_MAX_HOURS,
  CONVERSATION_COMMENT_COOLDOWN_MIN_HOURS,
  CONVERSATION_COMMENT_MATCH_MODES,
  CONVERSATION_COMMENT_NAME_MAX,
  CONVERSATION_COMMENT_REPLY_TEXT_MAX,
  type ConversationCommentChannel,
  type ConversationCommentLinkKind,
  type ConversationCommentMatchMode,
  type ConversationCommentMineResult,
  type ConversationCommentRuleView,
  type ConversationCommentSettings,
  type ConversationCommentSuggestionView,
  type ConversationCommentTestMatchResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button, buttonVariants } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { Textarea } from '@ludy/ui/components/textarea';
import { ErrorText } from './ui.tsx';
import { activeOrg, activeOrgEpoch, isSameOrgEpoch } from './conversation-drafts.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';

const PLACEHOLDER_PATTERN = /\[[^\]\n]{2,120}\]/;

function hasUnfilledPlaceholder(text: string): boolean {
  return PLACEHOLDER_PATTERN.test(text);
}

function parseKeywordsInput(raw: string): string[] {
  return raw
    .split(/[,\n]+/)
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
}

function encodeLinkTarget(kind: ConversationCommentLinkKind | null, slug: string | null): string {
  return kind && slug ? `${kind}:${slug}` : '';
}

function decodeLinkTarget(value: string): { linkKind: ConversationCommentLinkKind | null; linkSlug: string | null } {
  if (!value) return { linkKind: null, linkSlug: null };
  const idx = value.indexOf(':');
  if (idx <= 0) return { linkKind: null, linkSlug: null };
  const kind = value.slice(0, idx) as ConversationCommentLinkKind;
  const slug = value.slice(idx + 1);
  if ((kind === 'landing_page' || kind === 'bio_page' || kind === 'booking') && slug.length > 0) {
    return { linkKind: kind, linkSlug: slug };
  }
  return { linkKind: null, linkSlug: null };
}

interface RuleFormState {
  id: string | null;
  name: string;
  priority: string;
  matchMode: ConversationCommentMatchMode;
  keywordsText: string;
  replyText: string;
  channels: ConversationCommentChannel[];
  linkValue: string;
  approveNow: boolean;
  enabled: boolean;
}

const EMPTY_FORM: RuleFormState = {
  id: null,
  name: '',
  priority: '10',
  matchMode: 'contains',
  keywordsText: '',
  replyText: '',
  channels: [...CONVERSATION_COMMENT_ALLOWED_CHANNELS],
  linkValue: '',
  approveNow: false,
  enabled: false,
};

interface SuggestionDraftState {
  name: string;
  keywordsText: string;
  replyText: string;
  linkValue: string;
}

export function ConversationCommentAutomationCard({ orgSlug }: { orgSlug: string }) {
  const t = useTranslations('conversations');

  const settingsKey = orpc.conversations.commentSettings.queryKey({ input: {} });
  const rulesKey = orpc.conversations.commentRules.queryKey({ input: {} });
  const targetsKey = orpc.conversations.commentLinkTargets.queryKey({ input: {} });
  const pendingLeadsKey = orpc.conversations.commentLogs.queryKey({
    input: { actionKind: 'auto_hide', leadStatus: 'pending', limit: 100 },
  });
  const optOutsKey = orpc.conversations.commentOptOuts.queryKey({ input: {} });
  const suggestionsKey = orpc.conversations.commentSuggestions.queryKey({ input: {} });

  const settingsQuery = useQuery(orpc.conversations.commentSettings.queryOptions({ input: {} }));
  const rulesQuery = useQuery(orpc.conversations.commentRules.queryOptions({ input: {} }));
  const targetsQuery = useQuery(orpc.conversations.commentLinkTargets.queryOptions({ input: {} }));
  const pendingLeadsQuery = useQuery(
    orpc.conversations.commentLogs.queryOptions({
      input: { actionKind: 'auto_hide', leadStatus: 'pending', limit: 100 },
    }),
  );
  const optOutsQuery = useQuery(orpc.conversations.commentOptOuts.queryOptions({ input: {} }));
  const suggestionsQuery = useQuery(orpc.conversations.commentSuggestions.queryOptions({ input: {} }));

  const [autoHidePhoneEnabled, setAutoHidePhoneEnabled] = useState(false);
  const [autoDmEnabled, setAutoDmEnabled] = useState(false);
  const [cooldownHours, setCooldownHours] = useState(String(CONVERSATION_COMMENT_COOLDOWN_DEFAULT_HOURS));
  const [settingsDirty, setSettingsDirty] = useState(false);

  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<RuleFormState>(EMPTY_FORM);

  const [testInput, setTestInput] = useState('');
  const [testChannel, setTestChannel] = useState<ConversationCommentChannel>('facebook_page');
  const [testResult, setTestResult] = useState<ConversationCommentTestMatchResult | null>(null);

  const [mineNotice, setMineNotice] = useState<ConversationCommentMineResult | null>(null);
  const [suggestionDrafts, setSuggestionDrafts] = useState<Record<string, SuggestionDraftState>>({});

  const syncSettings = (data: ConversationCommentSettings) => {
    setAutoHidePhoneEnabled(data.autoHidePhoneEnabled);
    setAutoDmEnabled(data.autoDmEnabled);
    setCooldownHours(String(data.cooldownHours));
    setSettingsDirty(false);
  };

  useEffect(() => {
    if (settingsQuery.data && !settingsDirty) syncSettings(settingsQuery.data);
  }, [settingsQuery.data, settingsDirty]);

  const parsedCooldown = Number(cooldownHours);
  const settingsInvalid =
    !Number.isInteger(parsedCooldown) ||
    parsedCooldown < CONVERSATION_COMMENT_COOLDOWN_MIN_HOURS ||
    parsedCooldown > CONVERSATION_COMMENT_COOLDOWN_MAX_HOURS;

  const saveSettings = useMutation({
    scope: { id: 'conversation-comment-settings' },
    mutationFn: async () => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const saved = await client.conversations.setCommentSettings({
        autoHidePhoneEnabled,
        autoDmEnabled,
        cooldownHours: parsedCooldown,
      });
      return { org, orgEpoch, saved };
    },
    onSuccess: ({ org, orgEpoch, saved }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      queryClient.setQueryData(settingsKey, saved);
      syncSettings(saved);
    },
  });

  const saveRule = useMutation({
    scope: { id: 'conversation-comment-rules' },
    mutationFn: async () => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const keywords = parseKeywordsInput(form.keywordsText);
      const parsedPriority = Number.parseInt(form.priority, 10);
      const priority = Number.isFinite(parsedPriority) ? Math.min(1000, Math.max(0, parsedPriority)) : 10;
      const { linkKind, linkSlug } = decodeLinkTarget(form.linkValue);
      const shouldEnable = form.approveNow ? form.enabled : false;
      if (form.id) {
        await client.conversations.updateCommentRule({
          id: form.id,
          name: form.name.trim(),
          priority,
          matchMode: form.matchMode,
          keywords,
          replyText: form.replyText.trim(),
          channels: form.channels,
          linkKind,
          linkSlug,
          enabled: shouldEnable,
          reapprove: form.approveNow,
        });
      } else {
        await client.conversations.createCommentRule({
          name: form.name.trim(),
          priority,
          matchMode: form.matchMode,
          keywords,
          replyText: form.replyText.trim(),
          channels: form.channels,
          linkKind,
          linkSlug,
          enabled: shouldEnable,
          approveNow: form.approveNow,
        });
      }
      return { org, orgEpoch };
    },
    onSuccess: async ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: rulesKey }),
        queryClient.invalidateQueries({ queryKey: targetsKey }),
      ]);
      setFormOpen(false);
      setForm(EMPTY_FORM);
    },
  });

  const approveRule = useMutation({
    scope: { id: 'conversation-comment-rules' },
    mutationFn: async (rule: ConversationCommentRuleView) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      await client.conversations.approveCommentRule({ id: rule.id, enabled: true });
      return { org, orgEpoch };
    },
    onSuccess: async ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      await queryClient.invalidateQueries({ queryKey: rulesKey });
    },
  });

  const toggleRuleEnabled = useMutation({
    scope: { id: 'conversation-comment-rules' },
    mutationFn: async (rule: ConversationCommentRuleView) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      await client.conversations.updateCommentRule({
        id: rule.id,
        enabled: !rule.enabled,
      });
      return { org, orgEpoch };
    },
    onSuccess: async ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      await queryClient.invalidateQueries({ queryKey: rulesKey });
    },
  });

  const deleteRule = useMutation({
    scope: { id: 'conversation-comment-rules' },
    mutationFn: async (id: string) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      await client.conversations.deleteCommentRule({ id });
      return { org, orgEpoch };
    },
    onSuccess: async ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      await queryClient.invalidateQueries({ queryKey: rulesKey });
    },
  });

  const runTestMatch = useMutation({
    scope: { id: 'conversation-comment-test' },
    mutationFn: async () => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const res = await client.conversations.testCommentMatch({
        text: testInput.trim(),
        channel: testChannel,
      });
      return { org, orgEpoch, res };
    },
    onSuccess: ({ org, orgEpoch, res }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      setTestResult(res);
    },
  });

  const decideLead = useMutation({
    scope: { id: 'conversation-comment-leads' },
    mutationFn: async ({ logId, status }: { logId: string; status: 'followed_up' | 'dismissed' }) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      await client.conversations.decideCommentLead({ logId, status });
      return { org, orgEpoch };
    },
    onSuccess: async ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      await queryClient.invalidateQueries({ queryKey: pendingLeadsKey });
    },
  });

  const removeOptOut = useMutation({
    scope: { id: 'conversation-comment-optouts' },
    mutationFn: async (id: string) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      await client.conversations.removeCommentOptOut({ id });
      return { org, orgEpoch };
    },
    onSuccess: async ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      await queryClient.invalidateQueries({ queryKey: optOutsKey });
    },
  });

  const mineSuggestions = useMutation({
    scope: { id: 'conversation-comment-mine' },
    mutationFn: async () => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const res = await client.conversations.mineCommentSuggestions({ days: 14 });
      return { org, orgEpoch, res };
    },
    onSuccess: async ({ org, orgEpoch, res }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      setMineNotice(res);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: suggestionsKey }),
        queryClient.invalidateQueries({ queryKey: settingsKey }),
      ]);
    },
  });

  const approveSuggestion = useMutation({
    scope: { id: 'conversation-comment-suggestions' },
    mutationFn: async (suggestion: ConversationCommentSuggestionView) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const draft = suggestionDrafts[suggestion.id];
      const name = (draft?.name ?? suggestion.title).trim();
      const keywords = parseKeywordsInput(draft?.keywordsText ?? suggestion.keywords.join(', '));
      const replyText = (draft?.replyText ?? suggestion.suggestedReply).trim();
      const { linkKind, linkSlug } = decodeLinkTarget(draft?.linkValue ?? '');
      await client.conversations.approveCommentSuggestion({
        id: suggestion.id,
        name,
        keywords,
        matchMode: suggestion.matchMode,
        replyText,
        channels: suggestion.channels.length > 0 ? suggestion.channels : [...CONVERSATION_COMMENT_ALLOWED_CHANNELS],
        linkKind,
        linkSlug,
        enabled: true,
      });
      return { org, orgEpoch };
    },
    onSuccess: async ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: rulesKey }),
        queryClient.invalidateQueries({ queryKey: suggestionsKey }),
      ]);
    },
  });

  const dismissSuggestion = useMutation({
    scope: { id: 'conversation-comment-suggestions' },
    mutationFn: async (id: string) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      await client.conversations.dismissCommentSuggestion({ id });
      return { org, orgEpoch };
    },
    onSuccess: async ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      await queryClient.invalidateQueries({ queryKey: suggestionsKey });
    },
  });

  const heading = (
    <h2 id="conversation-comment-automation" className="text-sm font-medium text-muted-foreground">
      {t('commentAutomation.title')}
    </h2>
  );

  if (settingsQuery.isError) {
    return (
      <Card className="block space-y-2 p-4" data-testid="conversation-comment-automation-error">
        {heading}
        <ErrorText>{errorMessage(settingsQuery.error)}</ErrorText>
        <Button type="button" size="sm" variant="outline" className="min-h-11 md:min-h-9" onClick={() => void settingsQuery.refetch()}>
          {t('retention.retry')}
        </Button>
      </Card>
    );
  }
  if (!settingsQuery.data) return null;

  const rules = rulesQuery.data?.rules ?? [];
  const targets = targetsQuery.data?.targets ?? [];
  const counts = pendingLeadsQuery.data?.counts ?? { autoHidden7d: 0, privateReplies7d: 0, pendingPhoneLeads: 0 };
  const pendingLeads = pendingLeadsQuery.data?.logs ?? [];
  const optOuts = optOutsQuery.data?.optOuts ?? [];
  const canManageOptOuts = optOutsQuery.data?.canManage ?? false;
  const suggestions = suggestionsQuery.data?.suggestions ?? [];
  const anyEnabled = settingsQuery.data.autoHidePhoneEnabled || settingsQuery.data.autoDmEnabled;

  const openNewRule = () => {
    setForm({
      ...EMPTY_FORM,
      priority: String(rules.length * 10 + 10),
    });
    setFormOpen(true);
  };

  const openEditRule = (rule: ConversationCommentRuleView) => {
    setForm({
      id: rule.id,
      name: rule.name,
      priority: String(rule.priority),
      matchMode: rule.matchMode,
      keywordsText: rule.keywords.join(', '),
      replyText: rule.replyText,
      channels: [...rule.channels],
      linkValue: encodeLinkTarget(rule.linkKind, rule.linkSlug),
      approveNow: rule.approved,
      enabled: rule.enabled,
    });
    setFormOpen(true);
  };

  const toggleFormChannel = (channel: ConversationCommentChannel) => {
    setForm((prev) => ({
      ...prev,
      channels: prev.channels.includes(channel)
        ? prev.channels.filter((c) => c !== channel)
        : [...prev.channels, channel],
    }));
  };

  const formKeywords = parseKeywordsInput(form.keywordsText);
  const formHasPlaceholder = hasUnfilledPlaceholder(form.replyText);
  const formInvalid =
    form.name.trim() === '' ||
    formKeywords.length === 0 ||
    form.replyText.trim() === '' ||
    form.channels.length === 0 ||
    (form.approveNow && formHasPlaceholder);

  return (
    <Card className="block space-y-5 p-4" data-testid="conversation-comment-automation">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {heading}
        <Badge variant={anyEnabled ? 'default' : 'secondary'} data-testid="conversation-comment-status">
          {anyEnabled ? t('commentAutomation.statusOn') : t('commentAutomation.statusOff')}
        </Badge>
      </div>
      <p className="text-xs text-muted-foreground">{t('commentAutomation.hint')}</p>

      {/* 7-day summary counters */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3" data-testid="conversation-comment-counts">
        <div className="rounded-md border border-border/70 p-2.5">
          <p className="text-xs text-muted-foreground">{t('commentAutomation.countHidden7d')}</p>
          <p className="mt-0.5 text-base font-semibold text-foreground">{counts.autoHidden7d}</p>
        </div>
        <div className="rounded-md border border-border/70 p-2.5">
          <p className="text-xs text-muted-foreground">{t('commentAutomation.countDm7d')}</p>
          <p className="mt-0.5 text-base font-semibold text-foreground">{counts.privateReplies7d}</p>
        </div>
        <div className="rounded-md border border-border/70 p-2.5">
          <p className="text-xs text-muted-foreground">{t('commentAutomation.countPendingLeads')}</p>
          <p className="mt-0.5 text-base font-semibold text-foreground">{counts.pendingPhoneLeads}</p>
        </div>
      </div>

      {/* Global opt-in toggles & cooldown */}
      <div className="space-y-3 rounded-lg border border-border/70 p-3">
        <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
          <Checkbox
            checked={autoHidePhoneEnabled}
            data-testid="conversation-comment-autohide-toggle"
            onCheckedChange={(checked) => {
              setSettingsDirty(true);
              setAutoHidePhoneEnabled(checked === true);
            }}
          />
          <span>{t('commentAutomation.autoHideLabel')}</span>
        </label>

        <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
          <Checkbox
            checked={autoDmEnabled}
            data-testid="conversation-comment-autodm-toggle"
            onCheckedChange={(checked) => {
              setSettingsDirty(true);
              setAutoDmEnabled(checked === true);
            }}
          />
          <span>{t('commentAutomation.autoDmLabel')}</span>
        </label>

        <div className="max-w-xs space-y-1">
          <label htmlFor="comment-dm-cooldown-hours" className="block text-xs font-medium text-foreground">
            {t('commentAutomation.cooldownLabel')}
          </label>
          <Input
            id="comment-dm-cooldown-hours"
            type="number"
            min={CONVERSATION_COMMENT_COOLDOWN_MIN_HOURS}
            max={CONVERSATION_COMMENT_COOLDOWN_MAX_HOURS}
            value={cooldownHours}
            data-testid="conversation-comment-cooldown"
            onChange={(e) => {
              setSettingsDirty(true);
              setCooldownHours(e.target.value);
            }}
          />
        </div>

        <p className="text-xs text-muted-foreground">{t('commentAutomation.guardNote')}</p>
        {settingsInvalid && <ErrorText>{t('commentAutomation.settingsInvalid')}</ErrorText>}
        {saveSettings.error && <ErrorText>{errorMessage(saveSettings.error)}</ErrorText>}
        <Button
          type="button"
          size="sm"
          className="min-h-11 md:min-h-9"
          disabled={!settingsDirty || settingsInvalid || saveSettings.isPending}
          data-testid="conversation-comment-save-settings"
          onClick={() => saveSettings.mutate()}
        >
          {t('commentAutomation.saveSettings')}
        </Button>
      </div>

      {/* Keyword comment-to-DM rules */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-foreground">{t('commentAutomation.rulesTitle')}</h3>
          <Button
            type="button"
            size="sm"
            variant={formOpen ? 'outline' : 'default'}
            className="min-h-11 md:min-h-9"
            data-testid="conversation-comment-add-rule"
            onClick={() => (formOpen ? setFormOpen(false) : openNewRule())}
          >
            {formOpen ? t('commentAutomation.cancelForm') : t('commentAutomation.addRule')}
          </Button>
        </div>

        {formOpen && (
          <div className="space-y-3 rounded-lg border border-border p-3" data-testid="conversation-comment-rule-form">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1 sm:col-span-2">
                <label htmlFor="comment-rule-name" className="block text-xs font-medium text-foreground">
                  {t('commentAutomation.ruleNameLabel')}
                </label>
                <Input
                  id="comment-rule-name"
                  maxLength={CONVERSATION_COMMENT_NAME_MAX}
                  value={form.name}
                  placeholder={t('commentAutomation.ruleNamePlaceholder')}
                  data-testid="conversation-comment-rule-name"
                  onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="comment-rule-match-mode" className="block text-xs font-medium text-foreground">
                  {t('commentAutomation.matchModeLabel')}
                </label>
                <NativeSelect
                  id="comment-rule-match-mode"
                  value={form.matchMode}
                  data-testid="conversation-comment-rule-mode"
                  onChange={(e) => setForm((prev) => ({ ...prev, matchMode: e.target.value as ConversationCommentMatchMode }))}
                >
                  {CONVERSATION_COMMENT_MATCH_MODES.map((m) => (
                    <option key={m} value={m}>
                      {t(`commentAutomation.matchMode_${m}`)}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor="comment-rule-keywords" className="block text-xs font-medium text-foreground">
                {t('commentAutomation.keywordsLabel')}
              </label>
              <Input
                id="comment-rule-keywords"
                value={form.keywordsText}
                placeholder={t('commentAutomation.keywordsPlaceholder')}
                data-testid="conversation-comment-rule-keywords"
                onChange={(e) => setForm((prev) => ({ ...prev, keywordsText: e.target.value }))}
              />
            </div>

            <div className="space-y-1">
              <label htmlFor="comment-rule-reply" className="block text-xs font-medium text-foreground">
                {t('commentAutomation.replyTextLabel')}
              </label>
              <Textarea
                id="comment-rule-reply"
                rows={3}
                maxLength={CONVERSATION_COMMENT_REPLY_TEXT_MAX}
                value={form.replyText}
                placeholder={t('commentAutomation.replyTextPlaceholder')}
                data-testid="conversation-comment-rule-reply"
                onChange={(e) => setForm((prev) => ({ ...prev, replyText: e.target.value }))}
              />
              {formHasPlaceholder && <p className="text-xs text-warning">{t('commentAutomation.placeholderHint')}</p>}
            </div>

            <div className="space-y-1">
              <label htmlFor="comment-rule-link-target" className="block text-xs font-medium text-foreground">
                {t('commentAutomation.linkTargetLabel')}
              </label>
              <NativeSelect
                id="comment-rule-link-target"
                value={form.linkValue}
                data-testid="conversation-comment-rule-link"
                onChange={(e) => setForm((prev) => ({ ...prev, linkValue: e.target.value }))}
              >
                <option value="">{t('commentAutomation.linkTargetNone')}</option>
                {targets.map((tgt) => (
                  <option key={`${tgt.kind}:${tgt.slug}`} value={`${tgt.kind}:${tgt.slug}`}>
                    {`${tgt.label} (${tgt.path})`}
                  </option>
                ))}
              </NativeSelect>
              <p className="text-xs text-muted-foreground">{t('commentAutomation.linkTargetHint')}</p>
            </div>

            <div className="flex flex-wrap items-center gap-4">
              {CONVERSATION_COMMENT_ALLOWED_CHANNELS.map((channel) => (
                <label key={channel} className="flex min-h-11 items-center gap-2 text-xs md:min-h-8">
                  <Checkbox
                    checked={form.channels.includes(channel)}
                    onCheckedChange={() => toggleFormChannel(channel)}
                  />
                  <span>{t(`commentAutomation.channel_${channel}`)}</span>
                </label>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-4">
              <label className="flex min-h-11 items-center gap-2 text-xs md:min-h-8">
                <Checkbox
                  checked={form.approveNow}
                  data-testid="conversation-comment-rule-approve-now"
                  onCheckedChange={(checked) => {
                    const approved = checked === true;
                    setForm((prev) => ({ ...prev, approveNow: approved, enabled: approved ? prev.enabled : false }));
                  }}
                />
                <span>{t('commentAutomation.approveNowLabel')}</span>
              </label>
              <label className="flex min-h-11 items-center gap-2 text-xs md:min-h-8">
                <Checkbox
                  checked={form.enabled}
                  disabled={!form.approveNow}
                  data-testid="conversation-comment-rule-enabled"
                  onCheckedChange={(checked) => setForm((prev) => ({ ...prev, enabled: checked === true }))}
                />
                <span>{t('commentAutomation.enableRuleLabel')}</span>
              </label>
            </div>

            {saveRule.error && <ErrorText>{errorMessage(saveRule.error)}</ErrorText>}
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                className="min-h-11 md:min-h-9"
                disabled={formInvalid || saveRule.isPending}
                data-testid="conversation-comment-rule-submit"
                onClick={() => saveRule.mutate()}
              >
                {form.id ? t('commentAutomation.saveRule') : t('commentAutomation.createRule')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 md:min-h-9"
                onClick={() => setFormOpen(false)}
              >
                {t('commentAutomation.cancelForm')}
              </Button>
            </div>
          </div>
        )}

        {approveRule.error && <ErrorText>{errorMessage(approveRule.error)}</ErrorText>}
        {toggleRuleEnabled.error && <ErrorText>{errorMessage(toggleRuleEnabled.error)}</ErrorText>}
        {deleteRule.error && <ErrorText>{errorMessage(deleteRule.error)}</ErrorText>}

        {rules.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="conversation-comment-rules-empty">
            {t('commentAutomation.rulesEmpty')}
          </p>
        ) : (
          <ul className="space-y-2" data-testid="conversation-comment-rule-list">
            {rules.map((rule) => (
              <li
                key={rule.id}
                className="space-y-2 rounded-md border border-border bg-card p-3 text-sm"
                data-testid="conversation-comment-rule-item"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">{rule.name}</span>
                    <Badge variant={rule.approved ? 'default' : 'secondary'}>
                      {rule.approved ? t('commentAutomation.approvedBadge') : t('commentAutomation.unapprovedBadge')}
                    </Badge>
                    <Badge variant={rule.enabled ? 'default' : 'outline'}>
                      {rule.enabled ? t('commentAutomation.ruleOn') : t('commentAutomation.ruleOff')}
                    </Badge>
                    <Badge variant="outline">{t(`commentAutomation.matchMode_${rule.matchMode}`)}</Badge>
                    {rule.linkKind && rule.linkSlug && (
                      <Badge variant="secondary">
                        {targets.find((tgt) => tgt.kind === rule.linkKind && tgt.slug === rule.linkSlug)?.path ??
                          `${rule.linkKind === 'landing_page' ? '/p/' : rule.linkKind === 'bio_page' ? '/b/' : '/-/b/'}${rule.linkSlug}`}
                      </Badge>
                    )}
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {!rule.approved && (
                      <Button
                        type="button"
                        size="sm"
                        className="min-h-11 md:min-h-8"
                        disabled={approveRule.isPending || hasUnfilledPlaceholder(rule.replyText)}
                        data-testid={`conversation-comment-approve-${rule.id}`}
                        onClick={() => approveRule.mutate(rule)}
                      >
                        {t('commentAutomation.approveAndEnable')}
                      </Button>
                    )}
                    {rule.approved && (
                      <Button
                        type="button"
                        size="sm"
                        variant="outline"
                        className="min-h-11 md:min-h-8"
                        disabled={toggleRuleEnabled.isPending}
                        onClick={() => toggleRuleEnabled.mutate(rule)}
                      >
                        {rule.enabled ? t('commentAutomation.disableRule') : t('commentAutomation.enableRule')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 md:min-h-8"
                      onClick={() => openEditRule(rule)}
                    >
                      {t('commentAutomation.editRule')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11 text-destructive md:min-h-8"
                      disabled={deleteRule.isPending}
                      onClick={() => deleteRule.mutate(rule.id)}
                    >
                      {t('commentAutomation.deleteRule')}
                    </Button>
                  </div>
                </div>
                <p className="text-xs text-muted-foreground">
                  {t('commentAutomation.keywordsSummary', { keywords: rule.keywords.join(', ') })}
                </p>
                <p className="whitespace-pre-wrap rounded bg-muted/40 p-2 text-xs text-foreground">{rule.replyText}</p>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Dry-run tester */}
      <div className="space-y-2 rounded-lg border border-border/70 p-3" data-testid="conversation-comment-tester">
        <h3 className="text-sm font-medium text-foreground">{t('commentAutomation.testTitle')}</h3>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-4">
          <Input
            className="sm:col-span-2"
            value={testInput}
            aria-label={t('commentAutomation.testInputLabel')}
            placeholder={t('commentAutomation.testInputPlaceholder')}
            data-testid="conversation-comment-test-input"
            onChange={(e) => setTestInput(e.target.value)}
          />
          <NativeSelect
            aria-label={t('commentAutomation.testChannelLabel')}
            value={testChannel}
            onChange={(e) => setTestChannel(e.target.value as ConversationCommentChannel)}
          >
            {CONVERSATION_COMMENT_ALLOWED_CHANNELS.map((c) => (
              <option key={c} value={c}>
                {t(`commentAutomation.channel_${c}`)}
              </option>
            ))}
          </NativeSelect>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 md:min-h-9"
            disabled={testInput.trim() === '' || runTestMatch.isPending}
            data-testid="conversation-comment-test-btn"
            onClick={() => runTestMatch.mutate()}
          >
            {t('commentAutomation.testRun')}
          </Button>
        </div>
        {runTestMatch.error && <ErrorText>{errorMessage(runTestMatch.error)}</ErrorText>}
        {testResult && (
          <div className="space-y-1.5 rounded-md bg-muted/40 p-2.5 text-xs" role="status" data-testid="conversation-comment-test-result">
            <p className="font-medium text-foreground">
              {testResult.containsVietnamesePhone
                ? t('commentAutomation.testPhoneDetected', { count: String(testResult.phoneCount) })
                : t('commentAutomation.testNoPhone')}
            </p>
            {testResult.matchedRule ? (
              <div className="space-y-1">
                <p className="text-foreground">
                  {t('commentAutomation.testMatchedRule', {
                    name: testResult.matchedRule.ruleName,
                    keyword: testResult.matchedRule.matchedKeyword,
                  })}
                </p>
                <p className="whitespace-pre-wrap text-muted-foreground">{testResult.matchedRule.replyPreview}</p>
              </div>
            ) : (
              <p className="text-muted-foreground">{t('commentAutomation.testNoRuleMatch')}</p>
            )}
          </div>
        )}
      </div>

      {/* Pending auto-hidden phone comment leads (strictly zero raw phone numbers) */}
      <div className="space-y-2 rounded-lg border border-border/70 p-3" data-testid="conversation-comment-leads">
        <h3 className="text-sm font-medium text-foreground">{t('commentAutomation.leadsTitle')}</h3>
        <p className="text-xs text-muted-foreground">{t('commentAutomation.leadsHint')}</p>
        {decideLead.error && <ErrorText>{errorMessage(decideLead.error)}</ErrorText>}
        {pendingLeads.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="conversation-comment-leads-empty">
            {t('commentAutomation.leadsEmpty')}
          </p>
        ) : (
          <ul className="space-y-2" data-testid="conversation-comment-lead-list">
            {pendingLeads.map((lead) => (
              <li
                key={lead.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-card p-2.5 text-xs"
                data-testid="conversation-comment-lead-item"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="outline">{lead.channelName || lead.provider}</Badge>
                  <Badge variant="secondary">{t(`commentAutomation.status_${lead.status}`)}</Badge>
                  <span className="text-muted-foreground">{lead.createdAt.slice(0, 16).replace('T', ' ')}</span>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Link
                    to="/$slug/social/inbox"
                    params={{ slug: orgSlug }}
                    search={{ c: lead.conversationId }}
                    className={buttonVariants({ size: 'sm', variant: 'outline', className: 'min-h-11 md:min-h-8' })}
                  >
                    {t('commentAutomation.openLeadInbox')}
                  </Link>
                  <Button
                    type="button"
                    size="sm"
                    className="min-h-11 md:min-h-8"
                    disabled={decideLead.isPending}
                    data-testid={`conversation-comment-lead-followup-${lead.id}`}
                    onClick={() => decideLead.mutate({ logId: lead.id, status: 'followed_up' })}
                  >
                    {t('commentAutomation.markFollowedUp')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="min-h-11 md:min-h-8"
                    disabled={decideLead.isPending}
                    data-testid={`conversation-comment-lead-dismiss-${lead.id}`}
                    onClick={() => decideLead.mutate({ logId: lead.id, status: 'dismissed' })}
                  >
                    {t('commentAutomation.dismissLead')}
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Dy weekly / on-demand uncaptured comment rule suggestions (tainted until owner approves) */}
      <div className="space-y-3 rounded-lg border border-border/70 p-3" data-testid="conversation-comment-suggestions">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium text-foreground">{t('commentAutomation.suggestionsTitle')}</h3>
            <p className="text-xs text-muted-foreground">{t('commentAutomation.suggestionsHint')}</p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 md:min-h-9"
            disabled={mineSuggestions.isPending}
            data-testid="conversation-comment-mine-btn"
            onClick={() => mineSuggestions.mutate()}
          >
            {mineSuggestions.isPending ? t('commentAutomation.miningRunning') : t('commentAutomation.mineButton')}
          </Button>
        </div>

        {mineSuggestions.error && <ErrorText>{errorMessage(mineSuggestions.error)}</ErrorText>}
        {approveSuggestion.error && <ErrorText>{errorMessage(approveSuggestion.error)}</ErrorText>}
        {dismissSuggestion.error && <ErrorText>{errorMessage(dismissSuggestion.error)}</ErrorText>}
        {mineNotice && (
          <p className="text-xs text-muted-foreground" role="status" data-testid="conversation-comment-mine-status">
            {t(`commentAutomation.mineStatus_${mineNotice.status}`, {
              count: String(mineNotice.createdCount),
              scanned: String(mineNotice.scannedComments),
            })}
          </p>
        )}

        {suggestions.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="conversation-comment-suggestions-empty">
            {t('commentAutomation.suggestionsEmpty')}
          </p>
        ) : (
          <ul className="space-y-3" data-testid="conversation-comment-suggestion-list">
            {suggestions.map((s) => {
              const draft = suggestionDrafts[s.id] ?? {
                name: s.title,
                keywordsText: s.keywords.join(', '),
                replyText: s.suggestedReply,
                linkValue: '',
              };
              const updateDraft = (patch: Partial<SuggestionDraftState>) =>
                setSuggestionDrafts((prev) => ({
                  ...prev,
                  [s.id]: { ...draft, ...patch },
                }));

              return (
                <li
                  key={s.id}
                  className="space-y-2 rounded-md border border-border bg-card p-3 text-sm"
                  data-testid="conversation-comment-suggestion-item"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline">{t('commentAutomation.coworkerSales')}</Badge>
                    <Badge variant="secondary">
                      {t('commentAutomation.sampleCount', { count: String(s.sampleCount) })}
                    </Badge>
                    <Badge variant="outline">
                      {s.source === 'ai' ? t('commentAutomation.sourceAi') : t('commentAutomation.sourceDeterministic')}
                    </Badge>
                    <Badge variant="secondary">{t('commentAutomation.taintedBadge')}</Badge>
                  </div>

                  {s.sampleComments.length > 0 && (
                    <div className="space-y-1">
                      <p className="text-xs font-medium text-muted-foreground">{t('commentAutomation.sampleCommentsLabel')}</p>
                      <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                        {s.sampleComments.map((c, idx) => (
                          <li key={idx}>{c}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <Input
                      value={draft.name}
                      aria-label={t('commentAutomation.ruleNameLabel')}
                      maxLength={CONVERSATION_COMMENT_NAME_MAX}
                      onChange={(e) => updateDraft({ name: e.target.value })}
                    />
                    <Input
                      value={draft.keywordsText}
                      aria-label={t('commentAutomation.keywordsLabel')}
                      onChange={(e) => updateDraft({ keywordsText: e.target.value })}
                    />
                  </div>
                  <Textarea
                    rows={2}
                    maxLength={CONVERSATION_COMMENT_REPLY_TEXT_MAX}
                    value={draft.replyText}
                    aria-label={t('commentAutomation.replyTextLabel')}
                    className="min-h-14 text-xs"
                    onChange={(e) => updateDraft({ replyText: e.target.value })}
                  />
                  {hasUnfilledPlaceholder(draft.replyText) && (
                    <p className="text-xs text-warning">{t('commentAutomation.placeholderHint')}</p>
                  )}

                  {targets.length > 0 && (
                    <NativeSelect
                      aria-label={t('commentAutomation.linkTargetLabel')}
                      value={draft.linkValue}
                      onChange={(e) => updateDraft({ linkValue: e.target.value })}
                    >
                      <option value="">{t('commentAutomation.linkTargetNone')}</option>
                      {targets.map((tgt) => (
                        <option key={`${tgt.kind}:${tgt.slug}`} value={`${tgt.kind}:${tgt.slug}`}>
                          {`${tgt.label} (${tgt.path})`}
                        </option>
                      ))}
                    </NativeSelect>
                  )}

                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      size="sm"
                      className="min-h-11 md:min-h-8"
                      disabled={
                        draft.name.trim() === '' ||
                        parseKeywordsInput(draft.keywordsText).length === 0 ||
                        draft.replyText.trim() === '' ||
                        hasUnfilledPlaceholder(draft.replyText) ||
                        approveSuggestion.isPending
                      }
                      data-testid={`conversation-comment-suggestion-approve-${s.id}`}
                      onClick={() => approveSuggestion.mutate(s)}
                    >
                      {t('commentAutomation.approveSuggestion')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 md:min-h-8"
                      disabled={dismissSuggestion.isPending}
                      data-testid={`conversation-comment-suggestion-dismiss-${s.id}`}
                      onClick={() => dismissSuggestion.mutate(s.id)}
                    >
                      {t('commentAutomation.dismissSuggestion')}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {/* Opt-out list */}
      <div className="space-y-2 rounded-lg border border-border/70 p-3" data-testid="conversation-comment-optouts">
        <h3 className="text-sm font-medium text-foreground">{t('commentAutomation.optOutsTitle')}</h3>
        <p className="text-xs text-muted-foreground">{t('commentAutomation.optOutsHint')}</p>
        {removeOptOut.error && <ErrorText>{errorMessage(removeOptOut.error)}</ErrorText>}
        {optOuts.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('commentAutomation.optOutsEmpty')}</p>
        ) : (
          <ul className="space-y-1.5">
            {optOuts.map((o) => (
              <li key={o.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-border/70 px-2.5 py-2 text-xs">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-medium text-foreground">{o.channelName || o.provider}</span>
                  <Badge variant="outline">{`••••${o.hashTail}`}</Badge>
                  <Badge variant="secondary">{t(`commentAutomation.optOutReason_${o.reason}`)}</Badge>
                </div>
                {canManageOptOuts && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    className="min-h-11 text-destructive md:min-h-8"
                    disabled={removeOptOut.isPending}
                    onClick={() => removeOptOut.mutate(o.id)}
                  >
                    {t('commentAutomation.removeOptOut')}
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </div>
    </Card>
  );
}
