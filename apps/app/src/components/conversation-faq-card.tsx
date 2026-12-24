// SPDX-License-Identifier: AGPL-3.0-only
// Settings card for owner-approved fixed keyword/FAQ auto-replies and Uy/Dy weekly repeated-question mining (#12306, Wave E4).
// CRITICAL PRODUCT & SAFETY INVARIANT: Auto-replies send ONLY exact, deterministic, owner-approved fixed text.
// Never sends AI free-text automatically; Uy/Dy only surface tainted pending suggestions for explicit human approval.
// Vy remains the sole user-facing chat/Q&A interface (zero coworker chat buttons or drawers).
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  CONVERSATION_FAQ_ALLOWED_CHANNELS,
  CONVERSATION_FAQ_COOLDOWN_DEFAULT_MINUTES,
  CONVERSATION_FAQ_COOLDOWN_MAX_MINUTES,
  CONVERSATION_FAQ_COOLDOWN_MIN_MINUTES,
  CONVERSATION_FAQ_HUMAN_SILENCE_DEFAULT_MINUTES,
  CONVERSATION_FAQ_HUMAN_SILENCE_MAX_MINUTES,
  CONVERSATION_FAQ_HUMAN_SILENCE_MIN_MINUTES,
  CONVERSATION_FAQ_MATCH_MODES,
  CONVERSATION_FAQ_NAME_MAX,
  CONVERSATION_FAQ_REPLY_TEXT_MAX,
  CONVERSATION_FAQ_STARTER_TEMPLATES,
  type ConversationFaqChannel,
  type ConversationFaqMatchMode,
  type ConversationFaqMineResult,
  type ConversationFaqRuleView,
  type ConversationFaqSettings,
  type ConversationFaqStarterTemplate,
  type ConversationFaqSuggestionView,
  type ConversationFaqTemplateKey,
  type ConversationFaqTestMatchResult,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect } from '@ludy/ui/components/native-select';
import { ErrorText } from './ui.tsx';
import { activeOrg, activeOrgEpoch, isSameOrgEpoch } from './conversation-drafts.tsx';
import { client, errorMessage, orpc, queryClient } from '../lib/api.ts';

const FAQ_PLACEHOLDER_PATTERN = /\[[^\]\n]{2,120}\]/;

function hasUnfilledPlaceholder(text: string): boolean {
  return FAQ_PLACEHOLDER_PATTERN.test(text);
}

function parseKeywordsInput(raw: string): string[] {
  return raw
    .split(/[,\n]+/)
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
}

interface RuleFormState {
  id: string | null;
  updatedAt: string | null;
  name: string;
  priority: string;
  matchMode: ConversationFaqMatchMode;
  keywordsText: string;
  replyText: string;
  channels: ConversationFaqChannel[];
  approveNow: boolean;
  enabled: boolean;
  templateKey: ConversationFaqTemplateKey | null;
}

const EMPTY_FORM: RuleFormState = {
  id: null,
  updatedAt: null,
  name: '',
  priority: '10',
  matchMode: 'contains',
  keywordsText: '',
  replyText: '',
  channels: [...CONVERSATION_FAQ_ALLOWED_CHANNELS],
  approveNow: false,
  enabled: false,
  templateKey: null,
};

interface SuggestionDraftState {
  name: string;
  keywordsText: string;
  replyText: string;
}

