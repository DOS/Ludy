// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useLocale, useTranslations } from 'use-intl';
import {
  EMAIL_AB_DEFAULT_SPLIT_PERCENT,
  EMAIL_AB_DEFAULT_WAIT_HOURS,
  EMAIL_AB_MAX_SPLIT_PERCENT,
  EMAIL_AB_MAX_WAIT_HOURS,
  EMAIL_AB_MIN_SPLIT_PERCENT,
  EMAIL_AB_MIN_WAIT_HOURS,
  EMAIL_AB_WINNER_METRICS,
  EMAIL_AI_REWRITE_ACTIONS,
  EMAIL_CAMPAIGN_MERGE_FIELDS,
  EMAIL_CAMPAIGN_TEST_SEND_MAX_EXTERNAL,
  EMAIL_TEMPLATE_LOCALES,
  isMailAddress,
  lintEmailCampaignContent,
  type EmailAbWinner,
  type EmailAbWinnerMetric,
  type EmailAiRewriteAction,
  type EmailBlock,
  type EmailCampaign,
  type EmailCampaignAiSummaryResult,
  type EmailPreviewTicketInput,
  type EmailTemplateLocale,
  type EmailTopic,
  type LocalizationPack,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { DisclosureCard } from '@ludy/ui/components/disclosure-card';
import { InfoPopover } from '@ludy/ui/components/info-popover';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { SegmentedControl, SegmentedControlItem } from '@ludy/ui/components/segmented-control';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { StatCard } from '@ludy/ui/components/stat-card';
import { Switch } from '@ludy/ui/components/switch';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton } from './ai-action-button.tsx';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { EmailBlockComposer, type EmailHeaderMergeTracker, type PreviewViewport } from './email-block-composer.tsx';
import { EmailLintChecklist } from './email-lint-checklist.tsx';
import { EmailTemplatePicker, type EmailTemplateSeed } from './email-template-picker.tsx';
import { EmailUtmDetailBadge, EmailUtmSection, buildUtmSavePayload, hasInvalidUtmInputs } from './email-utm-section.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { CardSkeleton, Empty, ErrorText, Field } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { errorMessage, fetchEmailPreviewTicket, isTrustedEmailPreviewUrl, orpc, queryClient } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import {
  aggregateRankedCampaignLinks,
  buildCampaignMetricsCsv,
  campaignMetricsCsvFilename,
} from '../lib/email-campaign-csv.ts';
import { resolveEmailDefaultPack, resolveEmailDefaultSiteUrl } from '../lib/email-defaults.ts';
import { isSameOrgForCache } from '../lib/optimistic-session.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';
import { cn } from '@ludy/ui/lib/utils';

export function defaultCampaignBlocks(
  locale: EmailTemplateLocale = 'vi',
  localizationPack?: LocalizationPack,
): EmailBlock[] {
  const defaultUrl = resolveEmailDefaultSiteUrl({
    localizationPack: localizationPack ?? (locale === 'en' ? 'global' : undefined),
  });
  if (locale === 'en') {
    return [
      { type: 'heading', level: 2, text: 'News for {{recipient_name}}' },
      { type: 'text', text: 'Hi {{recipient_name}},\n\nHere is the latest update from {{org_name}}.' },
      { type: 'button', label: 'Learn more', url: defaultUrl },
    ];
  }
  return [
    { type: 'heading', level: 2, text: 'Tin mới dành cho {{recipient_name}}' },
    { type: 'text', text: 'Xin chào {{recipient_name}},\n\nĐây là bản tin từ {{org_name}}.' },
    { type: 'button', label: 'Tìm hiểu thêm', url: defaultUrl },
  ];
}

const refreshCampaigns = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.email.campaigns.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.email.campaign.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.email.campaignLinkAnalytics.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.email.marketingStatus.key() });
};

export function toDatetimeLocalValue(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatSlotHour(hour: number): string {
  return `${String(Math.max(0, Math.min(23, Math.trunc(hour)))).padStart(2, '0')}:00`;
}

function stripQcPrefixUi(raw: string): string {
  let s = raw.trimStart();
  while (s.slice(0, 4).toLowerCase() === '[qc]') {
    s = s.slice(4).trimStart();
  }
  return s;
}

function readFirstButton(blocks: readonly EmailBlock[]): { label: string; url: string } {
  const b = blocks.find((item) => item.type === 'button');
  return b && b.type === 'button' ? { label: b.label, url: b.url } : { label: '', url: '' };
}

function parseTestExternalEmails(raw: string): {
  valid: string[];
  invalid: string[];
  tooMany: boolean;
} {
  const tokens = raw
    .split(/[\s,;]+/)
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);
  const unique = [...new Set(tokens)];
  const valid: string[] = [];
  const invalid: string[] = [];
  for (const email of unique) {
    if (isMailAddress(email)) {
      valid.push(email);
    } else {
      invalid.push(email);
    }
  }
  return {
    valid,
    invalid,
    tooMany: valid.length > EMAIL_CAMPAIGN_TEST_SEND_MAX_EXTERNAL,
  };
}

function formatPercentRate(numerator: number, denominator: number): string {
  if (denominator <= 0) return '0.0';
  return ((numerator / denominator) * 100).toFixed(1);
}

const AB_WINNER_REASON_KEYS = [
  'higher_click_rate',
  'click_tie_fallback_delivered_rate',
  'higher_delivered_rate',
  'click_tracking_off_delivered_rate',
  'tie_default_a',
  'click_tracking_off_tie_default_a',
  'manual_pick',
] as const;

type AbWinnerReasonKey = (typeof AB_WINNER_REASON_KEYS)[number];

function toAbWinnerReasonKey(raw: string | null | undefined): AbWinnerReasonKey | null {
  if (!raw) return null;
  if (raw.startsWith('manual_pick')) return 'manual_pick';
  return (AB_WINNER_REASON_KEYS as readonly string[]).includes(raw) ? (raw as AbWinnerReasonKey) : null;
}

// What a person decides on when they submit or approve a campaign: who it says it is from, where replies go, and whether the marketing coworker drafted it (DESIGN.md 5.6, #8204, #9834).
export function CampaignSenderSummary({
  campaign,
  conversationAddress,
  orgSlug,
}: {
  campaign: Pick<EmailCampaign, 'fromLocalPart' | 'replyTo' | 'aiDrafted'> & { status?: EmailCampaign['status'] };
  conversationAddress?: string | null | undefined;
  orgSlug?: string | undefined;
}) {
  const t = useTranslations('email.campaigns');
  const tSurface = useTranslations('proposalSurface');
  const marketingName = useCoworkerNames().marketing;
  const isUnapproved = campaign.status === undefined || campaign.status === 'draft' || campaign.status === 'in_review';
  const showNoInboxGuide = !campaign.replyTo && conversationAddress === null && Boolean(orgSlug);
  return (
    <div className="space-y-2 rounded-md border border-border p-3 text-sm" data-testid="email-campaign-detail-sender">
      <dl className="grid gap-x-3 gap-y-1 sm:grid-cols-[auto_1fr]">
        <dt className="text-muted-foreground">{t('detailFromLabel')}</dt>
        <dd className="break-all text-foreground">{campaign.fromLocalPart}</dd>
        <dt className="text-muted-foreground">{t('detailReplyToLabel')}</dt>
        <dd className="break-all text-foreground" data-testid={campaign.replyTo ? undefined : conversationAddress ? 'email-campaign-detail-reply-to-default' : undefined}>
          {campaign.replyTo
            ? campaign.replyTo
            : conversationAddress
              ? t('detailReplyToInboxDefault', { address: conversationAddress })
              : t('detailReplyToNone')}
        </dd>
      </dl>
      {showNoInboxGuide && orgSlug && (
        <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" role="note" data-testid="email-campaign-reply-to-setup-guide">
          {t('detailReplyToNoInboxGuide', { name: marketingName })}{' '}
          <a
            href={`/${encodeURIComponent(orgSlug)}/social/inbox`}
            className="inline-flex min-h-11 items-center font-medium text-link underline"
          >
            {t('detailReplyToConnectInbox')}
          </a>
        </p>
      )}
      {campaign.aiDrafted && (
        <ProposalSurface proposed={isUnapproved} className="p-3" role="note" data-testid="email-campaign-detail-ai">
          <CoworkerAttribution
            coworker="marketing"
            badgeLabel={tSurface('draftLabels.draftedBy', { name: marketingName })}
            badgeVariant="proposal"
            source={t('detailAiNote', { name: marketingName })}
            tag="ai"
          />
        </ProposalSurface>
      )}
    </div>
  );
}

