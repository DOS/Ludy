// SPDX-License-Identifier: AGPL-3.0-only
import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useTranslations } from 'use-intl';
import {
  EMAIL_AI_REWRITE_ACTIONS,
  EMAIL_TEMPLATE_LOCALES,
  lintEmailCampaignContent,
  type EmailAiRewriteAction,
  type EmailBlock,
  type EmailCampaign,
  type EmailPreviewTicketInput,
  type EmailTemplateLocale,
  type EmailTopic,
} from '@ludy/kernel-contract';
import { Badge } from '@ludy/ui/components/badge';
import { Button } from '@ludy/ui/components/button';
import { Card } from '@ludy/ui/components/card';
import { Checkbox } from '@ludy/ui/components/checkbox';
import { Input } from '@ludy/ui/components/input';
import { NativeSelect, NativeSelectOption } from '@ludy/ui/components/native-select';
import { Sheet, SheetBody, SheetContent, SheetDescription, SheetFooter, SheetHeader, SheetTitle } from '@ludy/ui/components/sheet';
import { Table, TableBody, TableCaption, TableCell, TableHead, TableHeader, TableRow } from '@ludy/ui/components/table';
import { Textarea } from '@ludy/ui/components/textarea';
import { AiActionButton } from './ai-action-button.tsx';
import { ConfirmDialog } from './confirm-dialog.tsx';
import { EmailLintChecklist } from './email-lint-checklist.tsx';
import { CoworkerAttribution, ProposalSurface } from './proposal-surface.tsx';
import { CardSkeleton, Empty, ErrorText, Field } from './ui.tsx';
import { useFormat } from '../i18n/provider.tsx';
import { useAiAvailability } from '../lib/ai-availability.ts';
import { errorMessage, fetchEmailPreviewTicket, isTrustedEmailPreviewUrl, orpc, queryClient } from '../lib/api.ts';
import { useCoworkerNames } from '../lib/coworker-names.ts';
import { toast } from '../lib/toast.ts';
import { TOUCH_BUTTON } from '../lib/touch.ts';

const DEFAULT_CAMPAIGN_BLOCKS: EmailBlock[] = [
  { type: 'heading', level: 2, text: 'Tin mới dành cho {{recipient_name}}' },
  { type: 'text', text: 'Xin chào {{recipient_name}},\n\nĐây là bản tin từ {{org_name}}.' },
  { type: 'button', label: 'Tìm hiểu thêm', url: 'https://ludy.vn' },
];

const refreshCampaigns = () => {
  void queryClient.invalidateQueries({ queryKey: orpc.email.campaigns.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.email.campaign.key() });
  void queryClient.invalidateQueries({ queryKey: orpc.email.marketingStatus.key() });
};

function stripQcPrefixUi(raw: string): string {
  let s = raw.trimStart();
  while (s.slice(0, 4).toLowerCase() === '[qc]') {
    s = s.slice(4).trimStart();
  }
  return s;
}

function readFirstHeading(blocks: readonly EmailBlock[]): string {
  const b = blocks.find((item) => item.type === 'heading');
  return b && b.type === 'heading' ? b.text : '';
}

function readFirstText(blocks: readonly EmailBlock[]): string {
  const b = blocks.find((item) => item.type === 'text');
  return b && b.type === 'text' ? b.text : '';
}

function readFirstButton(blocks: readonly EmailBlock[]): { label: string; url: string } {
  const b = blocks.find((item) => item.type === 'button');
  return b && b.type === 'button' ? { label: b.label, url: b.url } : { label: '', url: '' };
}

function updateFirstHeading(blocks: readonly EmailBlock[], text: string): EmailBlock[] {
  const idx = blocks.findIndex((b) => b.type === 'heading');
  if (!text.trim()) {
    return idx >= 0 ? blocks.filter((_, i) => i !== idx) : [...blocks];
  }
  if (idx >= 0) {
    const existing = blocks[idx]!;
    if (existing.type === 'heading') {
      return blocks.map((b, i) => (i === idx ? { ...existing, text } : b));
    }
  }
  return [{ type: 'heading', level: 2, text }, ...blocks];
}

function updateFirstText(blocks: readonly EmailBlock[], text: string): EmailBlock[] {
  const idx = blocks.findIndex((b) => b.type === 'text');
  if (!text.trim()) {
    return idx >= 0 ? blocks.filter((_, i) => i !== idx) : [...blocks];
  }
  if (idx >= 0) {
    const existing = blocks[idx]!;
    if (existing.type === 'text') {
      return blocks.map((b, i) => (i === idx ? { ...existing, text } : b));
    }
  }
  return [...blocks, { type: 'text', text, tone: 'normal' }];
}