export function ConversationFaqCard() {
  const t = useTranslations('conversations');
  const locale = useLocale();
  const isEn = locale === 'en';

  const settingsKey = orpc.conversations.faqSettings.queryKey({ input: {} });
  const rulesKey = orpc.conversations.faqRules.queryKey({ input: {} });
  const suggestionsKey = orpc.conversations.faqSuggestions.queryKey({ input: {} });

  const settingsQuery = useQuery(orpc.conversations.faqSettings.queryOptions({ input: {} }));
  const rulesQuery = useQuery(orpc.conversations.faqRules.queryOptions({ input: {} }));
  const suggestionsQuery = useQuery(orpc.conversations.faqSuggestions.queryOptions({ input: {} }));

  const [enabled, setEnabled] = useState(false);
  const [cooldownMinutes, setCooldownMinutes] = useState(String(CONVERSATION_FAQ_COOLDOWN_DEFAULT_MINUTES));
  const [humanSilenceMinutes, setHumanSilenceMinutes] = useState(String(CONVERSATION_FAQ_HUMAN_SILENCE_DEFAULT_MINUTES));
  const [settingsDirty, setSettingsDirty] = useState(false);

  const [formOpen, setFormOpen] = useState(false);
  const [form, setForm] = useState<RuleFormState>(EMPTY_FORM);

  const [testInput, setTestInput] = useState('');
  const [testChannel, setTestChannel] = useState<ConversationFaqChannel>('facebook_page');
  const [testResult, setTestResult] = useState<ConversationFaqTestMatchResult | null>(null);

  const [mineNotice, setMineNotice] = useState<ConversationFaqMineResult | null>(null);
  const [suggestionDrafts, setSuggestionDrafts] = useState<Record<string, SuggestionDraftState>>({});

  const syncSettings = (data: ConversationFaqSettings) => {
    setEnabled(data.enabled);
    setCooldownMinutes(String(data.cooldownMinutes));
    setHumanSilenceMinutes(String(data.humanSilenceMinutes));
    setSettingsDirty(false);
  };

  useEffect(() => {
    if (settingsQuery.data && !settingsDirty) syncSettings(settingsQuery.data);
  }, [settingsQuery.data, settingsDirty]);

  const parsedCooldown = Number(cooldownMinutes);
  const parsedSilence = Number(humanSilenceMinutes);
  const settingsInvalid =
    !Number.isInteger(parsedCooldown) ||
    parsedCooldown < CONVERSATION_FAQ_COOLDOWN_MIN_MINUTES ||
    parsedCooldown > CONVERSATION_FAQ_COOLDOWN_MAX_MINUTES ||
    !Number.isInteger(parsedSilence) ||
    parsedSilence < CONVERSATION_FAQ_HUMAN_SILENCE_MIN_MINUTES ||
    parsedSilence > CONVERSATION_FAQ_HUMAN_SILENCE_MAX_MINUTES;

  const saveSettings = useMutation({
    scope: { id: 'conversation-faq-settings' },
    mutationFn: async () => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const saved = await client.conversations.setFaqSettings({
        enabled,
        cooldownMinutes: parsedCooldown,
        humanSilenceMinutes: parsedSilence,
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
    scope: { id: 'conversation-faq-rules' },
    mutationFn: async () => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const keywords = parseKeywordsInput(form.keywordsText);
      const parsedPriority = Number.parseInt(form.priority, 10);
      const priority = Number.isFinite(parsedPriority) ? Math.min(1000, Math.max(0, parsedPriority)) : 10;
      const shouldEnable = form.approveNow ? form.enabled : false;
      if (form.id) {
        await client.conversations.updateFaqRule({
          id: form.id,
          name: form.name.trim(),
          priority,
          matchMode: form.matchMode,
          keywords,
          replyText: form.replyText.trim(),
          channels: form.channels,
          enabled: shouldEnable,
          approveNow: form.approveNow,
          ...(form.updatedAt ? { expectedUpdatedAt: form.updatedAt } : {}),
        });
      } else {
        await client.conversations.createFaqRule({
          name: form.name.trim(),
          priority,
          matchMode: form.matchMode,
          keywords,
          replyText: form.replyText.trim(),
          channels: form.channels,
          enabled: shouldEnable,
          approveNow: form.approveNow,
          templateKey: form.templateKey,
        });
      }
      return { org, orgEpoch };
    },
    onSuccess: async ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      await queryClient.invalidateQueries({ queryKey: rulesKey });
      setFormOpen(false);
      setForm(EMPTY_FORM);
    },
  });

  const approveRule = useMutation({
    scope: { id: 'conversation-faq-rules' },
    mutationFn: async (rule: ConversationFaqRuleView) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      await client.conversations.approveFaqRule({
        id: rule.id,
        replyText: rule.replyText,
        enabled: true,
        expectedUpdatedAt: rule.updatedAt,
      });
      return { org, orgEpoch };
    },
    onSuccess: async ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      await queryClient.invalidateQueries({ queryKey: rulesKey });
    },
  });

  const toggleRuleEnabled = useMutation({
    scope: { id: 'conversation-faq-rules' },
    mutationFn: async (rule: ConversationFaqRuleView) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      await client.conversations.updateFaqRule({
        id: rule.id,
        name: rule.name,
        priority: rule.priority,
        matchMode: rule.matchMode,
        keywords: rule.keywords,
        replyText: rule.replyText,
        channels: rule.channels,
        enabled: !rule.enabled,
        expectedUpdatedAt: rule.updatedAt,
      });
      return { org, orgEpoch };
    },
    onSuccess: async ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      await queryClient.invalidateQueries({ queryKey: rulesKey });
    },
  });

  const deleteRule = useMutation({
    scope: { id: 'conversation-faq-rules' },
    mutationFn: async (id: string) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      await client.conversations.deleteFaqRule({ id });
      return { org, orgEpoch };
    },
    onSuccess: async ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      await queryClient.invalidateQueries({ queryKey: rulesKey });
    },
  });

  const runTestMatch = useMutation({
    scope: { id: 'conversation-faq-test' },
    mutationFn: async () => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const res = await client.conversations.testFaqMatch({
        messageText: testInput.trim(),
        channel: testChannel,
        includeInactive: true,
      });
      return { org, orgEpoch, res };
    },
    onSuccess: ({ org, orgEpoch, res }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      setTestResult(res);
    },
  });

  const mineSuggestions = useMutation({
    scope: { id: 'conversation-faq-mine' },
    mutationFn: async () => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const res = await client.conversations.mineFaqSuggestions({ days: 14 });
      return { org, orgEpoch, res };
    },
    onSuccess: async ({ org, orgEpoch, res }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      setMineNotice(res);
      queryClient.setQueryData(suggestionsKey, { suggestions: res.suggestions });
      await queryClient.invalidateQueries({ queryKey: settingsKey });
    },
  });

  const approveSuggestion = useMutation({
    scope: { id: 'conversation-faq-suggestions' },
    mutationFn: async (suggestion: ConversationFaqSuggestionView) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      const draft = suggestionDrafts[suggestion.id];
      const name = (draft?.name ?? suggestion.title).trim();
      const keywords = parseKeywordsInput(draft?.keywordsText ?? suggestion.keywords.join(', '));
      const replyText = (draft?.replyText ?? suggestion.suggestedReply).trim();
      await client.conversations.approveFaqSuggestion({
        id: suggestion.id,
        name,
        keywords,
        matchMode: suggestion.matchMode,
        replyText,
        channels: [...CONVERSATION_FAQ_ALLOWED_CHANNELS],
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
    scope: { id: 'conversation-faq-suggestions' },
    mutationFn: async (id: string) => {
      const org = activeOrg();
      const orgEpoch = activeOrgEpoch();
      await client.conversations.dismissFaqSuggestion({ id });
      return { org, orgEpoch };
    },
    onSuccess: async ({ org, orgEpoch }) => {
      if (!isSameOrgEpoch(org, orgEpoch)) return;
      await queryClient.invalidateQueries({ queryKey: suggestionsKey });
    },
  });

  const heading = <h2 className="text-sm font-medium text-muted-foreground">{t('faq.title')}</h2>;

  if (settingsQuery.isError) {
    return (
      <Card className="block space-y-2 p-4" data-testid="conversation-faq-error">
        {heading}
        <ErrorText>{errorMessage(settingsQuery.error)}</ErrorText>
        <Button type="button" size="sm" variant="outline" onClick={() => void settingsQuery.refetch()}>
          {t('retention.retry')}
        </Button>
      </Card>
    );
  }
  if (!settingsQuery.data) return null;

  const rules = rulesQuery.data?.rules ?? [];
  const suggestions = suggestionsQuery.data?.suggestions ?? [];
  const usedTemplateKeys = new Set(rules.map((r) => r.templateKey).filter((k): k is ConversationFaqTemplateKey => k !== null));

  const openNewRule = () => {
    setForm({
      ...EMPTY_FORM,
      priority: String(rules.length * 10 + 10),
    });
    setFormOpen(true);
  };

  const openStarterTemplate = (tpl: ConversationFaqStarterTemplate) => {
    setForm({
      id: null,
      updatedAt: null,
      name: isEn ? tpl.nameEn : tpl.nameVi,
      priority: String(rules.length * 10 + 10),
      matchMode: tpl.matchMode,
      keywordsText: tpl.keywords.join(', '),
      replyText: isEn ? tpl.replyTextEn : tpl.replyTextVi,
      channels: [...CONVERSATION_FAQ_ALLOWED_CHANNELS],
      approveNow: false,
      enabled: false,
      templateKey: tpl.key,
    });
    setFormOpen(true);
  };

  const openEditRule = (rule: ConversationFaqRuleView) => {
    setForm({
      id: rule.id,
      updatedAt: rule.updatedAt,
      name: rule.name,
      priority: String(rule.priority),
      matchMode: rule.matchMode,
      keywordsText: rule.keywords.join(', '),
      replyText: rule.replyText,
      channels: [...rule.channels],
      approveNow: rule.approved,
      enabled: rule.enabled,
      templateKey: rule.templateKey,
    });
    setFormOpen(true);
  };

  const toggleFormChannel = (channel: ConversationFaqChannel) => {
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
    <Card className="block space-y-5 p-4" data-testid="conversation-faq">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {heading}
        <Badge variant={settingsQuery.data.enabled ? 'default' : 'secondary'} data-testid="conversation-faq-status">
          {settingsQuery.data.enabled ? t('faq.statusOn') : t('faq.statusOff')}
        </Badge>
      </div>
      <p className="text-xs text-muted-foreground">{t('faq.hint')}</p>

      {/* Global FAQ auto-reply settings & anti-loop guardrails */}
      <div className="space-y-3 rounded-lg border border-border/70 p-3">
        <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
          <Checkbox
            checked={enabled}
            data-testid="conversation-faq-enabled"
            onCheckedChange={(checked) => {
              setSettingsDirty(true);
              setEnabled(checked === true);
            }}
          />
          <span>{t('faq.enableLabel')}</span>
        </label>

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor="faq-cooldown-minutes" className="block text-xs font-medium text-foreground">
              {t('faq.cooldownLabel')}
            </label>
            <Input
              id="faq-cooldown-minutes"
              type="number"
              min={CONVERSATION_FAQ_COOLDOWN_MIN_MINUTES}
              max={CONVERSATION_FAQ_COOLDOWN_MAX_MINUTES}
              value={cooldownMinutes}
              data-testid="conversation-faq-cooldown"
              onChange={(e) => {
                setSettingsDirty(true);
                setCooldownMinutes(e.target.value);
              }}
            />
          </div>
          <div className="space-y-1">
            <label htmlFor="faq-human-silence-minutes" className="block text-xs font-medium text-foreground">
              {t('faq.humanSilenceLabel')}
            </label>
            <Input
              id="faq-human-silence-minutes"
              type="number"
              min={CONVERSATION_FAQ_HUMAN_SILENCE_MIN_MINUTES}
              max={CONVERSATION_FAQ_HUMAN_SILENCE_MAX_MINUTES}
              value={humanSilenceMinutes}
              data-testid="conversation-faq-human-silence"
              onChange={(e) => {
                setSettingsDirty(true);
                setHumanSilenceMinutes(e.target.value);
              }}
            />
          </div>
        </div>
        <p className="text-xs text-muted-foreground">{t('faq.guardNote')}</p>

        {settingsInvalid && <ErrorText>{t('faq.settingsInvalid')}</ErrorText>}
        {saveSettings.error && <ErrorText>{errorMessage(saveSettings.error)}</ErrorText>}
        <Button
          type="button"
          size="sm"
          className="min-h-11 md:min-h-9"
          disabled={!settingsDirty || settingsInvalid || saveSettings.isPending}
          data-testid="conversation-faq-save-settings"
          onClick={() => saveSettings.mutate()}
        >
          {t('faq.saveSettings')}
        </Button>
      </div>

      {/* Zero-setup starter templates */}
      <div className="space-y-2">
        <p className="text-xs font-medium text-foreground">{t('faq.startersTitle')}</p>
        <p className="text-xs text-muted-foreground">{t('faq.startersHint')}</p>
        <div className="flex flex-wrap gap-2">
          {CONVERSATION_FAQ_STARTER_TEMPLATES.map((tpl) => (
            <Button
              key={tpl.key}
              type="button"
              size="sm"
              variant="outline"
              className="min-h-11 md:min-h-8"
              data-testid={`conversation-faq-starter-${tpl.key}`}
              onClick={() => openStarterTemplate(tpl)}
            >
              {isEn ? tpl.nameEn : tpl.nameVi}
              {usedTemplateKeys.has(tpl.key) ? ` ✓` : ''}
            </Button>
          ))}
        </div>
      </div>

      {/* FAQ rules list & add/edit form */}
      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-medium text-foreground">{t('faq.rulesTitle')}</h3>
          <Button
            type="button"
            size="sm"
            variant={formOpen ? 'outline' : 'default'}
            className="min-h-11 md:min-h-8"
            data-testid="conversation-faq-add-rule"
            onClick={() => (formOpen ? setFormOpen(false) : openNewRule())}
          >
            {formOpen ? t('faq.cancelForm') : t('faq.addRule')}
          </Button>
        </div>

        {formOpen && (
          <div className="space-y-3 rounded-lg border border-border bg-muted/20 p-3" data-testid="conversation-faq-form">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
              <div className="space-y-1 sm:col-span-2">
                <label htmlFor="faq-rule-name" className="block text-xs font-medium text-foreground">
                  {t('faq.ruleNameLabel')}
                </label>
                <Input
                  id="faq-rule-name"
                  maxLength={CONVERSATION_FAQ_NAME_MAX}
                  value={form.name}
                  placeholder={t('faq.ruleNamePlaceholder')}
                  data-testid="conversation-faq-form-name"
                  onChange={(e) => setForm((p) => ({ ...p, name: e.target.value }))}
                />
              </div>
              <div className="space-y-1">
                <label htmlFor="faq-rule-mode" className="block text-xs font-medium text-foreground">
                  {t('faq.matchModeLabel')}
                </label>
                <NativeSelect
                  id="faq-rule-mode"
                  value={form.matchMode}
                  data-testid="conversation-faq-form-mode"
                  onChange={(e) => setForm((p) => ({ ...p, matchMode: e.target.value as ConversationFaqMatchMode }))}
                >
                  {CONVERSATION_FAQ_MATCH_MODES.map((mode) => (
                    <option key={mode} value={mode}>
                      {t(`faq.matchMode_${mode}`)}
                    </option>
                  ))}
                </NativeSelect>
              </div>
            </div>

            <div className="space-y-1">
              <label htmlFor="faq-rule-keywords" className="block text-xs font-medium text-foreground">
                {t('faq.keywordsLabel')}
              </label>
              <Input
                id="faq-rule-keywords"
                value={form.keywordsText}
                placeholder={t('faq.keywordsPlaceholder')}
                data-testid="conversation-faq-form-keywords"
                onChange={(e) => setForm((p) => ({ ...p, keywordsText: e.target.value }))}
              />
              <p className="text-xs text-muted-foreground">{t('faq.keywordsHint')}</p>
            </div>

            <div className="space-y-1">
              <label htmlFor="faq-rule-reply" className="block text-xs font-medium text-foreground">
                {t('faq.replyTextLabel')}
              </label>
              <textarea
                id="faq-rule-reply"
                rows={3}
                maxLength={CONVERSATION_FAQ_REPLY_TEXT_MAX}
                value={form.replyText}
                placeholder={t('faq.replyTextPlaceholder')}
                data-testid="conversation-faq-form-reply"
                className="w-full rounded-md border border-border bg-card px-3 py-2 text-sm text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                onChange={(e) =>
                  setForm((p) => ({
                    ...p,
                    replyText: e.target.value,
                    approveNow: false,
                    enabled: false,
                  }))
                }
              />
              {formHasPlaceholder && <p className="text-xs text-warning">{t('faq.placeholderHint')}</p>}
            </div>

            <fieldset className="space-y-1">
              <legend className="text-xs font-medium text-foreground">{t('faq.channelsLabel')}</legend>
              <div className="flex flex-wrap gap-4">
                {CONVERSATION_FAQ_ALLOWED_CHANNELS.map((ch) => (
                  <label key={ch} className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
                    <Checkbox
                      checked={form.channels.includes(ch)}
                      onCheckedChange={() => toggleFormChannel(ch)}
                    />
                    <span>{t(`awayReply.channel_${ch}`)}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
              <Checkbox
                checked={form.approveNow}
                disabled={formHasPlaceholder}
                data-testid="conversation-faq-form-approve"
                onCheckedChange={(checked) => {
                  const approved = checked === true;
                  setForm((p) => ({ ...p, approveNow: approved, enabled: approved ? p.enabled : false }));
                }}
              />
              <span>{t('faq.approveNowLabel')}</span>
            </label>

            {form.approveNow && (
              <label className="flex min-h-11 items-center gap-2 text-sm md:min-h-8">
                <Checkbox
                  checked={form.enabled}
                  data-testid="conversation-faq-form-enabled"
                  onCheckedChange={(checked) => setForm((p) => ({ ...p, enabled: checked === true }))}
                />
                <span>{t('faq.ruleEnableLabel')}</span>
              </label>
            )}

            {saveRule.error && <ErrorText>{errorMessage(saveRule.error)}</ErrorText>}
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                className="min-h-11 md:min-h-9"
                disabled={formInvalid || saveRule.isPending}
                data-testid="conversation-faq-form-submit"
                onClick={() => saveRule.mutate()}
              >
                {form.id ? t('faq.saveRule') : t('faq.createRule')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 md:min-h-9"
                onClick={() => setFormOpen(false)}
              >
                {t('cancel')}
              </Button>
            </div>
          </div>
        )}

        {approveRule.error && <ErrorText>{errorMessage(approveRule.error)}</ErrorText>}
        {toggleRuleEnabled.error && <ErrorText>{errorMessage(toggleRuleEnabled.error)}</ErrorText>}
        {deleteRule.error && <ErrorText>{errorMessage(deleteRule.error)}</ErrorText>}

        {rules.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="conversation-faq-empty">
            {t('faq.emptyRules')}
          </p>
        ) : (
          <ul className="space-y-2" data-testid="conversation-faq-rule-list">
            {rules.map((rule) => (
              <li
                key={rule.id}
                className="space-y-2 rounded-lg border border-border/70 p-3 text-sm"
                data-testid="conversation-faq-rule-item"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground">{rule.name}</span>
                    <Badge variant={rule.approved ? 'default' : 'secondary'}>
                      {rule.approved ? t('faq.approvedBadge') : t('faq.pendingApprovalBadge')}
                    </Badge>
                    <Badge variant={rule.enabled ? 'outline' : 'secondary'}>
                      {rule.enabled ? t('faq.statusOn') : t('faq.statusOff')}
                    </Badge>
                    <Badge variant="outline">{t(`faq.matchMode_${rule.matchMode}`)}</Badge>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {!rule.approved && (
                      <Button
                        type="button"
                        size="sm"
                        className="min-h-11 md:min-h-8"
                        disabled={approveRule.isPending || hasUnfilledPlaceholder(rule.replyText)}
                        data-testid={`conversation-faq-approve-${rule.id}`}
                        onClick={() => approveRule.mutate(rule)}
                      >
                        {t('faq.approveAndEnable')}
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
                        {rule.enabled ? t('faq.disableRule') : t('faq.enableRule')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 md:min-h-8"
                      onClick={() => openEditRule(rule)}
                    >
                      {t('faq.editRule')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="min-h-11 md:min-h-8"
                      disabled={deleteRule.isPending}
                      onClick={() => deleteRule.mutate(rule.id)}
                    >
                      {t('faq.deleteRule')}
                    </Button>
                  </div>
                </div>
                <div className="flex flex-wrap gap-1">
                  {rule.keywords.map((kw) => (
                    <span key={kw} className="rounded bg-muted px-2 py-0.5 text-xs text-foreground">
                      {kw}
                    </span>
                  ))}
                </div>
                <p className="whitespace-pre-wrap rounded bg-muted/40 p-2 text-xs text-foreground">{rule.replyText}</p>
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* Live deterministic test-match preview */}
      <div className="space-y-2 rounded-lg border border-border/70 p-3" data-testid="conversation-faq-test">
        <h3 className="text-sm font-medium text-foreground">{t('faq.testTitle')}</h3>
        <div className="flex flex-col gap-2 sm:flex-row">
          <Input
            value={testInput}
            placeholder={t('faq.testPlaceholder')}
            aria-label={t('faq.testTitle')}
            data-testid="conversation-faq-test-input"
            onChange={(e) => setTestInput(e.target.value)}
          />
          <NativeSelect
            value={testChannel}
            aria-label={t('faq.channelsLabel')}
            onChange={(e) => setTestChannel(e.target.value as ConversationFaqChannel)}
          >
            {CONVERSATION_FAQ_ALLOWED_CHANNELS.map((ch) => (
              <option key={ch} value={ch}>
                {t(`awayReply.channel_${ch}`)}
              </option>
            ))}
          </NativeSelect>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 shrink-0 md:min-h-9"
            disabled={testInput.trim() === '' || runTestMatch.isPending}
            data-testid="conversation-faq-test-run"
            onClick={() => runTestMatch.mutate()}
          >
            {t('faq.testRun')}
          </Button>
        </div>
        {runTestMatch.error && <ErrorText>{errorMessage(runTestMatch.error)}</ErrorText>}
        {testResult && (
          <div className="space-y-1 rounded bg-muted/40 p-2 text-xs" data-testid="conversation-faq-test-result">
            {testResult.matched ? (
              <>
                <p className="font-medium text-foreground">
                  {t('faq.testMatched', { rule: testResult.ruleName ?? '', keyword: testResult.matchedKeyword ?? '' })}
                </p>
                {testResult.replyText && <p className="whitespace-pre-wrap text-foreground">{testResult.replyText}</p>}
                {!testResult.wouldSend && testResult.skipReason && (
                  <p className="text-warning">{t(`faq.skip_${testResult.skipReason}`)}</p>
                )}
              </>
            ) : (
              <p className="text-muted-foreground">{t('faq.testNoMatch')}</p>
            )}
          </div>
        )}
      </div>

      {/* Uy/Dy weekly repeated-question FAQ suggestions (tainted until owner approves) */}
      <div className="space-y-3 rounded-lg border border-border/70 p-3" data-testid="conversation-faq-suggestions">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-medium text-foreground">{t('faq.suggestionsTitle')}</h3>
            <p className="text-xs text-muted-foreground">{t('faq.suggestionsHint')}</p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            className="min-h-11 md:min-h-9"
            disabled={mineSuggestions.isPending}
            data-testid="conversation-faq-mine-btn"
            onClick={() => mineSuggestions.mutate()}
          >
            {mineSuggestions.isPending ? t('faq.miningRunning') : t('faq.mineButton')}
          </Button>
        </div>

        {mineSuggestions.error && <ErrorText>{errorMessage(mineSuggestions.error)}</ErrorText>}
        {approveSuggestion.error && <ErrorText>{errorMessage(approveSuggestion.error)}</ErrorText>}
        {dismissSuggestion.error && <ErrorText>{errorMessage(dismissSuggestion.error)}</ErrorText>}
        {mineNotice && (
          <p className="text-xs text-muted-foreground" role="status" data-testid="conversation-faq-mine-status">
            {t(`faq.mineStatus_${mineNotice.status}`, {
              count: mineNotice.createdCount,
              scanned: mineNotice.scannedMessages,
            })}
          </p>
        )}

        {suggestions.length === 0 ? (
          <p className="text-xs text-muted-foreground" data-testid="conversation-faq-suggestions-empty">
            {t('faq.suggestionsEmpty')}
          </p>
        ) : (
          <ul className="space-y-3" data-testid="conversation-faq-suggestion-list">
            {suggestions.map((s) => {
              const draft = suggestionDrafts[s.id] ?? {
                name: s.title,
                keywordsText: s.keywords.join(', '),
                replyText: s.suggestedReply,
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
                  data-testid="conversation-faq-suggestion-item"
                >
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline">
                      {s.coworker === 'uy' ? t('faq.coworkerUy') : t('faq.coworkerDy')}
                    </Badge>
                    <Badge variant="secondary">
                      {t('faq.sampleCount', { count: s.sampleCount })}
                    </Badge>
                    <Badge variant="outline">
                      {s.source === 'ai' ? t('faq.sourceAi') : t('faq.sourceDeterministic')}
                    </Badge>
                    <Badge variant="secondary">{t('faq.taintedBadge')}</Badge>
                  </div>

                  {s.sampleQuestions.length > 0 && (
                    <div className="space-y-1">
                      <p className="text-xs font-medium text-muted-foreground">{t('faq.sampleQuestionsLabel')}</p>
                      <ul className="list-disc space-y-0.5 pl-4 text-xs text-muted-foreground">
                        {s.sampleQuestions.map((q, idx) => (
                          <li key={idx}>{q}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    <Input
                      value={draft.name}
                      aria-label={t('faq.ruleNameLabel')}
                      maxLength={CONVERSATION_FAQ_NAME_MAX}
                      onChange={(e) => updateDraft({ name: e.target.value })}
                    />
                    <Input
                      value={draft.keywordsText}
                      aria-label={t('faq.keywordsLabel')}
                      onChange={(e) => updateDraft({ keywordsText: e.target.value })}
                    />
                  </div>
                  <textarea
                    rows={2}
                    maxLength={CONVERSATION_FAQ_REPLY_TEXT_MAX}
                    value={draft.replyText}
                    aria-label={t('faq.replyTextLabel')}
                    className="w-full rounded-md border border-border bg-card px-3 py-2 text-xs text-foreground focus:outline-none focus:ring-2 focus:ring-ring"
                    onChange={(e) => updateDraft({ replyText: e.target.value })}
                  />
                  {hasUnfilledPlaceholder(draft.replyText) && (
                    <p className="text-xs text-warning">{t('faq.placeholderHint')}</p>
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
                      data-testid={`conversation-faq-suggestion-approve-${s.id}`}
                      onClick={() => approveSuggestion.mutate(s)}
                    >
                      {t('faq.approveSuggestion')}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      className="min-h-11 md:min-h-8"
                      disabled={dismissSuggestion.isPending}
                      data-testid={`conversation-faq-suggestion-dismiss-${s.id}`}
                      onClick={() => dismissSuggestion.mutate(s.id)}
                    >
                      {t('faq.dismissSuggestion')}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </Card>
  );
}