export function EmailCampaignsPanel({
  topics,
  role,
  active = true,
  orgSlug,
  localizationPack,
  initialTemplateSeed,
  onTemplateSeedConsumed,
}: {
  topics: readonly EmailTopic[];
  role: 'owner' | 'admin' | 'member';
  active?: boolean;
  orgSlug?: string | undefined;
  localizationPack?: LocalizationPack | undefined;
  initialTemplateSeed?: (EmailTemplateSeed & { key: string }) | null | undefined;
  onTemplateSeedConsumed?: (() => void) | undefined;
}) {
  const effectivePack = resolveEmailDefaultPack(localizationPack);
  const defaultCampaignLocale: EmailTemplateLocale = effectivePack === 'global' ? 'en' : 'vi';
  const t = useTranslations('email.campaigns');
  const tTemplates = useTranslations('email.templates');
  const tUtm = useTranslations('email.utm');
  const tSurface = useTranslations('proposalSurface');
  const tCommon = useTranslations('common');
  const uiLocale: 'vi' | 'en' = useLocale() === 'en' ? 'en' : 'vi';
  const marketingName = useCoworkerNames().marketing;
  const { dateTime } = useFormat();
  const canManage = role === 'owner' || role === 'admin';
  const isOwner = role === 'owner';

  const [composerOpen, setComposerOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingRevision, setEditingRevision] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const activeRef = useRef(active);
  activeRef.current = active;
  const editingIdRef = useRef<string | null>(null);
  editingIdRef.current = editingId;
  const [composerContentGen, setComposerContentGen] = useState(0);
  const composerEpochRef = useRef(0);
  const mergeTrackerRef = useRef<EmailHeaderMergeTracker | null>(null);
  const activeSessionRef = useRef({ slug: orgSlug, mounted: true });
  activeSessionRef.current.slug = orgSlug;
  const settingPendingRef = useRef(0);
  useEffect(() => {
    activeSessionRef.current.mounted = true;
    return () => {
      activeSessionRef.current.mounted = false;
    };
  }, []);
  useEffect(() => {
    if (!active) {
      setComposerOpen(false);
      setSelectedId(null);
    }
  }, [active]);

  const [name, setName] = useState('');
  const [topicId, setTopicId] = useState('');
  const [audienceId, setAudienceId] = useState('');
  const [locale, setLocale] = useState<EmailTemplateLocale>(defaultCampaignLocale);
  const [fromLocalPart, setFromLocalPart] = useState('no-reply');
  const [replyTo, setReplyTo] = useState('');
  const [subject, setSubject] = useState('');
  const [preheader, setPreheader] = useState('');
  const [abEnabled, setAbEnabled] = useState(false);
  const [abSubjectB, setAbSubjectB] = useState('');
  const [abPreheaderB, setAbPreheaderB] = useState('');
  const [abSplitPercent, setAbSplitPercent] = useState(String(EMAIL_AB_DEFAULT_SPLIT_PERCENT));
  const [abWaitHours, setAbWaitHours] = useState(String(EMAIL_AB_DEFAULT_WAIT_HOURS));
  const [abWinnerMetric, setAbWinnerMetric] = useState<EmailAbWinnerMetric>('clicks');
  const [abSubjectBSuggestions, setAbSubjectBSuggestions] = useState<string[]>([]);
  const [utmEnabled, setUtmEnabled] = useState(true);
  const [utmSource, setUtmSource] = useState('');
  const [utmMedium, setUtmMedium] = useState('');
  const [utmCampaign, setUtmCampaign] = useState('');
  const [utmContent, setUtmContent] = useState('');
  const [composerBlocks, setComposerBlocks] = useState<EmailBlock[]>(() => defaultCampaignBlocks(defaultCampaignLocale, effectivePack));
  useEffect(() => {
    if (!composerOpen && editingId === null) {
      setLocale(defaultCampaignLocale);
      setComposerBlocks(defaultCampaignBlocks(defaultCampaignLocale, effectivePack));
    }
  }, [composerOpen, editingId, defaultCampaignLocale, effectivePack]);
  const [aiDrafted, setAiDrafted] = useState(false);
  const [aiBrief, setAiBrief] = useState('');
  const [aiAudienceDesc, setAiAudienceDesc] = useState('');
  const [aiVoice, setAiVoice] = useState('');
  const [aiRewriteAction, setAiRewriteAction] = useState<EmailAiRewriteAction>('shorten');
  const [aiInstruction, setAiInstruction] = useState('');
  const [subjectVariants, setSubjectVariants] = useState<string[]>([]);
  const [aiInputError, setAiInputError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const aiAvailability = useAiAvailability('email');

  const [decisionReason, setDecisionReason] = useState('');
  const [scheduleAt, setScheduleAt] = useState('');
  const [abPickReason, setAbPickReason] = useState('');
  const [testMemberIds, setTestMemberIds] = useState<string[]>([]);
  const [testExternalEmailsInput, setTestExternalEmailsInput] = useState('');
  useEffect(() => {
    setTestMemberIds([]);
    setTestExternalEmailsInput('');
  }, [orgSlug]);
  const [testSendVariant, setTestSendVariant] = useState<EmailAbWinner>('A');
  const [guardResumeReason, setGuardResumeReason] = useState('');
  const [fourEyesThresholdInput, setFourEyesThresholdInput] = useState('500');
  const [monthlyCapInput, setMonthlyCapInput] = useState('');
  const [apiDailyCapInput, setApiDailyCapInput] = useState('1000');
  const [summaryState, setSummaryState] = useState<(EmailCampaignAiSummaryResult & { campaignId: string }) | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;

  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewViewport, setPreviewViewport] = useState<PreviewViewport>('desktop');
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  // The preview of a draft an AI app wrote loads no remote image (the preview page says so itself); this only tells the person why a picture is missing.
  const [previewImagesBlocked, setPreviewImagesBlocked] = useState(false);

  const statusQuery = useQuery(orpc.email.marketingStatus.queryOptions());
  useEffect(() => {
    if (statusQuery.data?.setting.fourEyesAbove !== undefined) {
      setFourEyesThresholdInput(String(statusQuery.data.setting.fourEyesAbove));
    }
  }, [statusQuery.data?.setting.fourEyesAbove]);
  useEffect(() => {
    const cap = statusQuery.data?.setting.monthlySendCap;
    if (cap !== undefined) {
      setMonthlyCapInput(cap === null ? '' : String(cap));
    }
  }, [statusQuery.data?.setting.monthlySendCap]);
  useEffect(() => {
    const cap = statusQuery.data?.setting.apiDailySendCap;
    if (cap !== undefined) {
      setApiDailyCapInput(String(cap));
    }
  }, [statusQuery.data?.setting.apiDailySendCap]);
  const audiencesQuery = useQuery(orpc.email.audiences.queryOptions({ input: { includeArchived: false } }));
  const campaignsQuery = useQuery({
    ...orpc.email.campaigns.queryOptions({ input: {} }),
    refetchInterval: (q) =>
      q.state.data?.campaigns.some((c) => c.status === 'sending' || c.status === 'scheduled') ? 5000 : false,
  });
  const detailQuery = useQuery({
    ...orpc.email.campaign.queryOptions({ input: { id: selectedId ?? '' } }),
    enabled: Boolean(selectedId),
    refetchInterval: (q) =>
      q.state.data?.campaign.status === 'sending' || q.state.data?.campaign.status === 'scheduled' ? 5000 : false,
  });
  const detailStatus = detailQuery.data?.campaign.status;
  const linkAnalyticsQuery = useQuery({
    ...orpc.email.campaignLinkAnalytics.queryOptions({ input: { id: selectedId ?? '' } }),
    enabled: Boolean(selectedId),
    refetchInterval: detailStatus === 'sending' || detailStatus === 'scheduled' ? 5000 : false,
  });
  const approvedCampaign =
    canManage && detailQuery.data?.campaign.status === 'approved' ? detailQuery.data.campaign : null;
  const sendTimeSuggestionQuery = useQuery({
    ...orpc.email.suggestCampaignSendTime.queryOptions({
      input: {
        audienceId: approvedCampaign?.audienceId ?? '',
        ...(approvedCampaign?.id ? { campaignId: approvedCampaign.id } : {}),
        language: uiLocale,
      },
    }),
    enabled: Boolean(approvedCampaign),
    staleTime: 60_000,
  });
  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: canManage,
  });
  const conversationAddress = orgQuery.data ? (orgQuery.data.conversationAddress ?? null) : undefined;
  const domainsQuery = useQuery({
    ...orpc.email.domains.queryOptions(),
    enabled: canManage,
  });

  const createMutation = useMutation(
    orpc.email.createCampaign.mutationOptions({
      onSuccess: (created) => {
        setComposerOpen(false);
        setEditingId(created.id);
        setEditingRevision(created.revision);
        if (activeRef.current) setSelectedId(created.id);
        refreshCampaigns();
        toast(t('savedToast'));
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.email.updateCampaign.mutationOptions({
      onSuccess: (updated) => {
        setComposerOpen(false);
        setEditingRevision(updated.revision);
        if (activeRef.current) setSelectedId(updated.id);
        refreshCampaigns();
        toast(t('savedToast'));
      },
    }),
  );

  const submitMutation = useMutation(
    orpc.email.submitCampaign.mutationOptions({
      onSuccess: () => {
        refreshCampaigns();
        toast(t('submittedToast'));
      },
    }),
  );

  const decideMutation = useMutation(
    orpc.email.decideCampaign.mutationOptions({
      onSuccess: (_res, vars) => {
        setDecisionReason('');
        refreshCampaigns();
        toast(vars.decision === 'approved' ? t('approvedToast') : t('rejectedToast'));
      },
    }),
  );

  const scheduleMutation = useMutation(
    orpc.email.scheduleCampaign.mutationOptions({
      onSuccess: () => {
        setScheduleAt('');
        refreshCampaigns();
        toast(t('scheduledToast'));
      },
    }),
  );

  const pickWinnerMutation = useMutation(
    orpc.email.pickCampaignWinner.mutationOptions({
      onSuccess: (_res, vars) => {
        setAbPickReason('');
        refreshCampaigns();
        toast(t('abPickedToast', { winner: vars.winner }));
      },
    }),
  );

  const pauseMutation = useMutation(
    orpc.email.pauseCampaign.mutationOptions({
      onSuccess: () => {
        refreshCampaigns();
        toast(t('pausedToast'));
      },
    }),
  );

  const resumeMutation = useMutation(
    orpc.email.resumeCampaign.mutationOptions({
      onSuccess: () => {
        refreshCampaigns();
        toast(t('resumedToast'));
      },
    }),
  );

  const cancelMutation = useMutation(
    orpc.email.cancelCampaign.mutationOptions({
      onSuccess: () => {
        refreshCampaigns();
        toast(t('cancelledToast'));
      },
    }),
  );

  const testSendMutation = useMutation(
    orpc.email.testSendCampaign.mutationOptions({
      onSuccess: (res) => {
        setTestExternalEmailsInput('');
        if (res.skippedCount > 0) {
          toast(
            t('testSentWithSkippedToast', {
              count: String(res.queuedCount),
              skipped: String(res.skippedCount),
            }),
          );
        } else {
          toast(t('testSentToast', { count: String(res.queuedCount) }));
        }
      },
    }),
  );

  const updateSettingMutation = useMutation(
    orpc.email.updateMarketingSetting.mutationOptions({
      onMutate: async (vars) => {
        const sessionSlug = activeSessionRef.current.slug;
        settingPendingRef.current += 1;
        await queryClient.cancelQueries({ queryKey: orpc.email.marketingStatus.key() });
        type MarketingStatus = NonNullable<typeof statusQuery.data>;
        type Setting = MarketingStatus['setting'];
        const prevByKey = new Map<
          readonly unknown[],
          {
            fields: Partial<Setting>;
            effectiveMonthlyCap?: number;
          }
        >();
        for (const [key, old] of queryClient.getQueriesData({ queryKey: orpc.email.marketingStatus.key() })) {
          if (!old || typeof old !== 'object' || !('setting' in old) || !('metrics' in old)) continue;
          const prev = old as MarketingStatus;
          prevByKey.set(key, {
            fields: {
              ...(vars.qcLabelEnabled !== undefined ? { qcLabelEnabled: prev.setting.qcLabelEnabled } : {}),
              ...(vars.fourEyesEnabled !== undefined ? { fourEyesEnabled: prev.setting.fourEyesEnabled } : {}),
              ...(vars.fourEyesAbove !== undefined ? { fourEyesAbove: prev.setting.fourEyesAbove } : {}),
              ...(vars.clickTrackingEnabled !== undefined
                ? { clickTrackingEnabled: prev.setting.clickTrackingEnabled }
                : {}),
              ...(vars.openTrackingEnabled !== undefined ? { openTrackingEnabled: prev.setting.openTrackingEnabled } : {}),
              ...(vars.monthlySendCap !== undefined ? { monthlySendCap: prev.setting.monthlySendCap } : {}),
              ...(vars.apiDailySendCap !== undefined ? { apiDailySendCap: prev.setting.apiDailySendCap } : {}),
            },
            ...(vars.monthlySendCap !== undefined && vars.monthlySendCap !== null
              ? { effectiveMonthlyCap: prev.metrics.effectiveMonthlyCap }
              : {}),
          });
        }
        queryClient.setQueriesData({ queryKey: orpc.email.marketingStatus.key() }, (old: unknown) => {
          if (!old || typeof old !== 'object' || !('setting' in old) || !('metrics' in old)) return old;
          const prev = old as MarketingStatus;
          return {
            ...prev,
            setting: {
              ...prev.setting,
              ...(vars.qcLabelEnabled !== undefined ? { qcLabelEnabled: vars.qcLabelEnabled } : {}),
              ...(vars.fourEyesEnabled !== undefined ? { fourEyesEnabled: vars.fourEyesEnabled } : {}),
              ...(vars.fourEyesAbove !== undefined ? { fourEyesAbove: vars.fourEyesAbove } : {}),
              ...(vars.clickTrackingEnabled !== undefined
                ? { clickTrackingEnabled: vars.clickTrackingEnabled }
                : {}),
              ...(vars.openTrackingEnabled !== undefined ? { openTrackingEnabled: vars.openTrackingEnabled } : {}),
              ...(vars.monthlySendCap !== undefined ? { monthlySendCap: vars.monthlySendCap } : {}),
              ...(vars.apiDailySendCap !== undefined ? { apiDailySendCap: vars.apiDailySendCap } : {}),
            },
            metrics:
              vars.monthlySendCap !== undefined && vars.monthlySendCap !== null
                ? { ...prev.metrics, effectiveMonthlyCap: vars.monthlySendCap }
                : prev.metrics,
          };
        });
        return { sessionSlug, prevByKey };
      },
      onError: (_err, _vars, ctx) => {
        if (!isSameOrgForCache(activeSessionRef.current, ctx?.sessionSlug)) return;
        if (!ctx?.prevByKey) return;
        for (const [key, revert] of ctx.prevByKey) {
          queryClient.setQueryData(key, (current: unknown) => {
            if (!current || typeof current !== 'object' || !('setting' in current) || !('metrics' in current)) {
              return current;
            }
            const cur = current as NonNullable<typeof statusQuery.data>;
            return {
              ...cur,
              setting: { ...cur.setting, ...revert.fields },
              ...(revert.effectiveMonthlyCap !== undefined
                ? { metrics: { ...cur.metrics, effectiveMonthlyCap: revert.effectiveMonthlyCap } }
                : {}),
            };
          });
        }
      },
      onSuccess: () => {
        toast(t('settingsSavedToast'));
      },
      onSettled: (_data, _err, _vars, ctx) => {
        settingPendingRef.current = Math.max(0, settingPendingRef.current - 1);
        if (
          isSameOrgForCache(activeSessionRef.current, ctx?.sessionSlug) &&
          settingPendingRef.current === 0
        ) {
          refreshCampaigns();
        }
      },
    }),
  );

  const resumeGuardMutation = useMutation(
    orpc.email.resumeMarketingGuard.mutationOptions({
      onSuccess: () => {
        setGuardResumeReason('');
        refreshCampaigns();
        toast(t('guardResumedToast'));
      },
    }),
  );

  const applyBlocksToComposer = (blocks: readonly EmailBlock[]) => {
    setComposerBlocks([...blocks]);
  };

  const aiDraftMutation = useMutation(
    orpc.email.draftCampaignWithAi.mutationOptions(),
  );

  const aiRewriteMutation = useMutation(
    orpc.email.rewriteCampaignWithAi.mutationOptions(),
  );

  const summarizeMutation = useMutation(
    orpc.email.summarizeCampaignWithAi.mutationOptions(),
  );

  const cloneMutation = useMutation(
    orpc.email.cloneCampaign.mutationOptions({
      onSuccess: (cloned) => {
        refreshCampaigns();
        loadIntoComposer(cloned);
        toast(t('clonedToast'));
      },
    }),
  );

  const openPreview = async (target: EmailPreviewTicketInput) => {
    setPreviewLoading(true);
    setPreviewError(null);
    setPreviewImagesBlocked(target.source === 'campaign' && detail !== undefined && detail.campaign.id === target.campaignId && detail.campaign.aiDrafted);
    try {
      const ticket = await fetchEmailPreviewTicket(target);
      setPreviewUrl(ticket.previewUrl);
    } catch (err) {
      setPreviewError(errorMessage(err));
    } finally {
      setPreviewLoading(false);
    }
  };

  const resetComposer = () => {
    composerEpochRef.current += 1;
    setComposerContentGen((g) => g + 1);
    setEditingId(null);
    setEditingRevision(null);
    setName('');
    setTopicId('');
    setAudienceId('');
    setLocale(defaultCampaignLocale);
    setFromLocalPart('no-reply');
    setReplyTo('');
    setSubject('');
    setPreheader('');
    setAbEnabled(false);
    setAbSubjectB('');
    setAbPreheaderB('');
    setAbSplitPercent(String(EMAIL_AB_DEFAULT_SPLIT_PERCENT));
    setAbWaitHours(String(EMAIL_AB_DEFAULT_WAIT_HOURS));
    setAbWinnerMetric('clicks');
    setAbSubjectBSuggestions([]);
    setUtmEnabled(true);
    setUtmSource('');
    setUtmMedium('');
    setUtmCampaign('');
    setUtmContent('');
    setComposerBlocks(defaultCampaignBlocks(defaultCampaignLocale, effectivePack));
    setAiDrafted(false);
    setAiOpen(false);
    setSubjectVariants([]);
    setAiInputError(null);
    setFormError(null);
  };

  const closeDetailSheet = () => {
    setSelectedId(null);
    setScheduleAt('');
    setTestSendVariant('A');
    setTestExternalEmailsInput('');
    setAbPickReason('');
    setPreviewUrl(null);
    setPreviewViewport('desktop');
    setPreviewError(null);
    setPreviewImagesBlocked(false);
    setSummaryState(null);
    summarizeMutation.reset();
  };

  const openDetailSheet = (id: string) => {
    if (selectedId !== id) {
      setScheduleAt('');
      setTestSendVariant('A');
      setTestExternalEmailsInput('');
      setAbPickReason('');
      setPreviewUrl(null);
      setPreviewViewport('desktop');
      setPreviewError(null);
      setPreviewImagesBlocked(false);
      setSummaryState(null);
      summarizeMutation.reset();
    }
    setSelectedId(id);
  };

  const openNewComposer = () => {
    resetComposer();
    closeDetailSheet();
    setComposerOpen(true);
  };

  const applyTemplateSeed = (seed: EmailTemplateSeed, options?: { setNameIfEmpty?: boolean }) => {
    composerEpochRef.current += 1;
    setComposerContentGen((g) => g + 1);
    if (options?.setNameIfEmpty) {
      setName((prev) => (prev.trim() ? prev : seed.name));
    }
    setLocale(seed.locale);
    setSubject(qcLabelEnabled ? stripQcPrefixUi(seed.subject) : seed.subject);
    setPreheader(seed.preheader);
    applyBlocksToComposer(
      seed.blocks.length > 0 ? structuredClone(seed.blocks) : defaultCampaignBlocks(seed.locale, effectivePack),
    );
    if (seed.aiDrafted) {
      setAiDrafted(true);
    }
    setFormError(null);
  };

  const status = statusQuery.data;
  const setting = status?.setting;
  const metrics = status?.metrics;
  const qcLabelEnabled = setting?.qcLabelEnabled ?? (effectivePack !== 'global');

  const consumedSeedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!active || !initialTemplateSeed) return;
    if (consumedSeedKeyRef.current === initialTemplateSeed.key) return;
    consumedSeedKeyRef.current = initialTemplateSeed.key;
    resetComposer();
    closeDetailSheet();
    setName(initialTemplateSeed.name);
    setLocale(initialTemplateSeed.locale);
    setSubject(qcLabelEnabled ? stripQcPrefixUi(initialTemplateSeed.subject) : initialTemplateSeed.subject);
    setPreheader(initialTemplateSeed.preheader);
    applyBlocksToComposer(
      initialTemplateSeed.blocks.length > 0
        ? structuredClone(initialTemplateSeed.blocks)
        : defaultCampaignBlocks(initialTemplateSeed.locale, effectivePack),
    );
    setAiDrafted(initialTemplateSeed.aiDrafted);
    setComposerOpen(true);
    onTemplateSeedConsumed?.();
  }, [active, initialTemplateSeed, qcLabelEnabled, effectivePack, onTemplateSeedConsumed]);

  const loadIntoComposer = (c: EmailCampaign) => {
    composerEpochRef.current += 1;
    setEditingId(c.id);
    setEditingRevision(c.revision);
    closeDetailSheet();
    setName(c.name);
    setTopicId(c.topicId);
    setAudienceId(c.audienceId);
    setLocale(c.locale);
    setFromLocalPart(c.fromLocalPart);
    setReplyTo(c.replyTo ?? '');
    setSubject(qcLabelEnabled ? stripQcPrefixUi(c.subject) : c.subject);
    setPreheader(c.preheader);
    setAbEnabled(c.abEnabled);
    setAbSubjectB(c.abSubjectB ? (qcLabelEnabled ? stripQcPrefixUi(c.abSubjectB) : c.abSubjectB) : '');
    setAbPreheaderB(c.abPreheaderB ?? '');
    setAbSplitPercent(String(c.abSplitPercent ?? EMAIL_AB_DEFAULT_SPLIT_PERCENT));
    setAbWaitHours(String(c.abWaitHours ?? EMAIL_AB_DEFAULT_WAIT_HOURS));
    setAbWinnerMetric(c.abWinnerMetric ?? 'clicks');
    setAbSubjectBSuggestions([]);
    setUtmEnabled(c.utmEnabled);
    setUtmSource(c.utmSource ?? '');
    setUtmMedium(c.utmMedium ?? '');
    setUtmCampaign(c.utmCampaign ?? '');
    setUtmContent(c.utmContent ?? '');
    applyBlocksToComposer(c.blocks.length > 0 ? c.blocks : defaultCampaignBlocks(c.locale, effectivePack));
    setAiDrafted(c.aiDrafted);
    setAiOpen(false);
    setSubjectVariants([]);
    setAiInputError(null);
    setFormError(null);
    setComposerOpen(true);
  };

  const activeTopics = topics.filter((tp) => !tp.archivedAt);
  const activeAudiences = audiencesQuery.data?.audiences.filter((au) => !au.archivedAt) ?? [];
  const campaigns = campaignsQuery.data?.campaigns ?? [];
  const detail = detailQuery.data;
  const verifiedDomain = domainsQuery.data?.domains.find((d) => d.marketingReady);

  const firstButton = readFirstButton(composerBlocks);
  const ctaUrl = firstButton.url;

  const buildBlocks = (): EmailBlock[] => (composerBlocks.length > 0 ? composerBlocks : defaultCampaignBlocks(locale, effectivePack));

  const handleSave = (e: FormEvent) => {
    e.preventDefault();
    const effectiveSubject = qcLabelEnabled ? stripQcPrefixUi(subject) : subject.trim();
    if (!name.trim() || !topicId || !audienceId || !effectiveSubject) {
      setFormError(t('requiredFieldsError'));
      return;
    }
    const effectiveSubjectB = qcLabelEnabled ? stripQcPrefixUi(abSubjectB) : abSubjectB.trim();
    const parsedSplit = Number.parseInt(abSplitPercent, 10);
    const parsedWait = Number.parseInt(abWaitHours, 10);
    if (
      abEnabled &&
      (!effectiveSubjectB ||
        !Number.isInteger(parsedSplit) ||
        parsedSplit < EMAIL_AB_MIN_SPLIT_PERCENT ||
        parsedSplit > EMAIL_AB_MAX_SPLIT_PERCENT ||
        !Number.isInteger(parsedWait) ||
        parsedWait < EMAIL_AB_MIN_WAIT_HOURS ||
        parsedWait > EMAIL_AB_MAX_WAIT_HOURS)
    ) {
      setFormError(t('abRequiredFieldsError'));
      return;
    }
    if (utmEnabled && hasInvalidUtmInputs({ utmEnabled, utmSource, utmMedium, utmCampaign, utmContent })) {
      setFormError(tUtm('invalidParamError'));
      return;
    }
    setFormError(null);
    const payload = {
      name: name.trim(),
      topicId,
      audienceId,
      locale,
      fromLocalPart: fromLocalPart.trim().toLowerCase() || 'no-reply',
      replyTo: replyTo.trim() || null,
      subject: effectiveSubject,
      preheader: preheader.trim(),
      blocks: buildBlocks(),
      aiDrafted,
      abEnabled,
      ...(abEnabled
        ? {
            abSubjectB: effectiveSubjectB,
            abPreheaderB: abPreheaderB.trim() || null,
            abSplitPercent: parsedSplit,
            abWaitHours: parsedWait,
            abWinnerMetric,
          }
        : {
            abSubjectB: null,
            abPreheaderB: null,
            abSplitPercent: null,
            abWaitHours: null,
            abWinnerMetric: null,
          }),
      ...buildUtmSavePayload({ utmEnabled, utmSource, utmMedium, utmCampaign, utmContent }),
      idempotencyKey: crypto.randomUUID(),
    };
    if (editingId) {
      updateMutation.mutate({
        id: editingId,
        ...payload,
        ...(editingRevision !== null ? { expectedRevision: editingRevision } : {}),
      });
    } else {
      createMutation.mutate(payload);
    }
  };

  const trustedPreviewUrl = previewUrl && isTrustedEmailPreviewUrl(previewUrl) ? previewUrl : null;
  const orgMembers = orgQuery.data?.members ?? [];

  return (
    <div className="space-y-6">
      {status && (
        <Card className="space-y-3 p-4" data-testid="email-marketing-guard-card">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-medium text-foreground">{t('guardTitle')}</h2>
              <Badge variant={setting?.guardPausedAt ? 'destructive' : 'secondary'}>
                {setting?.guardPausedAt ? t('guardStatusPaused') : t('guardStatusHealthy')}
              </Badge>
              <InfoPopover label={t('guardTitle')} title={t('guardTitle')}>
                <div className="space-y-2 text-xs leading-relaxed">
                  <p className="tabular-nums">
                    {t('guardMetricsSummary', {
                      sent: String(metrics?.sentCount ?? 0),
                      complaints: String(metrics?.complaintCount ?? 0),
                      complaintRate: ((metrics?.complaintRate ?? 0) * 100).toFixed(2),
                      bounces: String(metrics?.hardBounceCount ?? 0),
                      bounceRate: ((metrics?.hardBounceRate ?? 0) * 100).toFixed(2),
                      sentToday: String(metrics?.sentToday ?? 0),
                      dailyCap: String(metrics?.effectiveDailyCap ?? 50),
                    })}
                  </p>
                  {metrics && !metrics.complaintsSupported && <p>{t('plainSmtpNotice')}</p>}
                </div>
              </InfoPopover>
            </div>
            <Badge variant="outline" className="tabular-nums">
              {metrics?.sentToday ?? 0} / {metrics?.effectiveDailyCap ?? 50}
            </Badge>
          </div>

          {metrics && (
            <div className="space-y-1.5 rounded-md border border-border bg-muted/30 p-3" data-testid="email-monthly-quota-meter">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex items-center gap-1">
                  <span className="font-medium text-foreground tabular-nums">
                    {t('monthlyQuotaMeterLabel', {
                      sent: String(metrics.sentThisMonth),
                      cap: String(metrics.effectiveMonthlyCap),
                    })}
                  </span>
                  <InfoPopover label={t('monthlyQuotaAriaLabel')} title={t('monthlyQuotaAriaLabel')}>
                    <p>
                      {t(setting?.monthlySendCap === null ? 'monthlyCapDefaultHint' : 'monthlyCapCustomHint', {
                        cap: String(metrics.effectiveMonthlyCap),
                      })}
                    </p>
                  </InfoPopover>
                </div>
                <Badge
                  className="tabular-nums"
                  variant={
                    metrics.sentThisMonth >= metrics.effectiveMonthlyCap
                      ? 'destructive'
                      : metrics.sentThisMonth >= Math.round(metrics.effectiveMonthlyCap * 0.8)
                        ? 'outline'
                        : 'secondary'
                  }
                >
                  {Math.min(100, Math.round((metrics.sentThisMonth / Math.max(1, metrics.effectiveMonthlyCap)) * 100))}%
                </Badge>
              </div>
              <div
                role="progressbar"
                aria-label={t('monthlyQuotaAriaLabel')}
                aria-valuemin={0}
                aria-valuemax={metrics.effectiveMonthlyCap}
                aria-valuenow={Math.min(metrics.sentThisMonth, metrics.effectiveMonthlyCap)}
                className="h-2.5 w-full overflow-hidden rounded-full bg-muted"
              >
                <div
                  className={cn(
                    'h-full rounded-full transition-all',
                    metrics.sentThisMonth >= metrics.effectiveMonthlyCap ? 'bg-destructive' : 'bg-primary',
                  )}
                  style={{
                    width: `${Math.min(100, Math.round((metrics.sentThisMonth / Math.max(1, metrics.effectiveMonthlyCap)) * 100))}%`,
                  }}
                />
              </div>
            </div>
          )}

          {setting?.guardPausedAt && (
            <div className="space-y-3 rounded-md border border-destructive bg-destructive/10 p-3 text-sm text-destructive" role="alert">
              <p className="font-medium">
                {t('guardPausedBanner', { reason: setting.guardPauseReason ? t(`guardReasons.${setting.guardPauseReason}`) : '' })}
              </p>
              {isOwner ? (
                <div className="flex flex-wrap items-end gap-3">
                  <Field label={t('guardResumeReasonLabel')} id="email-guard-resume-reason" className="min-w-64 flex-1">
                    {(control) => (
                      <Input
                        {...control}
                        className="min-h-11 bg-background text-foreground"
                        value={guardResumeReason}
                        placeholder={t('guardResumeReasonPlaceholder')}
                        onChange={(e) => setGuardResumeReason(e.target.value)}
                      />
                    )}
                  </Field>
                  <ConfirmDialog
                    title={t('guardResumeConfirmTitle')}
                    description={t('guardResumeConfirmBody')}
                    confirm={t('guardResumeButton')}
                    cancel={t('cancelAction')}
                    render={<Button type="button" variant="outline" className={TOUCH_BUTTON} disabled={guardResumeReason.trim().length < 3 || resumeGuardMutation.isPending} />}
                    onConfirm={() =>
                      resumeGuardMutation.mutate({
                        reason: guardResumeReason.trim(),
                        idempotencyKey: crypto.randomUUID(),
                      })
                    }
                  >
                    {t('guardResumeButton')}
                  </ConfirmDialog>
                </div>
              ) : (
                <p className="text-xs">{t('guardResumeOwnerOnly')}</p>
              )}
            </div>
          )}

          {canManage && setting && (
            <div className="flex flex-wrap items-center justify-between gap-4 border-t border-border pt-3 text-sm">
              <div className="flex flex-wrap items-center gap-4">
                <label className="flex min-h-[44px] items-center gap-2 text-foreground cursor-pointer">
                  <Checkbox
                    checked={setting.qcLabelEnabled}
                    onCheckedChange={(checked) =>
                      updateSettingMutation.mutate({
                        qcLabelEnabled: checked === true,
                        idempotencyKey: crypto.randomUUID(),
                      })
                    }
                  />
                  <span>{t('qcToggleLabel')}</span>
                </label>
                <label className="flex min-h-[44px] items-center gap-2 text-foreground cursor-pointer">
                  <Checkbox
                    checked={setting.fourEyesEnabled}
                    onCheckedChange={(checked) =>
                      updateSettingMutation.mutate({
                        fourEyesEnabled: checked === true,
                        idempotencyKey: crypto.randomUUID(),
                      })
                    }
                  />
                  <span>{t('fourEyesToggleLabel')}</span>
                </label>
                <div className="flex items-center gap-1.5">
                  <label className="flex min-h-[44px] items-center gap-2 text-foreground cursor-pointer">
                    <Checkbox
                      checked={setting.clickTrackingEnabled}
                      onCheckedChange={(checked) =>
                        updateSettingMutation.mutate({
                          clickTrackingEnabled: checked === true,
                          idempotencyKey: crypto.randomUUID(),
                        })
                      }
                    />
                    <span>{t('clickTrackingToggleLabel')}</span>
                  </label>
                  <Badge variant="outline">PDPL</Badge>
                  <InfoPopover label="PDPL" title={t('clickTrackingToggleLabel')}>
                    {t('clickTrackingPdplNotice')}
                  </InfoPopover>
                </div>
                <div className="flex items-center gap-1.5">
                  <label className="flex min-h-[44px] items-center gap-2 text-foreground cursor-pointer">
                    <Checkbox
                      checked={setting.openTrackingEnabled}
                      data-testid="email-open-tracking-toggle"
                      onCheckedChange={(checked) =>
                        updateSettingMutation.mutate({
                          openTrackingEnabled: checked === true,
                          idempotencyKey: crypto.randomUUID(),
                        })
                      }
                    />
                    <span>{t('openTrackingToggleLabel')}</span>
                  </label>
                  {setting.openTrackingEnabled && (
                    <Badge variant="outline" data-testid="email-open-tracking-mpp-notice">
                      Apple MPP
                    </Badge>
                  )}
                  <InfoPopover label={t('openTrackingInfoLabel')} title={t('openTrackingToggleLabel')}>
                    {setting.openTrackingEnabled ? t('openTrackingMppNotice') : t('openTrackingInfoBody')}
                  </InfoPopover>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <div className="flex items-center gap-2">
                  <Input
                    type="number"
                    min={0}
                    max={1000000}
                    aria-label={t('fourEyesAboveLabel')}
                    className="min-h-11 w-28 tabular-nums"
                    value={fourEyesThresholdInput}
                    onChange={(e) => setFourEyesThresholdInput(e.target.value)}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    className={TOUCH_BUTTON}
                    disabled={updateSettingMutation.isPending}
                    onClick={() => {
                      const parsed = Number.parseInt(fourEyesThresholdInput, 10);
                      if (!Number.isFinite(parsed) || parsed < 0) return;
                      updateSettingMutation.mutate({
                        fourEyesAbove: parsed,
                        idempotencyKey: crypto.randomUUID(),
                      });
                    }}
                  >
                    {t('saveThresholdButton')}
                  </Button>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    type="number"
                    min={1}
                    max={10000000}
                    aria-label={t('monthlyCapAboveLabel')}
                    placeholder={t('monthlyCapPlaceholder', { cap: String(metrics?.effectiveMonthlyCap ?? 10000) })}
                    className="min-h-11 w-32 tabular-nums"
                    data-testid="email-monthly-cap-input"
                    value={monthlyCapInput}
                    onChange={(e) => setMonthlyCapInput(e.target.value)}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    className={TOUCH_BUTTON}
                    data-testid="email-monthly-cap-save"
                    disabled={updateSettingMutation.isPending}
                    onClick={() => {
                      const raw = monthlyCapInput.trim();
                      if (!raw) {
                        updateSettingMutation.mutate({
                          monthlySendCap: null,
                          idempotencyKey: crypto.randomUUID(),
                        });
                        return;
                      }
                      const parsed = Number.parseInt(raw, 10);
                      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 10_000_000) return;
                      updateSettingMutation.mutate({
                        monthlySendCap: parsed,
                        idempotencyKey: crypto.randomUUID(),
                      });
                    }}
                  >
                    {t('saveMonthlyCapButton')}
                  </Button>
                  {setting.monthlySendCap !== null && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={TOUCH_BUTTON}
                      disabled={updateSettingMutation.isPending}
                      onClick={() =>
                        updateSettingMutation.mutate({
                          monthlySendCap: null,
                          idempotencyKey: crypto.randomUUID(),
                        })
                      }
                    >
                      {t('resetMonthlyCapButton')}
                    </Button>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Input
                    type="number"
                    min={1}
                    max={1000000}
                    aria-label={t('apiDailyCapLabel')}
                    className="min-h-11 w-32 tabular-nums"
                    data-testid="email-api-daily-cap-input"
                    value={apiDailyCapInput}
                    onChange={(e) => setApiDailyCapInput(e.target.value)}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    className={TOUCH_BUTTON}
                    data-testid="email-api-daily-cap-save"
                    disabled={updateSettingMutation.isPending}
                    onClick={() => {
                      const parsed = Number.parseInt(apiDailyCapInput.trim(), 10);
                      if (!Number.isFinite(parsed) || parsed < 1 || parsed > 1_000_000) return;
                      updateSettingMutation.mutate({
                        apiDailySendCap: parsed,
                        idempotencyKey: crypto.randomUUID(),
                      });
                    }}
                  >
                    {t('saveApiDailyCapButton')}
                  </Button>
                </div>
              </div>
              <div className="flex w-full flex-wrap items-center justify-between gap-2 border-t border-border pt-3 text-xs text-muted-foreground">
                <span className="tabular-nums" data-testid="email-api-daily-usage-badge">
                  {t('apiDailyUsageLabel', {
                    sent: String(metrics?.apiDailySentToday ?? 0),
                    cap: String(setting.apiDailySendCap),
                  })}
                </span>
                {orgSlug && (
                  <a
                    href={`/${encodeURIComponent(orgSlug)}/settings/connections#org-api-keys`}
                    className="inline-flex min-h-11 items-center font-medium text-link underline"
                    data-testid="email-org-api-keys-link"
                  >
                    {t('manageOrgApiKeysLink')}
                  </a>
                )}
              </div>
              {updateSettingMutation.error && (
                <div className="w-full">
                  <ErrorText>{errorMessage(updateSettingMutation.error)}</ErrorText>
                </div>
              )}
            </div>
          )}
        </Card>
      )}

      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="text-base font-medium text-foreground">{t('listTitle')}</h2>
          <Button type="button" className={TOUCH_BUTTON} onClick={openNewComposer}>
            {t('newButton')}
          </Button>
        </div>

        {cloneMutation.error && <ErrorText>{errorMessage(cloneMutation.error)}</ErrorText>}

        {campaignsQuery.isLoading ? (
          <CardSkeleton />
        ) : campaignsQuery.isError ? (
          <ErrorText>{t('loadError')}</ErrorText>
        ) : campaigns.length === 0 ? (
          <Empty title={t('emptyTitle')} hint={t('emptyHint')} />
        ) : (
          <div className="space-y-2">
            {campaigns.map((camp) => {
              const isUnapprovedAi = camp.aiDrafted && (camp.status === 'draft' || camp.status === 'in_review');
              return (
                <ProposalSurface
                  key={camp.id}
                  proposed={isUnapprovedAi}
                  className="flex flex-wrap items-center justify-between gap-3 p-3"
                  data-testid="email-campaign-card"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    {camp.aiDrafted && (
                      <CoworkerAttribution
                        coworker="marketing"
                        showRole={false}
                        badgeLabel={tSurface('draftLabels.draftedBy', { name: marketingName })}
                        badgeVariant="proposal"
                        tag="ai"
                      />
                    )}
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        className={`${TOUCH_BUTTON} inline-flex items-center text-left font-medium text-foreground underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring`}
                        onClick={() => openDetailSheet(camp.id)}
                      >
                        {camp.name}
                      </button>
                      <Badge variant={camp.status === 'paused' || camp.status === 'cancelled' ? 'destructive' : 'secondary'}>
                        {t(`statuses.${camp.status}`)}
                      </Badge>
                      {camp.status === 'paused' && camp.pauseReason && (
                        <Badge variant="outline" data-testid="email-campaign-card-pause-reason">
                          {t(`pauseReasons.${camp.pauseReason}`)}
                        </Badge>
                      )}
                      <Badge variant="outline" className="tabular-nums">v{camp.revision}</Badge>
                      {camp.abEnabled && (
                        <Badge variant="outline" data-testid="email-campaign-card-ab-badge">
                          {t('abBadge')}
                        </Badge>
                      )}
                      {camp.abEnabled && camp.abWinner && (
                        <Badge variant="secondary" data-testid="email-campaign-card-ab-winner">
                          {t('abWinnerShortBadge', { winner: camp.abWinner })}
                        </Badge>
                      )}
                    </div>
                    <p className="text-sm text-foreground">{camp.subject}</p>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {camp.topicName} / {camp.audienceName} ({camp.queuedCount}/{camp.totalRecipients})
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant={selectedId === camp.id ? 'default' : 'outline'}
                      className={TOUCH_BUTTON}
                      onClick={() => openDetailSheet(camp.id)}
                    >
                      {t('inspectButton')}
                    </Button>
                    {(camp.status === 'draft' || camp.status === 'in_review' || camp.status === 'approved' || camp.status === 'scheduled') && (
                      <Button
                        type="button"
                        variant="outline"
                        className={TOUCH_BUTTON}
                        onClick={() => loadIntoComposer(camp)}
                      >
                        {t('editButton')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      className={TOUCH_BUTTON}
                      aria-label={`${t('cloneButton')}: ${camp.name}`}
                      data-testid="email-campaign-card-clone"
                      disabled={cloneMutation.isPending}
                      onClick={() =>
                        cloneMutation.mutate({
                          id: camp.id,
                          idempotencyKey: crypto.randomUUID(),
                        })
                      }
                    >
                      {t('cloneButton')}
                    </Button>
                  </div>
                </ProposalSurface>
              );
            })}
          </div>
        )}
      </div>

      <Sheet
        open={active && composerOpen}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) composerEpochRef.current += 1;
          setComposerOpen(nextOpen);
        }}
      >
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-5xl" data-testid="email-campaign-composer-sheet">
          <SheetHeader>
            <div className="flex flex-wrap items-center gap-2">
              <SheetTitle>{editingId ? t('editTitle') : t('createTitle')}</SheetTitle>
              {aiDrafted && (
                <Badge variant="proposal" data-testid="email-campaign-composer-ai-badge">
                  {tSurface('draftLabels.draftedBy', { name: marketingName })}
                </Badge>
              )}
            </div>
            <SheetDescription>{t('subtitle')}</SheetDescription>
          </SheetHeader>

          <form className="flex min-h-0 flex-1 flex-col" onSubmit={handleSave} noValidate>
            <SheetBody className="space-y-4">
              {canManage && domainsQuery.data && !verifiedDomain && (
                <p className="rounded-md border border-border bg-muted px-3 py-2 text-xs text-muted-foreground" role="note">
                  {t('verifiedDomainMissingNotice')}
                </p>
              )}

              {aiDrafted && (
                <ProposalSurface
                  proposed
                  role="note"
                  className="p-3"
                  data-testid="email-campaign-ai-tainted-banner"
                >
                  <CoworkerAttribution
                    coworker="marketing"
                    badgeLabel={tSurface('draftLabels.draftedBy', { name: marketingName })}
                    badgeVariant="proposal"
                    source={t('aiTaintedBanner', { name: marketingName })}
                    tag="ai"
                  />
                </ProposalSurface>
              )}

              <DisclosureCard
                data-testid="email-campaign-ai-coworker"
                open={aiOpen}
                onOpenChange={setAiOpen}
                keepMounted
                title={t('aiSectionTitle', { name: marketingName })}
                summary={t('aiSectionHint', { name: marketingName })}
                badge={
                  <Badge variant="outline">
                    {aiOpen ? t('aiToggleClose') : t('aiToggleButton', { name: marketingName })}
                  </Badge>
                }
              >
                  <div className="space-y-3">
                    <CoworkerAttribution
                      coworker="marketing"
                      source={t('aiSectionHint', { name: marketingName })}
                    />
                    {aiAvailability.status === 'off' && (
                      <p className="text-xs text-muted-foreground" data-testid="email-campaign-ai-off-notice">
                        {t('aiOffNotice')}
                      </p>
                    )}

                    <Field label={t('aiBriefLabel')} id="email-campaign-ai-brief">
                      {(control) => (
                        <Textarea
                          {...control}
                          rows={2}
                          value={aiBrief}
                          placeholder={t('aiBriefPlaceholder')}
                          onChange={(e) => setAiBrief(e.target.value)}
                        />
                      )}
                    </Field>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <Field label={t('aiAudienceLabel')} id="email-campaign-ai-audience">
                        {(control) => (
                          <Input
                            {...control}
                            className="min-h-11"
                            value={aiAudienceDesc}
                            placeholder={t('aiAudiencePlaceholder')}
                            onChange={(e) => setAiAudienceDesc(e.target.value)}
                          />
                        )}
                      </Field>
                      <Field label={t('aiVoiceLabel')} id="email-campaign-ai-voice">
                        {(control) => (
                          <Input
                            {...control}
                            className="min-h-11"
                            value={aiVoice}
                            placeholder={t('aiVoicePlaceholder')}
                            onChange={(e) => setAiVoice(e.target.value)}
                          />
                        )}
                      </Field>
                    </div>

                    <div className="flex flex-wrap items-end gap-2">
                      <AiActionButton
                        aiModule="email"
                        type="button"
                        variant="outline"
                        className={TOUCH_BUTTON}
                        disabled={aiDraftMutation.isPending}
                        onClick={() => {
                          if (!aiBrief.trim()) {
                            setAiInputError(t('aiBriefNeeded', { name: marketingName }));
                            return;
                          }
                          setAiInputError(null);
                          const reqEditingId = editingIdRef.current;
                          const reqEpoch = composerEpochRef.current;
                          aiDraftMutation.mutate(
                            {
                              brief: aiBrief.trim(),
                              ...(aiAudienceDesc.trim() ? { audienceDescription: aiAudienceDesc.trim() } : {}),
                              ...(aiVoice.trim() ? { voice: aiVoice.trim() } : {}),
                              language: locale,
                            },
                            {
                              onSuccess: (res) => {
                                if (reqEditingId !== editingIdRef.current || reqEpoch !== composerEpochRef.current) return;
                                composerEpochRef.current += 1;
                                setComposerContentGen((g) => g + 1);
                                setSubject(qcLabelEnabled ? stripQcPrefixUi(res.subject) : res.subject);
                                setPreheader(res.preheader);
                                applyBlocksToComposer(res.blocks);
                                if (res.utmCampaign) {
                                  const suggestedUtmCampaign = res.utmCampaign;
                                  setUtmCampaign((prev) => (prev.trim() ? prev : suggestedUtmCampaign));
                                }
                                setAiDrafted(true);
                                setSubjectVariants([]);
                                setAiInputError(null);
                                toast(t('aiDraftedToast'));
                              },
                            },
                          );
                        }}
                      >
                        {t('aiDraftButton')}
                      </AiActionButton>
                    </div>

                    <div className="grid gap-3 border-t border-border pt-3 sm:grid-cols-[200px_1fr_auto] sm:items-end">
                      <Field label={t('aiRewriteActionLabel')} id="email-campaign-ai-rewrite-action">
                        {(control) => (
                          <NativeSelect
                            {...control}
                            className="min-h-11 w-full"
                            value={aiRewriteAction}
                            onChange={(e) => setAiRewriteAction(e.target.value as EmailAiRewriteAction)}
                          >
                            {EMAIL_AI_REWRITE_ACTIONS.map((action) => (
                              <NativeSelectOption key={action} value={action}>
                                {t(`aiRewriteActions.${action}`)}
                              </NativeSelectOption>
                            ))}
                          </NativeSelect>
                        )}
                      </Field>
                      <Field label={t('aiInstructionLabel')} id="email-campaign-ai-instruction">
                        {(control) => (
                          <Input
                            {...control}
                            className="min-h-11"
                            value={aiInstruction}
                            placeholder={t('aiInstructionPlaceholder')}
                            onChange={(e) => setAiInstruction(e.target.value)}
                          />
                        )}
                      </Field>
                      <AiActionButton
                        aiModule="email"
                        type="button"
                        variant="outline"
                        className={TOUCH_BUTTON}
                        disabled={aiRewriteMutation.isPending}
                        onClick={() => {
                          const emptySubject = locale === 'vi' ? 'Bản nháp' : 'Draft';
                          const currentSubject = qcLabelEnabled
                            ? `[QC] ${stripQcPrefixUi(subject) || emptySubject}`
                            : subject.trim() || emptySubject;
                          if (aiRewriteAction === 'custom' && !aiInstruction.trim()) {
                            setAiInputError(t('aiInstructionNeeded'));
                            return;
                          }
                          setAiInputError(null);
                          const reqEditingId = editingIdRef.current;
                          const reqEpoch = composerEpochRef.current;
                          const action = aiRewriteAction;
                          aiRewriteMutation.mutate(
                            {
                              subject: currentSubject,
                              preheader: preheader.trim(),
                              blocks: buildBlocks(),
                              action,
                              ...(aiInstruction.trim() ? { instruction: aiInstruction.trim() } : {}),
                              ...(aiVoice.trim() ? { voice: aiVoice.trim() } : {}),
                              language: locale,
                            },
                            {
                              onSuccess: (res) => {
                                if (reqEditingId !== editingIdRef.current || reqEpoch !== composerEpochRef.current) return;
                                composerEpochRef.current += 1;
                                setSubjectVariants(
                                  res.subjectVariants.map((variant) => (qcLabelEnabled ? stripQcPrefixUi(variant) : variant)),
                                );
                                if (action !== 'subject_variants') {
                                  setComposerContentGen((g) => g + 1);
                                  setSubject(qcLabelEnabled ? stripQcPrefixUi(res.subject) : res.subject);
                                  setPreheader(res.preheader);
                                  applyBlocksToComposer(res.blocks);
                                  setAiDrafted(true);
                                  if (action === 'translate_vi') setLocale('vi');
                                  if (action === 'translate_en') setLocale('en');
                                }
                                setAiInputError(null);
                                toast(t('aiRewrittenToast'));
                              },
                            },
                          );
                        }}
                      >
                        {t('aiRewriteButton')}
                      </AiActionButton>
                    </div>

                    <div role="status" aria-live="polite" aria-atomic="false" data-testid="email-campaign-subject-variants">
                      {subjectVariants.length > 0 && (
                        <ProposalSurface proposed className="space-y-2 p-3">
                          <CoworkerAttribution
                            coworker="marketing"
                            showRole={false}
                            badgeLabel={tSurface('draftLabels.suggestedBy', { name: marketingName })}
                            badgeVariant="proposal"
                            tag="ai"
                          />
                          <p className="text-xs font-medium text-foreground">{t('aiSubjectVariantsTitle')}</p>
                          <div className="flex flex-wrap gap-2">
                            {[...new Set(subjectVariants)].map((variant) => (
                              <div key={variant} className="flex flex-wrap items-center gap-1">
                                <Button
                                  type="button"
                                  variant="outline"
                                  className={TOUCH_BUTTON}
                                  onClick={() => {
                                    composerEpochRef.current += 1;
                                    setSubject(variant);
                                    setAiDrafted(true);
                                  }}
                                >
                                  {variant}
                                </Button>
                                {abEnabled && (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    className={TOUCH_BUTTON}
                                    onClick={() => {
                                      composerEpochRef.current += 1;
                                      setAbSubjectB(variant);
                                      setAiDrafted(true);
                                    }}
                                  >
                                    {t('abUseAsSubjectB')}
                                  </Button>
                                )}
                              </div>
                            ))}
                          </div>
                        </ProposalSurface>
                      )}
                    </div>

                    {aiInputError && <ErrorText>{aiInputError}</ErrorText>}
                    {aiDraftMutation.error && <ErrorText>{errorMessage(aiDraftMutation.error)}</ErrorText>}
                    {aiRewriteMutation.error && <ErrorText>{errorMessage(aiRewriteMutation.error)}</ErrorText>}
                  </div>
              </DisclosureCard>

              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={t('nameLabel')} id="email-campaign-name">
                  {(control) => (
                    <Input
                      {...control}
                      className="min-h-11"
                      value={name}
                      placeholder={t('namePlaceholder')}
                      onChange={(e) => setName(e.target.value)}
                    />
                  )}
                </Field>
                <Field label={t('localeLabel')} id="email-campaign-locale">
                  {(control) => (
                    <NativeSelect
                      {...control}
                      className="min-h-11 w-full"
                      value={locale}
                      onChange={(e) => setLocale(e.target.value as EmailTemplateLocale)}
                    >
                      {EMAIL_TEMPLATE_LOCALES.map((loc) => (
                        <NativeSelectOption key={loc} value={loc}>
                          {loc.toUpperCase()}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={t('topicLabel')} id="email-campaign-topic">
                  {(control) => (
                    <NativeSelect
                      {...control}
                      className="min-h-11 w-full"
                      value={topicId}
                      onChange={(e) => setTopicId(e.target.value)}
                    >
                      <NativeSelectOption value="">{t('selectTopic')}</NativeSelectOption>
                      {activeTopics.map((tp) => (
                        <NativeSelectOption key={tp.id} value={tp.id}>
                          {tp.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
                <Field label={t('audienceLabel')} id="email-campaign-audience">
                  {(control) => (
                    <NativeSelect
                      {...control}
                      className="min-h-11 w-full"
                      value={audienceId}
                      onChange={(e) => setAudienceId(e.target.value)}
                    >
                      <NativeSelectOption value="">{t('selectAudience')}</NativeSelectOption>
                      {activeAudiences.map((au) => (
                        <NativeSelectOption key={au.id} value={au.id}>
                          {au.name} ({au.memberCount})
                        </NativeSelectOption>
                      ))}
                    </NativeSelect>
                  )}
                </Field>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={t('fromLocalPartLabel')} id="email-campaign-from">
                  {(control) => (
                    <div className="flex items-center gap-2">
                      <Input
                        {...control}
                        className="min-h-11"
                        value={fromLocalPart}
                        placeholder="no-reply"
                        onChange={(e) => setFromLocalPart(e.target.value)}
                      />
                      <span className="text-sm text-muted-foreground">
                        @{verifiedDomain ? verifiedDomain.domain : 'domain'}
                      </span>
                    </div>
                  )}
                </Field>
                <Field
                  label={t('replyToLabel')}
                  id="email-campaign-reply-to"
                  hint={
                    conversationAddress
                      ? t('replyToInboxDefaultHint', { address: conversationAddress })
                      : conversationAddress === null
                        ? t('replyToNoInboxHint', { name: marketingName })
                        : undefined
                  }
                >
                  {(control) => (
                    <div className="space-y-1">
                      <Input
                        {...control}
                        type="email"
                        className="min-h-11"
                        value={replyTo}
                        placeholder={conversationAddress ?? 'hello@example.com'}
                        onChange={(e) => setReplyTo(e.target.value)}
                      />
                      {conversationAddress === null && orgSlug && (
                        <a
                          href={`/${encodeURIComponent(orgSlug)}/social/inbox`}
                          className="inline-flex min-h-11 items-center text-xs font-medium text-link underline"
                          data-testid="email-campaign-composer-connect-inbox"
                        >
                          {t('detailReplyToConnectInbox')}
                        </a>
                      )}
                    </div>
                  )}
                </Field>
              </div>

              <EmailTemplatePicker
                locale={locale}
                canLoadOrgTemplates={canManage}
                active={active && composerOpen}
                resetKey={editingId}
                getApplyEpoch={() => composerEpochRef.current}
                idPrefix="email-campaign-template-picker"
                testIdPrefix="email-campaign-template-picker"
                onApplyTemplate={(seed) => applyTemplateSeed(seed, { setNameIfEmpty: true })}
              />

              <Field
                label={t('subjectLabel')}
                id="email-campaign-subject"
                hint={qcLabelEnabled ? t('qcPrefixHint') : t('qcDisabledHint')}
              >
                {(control) => (
                  <div className="flex items-center gap-2">
                    {qcLabelEnabled && (
                      <Badge variant="secondary" data-testid="qc-locked-prefix">
                        [QC]
                      </Badge>
                    )}
                    <Input
                      {...control}
                      className="min-h-11 flex-1"
                      value={subject}
                      placeholder={t('subjectPlaceholder')}
                      onFocus={(e) => mergeTrackerRef.current?.('subject', e.currentTarget)}
                      onSelect={(e) => mergeTrackerRef.current?.('subject', e.currentTarget)}
                      onChange={(e) => {
                        composerEpochRef.current += 1;
                        mergeTrackerRef.current?.('subject', e.currentTarget);
                        setSubject(e.target.value);
                      }}
                    />
                  </div>
                )}
              </Field>

              <Field label={t('preheaderLabel')} id="email-campaign-preheader">
                {(control) => (
                  <Input
                    {...control}
                    className="min-h-11"
                    value={preheader}
                    placeholder={t('preheaderPlaceholder')}
                    onFocus={(e) => mergeTrackerRef.current?.('preheader', e.currentTarget)}
                    onSelect={(e) => mergeTrackerRef.current?.('preheader', e.currentTarget)}
                    onChange={(e) => {
                      composerEpochRef.current += 1;
                      mergeTrackerRef.current?.('preheader', e.currentTarget);
                      setPreheader(e.target.value);
                    }}
                  />
                )}
              </Field>

              <Card className="space-y-3 p-3" data-testid="email-campaign-ab-editor">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <label
                      htmlFor="email-campaign-ab-toggle"
                      className="cursor-pointer text-sm font-medium text-foreground"
                    >
                      {t('abToggleLabel')}
                    </label>
                    <InfoPopover label={t('abInfoLabel')} title={t('abToggleLabel')}>
                      {t('abInfoBody')}
                    </InfoPopover>
                  </div>
                  <Switch
                    id="email-campaign-ab-toggle"
                    checked={abEnabled}
                    data-testid="email-campaign-ab-toggle"
                    onCheckedChange={(checked) => {
                      composerEpochRef.current += 1;
                      setAbEnabled(checked);
                    }}
                  />
                </div>

                {abEnabled && (
                  <div className="space-y-3 border-t border-border pt-3">
                    <div className="flex flex-wrap items-end gap-2">
                      <Field
                        label={t('abSubjectBLabel')}
                        id="email-campaign-ab-subject-b"
                        className="min-w-56 flex-1"
                      >
                        {(control) => (
                          <div className="flex items-center gap-2">
                            {qcLabelEnabled && (
                              <Badge variant="secondary" data-testid="qc-locked-prefix-b">
                                [QC]
                              </Badge>
                            )}
                            <Input
                              {...control}
                              className="min-h-11 flex-1"
                              value={abSubjectB}
                              placeholder={t('abSubjectBPlaceholder')}
                              onChange={(e) => {
                                composerEpochRef.current += 1;
                                setAbSubjectB(e.target.value);
                              }}
                            />
                          </div>
                        )}
                      </Field>
                      <AiActionButton
                        aiModule="email"
                        type="button"
                        variant="outline"
                        className={TOUCH_BUTTON}
                        data-testid="email-campaign-ab-suggest-b"
                        disabled={aiRewriteMutation.isPending}
                        onClick={() => {
                          const emptySubject = locale === 'vi' ? 'Bản nháp' : 'Draft';
                          const currentSubject = qcLabelEnabled
                            ? `[QC] ${stripQcPrefixUi(subject) || emptySubject}`
                            : subject.trim() || emptySubject;
                          const reqEditingId = editingIdRef.current;
                          const reqEpoch = composerEpochRef.current;
                          aiRewriteMutation.mutate(
                            {
                              subject: currentSubject,
                              preheader: preheader.trim(),
                              blocks: buildBlocks(),
                              action: 'subject_variants',
                              ...(aiVoice.trim() ? { voice: aiVoice.trim() } : {}),
                              language: locale,
                            },
                            {
                              onSuccess: (res) => {
                                if (reqEditingId !== editingIdRef.current || reqEpoch !== composerEpochRef.current) return;
                                composerEpochRef.current += 1;
                                const cleaned = res.subjectVariants
                                  .map((v) => (qcLabelEnabled ? stripQcPrefixUi(v) : v.trim()))
                                  .filter((v) => v.length > 0);
                                const currentClean = qcLabelEnabled ? stripQcPrefixUi(subject).trim() : subject.trim();
                                const distinct = cleaned.find((v) => v.toLowerCase() !== currentClean.toLowerCase()) ?? cleaned[0];
                                if (distinct) {
                                  setAbSubjectB(distinct);
                                  setAiDrafted(true);
                                }
                                setAbSubjectBSuggestions(cleaned);
                                toast(t('abSuggestSubjectBToast'));
                              },
                            },
                          );
                        }}
                      >
                        {t('abSuggestSubjectBButton', { name: marketingName })}
                      </AiActionButton>
                    </div>

                    {!aiOpen && aiRewriteMutation.error && <ErrorText>{errorMessage(aiRewriteMutation.error)}</ErrorText>}

                    {abSubjectBSuggestions.length > 0 && (
                      <ProposalSurface proposed className="space-y-2 p-2.5" data-testid="email-campaign-ab-subject-b-suggestions">
                        <CoworkerAttribution
                          coworker="marketing"
                          showRole={false}
                          badgeLabel={tSurface('draftLabels.suggestedBy', { name: marketingName })}
                          badgeVariant="proposal"
                          tag="ai"
                        />
                        <div className="flex flex-wrap gap-2">
                          {[...new Set(abSubjectBSuggestions)].map((variant) => (
                            <Button
                              key={variant}
                              type="button"
                              variant="outline"
                              size="sm"
                              className={TOUCH_BUTTON}
                              onClick={() => {
                                composerEpochRef.current += 1;
                                setAbSubjectB(variant);
                                setAiDrafted(true);
                              }}
                            >
                              {variant}
                            </Button>
                          ))}
                        </div>
                      </ProposalSurface>
                    )}

                    <Field label={t('abPreheaderBLabel')} id="email-campaign-ab-preheader-b">
                      {(control) => (
                        <Input
                          {...control}
                          className="min-h-11"
                          value={abPreheaderB}
                          placeholder={t('abPreheaderBPlaceholder')}
                          onChange={(e) => {
                            composerEpochRef.current += 1;
                            setAbPreheaderB(e.target.value);
                          }}
                        />
                      )}
                    </Field>

                    <div className="grid gap-3 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-1">
                          <label htmlFor="email-campaign-ab-split" className="text-sm font-medium text-foreground">
                            {t('abSplitPercentLabel')}
                          </label>
                          <InfoPopover label={t('abSplitInfoLabel')}>
                            {t('abSplitInfoBody')}
                          </InfoPopover>
                        </div>
                        <Input
                          id="email-campaign-ab-split"
                          type="number"
                          inputMode="numeric"
                          min={EMAIL_AB_MIN_SPLIT_PERCENT}
                          max={EMAIL_AB_MAX_SPLIT_PERCENT}
                          className="min-h-11 tabular-nums"
                          value={abSplitPercent}
                          onChange={(e) => setAbSplitPercent(e.target.value)}
                        />
                      </div>
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-1">
                          <label htmlFor="email-campaign-ab-wait" className="text-sm font-medium text-foreground">
                            {t('abWaitHoursLabel')}
                          </label>
                          <InfoPopover label={t('abWaitInfoLabel')}>
                            {t('abWaitInfoBody')}
                          </InfoPopover>
                        </div>
                        <Input
                          id="email-campaign-ab-wait"
                          type="number"
                          inputMode="numeric"
                          min={EMAIL_AB_MIN_WAIT_HOURS}
                          max={EMAIL_AB_MAX_WAIT_HOURS}
                          className="min-h-11 tabular-nums"
                          value={abWaitHours}
                          onChange={(e) => setAbWaitHours(e.target.value)}
                        />
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-1">
                        <span id="email-campaign-ab-metric-label" className="text-sm font-medium text-foreground">
                          {t('abWinnerMetricLabel')}
                        </span>
                        {abWinnerMetric === 'clicks' && setting && !setting.clickTrackingEnabled && (
                          <InfoPopover label={t('abClickTrackingInfoLabel')}>
                            {t('abClickTrackingInfoBody')}
                          </InfoPopover>
                        )}
                      </div>
                      <SegmentedControl
                        value={abWinnerMetric}
                        onValueChange={(next) => setAbWinnerMetric(next)}
                        aria-labelledby="email-campaign-ab-metric-label"
                        data-testid="email-campaign-ab-metric"
                      >
                        {EMAIL_AB_WINNER_METRICS.map((metric) => (
                          <SegmentedControlItem key={metric} value={metric}>
                            {t(`abWinnerMetrics.${metric}`)}
                          </SegmentedControlItem>
                        ))}
                      </SegmentedControl>
                    </div>
                  </div>
                )}
              </Card>

              <EmailBlockComposer
                key={`${editingId ?? 'new'}-${composerContentGen}`}
                kind="campaign"
                locale={locale}
                localizationPack={effectivePack}
                subject={subject}
                previewSubject={qcLabelEnabled && subject.trim() ? `[QC] ${stripQcPrefixUi(subject)}` : subject}
                preheader={preheader}
                blocks={composerBlocks}
                allowedFields={EMAIL_CAMPAIGN_MERGE_FIELDS}
                aiDrafted={aiDrafted}
                idPrefix="email-campaign-block"
                hideHeaderFields
                mergeTrackerRef={mergeTrackerRef}
                onSubjectChange={(next) => {
                  composerEpochRef.current += 1;
                  setSubject(next);
                }}
                onPreheaderChange={(next) => {
                  composerEpochRef.current += 1;
                  setPreheader(next);
                }}
                onBlocksChange={(next) => {
                  composerEpochRef.current += 1;
                  setComposerBlocks(next);
                }}
              />

              <EmailUtmSection
                testIdPrefix="email-campaign-utm"
                utmEnabled={utmEnabled}
                utmSource={utmSource}
                utmMedium={utmMedium}
                utmCampaign={utmCampaign}
                utmContent={utmContent}
                onUtmEnabledChange={(next) => {
                  composerEpochRef.current += 1;
                  setUtmEnabled(next);
                }}
                onUtmSourceChange={(next) => {
                  composerEpochRef.current += 1;
                  setUtmSource(next);
                }}
                onUtmMediumChange={(next) => {
                  composerEpochRef.current += 1;
                  setUtmMedium(next);
                }}
                onUtmCampaignChange={(next) => {
                  composerEpochRef.current += 1;
                  setUtmCampaign(next);
                }}
                onUtmContentChange={(next) => {
                  composerEpochRef.current += 1;
                  setUtmContent(next);
                }}
                fallbackName={name}
                fallbackCampaignSlug="campaign"
                defaultContentValue={abEnabled ? 'variant-a' : null}
                sampleUrl={ctaUrl}
                localizationPack={effectivePack}
              />

              <EmailLintChecklist
                issues={lintEmailCampaignContent({
                  subject: qcLabelEnabled ? `[QC] ${stripQcPrefixUi(subject)}`.trim() : subject.trim(),
                  preheader: preheader.trim(),
                  blocks: buildBlocks(),
                  qcLabelEnabled,
                  ...(abEnabled
                    ? {
                        abEnabled: true,
                        abSubjectB: qcLabelEnabled ? `[QC] ${stripQcPrefixUi(abSubjectB)}`.trim() : abSubjectB.trim(),
                        abPreheaderB: abPreheaderB.trim() || null,
                      }
                    : {}),
                })}
                testId="email-campaign-lint-checklist"
              />

              {formError && <ErrorText>{formError}</ErrorText>}
              {createMutation.error && <ErrorText>{errorMessage(createMutation.error)}</ErrorText>}
              {updateMutation.error && <ErrorText>{errorMessage(updateMutation.error)}</ErrorText>}
            </SheetBody>
            <SheetFooter className="flex-wrap">
              <Button type="button" variant="outline" className={TOUCH_BUTTON} onClick={() => setComposerOpen(false)}>
                {tCommon('cancel')}
              </Button>
              {editingId && (
                <Button type="button" variant="outline" className={TOUCH_BUTTON} onClick={resetComposer}>
                  {t('newDraftButton')}
                </Button>
              )}
              <Button
                type="submit"
                className={TOUCH_BUTTON}
                disabled={createMutation.isPending || updateMutation.isPending}
              >
                {editingId ? t('saveChangesButton') : t('saveDraftButton')}
              </Button>
            </SheetFooter>
          </form>
        </SheetContent>
      </Sheet>

      <Sheet open={active && selectedId !== null} onOpenChange={(nextOpen) => { if (!nextOpen) closeDetailSheet(); }}>
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-2xl" data-testid="email-campaign-detail">
          {detailQuery.isLoading ? (
            <>
              <SheetHeader>
                <SheetTitle>{t('listTitle')}</SheetTitle>
              </SheetHeader>
              <SheetBody>
                <CardSkeleton />
              </SheetBody>
            </>
          ) : detailQuery.isError ? (
            <>
              <SheetHeader>
                <SheetTitle>{t('listTitle')}</SheetTitle>
              </SheetHeader>
              <SheetBody>
                <ErrorText>{t('loadError')}</ErrorText>
              </SheetBody>
            </>
          ) : detail ? (
            <>
              <SheetHeader>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="space-y-1">
                    <SheetTitle>{detail.campaign.name}</SheetTitle>
                    <SheetDescription>
                      {t('detailSummary', {
                        eligible: String(detail.estimatedEligibleCount),
                        revision: String(detail.campaign.revision),
                        status: t(`statuses.${detail.campaign.status}`),
                      })}
                      {detail.campaign.status === 'paused' && detail.campaign.pauseReason
                        ? ` (${t(`pauseReasons.${detail.campaign.pauseReason}`)})`
                        : ''}
                    </SheetDescription>
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={TOUCH_BUTTON}
                      onClick={() => void openPreview({ source: 'campaign', campaignId: detail.campaign.id })}
                    >
                      {t('previewButton')}
                    </Button>
                    {(detail.campaign.status === 'draft' || detail.campaign.status === 'in_review' || detail.campaign.status === 'approved' || detail.campaign.status === 'scheduled') && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={TOUCH_BUTTON}
                        onClick={() => loadIntoComposer(detail.campaign)}
                      >
                        {t('editButton')}
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className={TOUCH_BUTTON}
                      data-testid="email-campaign-detail-clone"
                      disabled={cloneMutation.isPending}
                      onClick={() =>
                        cloneMutation.mutate({
                          id: detail.campaign.id,
                          idempotencyKey: crypto.randomUUID(),
                        })
                      }
                    >
                      {t('cloneButton')}
                    </Button>
                  </div>
                </div>
              </SheetHeader>

              <SheetBody className="space-y-4">
                {cloneMutation.error && <ErrorText>{errorMessage(cloneMutation.error)}</ErrorText>}
                {(previewLoading || previewError || trustedPreviewUrl) && (
                  <Card className="space-y-3 p-4" data-testid="email-campaign-preview-card">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-base font-medium text-foreground">{t('previewTitle')}</h3>
                      <div className="flex flex-wrap items-center gap-2">
                        <SegmentedControl
                          size="sm"
                          value={previewViewport}
                          onValueChange={setPreviewViewport}
                          aria-label={t('previewTitle')}
                          data-testid="email-campaign-preview-viewport"
                        >
                          <SegmentedControlItem value="desktop" data-testid="email-campaign-preview-desktop">
                            {tTemplates('previewDesktop')}
                          </SegmentedControlItem>
                          <SegmentedControlItem value="mobile" data-testid="email-campaign-preview-mobile">
                            {tTemplates('previewMobile')}
                          </SegmentedControlItem>
                        </SegmentedControl>
                        <Button
                          type="button"
                          variant="outline"
                          size="sm"
                          className={TOUCH_BUTTON}
                          onClick={() => {
                            setPreviewUrl(null);
                            setPreviewError(null);
                          }}
                        >
                          {t('previewClose')}
                        </Button>
                      </div>
                    </div>
                    {previewLoading && <p className="text-sm text-muted-foreground">{t('previewLoading')}</p>}
                    {previewImagesBlocked && (
                      <p className="text-xs text-muted-foreground" role="note">
                        {t('previewImagesBlocked')}
                      </p>
                    )}
                    {previewError && <ErrorText>{previewError}</ErrorText>}
                    {trustedPreviewUrl && (
                      <div
                        className="rounded-md bg-muted/40 p-2"
                        data-testid="email-campaign-preview-frame-wrap"
                        data-viewport={previewViewport}
                      >
                        <div
                          className={`mx-auto w-full transition-all ${
                            previewViewport === 'mobile' ? 'max-w-[375px]' : 'max-w-[600px]'
                          }`}
                        >
                          <iframe
                            aria-label={t('previewTitle')}
                            sandbox=""
                            src={trustedPreviewUrl}
                            referrerPolicy="no-referrer"
                            className="h-96 w-full rounded-md border border-border bg-background"
                          />
                        </div>
                      </div>
                    )}
                  </Card>
                )}

                <CampaignSenderSummary
                  campaign={detail.campaign}
                  conversationAddress={conversationAddress}
                  orgSlug={orgSlug}
                />

                <div className="flex flex-wrap items-center gap-2">
                  <EmailUtmDetailBadge
                    utmEnabled={detail.campaign.utmEnabled}
                    utmSource={detail.campaign.utmSource}
                    utmMedium={detail.campaign.utmMedium}
                    utmCampaign={detail.campaign.utmCampaign}
                    fallbackName={detail.campaign.name}
                    fallbackCampaignSlug="campaign"
                    testId="email-campaign-detail-utm"
                  />
                </div>

                {detail.campaign.abEnabled && (() => {
                  const abStats = detail.analytics.ab;
                  const reasonRaw = detail.campaign.abWinnerReason;
                  const manualNote = reasonRaw?.startsWith('manual_pick:') ? reasonRaw.slice('manual_pick:'.length).trim() : null;
                  const reasonKey = toAbWinnerReasonKey(reasonRaw);
                  const reasonDisplay = reasonKey
                    ? manualNote
                      ? `${t(`abWinnerReasons.${reasonKey}`)}: ${manualNote}`
                      : t(`abWinnerReasons.${reasonKey}`)
                    : reasonRaw;
                  const canPickWinnerNow =
                    canManage &&
                    !detail.campaign.abWinner &&
                    (detail.campaign.status === 'sending' || detail.campaign.status === 'paused') &&
                    detail.counts.total > 0;
                  const showClicks =
                    detail.analytics.clickTrackingEnabled ||
                    (abStats !== null &&
                      abStats !== undefined &&
                      (abStats.variantA.clicked > 0 || abStats.variantB.clicked > 0 || abStats.remainder.clicked > 0));

                  const variantCards = [
                    {
                      key: 'A' as const,
                      label: t('abVariantALabel'),
                      subject: detail.campaign.subject,
                      preheader: detail.campaign.preheader,
                      stats: abStats?.variantA ?? { total: 0, sent: 0, delivered: 0, bounced: 0, clicked: 0, unsubscribed: 0 },
                    },
                    {
                      key: 'B' as const,
                      label: t('abVariantBLabel'),
                      subject: detail.campaign.abSubjectB ?? '',
                      preheader: detail.campaign.abPreheaderB ?? detail.campaign.preheader,
                      stats: abStats?.variantB ?? { total: 0, sent: 0, delivered: 0, bounced: 0, clicked: 0, unsubscribed: 0 },
                    },
                  ];

                  return (
                    <Card className="space-y-3 p-3" data-testid="email-campaign-ab-card">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <h4 className="text-sm font-medium text-foreground">{t('abDetailTitle')}</h4>
                          <Badge variant="outline">
                            {t('abSplitBadge', { split: String(detail.campaign.abSplitPercent ?? EMAIL_AB_DEFAULT_SPLIT_PERCENT) })}
                          </Badge>
                          <Badge variant="outline">
                            {t('abWaitBadge', { hours: String(detail.campaign.abWaitHours ?? EMAIL_AB_DEFAULT_WAIT_HOURS) })}
                          </Badge>
                          <Badge variant="outline">
                            {t(`abWinnerMetrics.${detail.campaign.abWinnerMetric ?? 'clicks'}`)}
                          </Badge>
                        </div>
                        {detail.campaign.abWinner ? (
                          <Badge variant="default" data-testid="email-campaign-ab-winner-badge">
                            {t('abWinnerBanner', { winner: detail.campaign.abWinner })}
                          </Badge>
                        ) : detail.campaign.status === 'sending' || detail.campaign.status === 'paused' ? (
                          <Badge variant="secondary">
                            {detail.campaign.abTestStartedAt
                              ? t('abWaitingBadge', { hours: String(detail.campaign.abWaitHours ?? EMAIL_AB_DEFAULT_WAIT_HOURS) })
                              : t('abNotStartedBadge')}
                          </Badge>
                        ) : null}
                      </div>

                      {detail.campaign.abWinner && reasonDisplay && (
                        <p className="rounded-md border border-border bg-muted/50 px-3 py-2 text-xs text-foreground" data-testid="email-campaign-ab-winner-reason">
                          {reasonDisplay}
                          {detail.campaign.abWinnerDecidedAt ? ` (${dateTime(detail.campaign.abWinnerDecidedAt)})` : ''}
                        </p>
                      )}

                      <div className="grid gap-3 sm:grid-cols-2">
                        {variantCards.map((v) => {
                          const isWinner = detail.campaign.abWinner === v.key;
                          const clickDenom = v.stats.delivered > 0 ? v.stats.delivered : v.stats.sent;
                          return (
                            <Card
                              key={v.key}
                              className={`space-y-2.5 p-3 ${isWinner ? 'border-primary bg-muted/40' : 'bg-muted/15'}`}
                              data-testid={`email-campaign-ab-variant-${v.key.toLowerCase()}`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <Badge variant={isWinner ? 'default' : 'outline'}>{v.label}</Badge>
                                {isWinner && <Badge variant="secondary">{t('abWinnerShortBadge', { winner: v.key })}</Badge>}
                              </div>
                              <p className="text-sm font-medium text-foreground break-words">{v.subject}</p>
                              {v.preheader && <p className="text-xs text-muted-foreground break-words">{v.preheader}</p>}
                              <div className={`grid gap-2 ${showClicks ? 'grid-cols-2' : 'grid-cols-1'}`}>
                                <StatCard
                                  density="compact"
                                  label={t('abStatDeliveredLabel')}
                                  value={v.stats.delivered}
                                  delta={`${formatPercentRate(v.stats.delivered, v.stats.sent)}%`}
                                  deltaTone={isWinner ? 'positive' : 'neutral'}
                                />
                                {showClicks && (
                                  <StatCard
                                    density="compact"
                                    label={t('abStatClicksLabel')}
                                    value={v.stats.clicked}
                                    delta={`${formatPercentRate(v.stats.clicked, clickDenom)}%`}
                                    deltaTone={isWinner ? 'positive' : 'neutral'}
                                  />
                                )}
                              </div>
                              <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground tabular-nums">
                                <span>{t('abMetricSent', { count: String(v.stats.sent) })}</span>
                                <span>{t('abMetricBounced', { count: String(v.stats.bounced) })}</span>
                                <span>{t('abMetricUnsubscribed', { count: String(v.stats.unsubscribed) })}</span>
                              </div>
                            </Card>
                          );
                        })}
                      </div>

                      {abStats && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-muted/20 px-3 py-2 text-xs text-muted-foreground tabular-nums" data-testid="email-campaign-ab-remainder">
                          <span className="font-medium text-foreground">{t('abRemainderLabel')}</span>
                          <div className="flex flex-wrap gap-x-3 gap-y-1">
                            <span>{t('abMetricTotal', { count: String(abStats.remainder.total) })}</span>
                            <span>{t('abMetricSent', { count: String(abStats.remainder.sent) })}</span>
                            <span>
                              {t('abStatDeliveredLabel')} {abStats.remainder.delivered} ({formatPercentRate(abStats.remainder.delivered, abStats.remainder.sent)}%)
                            </span>
                            {showClicks && (
                              <span>
                                {t('abStatClicksLabel')} {abStats.remainder.clicked} (
                                {formatPercentRate(
                                  abStats.remainder.clicked,
                                  abStats.remainder.delivered > 0 ? abStats.remainder.delivered : abStats.remainder.sent,
                                )}%)
                              </span>
                            )}
                          </div>
                        </div>
                      )}

                      {canPickWinnerNow && (
                        <div className="space-y-2.5 border-t border-border pt-3" data-testid="email-campaign-ab-pick-winner">
                          <div className="flex items-center gap-1">
                            <p className="text-sm font-medium text-foreground">{t('abPickWinnerTitle')}</p>
                            <InfoPopover label={t('abPickWinnerInfoLabel')} title={t('abPickWinnerTitle')}>
                              {t('abPickWinnerInfoBody')}
                            </InfoPopover>
                          </div>
                          <Field label={t('abPickReasonLabel')} id="email-campaign-ab-pick-reason">
                            {(control) => (
                              <Input
                                {...control}
                                className="min-h-11"
                                value={abPickReason}
                                placeholder={t('abPickReasonPlaceholder')}
                                onChange={(e) => setAbPickReason(e.target.value)}
                              />
                            )}
                          </Field>
                          <div className="flex flex-wrap gap-2">
                            {(['A', 'B'] as const).map((choice) => (
                              <ConfirmDialog
                                key={choice}
                                title={t('abPickConfirmTitle', { winner: choice })}
                                description={t('abPickConfirmBody', { winner: choice })}
                                confirm={choice === 'A' ? t('abPickAButton') : t('abPickBButton')}
                                cancel={t('cancelAction')}
                                render={
                                  <Button
                                    type="button"
                                    variant={choice === 'A' ? 'default' : 'outline'}
                                    className={TOUCH_BUTTON}
                                    disabled={pickWinnerMutation.isPending}
                                    data-testid={`email-campaign-ab-pick-${choice.toLowerCase()}`}
                                  />
                                }
                                onConfirm={() =>
                                  pickWinnerMutation.mutate({
                                    id: detail.campaign.id,
                                    winner: choice,
                                    reason: abPickReason.trim() || null,
                                    idempotencyKey: crypto.randomUUID(),
                                  })
                                }
                              >
                                {choice === 'A' ? t('abPickAButton') : t('abPickBButton')}
                              </ConfirmDialog>
                            ))}
                          </div>
                          {pickWinnerMutation.error && <ErrorText>{errorMessage(pickWinnerMutation.error)}</ErrorText>}
                        </div>
                      )}
                    </Card>
                  );
                })()}

                {detail.fourEyesRequired && (
                  <p className="rounded-md border border-border bg-muted px-3 py-2 text-xs text-foreground" role="note">
                    {t('fourEyesNotice')}
                  </p>
                )}

                {detail.campaign.lintIssues.length > 0 && (
                  <EmailLintChecklist issues={detail.campaign.lintIssues} testId="email-campaign-detail-lint" />
                )}

                {detail.campaign.status === 'draft' && (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      className={TOUCH_BUTTON}
                      disabled={submitMutation.isPending}
                      onClick={() => submitMutation.mutate({ id: detail.campaign.id, idempotencyKey: crypto.randomUUID() })}
                    >
                      {t('submitButton')}
                    </Button>
                    {canManage && (
                      <ConfirmDialog
                        title={t('cancelConfirmTitle')}
                        description={detail.campaign.name}
                        confirm={t('cancelCampaignButton')}
                        cancel={t('cancelAction')}
                        destructive
                        render={<Button type="button" variant="outline" className={TOUCH_BUTTON} />}
                        onConfirm={() => cancelMutation.mutate({ id: detail.campaign.id, idempotencyKey: crypto.randomUUID() })}
                      >
                        {t('cancelCampaignButton')}
                      </ConfirmDialog>
                    )}
                  </div>
                )}

                {canManage && detail.campaign.status === 'in_review' && (
                  <div className="space-y-3 rounded-md border border-border p-3">
                    <Field label={t('decisionReasonLabel')} id="email-campaign-decision-reason">
                      {(control) => (
                        <Input
                          {...control}
                          className="min-h-11"
                          value={decisionReason}
                          placeholder={t('decisionReasonPlaceholder')}
                          onChange={(e) => setDecisionReason(e.target.value)}
                        />
                      )}
                    </Field>
                    <div className="flex flex-wrap gap-2">
                      <ConfirmDialog
                        title={t('approveConfirmTitle')}
                        description={t('approveConfirmBody', { count: String(detail.estimatedEligibleCount) })}
                        confirm={t('approveButton')}
                        cancel={t('cancelAction')}
                        render={<Button type="button" className={TOUCH_BUTTON} disabled={decideMutation.isPending} />}
                        onConfirm={() =>
                          decideMutation.mutate({
                            id: detail.campaign.id,
                            decision: 'approved',
                            reason: decisionReason.trim() || null,
                            revision: detail.campaign.revision,
                            contentHash: detail.campaign.contentHash,
                            idempotencyKey: crypto.randomUUID(),
                          })
                        }
                      >
                        {t('approveButton')}
                      </ConfirmDialog>
                      <Button
                        type="button"
                        variant="outline"
                        className={TOUCH_BUTTON}
                        disabled={decideMutation.isPending}
                        onClick={() =>
                          decideMutation.mutate({
                            id: detail.campaign.id,
                            decision: 'rejected',
                            reason: decisionReason.trim() || null,
                            revision: detail.campaign.revision,
                            contentHash: detail.campaign.contentHash,
                            idempotencyKey: crypto.randomUUID(),
                          })
                        }
                      >
                        {t('rejectButton')}
                      </Button>
                    </div>
                    {decideMutation.error && <ErrorText>{errorMessage(decideMutation.error)}</ErrorText>}
                  </div>
                )}

                {canManage && detail.campaign.status === 'approved' && (() => {
                  const trimmedScheduleAt = scheduleAt.trim();
                  const parsedScheduleAt = trimmedScheduleAt ? new Date(trimmedScheduleAt) : null;
                  const scheduleAtInvalid = Boolean(
                    trimmedScheduleAt && (!parsedScheduleAt || Number.isNaN(parsedScheduleAt.getTime())),
                  );
                  return (
                    <div className="space-y-3 rounded-md border border-border p-3">
                      <div
                        className="space-y-2.5 rounded-md border border-border bg-muted/30 p-3"
                        data-testid="email-send-time-suggestion"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-sm font-medium text-foreground">
                            {t('sendTimeTitle', { name: marketingName })}
                          </p>
                          {sendTimeSuggestionQuery.data && (
                            <Badge variant={sendTimeSuggestionQuery.data.source === 'history' ? 'secondary' : 'outline'}>
                              {sendTimeSuggestionQuery.data.source === 'history'
                                ? t('sendTimeBadgeHistory', { days: String(sendTimeSuggestionQuery.data.sample.windowDays) })
                                : t('sendTimeBadgeDefault')}
                            </Badge>
                          )}
                        </div>
                        {sendTimeSuggestionQuery.isLoading && !sendTimeSuggestionQuery.data && (
                          <p className="text-xs text-muted-foreground">
                            {t('sendTimeLoading', { name: marketingName })}
                          </p>
                        )}
                        {sendTimeSuggestionQuery.error && !sendTimeSuggestionQuery.data && (
                          <p className="text-xs text-muted-foreground">{t('sendTimeUnavailable')}</p>
                        )}
                        {sendTimeSuggestionQuery.data && (
                          <>
                            <p className="text-sm text-foreground">{sendTimeSuggestionQuery.data.explanation}</p>
                            <div className="space-y-2">
                              {sendTimeSuggestionQuery.data.slots.map((slot) => {
                                const weekdayKey = String(slot.weekday) as '1' | '2' | '3' | '4' | '5' | '6' | '7';
                                const weekdayLabel = t(`sendTimeWeekdays.${weekdayKey}`);
                                const hourLabel = formatSlotHour(slot.hour);
                                const slotInputValue = toDatetimeLocalValue(slot.suggestedSendAt);
                                const parsedScheduleMs = trimmedScheduleAt ? Date.parse(trimmedScheduleAt) : Number.NaN;
                                const parsedSlotMs = slotInputValue ? Date.parse(slotInputValue) : Number.NaN;
                                const isApplied = Boolean(
                                  trimmedScheduleAt &&
                                    slotInputValue &&
                                    (trimmedScheduleAt === slotInputValue ||
                                      (Number.isFinite(parsedScheduleMs) &&
                                        Number.isFinite(parsedSlotMs) &&
                                        parsedScheduleMs === parsedSlotMs)),
                                );
                                return (
                                  <div
                                    key={`${slot.weekday}-${slot.hour}`}
                                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border bg-background px-3 py-2"
                                  >
                                    <div className="min-w-0 space-y-0.5">
                                      <p className="text-sm font-medium text-foreground">
                                        {weekdayLabel} · {hourLabel} (GMT+7)
                                      </p>
                                      <p className="text-xs text-muted-foreground">
                                        {t('sendTimeNextDate', { date: dateTime(slot.suggestedSendAt) })}
                                        {sendTimeSuggestionQuery.data.source === 'history'
                                          ? ` · ${t('sendTimeSlotMetrics', {
                                              clicks: String(slot.clickCount),
                                              replies: String(slot.replyCount),
                                            })}`
                                          : ''}
                                      </p>
                                    </div>
                                    <Button
                                      type="button"
                                      variant={isApplied ? 'secondary' : 'outline'}
                                      className={TOUCH_BUTTON}
                                      aria-pressed={isApplied}
                                      aria-label={t('sendTimeApplyAria', { weekday: weekdayLabel, time: hourLabel })}
                                      onClick={() => {
                                        if (slotInputValue) {
                                          setScheduleAt(slotInputValue);
                                        }
                                      }}
                                    >
                                      {isApplied ? t('sendTimeAppliedButton') : t('sendTimeApplyButton')}
                                    </Button>
                                  </div>
                                );
                              })}
                            </div>
                            <p className="text-xs text-muted-foreground">{t('sendTimeSignalNote')}</p>
                          </>
                        )}
                      </div>
                      <Field label={t('scheduleAtLabel')} id="email-campaign-schedule-at" hint={t('scheduleAtHint')}>
                        {(control) => (
                          <Input
                            {...control}
                            type="datetime-local"
                            className="min-h-11"
                            value={scheduleAt}
                            onChange={(e) => setScheduleAt(e.target.value)}
                          />
                        )}
                      </Field>
                      {scheduleAtInvalid && <ErrorText>{t('invalidScheduleAt')}</ErrorText>}
                      <ConfirmDialog
                        title={t('scheduleConfirmTitle')}
                        description={t('scheduleConfirmBody', { count: String(detail.estimatedEligibleCount) })}
                        confirm={trimmedScheduleAt ? t('scheduleButton') : t('sendNowButton')}
                        cancel={t('cancelAction')}
                        render={
                          <Button
                            type="button"
                            className={TOUCH_BUTTON}
                            disabled={scheduleMutation.isPending || scheduleAtInvalid}
                          />
                        }
                        onConfirm={() => {
                          if (scheduleAtInvalid) return;
                          scheduleMutation.mutate({
                            id: detail.campaign.id,
                            ...(parsedScheduleAt ? { sendAt: parsedScheduleAt.toISOString() } : {}),
                            idempotencyKey: crypto.randomUUID(),
                          });
                        }}
                      >
                        {trimmedScheduleAt ? t('scheduleButton') : t('sendNowButton')}
                      </ConfirmDialog>
                      {scheduleMutation.error && <ErrorText>{errorMessage(scheduleMutation.error)}</ErrorText>}
                    </div>
                  );
                })()}

                {canManage && (detail.campaign.status === 'scheduled' || detail.campaign.status === 'sending') && (
                  <div className="flex flex-wrap gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      className={TOUCH_BUTTON}
                      disabled={pauseMutation.isPending}
                      onClick={() => pauseMutation.mutate({ id: detail.campaign.id, idempotencyKey: crypto.randomUUID() })}
                    >
                      {t('pauseButton')}
                    </Button>
                    <ConfirmDialog
                      title={t('cancelConfirmTitle')}
                      description={detail.campaign.name}
                      confirm={t('cancelCampaignButton')}
                      cancel={t('cancelAction')}
                      destructive
                      render={<Button type="button" variant="outline" className={TOUCH_BUTTON} />}
                      onConfirm={() => cancelMutation.mutate({ id: detail.campaign.id, idempotencyKey: crypto.randomUUID() })}
                    >
                      {t('cancelCampaignButton')}
                    </ConfirmDialog>
                  </div>
                )}

                {canManage && detail.campaign.status === 'paused' && (
                  <div className="flex flex-wrap gap-2">
                    <ConfirmDialog
                      title={t('resumeConfirmTitle')}
                      description={detail.campaign.name}
                      confirm={t('resumeCampaignButton')}
                      cancel={t('cancelAction')}
                      render={<Button type="button" className={TOUCH_BUTTON} disabled={resumeMutation.isPending} />}
                      onConfirm={() => resumeMutation.mutate({ id: detail.campaign.id, idempotencyKey: crypto.randomUUID() })}
                    >
                      {t('resumeCampaignButton')}
                    </ConfirmDialog>
                    <ConfirmDialog
                      title={t('cancelConfirmTitle')}
                      description={detail.campaign.name}
                      confirm={t('cancelCampaignButton')}
                      cancel={t('cancelAction')}
                      destructive
                      render={<Button type="button" variant="outline" className={TOUCH_BUTTON} />}
                      onConfirm={() => cancelMutation.mutate({ id: detail.campaign.id, idempotencyKey: crypto.randomUUID() })}
                    >
                      {t('cancelCampaignButton')}
                    </ConfirmDialog>
                  </div>
                )}

                {canManage && (() => {
                  const parsedExternal = parseTestExternalEmails(testExternalEmailsInput);
                  const hasExternalError = parsedExternal.invalid.length > 0 || parsedExternal.tooMany;
                  const canSubmitTestSend =
                    !hasExternalError && (testMemberIds.length > 0 || parsedExternal.valid.length > 0);
                  return (
                    <div className="space-y-3 rounded-md border border-border p-3" data-testid="email-campaign-test-send-card">
                      <p className="text-sm font-medium text-foreground">{t('testSendTitle')}</p>
                      <p className="text-xs text-muted-foreground">{t('testSendHint')}</p>
                      {detail.campaign.abEnabled && (
                        <div className="flex flex-wrap items-center gap-2">
                          <span id="email-campaign-test-variant-label" className="text-xs font-medium text-muted-foreground">
                            {t('abTestSendVariantLabel')}
                          </span>
                          <SegmentedControl
                            size="sm"
                            value={testSendVariant}
                            onValueChange={(next) => setTestSendVariant(next)}
                            aria-labelledby="email-campaign-test-variant-label"
                          >
                            <SegmentedControlItem value="A">{t('abVariantALabel')}</SegmentedControlItem>
                            <SegmentedControlItem value="B">{t('abVariantBLabel')}</SegmentedControlItem>
                          </SegmentedControl>
                        </div>
                      )}
                      {orgMembers.length > 0 && (
                        <div className="flex flex-wrap gap-3">
                          {orgMembers.map((m) => (
                            <label key={m.userId} className="flex min-h-[44px] items-center gap-2 text-sm text-foreground cursor-pointer">
                              <Checkbox
                                checked={testMemberIds.includes(m.userId)}
                                onCheckedChange={() =>
                                  setTestMemberIds((prev) =>
                                    prev.includes(m.userId) ? prev.filter((x) => x !== m.userId) : [...prev, m.userId],
                                  )
                                }
                              />
                              <span>{m.displayName ? `${m.displayName} (${m.email})` : m.email}</span>
                            </label>
                          ))}
                        </div>
                      )}
                      <Field
                        label={t('testSendExternalLabel')}
                        id="email-campaign-test-external-emails"
                        hint={t('testSendExternalHint')}
                        error={
                          [
                            parsedExternal.invalid.length > 0
                              ? t('testSendExternalInvalidError', { emails: parsedExternal.invalid.join(', ') })
                              : null,
                            parsedExternal.tooMany
                              ? t('testSendExternalTooManyError', { max: String(EMAIL_CAMPAIGN_TEST_SEND_MAX_EXTERNAL) })
                              : null,
                          ]
                            .filter(Boolean)
                            .join(' ') || undefined
                        }
                      >
                        {(control) => (
                          <Textarea
                            {...control}
                            rows={2}
                            value={testExternalEmailsInput}
                            placeholder={t('testSendExternalPlaceholder')}
                            data-testid="email-campaign-test-external-emails"
                            onChange={(e) => setTestExternalEmailsInput(e.target.value)}
                          />
                        )}
                      </Field>
                      <Button
                        type="button"
                        variant="outline"
                        className={TOUCH_BUTTON}
                        disabled={!canSubmitTestSend || testSendMutation.isPending}
                        data-testid="email-campaign-test-send-button"
                        onClick={() =>
                          testSendMutation.mutate({
                            id: detail.campaign.id,
                            memberUserIds: testMemberIds,
                            ...(parsedExternal.valid.length > 0 ? { emails: parsedExternal.valid } : {}),
                            ...(detail.campaign.abEnabled ? { abVariant: testSendVariant } : {}),
                            idempotencyKey: crypto.randomUUID(),
                          })
                        }
                      >
                        {t('testSendButton')}
                      </Button>
                      {testSendMutation.error && <ErrorText>{errorMessage(testSendMutation.error)}</ErrorText>}
                    </div>
                  );
                })()}

                {detail.approvals.length > 0 && (
                  <div className="space-y-2 border-t border-border pt-3">
                    <h4 className="text-sm font-medium text-foreground">{t('approvalsTitle')}</h4>
                    <ul className="space-y-1 text-xs text-muted-foreground tabular-nums">
                      {detail.approvals.map((ap) => (
                        <li key={ap.id}>
                          v{ap.revision} - {t(`approvalDecisions.${ap.decision}`)} - {ap.decidedByName ?? ap.decidedBy} - {dateTime(ap.createdAt)}
                          {ap.reason ? ` (${ap.reason})` : ''}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                <div className="space-y-3 border-t border-border pt-3" data-testid="email-campaign-analytics">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h4 className="text-sm font-medium text-foreground">{t('analyticsTitle')}</h4>
                    <div className="flex flex-wrap items-center gap-2">
                      {!detail.analytics.clickTrackingEnabled &&
                        !detail.analytics.openTrackingEnabled &&
                        detail.analytics.totalClicks === 0 &&
                        detail.analytics.openCount === 0 &&
                        detail.analytics.links.length === 0 && (
                          <span className="text-xs text-muted-foreground">{t('analyticsClicksDisabledHint')}</span>
                        )}
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className={TOUCH_BUTTON}
                        data-testid="email-campaign-export-csv-btn"
                        onClick={() => {
                          const csvRankedLinks =
                            linkAnalyticsQuery.data && linkAnalyticsQuery.data.campaignId === detail.campaign.id
                              ? linkAnalyticsQuery.data.links.map((l) => ({
                                  rank: l.rank,
                                  url: l.url,
                                  totalClicks: l.totalClicks,
                                  clickShare: l.clickShare,
                                  lastClickedAt: l.lastClickedAt,
                                }))
                              : undefined;
                          const csv = buildCampaignMetricsCsv(
                            detail,
                            {
                              sectionCol: t('csv.sectionCol'),
                              metricCol: t('csv.metricCol'),
                              valueCol: t('csv.valueCol'),
                              detailCol: t('csv.detailCol'),
                              timestampCol: t('csv.timestampCol'),
                              summarySection: t('csv.summarySection'),
                              linksSection: t('csv.linksSection'),
                              campaignName: t('csv.campaignName'),
                              campaignId: t('csv.campaignId'),
                              status: t('csv.status'),
                              sentAt: t('csv.sentAt'),
                              sent: t('csv.sent'),
                              delivered: t('analyticsDelivered'),
                              bounced: t('analyticsBounced'),
                              hardBounced: t('csv.hardBounced'),
                              softBounced: t('csv.softBounced'),
                              complaints: t('analyticsComplaints'),
                              unsubscribes: t('analyticsUnsubscribes'),
                              replies: t('analyticsReplies'),
                              clickTracking: t('csv.clickTracking'),
                              totalClicks: t('analyticsClicks'),
                              openTracking: t('csv.openTracking'),
                              opensDirectional: t('analyticsOpens'),
                              enabled: t('csv.enabled'),
                              disabled: t('csv.disabled'),
                              linksRankCol: t('colLinkRank'),
                              linksUrlCol: t('colLinkUrl'),
                              linksClicksCol: t('colLinkClicks'),
                              linksShareCol: t('colLinkShare'),
                              linksLastClickedCol: t('colLinkLastClicked'),
                            },
                            csvRankedLinks,
                          );
                          const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
                          const url = URL.createObjectURL(blob);
                          const a = document.createElement('a');
                          a.href = url;
                          a.download = campaignMetricsCsvFilename(detail.campaign);
                          document.body.appendChild(a);
                          a.click();
                          a.remove();
                          setTimeout(() => URL.revokeObjectURL(url), 100);
                          toast(t('exportCsvToast'));
                        }}
                      >
                        {t('exportCsvButton')}
                      </Button>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                    <StatCard
                      density="compact"
                      label={t('analyticsDelivered')}
                      value={detail.analytics.deliveredCount}
                    />
                    <StatCard
                      density="compact"
                      label={t('analyticsBounced')}
                      value={detail.analytics.bouncedCount}
                      hint={
                        detail.analytics.bouncedCount > 0 ? (
                          <span className="tabular-nums">
                            {t('analyticsBounceBreakdown', {
                              hard: String(detail.analytics.hardBouncedCount),
                              soft: String(detail.analytics.softBouncedCount),
                            })}
                          </span>
                        ) : undefined
                      }
                    />
                    <StatCard
                      density="compact"
                      label={t('analyticsComplaints')}
                      value={detail.analytics.complainedCount}
                    />
                    <StatCard
                      density="compact"
                      label={t('analyticsUnsubscribes')}
                      value={detail.analytics.unsubscribedCount}
                    />
                    <StatCard
                      density="compact"
                      data-testid="email-campaign-analytics-replies"
                      label={t('analyticsReplies')}
                      value={detail.analytics.replyCount ?? 0}
                    />
                    {(detail.analytics.clickTrackingEnabled || detail.analytics.totalClicks > 0 || detail.analytics.links.length > 0) && (
                      <StatCard
                        density="compact"
                        label={t('analyticsClicks')}
                        value={detail.analytics.totalClicks}
                      />
                    )}
                    {(detail.analytics.openTrackingEnabled || detail.analytics.openCount > 0) && (
                      <StatCard
                        density="compact"
                        data-testid="email-campaign-analytics-opens"
                        label={t('analyticsOpens')}
                        value={detail.analytics.openCount}
                        delta={`${formatPercentRate(
                          detail.analytics.openCount,
                          detail.analytics.deliveredCount > 0 ? detail.analytics.deliveredCount : detail.analytics.sentCount,
                        )}%`}
                        info={
                          <InfoPopover label={t('analyticsOpensMppLabel')} title={t('analyticsOpensMppTitle')}>
                            {t('analyticsOpensMppBody')}
                          </InfoPopover>
                        }
                      />
                    )}
                  </div>

                  {(detail.analytics.openTrackingEnabled || detail.analytics.openCount > 0) && (
                    <p
                      className="rounded-md border border-border bg-muted px-3 py-2 text-xs text-muted-foreground"
                      role="note"
                      data-testid="email-campaign-analytics-mpp-note"
                    >
                      {t('analyticsOpenMppNote')}
                    </p>
                  )}

                  {(() => {
                    const rankedLinks =
                      linkAnalyticsQuery.data && linkAnalyticsQuery.data.campaignId === detail.campaign.id
                        ? linkAnalyticsQuery.data.links.map((l) => ({
                            rank: l.rank,
                            url: l.url,
                            totalClicks: l.totalClicks,
                            clickShare: l.clickShare,
                            lastClickedAt: l.lastClickedAt,
                          }))
                        : aggregateRankedCampaignLinks(detail.analytics.links, detail.analytics.totalClicks);
                    if (!detail.analytics.clickTrackingEnabled && rankedLinks.length === 0) {
                      return (
                        <p
                          className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
                          role="note"
                          data-testid="email-campaign-click-tracking-off-notice"
                        >
                          {t('analyticsClickTrackingOffNotice')}
                        </p>
                      );
                    }
                    if (rankedLinks.length === 0) {
                      return (
                        <p className="text-xs text-muted-foreground" data-testid="email-campaign-links-empty">
                          {t('analyticsLinksEmpty')}
                        </p>
                      );
                    }
                    return (
                      <div className="space-y-1.5" data-testid="email-campaign-links-breakdown">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <h5 className="text-xs font-medium text-foreground">{t('analyticsLinksTitle')}</h5>
                          <span className="text-xs text-muted-foreground">{t('analyticsLinksZeroPiiNote')}</span>
                        </div>
                        <div
                          tabIndex={0}
                          role="region"
                          aria-label={t('analyticsLinksCaption')}
                          className="max-h-56 overflow-auto rounded-md border border-border"
                        >
                          <Table className="text-xs" data-testid="email-campaign-links-table">
                            <TableCaption className="sr-only">{t('analyticsLinksCaption')}</TableCaption>
                            <TableHeader>
                              <TableRow>
                                <TableHead scope="col">{t('colLinkRank')}</TableHead>
                                <TableHead scope="col">{t('colLinkUrl')}</TableHead>
                                <TableHead scope="col">{t('colLinkClicks')}</TableHead>
                                <TableHead scope="col">{t('colLinkShare')}</TableHead>
                                <TableHead scope="col">{t('colLinkLastClicked')}</TableHead>
                              </TableRow>
                            </TableHeader>
                            <TableBody>
                              {rankedLinks.map((link) => (
                                <TableRow key={link.url} data-testid="email-campaign-link-row">
                                  <TableCell className="text-xs font-medium text-muted-foreground tabular-nums">
                                    #{link.rank}
                                  </TableCell>
                                  <TableCell className="max-w-xs truncate font-mono text-xs">
                                    {link.url}
                                  </TableCell>
                                  <TableCell className="text-xs font-medium tabular-nums">{link.totalClicks}</TableCell>
                                  <TableCell className="text-xs text-muted-foreground tabular-nums">
                                    {(link.clickShare * 100).toFixed(1)}%
                                  </TableCell>
                                  <TableCell className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">
                                    {link.lastClickedAt ? dateTime(link.lastClickedAt) : '-'}
                                  </TableCell>
                                </TableRow>
                              ))}
                            </TableBody>
                          </Table>
                        </div>
                      </div>
                    );
                  })()}

                  {(detail.analytics.replies?.length ?? 0) > 0 && (
                    <div className="space-y-2 border-t border-border pt-3" data-testid="email-campaign-replies-list">
                      <h5 className="text-sm font-medium text-foreground">
                        {t('analyticsRepliesListTitle', { count: String(detail.analytics.replyCount ?? detail.analytics.replies?.length ?? 0) })}
                      </h5>
                      <ul className="space-y-2">
                        {(detail.analytics.replies ?? []).map((reply) => (
                          <li
                            key={reply.conversationId}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border p-2.5 text-xs"
                          >
                            <div className="min-w-0 flex-1 space-y-0.5">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className="font-medium text-foreground">
                                  {reply.contactName ?? reply.contactEmail ?? t('analyticsReplyAnonymous')}
                                </span>
                                {reply.contactName && reply.contactEmail && (
                                  <span className="truncate text-muted-foreground">{reply.contactEmail}</span>
                                )}
                                {reply.suppressionStatus && (
                                  <Badge
                                    variant={
                                      reply.suppressionStatus === 'executed'
                                        ? 'destructive'
                                        : reply.suppressionStatus === 'pending' || reply.suppressionStatus === 'approved'
                                          ? 'proposal'
                                          : 'outline'
                                    }
                                    data-testid="email-campaign-reply-suppression-badge"
                                  >
                                    {reply.suppressionStatus === 'pending' || reply.suppressionStatus === 'approved'
                                      ? t('analyticsReplySuppressionPending', { name: marketingName })
                                      : reply.suppressionStatus === 'executed'
                                        ? t('analyticsReplySuppressionExecuted')
                                        : t('analyticsReplySuppressionReviewed')}
                                  </Badge>
                                )}
                              </div>
                              {reply.subject && <p className="truncate font-medium text-foreground/90">{reply.subject}</p>}
                              {reply.preview && <p className="truncate text-muted-foreground">{reply.preview}</p>}
                              {reply.lastInboundAt && (
                                <p className="text-muted-foreground tabular-nums">{dateTime(reply.lastInboundAt)}</p>
                              )}
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-2">
                              {canManage && reply.suppressionProposalId && reply.suppressionStatus === 'pending' && orgSlug && (
                                <a
                                  href={`/${encodeURIComponent(orgSlug)}/inbox/${encodeURIComponent(reply.suppressionProposalId)}`}
                                  className="inline-flex min-h-11 items-center rounded-md border border-border px-2.5 text-xs font-medium text-link hover:bg-muted"
                                  data-testid="email-campaign-reply-review-suppression"
                                >
                                  {t('analyticsReplyReviewSuppression')}
                                </a>
                              )}
                              {orgSlug && (
                                <a
                                  href={`/${encodeURIComponent(orgSlug)}/social/inbox?c=${encodeURIComponent(reply.conversationId)}`}
                                  className="inline-flex min-h-11 items-center rounded-md border border-border px-2.5 text-xs font-medium text-link hover:bg-muted"
                                  data-testid="email-campaign-reply-open-thread"
                                >
                                  {t('analyticsReplyOpenThread')}
                                </a>
                              )}
                            </div>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {(() => {
                    const hasSummaryMetrics =
                      detail.analytics.sentCount > 0 || detail.analytics.deliveredCount > 0;
                    const activeSummary =
                      summaryState && summaryState.campaignId === detail.campaign.id ? summaryState : null;
                    return (
                      <div className="space-y-2 border-t border-border pt-3" data-testid="email-campaign-ai-summary">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-1">
                            <h5 className="text-sm font-medium text-foreground">
                              {t('aiSummaryTitle', { name: marketingName })}
                            </h5>
                            <InfoPopover label={t('aiSummaryInfoLabel', { name: marketingName })} title={t('aiSummaryTitle', { name: marketingName })}>
                              {t('aiSummaryInfoBody', { name: marketingName })}
                            </InfoPopover>
                          </div>
                          <AiActionButton
                            aiModule="email"
                            type="button"
                            variant="outline"
                            size="sm"
                            className={TOUCH_BUTTON}
                            data-testid="email-campaign-ai-summary-button"
                            disabled={!hasSummaryMetrics || summarizeMutation.isPending}
                            onClick={() => {
                              const reqCampaignId = detail.campaign.id;
                              summarizeMutation.mutate(
                                { campaignId: reqCampaignId, language: uiLocale },
                                {
                                  onSuccess: (res) => {
                                    if (selectedIdRef.current !== reqCampaignId) return;
                                    setSummaryState({ campaignId: reqCampaignId, ...res });
                                  },
                                },
                              );
                            }}
                          >
                            {summarizeMutation.isPending
                              ? t('aiSummaryGenerating')
                              : activeSummary
                                ? t('aiSummaryRegenerateButton', { name: marketingName })
                                : t('aiSummaryButton', { name: marketingName })}
                          </AiActionButton>
                        </div>

                        {aiAvailability.status === 'off' && (
                          <p className="text-xs text-muted-foreground" data-testid="email-campaign-ai-summary-off-notice">
                            {t('aiSummaryOffNotice')}
                          </p>
                        )}
                        {!hasSummaryMetrics && (
                          <p className="text-xs text-muted-foreground">{t('aiSummaryNoDataHint')}</p>
                        )}
                        {summarizeMutation.error && <ErrorText>{errorMessage(summarizeMutation.error)}</ErrorText>}
                        {activeSummary && (
                          <ProposalSurface proposed className="space-y-2 p-3" data-testid="email-campaign-ai-summary-card">
                            <CoworkerAttribution
                              coworker="marketing"
                              showRole={false}
                              badgeLabel={tSurface('draftLabels.suggestedBy', { name: marketingName })}
                              badgeVariant="proposal"
                              source={t('aiSummaryTaintedNote', { name: marketingName })}
                              tag="ai"
                            />
                            <p className="text-sm text-foreground">{activeSummary.overview}</p>
                            <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
                              {[...new Set(activeSummary.takeaways)].map((item) => (
                                <li key={item}>{item}</li>
                              ))}
                            </ul>
                          </ProposalSurface>
                        )}
                      </div>
                    );
                  })()}
                </div>

                {detail.counts.total > 0 && (
                  <div className="space-y-2 border-t border-border pt-3">
                    <h4 className="text-sm font-medium text-foreground">{t('recipientsTitle')}</h4>
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {t('recipientCountsSummary', {
                        total: String(detail.counts.total),
                        queued: String(detail.counts.queued),
                        sent: String(detail.counts.sent + detail.counts.delivered),
                        bounced: String(detail.counts.bounced),
                        complained: String(detail.counts.complained),
                        skipped: String(detail.counts.skipped),
                        ambiguous: String(detail.counts.ambiguous),
                      })}
                    </p>
                    <Table container={{ className: 'max-h-60 overflow-y-auto' }} className="text-xs">
                      <TableCaption className="sr-only">{t('recipientsTitle')}</TableCaption>
                      <TableHeader>
                        <TableRow>
                          <TableHead scope="col">{t('colRecipient')}</TableHead>
                          <TableHead scope="col">{t('colStatus')}</TableHead>
                          <TableHead scope="col">{t('colSkipReason')}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {detail.recipients.map((rec) => (
                          <TableRow key={rec.id}>
                            <TableCell className="font-mono text-xs">{rec.email ?? '-'}</TableCell>
                            <TableCell className="text-xs">{t(`recipientStatuses.${rec.status}`)}</TableCell>
                            <TableCell className="text-xs">{rec.skipReason ? t(`skipReasons.${rec.skipReason}`) : '-'}</TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  </div>
                )}
              </SheetBody>
            </>
          ) : null}
        </SheetContent>
      </Sheet>
    </div>
  );
}