function updateFirstButton(blocks: readonly EmailBlock[], label: string, url: string): EmailBlock[] {
  const idx = blocks.findIndex((b) => b.type === 'button');
  if (!label.trim() && !url.trim()) {
    return idx >= 0 ? blocks.filter((_, i) => i !== idx) : [...blocks];
  }
  if (idx >= 0) {
    const existing = blocks[idx]!;
    if (existing.type === 'button') {
      return blocks.map((b, i) => (i === idx ? { ...existing, label, url } : b));
    }
  }
  return [...blocks, { type: 'button', label, url }];
}

// What a person decides on when they submit or approve a campaign: who it says it is from, where replies go, and whether the marketing coworker drafted it (DESIGN.md 5.6, #8204).
export function CampaignSenderSummary({
  campaign,
}: {
  campaign: Pick<EmailCampaign, 'fromLocalPart' | 'replyTo' | 'aiDrafted'> & { status?: EmailCampaign['status'] };
}) {
  const t = useTranslations('email.campaigns');
  const tSurface = useTranslations('proposalSurface');
  const marketingName = useCoworkerNames().marketing;
  const isUnapproved = campaign.status === undefined || campaign.status === 'draft' || campaign.status === 'in_review';
  return (
    <div className="space-y-2 rounded-md border border-border p-3 text-sm" data-testid="email-campaign-detail-sender">
      <dl className="grid gap-x-3 gap-y-1 sm:grid-cols-[auto_1fr]">
        <dt className="text-muted-foreground">{t('detailFromLabel')}</dt>
        <dd className="break-all text-foreground">{campaign.fromLocalPart}</dd>
        <dt className="text-muted-foreground">{t('detailReplyToLabel')}</dt>
        <dd className="break-all text-foreground">{campaign.replyTo ?? t('detailReplyToNone')}</dd>
      </dl>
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
}: {
  topics: readonly EmailTopic[];
  role: 'owner' | 'admin' | 'member';
}) {
  const t = useTranslations('email.campaigns');
  const tSurface = useTranslations('proposalSurface');
  const tCommon = useTranslations('common');
  const marketingName = useCoworkerNames().marketing;
  const { dateTime } = useFormat();
  const canManage = role === 'owner' || role === 'admin';
  const isOwner = role === 'owner';

  const [composerOpen, setComposerOpen] = useState(false);
  const [aiOpen, setAiOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingRevision, setEditingRevision] = useState<number | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const editingIdRef = useRef<string | null>(null);
  editingIdRef.current = editingId;
  const composerEpochRef = useRef(0);

  const [name, setName] = useState('');
  const [topicId, setTopicId] = useState('');
  const [audienceId, setAudienceId] = useState('');
  const [locale, setLocale] = useState<EmailTemplateLocale>('vi');
  const [fromLocalPart, setFromLocalPart] = useState('no-reply');
  const [replyTo, setReplyTo] = useState('');
  const [subject, setSubject] = useState('');
  const [preheader, setPreheader] = useState('');
  const [composerBlocks, setComposerBlocks] = useState<EmailBlock[]>(() => [...DEFAULT_CAMPAIGN_BLOCKS]);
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
  const [testMemberIds, setTestMemberIds] = useState<string[]>([]);
  const [guardResumeReason, setGuardResumeReason] = useState('');
  const [fourEyesThresholdInput, setFourEyesThresholdInput] = useState('500');

  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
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
  const orgQuery = useQuery({
    ...orpc.org.get.queryOptions(),
    enabled: canManage,
  });
  const domainsQuery = useQuery({
    ...orpc.email.domains.queryOptions(),
    enabled: canManage,
  });

  const createMutation = useMutation(
    orpc.email.createCampaign.mutationOptions({
      onSuccess: (created) => {
        setComposerOpen(false);
        setSelectedId(created.id);
        setEditingId(created.id);
        setEditingRevision(created.revision);
        refreshCampaigns();
        toast(t('savedToast'));
      },
    }),
  );

  const updateMutation = useMutation(
    orpc.email.updateCampaign.mutationOptions({
      onSuccess: (updated) => {
        setComposerOpen(false);
        setSelectedId(updated.id);
        setEditingRevision(updated.revision);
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
        toast(t('testSentToast', { count: String(res.queuedCount) }));
      },
    }),
  );

  const updateSettingMutation = useMutation(
    orpc.email.updateMarketingSetting.mutationOptions({
      onSuccess: () => {
        refreshCampaigns();
        toast(t('settingsSavedToast'));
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
    setEditingId(null);
    setEditingRevision(null);
    setName('');
    setTopicId('');
    setAudienceId('');
    setLocale('vi');
    setFromLocalPart('no-reply');
    setReplyTo('');
    setSubject('');
    setPreheader('');
    setComposerBlocks([...DEFAULT_CAMPAIGN_BLOCKS]);
    setAiDrafted(false);
    setAiOpen(false);
    setSubjectVariants([]);
    setAiInputError(null);
    setFormError(null);
  };

  const closeDetailSheet = () => {
    setSelectedId(null);
    setPreviewUrl(null);
    setPreviewError(null);
    setPreviewImagesBlocked(false);
  };

  const openDetailSheet = (id: string) => {
    if (selectedId !== id) {
      setPreviewUrl(null);
      setPreviewError(null);
      setPreviewImagesBlocked(false);
    }
    setSelectedId(id);
  };

  const openNewComposer = () => {
    resetComposer();
    closeDetailSheet();
    setComposerOpen(true);
  };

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
    applyBlocksToComposer(c.blocks);
    setAiDrafted(c.aiDrafted);
    setAiOpen(false);
    setSubjectVariants([]);
    setAiInputError(null);
    setFormError(null);
    setComposerOpen(true);
  };

  const status = statusQuery.data;
  const setting = status?.setting;
  const metrics = status?.metrics;
  const qcLabelEnabled = setting?.qcLabelEnabled ?? true;
  const activeTopics = topics.filter((tp) => !tp.archivedAt);
  const activeAudiences = audiencesQuery.data?.audiences.filter((au) => !au.archivedAt) ?? [];
  const campaigns = campaignsQuery.data?.campaigns ?? [];
  const detail = detailQuery.data;
  const verifiedDomain = domainsQuery.data?.domains.find((d) => d.marketingReady);

  const headingText = readFirstHeading(composerBlocks);
  const bodyText = readFirstText(composerBlocks);
  const firstButton = readFirstButton(composerBlocks);
  const ctaLabel = firstButton.label;
  const ctaUrl = firstButton.url;

  const buildBlocks = (): EmailBlock[] => (composerBlocks.length > 0 ? composerBlocks : DEFAULT_CAMPAIGN_BLOCKS);

  const handleSave = (e: FormEvent) => {
    e.preventDefault();
    const effectiveSubject = qcLabelEnabled ? stripQcPrefixUi(subject) : subject.trim();
    if (!name.trim() || !topicId || !audienceId || !effectiveSubject) {
      setFormError(t('requiredFieldsError'));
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
            <div>
              <h2 className="text-base font-medium text-foreground">{t('guardTitle')}</h2>
              <p className="text-sm text-muted-foreground">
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
            </div>
            <Badge variant={setting?.guardPausedAt ? 'destructive' : 'secondary'}>
              {setting?.guardPausedAt ? t('guardStatusPaused') : t('guardStatusHealthy')}
            </Badge>
          </div>

          {metrics && !metrics.complaintsSupported && (
            <p className="rounded-md border border-border bg-muted px-3 py-2 text-xs text-muted-foreground" role="note">
              {t('plainSmtpNotice')}
            </p>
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
                    render={<Button type="button" variant="outline" className={TOUCH_BUTTON} disabled={guardResumeReason.trim().length < 3 || resumeGuardMutation.isPending} />}
                    title={t('guardResumeConfirmTitle')}
                    description={t('guardResumeConfirmBody')}
                    confirm={t('guardResumeButton')}
                    cancel={t('cancelAction')}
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
              </div>
              <div className="flex items-center gap-2">
                <Input
                  type="number"
                  min={0}
                  max={1000000}
                  aria-label={t('fourEyesAboveLabel')}
                  className="min-h-11 w-28"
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
              <p className="w-full rounded-md border border-border bg-muted px-3 py-2 text-xs text-muted-foreground" role="note">
                {t('clickTrackingPdplNotice')}
              </p>
            </div>
          )}
        </Card>
      )}

      <div className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-base font-medium text-foreground">{t('listTitle')}</h3>
          <Button type="button" className={TOUCH_BUTTON} onClick={openNewComposer}>
            {t('newButton')}
          </Button>
        </div>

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
                      <Badge variant="outline">v{camp.revision}</Badge>
                    </div>
                    <p className="text-sm text-foreground">{camp.subject}</p>
                    <p className="text-xs text-muted-foreground">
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
                  </div>
                </ProposalSurface>
              );
            })}
          </div>
        )}
      </div>

      <Sheet open={composerOpen} onOpenChange={setComposerOpen}>
        <SheetContent closeLabel={tCommon('close')} className="sm:max-w-2xl" data-testid="email-campaign-composer-sheet">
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

              <div className="rounded-md border border-border bg-muted/40 p-3" data-testid="email-campaign-ai-coworker">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <CoworkerAttribution
                    coworker="marketing"
                    title={t('aiSectionTitle', { name: marketingName })}
                    titleAs="h3"
                    source={t('aiSectionHint', { name: marketingName })}
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    aria-expanded={aiOpen}
                    className={TOUCH_BUTTON}
                    onClick={() => setAiOpen((prev) => !prev)}
                  >
                    {aiOpen ? t('aiToggleClose') : t('aiToggleButton', { name: marketingName })}
                  </Button>
                </div>

                {aiOpen && (
                  <div className="mt-3 space-y-3 border-t border-border pt-3">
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
                                setSubject(qcLabelEnabled ? stripQcPrefixUi(res.subject) : res.subject);
                                setPreheader(res.preheader);
                                applyBlocksToComposer(res.blocks);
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
                            {subjectVariants.map((variant, idx) => (
                              <Button
                                key={`${idx}-${variant}`}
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
                            ))}
                          </div>
                        </ProposalSurface>
                      )}
                    </div>

                    {aiInputError && <ErrorText>{aiInputError}</ErrorText>}
                    {aiDraftMutation.error && <ErrorText>{errorMessage(aiDraftMutation.error)}</ErrorText>}
                    {aiRewriteMutation.error && <ErrorText>{errorMessage(aiRewriteMutation.error)}</ErrorText>}
                  </div>
                )}
              </div>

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
                <Field label={t('replyToLabel')} id="email-campaign-reply-to">
                  {(control) => (
                    <Input
                      {...control}
                      type="email"
                      className="min-h-11"
                      value={replyTo}
                      placeholder="hello@example.com"
                      onChange={(e) => setReplyTo(e.target.value)}
                    />
                  )}
                </Field>
              </div>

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
                      onChange={(e) => {
                        composerEpochRef.current += 1;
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
                    onChange={(e) => {
                      composerEpochRef.current += 1;
                      setPreheader(e.target.value);
                    }}
                  />
                )}
              </Field>

              <Field label={t('headingLabel')} id="email-campaign-heading">
                {(control) => (
                  <Input
                    {...control}
                    className="min-h-11"
                    value={headingText}
                    onChange={(e) => {
                      composerEpochRef.current += 1;
                      setComposerBlocks((prev) => updateFirstHeading(prev, e.target.value));
                    }}
                  />
                )}
              </Field>

              <Field label={t('bodyLabel')} id="email-campaign-body">
                {(control) => (
                  <Textarea
                    {...control}
                    rows={4}
                    value={bodyText}
                    onChange={(e) => {
                      composerEpochRef.current += 1;
                      setComposerBlocks((prev) => updateFirstText(prev, e.target.value));
                    }}
                  />
                )}
              </Field>

              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={t('ctaLabelField')} id="email-campaign-cta-label">
                  {(control) => (
                    <Input
                      {...control}
                      className="min-h-11"
                      value={ctaLabel}
                      onChange={(e) => {
                        composerEpochRef.current += 1;
                        setComposerBlocks((prev) => updateFirstButton(prev, e.target.value, readFirstButton(prev).url));
                      }}
                    />
                  )}
                </Field>
                <Field label={t('ctaUrlField')} id="email-campaign-cta-url">
                  {(control) => (
                    <Input
                      {...control}
                      type="url"
                      className="min-h-11"
                      value={ctaUrl}
                      onChange={(e) => {
                        composerEpochRef.current += 1;
                        setComposerBlocks((prev) => updateFirstButton(prev, readFirstButton(prev).label, e.target.value));
                      }}
                    />
                  )}
                </Field>
              </div>

              <EmailLintChecklist
                issues={lintEmailCampaignContent({
                  subject: qcLabelEnabled ? `[QC] ${stripQcPrefixUi(subject)}`.trim() : subject.trim(),
                  preheader: preheader.trim(),
                  blocks: buildBlocks(),
                  qcLabelEnabled,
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

      <Sheet open={selectedId !== null} onOpenChange={(nextOpen) => { if (!nextOpen) closeDetailSheet(); }}>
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
                  </div>
                </div>
              </SheetHeader>

              <SheetBody className="space-y-4">
                {(previewLoading || previewError || trustedPreviewUrl) && (
                  <Card className="space-y-3 p-4" data-testid="email-campaign-preview-card">
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-base font-medium text-foreground">{t('previewTitle')}</h3>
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
                    {previewLoading && <p className="text-sm text-muted-foreground">{t('previewLoading')}</p>}
                    {previewImagesBlocked && (
                      <p className="text-xs text-muted-foreground" role="note">
                        {t('previewImagesBlocked')}
                      </p>
                    )}
                    {previewError && <ErrorText>{previewError}</ErrorText>}
                    {trustedPreviewUrl && (
                      <iframe
                        title={t('previewTitle')}
                        sandbox=""
                        src={trustedPreviewUrl}
                        referrerPolicy="no-referrer"
                        className="h-96 w-full rounded-md border border-border bg-background"
                      />
                    )}
                  </Card>
                )}

                <CampaignSenderSummary campaign={detail.campaign} />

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
                        render={<Button type="button" variant="outline" className={TOUCH_BUTTON} />}
                        title={t('cancelConfirmTitle')}
                        description={detail.campaign.name}
                        confirm={t('cancelCampaignButton')}
                        cancel={t('cancelAction')}
                        destructive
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
                        render={<Button type="button" className={TOUCH_BUTTON} disabled={decideMutation.isPending} />}
                        title={t('approveConfirmTitle')}
                        description={t('approveConfirmBody', { count: String(detail.estimatedEligibleCount) })}
                        confirm={t('approveButton')}
                        cancel={t('cancelAction')}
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
                        render={
                          <Button
                            type="button"
                            className={TOUCH_BUTTON}
                            disabled={scheduleMutation.isPending || scheduleAtInvalid}
                          />
                        }
                        title={t('scheduleConfirmTitle')}
                        description={t('scheduleConfirmBody', { count: String(detail.estimatedEligibleCount) })}
                        confirm={trimmedScheduleAt ? t('scheduleButton') : t('sendNowButton')}
                        cancel={t('cancelAction')}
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
                      render={<Button type="button" variant="outline" className={TOUCH_BUTTON} />}
                      title={t('cancelConfirmTitle')}
                      description={detail.campaign.name}
                      confirm={t('cancelCampaignButton')}
                      cancel={t('cancelAction')}
                      destructive
                      onConfirm={() => cancelMutation.mutate({ id: detail.campaign.id, idempotencyKey: crypto.randomUUID() })}
                    >
                      {t('cancelCampaignButton')}
                    </ConfirmDialog>
                  </div>
                )}

                {canManage && detail.campaign.status === 'paused' && (
                  <div className="flex flex-wrap gap-2">
                    <ConfirmDialog
                      render={<Button type="button" className={TOUCH_BUTTON} disabled={resumeMutation.isPending} />}
                      title={t('resumeConfirmTitle')}
                      description={detail.campaign.name}
                      confirm={t('resumeCampaignButton')}
                      cancel={t('cancelAction')}
                      onConfirm={() => resumeMutation.mutate({ id: detail.campaign.id, idempotencyKey: crypto.randomUUID() })}
                    >
                      {t('resumeCampaignButton')}
                    </ConfirmDialog>
                    <ConfirmDialog
                      render={<Button type="button" variant="outline" className={TOUCH_BUTTON} />}
                      title={t('cancelConfirmTitle')}
                      description={detail.campaign.name}
                      confirm={t('cancelCampaignButton')}
                      cancel={t('cancelAction')}
                      destructive
                      onConfirm={() => cancelMutation.mutate({ id: detail.campaign.id, idempotencyKey: crypto.randomUUID() })}
                    >
                      {t('cancelCampaignButton')}
                    </ConfirmDialog>
                  </div>
                )}

                {canManage && orgMembers.length > 0 && (
                  <div className="space-y-2 rounded-md border border-border p-3">
                    <p className="text-sm font-medium text-foreground">{t('testSendTitle')}</p>
                    <p className="text-xs text-muted-foreground">{t('testSendHint')}</p>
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
                    <Button
                      type="button"
                      variant="outline"
                      className={TOUCH_BUTTON}
                      disabled={testMemberIds.length === 0 || testSendMutation.isPending}
                      onClick={() =>
                        testSendMutation.mutate({
                          id: detail.campaign.id,
                          memberUserIds: testMemberIds,
                          idempotencyKey: crypto.randomUUID(),
                        })
                      }
                    >
                      {t('testSendButton')}
                    </Button>
                    {testSendMutation.error && <ErrorText>{errorMessage(testSendMutation.error)}</ErrorText>}
                  </div>
                )}

                {detail.approvals.length > 0 && (
                  <div className="space-y-2 border-t border-border pt-3">
                    <h4 className="text-sm font-medium text-foreground">{t('approvalsTitle')}</h4>
                    <ul className="space-y-1 text-xs text-muted-foreground">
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
                    {!detail.analytics.clickTrackingEnabled && detail.analytics.totalClicks === 0 && detail.analytics.links.length === 0 && (
                      <span className="text-xs text-muted-foreground">{t('analyticsClicksDisabledHint')}</span>
                    )}
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                    <div className="rounded-md border border-border bg-muted/40 p-2.5">
                      <p className="text-xs text-muted-foreground">{t('analyticsDelivered')}</p>
                      <p className="text-lg font-semibold text-foreground">{detail.analytics.deliveredCount}</p>
                    </div>
                    <div className="rounded-md border border-border bg-muted/40 p-2.5">
                      <p className="text-xs text-muted-foreground">{t('analyticsBounced')}</p>
                      <p className="text-lg font-semibold text-foreground">{detail.analytics.bouncedCount}</p>
                      {detail.analytics.bouncedCount > 0 && (
                        <p className="text-xs text-muted-foreground">
                          {t('analyticsBounceBreakdown', {
                            hard: String(detail.analytics.hardBouncedCount),
                            soft: String(detail.analytics.softBouncedCount),
                          })}
                        </p>
                      )}
                    </div>
                    <div className="rounded-md border border-border bg-muted/40 p-2.5">
                      <p className="text-xs text-muted-foreground">{t('analyticsComplaints')}</p>
                      <p className="text-lg font-semibold text-foreground">{detail.analytics.complainedCount}</p>
                    </div>
                    <div className="rounded-md border border-border bg-muted/40 p-2.5">
                      <p className="text-xs text-muted-foreground">{t('analyticsUnsubscribes')}</p>
                      <p className="text-lg font-semibold text-foreground">{detail.analytics.unsubscribedCount}</p>
                    </div>
                    {(detail.analytics.clickTrackingEnabled || detail.analytics.totalClicks > 0 || detail.analytics.links.length > 0) && (
                      <div className="rounded-md border border-border bg-muted/40 p-2.5">
                        <p className="text-xs text-muted-foreground">{t('analyticsClicks')}</p>
                        <p className="text-lg font-semibold text-foreground">{detail.analytics.totalClicks}</p>
                      </div>
                    )}
                  </div>

                  {detail.analytics.links.length > 0 && (
                    <Table container={{ className: 'max-h-52 overflow-y-auto' }} className="text-xs">
                      <TableCaption className="sr-only">{t('analyticsLinksCaption')}</TableCaption>
                      <TableHeader>
                        <TableRow>
                          <TableHead scope="col">{t('colLinkUrl')}</TableHead>
                          <TableHead scope="col">{t('colLinkRevision')}</TableHead>
                          <TableHead scope="col">{t('colLinkClicks')}</TableHead>
                          <TableHead scope="col">{t('colLinkLastClicked')}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {detail.analytics.links.map((link) => (
                          <TableRow key={link.id}>
                            <TableCell className="max-w-xs truncate font-mono text-xs">{link.targetUrl}</TableCell>
                            <TableCell className="text-xs">v{link.revision}</TableCell>
                            <TableCell className="text-xs font-medium">{link.clickCount}</TableCell>
                            <TableCell className="text-xs text-muted-foreground">
                              {link.lastClickedAt ? dateTime(link.lastClickedAt) : '-'}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </div>

                {detail.counts.total > 0 && (
                  <div className="space-y-2 border-t border-border pt-3">
                    <h4 className="text-sm font-medium text-foreground">{t('recipientsTitle')}</h4>
                    <p className="text-xs text-muted-foreground">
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
